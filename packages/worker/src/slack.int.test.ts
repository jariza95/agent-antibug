/**
 * A Slack conversation from the signed event to the replies in the thread, with real Postgres,
 * Redis and MinIO. Slack's API, the language model, the Decider and Presidio are fakes.
 */
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import type { Worker } from "bullmq";
import type { Redis } from "ioredis";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { channelRegistry, SlackAdapter } from "@antibug/channels";
import { parseProfile, type SystemProfile } from "@antibug/core";
import { createPool, createStore, migrate } from "@antibug/db";
import { FakeDecisionEngine } from "@antibug/decider";
import { createAttachmentStore, createRedis, TriageQueue } from "@antibug/integrations";
import { buildServer } from "../../api/src/server";
import { FakeLlm, type FakeCall } from "../../pipeline/src/testing";
import { createOutboxWorker } from "./outbox";
import { createTriageWorker } from "./worker";

const parsed = parseProfile(
  readFileSync(fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url)), "utf8"),
);
if (!parsed.ok) throw new Error("the demo profile must be valid");
const demo: SystemProfile = parsed.profile;
let profile = demo;

const PASSWORD = "test-only-password";
const SECRET = "test-signing-secret";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
// VAGUE and DETAIL tell the fake Decider whether the report is complete.
const CLEAR = "El botón de pagar no hace nada cuando intento comprar la taza, ya lo probé varias veces hoy";
const VAGUE = "No me funciona nada de lo que intento hacer en la tienda desde esta mañana VAGUE";

/** What the bot wrote, by thread. */
const posted: { thread_ts: string; text: string }[] = [];

let postgres: StartedPostgreSqlContainer;
let redisContainer: StartedRedisContainer;
let minio: StartedTestContainer;
let pool: ReturnType<typeof createPool>;
let redis: Redis;
let queue: TriageQueue;
let app: ReturnType<typeof buildServer>;
let workers: Worker[] = [];

const stripTags = (text: string) => text.replace(/<\/?user_report>\n?/g, "").trim();

const llm = new FakeLlm((call: FakeCall) => {
  // "Translation" keeps the words, so that the markers survive.
  if (call.system.startsWith("Translate the user report into English")) return stripTags(call.input);
  if (call.system.startsWith("Translate")) return `[es] ${stripTags(call.input)}`;
  if (call.system.startsWith("Identify")) return { language: "es" };
  if (call.system.startsWith("Describe")) {
    return { description: "A checkout error", visibleText: "Error 500", errorMessages: ["Error 500"], uiLocation: "Checkout" };
  }
  return {
    symptom: "The pay button does nothing",
    expected: null,
    actual: null,
    steps: [],
    environment: { browser: null, os: null, device: null, appVersion: null },
    errorMessages: [],
  };
});

const decider = new FakeDecisionEngine({
  layer: { type: "choice", choice: "backend", probabilities: { backend: 1 }, confidence: 1 },
  complete: (request) => {
    const state = JSON.stringify(request.state);
    return { type: "noul", noul: state.includes("VAGUE") && !state.includes("DETAIL") ? 0.05 : 0.9 };
  },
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
  await migrate(pool);
  await storage.ensureBucket();
  const store = createStore(pool, randomBytes(32).toString("hex"));
  queue = new TriageQueue(redis, 50);

  app = buildServer({
    webhooks: [
      {
        adapter: new SlackAdapter({ signingSecret: SECRET }),
        store,
        queue,
        profile: () => ({ status: "approved", profile }),
        channels: [],
      },
    ],
  });

  const channels = channelRegistry([
    new SlackAdapter({
      botToken: "xoxb-test",
      client: { chat: { postMessage: async (m: { thread_ts: string; text: string }) => void posted.push(m) } } as never,
      fetch: (async () => new Response(new Uint8Array(PNG))) as typeof fetch,
    }),
  ]);
  const log = () => {};
  workers = [
    createTriageWorker({
      connection: redis,
      queue,
      profile: () => profile,
      deps: { store, storage, queue, channels, llmModel: "test-llm", triage: { model: llm, decider, vision: () => llm, redact: async (data: Uint8Array) => Buffer.from(data), pii: { anonymize: async (text) => ({ text, entities: [] }) } } },
      log,
    }),
    createOutboxWorker({ connection: redis, store, channels, log }),
  ];
});

