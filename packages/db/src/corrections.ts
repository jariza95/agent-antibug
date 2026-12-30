/**
 * Corrections made in the dashboard (R15.5 and R9.6). Each one changes the incident, keeps what
 * the system had said in `feedback_labels` and records an event that reaches the GitHub issue.
 */
import { and, asc, eq, inArray } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { v7 as uuid } from "uuid";
import type { Classification, IncidentFacts, Reassessment, RoutingDecision, UrgencyResult } from "@antibug/core";
import { auditLog, feedbackLabels, incidentEvents, incidents, notifications, reports, triageResults } from "./schema";

export type FeedbackField = "layer" | "service" | "priority" | "dedup";

export interface Actor {
  userId: string;
  email: string;
}

export interface CorrectionPatch {
  layer?: string;
  serviceId?: string;
  priority?: string;
}

/** Recomputes urgency and route; the caller has the profile. */
export type Assess = (facts: IncidentFacts, forced?: string) => Reassessment;

export class CorrectionError extends Error {}

type Tx = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];
const OPEN = ["open", "sync_pending", "regressed"];

export class CorrectionStore {
  constructor(private readonly db: NodePgDatabase) {}

  /** Changes layer, service or priority. Returns the id of the correction, or `null` if nothing changes. */
  async correct(incidentId: string, patch: CorrectionPatch, actor: Actor, assess: Assess): Promise<string | null> {
    return this.db.transaction(async (tx) => {
      const incident = await lock(tx, incidentId);
      const changes: [FeedbackField, string, string][] = [];
      if (patch.layer && patch.layer !== incident.layer) changes.push(["layer", incident.layer, patch.layer]);
      if (patch.serviceId && patch.serviceId !== incident.serviceId) changes.push(["service", incident.serviceId, patch.serviceId]);
      if (patch.priority && patch.priority !== incident.priority) changes.push(["priority", incident.priority, patch.priority]);
      if (changes.length === 0) return null;

      const layer = patch.layer ?? incident.layer;
      const serviceId = patch.serviceId ?? incident.serviceId;
      const facts = await factsOf(tx, incidentId, { ...incident, layer, serviceId });
      const forced = changes.some(([field]) => field === "priority") ? patch.priority : undefined;
      const { urgency, route } = assess(facts, forced);
      await tx
        .update(incidents)
        .set({ layer, serviceId, priority: urgency.priority, urgency, route, needsReview: false, updatedAt: new Date() })
        .where(eq(incidents.id, incidentId));
      for (const [field, predicted, corrected] of changes) await label(tx, incidentId, field, predicted, corrected, actor);
      const lines = changes.map(([field, from, to]) => `${field}: ${to} instead of ${from}.`);
      return record(tx, incidentId, "incident.corrected", lines, actor);
    });
  }

  /** The person looked and the classification is right: it counts for the precision. */
  async confirm(incidentId: string, actor: Actor): Promise<void> {
    await this.db.transaction(async (tx) => {
      const incident = await lock(tx, incidentId);
      await label(tx, incidentId, "layer", incident.layer, incident.layer, actor);
      await label(tx, incidentId, "service", incident.serviceId, incident.serviceId, actor);
      await tx.update(incidents).set({ needsReview: false }).where(eq(incidents.id, incidentId));
      await tx.insert(auditLog).values({ id: uuid(), actor: actor.email, action: "incident.confirmed", target: incidentId });
    });
  }

  /** Moves one report to an incident of its own. Returns both correction targets. */
  async split(incidentId: string, reportId: string, actor: Actor, assess: Assess): Promise<{ incidentId: string; correctionId: string }> {
    return this.db.transaction(async (tx) => {
      const incident = await lock(tx, incidentId);
      const linked = await tx.select({ id: reports.id }).from(reports).where(eq(reports.incidentId, incidentId));
      if (!linked.some((r) => r.id === reportId)) throw new CorrectionError("that report is not in this incident");
      if (linked.length < 2) throw new CorrectionError("the only report of an incident cannot be split off");

      const created = uuid();
      const [triage] = await tx.select().from(triageResults).where(eq(triageResults.reportId, reportId)).orderBy(asc(triageResults.createdAt)).limit(1);
      const classification = triage?.classification as Classification | null | undefined;
      const layer = classification?.layer.value ?? incident.layer;
      const serviceId = classification?.service.value ?? incident.serviceId;
      return finishSplit(tx, { incident, created, reportId, layer, serviceId, actor, assess, extraction: triage?.extraction });
    });
  }

