/** What the API and the worker read and write. */
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { v7 as uuid } from "uuid";
import {
  stricterRoute,
  type Attachment,
  type BugReport,
  type Classification,
  type Extraction,
  type IncidentCandidate,
  type IssueInput,
  type ObservabilityEvidence,
  type Priority,
  type ReportFlag,
  type RoutingDecision,
  type UrgencyResult,
  type VisionAnalysis,
  withManualPriority,
} from "@antibug/core";
import type { FieldCipher } from "./crypto";
import {
  attachments,
  auditLog,
  decisionsLog,
  followUps,
  incidentEvents,
  incidents,
  notifications,
  reports,
  triageResults,
} from "./schema";

export type ReportStatus = "queued" | "awaiting_info" | "triaged" | "failed";

export interface Versions {
  profileHash: string;
  deciderModel: string;
  llmModel: string;
  pipeline: string;
}

/** One question asked to the Decider, with its answer (R5.5). The state itself is not kept. */
export interface Decision {
  purpose: "triage" | "dedup" | "known_issue";
  questionKey: string;
  question: unknown;
  stateHash: string;
  answer: unknown;
  model: string;
  latencyMs: number;
}

export interface TriageRecord {
  /** The report as the pipeline left it: language, translation, flags and image analyses. */
  report: BugReport;
  extraction: Extraction | null;
  classification: Classification | null;
  urgency: UrgencyResult | null;
  route: RoutingDecision | null;
  /** The classification should be checked by a person. */
  needsReview: boolean;
  /** `awaiting_info` creates no incident yet: a question is about to be asked. */
  status: Extract<ReportStatus, "awaiting_info" | "triaged" | "failed">;
  /** Rounds of questions, counting the one about to be asked. */
  followUpRounds: number;
  /** Production errors of the service, kept on the incident. */
  evidence: ObservabilityEvidence | null;
  /** Embedding of the symptom, kept on a new incident. */
  embedding: number[] | null;
  /** The open incident the report joins instead of opening one. */
  duplicateOf: string | null;
  versions: Versions;
  decisions: Decision[];
  durationMs: number;
}

export interface ReportSummary {
  id: string;
  status: ReportStatus;
  /** API key id for the `api` channel. */
  workspaceId: string;
  channelKind: string;
}

export interface LoadedReport {
  report: BugReport;
  status: ReportStatus;
  followUpRounds: number;
  /** Files of the channel already stored. */
  sourceIds: string[];
}

export interface ThreadReport extends ReportSummary {
  reporterExternalId: string;
}

export interface FollowUp {
  messageId: string;
  text: string;
  receivedAt: string;
}

export interface ReportView extends ReportSummary {
  incidentId: string | null;
  language: string | null;
  textEn: string | null;
  flags: string[];
  receivedAt: string;
  attachments: { status: string; mime: string | null; width: number | null; height: number | null; rejectionReason: string | null; vision: unknown }[];
  triage: {
    extraction: unknown;
    classification: unknown;
    urgency: unknown;
    versions: Versions;
    createdAt: string;
  } | null;
}

/** A report that joined an incident and is not yet on its issue. */
export interface PendingReport {
  reportId: string;
  symptom: string | null;
  errorMessages: string[];
}

/** A correction by a person that is not yet on the issue. */
export interface PendingCorrection {
  correctionId: string;
  changes: string[];
}

/** An incident as the actions that follow its creation need it. */
export interface IncidentActions extends IssueInput {
  /** The first report, whose channel receives nothing from this. */
  reportId: string;
  paged: boolean;
  issue: { repo: string; number: number } | null;
  pending: PendingReport[];
  corrections: PendingCorrection[];
}

export interface IncidentView {
  id: string;
  status: string;
  title: string;
  serviceId: string;
  layer: string;
  priority: Priority;
  urgency: unknown;
  route: unknown;
  needsReview: boolean;
  github: { repo: string; issue: number } | null;
  evidence: unknown;
  reportCount: number;
  reportIds: string[];
  createdAt: string;
  updatedAt: string;
  events: { type: string; actor: string; before: unknown; after: unknown; createdAt: string }[];
}

