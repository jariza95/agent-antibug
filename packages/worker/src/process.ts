/** Triage of one queued report: files, graph, saving and the message to the reporter. */
import { followUpMessage, regressionMessage, summaryMessage, type ChannelRegistry } from "@antibug/channels";
import { missingFields, needsReview, VERSION, type SystemProfile } from "@antibug/core";
import type { Store } from "@antibug/db";
import { MAX_ATTEMPTS, type AttachmentStore, type TriageJob, type TriageQueue } from "@antibug/integrations";
import { fromEnglish, runTriage, type TriageDeps } from "@antibug/pipeline";
import { saveFiles } from "./attachments";
import { RecordingEngine } from "./record";

/** After this many attempts a report goes on with conservative values, or without a file (design.md §9). */
const DECIDER_ATTEMPTS = 3;
const HOUR_MS = 3_600_000;

export interface ProcessDeps {
  store: Pick<Store, "loadReport" | "saveTriage" | "addAttachments" | "expireFollowUp">;
  storage: Pick<AttachmentStore, "get" | "put">;
  queue: Pick<TriageQueue, "enqueue" | "notify" | "act">;
  /** Channels that can be written to. Reports of other channels get no questions or messages. */
  channels: ChannelRegistry;
  triage: TriageDeps;
  /** Name of the language model behind `antibug-chat`, for the record (R21.2). */
  llmModel: string;
}

/** The job failed for now and should be tried again later. */
export class RetryLater extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RetryLater";
  }
}

export type Outcome =
  | { status: "done"; incidentId: string | null }
  | { status: "awaiting_info" }
  | { status: "skipped" }
  | { status: "dead"; reason: string };

/** A message in the language of the reporter; in English if it cannot be translated. */
async function translated(deps: ProcessDeps, english: string, language: string | undefined): Promise<string> {
  if (!language || language === "en") return english;
  try {
    return await fromEnglish(deps.triage.model, english, language);
  } catch (error) {
    deps.triage.log?.("reply", (error as Error).message);
    return english;
  }
}

export async function processReport(
  job: TriageJob,
  attempt: number,
  profile: SystemProfile,
  deps: ProcessDeps,
): Promise<Outcome> {
  const { reportId, timeoutRound } = job;
  if (timeoutRound !== undefined && !(await deps.store.expireFollowUp(reportId, timeoutRound))) return { status: "skipped" };

  let loaded = await deps.store.loadReport(reportId);
  if (!loaded) return { status: "skipped" };
  const adapter = deps.channels.get(loaded.report.channel.kind);

  if (job.files && adapter?.fetchAttachment) {
    const log = (message: string) => deps.triage.log?.("attachments", message);
    const fetchFile = adapter.fetchAttachment.bind(adapter);
    const saved = await saveFiles(loaded, job.files, fetchFile, profile.images, deps, attempt >= DECIDER_ATTEMPTS, log);
    if (!saved) throw new RetryLater("a file could not be downloaded");
    loaded = (await deps.store.loadReport(reportId))!;
  }
  // Already done: nothing to repeat. A reply also wakes up a report waiting for it.
  const pending = loaded.status === "queued" || (loaded.status === "awaiting_info" && job.followUpId !== undefined);
  if (!pending) return { status: "skipped" };
  const started = performance.now();

  const images = new Map<string, Uint8Array>();
  for (const attachment of loaded.report.attachments) {
    if (attachment.status === "accepted") images.set(attachment.id, await deps.storage.get(attachment.storageKey));
  }

  // The failures of an earlier round are not those of this one.
  const report = { ...loaded.report, flags: loaded.report.flags.filter((f) => f === "follow_up_timeout") };
  const decider = new RecordingEngine(deps.triage.decider);
  const outcome = await runTriage(report, profile, { ...deps.triage, decider }, images, {
    followUpRounds: loaded.followUpRounds,
    canAsk: adapter !== undefined,
  });
  const unavailable = outcome.report.flags.includes("pii_unavailable");
  if (unavailable && attempt < MAX_ATTEMPTS) throw new RetryLater("Presidio is unavailable");
  if (!unavailable && outcome.report.flags.includes("classification_failed") && attempt < DECIDER_ATTEMPTS) {
    throw new RetryLater("the Decider is unavailable");
  }

  const ask = outcome.route?.route === "follow_up";
  const round = loaded.followUpRounds + (ask ? 1 : 0);
  if (ask) {
    const missing = missingFields(outcome.extraction, outcome.classification, images.size > 0);
    const text = await translated(deps, followUpMessage(missing), outcome.report.language);
    // Before saving: if saving fails the job runs again, and both are queued only once.
    await deps.queue.enqueue(reportId, { timeoutRound: round }, profile.followUp.timeoutHours * HOUR_MS);
    await deps.queue.notify({ reportId, kind: "follow_up", text }, `question.${round}`);
  }

  const incidentId = await deps.store.saveTriage({
    report: outcome.report,
    extraction: outcome.extraction,
    classification: outcome.classification,
    urgency: outcome.urgency,
    route: outcome.route,
    evidence: outcome.evidence,
    embedding: outcome.embedding,
    duplicateOf: outcome.duplicate?.candidate.incidentId ?? null,
    ...(outcome.duplicate?.candidate.resolved ? { reopens: true } : {}),
    needsReview: needsReview(outcome.classification, outcome.report.flags, profile),
    status: unavailable ? "failed" : ask ? "awaiting_info" : "triaged",
    followUpRounds: round,
    versions: {
      profileHash: profile.approved?.hash ?? "",
      deciderModel: decider.decisions[0]?.model ?? decider.model,
      llmModel: deps.llmModel,
      pipeline: VERSION,
    },
    decisions: decider.decisions,
    durationMs: performance.now() - started,
  });
  if (ask) return { status: "awaiting_info" };
  // If this is lost, the reconciliation job finds the incident.
  if (incidentId) {
    const joined = incidentId === outcome.duplicate?.candidate.incidentId;
    await (joined ? deps.queue.act(incidentId, reportId) : deps.queue.act(incidentId));
  }

  if (adapter) {
    // With Presidio unavailable nothing may go to the language model: the message stays in English.
    const known = incidentId !== null && incidentId === outcome.duplicate?.candidate.incidentId;
    const resolved = known ? outcome.duplicate?.candidate.resolved : undefined;
    const english = resolved
      ? regressionMessage(resolved.workaround)
      : summaryMessage(outcome.classification, outcome.urgency, profile, known);
    const text = unavailable ? english : await translated(deps, english, outcome.report.language);
    await deps.queue.notify({ reportId, kind: "triage_summary", text }, "summary");
  }
  return unavailable ? { status: "dead", reason: "Presidio is unavailable" } : { status: "done", incidentId };
}
