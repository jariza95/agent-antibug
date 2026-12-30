/**
 * From a report to its GitHub issue and page alert, with real Postgres, Redis and MinIO. GitHub,
 * Slack, the language model, the Decider and Presidio are fakes.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import { Queue, type Worker } from "bullmq";
import type { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { channelRegistry, SlackAdapter } from "@antibug/channels";
import { parseProfile, type BugReport, type SystemProfile } from "@antibug/core";
import { createPool, createStore, migrate, newId, type Store } from "@antibug/db";
import { FakeDecisionEngine } from "@antibug/decider";
import {
  createRedis,
  GitHubIssueTracker,
  INCIDENT_QUEUE,
  QUEUE_PREFIX,
  TriageQueue,
  type IncidentJob,
} from "@antibug/integrations";
import { FakeLlm } from "../../pipeline/src/testing";
import { createIncidentWorkers } from "./incidents";
import { createOutboxWorker } from "./outbox";
import { createTriageWorker } from "./worker";

const parsed = parseProfile(
  readFileSync(fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url)), "utf8"),
);
if (!parsed.ok) throw new Error("the demo profile must be valid");
const profile: SystemProfile = parsed.profile;

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

/** What GitHub has and how it behaves at the moment. */
const issues: { number: number; title: string; body: string; labels: string[]; html_url: string }[] = [];
const github = { down: false, rateLimited: 0 };
const alerts: { channel: string; text: string }[] = [];

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const fakeGitHub = (async (input: string | URL, init?: RequestInit) => {
  const path = new URL(input).pathname;
  const method = init?.method ?? "GET";
  if (path.endsWith("/installation")) return json(200, { id: 1 });
  if (path.endsWith("/access_tokens")) return json(201, { token: "t", expires_at: "2099-01-01T00:00:00Z" });
  if (path.endsWith("/labels")) return json(201, {});
  if (method === "GET") return json(200, issues);
  if (github.down) return json(500, { message: "boom" });
  if (github.rateLimited > 0) {
    github.rateLimited -= 1;
    return json(403, { message: "secondary rate limit" }, { "retry-after": "1" });
  }
  const body = JSON.parse(init!.body as string) as { title: string; body: string; labels: string[] };
  const number = issues.length + 1;
  issues.push({ number, html_url: `https://github.com/demo/demo-shop/issues/${number}`, ...body });
  return json(201, issues.at(-1));
}) as typeof fetch;

let postgres: StartedPostgreSqlContainer;
let redisContainer: StartedRedisContainer;
let pool: ReturnType<typeof createPool>;
let redis: Redis;
let store: Store;
let queue: TriageQueue;
let jobs: Queue<IncidentJob>;
let workers: { close(): Promise<void> }[] = [];
let triage: Worker;

/** The Decider answers by the words in the report. */
const decider = new FakeDecisionEngine({
  layer: (request) => {
    const layer = JSON.stringify(request.state).includes("OUTAGE") ? "server_outage" : "backend";
    return { type: "choice", choice: layer, probabilities: { [layer]: 1 }, confidence: 0.95 };
  },
  service: { type: "choice", choice: "checkout-api", probabilities: { "checkout-api": 1 }, confidence: 0.95 },
  complete: { type: "noul", noul: 0.9 },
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
  jobs = new Queue<IncidentJob>(INCIDENT_QUEUE, { connection: redis, prefix: QUEUE_PREFIX });

  const channels = channelRegistry([
    new SlackAdapter({
      botToken: "xoxb-test",
      client: { chat: { postMessage: async (m: { channel: string; text: string }) => void alerts.push(m) } } as never,
    }),
  ]);
  const log = () => {};
  const tracker = new GitHubIssueTracker({ appId: "1", privateKey, fetch: fakeGitHub });
  triage = createTriageWorker({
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
        observability: {
          name: "sentry",
          findEvidence: async () => ({
            provider: "sentry",
            status: "ok",
            events: 40,
            errorRate: 0.8,
            windowMinutes: 60,
            issues: [
              { id: "1", title: "TypeError: coupon", errorType: "TypeError", events: 40, usersAffected: 9, firstSeen: "", lastSeen: "", url: "https://sentry.io/issues/1/" },
            ],
          }),
        },
        model: new FakeLlm(() => ({
          symptom: "Paying fails",
          expected: null,
          actual: null,
          steps: ["Press pay"],
          environment: { browser: null, os: null, device: null, appVersion: null },
          errorMessages: [],
        })),
        decider,
        redact: async (data: Uint8Array) => Buffer.from(data), pii: { anonymize: async (text) => ({ text, entities: [] }) },
      },
    },
    log,
  });
  workers = [
    triage,
    createOutboxWorker({ connection: redis, store, channels, log }),
    await createIncidentWorkers({
      connection: redis,
      queue,
      profile: () => profile,
      deps: { store, queue, channels, tracker, log },
      reconcileEveryMs: 500,
      minAgeMs: 0,
    }),
  ];
});