  /** Puts every report of `sourceId` into `targetId`. */
  async merge(sourceId: string, targetId: string, actor: Actor, assess: Assess): Promise<{ source: string; target: string }> {
    if (sourceId === targetId) throw new CorrectionError("choose a different incident");
    return this.db.transaction(async (tx) => {
      // Locked in a fixed order, so that two merges cannot wait for each other.
      const [first, second] = [sourceId, targetId].sort();
      const locked = [await lock(tx, first!), await lock(tx, second!)];
      const source = locked.find((i) => i.id === sourceId)!;
      const target = locked.find((i) => i.id === targetId)!;
      const moved = await tx.select({ id: reports.id }).from(reports).where(eq(reports.incidentId, sourceId));
      const ids = moved.map((r) => r.id);
      await tx.update(reports).set({ incidentId: targetId }).where(inArray(reports.id, ids));
      await tx.update(triageResults).set({ incidentId: targetId }).where(inArray(triageResults.reportId, ids));
      await tx.update(notifications).set({ incidentId: targetId }).where(inArray(notifications.reportId, ids));

      const facts = await factsOf(tx, targetId, target);
      const { urgency, route } = assess(facts);
      await tx
        .update(incidents)
        .set({ priority: urgency.priority, urgency, route, reportCount: facts.classifications.length || target.reportCount + ids.length, updatedAt: new Date() })
        .where(eq(incidents.id, targetId));
      await tx.update(incidents).set({ status: "merged", reportCount: 0, needsReview: false, updatedAt: new Date() }).where(eq(incidents.id, sourceId));
      for (const reportId of ids) {
        await tx.insert(incidentEvents).values({
          id: uuid(),
          incidentId: targetId,
          type: "report_joined",
          before: { priority: target.priority },
          after: { priority: urgency.priority, reportId },
          actor: actor.email,
        });
        await tx.insert(feedbackLabels).values({
          id: uuid(),
          incidentId: targetId,
          reportId,
          field: "dedup",
          predicted: { incidentId: sourceId },
          corrected: { incidentId: targetId },
          userId: actor.userId,
        });
      }
      const sourceCorrection = await record(tx, sourceId, "incident.merged", [`Merged into incident ${targetId} (${target.title}).`], actor);
      await tx.insert(auditLog).values({ id: uuid(), actor: actor.email, action: "incident.merged", target: targetId, metadata: { from: source.id } });
      return { source: sourceCorrection, target: targetId };
    });
  }
}

async function finishSplit(
  tx: Tx,
  input: {
    incident: typeof incidents.$inferSelect;
    created: string;
    reportId: string;
    layer: string;
    serviceId: string;
    actor: Actor;
    assess: Assess;
    extraction: unknown;
  },
) {
  const { incident, created, reportId, layer, serviceId, actor, assess } = input;
  const symptom = (input.extraction as { symptom?: string } | null)?.symptom ?? incident.title;
  const base = { ...incident, id: created, layer, serviceId, title: symptom.slice(0, 200), route: null, urgency: null };
  const facts = await factsOf(tx, created, base, [reportId]);
  const { urgency, route } = assess(facts);
  await tx.insert(incidents).values({
    id: created,
    status: "open",
    title: base.title,
    serviceId,
    layer,
    priority: urgency.priority,
    urgency,
    route,
    needsReview: false,
  });
  // The incident must exist before anything points to it.
  await tx.update(reports).set({ incidentId: created }).where(eq(reports.id, reportId));
  await tx.update(triageResults).set({ incidentId: created }).where(eq(triageResults.reportId, reportId));
  await tx.update(notifications).set({ incidentId: created }).where(eq(notifications.reportId, reportId));
  await tx.insert(incidentEvents).values({ id: uuid(), incidentId: created, type: "created", after: { priority: urgency.priority, serviceId }, actor: actor.email });

  const rest = await factsOf(tx, incident.id, incident);
  const again = assess({ ...rest, route: null });
  await tx
    .update(incidents)
    .set({
      priority: again.urgency.priority,
      urgency: again.urgency,
      route: incident.route,
      reportCount: incident.reportCount - 1,
      updatedAt: new Date(),
    })
    .where(eq(incidents.id, incident.id));
  await tx.insert(feedbackLabels).values({
    id: uuid(),
    incidentId: created,
    reportId,
    field: "dedup",
    predicted: { incidentId: incident.id },
    corrected: { incidentId: created },
    userId: actor.userId,
  });
  const correctionId = await record(tx, incident.id, "incident.split", [`A report was moved to its own incident (${created}).`], actor);
  return { incidentId: created, correctionId };
}

async function lock(tx: Tx, id: string) {
  const [incident] = await tx
    .select()
    .from(incidents)
    .where(and(eq(incidents.id, id), inArray(incidents.status, OPEN)))
    .for("update");
  if (!incident) throw new CorrectionError("there is no open incident with that id");
  return incident;
}

async function factsOf(
  tx: Tx,
  incidentId: string,
  incident: Pick<typeof incidents.$inferSelect, "serviceId" | "layer" | "evidence" | "hasWorkaround" | "route" | "urgency">,
  reportIds?: string[],
): Promise<IncidentFacts> {
  const ids = reportIds ?? (await tx.select({ id: reports.id }).from(reports).where(eq(reports.incidentId, incidentId))).map((r) => r.id);
  const triages = ids.length
    ? await tx.select().from(triageResults).where(inArray(triageResults.reportId, ids)).orderBy(asc(triageResults.createdAt))
    : [];
  // The latest triage of each report.
  const latest = new Map(triages.map((t) => [t.reportId, t.classification as Classification | null]));
  const { setByPerson: manualPriority, regressionFloor } = (incident.urgency as UrgencyResult | null) ?? {};
  return {
    ...(manualPriority ? { manualPriority } : {}),
    ...(regressionFloor ? { regressionFloor } : {}),
    serviceId: incident.serviceId,
    layer: incident.layer,
    classifications: [...latest.values()].filter((c): c is Classification => c !== null),
    errorRate: (incident.evidence as { errorRate?: number } | null)?.errorRate ?? 0,
    hasWorkaround: incident.hasWorkaround,
    route: incident.route as RoutingDecision | null,
  };
}

async function label(tx: Tx, incidentId: string, field: FeedbackField, predicted: string, corrected: string, actor: Actor) {
  await tx.insert(feedbackLabels).values({ id: uuid(), incidentId, field, predicted, corrected, userId: actor.userId });
}

async function record(tx: Tx, incidentId: string, action: string, changes: string[], actor: Actor): Promise<string> {
  const correctionId = uuid();
  await tx.insert(incidentEvents).values({ id: uuid(), incidentId, type: "corrected", after: { correctionId, changes }, actor: actor.email });
  await tx.insert(auditLog).values({ id: uuid(), actor: actor.email, action, target: incidentId, metadata: { changes } });
  return correctionId;
}
