/**
 * A first accuracy measurement: runs the text pipeline on a sample of the evaluation split and
 * compares the classification with the labels. Task 8 replaces it with the full harness.
 *
 *   pnpm tsx eval/sample-accuracy.ts [--size 100] [--seed 1] [--raw] [--tag name]
 *
 * With `--raw` the Decider receives the original text: no translation, extraction or PII removal.
 * It then needs only the Decider. The reports are synthetic; never do this with real ones.
 * Needs the services of the README ("Triage a report") and `deploy/.env`. Results are appended to
 * `eval/results/sample-<size>-<seed>.jsonl`; rows already there are not run again.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseProfile, type BugReport } from "../packages/core/src/index";
import { createDecisionEngine } from "../packages/decider/src/index";
import { createPiiScrubber } from "../packages/integrations/src/index";
import { classify, createChatModel, runTriage } from "../packages/pipeline/src/index";
import type { DatasetRow } from "./dataset";

/** Free LLM tiers limit requests per minute; a report takes up to three. */
const MIN_MS_PER_REPORT = 12_000;
/** The threshold of the profile for a yes to "complete". */
const COMPLETE_THRESHOLD = 0.6;

const option = (name: string, fallback: number) => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : Number(process.argv[at + 1]);
};
const size = option("size", 100);
const seed = option("seed", 1);
const raw = process.argv.includes("--raw");
const tagAt = process.argv.indexOf("--tag");
const tag = tagAt === -1 ? "" : `-${process.argv[tagAt + 1]}`;
const name = `sample-${size}-${seed}${raw ? "-raw" : ""}${tag}`;

const at = (path: string) => new URL(path, import.meta.url);
const lines = <T>(url: URL): T[] =>
  readFileSync(url, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as T);

/** Text-only rows of the evaluation split, keeping the language proportions. */
function sample(rows: DatasetRow[]): DatasetRow[] {
  let state = seed;
  const random = () => (state = (state * 48271) % 2147483647) / 2147483647;
  const pool = rows.filter((r) => r.split === "eval" && r.images.length === 0);
  const shares: [string, number][] = [["es", 0.6], ["en", 0.3], ["pt", 0.05], ["fr", 0.05]];
  return shares.flatMap(([language, share]) =>
    pool
      .filter((r) => r.language === language)
      .map((row) => ({ row, key: random() }))
      .sort((a, b) => a.key - b.key)
      .slice(0, Math.round(size * share))
      .map(({ row }) => row),
  );
}

interface Result {
  id: string;
  language: string;
  detected: string | null;
  flags: string[];
  labels: DatasetRow["labels"];
  predicted: {
    layer: string;
    layerConfidence: number;
    service: string;
    serviceConfidence: number;
    severity: string;
    complete: number;
    blocked: number;
  };
  ms: number;
  /** What the Decider was told, to try other questions without calling the language model again. */
  input?: { text: string; extraction: unknown };
}

/** Chance that a positive case scores above a negative one: 1 is perfect, 0.5 is chance. */
function auc(results: Result[], key: "complete" | "blocked"): string {
  const positive = results.filter((r) => r.labels[key]).map((r) => r.predicted[key]);
  const negative = results.filter((r) => !r.labels[key]).map((r) => r.predicted[key]);
  let wins = 0;
  for (const p of positive) for (const n of negative) wins += p > n ? 1 : p === n ? 0.5 : 0;
  return (wins / (positive.length * negative.length)).toFixed(2);
}

const percent = (hits: number, total: number) => (total === 0 ? "-" : `${((100 * hits) / total).toFixed(0)} % (${hits}/${total})`);

