import { trimState } from "./state";
import { DecisionError, type DecisionEngine, type DecisionRequest, type DecisionResponse } from "./types";
import { fromWire, toWire } from "./wire";

export interface HttpDeciderOptions {
  url: string;
  model: string;
  /** Per batch. */
  timeoutMs?: number;
  /** Extra attempts after a network error, a timeout or a 5xx. */
  retries?: number;
  maxQuestionsPerRequest?: number;
  maxStateTokens?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

const BACKOFF_MS = [250, 1000];

export class HttpDeciderEngine implements DecisionEngine {
  readonly model: string;
  private readonly url: string;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly batchSize: number;
  private readonly maxStateTokens: number;
  private readonly fetch: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: HttpDeciderOptions) {
    this.url = options.url.replace(/\/+$/, "");
    this.model = options.model;
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.retries = options.retries ?? 2;
    this.batchSize = options.maxQuestionsPerRequest ?? 16;
    this.maxStateTokens = options.maxStateTokens ?? 8000;
    this.fetch = options.fetch ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async evaluate(request: DecisionRequest): Promise<DecisionResponse> {
    const state = trimState(request.state, this.maxStateTokens);
    const questions = Object.entries(request.questions);
    let merged: DecisionResponse | undefined;
    // Every batch carries the same state (R5.6), one after the other.
    for (let i = 0; i < questions.length; i += this.batchSize) {
      const batch = { ...request, state, questions: Object.fromEntries(questions.slice(i, i + this.batchSize)) };
      const response = await this.send(batch);
      if (!merged) merged = response;
      else {
        Object.assign(merged.answers, response.answers);
        merged.latencyMs += response.latencyMs;
        if (merged.usage && response.usage) {
          merged.usage.inputTokens += response.usage.inputTokens;
          merged.usage.outputTokens += response.usage.outputTokens;
        }
      }
    }
    if (!merged) throw new DecisionError("no questions to ask");
    return merged;
  }

  async health(): Promise<boolean> {
    try {
      const res = await this.fetch(`${this.url}/health`, { signal: AbortSignal.timeout(this.timeoutMs) });
      await res.body?.cancel();
      return res.ok;
    } catch {
      return false;
    }
  }

  private async send(request: DecisionRequest): Promise<DecisionResponse> {
    const body = JSON.stringify(toWire(request));
    for (let attempt = 0; ; attempt++) {
      try {
        return fromWire(await this.post(body), request);
      } catch (error) {
        const retry = error instanceof DecisionError && error.retryable && attempt < this.retries;
        if (!retry) throw error;
        await this.sleep(BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]!);
      }
    }
  }

  /** Errors never include the request, which holds user data. */
  private async post(body: string): Promise<unknown> {
    let res: Response;
    let text: string;
    try {
      res = await this.fetch(`${this.url}/v1/systemone`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      text = await res.text();
    } catch (error) {
      const timedOut = (error as Error).name === "TimeoutError";
      throw new DecisionError(
        timedOut ? `the Decider did not answer in ${this.timeoutMs} ms` : `cannot reach the Decider at ${this.url}`,
        true,
      );
    }
    if (!res.ok) throw new DecisionError(`the Decider responded ${res.status}`, res.status >= 500);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new DecisionError("the Decider did not respond with JSON");
    }
  }
}
