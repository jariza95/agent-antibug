/**
 * Turns the records of a run into metrics and a Markdown report (R16.2, R16.3 and R16.6).
 * Thresholds are fitted on the calibration block and measured on the evaluation block.
 */
import { computeUrgency, PRIORITIES, urgencyInput, type Classification, type SystemProfile } from "@antibug/core";
import type { Answer } from "@antibug/decider";
import { accuracy, auc, curve, ece, MIN_SUPPORT, suggestThreshold, type CurvePoint, type Item } from "./metrics";
import type { DeciderInput, EvalRecord } from "./run";

/** `frustration` is not here: the dataset has no label for it. */
export const QUESTIONS = ["layer", "service", "severity", "complete", "blocked"] as const;
export type QuestionId = (typeof QUESTIONS)[number];

type Scored = EvalRecord & { answers: Record<string, Answer> };
const scored = (records: readonly EvalRecord[]) => records.filter((r): r is Scored => r.answers !== null);

/** Rows from corrections only have some of the labels. */
const knows = (record: EvalRecord, question: QuestionId) => !record.known || record.known.includes(question);

/** The predicted answer of one question, against its label. */
export function item(record: Scored, question: QuestionId): Item {
  const answer = record.answers[question]!;
  if (answer.type === "noul") {
    const yes = answer.noul >= 0.5;
    const probability = yes ? answer.noul : 1 - answer.noul;
    return { correct: yes === record.labels[question as "complete" | "blocked"], confidence: probability, probability };
  }
  const predicted =
    answer.type === "choice" ? answer.choice : Object.entries(answer.probabilities).sort(([, a], [, b]) => b - a)[0]![0];
  return {
    correct: predicted === record.labels[question as "layer" | "service" | "severity"],
    confidence: answer.confidence,
    probability: answer.probabilities[predicted] ?? 0,
  };
}

/** For yes/no questions the profile compares the probability of "yes" with a threshold. */
const yesItem = (record: Scored, question: "complete" | "blocked"): Item => {
  const answer = record.answers[question]!;
  const p = answer.type === "noul" ? answer.noul : 0;
  return { correct: record.labels[question], confidence: p, probability: p };
};

export interface QuestionMetrics {
  count: number;
  accuracy: number | null;
  ece: number | null;
  auc?: number | null;
}

export function measure(records: readonly EvalRecord[]): Record<QuestionId, QuestionMetrics> {
  const rows = scored(records);
  return Object.fromEntries(
    QUESTIONS.map((question) => {
      const labelled = rows.filter((r) => knows(r, question));
      const items = labelled.map((r) => item(r, question));
      const metrics: QuestionMetrics = { count: items.length, accuracy: accuracy(items), ece: ece(items) };
      if (question === "complete" || question === "blocked") {
        metrics.auc = auc(labelled.map((r) => ({ score: yesItem(r, question).confidence, positive: r.labels[question] })));
      }
      return [question, metrics];
    }),
  ) as Record<QuestionId, QuestionMetrics>;
}

export interface Suggestion {
  question: QuestionId;
  /** `null`: no threshold reaches the target on the calibration block. */
  threshold: number | null;
  calibration: CurvePoint | null;
  /** The same threshold on the evaluation block. */
  evaluation: CurvePoint | null;
}

export function suggest(records: readonly EvalRecord[], target: number, minSupport = MIN_SUPPORT): Suggestion[] {
  const items = (split: "calibration" | "eval", question: QuestionId) =>
    scored(records.filter((r) => r.split === split && knows(r, question))).map((r) =>
      question === "complete" || question === "blocked" ? yesItem(r, question) : item(r, question),
    );
  return QUESTIONS.map((question) => {
    const calibration = suggestThreshold(items("calibration", question), target, minSupport);
    return {
      question,
      threshold: calibration?.threshold ?? null,
      calibration,
      evaluation: calibration ? curve(items("eval", question), [calibration.threshold])[0]! : null,
    };
  });
}

/** What `--write` puts in the profile. A missing value means "leave it as it is". */
export function profileThresholds(suggestions: readonly Suggestion[]): { complete?: number; aiFixConfidence?: number } {
  const of = (question: QuestionId) => suggestions.find((s) => s.question === question)?.threshold ?? null;
  const complete = of("complete");
  const layer = of("layer");
  const service = of("service");
  return {
    ...(complete === null ? {} : { complete }),
    // One threshold serves both, so it has to be enough for both.
    ...(layer === null || service === null ? {} : { aiFixConfidence: Math.max(layer, service) }),
  };
}

const average = (values: (number | null)[]) => {
  const known = values.filter((v): v is number => v !== null);
  return known.length === 0 ? null : known.reduce((a, b) => a + b, 0) / known.length;
};

