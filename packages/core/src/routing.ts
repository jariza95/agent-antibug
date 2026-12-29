/**
 * Who handles a report (R7 and R8). A pure function. Only the follow-up rule exists for now;
 * everything else goes to a person, which is the safe side.
 */
import type { Classification, Extraction } from "./models/triage";
import type { ReportFlag } from "./models/report";
import type { SystemProfile } from "./profile/schema";
import type { Priority } from "./profile/schema";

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

export function decideRoute(input: RoutingInput): RoutingDecision {
  const { classification, priority, flags, followUpRounds, canAsk, profile } = input;
  const { complete } = profile.thresholds;
  // An outage or an infrastructure problem cannot wait for the reporter to answer.
  const urgent =
    priority === "P0" || classification?.layer.value === "server_outage" || classification?.layer.value === "infrastructure";
  if (
    canAsk &&
    classification &&
    !urgent &&
    classification.complete < complete &&
    followUpRounds < profile.followUp.maxRounds &&
    !flags.includes("follow_up_timeout") &&
    !flags.some((f) => FAILURES.includes(f))
  ) {
    return {
      route: "follow_up",
      ruleId: "follow_up_incomplete",
      explanation: `The report looks incomplete (${classification.complete.toFixed(2)} below ${complete}).`,
    };
  }
  return { route: "human", ruleId: "human_default", explanation: "A person decides what to do with it." };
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
