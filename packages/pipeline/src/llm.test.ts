import { ImageBlock, TextBlock } from "@strands-agents/sdk";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { extractWith } from "./llm";
import { FakeLlm, type FakeReply } from "./testing";

const Schema = z.object({ symptom: z.string().describe("What fails"), expected: z.string().nullable() });
const ANSWER = { symptom: "Paying fails", expected: null };

const replies = (...list: FakeReply[]) => {
  let next = 0;
  return new FakeLlm(() => list[Math.min(next++, list.length - 1)]!);
};

describe("extractWith as JSON text", () => {
  it("describes the schema to the model and reads an answer in a code fence", async () => {
    const model = replies(`Here it is:\n\`\`\`json\n${JSON.stringify(ANSWER)}\n\`\`\``);
    expect(await extractWith(model, Schema, "Extract.", "it fails", "json")).toEqual(ANSWER);
    const { system, tool } = model.calls[0]!;
    expect(system).toMatch(/^Extract\./);
    expect(system).toContain('"description":"What fails"');
    expect(tool).toBeUndefined();
  });

  it("asks again after an answer that does not fit", async () => {
    const model = replies('{"symptom": 1}', JSON.stringify(ANSWER));
    expect(await extractWith(model, Schema, "Extract.", "it fails", "json")).toEqual(ANSWER);
    expect(model.calls).toHaveLength(2);
  });

  it("gives up after three answers without JSON", async () => {
    const model = replies("I cannot help with that");
    expect(await extractWith(model, Schema, "Extract.", "it fails", "json")).toBeNull();
    expect(model.calls).toHaveLength(3);
  });

  it("sends images along", async () => {
    const model = replies(JSON.stringify(ANSWER));
    const image = new ImageBlock({ format: "png", source: { bytes: new Uint8Array([1]) } });
    await extractWith(model, Schema, "Extract.", [new TextBlock("The screenshot:"), image], "json");
    expect(model.calls[0]!.images).toBe(1);
  });

  it("refuses a mode it does not know", async () => {
    await expect(extractWith(replies("{}"), Schema, "Extract.", "x", "xml")).rejects.toThrow("LLM_STRUCTURED_OUTPUT");
  });
});