const idempotencyKey = (report: BugReport) =>
  `${report.channel.kind}:${report.channel.workspaceId}:${report.channel.messageId}`;

const MAX_TITLE = 200;

const errorRateOf = (evidence: unknown): number => (evidence as ObservabilityEvidence | null)?.errorRate ?? 0;

/** An event may name a report of another client. */
function withoutReport(after: unknown): unknown {
  if (after === null || typeof after !== "object") return after;
  const { reportId: _reportId, ...rest } = after as Record<string, unknown>;
  return rest;
}

function attachmentRow(reportId: string, a: Attachment, position: number, sourceId?: string) {
  const common = { id: a.id, reportId, position, status: a.status, bytes: a.bytes, sourceId: sourceId ?? null };
  return a.status === "accepted"
    ? { ...common, mime: a.mime, sha256: a.sha256, width: a.width, height: a.height, storageKey: a.storageKey }
    : { ...common, rejectionReason: a.rejectionReason };
}

export class Store {
  constructor(
    private readonly db: NodePgDatabase,
    private readonly cipher: FieldCipher,
  ) {}

  async findByMessage(kind: string, workspaceId: string, messageId: string): Promise<ReportSummary | null> {
    const [row] = await this.db
      .select({ id: reports.id, status: reports.status, workspaceId: reports.workspaceId, channelKind: reports.channelKind })
      .from(reports)
      .where(eq(reports.idempotencyKey, `${kind}:${workspaceId}:${messageId}`));
    return (row as ReportSummary | undefined) ?? null;
  }

  /** Saves a new report. A message that was already received is not saved again (R1.6). */
  async createReport(report: BugReport): Promise<{ created: boolean; report: ReportSummary }> {
    const created = await this.db.transaction(async (tx) => {
      const inserted = await tx
        .insert(reports)
        .values({
          id: report.id,
          channelKind: report.channel.kind,
          workspaceId: report.channel.workspaceId,
          channelId: report.channel.channelId,
          threadId: report.channel.threadId,
          messageId: report.channel.messageId,
          idempotencyKey: idempotencyKey(report),
          reporterExternalId: this.cipher.encrypt(report.reporter.externalId, "reports.reporter_external_id"),
          reporterName: report.reporter.displayName
            ? this.cipher.encrypt(report.reporter.displayName, "reports.reporter_name")
            : null,
          originalText: this.cipher.encrypt(report.originalText, "reports.original_text"),
          flags: report.flags,
          status: "queued",
          receivedAt: new Date(report.receivedAt),
        })
        .onConflictDoNothing({ target: reports.idempotencyKey })
        .returning({ id: reports.id });
      if (inserted.length === 0) return false;

      if (report.attachments.length > 0) {
        await tx.insert(attachments).values(
          report.attachments.map((a, position) => attachmentRow(report.id, a, position)),
        );
      }
      await tx.insert(auditLog).values({
        id: uuid(),
        actor: `${report.channel.kind}:${report.channel.workspaceId}`,
        action: "report.accepted",
        target: report.id,
      });
      return true;
    });
    const stored = await this.findByMessage(report.channel.kind, report.channel.workspaceId, report.channel.messageId);
    return { created, report: stored! };
  }

