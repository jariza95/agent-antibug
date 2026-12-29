/**
 * Answers of the language model and of the Decider, kept on disk. A run can stop at a quota and
 * go on later, and measuring again costs nothing.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { Model, type BaseModelConfig, type Message, type ModelStreamEvent, type StreamOptions } from "@strands-agents/sdk";
import type { DecisionEngine, DecisionRequest, DecisionResponse } from "@antibug/decider";

export class JsonlCache<T> {
  private readonly entries = new Map<string, T>();

  constructor(private readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
    if (!existsSync(path)) return;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (line.trim() === "") continue;
      try {
        const { key, value } = JSON.parse(line) as { key: string; value: T };
        this.entries.set(key, value);
      } catch {
        // A line cut short by an interrupted run is asked again.
      }
    }
  }

  get(key: string): T | undefined {
    return this.entries.get(key);
  }

  set(key: string, value: T): void {
    this.entries.set(key, value);
    appendFileSync(this.path, `${JSON.stringify({ key, value })}\n`);
  }
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** What one report did, to tell a service that failed from a bad answer. */
export interface Calls {
  /** A call to a service threw. */
  failed: boolean;
}

/** Waits between real calls, to stay under the requests per minute of a provider. */
export function throttle(perMinute: number): () => Promise<void> {
  const gap = perMinute > 0 ? 60_000 / perMinute : 0;
  let next = 0;
  return async () => {
    const now = Date.now();
    const at = Math.max(now, next);
    next = at + gap;
    if (at > now) await new Promise((resolve) => setTimeout(resolve, at - now));
  };
}

export class CachedModel extends Model<BaseModelConfig> {
  constructor(
    private readonly inner: Model,
    private readonly cache: JsonlCache<ModelStreamEvent[]>,
    private readonly calls: Calls,
    private readonly wait: () => Promise<void> = async () => {},
  ) {
    super();
  }

  updateConfig(config: BaseModelConfig): void {
    this.inner.updateConfig(config);
  }

  getConfig(): BaseModelConfig {
    return this.inner.getConfig();
  }

  async *stream(messages: Message[], options?: StreamOptions): AsyncIterable<ModelStreamEvent> {
    // Each message also carries a random tracking id, which must not be part of the key.
    const sent = messages.map(({ role, content }) => ({ role, content }));
    const key = hash([this.getConfig().modelId, options?.systemPrompt, options?.toolSpecs, options?.toolChoice, sent]);
    const known = this.cache.get(key);
    if (known) {
      yield* known;
      return;
    }
    await this.wait();
    const events: ModelStreamEvent[] = [];
    try {
      for await (const event of this.inner.stream(messages, options)) events.push(event);
    } catch (error) {
      this.calls.failed = true;
      throw error;
    }
    // Only whole answers are kept.
    this.cache.set(key, events);
    yield* events;
  }
}

export class CachedEngine implements DecisionEngine {
  /** The answers of the last request, with all their probabilities. */
  last: DecisionResponse | undefined;

  constructor(
    private readonly inner: DecisionEngine,
    private readonly cache: JsonlCache<DecisionResponse>,
    private readonly calls: Calls,
  ) {}

  get model(): string {
    return this.inner.model;
  }

  health(): Promise<boolean> {
    return this.inner.health();
  }

  async evaluate(request: DecisionRequest): Promise<DecisionResponse> {
    const images = request.images?.map((image) => hash(Buffer.from(image.data).toString("base64")));
    const key = hash([this.inner.model, request.state, request.questions, images ?? []]);
    let response = this.cache.get(key);
    if (!response) {
      try {
        response = await this.inner.evaluate(request);
      } catch (error) {
        this.calls.failed = true;
        throw error;
      }
      this.cache.set(key, response);
    }
    this.last = response;
    return response;
  }
}