afterAll(async () => {
  await Promise.all(workers.map((w) => w.close()));
  await jobs?.close();
  await queue?.close();
  redis?.disconnect();
  await pool?.end();
  await Promise.all([postgres?.stop(), redisContainer?.stop()]);
});

async function submit(text: string): Promise<string> {
  const id = newId();
  const report: BugReport = {
    id,
    channel: { kind: "api", workspaceId: "ci", channelId: "api", threadId: id, messageId: id },
    reporter: { externalId: "u" },
    receivedAt: new Date().toISOString(),
    originalText: `I cannot pay for my order although the card that I am using is valid. ${text}`,
    attachments: [],
    followUps: [],
    flags: [],
  };
  await store.createReport(report);
  await queue.enqueue(id);
  return id;
}

const until = <T>(check: () => Promise<T>) => vi.waitFor(check, { timeout: 30_000, interval: 100 });

const incidentOf = async (reportId: string) =>
  (
    await pool.query(
      "SELECT i.* FROM incidents i JOIN reports r ON r.incident_id = i.id WHERE r.id = $1",
      [reportId],
    )
  ).rows[0] as { id: string; status: string; github_issue: number | null; route: { route: string }; needs_review: boolean };

const synced = (reportId: string) =>
  until(async () => {
    const incident = await incidentOf(reportId);
    expect(incident?.github_issue).toBeTruthy();
    return incident;
  });

const events = async (incidentId: string) =>
  (await pool.query("SELECT type FROM incident_events WHERE incident_id = $1 ORDER BY created_at, id", [incidentId])).rows.map(
    (r: { type: string }) => r.type,
  );

describe("from a report to GitHub", () => {
  it("opens a labelled issue and records it", async () => {
    const reportId = await submit("It started today.");
    const incident = await synced(reportId);
    expect(incident).toMatchObject({ status: "open", needs_review: false });
    const issue = issues.find((i) => i.number === incident.github_issue)!;
    expect(issue.labels).toEqual(["antibug", "layer:backend", "service:checkout-api", expect.stringMatching(/^priority:P\d$/)]);
    expect(issue.body).toContain("Paying fails");
    expect(issue.body).toContain("@demo/payments");
    expect(issue.body).toContain("TypeError: coupon (40 events, 9 users)");
    expect(issue.body).toContain("Observability: 40 events/60 min.");
    const { rows } = await pool.query("SELECT evidence FROM incidents WHERE id = $1", [incident.id]);
    expect(rows[0].evidence).toMatchObject({ status: "ok", events: 40 });
    expect(await events(incident.id)).toEqual(["created", "issue_created"]);
    expect(alerts).toEqual([]);
  });

  it("pages the team for an outage, once", async () => {
    const reportId = await submit("OUTAGE: nothing loads.");
    const incident = await synced(reportId);
    expect(incident.route.route).toBe("page");
    await until(async () => expect(alerts).toHaveLength(1));
    expect(alerts[0]).toMatchObject({ channel: "C-oncall", text: expect.stringContaining("server_outage") });
    expect(await events(incident.id)).toEqual(["created", "paged", "issue_created"]);
  });

  it("waits as GitHub asks without using up attempts", async () => {
    github.rateLimited = 1;
    const reportId = await submit("It happens on every order.");
    expect((await synced(reportId)).status).toBe("open");
  });

  it("leaves the incident as sync_pending while GitHub fails, and reconciles it later", async () => {
    github.down = true;
    const reportId = await submit("It fails for my colleague too.");
    const incidentId = await until(async () => {
      const incident = await incidentOf(reportId);
      expect(incident).toBeDefined();
      return incident.id;
    });
    // Six attempts with 30 s of backoff would take too long: the queued job is promoted each time.
    await until(async () => {
      const job = await jobs.getJob(incidentId);
      if (job && (await job.getState()) === "delayed") await job.promote();
      expect((await incidentOf(reportId)).status).toBe("sync_pending");
    });

    github.down = false;
    // The job that failed was removed, so the reconciliation can queue the incident again.
    expect((await synced(reportId)).status).toBe("open");
    expect(issues.filter((i) => i.body.includes(incidentId))).toHaveLength(1);
  });
});