  /** The canonical report with its personal data decrypted, for the worker. */
  async loadReport(id: string): Promise<LoadedReport | null> {
    const [row] = await this.db.select().from(reports).where(eq(reports.id, id));
    if (!row) return null;
    const files = await this.db.select().from(attachments).where(eq(attachments.reportId, id)).orderBy(asc(attachments.position));
    const report: BugReport = {
      id: row.id,
      channel: {
        kind: row.channelKind as BugReport["channel"]["kind"],
        workspaceId: row.workspaceId,
        channelId: row.channelId,
        threadId: row.threadId,
        messageId: row.messageId,
      },
      reporter: {
        externalId: this.cipher.decrypt(row.reporterExternalId, "reports.reporter_external_id"),
        ...(row.reporterName ? { displayName: this.cipher.decrypt(row.reporterName, "reports.reporter_name") } : {}),
      },
      receivedAt: row.receivedAt.toISOString(),
      originalText: this.cipher.decrypt(row.originalText, "reports.original_text"),
      attachments: files.map(
        (a): Attachment =>
          a.status === "accepted"
            ? {
                status: "accepted",
                id: a.id,
                mime: a.mime as "image/png",
                bytes: a.bytes,
                sha256: a.sha256!,
                width: a.width!,
                height: a.height!,
                storageKey: a.storageKey!,
                ...(a.vision ? { vision: a.vision as VisionAnalysis } : {}),
              }
            : { status: a.status as "rejected_type", id: a.id, bytes: a.bytes, rejectionReason: a.rejectionReason! },
      ),
      followUps: (await this.db.select().from(followUps).where(eq(followUps.reportId, id)).orderBy(asc(followUps.receivedAt))).map(
        (f) => ({
          receivedAt: f.receivedAt.toISOString(),
          originalText: this.cipher.decrypt(f.originalText, "follow_ups.original_text"),
          attachments: [],
        }),
      ),
      flags: row.flags as ReportFlag[],
    };
    return {
      report,
      status: row.status as ReportStatus,
      followUpRounds: row.followUpRounds,
      sourceIds: files.flatMap((a) => (a.sourceId ? [a.sourceId] : [])),
    };
  }

  /** The report that started a thread, to attach the replies to it (R1.8). */
  async findThread(kind: string, workspaceId: string, channelId: string, threadId: string): Promise<ThreadReport | null> {
    const [row] = await this.db
      .select()
      .from(reports)
      .where(
        and(
          eq(reports.channelKind, kind),
          eq(reports.workspaceId, workspaceId),
          eq(reports.channelId, channelId),
          eq(reports.threadId, threadId),
        ),
      )
      .orderBy(asc(reports.receivedAt))
      .limit(1);
    if (!row) return null;
    return {
      id: row.id,
      status: row.status as ReportStatus,
      workspaceId: row.workspaceId,
      channelKind: row.channelKind,
      reporterExternalId: this.cipher.decrypt(row.reporterExternalId, "reports.reporter_external_id"),
    };
  }

  /**
   * Adds a reply to a report, once. A report that was waiting for it goes back to the queue.
   * Returns the id of the follow-up, also when the message had already been received.
   */
  async addFollowUp(reportId: string, followUp: FollowUp): Promise<string> {
    return this.db.transaction(async (tx) => {
      const id = uuid();
      const inserted = await tx
        .insert(followUps)
        .values({
          id,
          reportId,
          messageId: followUp.messageId,
          originalText: this.cipher.encrypt(followUp.text, "follow_ups.original_text"),
          receivedAt: new Date(followUp.receivedAt),
        })
        .onConflictDoNothing()
        .returning({ id: followUps.id });
      if (inserted.length === 0) {
        const [existing] = await tx
          .select({ id: followUps.id })
          .from(followUps)
          .where(and(eq(followUps.reportId, reportId), eq(followUps.messageId, followUp.messageId)));
        return existing!.id;
      }
      await tx.update(reports).set({ status: "queued" }).where(and(eq(reports.id, reportId), eq(reports.status, "awaiting_info")));
      return id;
    });
  }

  /** Files downloaded from a channel. Those already stored are left as they are. */
  async addAttachments(reportId: string, files: { sourceId: string; attachment: Attachment }[]): Promise<void> {
    if (files.length === 0) return;
    await this.db.transaction(async (tx) => {
      const [{ next } = { next: 0 }] = await tx
        .select({ next: sql<number>`coalesce(max(${attachments.position}) + 1, 0)::int` })
        .from(attachments)
        .where(eq(attachments.reportId, reportId));
      await tx
        .insert(attachments)
        .values(files.map((f, i) => attachmentRow(reportId, f.attachment, next + i, f.sourceId)))
        .onConflictDoNothing();
    });
  }