/** `original` only if it is measurably no worse in accuracy and calibration (design.md §12). */
export function bestInput(records: readonly EvalRecord[]): DeciderInput | null {
  const of = (input: DeciderInput) => {
    const metrics = Object.values(measure(records.filter((r) => r.input === input && r.language !== "en")));
    return { accuracy: average(metrics.map((m) => m.accuracy)), ece: average(metrics.map((m) => m.ece)) };
  };
  const translated = of("translated");
  const original = of("original");
  if (translated.accuracy === null || original.accuracy === null) return null;
  return original.accuracy >= translated.accuracy && original.ece! <= translated.ece! ? "original" : "translated";
}

const toClassification = (answers: Record<string, Answer>): Classification => {
  const choice = (id: string) => {
    const a = answers[id]!;
    return a.type === "choice" ? { value: a.choice, confidence: a.confidence, probabilities: a.probabilities } : null;
  };
  const scale = (id: string) => {
    const a = answers[id]!;
    if (a.type !== "score") throw new Error(`${id} is not a scale`);
    const label = Object.entries(a.probabilities).sort(([, x], [, y]) => y - x)[0]![0];
    return { level: a.score, label, confidence: a.confidence };
  };
  const noul = (id: string) => {
    const a = answers[id]!;
    return a.type === "noul" ? a.noul : 0;
  };
  return {
    layer: choice("layer") as Classification["layer"],
    service: choice("service")!,
    severity: scale("severity"),
    frustration: scale("frustration"),
    complete: noul("complete"),
    blocked: noul("blocked"),
  };
};

/** Priority computed from the answers against the one computed from the labels. */
export function priorities(records: readonly EvalRecord[], profile: SystemProfile) {
  const levels = ["cosmetic", "minor", "major", "critical"];
  // The priority of the labels needs all of them.
  const rows = scored(records).filter((r) => !r.known);
  let same = 0;
  let near = 0;
  let higher = 0;
  let lower = 0;
  for (const row of rows) {
    const predicted = computeUrgency(urgencyInput(toClassification(row.answers)), profile).priority;
    const { labels } = row;
    const expected = computeUrgency(
      {
        serviceId: labels.service,
        severity: { level: levels.indexOf(labels.severity), label: labels.severity },
        blocked: [labels.blocked ? 1 : 0],
        frustration: [],
        reportCount: 1,
        ...(labels.layer === "server_outage" ? { outageConfidence: 1 } : {}),
      },
      profile,
    ).priority;
    const gap = PRIORITIES.indexOf(predicted) - PRIORITIES.indexOf(expected);
    if (gap === 0) same++;
    if (Math.abs(gap) <= 1) near++;
    if (gap < 0) higher++;
    if (gap > 0) lower++;
  }
  return { count: rows.length, same, near, higher, lower };
}

/** How often "server outage" is right, and how many outages are caught, by confidence. */
export function outages(records: readonly EvalRecord[], thresholds = [0.5, 0.6, 0.7, 0.8, 0.9]) {
  const rows = scored(records).filter((r) => knows(r, "layer"));
  const real = rows.filter((r) => r.labels.layer === "server_outage").length;
  return thresholds.map((threshold) => {
    const raised = rows.filter((r) => {
      const a = r.answers["layer"]!;
      return a.type === "choice" && a.choice === "server_outage" && a.confidence >= threshold;
    });
    return { threshold, raised: raised.length, right: raised.filter((r) => r.labels.layer === "server_outage").length, real };
  });
}

export interface ReportOptions {
  profile: SystemProfile;
  targetPrecision?: number;
  minSupport?: number;
  date: string;
  /** Facts of the run shown at the top. */
  notes: string[];
}

export const DEFAULT_TARGET = 0.9;

