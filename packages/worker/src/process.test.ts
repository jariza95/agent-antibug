import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { channelRegistry, type ChannelAdapter } from "@antibug/channels";
import { parseProfile, type BugReport } from "@antibug/core";
import type { LoadedReport, TriageRecord } from "@antibug/db";
import { FakeDecisionEngine, type DecisionEngine, type FakeAnswer } from "@antibug/decider";
import { PiiUnavailableError, type OutboxJob, type PiiScrubber, type TriageJob } from "@antibug/integrations";
import { FakeLlm } from "../../pipeline/src/testing";
import { processReport, RetryLater, type ProcessDeps } from "./process";

const parsed = parseProfile(
  readFileSync(fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url)), "utf8"),
);
if (!parsed.ok) throw new Error("the demo profile must be valid");
const profile = parsed.profile;

const TEXT = "I cannot log in to the shop although the password that I am using is the correct one";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

const EXTRACTION = {
  symptom: "Login fails",
  expected: null,
  actual: null,
  steps: [],
  environment: { browser: null, os: null, device: null, appVersion: null },
  errorMessages: [],
};

const report: BugReport = {
  id: "r1",
  channel: { kind: "slack", workspaceId: "T1", channelId: "C1", threadId: "1.1", messageId: "C1.1.1" },
  reporter: { externalId: "U1" },
  receivedAt: "2026-01-01T00:00:00.000Z",
  originalText: TEXT,
  attachments: [],
  followUps: [],
  flags: [],
};

const working: PiiScrubber = { anonymize: async (text) => ({ text, entities: [] }) };
const presidioDown: PiiScrubber = {
  anonymize: async () => {
    throw new PiiUnavailableError("connection refused");
  },
};
const deciderDown: DecisionEngine = {
  model: "down",
  health: async () => false,
  evaluate: async () => {
    throw new Error("connection refused");
  },
};

/** A Decider that finds the report complete, or not. */
const completeness = (noul: number): Record<string, FakeAnswer> => ({ complete: { type: "noul", noul } });

interface Options {
  pii?: PiiScrubber;
  decider?: DecisionEngine;
  status?: LoadedReport["status"];
  followUpRounds?: number;
  /** Without a channel to write to, as for the API. */
  silent?: boolean;
  expires?: boolean;
  download?: () => Promise<Buffer>;
}

function setup(options: Options = {}) {
  const saved: TriageRecord[] = [];
  const sent: [OutboxJob, string][] = [];
  const timeouts: [TriageJob, number][] = [];
  const stored: string[] = [];
  const acted: string[] = [];
  const current = structuredClone(report);
  const sourceIds: string[] = [];
  const adapter = {
    kind: "slack",
    fetchAttachment: options.download ?? (async () => PNG),
  } as unknown as ChannelAdapter;
  const deps: ProcessDeps = {
    store: {
      loadReport: async () => ({
        report: current,
        status: options.status ?? "queued",
        followUpRounds: options.followUpRounds ?? 0,
        sourceIds,
      }),
      saveTriage: async (record) => {
        saved.push(record);
        return record.status === "triaged" ? "incident-1" : null;
      },
      addAttachments: async (_id, files) => {
        current.attachments.push(...files.map((f) => f.attachment));
        sourceIds.push(...files.map((f) => f.sourceId));
      },
      expireFollowUp: async () => options.expires ?? true,
    },
    storage: { get: async () => PNG, put: async (key) => void stored.push(key) },
    queue: {
      act: async (incidentId) => void acted.push(incidentId),
      notify: async (job, key) => void sent.push([job, key]),
      enqueue: async (reportId, extra, delay) => void timeouts.push([{ reportId, ...extra }, delay!]),
    },
    channels: channelRegistry(options.silent ? [] : [adapter]),
    llmModel: "test-llm",
    triage: {
      model: new FakeLlm(() => EXTRACTION),
      decider: options.decider ?? new FakeDecisionEngine(completeness(0.9)),
      redact: async (data: Uint8Array) => Buffer.from(data), pii: options.pii ?? working,
    },
  };
  const run = (attempt = 1, job: Partial<TriageJob> = {}) => processReport({ reportId: "r1", ...job }, attempt, profile, deps);
  return { deps, saved, sent, timeouts, stored, acted, current, run };
}

