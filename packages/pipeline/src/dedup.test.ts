import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { parseProfile, type BugReport, type IncidentCandidate } from "@antibug/core";
import { FakeDecisionEngine, type FakeAnswer } from "@antibug/decider";
import { confirmDuplicate, type DedupDeps } from "./dedup";
import { runTriage } from "./graph";
import { FakeLlm } from "./testing";

const parsed = parseProfile(
  readFileSync(fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url)), "utf8"),
);
if (!parsed.ok) throw new Error("the demo profile must be valid");
const profile = parsed.profile;

const candidate = (incidentId: string, changes: Partial<IncidentCandidate> = {}): IncidentCandidate => ({
  incidentId,
  similarity: 0.9,
  title: incidentId,
  serviceId: "checkout-api",
  symptom: incidentId,
  errorMessages: [],
  severity: { level: 3, label: "critical" },
  blocked: [1],
  frustration: [1],
  reportCount: 4,
  hasWorkaround: false,
  errorRate: 0,
  route: { route: "page", ruleId: "page_p0", explanation: "The priority is P0." },
  ...changes,
});

/** Says how likely each candidate is the same bug, by its title. */
const sameBug = (probabilities: Record<string, number>): Record<string, FakeAnswer> => ({
  same_bug: (request) => {
    const state = request.state as { existing_incident: { title: string } };
    return { type: "noul", noul: probabilities[state.existing_incident.title] ?? 0 };
  },
});

const EXTRACTION = {
  symptom: "Paying fails",
  expected: null,
  actual: null,
  steps: [],
  environment: { browser: null, os: null, device: null, appVersion: null },
  errorMessages: ["Error 500"],
};

describe("confirmDuplicate", () => {
  it("takes the candidate with the highest probability above the threshold", async () => {
    const decider = new FakeDecisionEngine(sameBug({ a: 0.85, b: 0.95, c: 0.99 }));
    const found = await confirmDuplicate(decider, profile, EXTRACTION, [candidate("a"), candidate("b")]);
    expect(found).toMatchObject({ candidate: { incidentId: "b" }, probability: 0.95 });
    expect(decider.requests).toHaveLength(2);
  });

  it("opens a new incident when none passes the threshold", async () => {
    const decider = new FakeDecisionEngine(sameBug({ a: profile.thresholds.dedup }));
    expect(await confirmDuplicate(decider, profile, EXTRACTION, [candidate("a")])).toBeNull();
    expect(await confirmDuplicate(decider, profile, EXTRACTION, [])).toBeNull();
  });
});

const report: BugReport = {
  id: "r",
  channel: { kind: "slack", workspaceId: "T", channelId: "C", threadId: "1", messageId: "1" },
  reporter: { externalId: "u" },
  receivedAt: "2026-01-01T00:00:00Z",
  originalText: "I cannot pay for my order although the card that I am using is valid",
  attachments: [],
  followUps: [],
  flags: [],
};

function run(dedup: DedupDeps, probabilities: Record<string, number>) {
  const log = vi.fn();
  return runTriage(
    report,
    profile,
    {
      model: new FakeLlm(() => EXTRACTION),
      // A minor and, by the answers of the fake, incomplete report.
      decider: new FakeDecisionEngine(sameBug(probabilities)),
      redact: async (data: Uint8Array) => Buffer.from(data), pii: { anonymize: async (text) => ({ text, entities: [] }) },
      dedup,
      log,
    },
    new Map(),
    { followUpRounds: 0, canAsk: true },
  ).then((outcome) => ({ outcome, log }));
}

describe("the dedup step of the graph", () => {
  const embed = vi.fn(async () => [1, 0]);

  it("takes priority and route from the whole incident, and asks nothing", async () => {
    const candidates = vi.fn(async () => [candidate("a")]);
    const { outcome } = await run({ embed, candidates }, { a: 0.99 });
    expect(embed).toHaveBeenCalledWith("Paying fails\nError 500");
    expect(candidates).toHaveBeenCalledWith([1, 0], profile.dedup);
    expect(outcome.duplicate).toMatchObject({ candidate: { incidentId: "a" } });
    expect(outcome.urgency!.factors.find((f) => f.name === "reports")!.raw).toBe(5);
    expect(outcome.urgency!.factors.find((f) => f.name === "severity")!.raw).toBe(3);
    // The new report alone would be asked about; the incident keeps its stricter route.
    expect(outcome.route).toMatchObject({ route: "page" });
  });

  it("keeps the report on its own if it matches nothing", async () => {
    const { outcome } = await run({ embed, candidates: async () => [candidate("a")] }, { a: 0.1 });
    expect(outcome.duplicate).toBeNull();
    expect(outcome.embedding).toEqual([1, 0]);
    expect(outcome.route!.route).toBe("follow_up");
  });

  it("goes on with a new incident when the embedding fails", async () => {
    const failing: DedupDeps = {
      embed: async () => {
        throw new Error("quota exceeded");
      },
      candidates: async () => [],
    };
    const { outcome, log } = await run(failing, {});
    expect(outcome).toMatchObject({ embedding: null, duplicate: null });
    expect(log).toHaveBeenCalledWith("dedup", "quota exceeded");
  });
});

describe("the known issue step of the graph", () => {
  const embed = async () => [1, 0];
  const resolved = candidate("old", {
    severity: { level: 1, label: "minor" },
    blocked: [0],
    frustration: [0],
    reportCount: 1,
    route: { route: "human", ruleId: "human_default", explanation: "A person decides what to do with it." },
    resolved: { priority: "P2", workaround: "Reload the page." },
  });
  const knownBug = (noul: number): Record<string, FakeAnswer> => ({ known_bug: { type: "noul", noul } });

  it("finds a resolved incident that is back and raises its priority one level", async () => {
    const known = vi.fn(async () => [resolved]);
    const outcome = await runTriage(report, profile, {
      model: new FakeLlm(() => EXTRACTION),
      decider: new FakeDecisionEngine(knownBug(0.9)),
      redact: async (data: Uint8Array) => Buffer.from(data),
      pii: { anonymize: async (text) => ({ text, entities: [] }) },
      dedup: { embed, candidates: async () => [], known },
    });
    expect(known).toHaveBeenCalledWith([1, 0], { minSimilarity: profile.kb.minSimilarity, maxCandidates: profile.dedup.maxCandidates });
    expect(outcome.duplicate).toMatchObject({ candidate: { incidentId: "old", resolved: { workaround: "Reload the page." } } });
    // The report alone is far less urgent than P1, one above what the incident was.
    expect(outcome.urgency).toMatchObject({ priority: "P1", regressionFloor: "P1" });
    expect(outcome.urgency!.explanation).toContain("A resolved problem came back");
    expect(outcome.route!.route).toBe("human");
  });

  it("is not asked when an open incident already matches, and ignores weak matches", async () => {
    const known = vi.fn(async () => [resolved]);
    await run({ embed, candidates: async () => [candidate("a")], known }, { a: 0.99 });
    expect(known).not.toHaveBeenCalled();
    const { outcome } = await run({ embed, candidates: async () => [], known }, {});
    expect(known).toHaveBeenCalled();
    expect(outcome.duplicate).toBeNull();
    expect(outcome.urgency!.regressionFloor).toBeUndefined();
  });
});
