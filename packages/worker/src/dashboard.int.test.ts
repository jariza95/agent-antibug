/** Users, sessions, incident pages and retries with real Postgres and Redis. */
import { randomBytes } from "node:crypto";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import { Queue } from "bullmq";
import type { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BugReport, Classification, UrgencyResult } from "@antibug/core";
import { createDashboardStore, createPool, createStore, createUser, migrate, newId, type DashboardStore, type Store } from "@antibug/db";
import { createRedis, QUEUE_PREFIX, TRIAGE_QUEUE, TriageQueue, underLimit } from "@antibug/integrations";
import { redisSessions } from "../../api/src/dashboard/sessions";
import { buildServer } from "../../api/src/server";

const PASSWORD = "correct horse battery";

let postgres: StartedPostgreSqlContainer;
let redisContainer: StartedRedisContainer;
let pool: ReturnType<typeof createPool>;
let redis: Redis;
let queue: TriageQueue;
let store: Store;
let dashboard: DashboardStore;
let app: ReturnType<typeof buildServer>;

beforeAll(async () => {
  [postgres, redisContainer] = await Promise.all([
    new PostgreSqlContainer("pgvector/pgvector:pg16").start(),
    new RedisContainer("redis:7").start(),
  ]);
  pool = createPool(postgres.getConnectionUri());
  redis = createRedis(redisContainer.getConnectionUrl());
  await migrate(pool);
  const key = randomBytes(32).toString("hex");
  store = createStore(pool, key);
  dashboard = createDashboardStore(pool, key);
  queue = new TriageQueue(redis);
  app = buildServer({
    dashboard: {
      store: dashboard,
      sessions: redisSessions(redis),
      storage: { get: async () => new Uint8Array() },
      queue,
      limit: (name, max, seconds) => underLimit(redis, name, max, seconds),
      fakeDecider: false,
    },
  });
});

afterAll(async () => {
  await app?.close();
  await queue?.close();
  redis?.disconnect();
  await pool?.end();
  await Promise.all([postgres?.stop(), redisContainer?.stop()]);
});

const report = (): BugReport => {
  const id = newId();
  return {
    id,
    channel: { kind: "slack", workspaceId: "T", channelId: "C", threadId: id, messageId: id },
    reporter: { externalId: "U123" },
    receivedAt: new Date().toISOString(),
    originalText: "No puedo pagar mi pedido",
    attachments: [],
    followUps: [],
    flags: [],
  };
};

const scored = { value: "checkout-api", confidence: 0.5, probabilities: {} };
const classification: Classification = {
  layer: { ...scored, value: "backend" },
  service: scored,
  severity: { level: 2, label: "major", confidence: 1 },
  frustration: { level: 1, label: "annoyed", confidence: 1 },
  complete: 1,
  blocked: 1,
};
const urgency: UrgencyResult = { score: 60, priority: "P1", factors: [], explanation: "P1 (score 60.0)." };

async function triaged(): Promise<{ reportId: string; incidentId: string }> {
  const draft = report();
  await store.createReport(draft);
  const incidentId = await store.saveTriage({
    report: { ...draft, language: "es", textEn: "I cannot pay for my order" },
    extraction: null,
    classification,
    urgency,
    route: { route: "human", ruleId: "human_p1", explanation: "The priority is P1." },
    needsReview: true,
    status: "triaged",
    followUpRounds: 0,
    embedding: null,
    duplicateOf: null,
    evidence: null,
    versions: { profileHash: "h", deciderModel: "d", llmModel: "l", pipeline: "0" },
    decisions: [{ purpose: "triage", questionKey: "layer", question: {}, stateHash: "s", answer: { choice: "backend" }, model: "d", latencyMs: 3 }],
    durationMs: 10,
  });
  return { reportId: draft.id, incidentId: incidentId! };
}

async function login(email: string): Promise<Record<string, string>> {
  const res = await app.inject({
    method: "POST",
    url: "/login",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({ email, password: PASSWORD }).toString(),
  });
  expect(res.statusCode).toBe(303);
  return { cookie: `antibug_session=${res.cookies[0]!.value}` };
}

describe("the dashboard with real services", () => {
  it("creates users once, with hashed passwords", async () => {
    await createUser(dashboard, "Lead@Example.com", "triager", PASSWORD);
    await expect(createUser(dashboard, "lead@example.com", "viewer", PASSWORD)).rejects.toThrow("already exists");
    await expect(createUser(dashboard, "x@example.com", "owner", PASSWORD)).rejects.toThrow("role must be");
    await expect(createUser(dashboard, "x@example.com", "viewer", "short")).rejects.toThrow("12 characters");
    const user = (await dashboard.findUser("lead@example.com"))!;
    expect(user.passwordHash).toMatch(/^\$argon2id\$/);
  });

  it("lists, filters and shows incidents, decrypting the original for a triager", async () => {
    const { incidentId } = await triaged();
    expect(await dashboard.listIncidents({ channel: "slack", language: "es", route: "human", needsReview: true })).toMatchObject([
      { id: incidentId, priority: "P1" },
    ]);
    expect(await dashboard.listIncidents({ language: "fr" })).toEqual([]);

    const headers = await login("lead@example.com");
    const page = await app.inject({ method: "GET", url: `/incidents/${incidentId}`, headers });
    expect(page.statusCode).toBe(200);
    for (const text of ["No puedo pagar mi pedido", "I cannot pay for my order", "U123", "The priority is P1.", "backend"]) {
      expect(page.body).toContain(text);
    }
  });

  it("lists failed reports and queues one again", async () => {
    const draft = report();
    await store.createReport(draft);
    await queue.enqueue(draft.id);
    await store.markFailed(draft.id);
    await queue.dead.add("dead", { reportId: draft.id, reason: "Presidio is unavailable" }, { jobId: draft.id });
    const headers = await login("lead@example.com");
    expect((await app.inject({ method: "GET", url: "/dead", headers })).body).toContain("Presidio is unavailable");
    const csrf = /name="_csrf" value="([^"]+)"/.exec((await app.inject({ method: "GET", url: "/dead", headers })).body)![1]!;

    const res = await app.inject({
      method: "POST",
      url: `/dead/${draft.id}/retry`,
      headers: { ...headers, "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ _csrf: csrf }).toString(),
    });
    expect(res.statusCode).toBe(303);
    expect((await store.getReport(draft.id))!.status).toBe("queued");
    expect(await queue.deadJobs()).toEqual([]);
    const jobs = new Queue(TRIAGE_QUEUE, { connection: redis, prefix: QUEUE_PREFIX });
    expect(await (await jobs.getJob(draft.id))!.getState()).toBe("waiting");
    await jobs.close();
  });
});
