/** What changes when a person corrects an incident or regroups its reports (R15.5 and R9.6). */
import type { Classification } from "./models/triage";
import type { Layer, Priority, SystemProfile } from "./profile/schema";
import { decideRoute, stricterRoute, type RoutingDecision } from "./routing";
import { computeUrgency, withManualPriority, withRegression, type UrgencyResult } from "./urgency";

export interface IncidentFacts {
  serviceId: string;
  layer: string;
  /** One per report. */
  classifications: Classification[];
  errorRate: number;
  hasWorkaround: boolean;
  /** Set by an earlier correction. */
  manualPriority?: Priority;
  /** Set when the incident came back after being resolved. */
  regressionFloor?: Priority;
  /** The route it has now. */
  route: RoutingDecision | null;
}

export interface Reassessment {
  urgency: UrgencyResult;
  route: RoutingDecision;
}

/** Urgency and route from all the reports of an incident, with its service and layer as given. */
export function reassess(facts: IncidentFacts, profile: SystemProfile, forced?: Priority): Reassessment {
  const { classifications, serviceId, layer } = facts;
  const worst = classifications.reduce(
    (max, c) => (c.severity.level > max.level ? { level: c.severity.level, label: c.severity.label } : max),
    { level: 0, label: "cosmetic" },
  );
  const computedUrgency = computeUrgency(
    {
      serviceId,
      severity: worst,
      blocked: classifications.map((c) => c.blocked),
      frustration: classifications.map((c) => c.frustration.level),
      reportCount: classifications.length,
      hasWorkaround: facts.hasWorkaround,
      ...(facts.errorRate > 0 ? { evidence: { errorRate: facts.errorRate } } : {}),
      ...(layer === "server_outage" ? { outageConfidence: 1 } : {}),
    },
    profile,
  );
  const urgency = withManualPriority(withRegression(computedUrgency, facts.regressionFloor), forced ?? facts.manualPriority);

  const certain = { confidence: 1, probabilities: {} };
  const first = classifications[0];
  const computed = decideRoute({
    classification: first
      ? { ...first, layer: { ...certain, value: layer as Layer }, service: { ...certain, value: serviceId }, complete: 1 }
      : null,
    priority: urgency.priority,
    flags: [],
    followUpRounds: 0,
    canAsk: false,
    profile,
  });
  // A correction never hands a case to the AI that a person or the team already had.
  return { urgency, route: facts.route ? stricterRoute(facts.route, computed) : computed };
}
