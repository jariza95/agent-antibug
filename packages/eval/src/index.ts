/** Evaluation and calibration harness (R16). */
export * from "./dataset";
export * from "./duplicates";
export * from "./metrics";
export * from "./report";
export { runEvaluation, runOrder, type Configuration, type DeciderInput, type EvalDeps, type EvalRecord, type RunOptions, type RunResult } from "./run";
export { applyChanges, type ProfileChanges } from "./write";
