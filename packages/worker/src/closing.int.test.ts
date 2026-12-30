/**
 * From a report to "it is fixed" and back again, with real Postgres with pgvector and Redis: the
 * signed GitHub webhook resolves the incident, its reporters are told in their language, the fix is
 * kept in the knowledge base, and the same bug reported later reopens it. The language model, the
 * embeddings, the Decider, GitHub and the channels are fakes.
 */
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import type { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { channelRegistry, type ChannelSender, type OutboundMessage } from "@antibug/channels";
import { parseProfile, type BugReport, type CommentContent, type SystemProfile, type UrgencyResult } from "@antibug/core";
import { createPool, createStore, migrate, newId, type Store } from "@antibug/db";
import { FakeDecisionEngine } from "@antibug/decider";
import { createRedis, TriageQueue } from "@antibug/integrations";
import { writeKnowledge } from "@antibug/pipeline";
import { buildServer } from "../../api/src/server";
import { FakeLlm, type FakeCall } from "../../pipeline/src/testing";
import { createIncidentWorkers } from "./incidents";
import { createOutboxWorker } from "./outbox";
import { createTriageWorker } from "./worker";

const parsed = parseProfile(
  readFileSync(fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url)), "utf8"),
);
if (!parsed.ok) throw new Error("the demo profile must be valid");
const profile: SystemProfile = parsed.profile;

const SECRET = "a-webhook-secret-of-24-characters";
const sent: [kind: string, message: OutboundMessage][] = [];
const comments: CommentContent[] = [];
const pii = { anonymize: async (text: string) => ({ text, entities: [] }) };

let postgres: StartedPostgreSqlContainer;
let redisContainer: StartedRedisContainer;
let pool: ReturnType<typeof createPool>;
let redis: Redis;
let store: Store;
let queue: TriageQueue;
let app: ReturnType<typeof buildServer>;
let workers: { close(): Promise<void> }[] = [];

/** The same direction for the same bug. */
const embed = async () => {
  const vector = new Array<number>(1536).fill(0);
  vector[0] = 1;
  return vector;
};

const llm = new FakeLlm((call: FakeCall) => {
  if (call.system.startsWith("Identify")) return { language: call.input.includes("cupón") ? "es" : "en" };
  if (call.system.startsWith("Translate")) {
    // To the reporter's language, or their report to English.
    return call.system.includes("Spanish") || call.system.includes('"es"') ? `ES: ${call.input}` : "I cannot pay with the coupon";
  }
  if (call.system.startsWith("A software bug has been resolved")) {
    return { symptom: "Paying fails with a coupon", rootCause: "Rounding", fixSummary: "Round once", workaround: "Pay without the coupon." };
  }
  return {
    symptom: "Paying fails with a coupon",
    expected: null,
    actual: null,
    steps: [],
    environment: { browser: null, os: null, device: null, appVersion: null },
    errorMessages: [],
  };
});

const channel = (kind: "slack" | "email"): ChannelSender => ({
  kind,
  reply: async (_channel, message) => void sent.push([kind, message]),
});

beforeAll(async () => {
  [postgres, redisContainer] = await Promise.all([
    new PostgreSqlContainer("pgvector/pgvector:pg16").start(),
    new RedisContainer("redis:7").start(),
  ]);
  pool = createPool(postgres.getConnectionUri());
  redis = createRedis(redisContainer.getConnectionUrl());
  await migrate(pool);
  store = createStore(pool, randomBytes(32).toString("hex"));
  queue = new TriageQueue(redis, 50);

  const decider = new FakeDecisionEngine({
    layer: { type: "choice", choice: "backend", probabilities: { backend: 1 }, confidence: 0.95 },
    service: { type: "choice", choice: "checkout-api", probabilities: { "checkout-api": 1 }, confidence: 0.95 },
    complete: { type: "noul", noul: 0.9 },
    same_bug: { type: "noul", noul: 0.97 },
    known_bug: { type: "noul", noul: 0.97 },
  });
  const channels = channelRegistry([channel("slack"), channel("email")]);
  const log = () => {};
  app = buildServer({ githubWebhook: { secret: SECRET, store, queue, delayMs: 50 } });
  workers = [
    createTriageWorker({
      connection: redis,
      queue,
      profile: () => profile,
      deps: {
        store,
        storage: { get: async () => new Uint8Array(), put: async () => {} },
        queue,
        channels,
        llmModel: "test-llm",
        triage: {
          model: llm,
          decider,
          redact: async (data: Uint8Array) => Buffer.from(data),
          pii,
          dedup: {
            embed,
            candidates: (embedding, options) => store.findSimilarIncidents(embedding, options),
            known: (embedding, options) => store.findKnownIssues(embedding, options),
          },
        },
      },
      log,
    }),
    createOutboxWorker({ connection: redis, store, channels, log }),
    await createIncidentWorkers({
      connection: redis,
      queue,
      profile: () => profile,
      deps: {
        store,
        queue,
        channels,
        tracker: {
          upsertIssue: async (issue) => ({ repo: issue.repo, number: 1, url: "u" }),
          updateIssue: async (_issue, comment) => void comments.push(comment),
          readResolution: async () => ({ pullRequests: [{ title: "Round the total once", body: "Fixes #1" }], comments: [] }),
        },
        translate: async (english) => `ES: ${english}`,
        learn: (bug) => writeKnowledge(llm, pii, bug),
        log,
      },
    }),
  ];
});