const share = (value: number | null | undefined) => (value === null || value === undefined ? "-" : `${(100 * value).toFixed(0)} %`);
const fixed = (value: number | null | undefined) => (value === null || value === undefined ? "-" : value.toFixed(2));
const table = (header: string[], rows: (string | number)[][]) =>
  [`| ${header.join(" | ")} |`, `|${header.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");

/** One table with accuracy and ECE per question, one column pair per group. */
function compare(groups: [name: string, records: EvalRecord[]][]): string {
  const measured = groups.map(([name, records]) => [name, measure(records), scored(records).length] as const);
  return table(
    ["Question", ...measured.flatMap(([name, , n]) => [`${name} (${n})`, "ECE"])],
    QUESTIONS.map((q) => [q, ...measured.flatMap(([, m]) => [share(m[q].accuracy), fixed(m[q].ece)])]),
  );
}

export function buildReport(records: readonly EvalRecord[], options: ReportOptions) {
  const { profile, date } = options;
  const target = options.targetPrecision ?? DEFAULT_TARGET;
  const models = [...new Set(records.map((r) => r.model))];
  const inputs = [...new Set(records.map((r) => r.input))];
  const usual = profile.images.sendToDecider;

  const sections = [`# Evaluation of ${date}`, options.notes.map((n) => `- ${n}`).join("\n")];
  const data: Record<string, unknown> = { date, notes: options.notes, targetPrecision: target, runs: [] };

  for (const model of models) {
    for (const input of inputs) {
      const all = records.filter((r) => r.model === model && r.input === input && r.sendImages === usual);
      if (all.length === 0) continue;
      const test = all.filter((r) => r.split === "eval");
      const overall = measure(test);
      const suggestions = suggest(all, target, options.minSupport);
      const languages = ["es", "en", "pt", "fr"].map((l): [string, EvalRecord[]] => [l, test.filter((r) => r.language === l)]);
      const images: [string, EvalRecord[]][] = [
        ["text only", all.filter((r) => !r.hasImage)],
        ["with screenshot", all.filter((r) => r.hasImage)],
      ];
      const priority = priorities(test, profile);
      const outage = outages(all);
      const curves = Object.fromEntries(
        QUESTIONS.map((q) => [q, curve(scored(test).filter((r) => knows(r, q)).map((r) => item(r, q)))]),
      ) as Record<QuestionId, CurvePoint[]>;

      (data["runs"] as unknown[]).push({
        model,
        input,
        reports: { calibration: all.length - test.length, eval: test.length },
        overall,
        byLanguage: Object.fromEntries(languages.map(([l, r]) => [l, measure(r)])),
        byImage: Object.fromEntries(images.map(([name, r]) => [name, measure(r)])),
        curves,
        suggestions,
        priorities: priority,
        outages: outage,
      });

      sections.push(
        `## ${model}, \`decider.input: ${input}\``,
        `${all.length - test.length} reports of the calibration block and ${test.length} of the evaluation block. ` +
          "Unless said otherwise, the figures are from the evaluation block.",
        table(
          ["Question", "Reports", "Accuracy", "ECE", "AUC"],
          QUESTIONS.map((q) => [q, overall[q].count, share(overall[q].accuracy), fixed(overall[q].ece), q in overall && overall[q].auc !== undefined ? fixed(overall[q].auc) : "-"]),
        ),
        "For `complete` and `blocked`, accuracy counts a yes from a probability of 0.5.",
        "### By language",
        compare(languages.filter(([, r]) => r.length > 0)),
        "### With and without a screenshot (both blocks)",
        compare(images.filter(([, r]) => r.length > 0)),
        "### Precision against coverage",
        "Answers with at least that confidence: share of all answers, and share of those that are right.",
        table(
          ["Confidence at least", ...QUESTIONS],
          curves.layer.map((point, i) => [
            point.threshold,
            ...QUESTIONS.map((q) => `${share(curves[q][i]!.coverage)} · ${share(curves[q][i]!.precision)}`),
          ]),
        ),
        `### Thresholds for a precision of ${share(target)}`,
        "Fitted on the calibration block. For `complete` and `blocked` the threshold applies to the probability of yes.",
        table(
          ["Question", "Threshold", "Calibration: coverage · precision", "Evaluation: coverage · precision"],
          suggestions.map((s) => [
            s.question,
            s.threshold ?? "none reaches it",
            s.calibration ? `${share(s.calibration.coverage)} · ${share(s.calibration.precision)}` : "-",
            s.evaluation ? `${share(s.evaluation.coverage)} · ${share(s.evaluation.precision)}` : "-",
          ]),
        ),
        "### Priority",
        `Priority from the answers against priority from the labels, ${priority.count} reports: ` +
          `same ${share(priority.count ? priority.same / priority.count : null)}, at most one level apart ` +
          `${share(priority.count ? priority.near / priority.count : null)}, more urgent ${priority.higher}, less urgent ${priority.lower}.`,
        "### Server outages (both blocks)",
        table(
          ["Confidence at least", "Raised as outage", "Of them real", "Real outages"],
          outage.map((o) => [o.threshold, o.raised, o.right, o.real]),
        ),
      );
    }

    const paired = records.filter((r) => r.model === model);
    if (inputs.length > 1) {
      const test = paired.filter((r) => r.split === "eval" && r.sendImages === usual);
      sections.push(`## ${model}: translated against original`);
      for (const language of ["es", "pt", "fr", "en"]) {
        const rows = test.filter((r) => r.language === language);
        if (rows.length === 0) continue;
        sections.push(
          `### ${language}`,
          compare(inputs.map((input): [string, EvalRecord[]] => [input, rows.filter((r) => r.input === input)])),
        );
      }
      sections.push(`Best \`decider.input\` for reports that are not in English: \`${bestInput(test) ?? "unknown"}\`.`);
      data["bestInput"] = bestInput(test);
    }
    const without = paired.filter((r) => r.hasImage && r.sendImages !== usual);
    if (without.length > 0) {
      const ids = new Set(without.map((r) => `${r.id} ${r.input}`));
      const withImage = paired.filter((r) => r.sendImages === usual && ids.has(`${r.id} ${r.input}`));
      sections.push(
        `## ${model}: what the image adds`,
        "The same reports, with their screenshot text in both cases, with and without sending the image to the Decider.",
        compare([
          [usual ? "with image" : "without image", withImage],
          [usual ? "without image" : "with image", without],
        ]),
      );
    }
  }
  return { markdown: `${sections.join("\n\n")}\n`, data };
}
