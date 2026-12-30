/**
 * A conversation by email with a real mail server (GreenMail), Postgres, Redis and MinIO. The
 * language model, the Decider and Presidio are fakes.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import { ImapFlow } from "imapflow";
import type { Redis } from "ioredis";
import { simpleParser, type ParsedMail } from "mailparser";
import { createTransport } from "nodemailer";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { channelRegistry, EmailSender, ImapEmailSource, receiveEmail } from "@antibug/channels";
import { parseProfile, type SystemProfile } from "@antibug/core";
import { createPool, createStore, migrate } from "@antibug/db";
import { FakeDecisionEngine } from "@antibug/decider";
import { createAttachmentStore, createRedis, TriageQueue, underLimit } from "@antibug/integrations";
import { FakeLlm, type FakeCall } from "../../pipeline/src/testing";
import { createOutboxWorker } from "./outbox";
import { createTriageWorker } from "./worker";

const parsed = parseProfile(
  readFileSync(fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url)), "utf8"),
);
if (!parsed.ok) throw new Error("the demo profile must be valid");
const profile: SystemProfile = parsed.profile;

const PASSWORD = "test-only-password";
const BOX = "bugs@example.com";
const USER = "ana@example.org";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

let postgres: StartedPostgreSqlContainer;
let redisContainer: StartedRedisContainer;
let minio: StartedTestContainer;
let mail: StartedTestContainer;
let pool: ReturnType<typeof createPool>;
let redis: Redis;
let queue: TriageQueue;
let source: ImapEmailSource;
let workers: { close(): Promise<void> }[] = [];

const stripTags = (text: string) => text.replace(/<\/?user_report>\n?/g, "").trim();
const llm = new FakeLlm((call: FakeCall) => {
  if (call.system.startsWith("Translate the user report into English")) return stripTags(call.input);
  if (call.system.startsWith("Translate")) return `[es] ${stripTags(call.input)}`;
  if (call.system.startsWith("Identify")) return { language: "es" };
  if (call.system.startsWith("Describe")) {
    return { description: "A checkout error", visibleText: "Error 500", errorMessages: ["Error 500"], uiLocation: null };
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
/** A report is incomplete until the reply with DETAIL arrives. */
const decider = new FakeDecisionEngine({
  layer: { type: "choice", choice: "backend", probabilities: { backend: 1 }, confidence: 1 },
  complete: (request) => ({ type: "noul", noul: JSON.stringify(request.state).includes("DETAIL") ? 0.9 : 0.05 }),
});

