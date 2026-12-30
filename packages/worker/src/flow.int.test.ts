/**
 * API, queue, worker and database together, with real Postgres, Redis and MinIO. The language
 * model, the Decider and Presidio are fakes.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import { Queue, type Worker } from "bullmq";
import type { Redis } from "ioredis";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { channelRegistry } from "@antibug/channels";
import { parseProfile, type SystemProfile } from "@antibug/core";
import { createPool, createStore, migrate, type Store } from "@antibug/db";
import { FakeDecisionEngine } from "@antibug/decider";
import {
  checkPostgres,
  checkRedis,
  checkStorage,
  createAttachmentStore,
  createRedis,
  PiiUnavailableError,
  QUEUE_PREFIX,
  TRIAGE_QUEUE,
  TriageQueue,
  type TriageJob,
} from "@antibug/integrations";
import { parseApiKeys } from "../../api/src/auth";
import { buildServer } from "../../api/src/server";
import { FakeLlm, type FakeCall } from "../../pipeline/src/testing";
import { createTriageWorker } from "./worker";

const parsed = parseProfile(
  readFileSync(fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url)), "utf8"),
);
if (!parsed.ok) throw new Error("the demo profile must be valid");
const profile: SystemProfile = parsed.profile;

const PASSWORD = "test-only-password";
const SECRET = "k".repeat(32);
const EMAIL = "ana.perez@example.com";
const TEXT = `I cannot log in to the shop with ${EMAIL} although the password that I am using is the correct one`;
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

let postgres: StartedPostgreSqlContainer;
let redisContainer: StartedRedisContainer;
let minio: StartedTestContainer;
let pool: ReturnType<typeof createPool>;
let redis: Redis;
let store: Store;
let queue: TriageQueue;
let jobs: Queue<TriageJob>;
let worker: Worker<TriageJob>;
let app: ReturnType<typeof buildServer>;

const decider = new FakeDecisionEngine();
const logs: string[] = [];
/** What is broken at the moment. */
const broken = { presidio: false, storage: false, profile: false };

const requireProfile = () => {
  if (broken.profile) throw new Error("no approved profile");
  return profile;
};

const llm = () =>
  new FakeLlm((call: FakeCall) => {
    if (call.system.startsWith("Extract")) {
      return {
        symptom: "Login fails with the right password",
        expected: null,
        actual: null,
        steps: [],
        environment: { browser: null, os: null, device: null, appVersion: null },
        errorMessages: [],
      };
    }
    return { description: "An error page", visibleText: "Error 500", errorMessages: ["Error 500"], uiLocation: null };
  });

beforeAll(async () => {
  [postgres, redisContainer, minio] = await Promise.all([
    new PostgreSqlContainer("pgvector/pgvector:pg16").start(),
    new RedisContainer("redis:7").start(),
    new GenericContainer("pgsty/silo:RELEASE.2026-12-16T00-00-00Z")
      .withCommand(["server", "/data"])
      .withEnvironment({ MINIO_ROOT_USER: "antibug", MINIO_ROOT_PASSWORD: PASSWORD })
      .withExposedPorts(9000)
      .withWaitStrategy(Wait.forHttp("/minio/health/live", 9000))
      .start(),
  ]);
  pool = createPool(postgres.getConnectionUri());
  redis = createRedis(redisContainer.getConnectionUrl());
  const storage = createAttachmentStore({
    S3_ENDPOINT: `http://${minio.getHost()}:${minio.getMappedPort(9000)}`,
    MINIO_ROOT_USER: "antibug",
    MINIO_ROOT_PASSWORD: PASSWORD,
  });
  await checkPostgres(pool);
  await migrate(pool);
  await checkRedis(redis);
  await checkStorage(storage, { createBucket: true });

  store = createStore(pool, randomBytes(32).toString("hex"));
  // A short backoff, so that the six attempts take seconds instead of two hours.
  queue = new TriageQueue(redis, 50);
  jobs = new Queue<TriageJob>(TRIAGE_QUEUE, { connection: redis, prefix: QUEUE_PREFIX });
  app = buildServer({
    ingest: {
      store,
      queue,
      storage,
      profile: () => ({ status: "approved", profile }),
      apiKeys: parseApiKeys(`ci:${SECRET},other:${"o".repeat(32)}`),
      rateLimit: { perMinute: 1000, redis },
    },
  });
  worker = createTriageWorker({
    connection: redis,
    queue,
    profile: requireProfile,
    deps: {
      store,
      queue,
      channels: channelRegistry([]),
      storage: {
        put: (key, data, mime) => storage.put(key, data, mime),
        get: async (key) => {
          if (broken.storage) throw new Error("cannot connect to redis://:s3cretvalue@redis:6379");
          return storage.get(key);
        },
      },
      llmModel: "test-llm",
      triage: {
        model: llm(),
        decider,
        vision: () => llm(),
        redact: async (data: Uint8Array) => Buffer.from(data), pii: {
          anonymize: async (text) => {
            if (broken.presidio) throw new PiiUnavailableError("connection refused");
            return { text: text.replace(/\S+@\S+\.\w+/g, "<EMAIL_ADDRESS>"), entities: [] };
          },
        },
      },
    },
    log: (_level, message, fields) => logs.push(`${message} ${JSON.stringify(fields)}`),
  });
});

afterAll(async () => {
  await worker?.close();
  await app?.close();
  await jobs?.close();
  await queue?.close();
  redis?.disconnect();
  await pool?.end();
  await Promise.all([postgres?.stop(), redisContainer?.stop(), minio?.stop()]);
});

