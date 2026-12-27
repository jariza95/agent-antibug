import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";
import { parseProfile, type ApprovalCheck, type BugReport } from "@antibug/core";
import type { IncidentView, ReportView } from "@antibug/db";
import { parseApiKeys } from "./auth";
import { buildServer } from "./server";

const parsed = parseProfile(
  readFileSync(fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url)), "utf8"),
);
if (!parsed.ok) throw new Error("the demo profile must be valid");
const approved: ApprovalCheck = { status: "approved", profile: parsed.profile };

const SECRET = "a".repeat(32);
const OTHER_SECRET = "b".repeat(32);
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

function setup(options: { profile?: ApprovalCheck; perMinute?: number; queueDown?: boolean } = {}) {
  const reports = new Map<string, BugReport>();
  const objects = new Map<string, Uint8Array>();
  const queued: string[] = [];
  let queueDown = options.queueDown ?? false;
  const key = (workspaceId: string, messageId: string) => `${workspaceId}:${messageId}`;
  const byMessage = new Map<string, string>();
  const summary = (report: BugReport) => ({
    id: report.id,
    status: "queued" as const,
    workspaceId: report.channel.workspaceId,
    channelKind: report.channel.kind,
  });

  const app = buildServer({
    ingest: {
      store: {
        findByMessage: async (_kind, workspaceId, messageId) => {
          const id = byMessage.get(key(workspaceId, messageId));
          return id ? summary(reports.get(id)!) : null;
        },
        createReport: async (report) => {
          reports.set(report.id, report);
          byMessage.set(key(report.channel.workspaceId, report.channel.messageId), report.id);
          return { created: true, report: summary(report) };
        },
        getReport: async (id) => {
          const report = reports.get(id);
          return report ? ({ ...summary(report), textEn: null } as ReportView) : null;
        },
        getIncident: async (id, apiKeyId) => (apiKeyId === "ci" ? ({ id } as IncidentView) : null),
      },
      queue: {
        enqueue: async (id) => {
          if (queueDown) throw new Error("redis://:hunter2@redis:6379 is down");
          queued.push(id);
        },
      },
      storage: {
        put: async (storageKey, data) => void objects.set(storageKey, data),
        delete: async (storageKey) => void objects.delete(storageKey),
      },
      profile: () => options.profile ?? approved,
      apiKeys: parseApiKeys(`ci:${SECRET},other:${OTHER_SECRET}`),
      rateLimit: { perMinute: options.perMinute ?? 1000 },
    },
  });
  return { app, reports, objects, queued, restoreQueue: () => (queueDown = false) };
}

interface PostOptions {
  fields?: Record<string, string>;
  files?: [field: string, data: Buffer][];
  headers?: Record<string, string>;
}

async function post(app: FastifyInstance, { fields = {}, files = [], headers }: PostOptions) {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.append(name, value);
  for (const [name, data] of files) form.append(name, new Blob([new Uint8Array(data)]), "screenshot.png");
  const encoded = new Response(form);
  return app.inject({
    method: "POST",
    url: "/v1/reports",
    headers: {
      "content-type": encoded.headers.get("content-type")!,
      ...(headers ?? { authorization: `Bearer ${SECRET}` }),
    },
    payload: Buffer.from(await encoded.arrayBuffer()),
  });
}

const get = (app: FastifyInstance, url: string, secret = SECRET) =>
  app.inject({ method: "GET", url, headers: { "x-api-key": secret } });

