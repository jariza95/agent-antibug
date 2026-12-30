/**
 * Urgency of an incident (R6, design.md §7). A pure function of its inputs and the profile:
 * no language model, so that every priority can be explained and tested.
 */
import type { ObservabilityEvidence } from "./models/evidence";
import type { IncidentCandidate } from "./models/incident";
import type { Classification } from "./models/triage";
import { ServiceGraph } from "./profile/graph";
import type { Priority, SystemProfile } from "./profile/schema";

export interface UrgencyInput {
  /** Service id, or `unknown`. */
  serviceId: string;
  /** Expected severity level from 0 (cosmetic) to 3 (critical), and its name. */
  severity: { level: number; label: string };
  /** Probability that the reporter is blocked, one per report of the incident. */
  blocked: readonly number[];
  /** Frustration level from 0 to 3, one per report. */
  frustration: readonly number[];
  reportCount: number;
  hasWorkaround?: boolean;
  /** From observability (R10). `errorRate` is normalized to 0..1. */
  evidence?: { errorRate: number; events?: number; windowMinutes?: number; unavailable?: boolean };
  /** The incident was resolved and has come back (R14.5). */
  isRegression?: boolean;
  /** Confidence that the layer is `server_outage`; absent when it is classified as another layer. */
  outageConfidence?: number;
}

export type FactorName =
  | "severity"
  | "criticality"
  | "propagation"
  | "reports"
  | "blocked"
  | "errorRate"
  | "frustration"
  | "workaround";

export interface UrgencyFactor {
  name: FactorName;
  /** The value before normalizing, e.g. the number of reports. */
  raw: number;
  /** From 0 to 1. Criticality and propagation are reduced when the severity is low. */
  normalized: number;
  weight: number;
  /** `weight × normalized`; negative for the workaround. */
  contribution: number;
}

export interface UrgencyResult {
  /** 0 to 100, with one decimal. */
  score: number;
  priority: Priority;
  factors: UrgencyFactor[];
  /** In English (R6.4). */
  explanation: string;
  /** The priority a person chose; it stays when urgency is computed again. */
  setByPerson?: Priority;
  /** Set when a resolved problem comes back: the priority never goes below it (R14.5). */
  regressionFloor?: Priority;
}

/** One level more urgent; P0 stays P0 (design.md §7). */
export const raisePriority = (priority: Priority): Priority => PRIORITIES[Math.max(0, PRIORITIES.indexOf(priority) - 1)]!;

export const moreUrgent = (a: Priority, b: Priority): Priority => (PRIORITIES.indexOf(a) <= PRIORITIES.indexOf(b) ? a : b);

/** A problem that came back is one level above what it was, or what it would be now (R14.5). */
export const regressionFloor = (previous: Priority, computed: Priority): Priority => raisePriority(moreUrgent(previous, computed));

export function withRegression(urgency: UrgencyResult, floor: Priority | undefined): UrgencyResult {
  if (!floor || urgency.regressionFloor === floor) return urgency;
  const priority = moreUrgent(floor, urgency.priority);
  const explanation = `A resolved problem came back: at least ${floor}. ${urgency.explanation}`;
  return { ...urgency, priority, regressionFloor: floor, explanation };
}

export function withManualPriority(urgency: UrgencyResult, priority: Priority | undefined): UrgencyResult {
  if (!priority) return urgency;
  const explanation = `Set to ${priority} by a person. Computed: ${urgency.explanation}`;
  return { ...urgency, priority, setByPerson: priority, explanation };
}

export const PRIORITIES: readonly Priority[] = ["P0", "P1", "P2", "P3", "P4"];

const clamp = (value: number, min = 0, max = 1) => Math.min(max, Math.max(min, value));

/** Severity level (major) from which the importance of the service counts in full. */
const FULL_IMPACT_LEVEL = 2;
/** Share of it that still counts for a cosmetic problem. */
const COSMETIC_IMPACT = 0.25;

