/** What a resolved incident sets off: telling its reporters and writing what was learnt (R14.2, R14.3). */
import { resolvedMessage, type ChannelRegistry } from "@antibug/channels";
import type { ChannelKind } from "@antibug/core";
import type { Store } from "@antibug/db";
import type { IssueTracker, TriageQueue } from "@antibug/integrations";
import type { KnowledgeSummary, ResolvedBug } from "@antibug/pipeline";

export interface ResolutionDeps {
  store: Pick<Store, "getResolution" | "markNotificationQueued" | "saveKnowledge">;
  queue: Pick<TriageQueue, "notify">;
  channels: ChannelRegistry;
  tracker: IssueTracker | null;
  /** Without it, messages go in English. */
  translate?: (english: string, language: string) => Promise<string>;
  /** Without it, nothing is added to the knowledge base. */
  learn?: (bug: ResolvedBug) => Promise<KnowledgeSummary>;
  log: (level: "info" | "warn" | "error", message: string, fields?: object) => void;
}

export async function runResolution(incidentId: string, deps: ResolutionDeps): Promise<void> {
  const resolution = await deps.store.getResolution(incidentId);
  if (!resolution) return;

  // Reporters first: they do not wait for the knowledge base.
  const texts = new Map<string, string>();
  for (const pending of resolution.notifications) {
    // A channel that cannot be written to now stays pending.
    if (!deps.channels.has(pending.channelKind as ChannelKind)) continue;
    let text = texts.get(pending.language);
    if (text === undefined) {
      text = resolvedMessage();
      if (pending.language !== "en" && deps.translate) {
        try {
          text = await deps.translate(text, pending.language);
        } catch (error) {
          deps.log("warn", "the message could not be translated", { incidentId, reason: (error as Error).message });
        }
      }
      texts.set(pending.language, text);
    }
    // One message per report and resolution.
    const key = `resolved.${Date.parse(resolution.resolvedAt)}`;
    await deps.queue.notify({ reportId: pending.reportId, kind: "resolved", text }, key);
    await deps.store.markNotificationQueued(pending.id);
  }

  if (!resolution.needsKnowledge || !deps.learn) return;
  const notes =
    deps.tracker && resolution.issue
      ? await deps.tracker.readResolution(resolution.issue, resolution.pullRequests)
      : { pullRequests: [], comments: [] };
  const summary = await deps.learn({
    symptom: resolution.symptom ?? resolution.title,
    errorMessages: resolution.errorMessages,
    ...notes,
  });
  await deps.store.saveKnowledge(incidentId, { ...summary, prUrl: resolution.pullRequests.at(-1)?.url ?? null });
  deps.log("info", "knowledge entry written", { incidentId });
}
