import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { parseProfile, type BugReport, type SystemProfile } from "@antibug/core";
import type { FollowUp } from "@antibug/db";
import type { OutboxJob, TriageJob } from "@antibug/integrations";
import { SignatureError } from "../types";
import { receiveEmail, type EmailIntakeDeps } from "./intake";
import { verifyMailgun } from "./mailgun";
import { EmailSender } from "./sender";

const parsed = parseProfile(
  readFileSync(fileURLToPath(new URL("../../../../examples/demo-shop/system-profile.yaml", import.meta.url)), "utf8"),
);
if (!parsed.ok) throw new Error("the demo profile must be valid");
const profile: SystemProfile = parsed.profile;

const message = (headers: string[], text: string) =>
  Buffer.from(["From: ana@example.org", "To: bugs@example.com", ...headers, "", text].join("\r\n"));
const NEW = message(["Message-ID: <a@x>", "Subject: Checkout fails"], "No puedo pagar desde ayer, el botón no hace nada");
const reply = (from: string) =>
  Buffer.from(`From: ${from}\r\nMessage-ID: <b@x>\r\nReferences: <a@x>\r\nSubject: Re: Checkout fails\r\n\r\nFirefox`);

function setup(options: { allowed?: boolean; noProfile?: boolean } = {}) {
  const reports: BugReport[] = [];
  const followUps: FollowUp[] = [];
  const jobs: TriageJob[] = [];
  const sent: OutboxJob[] = [];
  const summary = (r: BugReport) => ({ id: r.id, status: "queued" as const, workspaceId: r.channel.workspaceId, channelKind: "email" });
  const deps: EmailIntakeDeps = {
    address: "Bugs@example.com",
    profile: () => (options.noProfile ? null : profile),
    allow: async () => options.allowed ?? true,
    storage: { put: async () => {} },
    queue: {
      enqueue: async (reportId, extra) => void jobs.push({ reportId, ...extra }),
      notify: async (job) => void sent.push(job),
    },
    store: {
      findByMessage: async (_kind, _box, id) => {
        const known = reports.find((r) => r.channel.messageId === id);
        return known ? summary(known) : null;
      },
      createReport: async (report) => {
        reports.push(report);
        return { created: true, report: summary(report) };
      },
      findThread: async (_kind, _box, _channel, thread) => {
        const found = reports.find((r) => r.channel.threadId === thread);
        return found ? { ...summary(found), reporterExternalId: found.reporter.externalId } : null;
      },
      addFollowUp: async (_id, followUp) => {
        followUps.push(followUp);
        return "f1";
      },
      addAttachments: async () => {},
    },
  };
  return { deps, reports, followUps, jobs, sent };
}

describe("receiveEmail", () => {
  it("stores a report with its subject, queues it and acknowledges in its language", async () => {
    const { deps, reports, jobs, sent } = setup();
    const result = await receiveEmail(NEW, deps);
    expect(result.status).toBe("accepted");
    expect(reports[0]).toMatchObject({
      channel: { kind: "email", workspaceId: "bugs@example.com", threadId: "<a@x>", messageId: "<a@x>" },
      reporter: { externalId: "ana@example.org" },
      originalText: "Subject: Checkout fails\n\nNo puedo pagar desde ayer, el botón no hace nada",
    });
    expect(jobs).toEqual([{ reportId: reports[0]!.id }]);
    expect(sent).toEqual([{ reportId: reports[0]!.id, kind: "ack", text: expect.stringContaining("Recibido") }]);
  });

  it("does not save a message twice", async () => {
    const { deps, reports } = setup();
    await receiveEmail(NEW, deps);
    expect((await receiveEmail(NEW, deps)).status).toBe("duplicate");
    expect(reports).toHaveLength(1);
  });

  it("adds a reply of the reporter to the report, and nobody else's", async () => {
    const { deps, reports, followUps, jobs } = setup();
    await receiveEmail(NEW, deps);
    expect(await receiveEmail(reply("eve@evil.example"), deps)).toEqual({ status: "ignored", reason: "not_the_reporter" });
    expect((await receiveEmail(reply("ana@example.org"), deps)).status).toBe("follow_up");
    expect(followUps).toMatchObject([{ messageId: "<b@x>", text: "Firefox" }]);
    expect(jobs.at(-1)).toEqual({ reportId: reports[0]!.id, followUpId: "f1" });
  });

  it("limits the new reports of a sender, waits for a profile and skips empty messages", async () => {
    expect(await receiveEmail(NEW, setup({ allowed: false }).deps)).toEqual({ status: "ignored", reason: "too_many" });
    expect(await receiveEmail(NEW, setup({ noProfile: true }).deps)).toEqual({ status: "not_ready" });
    expect(await receiveEmail(message([], ""), setup().deps)).toEqual({ status: "ignored", reason: "empty" });
  });
});

describe("verifyMailgun", () => {
  const key = "signing-key";
  const now = new Date(1_700_000_000_000);
  const sign = (timestamp: string, token: string) => createHmac("sha256", key).update(timestamp + token).digest("hex");
  const fields = { timestamp: "1700000000", token: "tok", signature: sign("1700000000", "tok") };

  it("returns the token of a valid request", () => {
    expect(verifyMailgun(fields, key, now)).toBe("tok");
  });

  it.each([
    ["another token", { token: "tok2" }],
    ["a short signature", { signature: "abc" }],
    ["an old timestamp", { timestamp: "1699999000", signature: sign("1699999000", "tok") }],
    ["no signature", { signature: "" }],
  ])("rejects %s", (_name, change) => {
    expect(() => verifyMailgun({ ...fields, ...change }, key, now)).toThrow(SignatureError);
  });
});

describe("EmailSender", () => {
  const channel = { kind: "email" as const, workspaceId: "b", channelId: "team@example.com", threadId: "<a@x>", messageId: "<a@x>" };

  it("answers in the thread and marks the message as automatic", async () => {
    const sendMail = vi.fn(async () => ({}));
    const sender = new EmailSender({ smtpUrl: "smtp://x", address: "bugs@example.com", transport: { sendMail } as never });
    await sender.reply(channel, { kind: "ack", text: "Got it", recipient: "ana@example.org", subject: "Checkout\r\nfails" });
    expect(sendMail).toHaveBeenCalledWith({
      from: "bugs@example.com",
      to: "ana@example.org",
      subject: "Re: Checkout fails",
      text: "Got it",
      inReplyTo: "<a@x>",
      references: "<a@x>",
      headers: { "Auto-Submitted": "auto-replied" },
    });
  });

  it("sends an alert to the address of the page channel, outside any thread", async () => {
    const sendMail = vi.fn(async () => ({}));
    const sender = new EmailSender({ smtpUrl: "smtp://x", address: "bugs@example.com", transport: { sendMail } as never });
    await sender.reply({ ...channel, threadId: "" }, { kind: "page", text: "Down", subject: "Re: x" });
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({ to: "team@example.com", subject: "Re: x" }));
    expect(sendMail).toHaveBeenCalledWith(expect.not.objectContaining({ inReplyTo: expect.anything() }));
  });
});
