/** Decision engine contract (design.md §3.3). */

export type Question =
  | { type: "choice"; instructions: string; criteria: Record<string, string | null> }
  | { type: "noul"; instructions: string }
  /** Levels go from lowest to highest. */
  | { type: "score"; instructions: string; levels: string[] };

export interface DecisionImage {
  mime: string;
  data: Uint8Array;
}

export interface DecisionRequest {
  state: string | Record<string, unknown>;
  images?: DecisionImage[];
  questions: Record<string, Question>;
}

export type Answer =
  | { type: "choice"; choice: string; probabilities: Record<string, number>; confidence: number }
  /** Probability of "yes". */
  | { type: "noul"; noul: number }
  /** `score` is the expected level index; `probabilities` is keyed by level label. */
  | { type: "score"; score: number; probabilities: Record<string, number>; confidence: number };

export interface DecisionResponse {
  model: string;
  answers: Record<string, Answer>;
  latencyMs: number;
  usage?: { inputTokens: number; outputTokens: number };
}

export interface DecisionEngine {
  readonly model: string;
  /** Answers every question. Rejects with `DecisionError` if it cannot (R5.7). */
  evaluate(request: DecisionRequest): Promise<DecisionResponse>;
  health(): Promise<boolean>;
}

export class DecisionError extends Error {
  constructor(
    message: string,
    /** Whether trying again may help (network errors, timeouts and 5xx). */
    readonly retryable = false,
  ) {
    super(message);
    this.name = "DecisionError";
  }
}
