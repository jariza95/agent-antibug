/** Triage of one queued report: load, run the graph, save. */
import { VERSION, type SystemProfile } from "@antibug/core";
import type { Store } from "@antibug/db";
import { MAX_ATTEMPTS, type AttachmentStore } from "@antibug/integrations";
import { runTriage, type TriageDeps } from "@antibug/pipeline";
import { RecordingEngine } from "./record";

/** After this many attempts a report goes on with conservative values (design.md §9). */
const DECIDER_ATTEMPTS = 3;

export interface ProcessDeps {
  store: Pick<Store, "loadReport" | "saveTriage">;
  storage: Pick<AttachmentStore, "get">;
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
  | { status: "skipped" }
  | { status: "dead"; reason: string };

export async function processReport(
  reportId: string,
  attempt: number,
  profile: SystemProfile,
  deps: ProcessDeps,
): Promise<Outcome> {
  const loaded = await deps.store.loadReport(reportId);
  // Already done, or deleted: nothing to repeat.
  if (!loaded || loaded.status !== "queued") return { status: "skipped" };
  const started = performance.now();

  const images = new Map<string, Uint8Array>();
  for (const attachment of loaded.report.attachments) {
    if (attachment.status === "accepted") images.set(attachment.id, await deps.storage.get(attachment.storageKey));
  }

  const decider = new RecordingEngine(deps.triage.decider);
  const outcome = await runTriage(loaded.report, profile, { ...deps.triage, decider }, images);
  const unavailable = outcome.report.flags.includes("pii_unavailable");
  if (unavailable && attempt < MAX_ATTEMPTS) throw new RetryLater("Presidio is unavailable");
  if (!unavailable && outcome.report.flags.includes("classification_failed") && attempt < DECIDER_ATTEMPTS) {
    throw new RetryLater("the Decider is unavailable");
  }

  const incidentId = await deps.store.saveTriage({
    report: outcome.report,
    extraction: outcome.extraction,
    classification: outcome.classification,
    urgency: outcome.urgency,
    status: unavailable ? "failed" : "triaged",
    versions: {
      profileHash: profile.approved?.hash ?? "",
      deciderModel: decider.decisions[0]?.model ?? decider.model,
      llmModel: deps.llmModel,
      pipeline: VERSION,
    },
    decisions: decider.decisions,
    durationMs: performance.now() - started,
  });
  return unavailable ? { status: "dead", reason: "Presidio is unavailable" } : { status: "done", incidentId };
}
