import { DelayedError, Worker } from "bullmq";
import type { Redis } from "ioredis";
import { scrubSecrets, type SystemProfile } from "@antibug/core";
import type { Store } from "@antibug/db";
import { QUEUE_PREFIX, TRIAGE_QUEUE, type TriageJob, type TriageQueue } from "@antibug/integrations";
import { processReport, type ProcessDeps } from "./process";

const NO_PROFILE_DELAY_MS = 60_000;

export interface TriageWorkerOptions {
  connection: Redis;
  queue: Pick<TriageQueue, "dead">;
  /** Read for every job; throws while there is no approved profile (R13.6). */
  profile: () => SystemProfile;
  deps: ProcessDeps & { store: Pick<Store, "markFailed"> };
  log: (level: "info" | "warn" | "error", message: string, fields?: object) => void;
}

export function createTriageWorker({ connection, queue, profile, deps, log }: TriageWorkerOptions): Worker<TriageJob> {
  const toDeadQueue = async (reportId: string, reason: string) => {
    await queue.dead.add("dead", { reportId, reason: scrubSecrets(reason) }, { jobId: reportId });
    log("error", "report moved to the dead letter queue", { reportId, reason: scrubSecrets(reason) });
  };

  const worker = new Worker<TriageJob>(
    TRIAGE_QUEUE,
    async (job, token) => {
      const { reportId } = job.data;
      let approved: SystemProfile;
      try {
        approved = profile();
      } catch (error) {
        // Waiting for the approval does not use up attempts.
        log("error", (error as Error).message, { reportId });
        await job.moveToDelayed(Date.now() + NO_PROFILE_DELAY_MS, token);
        throw new DelayedError();
      }
      const outcome = await processReport(job.data, job.attemptsMade + 1, approved, deps);
      if (outcome.status === "dead") await toDeadQueue(reportId, outcome.reason);
      else log("info", `report ${outcome.status}`, { reportId, ...(outcome.status === "done" ? { incidentId: outcome.incidentId } : {}) });
    },
    // One report at a time: a Decider on CPU serves one request at a time.
    { connection, prefix: QUEUE_PREFIX, concurrency: 1 },
  );

  worker.on("failed", (job, error) => {
    if (!job) return;
    const { reportId } = job.data;
    if (job.attemptsMade < (job.opts.attempts ?? 1)) {
      log("warn", "triage failed, it will be retried", { reportId, reason: scrubSecrets(error.message) });
      return;
    }
    void Promise.all([toDeadQueue(reportId, error.message), deps.store.markFailed(reportId)]).catch((failure: unknown) =>
      log("error", "could not record the failed report", { reportId, err: failure }),
    );
  });
  worker.on("error", (error) => log("error", "queue error", { err: error }));
  return worker;
}
