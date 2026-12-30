/** What is learnt from a resolved incident, for the knowledge base (R14.3). */
import type { Model } from "@strands-agents/sdk";
import { z } from "zod";
import { scrubSecrets } from "@antibug/core";
import type { PiiScrubber } from "@antibug/integrations";
import { asUserReport, DATA_RULE, extractWith } from "./llm";

const KnowledgeSchema = z.object({
  symptom: z.string().describe("What users saw, in English, in one or two sentences"),
  rootCause: z.string().nullable().describe("Why it happened, in English, or null if the text does not say"),
  fixSummary: z.string().nullable().describe("What was changed to fix it, in English, or null if the text does not say"),
  workaround: z
    .string()
    .nullable()
    .describe("What a user can do to avoid the problem, in English and addressed to the user, or null if the text does not say"),
});

export type KnowledgeSummary = z.infer<typeof KnowledgeSchema>;

export interface ResolvedBug {
  symptom: string;
  errorMessages: string[];
  pullRequests: { title: string; body: string }[];
  /** Comments of the issue written by people. */
  comments: string[];
}

const PROMPT =
  "A software bug has been resolved. From its report, its Pull Requests and the comments of its issue, write an entry " +
  "for a knowledge base. Never guess: use null for what the text does not say. Do not include names of people, " +
  `credentials, internal addresses or code. ${DATA_RULE}`;

const MAX_INPUT = 12_000;

/** Everything from GitHub goes through Presidio before the model reads it. */
export async function writeKnowledge(model: Model, pii: PiiScrubber, bug: ResolvedBug): Promise<KnowledgeSummary> {
  const source = [
    `Symptom: ${bug.symptom}`,
    ...(bug.errorMessages.length ? [`Error messages: ${bug.errorMessages.join(" | ")}`] : []),
    ...bug.pullRequests.map((pr) => `Pull Request: ${pr.title}\n${pr.body}`),
    ...bug.comments.map((comment) => `Comment: ${comment}`),
  ]
    .join("\n\n")
    .slice(0, MAX_INPUT);
  const safe = (await pii.anonymize(scrubSecrets(source))).text;
  const answer = await extractWith(model, KnowledgeSchema, PROMPT, asUserReport(safe));
  return answer ?? { symptom: bug.symptom, rootCause: null, fixSummary: null, workaround: null };
}
