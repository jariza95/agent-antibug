import { z } from "zod";

/** Canonical report model (design.md §3.1). */

export const ChannelKindSchema = z.enum(["slack", "email", "discord", "api"]);
export type ChannelKind = z.infer<typeof ChannelKindSchema>;

const nonEmpty = z.string().min(1);

export const ChannelSchema = z.object({
  kind: ChannelKindSchema,
  /** Slack team, Discord guild, email mailbox or API key id. */
  workspaceId: nonEmpty,
  /** Slack/Discord channel or destination email address. */
  channelId: nonEmpty,
  /** thread_ts, Discord thread or root Message-ID of the email. */
  threadId: nonEmpty,
  /** Unique identifier of the message in the channel; basis for idempotency (R1.6). */
  messageId: nonEmpty,
});
export type Channel = z.infer<typeof ChannelSchema>;

export const ReporterSchema = z.object({
  /** User id in the channel. Stored encrypted. */
  externalId: nonEmpty,
  displayName: z.string().optional(),
  /** Preferred language if the channel reports it (e.g. Slack locale). */
  locale: z.string().optional(),
});
export type Reporter = z.infer<typeof ReporterSchema>;

export const AttachmentStatusSchema = z.enum([
  "accepted",
  "rejected_type",
  "rejected_size",
  "rejected_count",
]);
export type AttachmentStatus = z.infer<typeof AttachmentStatusSchema>;

export const VisionAnalysisSchema = z.object({
  description: z.string(),
  visibleText: z.string(),
  errorMessages: z.array(z.string()),
  uiLocation: z.string().nullable(),
  model: nonEmpty,
});
export type VisionAnalysis = z.infer<typeof VisionAnalysisSchema>;

export const AttachmentMimeSchema = z.enum(["image/png", "image/jpeg", "image/webp"]);

const acceptedAttachment = z.object({
  status: z.literal("accepted"),
  id: nonEmpty,
  /** Actual type according to magic bytes (R3.1). */
  mime: AttachmentMimeSchema,
  /** Size, hash and dimensions describe the sanitized file, not the upload. */
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/, "sha256 must be 64 hexadecimal characters"),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  /** Object storage key of the sanitized file (no EXIF, resized). */
  storageKey: nonEmpty,
  /** Result of the vision node, in English and with PII anonymized (R3.5, R3.7). */
  vision: VisionAnalysisSchema.optional(),
});

/** Nothing of a rejected file is stored, only why it was refused (R3.2, R3.3). */
const rejectedAttachment = z.object({
  status: AttachmentStatusSchema.exclude(["accepted"]),
  id: nonEmpty,
  bytes: z.number().int().nonnegative(),
  rejectionReason: nonEmpty,
});

export const AttachmentSchema = z.discriminatedUnion("status", [acceptedAttachment, rejectedAttachment]);
export type Attachment = z.infer<typeof AttachmentSchema>;
export type AcceptedAttachment = z.infer<typeof acceptedAttachment>;

export const ReportFlagSchema = z.enum([
  "translation_failed",
  "extraction_failed",
  "classification_failed",
  "pii_unavailable",
  "follow_up_timeout",
  "vision_skipped",
]);
export type ReportFlag = z.infer<typeof ReportFlagSchema>;

/** ISO 8601 with time zone (Z or offset). */
const isoDateTime = z.iso.datetime({ offset: true });

export const FollowUpMessageSchema = z.object({
  receivedAt: isoDateTime,
  originalText: z.string(),
  textEn: z.string().optional(),
  attachments: z.array(AttachmentSchema),
});
export type FollowUpMessage = z.infer<typeof FollowUpMessageSchema>;

export const BugReportSchema = z.object({
  id: nonEmpty,
  channel: ChannelSchema,
  reporter: ReporterSchema,
  receivedAt: isoDateTime,
  /** Encrypted at rest (R17.3). */
  originalText: z.string(),
  /** ISO 639-1 (R2.1). */
  language: z
    .string()
    .regex(/^[a-z]{2}$/, "language must be an ISO 639-1 code")
    .optional(),
  /** Translated and sanitized (R2.3). Absent if decider.input is "original". */
  textEn: z.string().optional(),
  attachments: z.array(AttachmentSchema),
  /** User replies in the thread (R1.8, R8.3). */
  followUps: z.array(FollowUpMessageSchema),
  flags: z.array(ReportFlagSchema),
});
export type BugReport = z.infer<typeof BugReportSchema>;
