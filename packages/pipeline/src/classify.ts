/** The Decider `state` (design.md §6.1) and how its answers become a `Classification`. */
import type { Classification, Extraction, Layer, ScaleDecision, ScoredDecision, SystemProfile } from "@antibug/core";
import { triageQuestions, type Answer, type DecisionEngine, type DecisionImage } from "@antibug/decider";

export interface ReportForState {
  extraction: Extraction | null;
  /** Sanitized text: English, or the original language with `decider.input: original`. */
  text: string;
  /** What was read in the screenshots, already sanitized. */
  screenshot?: string | null;
  /** Production errors of the likely services, already sanitized (R5.9). */
  observability?: Record<string, unknown> | null;
  /** Sanitized screenshots, when the profile sends them to the Decider (R3.8). */
  images?: DecisionImage[];
}

const present = <T>(object: Record<string, T>): Record<string, T> =>
  Object.fromEntries(
    Object.entries(object).filter(
      ([, v]) => v !== null && v !== undefined && v !== "" && !(Array.isArray(v) && v.length === 0),
    ),
  );

export function buildState(profile: SystemProfile, report: ReportForState): Record<string, unknown> {
  const state = reportState(profile, report);
  return report.observability ? { ...state, observability: report.observability } : state;
}

function reportState(
  profile: SystemProfile,
  { extraction, text, screenshot }: ReportForState,
): Record<string, unknown> {
  const fields = extraction && {
    symptom: extraction.symptom,
    expected: extraction.expected,
    actual: extraction.actual,
    steps: extraction.steps,
    environment: Object.keys(present(extraction.environment)).length ? present(extraction.environment) : null,
    error_messages: extraction.errorMessages,
  };
  const system = profile.project.description;
  // With `original`, the user's words go as they are and the English extraction goes alongside.
  if (profile.decider.input === "original") {
    return {
      system,
      user_report: present({ text, extraction: fields && present(fields), screenshot_analysis: screenshot }),
    };
  }
  // The full text goes too: the extracted fields drop cues such as "I can still order", and
  // without them the Decider takes almost every report as blocking (docs/spike-results.md).
  const report = fields ? { text, ...fields } : { symptom: text };
  return { system, user_report: present({ ...report, screenshot_analysis: screenshot }) };
}

function choice<T extends string>(answer: Answer | undefined): ScoredDecision<T> {
  if (answer?.type !== "choice") throw new Error("expected a choice");
  return { value: answer.choice as T, confidence: answer.confidence, probabilities: answer.probabilities };
}

function scale(answer: Answer | undefined): ScaleDecision {
  if (answer?.type !== "score") throw new Error("expected a score");
  const label = Object.entries(answer.probabilities).sort(([, a], [, b]) => b - a)[0]![0];
  return { level: answer.score, label, confidence: answer.confidence };
}

function yes(answer: Answer | undefined): number {
  if (answer?.type !== "noul") throw new Error("expected a yes/no answer");
  return answer.noul;
}

export async function classify(
  engine: DecisionEngine,
  profile: SystemProfile,
  report: ReportForState,
): Promise<Classification> {
  const { answers } = await engine.evaluate({
    state: buildState(profile, report),
    ...(report.images?.length ? { images: report.images } : {}),
    questions: triageQuestions(profile),
  });
  return {
    layer: choice<Layer>(answers["layer"]),
    service: choice(answers["service"]),
    severity: scale(answers["severity"]),
    frustration: scale(answers["frustration"]),
    complete: yes(answers["complete"]),
    blocked: yes(answers["blocked"]),
  };
}

/** Conservative values when the Decider cannot be used (design.md §9). The route will be `human`. */
export function unclassified(): Classification {
  const unknown = <T extends string>(): ScoredDecision<T> => ({ value: "unknown" as T, confidence: 0, probabilities: {} });
  return {
    layer: unknown<Layer>(),
    service: unknown(),
    severity: { level: 2, label: "major", confidence: 0 },
    frustration: { level: 0, label: "calm", confidence: 0 },
    complete: 0,
    blocked: 0,
  };
}
