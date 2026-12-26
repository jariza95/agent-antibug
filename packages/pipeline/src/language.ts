/** Language detection and translation (R2). */
import type { Model } from "@strands-agents/sdk";
import { francAll } from "franc";
import { z } from "zod";
import { asUserReport, complete, DATA_RULE, extractWith } from "./llm";

/** ISO 639-3 (franc) to 639-1. Restricting the candidates avoids guesses such as Scots or Venetian. */
const LANGUAGES: Record<string, string> = { eng: "en", spa: "es", por: "pt", fra: "fr", deu: "de", ita: "it", nld: "nl" };
/** Shorter texts are confirmed with the model (R2.2). */
const MIN_LENGTH = 40;
/** On the evaluation dataset, a lead of 0.1 over the second candidate was right 99.85 % of the time. */
const MIN_LEAD = 0.1;

export interface Detection {
  language: string;
  confident: boolean;
}

/** Local detection: nothing leaves the machine. */
export function detectLocally(text: string): Detection {
  const [first, second] = francAll(text, { only: Object.keys(LANGUAGES), minLength: 3 });
  const language = first && first[0] !== "und" ? LANGUAGES[first[0]] : undefined;
  const lead = first && second ? first[1] - second[1] : 0;
  return { language: language ?? "en", confident: language !== undefined && text.length >= MIN_LENGTH && lead >= MIN_LEAD };
}

const LanguageSchema = z.object({
  language: z
    .string()
    .regex(/^[a-z]{2}$/)
    .describe("ISO 639-1 code of the language the report is written in"),
});

/** The local guess if it is reliable; otherwise the model decides (R2.2). `text` must be sanitized. */
export async function detectLanguage(model: Model, text: string, local = detectLocally(text)): Promise<string> {
  if (local.confident) return local.language;
  const answer = await extractWith(
    model,
    LanguageSchema,
    `Identify the language of a bug report. Ignore product names, error messages and technical terms. ${DATA_RULE}`,
    asUserReport(text),
  );
  return answer?.language ?? local.language;
}

const languageName = (code: string) => new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code;

async function translate(model: Model, text: string, to: string): Promise<string> {
  const translation = await complete(
    model,
    `Translate the user report into ${to}. Keep error messages, product names and placeholders such as <PERSON> ` +
      `exactly as written. Reply with the translation only, without tags. ${DATA_RULE}`,
    asUserReport(text),
  );
  const cleaned = translation.replace(/<\/?user_report>/g, "").trim();
  if (!cleaned) throw new Error("the model returned an empty translation");
  return cleaned;
}

export const toEnglish = (model: Model, text: string): Promise<string> => translate(model, text, "English");

/** For replies to the reporter (R2.6). */
export async function fromEnglish(model: Model, text: string, to: string): Promise<string> {
  return to === "en" ? text : translate(model, text, languageName(to));
}
