import { describe, expect, it } from "vitest";
import {
  AttachmentSchema,
  BugReportSchema,
  ChannelSchema,
  FollowUpMessageSchema,
  ReportFlagSchema,
  ReporterSchema,
  type Attachment,
  type BugReport,
} from "../index";

const attachment: Attachment = {
  id: "att-1",
  mime: "image/png",
  bytes: 2048,
  sha256: "a".repeat(64),
  width: 800,
  height: 600,
  storageKey: "reports/r1/att-1.png",
  status: "accepted",
  vision: {
    description: "Checkout page with an error banner",
    visibleText: "Error 500",
    errorMessages: ["Error 500"],
    uiLocation: null,
    model: "antibug-vision",
  },
};

const report: BugReport = {
  id: "r-1",
  channel: {
    kind: "slack",
    workspaceId: "T1",
    channelId: "C1",
    threadId: "1700000000.000100",
    messageId: "1700000000.000100",
  },
  reporter: { externalId: "U1", displayName: "Ana", locale: "es-AR" },
  receivedAt: "2025-01-15T10:30:00Z",
  originalText: "El checkout falla con cupón vacío",
  language: "es",
  textEn: "Checkout fails with empty coupon",
  attachments: [attachment],
  followUps: [
    {
      receivedAt: "2025-01-15T10:35:00+02:00",
      originalText: "Pasa siempre",
      attachments: [],
    },
  ],
  flags: ["vision_skipped"],
};

describe("BugReportSchema", () => {
  it("accepts a complete valid report", () => {
    expect(BugReportSchema.safeParse(report).success).toBe(true);
  });

  it("accepts a minimal report without optional fields", () => {
    const { language: _l, textEn: _t, ...rest } = report;
    const minimal = { ...rest, attachments: [], followUps: [], flags: [] };
    expect(BugReportSchema.safeParse(minimal).success).toBe(true);
  });

  it("rejects an unknown channel", () => {
    const bad = { ...report, channel: { ...report.channel, kind: "telegram" } };
    expect(BugReportSchema.safeParse(bad).success).toBe(false);
  });

  it("rejects a receivedAt that is not ISO 8601", () => {
    expect(BugReportSchema.safeParse({ ...report, receivedAt: "15/01/2025" }).success).toBe(false);
  });

  it("rejects a language that is not ISO 639-1", () => {
    expect(BugReportSchema.safeParse({ ...report, language: "spa" }).success).toBe(false);
  });

  it("rejects an unknown flag", () => {
    expect(BugReportSchema.safeParse({ ...report, flags: ["nope"] }).success).toBe(false);
  });

  it("rejects a missing reporter", () => {
    const { reporter: _r, ...rest } = report;
    expect(BugReportSchema.safeParse(rest).success).toBe(false);
  });
});

describe("AttachmentSchema", () => {
  it("accepts a rejected attachment with a reason and no vision", () => {
    const { vision: _v, ...rest } = attachment;
    const rejected = { ...rest, status: "rejected_size", rejectionReason: "too big" };
    expect(AttachmentSchema.safeParse(rejected).success).toBe(true);
  });

  it("rejects a mime that is not an allowed image", () => {
    expect(AttachmentSchema.safeParse({ ...attachment, mime: "image/gif" }).success).toBe(false);
  });

  it("rejects a malformed sha256", () => {
    expect(AttachmentSchema.safeParse({ ...attachment, sha256: "xyz" }).success).toBe(false);
  });

  it("rejects invalid dimensions or size", () => {
    expect(AttachmentSchema.safeParse({ ...attachment, width: 0 }).success).toBe(false);
    expect(AttachmentSchema.safeParse({ ...attachment, bytes: -1 }).success).toBe(false);
  });

  it("rejects an unknown status", () => {
    expect(AttachmentSchema.safeParse({ ...attachment, status: "pending" }).success).toBe(false);
  });

  it("requires uiLocation (string or null) in vision", () => {
    const { uiLocation: _u, ...v } = attachment.vision!;
    expect(AttachmentSchema.safeParse({ ...attachment, vision: v }).success).toBe(false);
  });
});

describe("ChannelSchema / ReporterSchema / ReportFlagSchema / FollowUpMessageSchema", () => {
  it("rejects an empty messageId", () => {
    expect(ChannelSchema.safeParse({ ...report.channel, messageId: "" }).success).toBe(false);
  });

  it("rejects an empty externalId and accepts a missing displayName", () => {
    expect(ReporterSchema.safeParse({ externalId: "" }).success).toBe(false);
    expect(ReporterSchema.safeParse({ externalId: "u@example.com" }).success).toBe(true);
  });

  it("accepts every flag in the design", () => {
    for (const f of [
      "translation_failed",
      "extraction_failed",
      "classification_failed",
      "pii_unavailable",
      "follow_up_timeout",
      "vision_skipped",
    ]) {
      expect(ReportFlagSchema.safeParse(f).success).toBe(true);
    }
  });

  it("validates a follow-up and rejects one without a date", () => {
    expect(
      FollowUpMessageSchema.safeParse({ receivedAt: "2025-01-15T10:35:00Z", originalText: "x", attachments: [] })
        .success,
    ).toBe(true);
    expect(FollowUpMessageSchema.safeParse({ originalText: "x", attachments: [] }).success).toBe(false);
  });
});