beforeAll(async () => {
  [postgres, redisContainer, minio, mail] = await Promise.all([
    new PostgreSqlContainer("pgvector/pgvector:pg16").start(),
    new RedisContainer("redis:7").start(),
    new GenericContainer("pgsty/silo:RELEASE.2026-12-16T00-00-00Z")
      .withCommand(["server", "/data"])
      .withEnvironment({ MINIO_ROOT_USER: "antibug", MINIO_ROOT_PASSWORD: PASSWORD })
      .withExposedPorts(9000)
      .withWaitStrategy(Wait.forHttp("/minio/health/live", 9000))
      .start(),
    // Any password works, and mailboxes are created as mail arrives.
    new GenericContainer("greenmail/standalone:2.1.8")
      .withExposedPorts(3025, 3143)
      .withWaitStrategy(Wait.forLogMessage(/Starting GreenMail API server/))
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

  const sender = new EmailSender({ smtpUrl: smtpUrl(), address: BOX });
  const channels = channelRegistry([sender]);
  const log = () => {};
  workers = [
    createTriageWorker({
      connection: redis,
      queue,
      profile: () => profile,
      deps: {
        store,
        storage,
        queue,
        channels,
        llmModel: "test-llm",
        triage: { model: llm, decider, vision: () => llm, redact: async (data: Uint8Array) => Buffer.from(data), pii: { anonymize: async (text) => ({ text, entities: [] }) } },
      },
      log,
    }),
    createOutboxWorker({ connection: redis, store, channels, log }),
  ];
  const intake = {
    address: BOX,
    store,
    queue,
    storage,
    profile: () => profile,
    allow: (from: string) => underLimit(redis, `email:${from}`, 5, 3600),
  };
  source = new ImapEmailSource({
    url: `imap://${encodeURIComponent(BOX)}:x@${mail.getHost()}:${mail.getMappedPort(3143)}`,
    pollMs: 300,
    receive: (raw) => receiveEmail(raw, intake),
    log,
  });
  source.start();
});

afterAll(async () => {
  await source?.stop();
  await Promise.all(workers.map((w) => w.close()));
  await queue?.close();
  redis?.disconnect();
  await pool?.end();
  await Promise.all([postgres?.stop(), redisContainer?.stop(), minio?.stop(), mail?.stop()]);
});

const smtpUrl = () => `smtp://${mail.getHost()}:${mail.getMappedPort(3025)}`;
const userSends = (message: Parameters<ReturnType<typeof createTransport>["sendMail"]>[0]) =>
  createTransport(smtpUrl()).sendMail({ from: USER, to: BOX, ...message });

/** What has arrived in the user's mailbox. */
async function inbox(): Promise<ParsedMail[]> {
  const client = new ImapFlow({
    host: mail.getHost(),
    port: mail.getMappedPort(3143),
    secure: false,
    auth: { user: USER, pass: "x" },
    logger: false,
  });
  await client.connect();
  const lock = await client.getMailboxLock("INBOX");
  try {
    const messages: ParsedMail[] = [];
    for await (const message of client.fetch("1:*", { source: true })) messages.push(await simpleParser(message.source!));
    return messages;
  } finally {
    lock.release();
    await client.logout();
  }
}

const until = <T>(check: () => Promise<T>) => vi.waitFor(check, { timeout: 30_000, interval: 300 });
const arrives = (count: number) =>
  until(async () => {
    const messages = await inbox();
    expect(messages.length).toBeGreaterThanOrEqual(count);
    return messages;
  });
const report = async () =>
  (await pool.query("SELECT * FROM reports")).rows[0] as { status: string; incident_id: string | null; text_en: string };

describe("a report by email", () => {
  it("is acknowledged and asked about, in the thread of the reporter", async () => {
    await userSends({
      messageId: "<first@example.org>",
      subject: "El pago no funciona",
      text: "No puedo pagar mi pedido desde esta mañana, el botón de pagar no hace nada",
      attachments: [{ filename: "error.png", content: PNG, cid: "shot" }],
    });

    const messages = await arrives(2);
    expect(messages.map((m) => [m.subject, m.inReplyTo])).toEqual([
      ["Re: El pago no funciona", "<first@example.org>"],
      ["Re: El pago no funciona", "<first@example.org>"],
    ]);
    expect(messages[0]!.text).toContain("Recibido");
    expect(messages[1]!.text).toContain("[es] To look into this");
    expect(messages[0]!.headers.get("auto-submitted")).toBe("auto-replied");
    await until(async () => expect((await report()).status).toBe("awaiting_info"));
    const { rows } = await pool.query("SELECT status, vision FROM attachments");
    expect(rows).toEqual([{ status: "accepted", vision: expect.objectContaining({ description: "A checkout error" }) }]);
  });

  it("is triaged again with the reply of the reporter, who gets the result", async () => {
    await userSends({
      subject: "Re: El pago no funciona",
      text: "DETAIL: pulso pagar en el carrito y no pasa nada\n\nOn Monday, bugs@example.com wrote:\n> Could you reply",
      inReplyTo: "<first@example.org>",
      references: "<first@example.org>",
    });

    const messages = await arrives(3);
    expect(messages[2]!.text).toMatch(/\[es\] Thanks[\s\S]*Priority: P\d/);
    const current = await report();
    expect(current.status).toBe("triaged");
    expect(current.incident_id).not.toBeNull();
    expect(current.text_en).toContain("DETAIL");
    expect(current.text_en).not.toContain("Could you reply");
  });

  it("does not answer an automatic reply", async () => {
    await userSends({ subject: "Out of office", text: "I am away", headers: { "Auto-Submitted": "auto-replied" } });
    // Long enough for two polls.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(await count()).toBe(1);
    expect(await inbox()).toHaveLength(3);
  });
});

const count = async () => Number((await pool.query<{ n: string }>("SELECT count(*) AS n FROM reports")).rows[0]!.n);
