/**
 * Who handles a report (R7 and R8, design.md §8). A pure function: the first rule that matches
 * wins. The profile can add rules that send to a person or page, never one that reaches the AI.
 */
import type { Classification, Extraction } from "./models/triage";
import type { ReportFlag } from "./models/report";
import type { Priority, RoutingRuleConfig, SystemProfile } from "./profile/schema";

export type Route = "follow_up" | "page" | "human" | "ai_fix";

export interface RoutingDecision {
  route: Route;
  /** Rule that produced it (R7.6). */
  ruleId: string;
  explanation: string;
}

export interface RoutingInput {
  classification: Classification | null;
  priority: Priority | null;
  flags: readonly ReportFlag[];
  followUpRounds: number;
  /** Whether the channel the report came from lets us ask and receive an answer. */
  canAsk: boolean;
  profile: SystemProfile;
}

const FAILURES: readonly ReportFlag[] = ["translation_failed", "extraction_failed", "classification_failed", "pii_unavailable"];
const PAGE_LAYERS = new Set(["server_outage", "infrastructure"]);
const RISKY_LAYERS = new Set(["architecture", "database"]);
const AI_LAYERS = new Set(["frontend", "backend"]);
const AI_PRIORITIES = new Set<Priority>(["P2", "P3", "P4"]);

/** The reason a rule applies, or `null` if it does not. */
type Rule = [ruleId: string, route: Route, match: (input: RoutingInput) => string | null];

const incomplete = ({ classification, profile }: RoutingInput) =>
  classification !== null && classification.complete < profile.thresholds.complete;

const serviceOf = ({ classification, profile }: RoutingInput) =>
  profile.services.find((s) => s.id === classification?.service.value);

const matches = (when: RoutingRuleConfig["when"], { classification, priority }: RoutingInput) =>
  (!when.layers || (classification !== null && when.layers.includes(classification.layer.value))) &&
  (!when.services || (classification !== null && when.services.includes(classification.service.value))) &&
  (!when.priorities || (priority !== null && when.priorities.includes(priority)));

const FIRST_RULES: Rule[] = [
  [
    "follow_up_incomplete",
    "follow_up",
    (input) => {
      const { classification, priority, flags, followUpRounds, canAsk, profile } = input;
      // An outage or an infrastructure problem cannot wait for the reporter to answer.
      const urgent = priority === "P0" || PAGE_LAYERS.has(classification?.layer.value ?? "");
      const ask =
        canAsk &&
        incomplete(input) &&
        !urgent &&
        followUpRounds < profile.followUp.maxRounds &&
        !flags.includes("follow_up_timeout") &&
        !flags.some((f) => FAILURES.includes(f));
      return ask ? `The report looks incomplete (below ${profile.thresholds.complete}).` : null;
    },
  ],
  ["page_p0", "page", ({ priority }) => (priority === "P0" ? "The priority is P0." : null)],
  [
    "page_infra",
    "page",
    ({ classification }) =>
      classification && PAGE_LAYERS.has(classification.layer.value) ? `The layer is ${classification.layer.value}.` : null,
  ],
  [
    "human_risky_layer",
    "human",
    ({ classification }) =>
      classification && RISKY_LAYERS.has(classification.layer.value)
        ? `Problems in the ${classification.layer.value} layer are not left to the AI.`
        : null,
  ],
];

const LAST_RULES: Rule[] = [
  [
    "human_failure_flag",
    "human",
    ({ flags }) => {
      const failed = flags.filter((f) => FAILURES.includes(f));
      return failed.length > 0 ? `A step of the triage failed (${failed.join(", ")}).` : null;
    },
  ],
  [
    "human_incomplete",
    "human",
    (input) =>
      input.flags.includes("follow_up_timeout")
        ? "The reporter did not answer the questions."
        : incomplete(input)
          ? "The report lacks information."
          : null,
  ],
  [
    "human_low_confidence",
    "human",
    ({ classification, profile }) => {
      const min = profile.thresholds.aiFixConfidence;
      if (!classification) return "The report could not be classified.";
      const { layer, service } = classification;
      if (layer.value === "unknown" || service.value === "unknown") return "The layer or the service is unknown.";
      return layer.confidence < min || service.confidence < min
        ? `The confidence in the layer or the service is below ${min}.`
        : null;
    },
  ],
  ["human_p1", "human", ({ priority }) => (priority === "P1" ? "The priority is P1." : null)],
  [
    "human_service_optout",
    "human",
    (input) => {
      const service = serviceOf(input);
      return service?.aiFix.enabled && service.aiFix.testCommand ? null : "The service does not allow automatic fixes.";
    },
  ],
  [
    "ai_fix_eligible",
    "ai_fix",
    ({ classification, priority }) =>
      classification && AI_LAYERS.has(classification.layer.value) && priority && AI_PRIORITIES.has(priority)
        ? `A ${priority} ${classification.layer.value} problem, classified with confidence.`
        : null,
  ],
  ["human_default", "human", () => "A person decides what to do with it."],
];

export function decideRoute(input: RoutingInput): RoutingDecision {
  const extra: Rule[] = input.profile.routing.extraRules.map((rule) => [
    rule.id,
    rule.route,
    (i) => (matches(rule.when, i) ? `Rule "${rule.id}" of the profile.` : null),
  ]);
  for (const [ruleId, route, match] of [...FIRST_RULES, ...extra, ...LAST_RULES]) {
    const explanation = match(input);
    if (explanation !== null) return { route, ruleId, explanation };
  }
  throw new Error("no routing rule matched");
}

/** How cautious a route is: joining a report never makes an incident less so. */
const CAUTION: Record<Route, number> = { follow_up: 0, ai_fix: 1, human: 2, page: 3 };

export const stricterRoute = (a: RoutingDecision, b: RoutingDecision): RoutingDecision =>
  CAUTION[b.route] > CAUTION[a.route] ? b : a;

/** Whether a person should check the classification (the review queue). */
export function needsReview(
  classification: Classification | null,
  flags: readonly ReportFlag[],
  profile: SystemProfile,
): boolean {
  const min = profile.thresholds.reviewQueue;
  if (flags.some((f) => FAILURES.includes(f)) || !classification) return true;
  return classification.layer.confidence < min || classification.service.confidence < min;
}

export type MissingField = "steps" | "expected" | "environment" | "screenshot" | "details";

/** What to ask the reporter for: only what is not there (R8.1 and R8.2). */
export function missingFields(
  extraction: Extraction | null,
  classification: Classification | null,
  hasImages: boolean,
): MissingField[] {
  const missing: MissingField[] = [];
  if (extraction) {
    if (extraction.steps.length === 0) missing.push("steps");
    if (!extraction.expected) missing.push("expected");
    if (Object.values(extraction.environment).every((v) => !v)) missing.push("environment");
  }
  const visual = classification?.layer.value === "frontend" && classification.layer.confidence > 0.5;
  if (visual && !hasImages) missing.push("screenshot");
  return missing.length > 0 ? missing : ["details"];
}
