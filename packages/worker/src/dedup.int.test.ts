/**
 * Reports of the same bug from two channels end in one incident and one issue, with real Postgres
 * with pgvector and Redis. The language model, the embeddings, the Decider and GitHub are fakes.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import type { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { channelRegistry } from "@antibug/channels";
import { parseProfile, type BugReport, type CommentContent, type IssueContent, type SystemProfile } from "@antibug/core";
import { createPool, createStore, migrate, newId, type Store } from "@antibug/db";
import { FakeDecisionEngine } from "@antibug/decider";
import { createRedis, TriageQueue } from "@antibug/integrations";
import { FakeLlm, type FakeCall } from "../../pipeline/src/testing";
import { createIncidentWorkers } from "./incidents";
import { createTriageWorker } from "./worker";

const parsed = parseProfile(
  readFileSync(fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url)), "utf8"),
);
if (!parsed.ok) throw new Error("the demo profile must be valid");
const profile: SystemProfile = parsed.profile;

const issues: IssueContent[] = [];
const comments: [issue: number, comment: CommentContent][] = [];

let postgres: StartedPostgreSqlContainer;
let redisContainer: StartedRedisContainer;
let pool: ReturnType<typeof createPool>;
let redis: Redis;
let store: Store;
let queue: TriageQueue;
let workers: { close(): Promise<void> }[] = [];

/** A vector with the dimensions of the column, pointing mostly along one axis per kind of bug. */
const embed = async (text: string) => {
  const vector = new Array<number>(1536).fill(0);
  vector[text.includes("Paying") ? 0 : 1] = 1;
  vector[2] = text.length / 10_000;
  return vector;
};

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

  // The symptom says which bug it is.
  const llm = new FakeLlm((call: FakeCall) => ({
    symptom: call.input.includes("coupon") ? "Paying fails with a coupon" : "The search returns nothing",
    expected: null,
    actual: null,
    steps: [],
    environment: { browser: null, os: null, device: null, appVersion: null },
    errorMessages: [],
  }));
  const decider = new FakeDecisionEngine({
    layer: { type: "choice", choice: "backend", probabilities: { backend: 1 }, confidence: 0.95 },
    service: { type: "choice", choice: "checkout-api", probabilities: { "checkout-api": 1 }, confidence: 0.95 },
    complete: { type: "noul", noul: 0.9 },
    // The second report is worse than the first one.
    severity: (request) => {
      const level = JSON.stringify(request.state).includes("URGENT") ? 3 : 1;
      const levels = ["cosmetic", "minor", "major", "critical"];
      return {
        type: "score",
        score: level,
        probabilities: Object.fromEntries(levels.map((l, i) => [l, i === level ? 1 : 0])),
        confidence: 1,
      };
    },
    same_bug: { type: "noul", noul: 0.97 },
  });
  const channels = channelRegistry([]);
  const log = () => {};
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
          redact: async (data: Uint8Array) => Buffer.from(data), pii: { anonymize: async (text) => ({ text, entities: [] }) },
          dedup: { embed, candidates: (embedding, options) => store.findSimilarIncidents(embedding, options) },
        },
      },
      log,
    }),
    await createIncidentWorkers({
      connection: redis,
      queue,
      profile: () => profile,
      deps: {
        store,
        queue,
        channels,
        tracker: {
          upsertIssue: async (issue) => {
            issues.push(issue);
            return { repo: issue.repo, number: issues.length, url: "u" };
          },
          updateIssue: async (issue, comment) => void comments.push([issue.number, comment]),
          readResolution: async () => ({ pullRequests: [], comments: [] }),
        },
        log,
      },
    }),
  ];
});

afterAll(async () => {
  await Promise.all(workers.map((w) => w.close()));
  await queue?.close();
  redis?.disconnect();
  await pool?.end();
  await Promise.all([postgres?.stop(), redisContainer?.stop()]);
});

async function submit(kind: "api" | "slack", client: string, text: string): Promise<string> {
  const id = newId();
  const report: BugReport = {
    id,
    channel: { kind, workspaceId: client, channelId: "c", threadId: id, messageId: id },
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

const count = async (sql: string) => Number((await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${sql}`)).rows[0]!.n);

describe("reports of the same bug", () => {
  let first: string;
  let incidentId: string;

  it("open one incident with its issue", async () => {
    first = await submit("api", "alice", "I cannot pay for my order when I use the coupon code that you sent me");
    incidentId = (await triaged(first)).incidentId!;
    await until(async () => expect(issues).toHaveLength(1));
  });

  it("join it from another channel, raising its priority and commenting on the issue", async () => {
    const before = (await store.getIncident(incidentId, "alice"))!;
    const second = await submit("slack", "T1", "URGENT: paying is impossible with a coupon, I tried it many times today");
    expect((await triaged(second)).incidentId).toBe(incidentId);
    await until(async () => expect(comments).toHaveLength(1));

    const after = (await store.getIncident(incidentId, "alice"))!;
    expect(after.reportCount).toBe(2);
    expect((after.urgency as { score: number }).score).toBeGreaterThan((before.urgency as { score: number }).score);
    expect(await count("incidents")).toBe(1);
    expect(issues).toHaveLength(1);
    expect(comments[0]).toEqual([1, expect.objectContaining({ marker: `<!-- antibug:report:${second} -->`, labels: [`priority:${after.priority}`] })]);
    // The client of the first report learns that there is another, not who sent it.
    expect(after.reportIds).toEqual([first]);
    expect(JSON.stringify(after.events)).not.toContain(second);
    // Only the channel that can be answered is registered for the resolution notice.
    expect((await pool.query("SELECT report_id, status FROM notifications")).rows).toEqual([{ report_id: second, status: "pending" }]);
    const { rows } = await pool.query("SELECT DISTINCT purpose FROM decisions_log ORDER BY purpose");
    expect(rows.map((r: { purpose: string }) => r.purpose)).toEqual(["dedup", "triage"]);
  });

  it("do not mix with a different bug", async () => {
    const other = await submit("api", "alice", "The search box returns nothing for any product that I type in it");
    expect((await triaged(other)).incidentId).not.toBe(incidentId);
    expect(await count("incidents")).toBe(2);
  });
});
