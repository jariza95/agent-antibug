/** What the API and the worker read and write. */
import { and, asc, desc, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { v7 as uuid } from "uuid";
import type {
  Attachment,
  BugReport,
  Classification,
  Extraction,
  Priority,
  ReportFlag,
  UrgencyResult,
  VisionAnalysis,
} from "@antibug/core";
import type { FieldCipher } from "./crypto";
import { attachments, auditLog, decisionsLog, incidentEvents, incidents, reports, triageResults } from "./schema";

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
  status: Extract<ReportStatus, "triaged" | "failed">;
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

export interface IncidentView {
  id: string;
  status: string;
  title: string;
  serviceId: string;
  layer: string;
  priority: Priority;
  urgency: unknown;
  reportCount: number;
  reportIds: string[];
  createdAt: string;
  updatedAt: string;
  events: { type: string; actor: string; before: unknown; after: unknown; createdAt: string }[];
}

const idempotencyKey = (report: BugReport) =>
  `${report.channel.kind}:${report.channel.workspaceId}:${report.channel.messageId}`;

const MAX_TITLE = 200;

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
          report.attachments.map((a, position) =>
            a.status === "accepted"
              ? {
                  id: a.id,
                  reportId: report.id,
                  position,
                  status: a.status,
                  mime: a.mime,
                  bytes: a.bytes,
                  sha256: a.sha256,
                  width: a.width,
                  height: a.height,
                  storageKey: a.storageKey,
                }
              : {
                  id: a.id,
                  reportId: report.id,
                  position,
                  status: a.status,
                  bytes: a.bytes,
                  rejectionReason: a.rejectionReason,
                },
          ),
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
  async loadReport(id: string): Promise<{ report: BugReport; status: ReportStatus } | null> {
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
      followUps: [],
      flags: row.flags as ReportFlag[],
    };
    return { report, status: row.status as ReportStatus };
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
      if (classification && urgency && record.status === "triaged") {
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
        });
        await tx.insert(incidentEvents).values({
          id: uuid(),
          incidentId,
          type: "created",
          after: { priority: urgency.priority, serviceId: classification.service.value },
          actor: "system",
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

  /** `null` unless one of its reports came through this API key. */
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
      reportCount: row.reportCount,
      reportIds: linked.map((r) => r.id),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      events: events.map((e) => ({ type: e.type, actor: e.actor, before: e.before, after: e.after, createdAt: e.createdAt.toISOString() })),
    };
  }
}
