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

/**
 * A string is a text answer; an object is sent as the structured output tool call, or as a call of
 * the tool it names with `toolCall`.
 */
export type FakeReply = string | object;

const TOOL = Symbol("tool");

export const toolCall = (name: string, input: object): FakeReply => ({ [TOOL]: name, input });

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
    let reply = this.reply(call);
    let name = call.tool;
    if (typeof reply === "object" && TOOL in reply) {
      const named = reply as { [TOOL]: string; input: object };
      name = named[TOOL];
      reply = named.input;
    }
    yield { type: "modelMessageStartEvent", role: "assistant" };
    if (typeof reply === "string") {
      yield { type: "modelContentBlockStartEvent" };
      yield { type: "modelContentBlockDeltaEvent", delta: { type: "textDelta", text: reply } };
    } else {
      yield {
        type: "modelContentBlockStartEvent",
        start: { type: "toolUseStart", name: name!, toolUseId: `call-${this.calls.length}` },
      };
      yield { type: "modelContentBlockDeltaEvent", delta: { type: "toolUseInputDelta", input: JSON.stringify(reply) } };
    }
    yield { type: "modelContentBlockStopEvent" };
    yield { type: "modelMessageStopEvent", stopReason: typeof reply === "string" ? "endTurn" : "toolUse" };
  }
}
