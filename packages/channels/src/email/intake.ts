/**
 * From a received message to a stored and queued report or follow-up. Used by the IMAP poller and
 * the inbound webhook. The images are already in the message, so they are stored here.
 */
import { detectLocally, type BugReport, type Channel, type SystemProfile } from "@antibug/core";
import { newId, type Store } from "@antibug/db";
import { sanitizeImages, type AttachmentStore, type TriageQueue } from "@antibug/integrations";
import { acknowledgement } from "../messages";
import { parseEmail, type Email, type EmailIgnoreReason } from "./parse";

export interface EmailIntakeDeps {
  /** The mailbox that receives the reports. */
  address: string;
  store: Pick<Store, "findByMessage" | "createReport" | "findThread" | "addFollowUp" | "addAttachments">;
  queue: Pick<TriageQueue, "enqueue" | "notify">;
  storage: Pick<AttachmentStore, "put">;
  /** `null` while there is no approved profile. */
  profile: () => SystemProfile | null;
  /** Whether this sender may open another report now (R18.4). */
  allow: (sender: string) => Promise<boolean>;
}

export type IntakeResult =
  | { status: "accepted" | "follow_up" | "duplicate"; reportId: string }
  | { status: "ignored"; reason: EmailIgnoreReason | "empty" | "not_the_reporter" | "too_many" }
  /** To be sent again later. */
  | { status: "not_ready" };

const MAX_TEXT = 20_000;

/** The subject often holds the symptom, so it is part of the report. */
export const reportText = (email: Pick<Email, "subject" | "text">): string =>
  [email.subject && `Subject: ${email.subject}`, email.text].filter(Boolean).join("\n\n").slice(0, MAX_TEXT);

async function store(deps: EmailIntakeDeps, reportId: string, images: Buffer[], profile: SystemProfile) {
  const sanitized = await sanitizeImages(images, reportId, profile.images);
  for (const attachment of sanitized.attachments) {
    if (attachment.status === "accepted") {
      await deps.storage.put(attachment.storageKey, sanitized.data.get(attachment.id)!, attachment.mime);
    }
  }
  return sanitized.attachments;
}

export async function receiveEmail(raw: Buffer, deps: EmailIntakeDeps, now = new Date()): Promise<IntakeResult> {
  const parsed = await parseEmail(raw, deps.address);
  if (parsed.kind === "ignored") return { status: "ignored", reason: parsed.reason };
  const profile = deps.profile();
  if (!profile) return { status: "not_ready" };
  const { email } = parsed;
  const address = deps.address.toLowerCase();

  if (email.isReply) {
    const thread = await deps.store.findThread("email", address, address, email.rootId);
    if (thread) {
      // Anyone can write a References header: only the reporter may add to the report.
      if (thread.reporterExternalId !== email.from) return { status: "ignored", reason: "not_the_reporter" };
      if (!email.text && email.images.length === 0) return { status: "ignored", reason: "empty" };
      const followUpId = await deps.store.addFollowUp(thread.id, {
        messageId: email.messageId,
        text: email.text.slice(0, MAX_TEXT),
        receivedAt: now.toISOString(),
      });
      const attachments = await store(deps, thread.id, email.images, profile);
      await deps.store.addAttachments(
        thread.id,
        attachments.map((attachment, i) => ({ sourceId: `${email.messageId}:${i}`, attachment })),
      );
      await deps.queue.enqueue(thread.id, { followUpId });
      return { status: "follow_up", reportId: thread.id };
    }
  }

  const known = await deps.store.findByMessage("email", address, email.messageId);
  if (known) {
    if (known.status === "queued") await deps.queue.enqueue(known.id);
    return { status: "duplicate", reportId: known.id };
  }
  const text = reportText(email);
  if (!text && email.images.length === 0) return { status: "ignored", reason: "empty" };
  if (!(await deps.allow(email.from))) return { status: "ignored", reason: "too_many" };

  const id = newId();
  const channel: Channel = { kind: "email", workspaceId: address, channelId: address, threadId: email.rootId, messageId: email.messageId };
  const report: BugReport = {
    id,
    channel,
    reporter: { externalId: email.from, ...(email.fromName ? { displayName: email.fromName } : {}) },
    receivedAt: now.toISOString(),
    originalText: text,
    attachments: await store(deps, id, email.images, profile),
    followUps: [],
    flags: [],
  };
  const result = await deps.store.createReport(report);
  await deps.queue.enqueue(result.report.id);
  if (!result.created) return { status: "duplicate", reportId: result.report.id };
  const ack = acknowledgement(detectLocally(email.text || email.subject).language);
  await deps.queue.notify({ reportId: id, kind: "ack", text: ack }, "ack");
  return { status: "accepted", reportId: id };
}
