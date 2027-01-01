import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { computeUrgency, parseProfile, type CommentContent, type Route } from "@antibug/core";
import type { FixRecord, IncidentActions } from "@antibug/db";
import type { FixRequest, FixResult } from "@antibug/fixer";
import { runFixJob, type FixJobDeps } from "./fix";

const parsed = parseProfile(
  readFileSync(fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url)), "utf8"),
);
if (!parsed.ok) throw new Error("the demo profile must be valid");
const profile = parsed.profile;

const ended: FixResult = {
  status: "pr_opened",
  reason: "",
  diff: "+x",
  filesTouched: ["a.ts"],
  newTests: ["a.test.ts"],
  reasoning: "r",
  risks: [],
  tokensUsed: 10,
  durationMs: 5,
  prUrl: "https://github.com/a/b/pull/2",
  log: "token=abcd1234efgh",
};

function setup(options: { route?: Route; result?: Partial<FixResult>; attempted?: boolean; storageDown?: boolean } = {}) {
  const incident: IncidentActions = {
    incidentId: "i1",
    reportId: "r1",
    title: "The total is short",
    serviceId: "storefront-web",
    layer: "frontend",
    status: "open",
    urgency: computeUrgency(
      { serviceId: "storefront-web", severity: { level: 1, label: "minor" }, blocked: [0], frustration: [], reportCount: 1 },
      profile,
    ),
    route: { route: options.route ?? "ai_fix", ruleId: "r", explanation: "e" },
    extraction: null,
    screenshots: ["A cart with a total of $4.34"],
    evidence: null,
    flags: [],
    reportCount: 1,
    needsReview: false,
    paged: false,
    issue: { repo: "a/b", number: 3 },
    pending: [],
    corrections: [],
  };
  const requests: FixRequest[] = [];
  const records: FixRecord[] = [];
  const toPerson: string[] = [];
  const comments: CommentContent[] = [];
  const logs: string[] = [];
  const deps: FixJobDeps = {
    store: {
      getIncidentActions: async () => incident,
      startFixAttempt: async () => (options.attempted ? null : "f1"),
      finishFixAttempt: async (_id, record) => void records.push(record),
      giveToPerson: async (_id, reason) => void toPerson.push(reason),
    },
    storage: {
      put: async (_key, data) => {
        if (options.storageDown) throw new Error("down");
        logs.push(Buffer.from(data).toString("utf8"));
      },
    },
    tracker: { updateIssue: async (_issue, comment) => void comments.push(comment) },
    attempt: async (request) => {
      requests.push(request);
      return { ...ended, ...options.result };
    },
    log: () => {},
  };
  return { run: () => runFixJob("i1", profile, deps), requests, records, toPerson, comments, logs };
}

describe("runFixJob", () => {
  it("records the attempt, keeps the log without secrets and comments the Pull Request", async () => {
    const { run, requests, records, toPerson, comments, logs } = setup();
    await run();
    expect(requests[0]).toMatchObject({ issue: { number: 3 }, service: { id: "storefront-web" }, budget: profile.aiFix });
    expect(requests[0]!.report).toContain("Screenshots show:\nA cart");
    expect(records).toMatchObject([{ status: "pr_opened", prUrl: ended.prUrl, logsKey: "fixes/f1.log" }]);
    expect(logs[0]).not.toContain("abcd1234efgh");
    expect(toPerson).toEqual([]);
    expect(comments[0]!.body).toContain(ended.prUrl);
  });

  it("gives the incident to a person, with the reason, when there is no Pull Request", async () => {
    const result = { status: "tests_failed" as const, reason: "the tests fail with the change" };
    const { run, toPerson, comments, records } = setup({ result: { ...result, prUrl: undefined as never }, storageDown: true });
    await run();
    expect(records).toMatchObject([{ status: "tests_failed", prUrl: null, logsKey: null }]);
    expect(toPerson).toEqual(["The automatic fix failed: the tests fail with the change"]);
    expect(comments[0]!.body).toContain("A person takes it from here");
  });

  it("does nothing for an incident that is not for the AI any more, or was already tried", async () => {
    for (const options of [{ route: "human" as const }, { attempted: true }]) {
      const { run, requests } = setup(options);
      await run();
      expect(requests).toEqual([]);
    }
  });
});
