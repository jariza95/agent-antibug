/** Triage Strands Graph: `normalize → pii_original → language → extract → classify` (design.md §3.10). */
import { TextBlock, type InvocationState, type Model } from "@strands-agents/sdk";
import { Graph, Node, Status, type MultiAgentState, type NodeResultUpdate } from "@strands-agents/sdk/multiagent";
import {
  ExtractionSchema,
  type BugReport,
  type Classification,
  type Extraction,
  type ReportFlag,
  type SystemProfile,
} from "@antibug/core";
import type { DecisionEngine } from "@antibug/decider";
import type { PiiScrubber } from "@antibug/integrations";
import { classify, unclassified } from "./classify";
import { detectLanguage, detectLocally, toEnglish } from "./language";
import { asUserReport, DATA_RULE, extractWith } from "./llm";

export interface TriageDeps {
  model: Model;
  decider: DecisionEngine;
  pii: PiiScrubber;
  /** Failures, without any report content. */
  log?: (node: string, message: string) => void;
}

export interface TriageOutcome {
  report: BugReport;
  extraction: Extraction | null;
  classification: Classification | null;
}

interface Context extends TriageOutcome {
  profile: SystemProfile;
  deps: TriageDeps;
  text: string;
  /** Text without personal data. Only this may leave the machine. */
  sanitized?: string;
  failure?: unknown;
}

const MAX_TEXT = 20_000;

const EXTRACTION_PROMPT =
  "Extract the facts of a bug report about a software system. Write every field in English, but quote error " +
  "messages as written. Use null or an empty list for anything the report does not say: never guess. " +
  `Keep placeholders such as <PERSON> as they are. ${DATA_RULE}`;

function flag(context: Context, name: ReportFlag, node: string, error: unknown): void {
  if (!context.report.flags.includes(name)) context.report.flags.push(name);
  context.deps.log?.(node, error instanceof Error ? error.message : String(error));
}

type Step = (context: Context) => Promise<void>;

const normalize: Step = async (context) => {
  // Control characters other than new lines and tabs carry nothing and can hide text.
  context.text = context.report.originalText.replace(/(?![\n\t])\p{Cc}/gu, "").trim().slice(0, MAX_TEXT);
};

const piiOriginal: Step = async (context) => {
  try {
    context.sanitized = (await context.deps.pii.anonymize(context.text)).text;
  } catch (error) {
    // Nothing is sent anywhere; the report has to be retried later (R17.4).
    flag(context, "pii_unavailable", "pii_original", error);
  }
};

const language: Step = async (context) => {
  const { sanitized, text, profile, deps, report } = context;
  if (sanitized === undefined) return;
  const safe = profile.privacy.translateAfterPii;
  const input = safe ? sanitized : text;
  try {
    report.language = await detectLanguage(deps.model, input, detectLocally(context.text));
  } catch (error) {
    flag(context, "translation_failed", "language", error);
    report.language = detectLocally(context.text).language;
  }
  if (profile.decider.input === "original") return;
  if (report.language === "en") {
    report.textEn = sanitized;
    return;
  }
  try {
    const translation = await toEnglish(deps.model, input);
    // A translation made from unsanitized text is sanitized before anything else sees it.
    report.textEn = safe ? translation : (await deps.pii.anonymize(translation)).text;
  } catch (error) {
    flag(context, "translation_failed", "language", error);
  }
};

const extract: Step = async (context) => {
  const { sanitized, report, deps } = context;
  if (sanitized === undefined) return;
  try {
    context.extraction = await extractWith(deps.model, ExtractionSchema, EXTRACTION_PROMPT, asUserReport(report.textEn ?? sanitized));
    if (!context.extraction) flag(context, "extraction_failed", "extract", "the model output did not fit the schema");
  } catch (error) {
    flag(context, "extraction_failed", "extract", error);
  }
};

const classifyStep: Step = async (context) => {
  const { sanitized, report, profile, deps, extraction } = context;
  if (sanitized === undefined) return;
  try {
    context.classification = await classify(deps.decider, profile, { extraction, text: report.textEn ?? sanitized });
  } catch (error) {
    flag(context, "classification_failed", "classify", error);
    context.classification = unclassified();
  }
};

/** A deterministic graph node that works on the context carried in `invocationState`. */
class StepNode extends Node {
  constructor(
    id: string,
    private readonly step: Step,
  ) {
    super(id, {});
  }

  // The SDK requires an async generator; a deterministic step has no intermediate events.
  // eslint-disable-next-line require-yield
  override async *handle(
    _input: unknown,
    _state: MultiAgentState,
    options?: { invocationState?: InvocationState },
  ): AsyncGenerator<never, NodeResultUpdate, undefined> {
    const context = options?.invocationState?.["context"] as Context;
    try {
      await this.step(context);
    } catch (error) {
      context.failure = error;
      throw error;
    }
    return { content: [new TextBlock(this.id)] };
  }
}

const STEPS: [id: string, step: Step][] = [
  ["normalize", normalize],
  ["pii_original", piiOriginal],
  ["language", language],
  ["extract", extract],
  ["classify", classifyStep],
];

export async function runTriage(report: BugReport, profile: SystemProfile, deps: TriageDeps): Promise<TriageOutcome> {
  const context: Context = {
    report: { ...report, flags: [...report.flags] },
    profile,
    deps,
    text: "",
    extraction: null,
    classification: null,
  };
  const graph = new Graph({
    nodes: STEPS.map(([id, step]) => new StepNode(id, step)),
    edges: STEPS.slice(1).map(([id], i): [string, string] => [STEPS[i]![0], id]),
    maxSteps: STEPS.length,
    // A Decider on CPU can take minutes.
    timeout: 900_000,
  });
  const result = await graph.invoke("triage", { invocationState: { context } });
  if (result.status !== Status.COMPLETED) {
    const reason = context.failure instanceof Error ? context.failure.message : result.status;
    throw new Error(`triage did not finish: ${reason}`);
  }
  return { report: context.report, extraction: context.extraction, classification: context.classification };
}
