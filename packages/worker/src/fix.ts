/** The job of one incident routed to the AI: attempts the fix and records how it ended (R12). */
import { buildFixComment, scrubSecrets, type SystemProfile } from "@antibug/core";
import type { IncidentActions, Store } from "@antibug/db";
import type { FixRequest, FixResult } from "@antibug/fixer";
import type { AttachmentStore, IssueTracker } from "@antibug/integrations";

export interface FixJobDeps {
  store: Pick<Store, "getIncidentActions" | "startFixAttempt" | "finishFixAttempt" | "giveToPerson">;
  storage: Pick<AttachmentStore, "put">;
  tracker: Pick<IssueTracker, "updateIssue">;
  attempt: (request: FixRequest) => Promise<FixResult>;
  log: (level: "info" | "warn" | "error", message: string, fields?: object) => void;
}

/** What the reports say; everything here is already without personal data. */
export function fixReport(incident: IncidentActions): string {
  const extraction = incident.extraction;
  const environment = Object.entries(extraction?.environment ?? {}).filter(([, v]) => v);
  return [
    `Title: ${incident.title}`,
    extraction && `Symptom: ${extraction.symptom}`,
    extraction?.expected && `Expected: ${extraction.expected}`,
    extraction?.actual && `Actual: ${extraction.actual}`,
    extraction?.steps.length && `Steps:\n${extraction.steps.join("\n")}`,
    extraction?.errorMessages.length && `Error messages:\n${extraction.errorMessages.join("\n")}`,
    environment.length && `Environment: ${environment.map(([k, v]) => `${k} ${v}`).join(", ")}`,
    incident.screenshots.length && `Screenshots show:\n${incident.screenshots.join("\n")}`,
    incident.evidence?.issues.length && `Production errors:\n${incident.evidence.issues.map((e) => e.title).join("\n")}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export async function runFixJob(incidentId: string, profile: SystemProfile, deps: FixJobDeps): Promise<void> {
  const incident = await deps.store.getIncidentActions(incidentId);
  // Resolved, corrected or given to a person since it was queued.
  if (!incident || incident.route.route !== "ai_fix" || !incident.issue || incident.status === "resolved") return;
  const service = profile.services.find((s) => s.id === incident.serviceId);
  if (!service) return;
  const attemptId = await deps.store.startFixAttempt(incidentId);
  if (!attemptId) return;

  const result = await deps.attempt({
    incidentId,
    title: incident.title,
    report: fixReport(incident),
    issue: incident.issue,
    service,
    budget: profile.aiFix,
  });

  let logsKey: string | null = `fixes/${attemptId}.log`;
  try {
    await deps.storage.put(logsKey, Buffer.from(scrubSecrets(result.log), "utf8"), "text/plain");
  } catch (error) {
    deps.log("warn", "the log of the fix could not be stored", { incidentId, reason: (error as Error).message });
    logsKey = null;
  }
  const { status, reason, diff, filesTouched, newTests, reasoning, risks, tokensUsed, durationMs } = result;
  await deps.store.finishFixAttempt(attemptId, {
    status,
    diff: scrubSecrets(diff),
    filesTouched,
    newTests,
    reasoning,
    risks,
    tokensUsed,
    durationMs,
    prUrl: result.prUrl ?? null,
    logsKey,
  });
  if (status !== "pr_opened") await deps.store.giveToPerson(incidentId, `The automatic fix failed: ${reason}`);
  deps.log("info", "fix attempt ended", { incidentId, status, tokensUsed });
  await deps.tracker.updateIssue(incident.issue, buildFixComment({ attemptId, reason, ...(result.prUrl ? { pullRequest: result.prUrl } : {}) }));
}
