/** A scripted Strands model: the real `Agent` runs, only the answers are made up. */
import { Model, type BaseModelConfig, type Message, type ModelStreamEvent, type StreamOptions } from "@strands-agents/sdk";

export interface FakeCall {
  system: string;
  /** Text of the first user message. */
  input: string;
  /** Name of the structured output tool, if one was offered. */
  tool: string | undefined;
  /** Number of images in the first user message. */
  images: number;
}

/** A string is a text answer; an object is sent as the structured output tool call. */
export type FakeReply = string | object;

export class FakeLlm extends Model<BaseModelConfig> {
  readonly calls: FakeCall[] = [];

  constructor(private readonly reply: (call: FakeCall) => FakeReply) {
    super();
  }

  updateConfig(): void {}

  getConfig(): BaseModelConfig {
    return { modelId: "fake" };
  }

  async *stream(messages: Message[], options?: StreamOptions): AsyncIterable<ModelStreamEvent> {
    const first = messages[0]!.content.find((block) => block.type === "textBlock") as { text: string };
    const call: FakeCall = {
      system: String(options?.systemPrompt ?? ""),
      input: first.text,
      tool: options?.toolSpecs?.[0]?.name,
      images: messages[0]!.content.filter((block) => block.type === "imageBlock").length,
    };
    this.calls.push(call);
    const reply = this.reply(call);
    yield { type: "modelMessageStartEvent", role: "assistant" };
    if (typeof reply === "string") {
      yield { type: "modelContentBlockStartEvent" };
      yield { type: "modelContentBlockDeltaEvent", delta: { type: "textDelta", text: reply } };
    } else {
      yield {
        type: "modelContentBlockStartEvent",
        start: { type: "toolUseStart", name: call.tool!, toolUseId: `call-${this.calls.length}` },
      };
      yield { type: "modelContentBlockDeltaEvent", delta: { type: "toolUseInputDelta", input: JSON.stringify(reply) } };
    }
    yield { type: "modelContentBlockStopEvent" };
    yield { type: "modelMessageStopEvent", stopReason: typeof reply === "string" ? "endTurn" : "toolUse" };
  }
}
