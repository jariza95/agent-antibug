/** Replies by email, in the thread of the reporter (R2.6). */
import { createTransport, type Transporter } from "nodemailer";
import type { Channel } from "@antibug/core";
import type { ChannelSender, OutboundMessage } from "../types";

export interface EmailSenderOptions {
  /** `smtp://user:password@host:587` or `smtps://…:465`. */
  smtpUrl: string;
  address: string;
  /** Refuse to send the password if the server offers no encryption. */
  requireTls?: boolean;
  transport?: Pick<Transporter, "sendMail">;
}

const TIMEOUT_MS = 30_000;

export class EmailSender implements ChannelSender {
  readonly kind = "email" as const;
  private readonly transport: Pick<Transporter, "sendMail">;

  constructor(private readonly options: EmailSenderOptions) {
    this.transport =
      options.transport ??
      createTransport({
        url: options.smtpUrl,
        requireTLS: options.requireTls ?? false,
        connectionTimeout: TIMEOUT_MS,
        socketTimeout: 2 * TIMEOUT_MS,
      });
  }

  async reply(channel: Channel, message: OutboundMessage): Promise<void> {
    const subject = (message.subject || "your report").replace(/[\r\n]+/g, " ");
    await this.transport.sendMail({
      from: this.options.address,
      // Alerts go to the address of the page channel; they have no thread.
      to: message.recipient ?? channel.channelId,
      subject: /^re:/i.test(subject) ? subject : `Re: ${subject}`,
      text: message.text,
      ...(channel.threadId ? { inReplyTo: channel.threadId, references: channel.threadId } : {}),
      // Tells other automatic systems not to answer, so that no loop starts.
      headers: { "Auto-Submitted": "auto-replied" },
    });
  }
}
