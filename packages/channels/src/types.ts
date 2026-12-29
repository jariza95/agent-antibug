/** What every channel adapter does (design.md §3.2). */
import type { Channel, ChannelKind, Reporter } from "@antibug/core";

export interface InboundRequest {
  headers: Record<string, string | string[] | undefined>;
  /** As received: signatures are computed over these bytes. */
  rawBody: Buffer;
  receivedAt: Date;
}

export interface RawAttachmentRef {
  /** Identifier of the file in the channel, so that a retry does not store it twice. */
  id: string;
  /** Private URL, readable only with the credentials of the channel. */
  url: string;
}

export type IgnoreReason = "bot_message" | "not_a_message" | "empty";

export type ParsedInbound =
  | { kind: "ignored"; reason: IgnoreReason }
  /** The channel asks to prove that this server owns the URL. */
  | { kind: "challenge"; challenge: string }
  | {
      kind: "new_report" | "thread_reply";
      channel: Channel;
      reporter: Reporter;
      text: string;
      attachments: RawAttachmentRef[];
    };

export interface OutboundMessage {
  kind: "ack" | "follow_up" | "triage_summary" | "page";
  /** Already in the language of who reads it. */
  text: string;
}

export interface ChannelAdapter {
  readonly kind: ChannelKind;
  /** Throws `SignatureError` unless the request is signed and recent (R18.1). */
  verify(request: InboundRequest): void;
  parseInbound(request: InboundRequest): ParsedInbound;
  /** Downloads with the credentials of the channel. At most `maxBytes + 1` bytes are read. */
  fetchAttachment(ref: RawAttachmentRef, maxBytes: number): Promise<Buffer>;
  reply(channel: Channel, message: OutboundMessage): Promise<void>;
}

export class SignatureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignatureError";
  }
}

export type ChannelRegistry = ReadonlyMap<ChannelKind, ChannelAdapter>;

export const channelRegistry = (adapters: readonly ChannelAdapter[]): ChannelRegistry =>
  new Map(adapters.map((adapter) => [adapter.kind, adapter]));
