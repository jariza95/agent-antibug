/** Extraction and classification of a report (design.md §3.7). */
import { z } from "zod";
import type { Layer } from "../profile/schema";

/** A field that cannot be inferred from the report is `null`, never guessed (R4.2). */
const optionalText = z.string().nullable();

export const ExtractionSchema = z.object({
  symptom: z.string().min(1).describe("What goes wrong, in one English sentence"),
  expected: optionalText.describe("What the user expected to happen, or null"),
  actual: optionalText.describe("What happened instead, or null"),
  steps: z.array(z.string()).describe("Steps to reproduce, in order; empty if none are given"),
  environment: z.object({
    browser: optionalText,
    os: optionalText,
    device: optionalText,
    appVersion: optionalText,
  }),
  errorMessages: z.array(z.string()).describe("Error messages or codes, quoted as written"),
});
export type Extraction = z.infer<typeof ExtractionSchema>;

export interface ScoredDecision<T extends string = string> {
  value: T;
  confidence: number;
  probabilities: Record<string, number>;
}

export interface ScaleDecision {
  /** Expected level, from 0 to 3. */
  level: number;
  /** The most probable level. */
  label: string;
  confidence: number;
}

export interface Classification {
  layer: ScoredDecision<Layer>;
  /** Service id or `unknown`. */
  service: ScoredDecision;
  severity: ScaleDecision;
  frustration: ScaleDecision;
  /** Probability of "yes". */
  complete: number;
  blocked: number;
}
