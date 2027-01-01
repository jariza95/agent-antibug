/**
 * Job queues. BullMQ does not allow `:` in queue names, so the `antibug:dead` queue of the design
 * is the queue `dead` under the prefix `antibug`.
 */
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import type { Channel } from "@antibug/core";

export const QUEUE_PREFIX = "antibug";
export const TRIAGE_QUEUE = "triage";
export const DEAD_QUEUE = "dead";
export const OUTBOX_QUEUE = "outbox";
export const INCIDENT_QUEUE = "incidents";
/** Consumed by the `fixer` service, which only runs when the fix agent is set up. */
export const FIX_QUEUE = "fix";

/**
 * Presidio being down is retried for about two hours (design.md §9): 4, 8, 16, 32 and 64 minutes.
 * Other steps give up earlier, in the worker.
 */
export const MAX_ATTEMPTS = 6;
export const BACKOFF_MS = 4 * 60_000;

export interface TriageJob {
  reportId: string;
  /** Files of the channel to download before the triage. */
  files?: { id: string; url: string }[];
  /** The job comes from this reply of the reporter. */
  followUpId?: string;
  /** The job comes from this round of questions going unanswered. */
  timeoutRound?: number;
}

/** A message for the reporter, already in their language, or an alert for the team. */
export interface OutboxJob {
  reportId: string;
  kind: "ack" | "follow_up" | "triage_summary" | "resolved" | "page";
  text: string;
  /** Where to write; by default, the thread of the report. */
  channel?: Channel;
}

export interface IncidentJob {
  incidentId: string;
  /** A report that just joined the incident. */
  reportId?: string;
}

export interface DeadJob {
  reportId: string;
  reason: string;
}

export const createRedis = (url: string): Redis => new Redis(url, { maxRetriesPerRequest: null });

export class TriageQueue {
  private readonly queue: Queue<TriageJob>;
  readonly dead: Queue<DeadJob>;
  private readonly outbox: Queue<OutboxJob>;
  private readonly incidents: Queue<IncidentJob>;
  private readonly fixes: Queue<IncidentJob>;

  constructor(
    connection: Redis,
    private readonly backoffMs = BACKOFF_MS,
  ) {
    this.queue = new Queue<TriageJob>(TRIAGE_QUEUE, { connection, prefix: QUEUE_PREFIX });
    this.dead = new Queue<DeadJob>(DEAD_QUEUE, { connection, prefix: QUEUE_PREFIX });
    this.outbox = new Queue<OutboxJob>(OUTBOX_QUEUE, { connection, prefix: QUEUE_PREFIX });
    this.incidents = new Queue<IncidentJob>(INCIDENT_QUEUE, { connection, prefix: QUEUE_PREFIX });
    this.fixes = new Queue<IncidentJob>(FIX_QUEUE, { connection, prefix: QUEUE_PREFIX });
  }

  /** Adding the same job again while it exists does nothing. */
  async enqueue(reportId: string, extra: Omit<TriageJob, "reportId"> = {}, delayMs = 0): Promise<void> {
    const { followUpId, timeoutRound } = extra;
    // BullMQ does not allow `:` in custom job ids.
    const jobId = followUpId ? `${reportId}.reply.${followUpId}` : timeoutRound ? `${reportId}.timeout.${timeoutRound}` : reportId;
    await this.queue.add(
      "triage",
      { reportId, ...extra },
      {
        jobId,
        ...(delayMs > 0 ? { delay: delayMs } : {}),
        attempts: MAX_ATTEMPTS,
        backoff: { type: "exponential", delay: this.backoffMs },
        removeOnComplete: 1000,
        removeOnFail: 1000,
      },
    );
  }

  /** The reports that gave up, the latest first. */
  async deadJobs(limit = 100): Promise<DeadJob[]> {
    const jobs = await this.dead.getJobs(["waiting", "delayed", "prioritized"], 0, limit - 1);
    return jobs.map((job) => job.data);
  }

  /** Queues a report that had given up (R21.3). */
  async retry(reportId: string): Promise<void> {
    // Its old jobs would make the new one be ignored.
    await this.queue.remove(reportId);
    await this.dead.remove(reportId);
    await this.enqueue(reportId);
  }

  /** `key` names the message, so that it is not queued twice. */
  async notify(job: OutboxJob, key: string): Promise<void> {
    await this.outbox.add("notify", job, {
      jobId: `${job.reportId}.${key}`,
      attempts: 6,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: 1000,
      removeOnFail: 1000,
    });
  }

  /** Runs what follows from the route of an incident. */
  async act(incidentId: string, reportId?: string): Promise<void> {
    await this.incidents.add(
      "act",
      { incidentId, ...(reportId ? { reportId } : {}) },
      // Finished jobs are removed, so that the incident can be queued again later.
      // A report that joins has its own job: the one of the incident may be running already.
      { jobId: reportId ? `${incidentId}.${reportId}` : incidentId, attempts: 6, backoff: { type: "exponential", delay: 30_000 }, removeOnComplete: true, removeOnFail: true },
    );
  }

  /**
   * Runs what follows from resolving an incident, a little later: closing an issue and merging its
   * Pull Request arrive as two events. `key` names the event, so that none is lost.
   */
  async resolve(incidentId: string, key: string, delayMs: number): Promise<void> {
    await this.incidents.add(
      "act",
      { incidentId },
      {
        jobId: `${incidentId}.resolved.${key}`,
        delay: delayMs,
        attempts: 6,
        backoff: { type: "exponential", delay: 30_000 },
        removeOnComplete: true,
        removeOnFail: true,
      },
    );
  }

  async fix(incidentId: string): Promise<void> {
    // One attempt: it is costly, and what can be retried is retried inside it.
    await this.fixes.add("fix", { incidentId }, { jobId: incidentId, attempts: 1, removeOnComplete: 1000, removeOnFail: 1000 });
  }

  async close(): Promise<void> {
    await this.incidents.close();
    await this.fixes.close();
    await this.outbox.close();
    await this.queue.close();
    await this.dead.close();
  }
}
