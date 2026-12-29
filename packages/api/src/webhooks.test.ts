import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SlackAdapter } from "@antibug/channels";
import { parseProfile, type ApprovalCheck, type BugReport } from "@antibug/core";
import type { FollowUp } from "@antibug/db";
import type { OutboxJob, TriageJob } from "@antibug/integrations";
import { buildServer } from "./server";

const parsed = parseProfile(
  readFileSync(fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url)), "utf8"),
);
if (!parsed.ok) throw new Error("the demo profile must be valid");
const approved: ApprovalCheck = { status: "approved", profile: parsed.profile };
const SECRET = "test-signing-secret";

function setup(options: { profile?: ApprovalCheck; channels?: string[]; queueDown?: boolean } = {}) {
  const reports: BugReport[] = [];
  const followUps: FollowUp[] = [];
  const jobs: TriageJob[] = [];
  const sent: OutboxJob[] = [];
  let queueDown = options.queueDown ?? false;
  const summary = (report: BugReport) => ({ id: report.id, status: "queued" as const, workspaceId: "T1", channelKind: "slack" });
  const app = buildServer({
    webhooks: [
      {
        adapter: new SlackAdapter({ signingSecret: SECRET }),
        channels: options.channels ?? [],
        profile: () => options.profile ?? approved,
        store: {
          findByMessage: async (_kind, _team, messageId) => {
            const known = reports.find((r) => r.channel.messageId === messageId);
            return known ? summary(known) : null;
          },
          createReport: async (report) => {
            reports.push(report);
            return { created: true, report: summary(report) };
          },
          findThread: async (_kind, _team, _channel, threadId) => {
            const found = reports.find((r) => r.channel.threadId === threadId);
            return found ? { ...summary(found), reporterExternalId: found.reporter.externalId } : null;
          },
          addFollowUp: async (_id, followUp) => {
            followUps.push(followUp);
            return `f${followUps.length}`;
          },
        },
        queue: {
          enqueue: async (reportId, extra) => {
            if (queueDown) throw new Error("redis is down");
            jobs.push({ reportId, ...extra });
          },
          notify: async (job) => void sent.push(job),
        },
      },
    ],
  });
  const post = (body: unknown, signature?: string) => {
    const payload = JSON.stringify(body);
    const timestamp = Math.floor(Date.now() / 1000);
    return app.inject({
      method: "POST",
      url: "/webhooks/slack",
      headers: {
        "content-type": "application/json",
        "x-slack-request-timestamp": String(timestamp),
        "x-slack-signature": signature ?? `v0=${createHmac("sha256", SECRET).update(`v0:${timestamp}:${payload}`).digest("hex")}`,
      },
      payload,
    });
  };
  return { post, reports, followUps, jobs, sent, restoreQueue: () => (queueDown = false) };
}

const message = (fields: object = {}) => ({
  type: "event_callback",
  team_id: "T1",
  event: { type: "message", user: "U1", channel: "C1", ts: "100.1", text: "El botón de pagar no hace nada desde ayer por la tarde", ...fields },
});
const FILE = { id: "F1", url_private: "https://files.slack.com/F1" };

describe("POST /webhooks/slack", () => {
  it("rejects a request with a wrong signature, without saying why", async () => {
    const { post, reports } = setup();
    const res = await post(message(), "v0=nope");
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: "invalid signature" });
    expect(reports).toEqual([]);
  });

  it("answers the challenge of Slack", async () => {
    const res = await setup().post({ type: "url_verification", challenge: "abc" });
    expect(res.json()).toEqual({ challenge: "abc" });
  });

  it("stores a report, queues it with its files and acknowledges in its language", async () => {
    const { post, reports, jobs, sent } = setup();
    expect((await post(message({ files: [FILE] }))).statusCode).toBe(200);
    expect(reports[0]).toMatchObject({ channel: { kind: "slack", threadId: "100.1" }, reporter: { externalId: "U1" }, attachments: [] });
    expect(jobs).toEqual([{ reportId: reports[0]!.id, files: [{ id: "F1", url: FILE.url_private }] }]);
    expect(sent).toEqual([{ reportId: reports[0]!.id, kind: "ack", text: "Recibido. Estoy revisando tu reporte." }]);
  });

  it("does not save the same message twice, and queues it again if queuing failed", async () => {
    const { post, reports, jobs, restoreQueue } = setup({ queueDown: true });
    expect((await post(message())).statusCode).toBe(500);
    restoreQueue();
    expect((await post(message())).statusCode).toBe(200);
    expect(reports).toHaveLength(1);
    expect(jobs).toEqual([{ reportId: reports[0]!.id }]);
  });

  it("adds a reply of the reporter to the report, and ignores what others write", async () => {
    const { post, reports, followUps, jobs } = setup();
    await post(message());
    await post(message({ ts: "101.1", thread_ts: "100.1", text: "Pasa en Firefox" }));
    await post(message({ ts: "102.1", thread_ts: "100.1", user: "U2", text: "a mí también" }));
    await post(message({ ts: "103.1", thread_ts: "55.5", text: "another thread" }));
    expect(reports).toHaveLength(1);
    expect(followUps).toEqual([{ messageId: "C1.101.1", text: "Pasa en Firefox", receivedAt: expect.any(String) }]);
    expect(jobs[1]).toEqual({ reportId: reports[0]!.id, followUpId: "f1" });
  });

  it("ignores bots and channels that are not monitored", async () => {
    const { post, reports } = setup({ channels: ["C9"] });
    expect((await post(message())).statusCode).toBe(200);
    expect((await post(message({ channel: "C9", bot_id: "B1" }))).statusCode).toBe(200);
    expect(reports).toEqual([]);
  });

  it("asks Slack to try later without an approved profile", async () => {
    const { post, reports } = setup({ profile: { status: "not_approved", reason: "not approved" } });
    expect((await post(message())).statusCode).toBe(503);
    expect(reports).toEqual([]);
  });

  it("does not exist without Slack configured", async () => {
    expect((await buildServer().inject({ method: "POST", url: "/webhooks/slack", payload: {} })).statusCode).toBe(404);
  });
});
