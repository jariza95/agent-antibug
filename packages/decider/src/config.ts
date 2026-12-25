import { FakeDecisionEngine } from "./fake";
import { HttpDeciderEngine } from "./http";
import type { DecisionEngine } from "./types";

export const DEFAULT_MODEL = "StrandsAgents/strands-decider-E2B-gemma4-v2-2611";

/**
 * Engine selected by `DECIDER_ENGINE` (`http` by default, or `fake`), with `DECIDER_URL`,
 * `DECIDER_MODEL`, `DECIDER_DEVICE` and `DECIDER_TIMEOUT_MS`.
 */
export function createDecisionEngine(
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = console.warn,
): DecisionEngine {
  const kind = env["DECIDER_ENGINE"] || "http";
  if (kind === "fake") {
    warn("WARNING: DECIDER_ENGINE=fake. Answers are simulated and say nothing about the report.");
    return new FakeDecisionEngine();
  }
  if (kind !== "http") throw new Error(`DECIDER_ENGINE must be "http" or "fake", not "${kind}"`);
  // A GPU answers in well under a second; on a CPU one request takes tens of seconds.
  const fallback = env["DECIDER_DEVICE"] === "cuda" ? 5000 : 180_000;
  const timeout = Number(env["DECIDER_TIMEOUT_MS"]);
  return new HttpDeciderEngine({
    url: env["DECIDER_URL"] || "http://localhost:8000",
    model: env["DECIDER_MODEL"] || DEFAULT_MODEL,
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : fallback,
  });
}
