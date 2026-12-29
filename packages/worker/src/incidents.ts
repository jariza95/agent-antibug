/**
 * Runs the actions of new and updated incidents, and every few minutes queues again the ones that did not
 * finish (R11.7, design.md §9).
 */
import { DelayedError, Queue, Worker } from "bullmq";
import type { Redis } from "ioredis";
import { scrubSecrets, type SystemProfile } from "@antibug/core";
import type { Store } from "@antibug/db";
import { INCIDENT_QUEUE, QUEUE_PREFIX, RateLimitedError, type IncidentJob, type TriageQueue } from "@antibug/integrations";
import { runIncidentActions, type ActionDeps } from "./actions";

export const RECONCILE_EVERY_MS = 10 * 60_000;
/** Younger incidents still have their job in the queue. */
const MIN_AGE_MS = 5 * 60_000;
const RECONCILE_QUEUE = "reconcile";

export interface IncidentWorkerOptions {
  connection: Redis;
  queue: Pick<TriageQueue, "act">;
  profile: () => SystemProfile;
  deps: ActionDeps & { store: Pick<Store, "markSyncPending" | "unfinishedIncidents"> };
  reconcileEveryMs?: number;
  minAgeMs?: number;
}

export async function createIncidentWorkers({
  connection,
  queue,
  profile,
  deps,
  reconcileEveryMs = RECONCILE_EVERY_MS,
  minAgeMs = MIN_AGE_MS,
}: IncidentWorkerOptions): Promise<{ close(): Promise<void> }> {
  const { log, store } = deps;
  const worker = new Worker<IncidentJob>(
    INCIDENT_QUEUE,
    async (job, token) => {
      try {
        await runIncidentActions(job.data.incidentId, profile(), deps);
      } catch (error) {
        if (!(error instanceof RateLimitedError)) throw error;
        log("warn", error.message, { incidentId: job.data.incidentId });
        // Waiting as GitHub asks does not use up attempts.
        await job.moveToDelayed(Date.now() + error.retryAfterMs, token);
        throw new DelayedError();
      }
    },
    { connection, prefix: QUEUE_PREFIX, concurrency: 1 },
  );
  worker.on("failed", (job, error) => {
    if (!job) return;
    const { incidentId } = job.data;
    const reason = scrubSecrets(error.message);
    if (job.attemptsMade < (job.opts.attempts ?? 1)) {
      log("warn", "incident actions failed, they will be retried", { incidentId, reason });
      return;
    }
    log("error", "incident actions gave up; the incident waits as sync_pending", { incidentId, reason });
    void store.markSyncPending(incidentId).catch((failure: unknown) => log("error", "could not mark the incident", { err: failure }));
  });
  worker.on("error", (error) => log("error", "queue error", { err: error }));

  const reconcileQueue = new Queue(RECONCILE_QUEUE, { connection, prefix: QUEUE_PREFIX });
  await reconcileQueue.upsertJobScheduler("reconcile", { every: reconcileEveryMs }, { opts: { removeOnComplete: true, removeOnFail: true } });
  const reconciler = new Worker(
    RECONCILE_QUEUE,
    async () => {
      // Without GitHub there is no issue to wait for.
      if (!deps.tracker) return;
      for (const incidentId of await store.unfinishedIncidents(minAgeMs)) await queue.act(incidentId);
    },
    { connection, prefix: QUEUE_PREFIX },
  );
  reconciler.on("error", (error) => log("error", "queue error", { err: error }));

  return {
    close: async () => {
      await Promise.all([worker.close(), reconciler.close()]);
      await reconcileQueue.close();
    },
  };
}
