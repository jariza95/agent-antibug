import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseProfile } from "./profile/parse";
import type { IncidentCandidate } from "./models/incident";
import type { Classification } from "./models/triage";
import {
  computeUrgency,
  joinedUrgencyInput,
  PRIORITIES,
  propagation,
  regressionFloor,
  urgencyInput,
  withRegression,
  type UrgencyInput,
} from "./urgency";

const parsed = parseProfile(
  readFileSync(fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url)), "utf8"),
);
if (!parsed.ok) throw new Error("the demo profile must be valid");
const profile = parsed.profile;

const nothing: UrgencyInput = {
  serviceId: "unknown",
  severity: { level: 0, label: "cosmetic" },
  blocked: [],
  frustration: [],
  reportCount: 0,
};
const everything: UrgencyInput = {
  serviceId: "orders-db",
  severity: { level: 3, label: "critical" },
  blocked: [1],
  frustration: [3],
  reportCount: 50,
  evidence: { errorRate: 1, events: 312, windowMinutes: 60 },
};

const factor = (input: UrgencyInput, name: string) => computeUrgency(input, profile).factors.find((f) => f.name === name)!;

const probability = fc.double({ min: 0, max: 1, noNaN: true });
const level = fc.double({ min: 0, max: 3, noNaN: true });
const inputs: fc.Arbitrary<UrgencyInput> = fc.record({
  serviceId: fc.constantFrom(...profile.services.map((s) => s.id), "unknown"),
  severity: fc.record({ level, label: fc.constant("major") }),
  blocked: fc.array(probability, { maxLength: 5 }),
  frustration: fc.array(level, { maxLength: 5 }),
  reportCount: fc.nat(500),
  hasWorkaround: fc.boolean(),
  evidence: fc.record({ errorRate: probability }),
  isRegression: fc.boolean(),
  outageConfidence: probability,
});
const rank = (input: UrgencyInput) => PRIORITIES.indexOf(computeUrgency(input, profile).priority);

