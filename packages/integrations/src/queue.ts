/**
 * Job queues. BullMQ does not allow `:` in queue names, so the `antibug:dead` queue of the design
 * is the queue `dead` under the prefix `antibug`.
 */
import { Queue } from "bullmq";
import { Redis } from "ioredis";

export const QUEUE_PREFIX = "antibug";
export const TRIAGE_QUEUE = "triage";
export const DEAD_QUEUE = "dead";

/**
 * Presidio being down is retried for about two hours (design.md §9): 4, 8, 16, 32 and 64 minutes.
 * Other steps give up earlier, in the worker.
 */
export const MAX_ATTEMPTS = 6;
export const BACKOFF_MS = 4 * 60_000;

export interface TriageJob {
  reportId: string;
}

export interface DeadJob {
  reportId: string;
  reason: string;
}

export const createRedis = (url: string): Redis => new Redis(url, { maxRetriesPerRequest: null });

export class TriageQueue {
  private readonly queue: Queue<TriageJob>;
  readonly dead: Queue<DeadJob>;

  constructor(
    connection: Redis,
    private readonly backoffMs = BACKOFF_MS,
  ) {
    this.queue = new Queue<TriageJob>(TRIAGE_QUEUE, { connection, prefix: QUEUE_PREFIX });
    this.dead = new Queue<DeadJob>(DEAD_QUEUE, { connection, prefix: QUEUE_PREFIX });
  }

  /** Adding the same report again while its job exists does nothing. */
  async enqueue(reportId: string): Promise<void> {
    await this.queue.add(
      "triage",
      { reportId },
      {
        jobId: reportId,
        attempts: MAX_ATTEMPTS,
        backoff: { type: "exponential", delay: this.backoffMs },
        removeOnComplete: 1000,
        removeOnFail: 1000,
      },
    );
  }

  async close(): Promise<void> {
    await this.queue.close();
    await this.dead.close();
  }
}
