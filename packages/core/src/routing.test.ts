import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Classification, Extraction } from "./models/triage";
import { parseProfile } from "./profile/parse";
import type { Layer } from "./profile/schema";
import { decideRoute, missingFields, type RoutingInput } from "./routing";

const parsed = parseProfile(
  readFileSync(fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url)), "utf8"),
);
if (!parsed.ok) throw new Error("the demo profile must be valid");
const profile = parsed.profile;

const classification = (layer: Layer = "backend", complete = 0.05, confidence = 0.9): Classification => ({
  layer: { value: layer, confidence, probabilities: {} },
  service: { value: "checkout-api", confidence: 0.9, probabilities: {} },
  severity: { level: 1, label: "minor", confidence: 1 },
  frustration: { level: 0, label: "calm", confidence: 1 },
  complete,
  blocked: 0,
});

const input: RoutingInput = {
  classification: classification(),
  priority: "P3",
  flags: [],
  followUpRounds: 0,
  canAsk: true,
  profile,
};
const route = (changes: Partial<RoutingInput>) => decideRoute({ ...input, ...changes }).route;

describe("decideRoute", () => {
  it("asks about an incomplete report", () => {
    expect(decideRoute(input)).toMatchObject({ route: "follow_up", ruleId: "follow_up_incomplete" });
    expect(route({ classification: classification("backend", profile.thresholds.complete) })).toBe("human");
  });

  it.each([
    ["the channel cannot be answered", { canAsk: false }],
    ["the rounds are used up", { followUpRounds: profile.followUp.maxRounds }],
    ["the reporter did not answer", { flags: ["follow_up_timeout" as const] }],
    ["a step failed", { flags: ["classification_failed" as const] }],
    ["it is P0", { priority: "P0" as const }],
    ["the server is down", { classification: classification("server_outage") }],
    ["the infrastructure fails", { classification: classification("infrastructure") }],
    ["there is no classification", { classification: null }],
  ])("sends it to a person when %s", (_name, changes) => {
    expect(route(changes)).toBe("human");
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
    expect(missingFields(full, classification("frontend", 0.05, 0.4), false)).toEqual(["details"]);
  });

  it("asks for more details when it cannot tell what is missing", () => {
    expect(missingFields(null, null, false)).toEqual(["details"]);
  });
});
