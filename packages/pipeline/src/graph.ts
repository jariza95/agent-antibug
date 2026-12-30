/** Triage Strands Graph: `normalize → pii_original → language → redact → vision → pii_vision → extract → classify → dedup → known_issue → urgency → route` (design.md §3.10). */
import { TextBlock, type InvocationState, type Model } from "@strands-agents/sdk";
import { Graph, Node, Status, type MultiAgentState, type NodeResultUpdate } from "@strands-agents/sdk/multiagent";
import {
  computeUrgency,
  decideRoute,
  joinedUrgencyInput,
  regressionFloor,
  withRegression,
  ExtractionSchema,
  urgencyInput,
  type BugReport,
  type AcceptedAttachment,
  type Classification,
  type Extraction,
  type ObservabilityEvidence,
  stricterRoute,
  type ReportFlag,
  type RoutingDecision,
  type SystemProfile,
  type UrgencyResult,
  type VisionAnalysis,
} from "@antibug/core";
import type { DecisionEngine } from "@antibug/decider";
import { PiiUnavailableError, type ImageRedactor, type ObservabilityProvider, type PiiScrubber } from "@antibug/integrations";
import { classify, unclassified, type ReportForState } from "./classify";
import { confirmDuplicate, embeddingText, type DedupDeps, type Duplicate } from "./dedup";
import { candidateServices, evidenceForState, lookUp } from "./evidence";
import { detectLanguage, detectLocally, toEnglish } from "./language";
import { asUserReport, DATA_RULE, extractWith } from "./llm";
import { describeImage, describeScreenshots, scrubVision } from "./vision";

export interface TriageDeps {
  model: Model;
  decider: DecisionEngine;
  pii: PiiScrubber;
  /** Covers the personal data in screenshots. No image reaches a model without going through it. */
  redact: ImageRedactor;
  /** A vision model by its LiteLLM alias. Without it, screenshots are not read. */
  vision?: (alias: string) => Model;
  /** Production errors (R10). */
  observability?: ObservabilityProvider;
  /** Without it, every report opens its own incident. */
  dedup?: DedupDeps;
  /** Failures, without any report content. */
  log?: (node: string, message: string) => void;
}

export interface TriageOutcome {
  report: BugReport;
  extraction: Extraction | null;
  classification: Classification | null;
  /** `null` when nothing could be processed. */
  urgency: UrgencyResult | null;
  route: RoutingDecision | null;
  /** `null` if the report was not compared with other incidents. */
  embedding: number[] | null;
  /** The open incident the report belongs to. */
  duplicate: Duplicate | null;
  /** Errors of the service the report was classified to; `null` without a provider. */
  evidence: ObservabilityEvidence | null;
}

export interface Conversation {
  /** Rounds of questions already asked. */
  followUpRounds: number;
  /** Whether questions can be asked through the channel of the report. */
  canAsk: boolean;
}

interface Context extends TriageOutcome {
  profile: SystemProfile;
  deps: TriageDeps;
  conversation: Conversation;
  text: string;
  /**
   * Sanitized bytes of the accepted attachments, by attachment id. After the `redact` step, only
   * the pictures with their personal data covered.
   */
  images: ReadonlyMap<string, Uint8Array>;
  /** Text without personal data. Only this may leave the machine. */
  sanitized?: string;
  /** What the vision model read, before removing personal data. Must not be used anywhere else. */
  rawVision: Map<string, VisionAnalysis>;
  failure?: unknown;
}

const MAX_TEXT = 20_000;

const EXTRACTION_PROMPT =
  "Extract the facts of a bug report about a software system. Write every field in English, but quote error " +
  "messages as written. Use null or an empty list for anything the report does not say: never guess. " +
  "The report may include what was read in attached screenshots. " +
  `Keep placeholders such as <PERSON> as they are. ${DATA_RULE}`;

function flag(context: Context, name: ReportFlag, node: string, error: unknown): void {
  if (!context.report.flags.includes(name)) context.report.flags.push(name);
  context.deps.log?.(node, error instanceof Error ? error.message : String(error));
}

type Step = (context: Context) => Promise<void>;

