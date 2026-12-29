/** Looks up production errors before and after classifying (R5.9, design.md §3.10). */
import { errorRate, scrubSecrets, type ErrorIssue, type ObservabilityEvidence, type SystemProfile } from "@antibug/core";
import { triageQuestions, type DecisionEngine } from "@antibug/decider";
import type { ObservabilityProvider, PiiScrubber } from "@antibug/integrations";
import { buildState, type ReportForState } from "./classify";

/** Services looked up before classifying. */
const CANDIDATES = 2;

export interface EvidenceDeps {
  provider: ObservabilityProvider;
  decider: DecisionEngine;
  pii: PiiScrubber;
  log?: (node: string, message: string) => void;
}

/** The most likely services, asked before the evidence is known. */
export async function candidateServices(
  decider: DecisionEngine,
  profile: SystemProfile,
  report: ReportForState,
): Promise<string[]> {
  const { service } = triageQuestions(profile);
  const { answers } = await decider.evaluate({ state: buildState(profile, report), questions: { candidate_service: service! } });
  const answer = answers["candidate_service"];
  if (answer?.type !== "choice") throw new Error("expected a choice");
  return Object.entries(answer.probabilities)
    .filter(([id]) => id !== "unknown")
    .sort(([, a], [, b]) => b - a)
    .slice(0, CANDIDATES)
    .map(([id]) => id);
}

/**
 * The evidence of one service, without personal data. Never rejects: a provider that fails gives
 * `unavailable` (R10.4).
 */
export async function lookUp(
  deps: EvidenceDeps,
  profile: SystemProfile,
  serviceId: string,
  around: Date,
): Promise<ObservabilityEvidence | null> {
  const service = profile.services.find((s) => s.id === serviceId);
  if (!service) return null;
  const { windowMinutes, errorEventsCap: cap } = profile.observability;
  try {
    const evidence = await deps.provider.findEvidence({ service, around, windowMinutes, cap });
    // Error messages often quote user data: they are scrubbed like the text of a report.
    const clean = async (text: string) => scrubSecrets((await deps.pii.anonymize(text)).text);
    const issues: ErrorIssue[] = [];
    for (const issue of evidence.issues) {
      issues.push({
        ...issue,
        title: await clean(issue.title),
        errorType: issue.errorType === null ? null : await clean(issue.errorType),
      });
    }
    return { ...evidence, issues };
  } catch (error) {
    deps.log?.("evidence", error instanceof Error ? error.message : String(error));
    return { provider: deps.provider.name, status: "unavailable", issues: [], events: 0, errorRate: errorRate(0, cap), windowMinutes };
  }
}

/** What the Decider is told: the most frequent errors of the services looked up. */
export function evidenceForState(found: ReadonlyMap<string, ObservabilityEvidence>): Record<string, unknown> | null {
  const issues = [...found].flatMap(([service, evidence]) =>
    evidence.issues.map((i) => ({ service, title: i.title, events: i.events, users: i.usersAffected })),
  );
  return issues.length > 0 ? { [[...found.values()][0]!.provider]: issues } : null;
}