describe("processReport", () => {
  it("saves the triage with its versions and every question asked to the Decider", async () => {
    const decider = new FakeDecisionEngine(completeness(0.9));
    const { run, saved, acted } = setup({ decider });
    expect(await run()).toEqual({ status: "done", incidentId: "incident-1" });
    expect(acted).toEqual(["incident-1"]);
    expect(saved[0]).toMatchObject({
      status: "triaged",
      followUpRounds: 0,
      route: { route: "human" },
      needsReview: false,
      versions: { deciderModel: "fake", llmModel: "test-llm", profileHash: profile.approved?.hash ?? "" },
    });
    const asked = decider.requests.flatMap((r) => Object.keys(r.questions));
    expect(asked.length).toBeGreaterThan(0);
    expect(saved[0]!.decisions.map((d) => d.questionKey)).toEqual(asked);
    for (const decision of saved[0]!.decisions) {
      expect(decision).toMatchObject({ purpose: "triage", stateHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect(decision.answer).toBeDefined();
    }
  });

  it("does nothing with a report that was already processed, or is waiting for its reporter", async () => {
    const done = setup({ status: "triaged" });
    expect(await done.run()).toEqual({ status: "skipped" });
    const waiting = setup({ status: "awaiting_info" });
    expect(await waiting.run()).toEqual({ status: "skipped" });
    expect([...done.saved, ...waiting.saved]).toEqual([]);
  });

  it("sends the summary to the channel of the report", async () => {
    const { run, sent } = setup();
    await run();
    expect(sent).toEqual([[{ reportId: "r1", kind: "triage_summary", text: expect.stringContaining("a person will review it") }, "summary"]]);
  });

  it("asks for what is missing and waits, without creating an incident", async () => {
    const { run, saved, sent, timeouts } = setup({ decider: new FakeDecisionEngine(completeness(0.05)) });
    expect(await run()).toEqual({ status: "awaiting_info" });
    expect(saved[0]).toMatchObject({ status: "awaiting_info", followUpRounds: 1, route: { ruleId: "follow_up_incomplete" } });
    expect(sent).toEqual([[{ reportId: "r1", kind: "follow_up", text: expect.stringContaining("the steps") }, "question.1"]]);
    expect(timeouts).toEqual([[{ reportId: "r1", timeoutRound: 1 }, profile.followUp.timeoutHours * 3_600_000]]);
  });

  it("triages a waiting report again when the reporter replies, and stops asking after the last round", async () => {
    const decider = new FakeDecisionEngine(completeness(0.05));
    const { run, saved, current } = setup({ decider, status: "awaiting_info", followUpRounds: profile.followUp.maxRounds });
    current.followUps = [{ receivedAt: current.receivedAt, originalText: "It happens after I press pay", attachments: [] }];
    expect(await run(1, { followUpId: "f1" })).toMatchObject({ status: "done" });
    expect(saved[0]!.status).toBe("triaged");
    expect(decider.requests[0]!.state).toMatchObject({ user_report: { text: expect.stringContaining("after I press pay") } });
  });

  it("goes on with what there is when the questions get no answer", async () => {
    const { run, saved, current } = setup({ decider: new FakeDecisionEngine(completeness(0.05)) });
    current.flags = ["follow_up_timeout"];
    expect(await run(1, { timeoutRound: 1 })).toMatchObject({ status: "done" });
    expect(saved[0]).toMatchObject({ status: "triaged", route: { route: "human" } });
    expect(saved[0]!.report.flags).toContain("follow_up_timeout");

    const answered = setup({ expires: false });
    expect(await answered.run(1, { timeoutRound: 1 })).toEqual({ status: "skipped" });
  });

  it("asks nothing and sends nothing when there is no channel to write to", async () => {
    const { run, saved, sent } = setup({ silent: true, decider: new FakeDecisionEngine(completeness(0.05)) });
    expect(await run()).toMatchObject({ status: "done" });
    expect(saved[0]!.status).toBe("triaged");
    expect(sent).toEqual([]);
  });

  it("downloads, sanitizes and stores the files of the message once", async () => {
    const files = [{ id: "F1", url: "https://files.slack.com/F1" }];
    const { run, stored, current } = setup();
    await run(1, { files });
    await run(1, { files });
    expect(stored).toEqual([expect.stringMatching(/^reports\/r1\/.+\.png$/)]);
    expect(current.attachments).toHaveLength(1);
  });

  it("retries a failed download, and goes on without the file after three attempts", async () => {
    const files = [{ id: "F1", url: "https://files.slack.com/F1" }];
    const { run, saved } = setup({
      download: async () => {
        throw new Error("status 302");
      },
    });
    await expect(run(1, { files })).rejects.toThrow(RetryLater);
    expect(saved).toEqual([]);
    expect(await run(3, { files })).toMatchObject({ status: "done" });
  });

  it("waits for Presidio, and gives up after the last attempt without an incident", async () => {
    const { run, saved, sent } = setup({ pii: presidioDown });
    await expect(run(1)).rejects.toThrow(RetryLater);
    await expect(run(5)).rejects.toThrow(RetryLater);
    expect(saved).toEqual([]);
    expect(await run(6)).toEqual({ status: "dead", reason: "Presidio is unavailable" });
    expect(saved[0]).toMatchObject({ status: "failed", classification: null, extraction: null });
    expect(sent[0]![0].text).toContain("a person will review it");
  });

  it("retries while the Decider is down, then goes on with conservative values", async () => {
    const { run, saved } = setup({ decider: deciderDown });
    await expect(run(1)).rejects.toThrow(RetryLater);
    await expect(run(2)).rejects.toThrow(RetryLater);
    expect(await run(3)).toMatchObject({ status: "done" });
    expect(saved[0]!.report.flags).toContain("classification_failed");
    expect(saved[0]).toMatchObject({ status: "triaged", versions: { deciderModel: "down" }, route: { route: "human" } });
  });
});
