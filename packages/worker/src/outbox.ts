/** Sends the queued messages to their channel, apart from the triage so that they do not wait for it. */
import { Worker } from "bullmq";
import type { Redis } from "ioredis";
import type { ChannelRegistry } from "@antibug/channels";
import { scrubSecrets } from "@antibug/core";
import type { Store } from "@antibug/db";
import { OUTBOX_QUEUE, QUEUE_PREFIX, type OutboxJob } from "@antibug/integrations";

export interface OutboxWorkerOptions {
  connection: Redis;
  store: Pick<Store, "loadReport">;
  channels: ChannelRegistry;
  log: (level: "info" | "warn" | "error", message: string, fields?: object) => void;
}

export function createOutboxWorker({ connection, store, channels, log }: OutboxWorkerOptions): Worker<OutboxJob> {
  const worker = new Worker<OutboxJob>(
    OUTBOX_QUEUE,
    async (job) => {
      const { reportId, kind, text } = job.data;
      const channel = job.data.channel ?? (await store.loadReport(reportId))?.report.channel;
      const adapter = channel && channels.get(channel.kind);
      if (!channel || !adapter) return;
      await adapter.reply(channel, { kind, text });
      log("info", "message sent", { reportId, kind });
    },
    { connection, prefix: QUEUE_PREFIX, concurrency: 4 },
  );
  worker.on("failed", (job, error) => {
    const last = job && job.attemptsMade >= (job.opts.attempts ?? 1);
    log(last ? "error" : "warn", last ? "a message could not be sent" : "sending failed, it will be retried", {
      reportId: job?.data.reportId,
      kind: job?.data.kind,
      reason: scrubSecrets(error.message),
    });
  });
  worker.on("error", (error) => log("error", "queue error", { err: error }));
  return worker;
}
