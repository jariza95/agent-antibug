/** Slack, through the Events API (R1.1, R18.1). */
import { createHmac, timingSafeEqual } from "node:crypto";
import { WebClient } from "@slack/web-api";
import { z } from "zod";
import type { Channel } from "@antibug/core";
import {
  SignatureError,
  type ChannelAdapter,
  type InboundRequest,
  type OutboundMessage,
  type ParsedInbound,
  type RawAttachmentRef,
} from "./types";

/** Older requests are refused, so that a captured one cannot be sent again. */
const MAX_AGE_SECONDS = 300;
const TIMEOUT_MS = 30_000;
const FILE_HOST = "files.slack.com";

export interface SlackOptions {
  /** Needed to receive events. */
  signingSecret?: string;
  /** Needed to download files and to reply. */
  botToken?: string;
  client?: Pick<WebClient, "chat">;
  fetch?: typeof fetch;
}

const FileSchema = z.object({
  id: z.string(),
  url_private_download: z.string().optional(),
  url_private: z.string().optional(),
});

const EventSchema = z.object({
  type: z.string(),
  subtype: z.string().optional(),
  bot_id: z.string().optional(),
  user: z.string().optional(),
  text: z.string().optional(),
  channel: z.string().optional(),
  ts: z.string().optional(),
  thread_ts: z.string().optional(),
  files: z.array(FileSchema).optional(),
});

const BodySchema = z.object({
  type: z.string(),
  challenge: z.string().optional(),
  team_id: z.string().optional(),
  event: EventSchema.optional(),
});

/** Subtypes that are still a person writing; the rest are edits, deletions, joins and the like. */
const USER_SUBTYPES = new Set([undefined, "file_share", "thread_broadcast"]);

const header = (request: InboundRequest, name: string) => {
  const value = request.headers[name];
  return typeof value === "string" ? value : undefined;
};

/** Slack's markup back to plain text. */
export function plainText(text: string): string {
  return text
    .replace(/<@[A-Z0-9]+(\|[^>]*)?>/g, "@user")
    .replace(/<#[A-Z0-9]+\|([^>]*)>/g, "#$1")
    .replace(/<![^>]*>/g, "")
    .replace(/<((?:https?|mailto|tel):[^>|]+)\|([^>]+)>/g, "$2 ($1)")
    .replace(/<((?:https?|mailto|tel):[^>]+)>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
}

/** So that nothing in a message, such as `<!channel>`, is read as markup. */
const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export class SlackAdapter implements ChannelAdapter {
  readonly kind = "slack" as const;
  private readonly client: Pick<WebClient, "chat"> | undefined;
  private readonly fetch: typeof fetch;

  constructor(private readonly options: SlackOptions) {
    // Retries are left to the queue that sends the messages.
    this.client =
      options.client ??
      (options.botToken
        ? new WebClient(options.botToken, { retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, timeout: TIMEOUT_MS })
        : undefined);
    this.fetch = options.fetch ?? fetch;
  }

  verify(request: InboundRequest): void {
    const { signingSecret } = this.options;
    if (!signingSecret) throw new SignatureError("there is no Slack signing secret");
    const timestamp = header(request, "x-slack-request-timestamp");
    const signature = header(request, "x-slack-signature");
    if (!timestamp || !signature || !/^\d+$/.test(timestamp)) throw new SignatureError("the request is not signed");
    if (Math.abs(request.receivedAt.getTime() / 1000 - Number(timestamp)) > MAX_AGE_SECONDS) {
      throw new SignatureError("the request is too old");
    }
    const expected = Buffer.from(
      `v0=${createHmac("sha256", signingSecret).update(`v0:${timestamp}:`).update(request.rawBody).digest("hex")}`,
    );
    const given = Buffer.from(signature);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new SignatureError("the signature does not match");
    }
  }

  parseInbound(request: InboundRequest): ParsedInbound {
    let json: unknown;
    try {
      json = JSON.parse(request.rawBody.toString("utf8"));
    } catch {
      return { kind: "ignored", reason: "not_a_message" };
    }
    const body = BodySchema.safeParse(json);
    if (!body.success) return { kind: "ignored", reason: "not_a_message" };
    const { type, challenge, team_id: team, event } = body.data;
    if (type === "url_verification" && challenge) return { kind: "challenge", challenge };
    if (type !== "event_callback" || !team || event?.type !== "message") return { kind: "ignored", reason: "not_a_message" };
    // Our own messages carry a bot id, so answering them would loop.
    if (event.bot_id || event.subtype === "bot_message") return { kind: "ignored", reason: "bot_message" };
    const { user, channel, ts } = event;
    if (!USER_SUBTYPES.has(event.subtype) || !user || !channel || !ts) return { kind: "ignored", reason: "not_a_message" };

    const text = plainText(event.text ?? "");
    const attachments = (event.files ?? []).flatMap((file) => {
      const url = file.url_private_download ?? file.url_private;
      return url ? [{ id: file.id, url }] : [];
    });
    if (!text && attachments.length === 0) return { kind: "ignored", reason: "empty" };
    return {
      kind: event.thread_ts && event.thread_ts !== ts ? "thread_reply" : "new_report",
      channel: {
        kind: "slack",
        workspaceId: team,
        channelId: channel,
        threadId: event.thread_ts ?? ts,
        // A timestamp is unique within its channel only.
        messageId: `${channel}.${ts}`,
      },
      reporter: { externalId: user },
      text,
      attachments,
    };
  }

  async fetchAttachment(ref: RawAttachmentRef, maxBytes: number): Promise<Buffer> {
    if (!this.options.botToken) throw new Error("SLACK_BOT_TOKEN is not set");
    const url = new URL(ref.url);
    // The token is only ever sent to Slack's file host: an app can point a "remote file" anywhere.
    if (url.protocol !== "https:" || url.hostname !== FILE_HOST) {
      throw new Error("the file is not hosted by Slack");
    }
    const response = await this.fetch(url, {
      headers: { authorization: `Bearer ${this.options.botToken}` },
      // Without access Slack redirects to a login page instead of failing.
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(`Slack did not return the file (status ${response.status}). Does the app have files:read?`);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      chunks.push(chunk);
      size += chunk.length;
      // Enough to know that it is too large; the sanitizer will say so.
      if (size > maxBytes) break;
    }
    return Buffer.concat(chunks).subarray(0, maxBytes + 1);
  }

  async reply(channel: Channel, message: OutboundMessage): Promise<void> {
    if (!this.client) throw new Error("SLACK_BOT_TOKEN is not set");
    // Alerts have no thread: they are new messages in their channel.
    const thread = channel.threadId ? { thread_ts: channel.threadId } : {};
    await this.client.chat.postMessage({ channel: channel.channelId, ...thread, text: escape(message.text) });
  }
}
