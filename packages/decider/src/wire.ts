/** HTTP format of `POST /v1/systemone` (design.md §6.1 and §6.2). */
import { z } from "zod";
import { DecisionError, type Answer, type DecisionRequest, type DecisionResponse, type Question } from "./types";

export function toWire(request: DecisionRequest): Record<string, unknown> {
  const questions = Object.fromEntries(
    Object.entries(request.questions).map(([id, question]) => {
      if (question.type !== "score") return [id, question];
      const { levels, ...rest } = question;
      return [id, { ...rest, criteria: levels }];
    }),
  );
  const images = request.images?.map((image) => Buffer.from(image.data).toString("base64"));
  return { state: request.state, questions, ...(images?.length ? { images } : {}) };
}

const probability = z.number().min(0).max(1);
const probabilities = z.record(z.string(), probability);

const WireAnswerSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("choice"), choice: z.string(), probabilities, confidence: probability }),
  z.object({ type: z.literal("noul"), noul: probability }),
  z.object({ type: z.literal("score"), score: z.number().min(0), probabilities, confidence: probability }),
]);

const WireResponseSchema = z.object({
  model: z.string(),
  answers: z.record(z.string(), WireAnswerSchema),
  usage: z.object({ input_tokens: z.number(), output_tokens: z.number() }).partial().optional(),
  latency_ms: z.number().optional(),
});

function readAnswer(id: string, question: Question, answer: z.infer<typeof WireAnswerSchema>): Answer {
  const fail = (why: string): never => {
    throw new DecisionError(`invalid answer to "${id}": ${why}`);
  };
  if (answer.type !== question.type) return fail(`expected ${question.type}, got ${answer.type}`);

  if (answer.type === "choice" && question.type === "choice") {
    // Only options that were sent are accepted.
    if (!Object.hasOwn(question.criteria, answer.choice)) return fail("the choice is not one of the options");
    return answer;
  }
  if (answer.type === "score" && question.type === "score") {
    const { levels } = question;
    if (answer.score > levels.length - 1) return fail("the score is outside the scale");
    // The server keys the probabilities by level index; we expose them by label.
    const entries = Object.entries(answer.probabilities).map(([key, p]): [string, number] => {
      const label = levels.includes(key) ? key : levels[Number(key)];
      return label === undefined ? fail(`unknown level "${key}"`) : [label, p];
    });
    return { ...answer, probabilities: Object.fromEntries(entries) };
  }
  return answer;
}

export function fromWire(body: unknown, request: DecisionRequest): DecisionResponse {
  const parsed = WireResponseSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new DecisionError(`unexpected response: ${issue.path.join(".")}: ${issue.message}`);
  }
  const { model, usage, latency_ms: latencyMs } = parsed.data;
  const answers = Object.fromEntries(
    Object.entries(request.questions).map(([id, question]) => {
      const answer = parsed.data.answers[id];
      if (!answer) throw new DecisionError(`missing answer to "${id}"`);
      return [id, readAnswer(id, question, answer)];
    }),
  );
  return {
    model,
    answers,
    latencyMs: latencyMs ?? 0,
    ...(usage ? { usage: { inputTokens: usage.input_tokens ?? 0, outputTokens: usage.output_tokens ?? 0 } } : {}),
  };
}