const normalize: Step = async (context) => {
  // Control characters other than new lines and tabs carry nothing and can hide text.
  // The replies of the reporter are part of the report (R8.3).
  const written = [context.report.originalText, ...context.report.followUps.map((f) => f.originalText)].filter(Boolean).join("\n\n");
  context.text = written.replace(/(?![\n\t])\p{Cc}/gu, "").trim().slice(0, MAX_TEXT);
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
  // A report may consist of screenshots only.
  if (sanitized === "") return;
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

const accepted = (report: BugReport): AcceptedAttachment[] =>
  report.attachments.filter((a): a is AcceptedAttachment => a.status === "accepted");

/** Which model may read screenshots. Without external models allowed, only the configured local one (R3.6). */
const visionAlias = (profile: SystemProfile) =>
  profile.images.allowExternalLlm ? "antibug-vision" : profile.images.localVisionModel;

/** Everything that reads a screenshot after this gets the redacted copy, never the original. */
const redact: Step = async (context) => {
  const { sanitized, report, profile, deps, images } = context;
  const redacted = new Map<string, Uint8Array>();
  context.images = redacted;
  const reads = profile.images.sendToDecider || (visionAlias(profile) !== undefined && deps.vision !== undefined);
  if (sanitized === undefined || !reads) return;
  for (const attachment of accepted(report)) {
    const data = images.get(attachment.id);
    if (!data) continue;
    try {
      redacted.set(attachment.id, await deps.redact(data));
    } catch (error) {
      if (error instanceof PiiUnavailableError) {
        // Like the text: the report waits and is tried again (R17.4).
        flag(context, "pii_unavailable", "redact", error);
        delete context.sanitized;
        return;
      }
      // This picture could not be checked, so no model gets it.
      flag(context, "vision_skipped", "redact", error);
    }
  }
};

const vision: Step = async (context) => {
  const { sanitized, report, profile, deps, images } = context;
  const attachments = accepted(report);
  // With Presidio unavailable the report waits: nothing of it is sent anywhere.
  if (sanitized === undefined || attachments.length === 0) return;
  const alias = visionAlias(profile);
  if (!alias || !deps.vision) {
    flag(context, "vision_skipped", "vision", "no vision model may be used");
    return;
  }
  for (const attachment of attachments) {
    // Read in an earlier round.
    if (attachment.vision) continue;
    try {
      const data = images.get(attachment.id);
      if (!data) throw new Error("the image data is missing");
      const analysis = await describeImage(deps.vision(alias), alias, attachment, data);
      if (!analysis) throw new Error("the model output did not fit the schema");
      context.rawVision.set(attachment.id, analysis);
    } catch (error) {
      flag(context, "vision_skipped", "vision", error);
    }
  }
};

const piiVision: Step = async (context) => {
  const { report, deps, rawVision } = context;
  if (rawVision.size === 0) return;
  try {
    const scrubbed = new Map<string, VisionAnalysis>();
    for (const [id, analysis] of rawVision) scrubbed.set(id, await scrubVision(deps.pii, analysis));
    report.attachments = report.attachments.map((a) => {
      const analysis = scrubbed.get(a.id);
      return a.status === "accepted" && analysis ? { ...a, vision: analysis } : a;
    });
  } catch (error) {
    flag(context, "pii_unavailable", "pii_vision", error);
    delete context.sanitized;
  }
};

const screenshotsOf = (report: BugReport) =>
  describeScreenshots(accepted(report).flatMap((a) => (a.vision ? [a.vision] : [])));

const extract: Step = async (context) => {
  const { sanitized, report, deps } = context;
  if (sanitized === undefined) return;
  const input = [report.textEn ?? sanitized, screenshotsOf(report)].filter(Boolean).join("\n\n");
  if (!input) return;
  try {
    context.extraction = await extractWith(deps.model, ExtractionSchema, EXTRACTION_PROMPT, asUserReport(input));
    if (!context.extraction) flag(context, "extraction_failed", "extract", "the model output did not fit the schema");
  } catch (error) {
    flag(context, "extraction_failed", "extract", error);
  }
};

const evidenceDeps = (deps: TriageDeps) => ({
  provider: deps.observability!,
  decider: deps.decider,
  pii: deps.pii,
  ...(deps.log ? { log: deps.log } : {}),
});

const classifyStep: Step = async (context) => {
  const { sanitized, report, profile, deps, extraction, images } = context;
  if (sanitized === undefined) return;
  const attached = profile.images.sendToDecider
    ? accepted(report).flatMap((a) => {
        const data = images.get(a.id);
        return data ? [{ mime: a.mime, data }] : [];
      })
    : [];
  const input: ReportForState = {
    extraction,
    text: report.textEn ?? sanitized,
    screenshot: screenshotsOf(report),
    images: attached,
  };
  const around = new Date(report.receivedAt);
  try {
    // The evidence of the likely services goes to the Decider with the report (R5.9).
    const found = new Map<string, ObservabilityEvidence>();
    if (deps.observability) {
      for (const serviceId of await candidateServices(deps.decider, profile, input)) {
        const evidence = await lookUp(evidenceDeps(deps), profile, serviceId, around);
        if (evidence) found.set(serviceId, evidence);
      }
    }
    context.classification = await classify(deps.decider, profile, { ...input, observability: evidenceForState(found) });
    if (deps.observability) {
      const service = context.classification.service.value;
      context.evidence = found.get(service) ?? (await lookUp(evidenceDeps(deps), profile, service, around));
    }
  } catch (error) {
    flag(context, "classification_failed", "classify", error);
    context.classification = unclassified();
  }
};
/** A failure here only means a new incident (design.md §3.10). */
const dedup: Step = async (context) => {
  const { sanitized, profile, deps, extraction, classification } = context;
  if (!deps.dedup || sanitized === undefined || !extraction || !classification) return;
  try {
    context.embedding = await deps.dedup.embed(embeddingText(extraction));
    const candidates = await deps.dedup.candidates(context.embedding, profile.dedup);
    context.duplicate = await confirmDuplicate(deps.decider, profile, extraction, candidates);
  } catch (error) {
    deps.log?.("dedup", error instanceof Error ? error.message : String(error));
  }
};
/** A resolved problem that is back (R14.4). Like `dedup`, a failure only means a new incident. */
const knownIssue: Step = async (context) => {
  const { sanitized, profile, deps, extraction, embedding, duplicate } = context;
  if (!deps.dedup?.known || sanitized === undefined || !extraction || !embedding || duplicate) return;
  try {
    const options = { minSimilarity: profile.kb.minSimilarity, maxCandidates: profile.dedup.maxCandidates };
    const candidates = await deps.dedup.known(embedding, options);
    context.duplicate = await confirmDuplicate(deps.decider, profile, extraction, candidates, {
      threshold: profile.thresholds.knownIssue,
      key: "known_bug",
    });
  } catch (error) {
    deps.log?.("known_issue", error instanceof Error ? error.message : String(error));
  }
};

/** Deterministic: no model is involved (R6.6). */
const urgency: Step = async (context) => {
  const { classification, duplicate, profile } = context;
  if (!classification) return;
  const input = duplicate
    ? joinedUrgencyInput(duplicate.candidate, classification, context.evidence)
    : urgencyInput(classification, context.evidence);
  const computed = computeUrgency(input, profile);
  const candidate = duplicate?.candidate;
  // A resolved problem that comes back goes one level up (R14.5).
  const floor = candidate?.resolved ? regressionFloor(candidate.resolved.priority, computed.priority) : candidate?.regressionFloor;
  context.urgency = withRegression(computed, floor);
};

/** Deterministic too (R7). */
const route: Step = async (context) => {
  if (context.sanitized === undefined) return;
  context.route = decideRoute({
    classification: context.classification,
    priority: context.urgency?.priority ?? null,
    flags: context.report.flags,
    profile: context.profile,
    ...context.conversation,
    // The bug is already known: there is nothing to ask.
    ...(context.duplicate ? { canAsk: false } : {}),
  });
  if (context.duplicate) context.route = stricterRoute(context.duplicate.candidate.route, context.route);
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
  ["redact", redact],
  ["vision", vision],
  ["pii_vision", piiVision],
  ["extract", extract],
  ["classify", classifyStep],
  ["dedup", dedup],
  ["known_issue", knownIssue],
  ["urgency", urgency],
  ["route", route],
];

export async function runTriage(
  report: BugReport,
  profile: SystemProfile,
  deps: TriageDeps,
  images: ReadonlyMap<string, Uint8Array> = new Map(),
  conversation: Conversation = { followUpRounds: 0, canAsk: false },
): Promise<TriageOutcome> {
  const context: Context = {
    report: { ...report, flags: [...report.flags] },
    profile,
    deps,
    images,
    rawVision: new Map(),
    text: "",
    extraction: null,
    classification: null,
    urgency: null,
    route: null,
    embedding: null,
    duplicate: null,
    evidence: null,
    conversation,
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
  const { extraction, classification, urgency: priority, route: decision, embedding, duplicate, evidence } = context;
  return { report: context.report, extraction, classification, urgency: priority, route: decision, embedding, duplicate, evidence };
}
