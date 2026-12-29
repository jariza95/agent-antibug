import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Classification, Extraction } from "./models/triage";
import type { ReportFlag } from "./models/report";
import { parseProfile } from "./profile/parse";
import type { Layer, Priority, SystemProfile } from "./profile/schema";
import { decideRoute, missingFields, needsReview, type RoutingInput } from "./routing";

const parsed = parseProfile(
  readFileSync(fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url)), "utf8"),
);
if (!parsed.ok) throw new Error("the demo profile must be valid");
const profile = parsed.profile;

const classification = (
  layer: Layer = "backend",
  { complete = 0.9, confidence = 0.95, service = "checkout-api" } = {},
): Classification => ({
  layer: { value: layer, confidence, probabilities: {} },
  service: { value: service, confidence, probabilities: {} },
  severity: { level: 1, label: "minor", confidence: 1 },
  frustration: { level: 0, label: "calm", confidence: 1 },
  complete,
  blocked: 0,
});

/** The case that reaches the AI: every change below takes it somewhere else. */
const input: RoutingInput = {
  classification: classification(),
  priority: "P3",
  flags: [],
  followUpRounds: 0,
  canAsk: true,
  profile,
};
const decide = (changes: Partial<RoutingInput>) => decideRoute({ ...input, ...changes });
const withRules = (extraRules: SystemProfile["routing"]["extraRules"]): SystemProfile => ({
  ...profile,
  routing: { ...profile.routing, extraRules },
});

describe("decideRoute", () => {
  it.each<[string, Partial<RoutingInput>, string, string]>([
    ["a confident, simple backend problem", {}, "ai_fix", "ai_fix_eligible"],
    ["an incomplete report", { classification: classification("backend", { complete: 0.05 }) }, "follow_up", "follow_up_incomplete"],
    ["an incomplete report that cannot be asked about", { classification: classification("backend", { complete: 0.05 }), canAsk: false }, "human", "human_incomplete"],
    ["questions without an answer", { flags: ["follow_up_timeout"] }, "human", "human_incomplete"],
    ["P0", { priority: "P0" }, "page", "page_p0"],
    ["P0 and incomplete", { priority: "P0", classification: classification("backend", { complete: 0.05 }) }, "page", "page_p0"],
    ["a server outage", { classification: classification("server_outage") }, "page", "page_infra"],
    ["infrastructure", { classification: classification("infrastructure") }, "page", "page_infra"],
    ["the database", { classification: classification("database") }, "human", "human_risky_layer"],
    ["the architecture", { classification: classification("architecture") }, "human", "human_risky_layer"],
    ["a failed step", { flags: ["extraction_failed"] }, "human", "human_failure_flag"],
    ["no classification", { classification: null, priority: null }, "human", "human_low_confidence"],
    ["low confidence", { classification: classification("backend", { confidence: 0.84 }) }, "human", "human_low_confidence"],
    ["an unknown service", { classification: classification("backend", { service: "unknown" }) }, "human", "human_low_confidence"],
    ["an unknown layer", { classification: classification("unknown") }, "human", "human_low_confidence"],
    ["P1", { priority: "P1" }, "human", "human_p1"],
    ["a service without automatic fixes", { classification: classification("backend", { service: "auth-api" }) }, "human", "human_service_optout"],
  ])("routes %s", (_name, changes, route, ruleId) => {
    expect(decide(changes)).toMatchObject({ route, ruleId, explanation: expect.stringMatching(/\.$/) });
  });

  it("applies the rules of the profile before the ones about confidence, but after the mandatory ones", () => {
    const rules = withRules([
      { id: "checkout-by-hand", when: { services: ["checkout-api"], priorities: ["P3"] }, route: "human" },
      { id: "page-database", when: { layers: ["database"] }, route: "page" },
    ]);
    expect(decide({ profile: rules })).toMatchObject({ route: "human", ruleId: "checkout-by-hand" });
    expect(decide({ profile: rules, priority: "P2" }).ruleId).toBe("ai_fix_eligible");
    expect(decide({ profile: rules, priority: "P0" }).ruleId).toBe("page_p0");
    expect(decide({ profile: rules, classification: classification("database") }).ruleId).toBe("human_risky_layer");
  });

  it("never lets the AI touch P0, P1 or a risky layer, whatever the profile says", () => {
    const layers: Layer[] = ["frontend", "backend", "database", "architecture", "infrastructure", "server_outage", "unknown"];
    const priorities: Priority[] = ["P0", "P1", "P2", "P3", "P4"];
    const ratio = fc.double({ min: 0, max: 1, noNaN: true });
    const flags: ReportFlag[] = ["translation_failed", "classification_failed", "follow_up_timeout", "vision_skipped"];
    fc.assert(
      fc.property(
        fc.constantFrom(...layers),
        fc.constantFrom(...priorities),
        fc.constantFrom(...profile.services.map((s) => s.id), "unknown"),
        ratio,
        ratio,
        fc.subarray(flags),
        fc.nat(3),
        fc.boolean(),
        (layer, priority, service, confidence, complete, chosen, rounds, canAsk) => {
          const { route } = decide({
            classification: classification(layer, { confidence, complete, service }),
            priority,
            flags: chosen,
            followUpRounds: rounds,
            canAsk,
          });
          if (route !== "ai_fix") return;
          expect(["frontend", "backend"]).toContain(layer);
          expect(["P2", "P3", "P4"]).toContain(priority);
          expect(confidence).toBeGreaterThanOrEqual(profile.thresholds.aiFixConfidence);
          expect(complete).toBeGreaterThanOrEqual(profile.thresholds.complete);
          expect(chosen.filter((f) => f !== "vision_skipped")).toEqual([]);
          expect(profile.services.find((s) => s.id === service)!.aiFix.enabled).toBe(true);
        },
      ),
      { numRuns: 2000 },
    );
  });

  it.each([
    ["the rounds are used up", { followUpRounds: profile.followUp.maxRounds }],
    ["the reporter did not answer", { flags: ["follow_up_timeout" as const] }],
    ["a step failed", { flags: ["classification_failed" as const] }],
  ])("stops asking when %s", (_name, changes) => {
    expect(decide({ ...changes, classification: classification("backend", { complete: 0.05 }) }).route).toBe("human");
  });
});

