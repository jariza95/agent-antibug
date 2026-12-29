/**
 * Precision and recall of deduplication against `dup_group` (design.md §11). Reports are grouped
 * one at a time, as they would arrive: each is compared with the first report of every group.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { IncidentCandidate, SystemProfile } from "@antibug/core";
import type { DecisionEngine, DecisionResponse } from "@antibug/decider";
import { confirmDuplicate, embeddingText } from "@antibug/pipeline";
import { CachedEngine, JsonlCache } from "./cache";
import type { EvalRecord } from "./run";

export interface Pairs {
  /** Pairs put together that are the same bug, over all pairs put together. */
  precision: number | null;
  /** Pairs of the same bug that were put together, over all pairs of the same bug. */
  recall: number | null;
}

export interface DuplicateResult {
  reports: number;
  groups: number;
  /** Pairs of reports with the same `dup_group`. */
  samePairs: number;
  /** The whole process: similar enough and confirmed by the Decider. */
  confirmed: Pairs;
  minSimilarity: number;
  /** Share of pairs at or above `minSimilarity`, to choose that setting. */
  similar: { sameBug: number | null; otherBug: number | null };
}

export function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let squareA = 0;
  let squareB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    squareA += a[i]! * a[i]!;
    squareB += b[i]! * b[i]!;
  }
  return dot / (Math.sqrt(squareA * squareB) || 1);
}

/** Pairwise precision and recall of a grouping against the labels. */
export function pairwise(predicted: readonly (string | number)[], actual: readonly string[]): Pairs & { samePairs: number } {
  let both = 0;
  let together = 0;
  let same = 0;
  for (let i = 0; i < actual.length; i++) {
    for (let j = i + 1; j < actual.length; j++) {
      const isSame = actual[i] === actual[j];
      const isTogether = predicted[i] === predicted[j];
      if (isSame) same++;
      if (isTogether) together++;
      if (isSame && isTogether) both++;
    }
  }
  return { precision: together ? both / together : null, recall: same ? both / same : null, samePairs: same };
}

export interface DuplicateOptions {
  profile: SystemProfile;
  embed: (text: string) => Promise<number[]>;
  decider: DecisionEngine;
  cacheDir: string;
  log?: (message: string) => void;
}

export async function evaluateDuplicates(records: readonly EvalRecord[], options: DuplicateOptions): Promise<DuplicateResult> {
  const { profile, log = () => {} } = options;
  const embeddings = new JsonlCache<number[]>(join(options.cacheDir, "embeddings.jsonl"));
  const decider = new CachedEngine(options.decider, new JsonlCache<DecisionResponse>(join(options.cacheDir, "decider.jsonl")), {
    failed: false,
  });
  const embed = async (text: string) => {
    const key = createHash("sha256").update(text).digest("hex");
    const known = embeddings.get(key);
    if (known) return known;
    const embedding = await options.embed(text);
    embeddings.set(key, embedding);
    return embedding;
  };

  const groups: { embedding: number[]; candidate: IncidentCandidate }[] = [];
  const predicted: number[] = [];
  const labels: string[] = [];
  const vectors: number[][] = [];
  const usable = records.filter((r) => r.facts);
  for (const [index, record] of usable.entries()) {
    const facts = record.facts!;
    const embedding = await embed(embeddingText(facts));
    const similar = groups
      .map((group, id) => ({ id, group, similarity: cosine(group.embedding, embedding) }))
      .filter((g) => g.similarity >= profile.dedup.minSimilarity)
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, profile.dedup.maxCandidates);
    const found = await confirmDuplicate(
      decider,
      profile,
      facts,
      similar.map((g) => ({ ...g.group.candidate, similarity: g.similarity })),
    );
    let id = found ? Number(found.candidate.incidentId) : -1;
    if (id < 0) {
      id = groups.length;
      const service = record.answers?.["service"];
      groups.push({
        embedding,
        candidate: {
          incidentId: String(id),
          similarity: 1,
          title: facts.symptom,
          serviceId: service?.type === "choice" ? service.choice : "unknown",
          symptom: facts.symptom,
          errorMessages: facts.errorMessages,
          severity: { level: 0, label: "cosmetic" },
          blocked: [],
          frustration: [],
          reportCount: 1,
          hasWorkaround: false,
          errorRate: 0,
          route: { route: "human", ruleId: "human_default", explanation: "" },
        },
      });
    }
    predicted.push(id);
    labels.push(record.labels.dup_group);
    vectors.push(embedding);
    log(`duplicates ${index + 1}/${usable.length}`);
  }

  let same = 0;
  let sameSimilar = 0;
  let other = 0;
  let otherSimilar = 0;
  for (let i = 0; i < labels.length; i++) {
    for (let j = i + 1; j < labels.length; j++) {
      const similar = cosine(vectors[i]!, vectors[j]!) >= profile.dedup.minSimilarity;
      if (labels[i] === labels[j]) {
        same++;
        if (similar) sameSimilar++;
      } else {
        other++;
        if (similar) otherSimilar++;
      }
    }
  }
  const { samePairs, ...confirmed } = pairwise(predicted, labels);
  return {
    reports: usable.length,
    groups: groups.length,
    samePairs,
    confirmed,
    minSimilarity: profile.dedup.minSimilarity,
    similar: { sameBug: same ? sameSimilar / same : null, otherBug: other ? otherSimilar / other : null },
  };
}

const share = (value: number | null) => (value === null ? "-" : `${(100 * value).toFixed(0)} %`);

export function duplicatesSection(result: DuplicateResult): string {
  return [
    "## Deduplication",
    "",
    `${result.reports} reports, ${result.samePairs} pairs of the same bug, ${result.groups} incidents opened. ` +
      "The time window is not applied.",
    "",
    "| Measure | Value |",
    "|---|---|",
    `| Precision: pairs put together that are the same bug | ${share(result.confirmed.precision)} |`,
    `| Recall: pairs of the same bug put together | ${share(result.confirmed.recall)} |`,
    `| Same-bug pairs with a similarity of ${result.minSimilarity} or more | ${share(result.similar.sameBug)} |`,
    `| Different-bug pairs with a similarity of ${result.minSimilarity} or more | ${share(result.similar.otherBug)} |`,
    "",
  ].join("\n");
}
