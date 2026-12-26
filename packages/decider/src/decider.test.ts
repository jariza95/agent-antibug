import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { parseProfile } from "@antibug/core";
import { createDecisionEngine } from "./config";
import { FakeDecisionEngine } from "./fake";
import { HttpDeciderEngine } from "./http";
import { triageQuestions } from "./questions";
import { trimState } from "./state";
import type { DecisionRequest } from "./types";
import { toWire } from "./wire";

const parsed = parseProfile(
  readFileSync(fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url)), "utf8"),
);
if (!parsed.ok) throw new Error("the demo profile must be valid");
const profile = parsed.profile;

const request: DecisionRequest = {
  state: { user_report: { symptom: "Checkout returns 500" } },
  questions: {
    layer: { type: "choice", instructions: "layer?", criteria: { backend: null, unknown: null } },
    severity: { type: "score", instructions: "how bad?", levels: ["minor", "major"] },
    blocked: { type: "noul", instructions: "blocked?" },
  },
};

const answers = {
  layer: { type: "choice", choice: "backend", probabilities: { backend: 0.9, unknown: 0.1 }, confidence: 0.8 },
  severity: { type: "score", score: 0.7, probabilities: { "0": 0.3, "1": 0.7 }, confidence: 0.2 },
  blocked: { type: "noul", noul: 0.95 },
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** Answers with `answers` for whatever questions each batch carries. */
const server = vi.fn<typeof fetch>(async (_url, init) => {
  const { questions } = JSON.parse(init!.body as string) as { questions: Record<string, unknown> };
  return json({
    model: "m",
    answers: Object.fromEntries(Object.keys(questions).map((id) => [id, answers[id as keyof typeof answers]])),
    usage: { input_tokens: 10, output_tokens: 1 },
    latency_ms: 5,
  });
});

const engine = (fetchImpl: typeof fetch, extra: object = {}) =>
  new HttpDeciderEngine({ url: "http://decider:8000/", model: "m", fetch: fetchImpl, sleep: async () => {}, ...extra });

describe("triageQuestions", () => {
  const questions = triageQuestions(profile);

  it("offers every service of the profile with its description, plus unknown", () => {
    if (questions.service.type !== "choice") throw new Error("service must be a choice");
    expect(Object.keys(questions.service.criteria)).toEqual([...profile.services.map((s) => s.id), "unknown"]);
    expect(questions.service.criteria["checkout-api"]).toContain("POST /payments");
  });

  it("always offers the unknown layer and orders the scales from low to high", () => {
    expect(questions.layer.type === "choice" && questions.layer.criteria).toHaveProperty("unknown");
    expect(questions.severity).toMatchObject({ levels: ["cosmetic", "minor", "major", "critical"] });
    expect(Object.keys(questions)).toEqual(["layer", "service", "severity", "frustration", "complete", "blocked"]);
  });
});

describe("wire format", () => {
  it("sends score levels as criteria and images as base64, only when there are some", () => {
    const wire = toWire({ ...request, images: [{ mime: "image/png", data: new Uint8Array([1, 2, 3]) }] });
    expect(wire).toMatchObject({ images: ["AQID"], questions: { severity: { criteria: ["minor", "major"] } } });
    expect(JSON.stringify(wire)).not.toContain("levels");
    expect(toWire(request)).not.toHaveProperty("images");
  });
});

describe("HttpDeciderEngine", () => {
  it("parses the answers and keys score probabilities by level", async () => {
    const response = await engine(server).evaluate(request);
    expect(response.answers["severity"]).toMatchObject({ score: 0.7, probabilities: { minor: 0.3, major: 0.7 } });
    expect(response).toMatchObject({ model: "m", latencyMs: 5, usage: { inputTokens: 10, outputTokens: 1 } });
  });

  it("splits questions into batches with the same state", async () => {
    server.mockClear();
    const response = await engine(server, { maxQuestionsPerRequest: 2 }).evaluate(request);
    const bodies = server.mock.calls.map((call) => JSON.parse(call[1]!.body as string));
    expect(bodies.map((b) => Object.keys(b.questions))).toEqual([["layer", "severity"], ["blocked"]]);
    expect(bodies[1].state).toEqual(bodies[0].state);
    expect(Object.keys(response.answers)).toEqual(["layer", "severity", "blocked"]);
    expect(response).toMatchObject({ latencyMs: 10, usage: { inputTokens: 20 } });
  });

  it.each([
    ["a choice that was not offered", { layer: { ...answers.layer, choice: "database" } }, "not one of the options"],
    ["a missing answer", { layer: undefined }, "missing answer"],
    ["another type", { blocked: answers.layer }, "expected noul"],
    ["an unknown level", { severity: { ...answers.severity, probabilities: { "7": 1 } } }, "unknown level"],
    ["a probability above 1", { blocked: { type: "noul", noul: 2 } }, "unexpected response"],
  ])("rejects %s", async (_name, override, message) => {
    const bad = vi.fn<typeof fetch>(async () => json({ model: "m", answers: { ...answers, ...override } }));
    await expect(engine(bad).evaluate(request)).rejects.toThrow(message);
    expect(bad).toHaveBeenCalledTimes(1);
  });

  it("retries network errors and 5xx, then gives up", async () => {
    let calls = 0;
    const flaky = vi.fn<typeof fetch>(async (url, init) => {
      if (++calls === 1) throw new TypeError("fetch failed");
      return calls === 2 ? json({}, 503) : server(url, init);
    });
    await expect(engine(flaky).evaluate(request)).resolves.toMatchObject({ model: "m" });
    expect(flaky).toHaveBeenCalledTimes(3);

    const down = vi.fn<typeof fetch>(async () => json({}, 500));
    await expect(engine(down).evaluate(request)).rejects.toThrow("responded 500");
    expect(down).toHaveBeenCalledTimes(3);
  });

  it("does not retry a 4xx and never puts the report in the error", async () => {
    const refused = vi.fn<typeof fetch>(async () => json({ detail: "prompt too long" }, 422));
    await expect(engine(refused).evaluate(request)).rejects.toThrow(/^the Decider responded 422$/);
    expect(refused).toHaveBeenCalledTimes(1);
  });

  it("reports a timeout", async () => {
    const hang = vi.fn<typeof fetch>(
      (_url, init) =>
        new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason))),
    );
    await expect(engine(hang, { timeoutMs: 20, retries: 0 }).evaluate(request)).rejects.toThrow("did not answer in 20 ms");
  });
});

