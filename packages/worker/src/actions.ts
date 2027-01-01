/** What an incident sets off, according to its route: page alert, fix job and GitHub issue or comment. */
import type { ChannelRegistry } from "@antibug/channels";
import { buildComment, buildCorrectionComment, buildIssue, scrubSecrets, type SystemProfile } from "@antibug/core";
import type { Store } from "@antibug/db";
import type { TriageQueue } from "@antibug/integrations";
import { runResolution, type ResolutionDeps } from "./resolution";

/** `tracker` is `null` while GitHub is not configured. */
export interface ActionDeps extends ResolutionDeps {
  store: ResolutionDeps["store"] & Pick<Store, "getIncidentActions" | "recordPage" | "recordIssue" | "recordComment">;
  queue: Pick<TriageQueue, "notify" | "fix">;
  channels: ChannelRegistry;
}

export async function runIncidentActions(incidentId: string, profile: SystemProfile, deps: ActionDeps): Promise<void> {
  const incident = await deps.store.getIncidentActions(incidentId);
  if (!incident) return;

  const resolved = incident.status === "resolved";
  if (resolved) await runResolution(incidentId, deps);

  // The alert goes first: it must not wait for GitHub.
  if (!resolved && incident.route.route === "page" && !incident.paged) {
    const channel = profile.routing.pageChannel;
    if (!channel || !deps.channels.has(channel.kind)) {
      deps.log("warn", "nobody was paged: there is no page channel that can be written to", { incidentId });
    } else {
      const service = profile.services.find((s) => s.id === incident.serviceId);
      const text = [
        `[${incident.urgency.priority}] ${incident.title}`,
        `Service: ${service?.name ?? "unknown"}. ${incident.route.explanation}`,
        incident.urgency.explanation,
        ...(service ? [`Owners: ${service.owners.join(" ")}`] : []),
      ].join("\n");
      await deps.queue.notify({ reportId: incident.reportId, kind: "page", text: scrubSecrets(text), channel }, "page");
      await deps.store.recordPage(incidentId);
    }
  }

  // Without GitHub there is nowhere to open a Pull Request.
  if (!deps.tracker) return;
  // The fix links to the issue, so it is queued once there is one.
  const fix = !resolved && incident.route.route === "ai_fix";
  if (!incident.issue) {
    if (resolved) return;
    const issue = await deps.tracker.upsertIssue(buildIssue(incident, profile));
    const covered = [...incident.pending.map((p) => p.reportId), ...incident.corrections.map((c) => c.correctionId)];
    await deps.store.recordIssue(incidentId, issue, covered);
    deps.log("info", "issue created", { incidentId, repo: issue.repo, issue: issue.number });
    if (fix) await deps.queue.fix(incidentId);
    return;
  }
  if (fix) await deps.queue.fix(incidentId);
  for (const report of incident.pending) {
    const { urgency, reportCount } = incident;
    await deps.tracker.updateIssue(incident.issue, buildComment({ ...report, incidentId, urgency, reportCount }));
    await deps.store.recordComment(incidentId, report.reportId);
    deps.log("info", "issue updated", { incidentId, issue: incident.issue.number });
  }
  for (const correction of incident.corrections) {
    const { serviceId, layer, urgency } = incident;
    await deps.tracker.updateIssue(incident.issue, buildCorrectionComment({ ...correction, serviceId, layer, urgency }));
    await deps.store.recordComment(incidentId, correction.correctionId);
    deps.log("info", "correction on the issue", { incidentId, issue: incident.issue.number });
  }
}