  /**
   * The reporter did not answer the given round of questions: marks the report and queues it again.
   * `false` if it is not waiting for that round any more.
   */
  async expireFollowUp(reportId: string, round: number): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [row] = await tx.select().from(reports).where(eq(reports.id, reportId)).for("update");
      if (!row || row.followUpRounds !== round) return false;
      // A retry of the same job finds the report already marked.
      if (row.status === "queued") return row.flags.includes("follow_up_timeout");
      if (row.status !== "awaiting_info") return false;
      await tx
        .update(reports)
        .set({ status: "queued", flags: [...row.flags, "follow_up_timeout"] })
        .where(eq(reports.id, reportId));
      return true;
    });
  }

  /**
   * Saves everything a triage produced, in one transaction. Returns the incident id, or `null`
   * if there is no classification or the report had already been triaged.
   */
  async saveTriage(record: TriageRecord): Promise<string | null> {
    const { report, classification, urgency } = record;
    return this.db.transaction(async (tx) => {
      const [current] = await tx.select({ status: reports.status }).from(reports).where(eq(reports.id, report.id)).for("update");
      // A job can run twice; the first run wins.
      if (!current || current.status === "triaged") return null;

      let incidentId: string | null = null;
      const route = record.route;
      const joins = record.status === "triaged" && record.duplicateOf !== null && classification !== null && urgency !== null;
      // Closed meanwhile: the report opens a new incident.
      const [open] = joins
        ? await tx
            .select()
            .from(incidents)
            .where(and(eq(incidents.id, record.duplicateOf!), inArray(incidents.status, ["open", "sync_pending"])))
            .for("update")
        : [];
      if (open && urgency && route) {
        incidentId = open.id;
        const next = withManualPriority(urgency, (open.urgency as UrgencyResult | null)?.setByPerson);
        await tx
          .update(incidents)
          .set({
            priority: next.priority,
            urgency: next,
            route: stricterRoute(open.route as RoutingDecision, route),
            needsReview: open.needsReview || record.needsReview,
            reportCount: open.reportCount + 1,
            // The evidence with the most errors stays.
            ...(record.evidence && record.evidence.errorRate > errorRateOf(open.evidence) ? { evidence: record.evidence } : {}),
            updatedAt: new Date(),
          })
          .where(eq(incidents.id, open.id));
        await tx.insert(incidentEvents).values({
          id: uuid(),
          incidentId,
          type: "report_joined",
          before: { priority: open.priority },
          after: { priority: next.priority, reportId: report.id },
          actor: "system",
        });
      } else if (classification && urgency && record.status === "triaged") {
        incidentId = uuid();
        const title = (record.extraction?.symptom ?? report.textEn ?? "Report without a summary").slice(0, MAX_TITLE);
        await tx.insert(incidents).values({
          id: incidentId,
          status: "open",
          title,
          serviceId: classification.service.value,
          layer: classification.layer.value,
          priority: urgency.priority,
          urgency,
          route: record.route,
          needsReview: record.needsReview,
          embedding: record.embedding,
          evidence: record.evidence,
        });
        await tx.insert(incidentEvents).values({
          id: uuid(),
          incidentId,
          type: "created",
          after: { priority: urgency.priority, serviceId: classification.service.value },
          actor: "system",
        });
      }

      // Whoever wrote through a channel that can be answered is told when it is resolved (R9.5).
      if (incidentId && report.channel.kind !== "api") {
        await tx.insert(notifications).values({
          id: uuid(),
          incidentId,
          reportId: report.id,
          kind: "resolved",
          language: report.language ?? "en",
          status: "pending",
        });
      }

      await tx
        .update(reports)
        .set({
          incidentId,
          status: record.status,
          language: report.language ?? null,
          textEn: report.textEn ?? null,
          flags: report.flags,
          followUpRounds: record.followUpRounds,
        })
        .where(eq(reports.id, report.id));

      for (const a of report.attachments) {
        if (a.status === "accepted" && a.vision) {
          await tx.update(attachments).set({ vision: a.vision }).where(and(eq(attachments.id, a.id), eq(attachments.reportId, report.id)));
        }
      }

      const triageResultId = uuid();
      await tx.insert(triageResults).values({
        id: triageResultId,
        reportId: report.id,
        incidentId,
        extraction: record.extraction,
        classification,
        urgency,
        routing: record.route,
        flags: report.flags,
        profileHash: record.versions.profileHash,
        deciderModel: record.versions.deciderModel,
        llmModel: record.versions.llmModel,
        pipelineVersion: record.versions.pipeline,
        durationMs: Math.round(record.durationMs),
      });
      if (record.decisions.length > 0) {
        await tx.insert(decisionsLog).values(
          record.decisions.map((d) => ({ id: uuid(), triageResultId, ...d, latencyMs: Math.round(d.latencyMs) })),
        );
      }
      return incidentId;
    });
  }

  /** For a report that could not be processed at all. */
  async markFailed(reportId: string): Promise<void> {
    await this.db.update(reports).set({ status: "failed" }).where(and(eq(reports.id, reportId), eq(reports.status, "queued")));
  }

  /** Without the original text or the reporter: those are only shown in the dashboard (R17.3). */
  async getReport(id: string): Promise<ReportView | null> {
    const [row] = await this.db.select().from(reports).where(eq(reports.id, id));
    if (!row) return null;
    const files = await this.db.select().from(attachments).where(eq(attachments.reportId, id)).orderBy(asc(attachments.position));
    const [triage] = await this.db
      .select()
      .from(triageResults)
      .where(eq(triageResults.reportId, id))
      .orderBy(desc(triageResults.createdAt))
      .limit(1);
    return {
      id: row.id,
      status: row.status as ReportStatus,
      workspaceId: row.workspaceId,
      channelKind: row.channelKind,
      incidentId: row.incidentId,
      language: row.language,
      textEn: row.textEn,
      flags: row.flags,
      receivedAt: row.receivedAt.toISOString(),
      attachments: files.map((a) => ({
        status: a.status,
        mime: a.mime,
        width: a.width,
        height: a.height,
        rejectionReason: a.rejectionReason,
        vision: a.vision,
      })),
      triage: triage
        ? {
            extraction: triage.extraction,
            classification: triage.classification,
            urgency: triage.urgency,
            versions: {
              profileHash: triage.profileHash,
              deciderModel: triage.deciderModel,
              llmModel: triage.llmModel,
              pipeline: triage.pipelineVersion,
            },
            createdAt: triage.createdAt.toISOString(),
          }
        : null,
    };
  }

  /** Open incidents similar to a new report, the most similar first (R9.2). */
  async findSimilarIncidents(
    embedding: number[],
    options: { windowHours: number; minSimilarity: number; maxCandidates: number },
  ): Promise<IncidentCandidate[]> {
    const distance = sql`${incidents.embedding} <=> ${JSON.stringify(embedding)}::vector`;
    const rows = await this.db
      .select({
        id: incidents.id,
        title: incidents.title,
        serviceId: incidents.serviceId,
        route: incidents.route,
        reportCount: incidents.reportCount,
        hasWorkaround: incidents.hasWorkaround,
        evidence: incidents.evidence,
        similarity: sql<number>`1 - (${distance})`,
      })
      .from(incidents)
      .where(
        and(
          inArray(incidents.status, ["open", "sync_pending"]),
          isNotNull(incidents.route),
          gt(incidents.updatedAt, new Date(Date.now() - options.windowHours * 3_600_000)),
          sql`1 - (${distance}) >= ${options.minSimilarity}`,
        ),
      )
      .orderBy(distance)
      .limit(options.maxCandidates);

    const candidates: IncidentCandidate[] = [];
    for (const row of rows) {
      const triages = await this.db
        .select({ extraction: triageResults.extraction, classification: triageResults.classification })
        .from(triageResults)
        .where(eq(triageResults.incidentId, row.id))
        .orderBy(asc(triageResults.createdAt));
      const classifications = triages.flatMap((t) => (t.classification ? [t.classification as Classification] : []));
      const first = triages[0]?.extraction as Extraction | null | undefined;
      const worst = classifications.reduce(
        (max, c) => (c.severity.level > max.level ? { level: c.severity.level, label: c.severity.label } : max),
        { level: 0, label: "cosmetic" },
      );
      const outages = classifications.filter((c) => c.layer.value === "server_outage").map((c) => c.layer.confidence);
      candidates.push({
        incidentId: row.id,
        similarity: Number(row.similarity),
        title: row.title,
        serviceId: row.serviceId,
        symptom: first?.symptom ?? row.title,
        errorMessages: first?.errorMessages ?? [],
        severity: worst,
        blocked: classifications.map((c) => c.blocked),
        frustration: classifications.map((c) => c.frustration.level),
        reportCount: row.reportCount,
        hasWorkaround: row.hasWorkaround,
        errorRate: errorRateOf(row.evidence),
        ...(outages.length > 0 ? { outageConfidence: Math.max(...outages) } : {}),
        route: row.route as RoutingDecision,
      });
    }
    return candidates;
  }

  async getIncidentActions(id: string): Promise<IncidentActions | null> {
    const [row] = await this.db.select().from(incidents).where(eq(incidents.id, id));
    if (!row || !row.route) return null;
    const triages = await this.db
      .select()
      .from(triageResults)
      .where(eq(triageResults.incidentId, id))
      .orderBy(asc(triageResults.createdAt));
    const events = await this.db
      .select({ type: incidentEvents.type, after: incidentEvents.after })
      .from(incidentEvents)
      .where(eq(incidentEvents.incidentId, id));
    const reportsIn = (type: string) =>
      new Set(events.filter((e) => e.type === type).map((e) => (e.after as { reportId: string }).reportId));
    const joined = reportsIn("report_joined");
    const corrections = events.filter((e) => e.type === "corrected").map((e) => e.after as PendingCorrection);
    const commented = reportsIn("issue_commented");
    // The first report of the incident is the one that did not join it.
    const triage = triages.find((t) => !joined.has(t.reportId)) ?? triages[0];
    if (!triage) return null;
    const files = await this.db.select().from(attachments).where(eq(attachments.reportId, triage.reportId)).orderBy(asc(attachments.position));
    return {
      incidentId: id,
      reportId: triage.reportId,
      title: row.title,
      serviceId: row.serviceId,
      layer: row.layer,
      urgency: row.urgency as UrgencyResult,
      route: row.route as RoutingDecision,
      extraction: triage.extraction as Extraction | null,
      evidence: row.evidence as ObservabilityEvidence | null,
      // Already without personal data.
      screenshots: files.flatMap((f) => (f.vision ? [(f.vision as VisionAnalysis).description] : [])),
      flags: triage.flags,
      reportCount: row.reportCount,
      needsReview: row.needsReview,
      paged: events.some((e) => e.type === "paged"),
      issue: row.githubRepo && row.githubIssue !== null ? { repo: row.githubRepo, number: row.githubIssue } : null,
      corrections: corrections.filter((c) => !commented.has(c.correctionId)),
      pending: triages
        .filter((t) => joined.has(t.reportId) && !commented.has(t.reportId))
        .map((t) => {
          const extraction = t.extraction as Extraction | null;
          return { reportId: t.reportId, symptom: extraction?.symptom ?? null, errorMessages: extraction?.errorMessages ?? [] };
        }),
    };
  }

  /** A joined report is now on the issue. */
  async recordComment(incidentId: string, reportId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.insert(incidentEvents).values({ id: uuid(), incidentId, type: "issue_commented", after: { reportId }, actor: "system" });
      await tx
        .update(incidents)
        .set({ status: "open" })
        .where(and(eq(incidents.id, incidentId), eq(incidents.status, "sync_pending")));
    });
  }
  async recordPage(incidentId: string): Promise<void> {
    await this.db.insert(incidentEvents).values({ id: uuid(), incidentId, type: "paged", actor: "system" });
  }

  /** `covered`: the joined reports already counted in the new issue. */
  async recordIssue(
    incidentId: string,
    issue: { repo: string; number: number; url: string },
    covered: readonly string[] = [],
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx
        .update(incidents)
        .set({
          githubRepo: issue.repo,
          githubIssue: issue.number,
          status: sql`CASE WHEN ${incidents.status} = 'sync_pending' THEN 'open' ELSE ${incidents.status} END`,
          updatedAt: new Date(),
        })
        .where(eq(incidents.id, incidentId));
      await tx.insert(incidentEvents).values({ id: uuid(), incidentId, type: "issue_created", after: issue, actor: "system" });
      for (const reportId of covered) {
        await tx.insert(incidentEvents).values({ id: uuid(), incidentId, type: "issue_commented", after: { reportId }, actor: "system" });
      }
      await tx.insert(auditLog).values({ id: uuid(), actor: "system", action: "github.issue_created", target: incidentId, metadata: issue });
    });
  }

  /** GitHub could not be updated; the reconciliation job tries again (R11.7). */
  async markSyncPending(incidentId: string): Promise<void> {
    await this.db
      .update(incidents)
      .set({ status: "sync_pending", updatedAt: new Date() })
      .where(and(eq(incidents.id, incidentId), eq(incidents.status, "open")));
  }

  /**
   * Incidents whose actions may not have run: waiting for GitHub, or created in the last day and
   * still without an issue. Only those older than `minAgeMs`, to leave running jobs alone.
   */
  async unfinishedIncidents(minAgeMs: number, limit = 50): Promise<string[]> {
    const rows = await this.db
      .select({ id: incidents.id })
      .from(incidents)
      .where(
        and(
          isNotNull(incidents.route),
          lt(incidents.updatedAt, new Date(Date.now() - minAgeMs)),
          or(
            eq(incidents.status, "sync_pending"),
            and(eq(incidents.status, "open"), isNull(incidents.githubIssue), gt(incidents.createdAt, new Date(Date.now() - 86_400_000))),
          ),
        ),
      )
      .orderBy(asc(incidents.createdAt))
      .limit(limit);
    return rows.map((r) => r.id);
  }

  /** `null` unless one of its reports came through this API key. Other clients' reports are not named. */
  async getIncident(id: string, apiKeyId: string): Promise<IncidentView | null> {
    const [row] = await this.db.select().from(incidents).where(eq(incidents.id, id));
    if (!row) return null;
    const linked = await this.db
      .select({ id: reports.id, workspaceId: reports.workspaceId, channelKind: reports.channelKind })
      .from(reports)
      .where(eq(reports.incidentId, id));
    if (!linked.some((r) => r.channelKind === "api" && r.workspaceId === apiKeyId)) return null;
    const events = await this.db.select().from(incidentEvents).where(eq(incidentEvents.incidentId, id)).orderBy(asc(incidentEvents.createdAt));
    return {
      id: row.id,
      status: row.status,
      title: row.title,
      serviceId: row.serviceId,
      layer: row.layer,
      priority: row.priority as Priority,
      urgency: row.urgency,
      route: row.route,
      needsReview: row.needsReview,
      evidence: row.evidence,
      github: row.githubRepo && row.githubIssue ? { repo: row.githubRepo, issue: row.githubIssue } : null,
      reportCount: row.reportCount,
      reportIds: linked.filter((r) => r.channelKind === "api" && r.workspaceId === apiKeyId).map((r) => r.id),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      events: events.map((e) => ({
        type: e.type,
        actor: e.actor,
        before: e.before,
        after: withoutReport(e.after),
        createdAt: e.createdAt.toISOString(),
      })),
    };
  }
}
