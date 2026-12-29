/**
 * `POST /webhooks/<channel>`: receives reports and replies from a channel (R1). It only stores and
 * queues, so that the channel gets its answer well within its 3 seconds (R1.5); the worker
 * downloads the files and triages.
 */
import type { FastifyInstance } from "fastify";
import { acknowledgement, SignatureError, type ChannelAdapter, type ParsedInbound } from "@antibug/channels";
import { detectLocally, type ApprovalCheck, type BugReport } from "@antibug/core";
import { newId, type Store } from "@antibug/db";
import type { TriageQueue } from "@antibug/integrations";

export interface WebhookDeps {
  adapter: ChannelAdapter;
  store: Pick<Store, "findByMessage" | "createReport" | "findThread" | "addFollowUp">;
  queue: Pick<TriageQueue, "enqueue" | "notify">;
  profile: () => ApprovalCheck;
  /** Ids of the channels whose messages are reports; empty for every channel the app is in. */
  channels: readonly string[];
}

/** Files beyond this are not even queued; the profile's limit is applied later. */
const MAX_FILES = 10;
const MAX_TEXT = 20_000;

type Message = Extract<ParsedInbound, { kind: "new_report" | "thread_reply" }>;

export async function webhookRoutes(app: FastifyInstance, deps: WebhookDeps): Promise<void> {
  const { adapter, store, queue } = deps;
  // The signature covers the exact bytes, so nothing may parse the body before it is checked.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) => done(null, body));

  async function newReport(message: Message, receivedAt: Date): Promise<void> {
    const { channel, reporter, attachments } = message;
    const files = attachments.slice(0, MAX_FILES);
    const extra = files.length > 0 ? { files } : {};
    const known = await store.findByMessage(channel.kind, channel.workspaceId, channel.messageId);
    if (known) {
      // The channel sends the event again if queuing it failed the first time.
      if (known.status === "queued") await queue.enqueue(known.id, extra);
      return;
    }
    const report: BugReport = {
      id: newId(),
      channel,
      reporter,
      receivedAt: receivedAt.toISOString(),
      originalText: message.text.slice(0, MAX_TEXT),
      attachments: [],
      followUps: [],
      flags: [],
    };
    const result = await store.createReport(report);
    await queue.enqueue(result.report.id, extra);
    if (!result.created) return;
    const text = acknowledgement(detectLocally(report.originalText).language);
    // The report is already safe: a missing acknowledgement must not make the channel send it again.
    await queue.notify({ reportId: report.id, kind: "ack", text }, "ack").catch((error: unknown) => app.log.warn({ err: error }));
  }

  async function reply(message: Message, receivedAt: Date): Promise<void> {
    const { channel, reporter, attachments } = message;
    const report = await store.findThread(channel.kind, channel.workspaceId, channel.channelId, channel.threadId);
    // Threads that did not start with a report, and what others write in one, are not ours.
    if (!report || report.reporterExternalId !== reporter.externalId) return;
    const followUpId = await store.addFollowUp(report.id, {
      messageId: channel.messageId,
      text: message.text.slice(0, MAX_TEXT),
      receivedAt: receivedAt.toISOString(),
    });
    const files = attachments.slice(0, MAX_FILES);
    await queue.enqueue(report.id, { followUpId, ...(files.length > 0 ? { files } : {}) });
  }

  app.post(`/${adapter.kind}`, async (request, response) => {
    const inbound = {
      headers: request.headers,
      rawBody: Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0),
      receivedAt: new Date(),
    };
    try {
      adapter.verify(inbound);
    } catch (error) {
      if (!(error instanceof SignatureError)) throw error;
      request.log.warn({ reason: error.message }, "rejected webhook request");
      return response.code(401).send({ error: "invalid signature" });
    }
    const message = adapter.parseInbound(inbound);
    if (message.kind === "challenge") return { challenge: message.challenge };
    if (message.kind === "ignored") return { ok: true };
    if (deps.channels.length > 0 && !deps.channels.includes(message.channel.channelId)) return { ok: true };
    // The channel tries again later.
    if (deps.profile().status !== "approved") return response.code(503).send({ error: "there is no approved system profile" });

    if (message.kind === "new_report") await newReport(message, inbound.receivedAt);
    else await reply(message, inbound.receivedAt);
    return { ok: true };
  });
}