/** How far a failure of this service spreads: its dependents and the critical flows it is part of. */
export function propagation(profile: SystemProfile, serviceId: string) {
  if (!profile.services.some((s) => s.id === serviceId)) return { radius: 0, dependents: 0, flows: 0 };
  const criticality = new Map(profile.services.map((s) => [s.id, s.criticality]));
  const dependents = new ServiceGraph(profile.services).dependents(serviceId);
  const flows = profile.criticalFlows.filter((f) => f.services.includes(serviceId));
  const radius =
    dependents.reduce((sum, id) => sum + criticality.get(id)!, 0) +
    flows.reduce((sum, f) => sum + 2 * f.criticality, 0);
  return { radius, dependents: dependents.length, flows: flows.length };
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function computeUrgency(input: UrgencyInput, profile: SystemProfile): UrgencyResult {
  const { weights, caps, cutoffs, unknownServiceCriticality, serverOutageConfidence } = profile.urgency;
  const service = profile.services.find((s) => s.id === input.serviceId);
  const criticality = service?.criticality ?? unknownServiceCriticality;
  const spread = propagation(profile, input.serviceId);
  const reportCount = Math.max(0, input.reportCount);
  const blocked = Math.max(0, ...input.blocked);
  // The maximum, as for `blocked`: a calm report joining an incident must not lower its priority.
  const frustration = Math.max(0, ...input.frustration);
  const errorRate = input.evidence?.errorRate ?? 0;
  // With the whole server down, which service was named and how bad it sounded do not matter.
  const outage = input.outageConfidence !== undefined && input.outageConfidence >= serverOutageConfidence;
  // A cosmetic problem in an important service is still cosmetic.
  const impact = COSMETIC_IMPACT + (1 - COSMETIC_IMPACT) * clamp(input.severity.level / FULL_IMPACT_LEVEL);

  const factor = (name: FactorName, raw: number, normalized: number): UrgencyFactor => {
    const value = clamp(normalized);
    const sign = name === "workaround" ? -1 : 1;
    return { name, raw, normalized: value, weight: weights[name], contribution: sign * weights[name] * value || 0 };
  };
  const factors = [
    factor("severity", input.severity.level, input.severity.level / 3),
    factor("criticality", criticality, outage ? 1 : ((criticality - 1) / 4) * impact),
    factor("propagation", spread.radius, outage ? 1 : clamp(spread.radius / caps.propagation) * impact),
    factor("reports", reportCount, Math.log1p(reportCount) / Math.log1p(caps.reports)),
    factor("blocked", blocked, blocked),
    factor("errorRate", errorRate, errorRate),
    factor("frustration", frustration, frustration / 3),
    factor("workaround", input.hasWorkaround ? 1 : 0, input.hasWorkaround ? 1 : 0),
  ];

  const positive = factors.reduce((sum, f) => sum + (f.name === "workaround" ? 0 : f.weight), 0);
  const total = factors.reduce((sum, f) => sum + f.contribution, 0);
  // Rounded before comparing with the cutoffs, so that the number shown and the level agree.
  const score = Math.round(clamp((100 * total) / positive, 0, 100) * 10) / 10;
  const computed = score >= cutoffs.P0 ? 0 : score >= cutoffs.P1 ? 1 : score >= cutoffs.P2 ? 2 : score >= cutoffs.P3 ? 3 : 4;
  const level = input.isRegression ? Math.max(0, computed - 1) : computed;
  const priority = PRIORITIES[level]!;

  const phrases: Record<FactorName, string> = {
    severity: `${input.severity.label} severity`,
    criticality: outage
      ? "server outage, highest criticality"
      : service
        ? `${service.id} criticality ${criticality}/5`
        : `unknown service, criticality ${criticality}/5 assumed`,
    propagation: outage
      ? "server outage, widest spread"
      : `affects ${plural(spread.dependents, "dependent service")} and ${plural(spread.flows, "critical flow")}`,
    reports: plural(reportCount, "report"),
    blocked: blocked >= 0.5 ? "user blocked" : "user possibly blocked",
    errorRate: `error rate ${Math.round(clamp(errorRate) * 100)}%`,
    frustration: "frustrated reporter",
    workaround: "workaround available",
  };
  // Sorting is stable, so ties keep the order of the list above.
  const main = factors
    .filter((f) => f.contribution > 0)
    .sort((a, b) => b.contribution - a.contribution)
    .slice(0, 3)
    .map((f) => `${phrases[f.name]} (${f.contribution.toFixed(1)})`);
  const workaround = factors.find((f) => f.name === "workaround")!;
  const { evidence } = input;
  const explanation = [
    `${priority} (score ${score.toFixed(1)}): ${main.join(" · ") || "no contributing factors"}.`,
    evidence?.unavailable
      ? "Observability unavailable."
      : evidence?.events !== undefined
        ? `Observability: ${plural(evidence.events, "event")}${evidence.windowMinutes ? `/${evidence.windowMinutes} min` : ""}.`
        : "",
    outage ? "Server outage: criticality and propagation counted in full." : "",
    !outage && impact < 1 ? "Low severity: criticality and propagation count less." : "",
    input.hasWorkaround ? `Workaround available (${workaround.contribution.toFixed(1)}).` : "No workaround.",
    input.isRegression ? "Raised one level: regression." : "",
  ]
    .filter(Boolean)
    .join(" ");

  return { score, priority, factors, explanation };
}

/** What the formula and its explanation use of the evidence. */
function fromEvidence(evidence: ObservabilityEvidence | null): Pick<UrgencyInput, "evidence"> {
  if (!evidence || evidence.status === "not_configured") return {};
  if (evidence.status === "unavailable") return { evidence: { errorRate: 0, unavailable: true } };
  const { errorRate, events, windowMinutes } = evidence;
  return { evidence: { errorRate, events, windowMinutes } };
}

/** The input for a single new report. */
export function urgencyInput(classification: Classification, evidence: ObservabilityEvidence | null = null): UrgencyInput {
  return {
    serviceId: classification.service.value,
    severity: classification.severity,
    blocked: [classification.blocked],
    frustration: [classification.frustration.level],
    reportCount: 1,
    ...fromEvidence(evidence),
    ...(classification.layer.value === "server_outage" ? { outageConfidence: classification.layer.confidence } : {}),
  };
}

/** The input for an incident that a new report joins: the worst of what each report says. */
export function joinedUrgencyInput(
  incident: IncidentCandidate,
  report: Classification,
  evidence: ObservabilityEvidence | null = null,
): UrgencyInput {
  const own = urgencyInput(report, evidence);
  // Errors already seen for the incident keep counting.
  const seen = Math.max(incident.errorRate, own.evidence?.errorRate ?? 0);
  const outage = Math.max(incident.outageConfidence ?? -1, own.outageConfidence ?? -1);
  return {
    serviceId: incident.serviceId,
    severity: own.severity.level > incident.severity.level ? own.severity : incident.severity,
    blocked: [...incident.blocked, ...own.blocked],
    frustration: [...incident.frustration, ...own.frustration],
    reportCount: incident.reportCount + 1,
    hasWorkaround: incident.hasWorkaround,
    ...(seen > (own.evidence?.errorRate ?? 0) ? { evidence: { errorRate: seen } } : own.evidence ? { evidence: own.evidence } : {}),
    ...(outage >= 0 ? { outageConfidence: outage } : {}),
  };
}
