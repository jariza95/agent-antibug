/** Whether a report describes the bug of an open incident (R9.1 to R9.4). */
import type { Extraction, IncidentCandidate, SystemProfile } from "@antibug/core";
import { dedupQuestion, type DecisionEngine } from "@antibug/decider";

export interface CandidateOptions {
  windowHours: number;
  minSimilarity: number;
  maxCandidates: number;
}

export interface DedupDeps {
  embed: (text: string) => Promise<number[]>;
  /** Open incidents similar enough, the most similar first. */
  candidates: (embedding: number[], options: CandidateOptions) => Promise<IncidentCandidate[]>;
}

export interface Duplicate {
  candidate: IncidentCandidate;
  probability: number;
}

/** What is compared: the facts in English, the same for every language of origin. */
export const embeddingText = (extraction: Pick<Extraction, "symptom" | "errorMessages">): string =>
  [extraction.symptom, ...extraction.errorMessages].join("\n");

/** The candidate with the highest probability of being the same bug, if it passes the threshold. */
export async function confirmDuplicate(
  decider: DecisionEngine,
  profile: SystemProfile,
  report: Pick<Extraction, "symptom" | "errorMessages">,
  candidates: readonly IncidentCandidate[],
): Promise<Duplicate | null> {
  let best: Duplicate | null = null;
  for (const candidate of candidates) {
    const { answers } = await decider.evaluate({
      state: {
        system: profile.project.description,
        new_report: { symptom: report.symptom, error_messages: report.errorMessages },
        existing_incident: {
          title: candidate.title,
          symptom: candidate.symptom,
          error_messages: candidate.errorMessages,
          service: candidate.serviceId,
        },
      },
      questions: { same_bug: dedupQuestion() },
    });
    const answer = answers["same_bug"];
    if (answer?.type !== "noul") throw new Error("expected a yes/no answer");
    if (answer.noul > profile.thresholds.dedup && answer.noul > (best?.probability ?? 0)) {
      best = { candidate, probability: answer.noul };
    }
  }
  return best;
}