afterAll(async () => {
  await Promise.all(workers.map((w) => w.close()));
  await app?.close();
  await queue?.close();
  redis?.disconnect();
  await pool?.end();
  await Promise.all([postgres?.stop(), redisContainer?.stop()]);
});

async function submit(kind: "slack" | "email", text: string): Promise<string> {
  const id = newId();
  const report: BugReport = {
    id,
    channel: { kind, workspaceId: "w", channelId: "c", threadId: id, messageId: id },
    reporter: { externalId: "u" },
    receivedAt: new Date().toISOString(),
    originalText: text,
    attachments: [],
    followUps: [],
    flags: [],
  };
  await store.createReport(report);
  await queue.enqueue(id);
  return id;
}

const until = <T>(check: () => Promise<T>) => vi.waitFor(check, { timeout: 30_000, interval: 100 });

const triaged = (reportId: string) =>
  until(async () => {
    const report = await store.getReport(reportId);
    expect(report!.status).toBe("triaged");
    return report!;
  });

const rows = async <T>(sql: string) => (await pool.query(sql)).rows as T[];

async function webhook(event: string, payload: object) {
  const body = JSON.stringify(payload);
  return app.inject({
    method: "POST",
    url: "/webhooks/github",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`,
    },
    payload: body,
  });
}

describe("closing the loop", () => {
  let incidentId: string;
  let repo: string;
  let closedAt: string;

  const repository = () => ({ full_name: repo, default_branch: "main" });
  const closed = () => ({
    action: "closed",
    repository: repository(),
    issue: { number: 1, state_reason: "completed", closed_at: closedAt },
  });
  const incident = async () =>
    (await rows<{ status: string; priority: string; urgency: UrgencyResult; has_workaround: boolean }>("SELECT * FROM incidents"))[0]!;
  const messages = (kind: string) => sent.filter(([, m]) => m.kind === kind);

  it("tells every reporter in their language once the fix is merged, and remembers it", async () => {
    incidentId = (await triaged(await submit("slack", "No puedo pagar mi pedido cuando uso el cupón que me enviaron"))).incidentId!;
    const second = await triaged(await submit("email", "I cannot pay for my order when I use the coupon that you sent me"));
    expect(second.incidentId).toBe(incidentId);
    await until(async () => expect((await rows("SELECT 1 FROM incidents WHERE github_issue = 1"))).toHaveLength(1));
    repo = (await rows<{ github_repo: string }>("SELECT github_repo FROM incidents"))[0]!.github_repo;
    closedAt = new Date().toISOString();

    expect((await webhook("issues", closed())).statusCode).toBe(200);
    const pull = {
      number: 8,
      html_url: `https://github.com/${repo}/pull/8`,
      title: "Round the total once",
      body: "Fixes #1",
      merged: true,
      merged_at: closedAt,
      base: { ref: "main" },
    };
    expect((await webhook("pull_request", { action: "closed", repository: repository(), pull_request: pull })).statusCode).toBe(200);

    await until(async () => expect(messages("resolved")).toHaveLength(2));
    const texts = Object.fromEntries(messages("resolved").map(([kind, m]) => [kind, m.text]));
    expect(texts["slack"]).toMatch(/^ES: The problem you reported has been fixed/);
    expect(texts["email"]).toMatch(/^The problem you reported has been fixed/);
    await until(async () =>
      expect(await rows("SELECT symptom, root_cause, workaround, pr_url FROM knowledge_entries")).toEqual([
        { symptom: "Paying fails with a coupon", root_cause: "Rounding", workaround: "Pay without the coupon.", pr_url: pull.html_url },
      ]),
    );
    await until(async () => expect(await rows("SELECT DISTINCT status FROM notifications")).toEqual([{ status: "sent" }]));
    expect(await incident()).toMatchObject({ status: "resolved", has_workaround: true });
  });

  it("reopens it, one level higher and with the workaround, when the bug is reported again", async () => {
    const before = (await incident()).priority;
    const report = await triaged(await submit("email", "Paying with the coupon fails again for me today, the same as before"));
    expect(report.incidentId).toBe(incidentId);

    const after = await incident();
    expect(after.status).toBe("regressed");
    expect(Number(after.priority[1])).toBe(Math.max(0, Number(before[1]) - 1));
    expect(after.urgency.regressionFloor).toBe(after.priority);
    await until(async () => expect(messages("triage_summary").at(-1)![1].text).toContain("In the meantime: Pay without the coupon."));
    await until(async () => expect(comments.some((c) => c.reopen)).toBe(true));
    // Everybody is to be told again when it is really fixed.
    expect(await rows("SELECT DISTINCT status FROM notifications")).toEqual([{ status: "pending" }]);
    const { rows: purposes } = await pool.query("SELECT DISTINCT purpose FROM decisions_log ORDER BY purpose");
    expect(purposes.map((r: { purpose: string }) => r.purpose)).toContain("known_issue");
  });

  it("ignores an old event, and resolves it again with a new one", async () => {
    expect((await webhook("issues", closed())).statusCode).toBe(200);
    expect((await incident()).status).toBe("regressed");

    sent.length = 0;
    closedAt = new Date(Date.now() + 1000).toISOString();
    await webhook("issues", closed());
    await until(async () => expect(messages("resolved")).toHaveLength(3));
    expect((await incident()).status).toBe("resolved");
    await until(async () => expect(await rows("SELECT 1 FROM knowledge_entries")).toHaveLength(1));
  });
});
