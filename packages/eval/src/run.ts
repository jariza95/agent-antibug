/** Runs the real triage pipeline over the dataset, once per configuration (R16.1). */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Model, ModelStreamEvent } from "@strands-agents/sdk";
import type { BugReport, SystemProfile } from "@antibug/core";
import type { Answer, DecisionEngine, DecisionResponse } from "@antibug/decider";
import { sanitizeImages, type ImageRedactor, type PiiScrubber } from "@antibug/integrations";
import { runTriage } from "@antibug/pipeline";
import { CachedEngine, CachedModel, JsonlCache, throttle, type Calls } from "./cache";
import type { DatasetRow } from "./dataset";

export type DeciderInput = "translated" | "original";

export interface Configuration {
  /** Name of the Decider model, as shown in the report. */
  model: string;
  input: DeciderInput;
  /** `false` runs the reports with screenshots without sending them to the Decider. */
  sendImages: boolean;
}

export interface EvalRecord extends Configuration {
  id: string;
  language: DatasetRow["language"];
  split: DatasetRow["split"];
  hasImage: boolean;
  labels: DatasetRow["labels"];
  known?: DatasetRow["known"];
  detected: string | null;
  flags: string[];
  /** `null` when the pipeline did not get to the Decider. */
  answers: Record<string, Answer> | null;
  /** What deduplication compares. */
  facts: { symptom: string; errorMessages: string[] } | null;
}

export interface EvalDeps {
  llm: Model;
  vision?: Model;
  /** One per Decider model to compare (R16.5). */
  deciders: Record<string, DecisionEngine>;
  pii: PiiScrubber;
  redact: ImageRedactor;
  /** Needed to measure deduplication. */
  embed?: (text: string) => Promise<number[]>;
}

export interface RunOptions {
  rows: DatasetRow[];
  /** Folder of the dataset file, where the image paths start. */
  datasetDir: URL;
  profile: SystemProfile;
  inputs: DeciderInput[];
  deps: EvalDeps;
  cacheDir: string;
  concurrency?: number;
  /** Real calls to the language model per minute; 0 for no limit. */
  llmPerMinute?: number;
  /** Also run the reports with screenshots without sending the image to the Decider. */
  compareImages?: boolean;
  log?: (message: string) => void;
}

export interface RunResult {
  records: EvalRecord[];
  /** Reports left out because a service failed. */
  failed: number;
  /** The run ended early after several failures in a row. */
  stopped: boolean;
}

const MAX_FAILURES_IN_A_ROW = 3;

/** A fixed random order, so that a run that stops early has still measured a fair sample. */
export function runOrder(rows: readonly DatasetRow[]): DatasetRow[] {
  const key = (row: DatasetRow) => createHash("sha256").update(row.id).digest("hex");
  return [...rows].sort((a, b) => key(a).localeCompare(key(b)));
}

export async function runEvaluation(options: RunOptions): Promise<RunResult> {
  const { profile, deps, log = () => {} } = options;
  const llmCache = new JsonlCache<ModelStreamEvent[]>(join(options.cacheDir, "llm.jsonl"));
  const deciderCache = new JsonlCache<DecisionResponse>(join(options.cacheDir, "decider.jsonl"));
  const wait = throttle(options.llmPerMinute ?? 0);

  async function triage(row: DatasetRow, config: Configuration): Promise<EvalRecord | null> {
    const calls: Calls = { failed: false };
    const engine = new CachedEngine(deps.deciders[config.model]!, deciderCache, calls);
    const cached = (model: Model) => new CachedModel(model, llmCache, calls, wait);
    const inputs = row.images.map((path) => readFileSync(fileURLToPath(new URL(path, options.datasetDir))));
    const images = await sanitizeImages(inputs, row.id, profile.images);
    const report: BugReport = {
      id: row.id,
      channel: { kind: "api", workspaceId: "eval", channelId: "eval", threadId: row.id, messageId: row.id },
      reporter: { externalId: "eval" },
      receivedAt: "2026-01-01T00:00:00.000Z",
      originalText: row.text,
      // The ids are random; fixed ones keep the runs equal.
      attachments: images.attachments.map((a, i) => ({ ...a, id: `${row.id}-${i}` })),
      followUps: [],
      flags: [],
    };
    const data = new Map(images.attachments.map((a, i) => [`${row.id}-${i}`, images.data.get(a.id)!]));
    const outcome = await runTriage(
      report,
      {
        ...profile,
        decider: { ...profile.decider, input: config.input },
        images: { ...profile.images, sendToDecider: config.sendImages },
      },
      { model: cached(deps.llm), decider: engine, pii: deps.pii, redact: deps.redact, ...(deps.vision ? { vision: () => cached(deps.vision!) } : {}) },
      data,
    );
    const { flags } = outcome.report;
    // A failed service would count as a wrong answer: leave the report for a later run.
    if (calls.failed || flags.includes("pii_unavailable")) return null;
    return {
      ...config,
      id: row.id,
      language: row.language,
      split: row.split,
      hasImage: row.images.length > 0,
      labels: row.labels,
      ...(row.known ? { known: row.known } : {}),
      detected: outcome.report.language ?? null,
      flags,
      answers: flags.includes("classification_failed") ? null : (engine.last?.answers ?? null),
      facts: outcome.extraction && { symptom: outcome.extraction.symptom, errorMessages: outcome.extraction.errorMessages },
    };
  }

  const configurations = (row: DatasetRow): Configuration[] =>
    Object.keys(deps.deciders).flatMap((model) =>
      options.inputs.flatMap((input) => [
        { model, input, sendImages: profile.images.sendToDecider },
        ...(options.compareImages && row.images.length > 0 && profile.images.sendToDecider
          ? [{ model, input, sendImages: false }]
          : []),
      ]),
    );

  const queue = runOrder(options.rows);
  const records: EvalRecord[] = [];
  let next = 0;
  let done = 0;
  let failed = 0;
  let inARow = 0;
  const stopped = () => inARow >= MAX_FAILURES_IN_A_ROW;

  async function worker(): Promise<void> {
    while (next < queue.length && !stopped()) {
      const row = queue[next++]!;
      const results: EvalRecord[] = [];
      for (const config of configurations(row)) {
        const record = await triage(row, config);
        if (!record) break;
        results.push(record);
      }
      done++;
      // A report counts only when every configuration ran, so that they compare the same reports.
      if (results.length === configurations(row).length) {
        inARow = 0;
        records.push(...results);
        log(`${done}/${queue.length} ${row.id}`);
      } else {
        inARow++;
        failed++;
        log(`${done}/${queue.length} ${row.id}: a service failed`);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 1) }, worker));
  return { records, failed, stopped: stopped() };
}