afterAll(async () => {
  await Promise.all(workers.map((w) => w.close()));
  await app?.close();
  await queue?.close();
  redis?.disconnect();
  await pool?.end();
  await Promise.all([postgres?.stop(), redisContainer?.stop(), minio?.stop()]);
});

async function send(event: object) {
  const payload = JSON.stringify({ type: "event_callback", team_id: "T1", event: { type: "message", user: "U1", channel: "C1", ...event } });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = `v0=${createHmac("sha256", SECRET).update(`v0:${timestamp}:${payload}`).digest("hex")}`;
  const response = await app.inject({
    method: "POST",
    url: "/webhooks/slack",
    headers: { "content-type": "application/json", "x-slack-request-timestamp": String(timestamp), "x-slack-signature": signature },
    payload,
  });
  expect(response.statusCode).toBe(200);
}

const inThread = (thread: string) => posted.filter((m) => m.thread_ts === thread).map((m) => m.text);
const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 30_000, interval: 100 });
const reportOf = async (thread: string) =>
  (await pool.query("SELECT * FROM reports WHERE thread_id = $1", [thread])).rows[0] as {
    id: string;
    status: string;
    incident_id: string | null;
    flags: string[];
    follow_up_rounds: number;
  };

describe("a report from Slack", () => {
  it("acknowledges it, reads the screenshot and replies with the priority, in the reporter's language", async () => {
    await send({ ts: "100.1", text: CLEAR, subtype: "file_share", files: [{ id: "F1", url_private: "https://files.slack.com/F1" }] });
    await until(() => expect(inThread("100.1")).toHaveLength(2));
    expect(inThread("100.1")[0]).toBe("Recibido. Estoy revisando tu reporte.");
    expect(inThread("100.1")[1]).toMatch(/^\[es\] Thanks[\s\S]*Priority: P\d/);
    expect((await reportOf("100.1")).status).toBe("triaged");
    const { rows } = await pool.query("SELECT status, source_id, vision FROM attachments");
    expect(rows).toEqual([{ status: "accepted", source_id: "F1", vision: expect.objectContaining({ description: "A checkout error" }) }]);
  });

  it("asks about a vague report, and triages it again with the reply", async () => {
    await send({ ts: "200.1", text: VAGUE });
    await until(() => expect(inThread("200.1")).toHaveLength(2));
    expect(inThread("200.1")[1]).toMatch(/^\[es\] To look into this[\s\S]*the steps/);
    await until(async () => expect((await reportOf("200.1")).status).toBe("awaiting_info"));
    expect(await reportOf("200.1")).toMatchObject({ incident_id: null, follow_up_rounds: 1 });

    await send({ ts: "201.1", thread_ts: "200.1", text: "DETAIL: pulso pagar en el carrito y no pasa nada" });
    await until(async () => expect((await reportOf("200.1")).status).toBe("triaged"));
    expect((await reportOf("200.1")).incident_id).not.toBeNull();
    await until(() => expect(inThread("200.1")[2]).toContain("Thanks"));

    const { rows } = await pool.query("SELECT original_text FROM follow_ups");
    expect(rows).toEqual([{ original_text: expect.stringMatching(/^v1:/) }]);
  });

  it("goes on when nobody answers", async () => {
    // About one second.
    profile = { ...demo, followUp: { ...demo.followUp, timeoutHours: 0.0003 } };
    await send({ ts: "300.1", text: VAGUE });
    await until(async () => expect((await reportOf("300.1")).status).toBe("triaged"));
    const report = await reportOf("300.1");
    expect(report).toMatchObject({ follow_up_rounds: 1, flags: ["follow_up_timeout"] });
    expect(report.incident_id).not.toBeNull();
    profile = demo;
  });
});
