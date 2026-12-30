import { createHash } from "node:crypto";
import type { Decision } from "@antibug/db";
import type { DecisionEngine, DecisionRequest, DecisionResponse } from "@antibug/decider";

/** Keeps every question and answer of the Decider, for `decisions_log` (R5.5). */
export class RecordingEngine implements DecisionEngine {
  readonly decisions: Decision[] = [];

  constructor(private readonly inner: DecisionEngine) {}

  get model(): string {
    return this.inner.model;
  }

  health(): Promise<boolean> {
    return this.inner.health();
  }

  async evaluate(request: DecisionRequest): Promise<DecisionResponse> {
    const response = await this.inner.evaluate(request);
    const stateHash = createHash("sha256").update(JSON.stringify(request.state)).digest("hex");
    for (const [questionKey, question] of Object.entries(request.questions)) {
      this.decisions.push({
        purpose: questionKey === "same_bug" ? "dedup" : questionKey === "known_bug" ? "known_issue" : "triage",
        questionKey,
        question,
        stateHash,
        answer: response.answers[questionKey],
        model: response.model,
        latencyMs: response.latencyMs,
      });
    }
    return response;
  }
}
