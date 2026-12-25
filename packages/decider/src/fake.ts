import type { Answer, DecisionEngine, DecisionRequest, DecisionResponse, Question } from "./types";

export type FakeAnswer = Answer | ((request: DecisionRequest) => Answer);

/** A certain answer: the first option, the lowest level or "no". */
function defaultAnswer(question: Question): Answer {
  if (question.type === "noul") return { type: "noul", noul: 0 };
  if (question.type === "score") {
    const probabilities = Object.fromEntries(question.levels.map((level, i) => [level, i === 0 ? 1 : 0]));
    return { type: "score", score: 0, probabilities, confidence: 1 };
  }
  const options = Object.keys(question.criteria);
  const choice = options.includes("unknown") ? "unknown" : options[0]!;
  const probabilities = Object.fromEntries(options.map((o) => [o, o === choice ? 1 : 0]));
  return { type: "choice", choice, probabilities, confidence: 1 };
}

/** Deterministic engine for tests and CI. Its answers can be programmed per question id. */
export class FakeDecisionEngine implements DecisionEngine {
  readonly model = "fake";
  readonly requests: DecisionRequest[] = [];

  constructor(private readonly answers: Record<string, FakeAnswer> = {}) {}

  async evaluate(request: DecisionRequest): Promise<DecisionResponse> {
    this.requests.push(request);
    const answers = Object.fromEntries(
      Object.entries(request.questions).map(([id, question]) => {
        const programmed = this.answers[id];
        const answer = typeof programmed === "function" ? programmed(request) : programmed;
        return [id, answer ?? defaultAnswer(question)];
      }),
    );
    return { model: this.model, answers, latencyMs: 0 };
  }

  async health(): Promise<boolean> {
    return true;
  }
}
