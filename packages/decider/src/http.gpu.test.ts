/**
 * Needs a real Decider, on CPU or GPU, at `DECIDER_URL`. Run with `pnpm test:gpu`.
 * On a CPU, set `DECIDER_TIMEOUT_MS` high: one request can take minutes.
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL } from "./config";
import { HttpDeciderEngine } from "./http";

const timeoutMs = Number(process.env["DECIDER_TIMEOUT_MS"]) || 600_000;
const engine = new HttpDeciderEngine({
  url: process.env["DECIDER_URL"] || "http://localhost:8000",
  model: DEFAULT_MODEL,
  timeoutMs,
  retries: 0,
});

describe("real Decider", { timeout: timeoutMs }, () => {
  it("answers the three question types in the expected format", async () => {
    const response = await engine.evaluate({
      state: "The pay button returns error 500 and I cannot buy anything.",
      questions: {
        layer: { type: "choice", instructions: "Where is the problem?", criteria: { backend: null, frontend: null } },
        severity: { type: "score", instructions: "How severe is it?", levels: ["minor", "major", "critical"] },
        blocked: { type: "noul", instructions: "Is the user blocked?" },
      },
    });
    expect(response.answers["layer"]).toMatchObject({ type: "choice", choice: expect.stringMatching(/backend|frontend/) });
    expect(Object.keys((response.answers["severity"] as { probabilities: object }).probabilities)).toEqual([
      "minor",
      "major",
      "critical",
    ]);
    expect(response.answers["blocked"]).toMatchObject({ type: "noul" });
  });
});