describe("POST /v1/reports", () => {
  it("rejects a missing or wrong API key", async () => {
    const { app, reports } = setup();
    expect((await post(app, { fields: { text: "x" }, headers: {} })).statusCode).toBe(401);
    expect((await post(app, { fields: { text: "x" }, headers: { "x-api-key": "c".repeat(32) } })).statusCode).toBe(401);
    expect(reports.size).toBe(0);
  });

  it("stores the sanitized image, queues the report and responds 202", async () => {
    const { app, reports, objects, queued } = setup();
    const res = await post(app, {
      fields: { text: "The pay button does nothing", message_id: "m1", reporter: "ana@example.com" },
      files: [["image", PNG], ["image", Buffer.from("not an image")]],
    });
    expect(res.statusCode).toBe(202);
    const { id } = res.json();
    expect(res.json()).toMatchObject({
      status: "queued",
      attachments: [{ status: "accepted" }, { status: "rejected_type", rejectionReason: expect.any(String) }],
    });
    expect(queued).toEqual([id]);
    expect(reports.get(id)).toMatchObject({
      channel: { kind: "api", workspaceId: "ci", messageId: "m1" },
      reporter: { externalId: "ana@example.com" },
      originalText: "The pay button does nothing",
    });
    expect([...objects.keys()]).toEqual([expect.stringMatching(new RegExp(`^reports/${id}/.+\\.png$`))]);
  });

  it("does not save the same message twice", async () => {
    const { app, reports, queued } = setup();
    const first = await post(app, { fields: { text: "one", message_id: "m1" } });
    const again = await post(app, { fields: { text: "one", message_id: "m1" } });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ id: first.json().id, duplicate: true });
    expect(reports.size).toBe(1);
    // It is still queued, so it is offered to the queue again, which ignores a job it already has.
    expect(queued).toEqual([first.json().id, first.json().id]);
  });

  it("takes the message id from Idempotency-Key, separately for each API key", async () => {
    const { app, reports } = setup();
    const send = (secret: string) =>
      post(app, { fields: { text: "one" }, headers: { "x-api-key": secret, "idempotency-key": "retry-1" } });
    expect((await send(SECRET)).statusCode).toBe(202);
    expect((await send(SECRET)).statusCode).toBe(200);
    expect((await send(OTHER_SECRET)).statusCode).toBe(202);
    expect(reports.size).toBe(2);
  });

  it("queues on the client's retry if queuing failed, without showing the internal error", async () => {
    const { app, queued, restoreQueue } = setup({ queueDown: true });
    const failed = await post(app, { fields: { text: "one", message_id: "m1" } });
    expect(failed.statusCode).toBe(500);
    expect(failed.body).not.toContain("hunter2");
    restoreQueue();
    const retry = await post(app, { fields: { text: "one", message_id: "m1" } });
    expect(retry.statusCode).toBe(200);
    expect(queued).toEqual([retry.json().id]);
  });

  it.each([
    ["an empty report", { fields: {} }, 400],
    ["an unknown field", { fields: { text: "x", priority: "P0" } }, 400],
    ["a file in another field", { files: [["file", PNG]] as [string, Buffer][] }, 400],
    ["a text that is too long", { fields: { text: "x".repeat(20_001) } }, 400],
    ["a message id that is too long", { fields: { text: "x", message_id: "m".repeat(201) } }, 400],
  ])("rejects %s", async (_name, request, status) => {
    const { app, reports } = setup();
    expect((await post(app, request)).statusCode).toBe(status);
    expect(reports.size).toBe(0);
  });

  it("rejects a body that is not multipart", async () => {
    const { app } = setup();
    const res = await app.inject({
      method: "POST",
      url: "/v1/reports",
      headers: { authorization: `Bearer ${SECRET}` },
      payload: { text: "x" },
    });
    expect(res.statusCode).toBe(415);
  });

  it("responds 503 without an approved profile", async () => {
    const { app, reports } = setup({ profile: { status: "not_approved", reason: "not approved" } });
    expect((await post(app, { fields: { text: "x" } })).statusCode).toBe(503);
    expect(reports.size).toBe(0);
  });

  it("limits requests per minute, also with a wrong key", async () => {
    const { app } = setup({ perMinute: 2 });
    const guess = () => post(app, { fields: { text: "x" }, headers: { "x-api-key": "guess" } });
    expect([(await guess()).statusCode, (await guess()).statusCode, (await guess()).statusCode]).toEqual([401, 401, 429]);
    // A valid key has its own allowance.
    expect((await post(app, { fields: { text: "x" } })).statusCode).toBe(202);
  });
});

describe("GET /v1", () => {
  it("shows a report to the key that sent it, and to no other", async () => {
    const { app } = setup();
    const { id } = (await post(app, { fields: { text: "x" } })).json();
    const own = await get(app, `/v1/reports/${id}`);
    expect(own.statusCode).toBe(200);
    expect(own.json()).toEqual({ id, status: "queued", textEn: null });
    expect((await get(app, `/v1/reports/${id}`, OTHER_SECRET)).statusCode).toBe(404);
    expect((await get(app, "/v1/reports/not-a-uuid")).statusCode).toBe(404);
  });

  it("responds 404 for an incident of another key", async () => {
    const { app } = setup();
    const id = "0190f3a2-0000-7000-8000-000000000000";
    expect((await get(app, `/v1/incidents/${id}`)).statusCode).toBe(200);
    expect((await get(app, `/v1/incidents/${id}`, OTHER_SECRET)).statusCode).toBe(404);
    expect((await get(app, `/v1/incidents/${id}`, "wrong")).statusCode).toBe(401);
  });
});

describe("parseApiKeys", () => {
  it("does not repeat the secret in its errors", () => {
    expect(() => parseApiKeys("ci:short-secret")).toThrow(/at least 24 characters/);
    expect(() => parseApiKeys("ci:short-secret")).not.toThrow(/short-secret/);
  });
});
