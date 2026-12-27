import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseProfile, type BugReport } from "@antibug/core";
import type { TriageRecord } from "@antibug/db";
import { FakeDecisionEngine, type DecisionEngine } from "@antibug/decider";
import { PiiUnavailableError, type PiiScrubber } from "@antibug/integrations";
import { FakeLlm } from "../../pipeline/src/testing";
import { processReport, RetryLater, type ProcessDeps } from "./process";

const parsed = parseProfile(
  readFileSync(fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url)), "utf8"),
);
if (!parsed.ok) throw new Error("the demo profile must be valid");
const profile = parsed.profile;

const TEXT = "I cannot log in to the shop although the password that I am using is the correct one";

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
  channel: { kind: "api", workspaceId: "ci", channelId: "api", threadId: "m1", messageId: "m1" },
  reporter: { externalId: "u" },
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

function setup(options: { pii?: PiiScrubber; decider?: DecisionEngine; status?: "queued" | "triaged" } = {}) {
  const saved: TriageRecord[] = [];
  const deps: ProcessDeps = {
    store: {
      loadReport: async () => ({ report, status: options.status ?? "queued" }),
      saveTriage: async (record) => {
        saved.push(record);
        return record.classification ? "incident-1" : null;
      },
    },
    storage: { get: async () => new Uint8Array() },
    llmModel: "test-llm",
    triage: {
      model: new FakeLlm(() => EXTRACTION),
      decider: options.decider ?? new FakeDecisionEngine(),
      pii: options.pii ?? working,
    },
  };
  return { deps, saved, run: (attempt: number) => processReport("r1", attempt, profile, deps) };
}

describe("processReport", () => {
  it("saves the triage with its versions and every question asked to the Decider", async () => {
    const decider = new FakeDecisionEngine();
    const { run, saved } = setup({ decider });
    expect(await run(1)).toEqual({ status: "done", incidentId: "incident-1" });
    expect(saved[0]).toMatchObject({
      status: "triaged",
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

  it("does nothing with a report that was already processed", async () => {
    const { run, saved } = setup({ status: "triaged" });
    expect(await run(1)).toEqual({ status: "skipped" });
    expect(saved).toEqual([]);
  });

  it("waits for Presidio, and gives up after the last attempt without an incident", async () => {
    const { run, saved } = setup({ pii: presidioDown });
    await expect(run(1)).rejects.toThrow(RetryLater);
    await expect(run(5)).rejects.toThrow(RetryLater);
    expect(saved).toEqual([]);
    expect(await run(6)).toEqual({ status: "dead", reason: "Presidio is unavailable" });
    expect(saved[0]).toMatchObject({ status: "failed", classification: null, extraction: null });
  });

  it("retries while the Decider is down, then goes on with conservative values", async () => {
    const { run, saved } = setup({ decider: deciderDown });
    await expect(run(1)).rejects.toThrow(RetryLater);
    await expect(run(2)).rejects.toThrow(RetryLater);
    expect(await run(3)).toMatchObject({ status: "done" });
    expect(saved[0]!.report.flags).toContain("classification_failed");
    expect(saved[0]).toMatchObject({ status: "triaged", versions: { deciderModel: "down" } });
  });
});
