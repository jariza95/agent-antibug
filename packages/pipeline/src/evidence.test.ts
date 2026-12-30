import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { errorRate, parseProfile, type BugReport, type ObservabilityEvidence } from "@antibug/core";
import { FakeDecisionEngine, type FakeAnswer } from "@antibug/decider";
import type { EvidenceQuery, ObservabilityProvider } from "@antibug/integrations";
import { runTriage } from "./graph";
import { FakeLlm } from "./testing";

const parsed = parseProfile(
  readFileSync(fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url)), "utf8"),
);
if (!parsed.ok) throw new Error("the demo profile must be valid");
const profile = parsed.profile;

const report: BugReport = {
  id: "r",
  channel: { kind: "api", workspaceId: "w", channelId: "c", threadId: "t", messageId: "m" },
  reporter: { externalId: "u" },
  receivedAt: "2026-01-01T11:00:00Z",
  originalText: "I cannot pay for my order although the card that I am using is valid",
  attachments: [],
  followUps: [],
  flags: [],
};

const answers: Record<string, FakeAnswer> = {
  candidate_service: { type: "choice", choice: "checkout-api", probabilities: { "checkout-api": 0.6, "auth-api": 0.3, unknown: 0.9 }, confidence: 1 },
  service: { type: "choice", choice: "checkout-api", probabilities: { "checkout-api": 1 }, confidence: 1 },
  layer: { type: "choice", choice: "backend", probabilities: { backend: 1 }, confidence: 1 },
};

const evidence = (events: number, title = "TypeError for ana@example.com"): ObservabilityEvidence => ({
  provider: "sentry",
  status: "ok",
  events,
  errorRate: errorRate(events, 100),
  windowMinutes: 60,
  issues: [{ id: "1", title, errorType: "TypeError", events, usersAffected: 2, firstSeen: "", lastSeen: "", url: "https://sentry.io/i/1" }],
});

async function run(findEvidence?: (query: EvidenceQuery) => Promise<ObservabilityEvidence>) {
  const decider = new FakeDecisionEngine(answers);
  const log = vi.fn();
  const observability: ObservabilityProvider | undefined = findEvidence && { name: "sentry", findEvidence };
  const outcome = await runTriage(report, profile, {
    model: new FakeLlm(() => ({
      symptom: "Paying fails",
      expected: null,
      actual: null,
      steps: [],
      environment: { browser: null, os: null, device: null, appVersion: null },
      errorMessages: [],
    })),
    decider,
    redact: async (data: Uint8Array) => Buffer.from(data), pii: { anonymize: async (text) => ({ text: text.replace(/\S+@\S+\.\w+/g, "<EMAIL_ADDRESS>"), entities: [] }) },
    log,
    ...(observability ? { observability } : {}),
  });
  const errorFactor = outcome.urgency!.factors.find((f) => f.name === "errorRate")!;
  return { outcome, decider, log, errorFactor };
}

describe("the evidence of production errors", () => {
  it("looks up the likely services first, tells the Decider and raises the priority", async () => {
    const without = await run();
    const find = vi.fn(async (query: EvidenceQuery) => evidence(query.service.id === "checkout-api" ? 100 : 1));
    const { outcome, decider, errorFactor } = await run(find);

    expect(find.mock.calls.map(([q]) => q.service.id)).toEqual(["checkout-api", "auth-api"]);
    expect(find.mock.calls[0]![0]).toMatchObject({ around: new Date(report.receivedAt), windowMinutes: 60, cap: 100 });
    const classification = decider.requests[1]!.state as { observability: { sentry: object[] } };
    expect(classification.observability.sentry).toHaveLength(2);
    expect(errorFactor.contribution).toBe(10);
    expect(outcome.urgency!.score).toBeGreaterThan(without.outcome.urgency!.score);
    expect(outcome.urgency!.explanation).toContain("Observability: 100 events/60 min.");
  });

  it("removes personal data from the error titles before anyone sees them", async () => {
    const { outcome, decider } = await run(async () => evidence(5));
    expect(JSON.stringify([outcome.evidence, decider.requests])).not.toContain("ana@example.com");
    expect(outcome.evidence!.issues[0]!.title).toBe("TypeError for <EMAIL_ADDRESS>");
  });

  it("goes on without it when the provider fails, and says so (R10.4)", async () => {
    const { outcome, errorFactor, log } = await run(async () => {
      throw new Error("Sentry responded 503");
    });
    expect(outcome.evidence).toMatchObject({ status: "unavailable", errorRate: 0 });
    expect(errorFactor.contribution).toBe(0);
    expect(outcome.urgency!.explanation).toContain("Observability unavailable.");
    expect(outcome.report.flags).toEqual([]);
    expect(log).toHaveBeenCalledWith("evidence", "Sentry responded 503");
  });

  it("asks nothing extra without a provider", async () => {
    const { outcome, decider } = await run();
    expect(outcome.evidence).toBeNull();
    expect(decider.requests).toHaveLength(1);
    expect(outcome.urgency!.explanation).not.toContain("Observability");
  });
});