async function send(messageId: string, secret = SECRET) {
  const form = new FormData();
  form.append("text", TEXT);
  form.append("message_id", messageId);
  form.append("reporter", EMAIL);
  form.append("image", new Blob([new Uint8Array(PNG)]), "error.png");
  const encoded = new Response(form);
  return app.inject({
    method: "POST",
    url: "/v1/reports",
    headers: { authorization: `Bearer ${secret}`, "content-type": encoded.headers.get("content-type")! },
    payload: Buffer.from(await encoded.arrayBuffer()),
  });
}

const read = (url: string, secret = SECRET) => app.inject({ method: "GET", url, headers: { "x-api-key": secret } });

const until = <T>(check: () => Promise<T>) => vi.waitFor(check, { timeout: 30_000, interval: 100 });

const finished = (id: string) =>
  until(async () => {
    const report = (await read(`/v1/reports/${id}`)).json();
    expect(report.status).not.toBe("queued");
    return report;
  });

const count = async (sql: string) => Number((await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${sql}`)).rows[0]!.n);

describe("from POST /v1/reports to the incident", () => {
  let reportId: string;

  it("triages the report and leaves an incident that can be read", async () => {
    const accepted = await send("m1");
    expect(accepted.statusCode).toBe(202);
    reportId = accepted.json().id;

    const report = await finished(reportId);
    expect(report).toMatchObject({
      status: "triaged",
      textEn: expect.stringContaining("<EMAIL_ADDRESS>"),
      flags: [],
      attachments: [{ status: "accepted", vision: { description: "An error page" } }],
      triage: { versions: { deciderModel: "fake", llmModel: "test-llm" } },
    });
    expect(JSON.stringify(report)).not.toContain(EMAIL);

    const incident = await read(`/v1/incidents/${report.incidentId}`);
    expect(incident.statusCode).toBe(200);
    expect(incident.json()).toMatchObject({
      status: "open",
      title: "Login fails with the right password",
      priority: expect.stringMatching(/^P[0-4]$/),
      reportIds: [reportId],
      events: [{ type: "created", actor: "system" }],
    });
    expect((await read(`/v1/incidents/${report.incidentId}`, "o".repeat(32))).statusCode).toBe(404);
  });

  it("does not duplicate a message that arrives again", async () => {
    const again = await send("m1");
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ id: reportId, status: "triaged", duplicate: true });
    expect(await count("reports")).toBe(1);
    expect(await count("incidents")).toBe(1);
  });

  it("logs every question asked to the Decider", async () => {
    const asked = decider.requests.flatMap((request) => Object.keys(request.questions));
    const { rows } = await pool.query<{ question_key: string }>(
      "SELECT question_key FROM decisions_log WHERE answer IS NOT NULL AND question IS NOT NULL AND triage_result_id IS NOT NULL",
    );
    expect(rows.map((r) => r.question_key).sort()).toEqual(asked.sort());
  });

  it("keeps personal data encrypted at rest", async () => {
    const { rows } = await pool.query("SELECT * FROM reports");
    expect(rows[0].original_text).toMatch(/^v1:/);
    expect(rows[0].reporter_external_id).toMatch(/^v1:/);
    expect(JSON.stringify(rows)).not.toContain(EMAIL);
    expect((await store.loadReport(reportId))!.report).toMatchObject({ originalText: TEXT, reporter: { externalId: EMAIL } });
  });

  it("records who sent the report in the audit log", async () => {
    const { rows } = await pool.query("SELECT actor, action, target FROM audit_log");
    expect(rows).toEqual([{ actor: "api:ci", action: "report.accepted", target: reportId }]);
  });

  it("saves the triage only once if a job runs twice", async () => {
    const { report } = (await store.loadReport(reportId))!;
    const again = await store.saveTriage({
      report,
      extraction: null,
      classification: null,
      urgency: null,
      route: null,
      needsReview: false,
      embedding: null,
      duplicateOf: null,
      evidence: null,
      followUpRounds: 0,
      status: "triaged",
      versions: { profileHash: "", deciderModel: "fake", llmModel: "test-llm", pipeline: "0" },
      decisions: [],
      durationMs: 1,
    });
    expect(again).toBeNull();
    expect(await count("triage_results")).toBe(1);
  });
});

describe("when something is down", () => {
  const dead = async (reportId: string) => {
    const job = await until(async () => {
      const found = await queue.dead.getJob(reportId);
      expect(found).toBeDefined();
      return found!;
    });
    return job.data;
  };

  it("waits for an approved profile without using up attempts", async () => {
    broken.profile = true;
    const { id } = (await send("m2")).json();
    await until(async () => expect(await (await jobs.getJob(id))!.getState()).toBe("delayed"));
    expect((await jobs.getJob(id))!.attemptsMade).toBe(0);
    broken.profile = false;
    await (await jobs.getJob(id))!.promote();
    expect((await finished(id)).status).toBe("triaged");
  });

  it("moves a report to the dead queue after six attempts without Presidio", async () => {
    broken.presidio = true;
    const { id } = (await send("m3")).json();
    expect(await dead(id)).toEqual({ reportId: id, reason: "Presidio is unavailable" });
    expect(await finished(id)).toMatchObject({ status: "failed", incidentId: null, textEn: null });
    broken.presidio = false;
  });

  it("moves a job that keeps failing to the dead queue, without secrets in the reason or the logs", async () => {
    broken.storage = true;
    const { id } = (await send("m4")).json();
    const job = await dead(id);
    expect(job.reason).toContain("cannot connect");
    expect(job.reason).not.toContain("s3cretvalue");
    expect((await finished(id)).status).toBe("failed");
    expect(logs.join("\n")).not.toContain("s3cretvalue");
    broken.storage = false;
  });
});