describe("trimState", () => {
  const long = "x".repeat(400);
  const state = { system: "s", user_report: { symptom: "a", steps: [long], screenshot_analysis: long }, observability: long };

  it("drops observability, then the screenshot analysis, then the steps", () => {
    expect(trimState(state, 10_000)).toBe(state);
    expect(trimState(state, 250)).not.toHaveProperty("observability");
    expect(trimState(state, 250)).toHaveProperty("user_report.screenshot_analysis");
    expect(trimState(state, 150)).not.toHaveProperty("user_report.screenshot_analysis");
    expect(trimState(state, 20)).toEqual({ system: "s", user_report: { symptom: "a" } });
    const withText = { system: "s", user_report: { symptom: "a", text: long } };
    expect(trimState(withText, 20)).toEqual({ system: "s", user_report: { symptom: "a" } });
    expect(trimState(long, 10)).toHaveLength(40);
  });
});

describe("engine selection", () => {
  it("uses the fake engine only when asked, and warns", async () => {
    const warn = vi.fn();
    expect(createDecisionEngine({ DECIDER_ENGINE: "fake" }, warn)).toBeInstanceOf(FakeDecisionEngine);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("simulated"));
    expect(createDecisionEngine({}, warn)).toBeInstanceOf(HttpDeciderEngine);
    expect(() => createDecisionEngine({ DECIDER_ENGINE: "nope" })).toThrow("DECIDER_ENGINE");
  });

  it("waits longer for a CPU than for a GPU by default", () => {
    const timeoutOf = (env: NodeJS.ProcessEnv) => (createDecisionEngine(env) as unknown as { timeoutMs: number }).timeoutMs;
    expect(timeoutOf({})).toBe(180_000);
    expect(timeoutOf({ DECIDER_DEVICE: "cuda" })).toBe(5000);
    expect(timeoutOf({ DECIDER_TIMEOUT_MS: "1234" })).toBe(1234);
  });

  it("the fake engine answers everything, with programmed answers first", async () => {
    const fake = new FakeDecisionEngine({ blocked: { type: "noul", noul: 1 } });
    const response = await fake.evaluate(request);
    expect(response.answers).toMatchObject({ layer: { choice: "unknown" }, severity: { score: 0 }, blocked: { noul: 1 } });
    expect(fake.requests).toEqual([request]);
  });
});
