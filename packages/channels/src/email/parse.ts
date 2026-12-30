/** A raw MIME message into what a report needs (R1.2, R1.7). */
import { createHash } from "node:crypto";
import { simpleParser, type ParsedMail } from "mailparser";

export interface Email {
  messageId: string;
  /** Message-ID of the first message of the thread. */
  rootId: string;
  /** Whether it answers another message. */
  isReply: boolean;
  from: string;
  fromName: string | undefined;
  subject: string;
  /** Without the quoted messages and the signature. */
  text: string;
  /** Attached or embedded images, not yet checked. */
  images: Buffer[];
}

export type EmailIgnoreReason = "auto_reply" | "own_message" | "no_sender";
export type EmailResult = { kind: "ignored"; reason: EmailIgnoreReason } | { kind: "message"; email: Email };

const MAX_HTML = 500_000;
const MAX_IMAGES = 10;

/** Headers that mark a message written by a machine. */
function isAutomatic(mail: ParsedMail): boolean {
  const header = (name: string) => {
    const line = mail.headerLines.find((h) => h.key === name)?.line;
    return line === undefined ? undefined : line.slice(line.indexOf(":") + 1).trim().toLowerCase();
  };
  const submitted = header("auto-submitted");
  if (submitted !== undefined && !submitted.startsWith("no")) return true;
  if (header("x-autoreply") !== undefined || header("x-autorespond") !== undefined) return true;
  if (/^(bulk|junk|list|auto_reply)/.test(header("precedence") ?? "")) return true;
  // Mailing lists, and bounces, which have an empty return path.
  if (header("list-unsubscribe") !== undefined || header("return-path") === "<>") return true;
  return header("content-type")?.startsWith("multipart/report") ?? false;
}

const MACHINE_SENDER = /^(mailer-daemon|postmaster|no-?reply|do-?not-?reply)@/;

/** Lines that start the copy of an earlier message, in the clients and languages we expect. */
const QUOTE_HEADERS = [
  /^\s*-{2,}\s*(original message|mensaje original|mensagem original|message d'origine)/i,
  /^(on|el|em|le)\s.{0,200}(wrote|escribió|escreveu|a écrit)\s*:\s*$/i,
  /^_{10,}\s*$/,
];

function startsQuote(lines: string[], i: number): boolean {
  const line = lines[i]!.trim();
  // Gmail wraps the attribution line when it is long.
  const joined = `${line} ${lines[i + 1]?.trim() ?? ""}`;
  if (QUOTE_HEADERS.some((p) => p.test(line)) || QUOTE_HEADERS[1]!.test(joined)) return true;
  // Outlook copies a header block: From, then Sent or Date.
  return /^(from|de)\s*:\s.+/i.test(line) && lines.slice(i + 1, i + 4).some((l) => /^\s*(sent|enviado|envoyé|date|fecha)\s*:/i.test(l));
}

export function stripQuoted(text: string, isReply: boolean): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // The signature delimiter of RFC 3676.
    if (/^-- ?$/.test(line)) break;
    // A new message may forward something on purpose; only answers carry a copy to drop.
    if (isReply && startsQuote(lines, i)) break;
    if (isReply && line.startsWith(">")) continue;
    kept.push(line);
  }
  // The rule drawn above a copied message, as HTML converted to text leaves it.
  while (isReply && /^[-_=\s]*$/.test(kept.at(-1) ?? "x")) kept.pop();
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export async function parseEmail(raw: Buffer, ownAddress: string): Promise<EmailResult> {
  const mail = await simpleParser(raw, { skipTextToHtml: true, maxHtmlLengthToParse: MAX_HTML, skipImageLinks: true });
  if (isAutomatic(mail)) return { kind: "ignored", reason: "auto_reply" };
  const sender = mail.from?.value[0];
  const from = sender?.address?.toLowerCase();
  if (!from?.includes("@")) return { kind: "ignored", reason: "no_sender" };
  if (from === ownAddress.toLowerCase()) return { kind: "ignored", reason: "own_message" };
  if (MACHINE_SENDER.test(from)) return { kind: "ignored", reason: "auto_reply" };

  const messageId = mail.messageId || `<${createHash("sha256").update(raw).digest("hex")}@antibug.invalid>`;
  const references = ([] as string[]).concat(mail.references ?? []);
  const rootId = references[0] || mail.inReplyTo || messageId;
  const isReply = rootId !== messageId;
  return {
    kind: "message",
    email: {
      messageId,
      rootId,
      isReply,
      from,
      fromName: sender?.name || undefined,
      subject: (mail.subject ?? "").replace(/\s+/g, " ").trim(),
      text: stripQuoted(mail.text ?? "", isReply),
      images: mail.attachments
        .filter((a) => a.contentType.startsWith("image/"))
        .slice(0, MAX_IMAGES)
        .map((a) => a.content),
    },
  };
}