describe("needsReview", () => {
  it("sends low confidence and failures to the review queue", () => {
    expect(needsReview(classification(), [], profile)).toBe(false);
    expect(needsReview(classification("backend", { confidence: 0.69 }), [], profile)).toBe(true);
    expect(needsReview(classification(), ["extraction_failed"], profile)).toBe(true);
    expect(needsReview(null, [], profile)).toBe(true);
  });
});

describe("missingFields", () => {
  const extraction: Extraction = {
    symptom: "It fails",
    expected: null,
    actual: null,
    steps: [],
    environment: { browser: null, os: null, device: null, appVersion: null },
    errorMessages: [],
  };
  const full: Extraction = {
    ...extraction,
    expected: "To pay",
    steps: ["Press pay"],
    environment: { ...extraction.environment, browser: "Firefox" },
  };

  it("asks only for what is missing", () => {
    expect(missingFields(extraction, classification(), false)).toEqual(["steps", "expected", "environment"]);
    expect(missingFields({ ...full, steps: [] }, classification(), false)).toEqual(["steps"]);
  });

  it("asks for a screenshot of a visual problem that has none", () => {
    expect(missingFields(full, classification("frontend"), false)).toEqual(["screenshot"]);
    expect(missingFields(full, classification("frontend"), true)).toEqual(["details"]);
    expect(missingFields(full, classification("frontend", { confidence: 0.4 }), false)).toEqual(["details"]);
  });

  it("asks for more details when it cannot tell what is missing", () => {
    expect(missingFields(null, null, false)).toEqual(["details"]);
  });
});