function summarize(results: Result[]): string {
  const share = (test: (r: Result) => boolean, rows = results) => percent(rows.filter(test).length, rows.length);
  const majority = (key: "layer" | "service" | "severity") => {
    const counts = new Map<string, number>();
    for (const r of results) counts.set(r.labels[key], (counts.get(r.labels[key]) ?? 0) + 1);
    const [label, n] = [...counts].sort((a, b) => b[1] - a[1])[0]!;
    return `${percent(n, results.length)} by always answering \`${label}\``;
  };
  const levels = ["cosmetic", "minor", "major", "critical"];
  const layerOk = (r: Result) => r.predicted.layer === r.labels.layer;
  const serviceOk = (r: Result) => r.predicted.service === r.labels.service;

  const byLanguage = ["es", "en", "pt", "fr"].map((language) => {
    const rows = results.filter((r) => r.language === language);
    return `| ${language} | ${rows.length} | ${share(layerOk, rows)} | ${share(serviceOk, rows)} |`;
  });
  const layers = [...new Set(results.map((r) => r.labels.layer))].sort().map((layer) => {
    const rows = results.filter((r) => r.labels.layer === layer);
    const confused = new Map<string, number>();
    for (const r of rows) if (!layerOk(r)) confused.set(r.predicted.layer, (confused.get(r.predicted.layer) ?? 0) + 1);
    const most = [...confused].sort((a, b) => b[1] - a[1]).slice(0, 2);
    return `| ${layer} | ${share(layerOk, rows)} | ${most.map(([name, n]) => `${name} (${n})`).join(", ") || "-"} |`;
  });
  const confident = (key: "layerConfidence" | "serviceConfidence", ok: (r: Result) => boolean, threshold: number) => {
    const rows = results.filter((r) => r.predicted[key] >= threshold);
    return `${percent(rows.length, results.length)} | ${share(ok, rows)}`;
  };

  return [
    `Sample of ${results.length} text-only reports from the evaluation split (seed ${seed}).`,
    raw ? "The Decider received the original text, without translation or extraction." : "Full text pipeline.",
    "",
    "| Question | Correct | Baseline |",
    "|---|---|---|",
    `| Language detected | ${share((r) => r.detected === r.language)} | - |`,
    `| Layer | ${share(layerOk)} | ${majority("layer")} |`,
    `| Service | ${share(serviceOk)} | ${majority("service")} |`,
    `| Severity, exact level | ${share((r) => r.predicted.severity === r.labels.severity)} | ${majority("severity")} |`,
    `| Severity, at most one level off | ${share((r) => Math.abs(levels.indexOf(r.predicted.severity) - levels.indexOf(r.labels.severity)) <= 1)} | - |`,
    `| Complete (yes at ${COMPLETE_THRESHOLD}) | ${share((r) => r.predicted.complete >= COMPLETE_THRESHOLD === r.labels.complete)} | ${share((r) => r.labels.complete)} by always answering yes |`,
    `| Blocked (yes at 0.5) | ${share((r) => r.predicted.blocked >= 0.5 === r.labels.blocked)} | - |`,
    "",
    `Ranking quality (AUC), whatever the threshold: complete ${auc(results, "complete")}, blocked ${auc(results, "blocked")}.`,
    "",
    "| Language | Reports | Layer | Service |",
    "|---|---|---|---|",
    ...byLanguage,
    "",
    "| True layer | Correct | Most common wrong answers |",
    "|---|---|---|",
    ...layers,
    "",
    "| Confidence at least | Reports (layer) | Layer correct | Reports (service) | Service correct |",
    "|---|---|---|---|---|",
    ...[0.5, 0.7, 0.85].map(
      (t) => `| ${t} | ${confident("layerConfidence", layerOk, t)} | ${confident("serviceConfidence", serviceOk, t)} |`,
    ),
    "",
    `Reports with a failure flag: ${results.filter((r) => r.flags.length > 0).length}. Median time per report: ${(
      [...results].sort((a, b) => a.ms - b.ms)[Math.floor(results.length / 2)]!.ms / 1000
    ).toFixed(0)} s.`,
    "",
  ].join("\n");
}

const profileResult = parseProfile(readFileSync(at("../examples/demo-shop/system-profile.yaml"), "utf8"));
if (!profileResult.ok) throw new Error("the demo profile must be valid");
const profile = profileResult.profile;

process.loadEnvFile(at("../deploy/.env"));
const decider = createDecisionEngine();
const deps = raw ? undefined : { model: createChatModel(), decider, pii: createPiiScrubber() };

mkdirSync(at("./results/"), { recursive: true });
const output = at(`./results/${name}.jsonl`);
const done = new Map((existsSync(output) ? lines<Result>(output) : []).map((r) => [r.id, r]));
const rows = sample(lines<DatasetRow>(at("./dataset.jsonl")));

let failuresInARow = 0;
for (const [index, row] of rows.entries()) {
  if (done.has(row.id)) continue;
  const started = Date.now();
  const report: BugReport = {
    id: row.id,
    channel: { kind: "api", workspaceId: "eval", channelId: "eval", threadId: row.id, messageId: row.id },
    reporter: { externalId: "eval" },
    receivedAt: new Date().toISOString(),
    originalText: row.text,
    attachments: [],
    followUps: [],
    flags: [],
  };
  const outcome = deps
    ? await runTriage(report, profile, deps)
    : { report, classification: await classify(decider, profile, { extraction: null, text: row.text }) };
  const c = outcome.classification;
  if (!c || outcome.report.flags.length > 0) {
    // Failed calls would count as wrong answers: they are not saved, so a later run retries them.
    console.log(`${row.id}: failed (${outcome.report.flags.join(", ")})`);
    if (++failuresInARow === 3) {
      console.error("Three failures in a row (quota or a service down?). Stopping; run again to resume.");
      process.exit(1);
    }
  } else {
    failuresInARow = 0;
    const result: Result = {
      id: row.id,
      language: row.language,
      detected: outcome.report.language ?? null,
      flags: outcome.report.flags,
      labels: row.labels,
      predicted: {
        layer: c.layer.value,
        layerConfidence: c.layer.confidence,
        service: c.service.value,
        serviceConfidence: c.service.confidence,
        severity: c.severity.label,
        complete: c.complete,
        blocked: c.blocked,
      },
      ms: Date.now() - started,
      ...("extraction" in outcome
        ? { input: { text: outcome.report.textEn ?? row.text, extraction: outcome.extraction } }
        : {}),
    };
    done.set(row.id, result);
    appendFileSync(output, `${JSON.stringify(result)}\n`);
    console.log(`${index + 1}/${rows.length} ${row.id}: ${result.predicted.layer} (label ${row.labels.layer})`);
  }
  const wait = raw ? 0 : MIN_MS_PER_REPORT - (Date.now() - started);
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
}

const results = rows.flatMap((row) => done.get(row.id) ?? []);
const summary = summarize(results);
writeFileSync(at(`./results/${name}.md`), summary);
console.log(`\n${summary}`);