describe("computeUrgency", () => {
  it("spreads a database failure to everything that depends on it (design.md §7.1)", () => {
    expect(propagation(profile, "orders-db")).toEqual({ radius: 38, dependents: 5, flows: 2 });
    const critical = { ...everything, serviceId: "orders-db" };
    expect(factor(critical, "propagation")).toMatchObject({ raw: 38, normalized: 1 });
  });

  it("uses the assumed criticality and no propagation for an unknown service (R6.9)", () => {
    const major = { ...nothing, severity: { level: 2, label: "major" } };
    expect(factor(major, "criticality")).toMatchObject({ raw: 3, normalized: 0.5 });
    expect(factor(nothing, "propagation")).toMatchObject({ raw: 0, contribution: 0 });
    expect(factor({ ...nothing, serviceId: "no-such-service" }, "criticality").raw).toBe(3);
  });

  it("goes from P4 to P0 between nothing and everything", () => {
    expect(computeUrgency(nothing, profile)).toMatchObject({ score: 3, priority: "P4" });
    expect(computeUrgency(everything, profile)).toMatchObject({ score: 100, priority: "P0" });
    expect(computeUrgency({ ...everything, hasWorkaround: true }, profile).score).toBe(90.5);
    // No evidence is the same as an error rate of 0.
    const { evidence: _e, ...without } = everything;
    expect(factor(without, "errorRate").contribution).toBe(0);
  });

  it("raises a regression one level, but not above P0", () => {
    expect(computeUrgency({ ...nothing, isRegression: true }, profile).priority).toBe("P3");
    expect(computeUrgency({ ...everything, isRegression: true }, profile).priority).toBe("P0");
  });

  it("explains the three largest factors and the workaround", () => {
    const result = computeUrgency({ ...everything, serviceId: "checkout-api", reportCount: 3 }, profile);
    expect(result.explanation).toBe(
      "P0 (score 88.1): critical severity (25.0) · checkout-api criticality 5/5 (25.0) · " +
        "affects 1 dependent service and 1 critical flow (14.0). Observability: 312 events/60 min. No workaround.",
    );
    expect(computeUrgency({ ...nothing, hasWorkaround: true }, profile).explanation).toContain(
      "unknown service, criticality 3/5 assumed (3.1). Low severity: criticality and propagation count less. " +
        "Workaround available (-10.0).",
    );
  });

  it("does not let an important service raise a cosmetic problem", () => {
    const at = (level: number) =>
      computeUrgency({ ...nothing, serviceId: "checkout-api", severity: { level, label: "" }, reportCount: 1 }, profile);
    expect(at(0)).toMatchObject({ score: 11, priority: "P4" });
    expect(at(1)).toMatchObject({ score: 32.8, priority: "P3" });
    // From "major" on, the service counts in full.
    expect(at(2).factors.find((f) => f.name === "criticality")!.contribution).toBe(25);
  });

  it("counts a server outage as P0 even if no service was recognized", () => {
    const down: UrgencyInput = { ...nothing, severity: { level: 3, label: "critical" }, blocked: [1], reportCount: 1 };
    expect(computeUrgency(down, profile).priority).toBe("P2");
    expect(computeUrgency({ ...down, outageConfidence: 0.69 }, profile).priority).toBe("P2");
    const outage = computeUrgency({ ...down, outageConfidence: 0.7 }, profile);
    expect(outage).toMatchObject({ score: 77.9, priority: "P0" });
    expect(outage.explanation).toContain("Server outage: criticality and propagation counted in full.");
  });

  it("uses the most blocked and the most frustrated reporter", () => {
    const input = { ...nothing, blocked: [0.1, 0.9], frustration: [0, 3, 3] };
    expect(factor(input, "blocked").raw).toBe(0.9);
    expect(factor(input, "frustration").raw).toBe(3);
    expect(factor({ ...nothing, frustration: [0, 0, 2] }, "frustration").raw).toBe(2);
  });

  it("builds the input of a new report from its classification", () => {
    const scored = { value: "checkout-api", confidence: 1, probabilities: {} };
    const input = urgencyInput({
      layer: { ...scored, value: "backend" },
      service: scored,
      severity: { level: 2, label: "major", confidence: 1 },
      frustration: { level: 1, label: "annoyed", confidence: 1 },
      complete: 1,
      blocked: 0.8,
    });
    expect(input).toMatchObject({ serviceId: "checkout-api", blocked: [0.8], frustration: [1], reportCount: 1 });
    expect(input).not.toHaveProperty("outageConfidence");
  });

  it("is deterministic and stays within 0 and 100", () => {
    fc.assert(
      fc.property(inputs, (input) => {
        const result = computeUrgency(input, profile);
        expect(result).toEqual(computeUrgency(structuredClone(input), profile));
        expect(result.score).toBeGreaterThanOrEqual(0);
        expect(result.score).toBeLessThanOrEqual(100);
      }),
    );
  });

  it("never lowers the priority when the severity is higher", () => {
    fc.assert(
      fc.property(inputs, level, (input, other) => {
        const higher = { ...input, severity: { ...input.severity, level: Math.max(input.severity.level, other) } };
        expect(computeUrgency(higher, profile).score).toBeGreaterThanOrEqual(computeUrgency(input, profile).score);
      }),
    );
  });

  it("never lowers the priority when there are more reports (R6.7)", () => {
    fc.assert(
      fc.property(inputs, fc.nat(500), (input, more) => {
        const next = { ...input, reportCount: input.reportCount + more };
        expect(rank(next)).toBeLessThanOrEqual(rank(input));
        expect(computeUrgency(next, profile).score).toBeGreaterThanOrEqual(computeUrgency(input, profile).score);
      }),
    );
  });

  it("never lowers the score of an incident when a report joins it (R6.7)", () => {
    const scored = { value: "unknown", confidence: 1, probabilities: {} };
    fc.assert(
      fc.property(
        fc.constantFrom(...profile.services.map((s) => s.id), "unknown"),
        fc.tuple(level, probability, level),
        fc.tuple(level, probability, level),
        fc.nat(100).map((n) => n + 1),
        fc.constantFrom("backend", "server_outage"),
        (serviceId, [severity, blocked, frustration], [ownSeverity, ownBlocked, ownFrustration], reportCount, layer) => {
          const incident: IncidentCandidate = {
            incidentId: "i",
            similarity: 1,
            title: "t",
            serviceId,
            symptom: "s",
            errorMessages: [],
            severity: { level: severity, label: "" },
            blocked: [blocked],
            frustration: [frustration],
            reportCount,
            hasWorkaround: false,
            errorRate: 0,
            route: { route: "human", ruleId: "r", explanation: "e" },
          };
          const report: Classification = {
            layer: { ...scored, value: layer as "backend" },
            service: scored,
            severity: { level: ownSeverity, label: "", confidence: 1 },
            frustration: { level: ownFrustration, label: "", confidence: 1 },
            complete: 1,
            blocked: ownBlocked,
          };
          const before = computeUrgency(
            { serviceId, severity: incident.severity, blocked: [blocked], frustration: [frustration], reportCount },
            profile,
          );
          const after = computeUrgency(joinedUrgencyInput(incident, report), profile);
          expect(after.score).toBeGreaterThanOrEqual(before.score);
        },
      ),
    );
  });

  it("never lowers the priority when the reporter is more blocked", () => {
    fc.assert(
      fc.property(inputs, probability, (input, extra) => {
        expect(rank({ ...input, blocked: [...input.blocked, extra] })).toBeLessThanOrEqual(rank(input));
      }),
    );
  });
});

describe("a regression", () => {
  const urgency = { score: 20, priority: "P4" as const, factors: [], explanation: "P4 (score 20.0)." };

  it("is one level above the more urgent of what it was and what it is", () => {
    expect(regressionFloor("P2", "P4")).toBe("P1");
    expect(regressionFloor("P3", "P1")).toBe("P0");
    expect(regressionFloor("P0", "P4")).toBe("P0");
  });

  it("holds the priority there, once, without lowering a higher one", () => {
    const raised = withRegression(urgency, "P2");
    expect(raised).toMatchObject({ priority: "P2", regressionFloor: "P2" });
    expect(raised.explanation).toBe("A resolved problem came back: at least P2. P4 (score 20.0).");
    expect(withRegression(raised, "P2")).toEqual(raised);
    expect(withRegression({ ...urgency, priority: "P0" }, "P2").priority).toBe("P0");
    expect(withRegression(urgency, undefined)).toBe(urgency);
  });
});
