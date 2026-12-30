/** What the dashboard reads, and its users (R15). */
import { and, asc, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { v7 as uuid } from "uuid";
import type { FieldCipher } from "./crypto";
import { attachments, auditLog, decisionsLog, feedbackLabels, incidentEvents, incidents, reports, triageResults, users } from "./schema";

export const ROLES = ["viewer", "triager", "admin"] as const;
export type Role = (typeof ROLES)[number];

export interface User {
  id: string;
  email: string;
  passwordHash: string;
  role: Role;
}

export interface IncidentFilters {
  priority?: string;
  layer?: string;
  service?: string;
  channel?: string;
  language?: string;
  route?: string;
  status?: string;
  needsReview?: boolean;
}

export interface IncidentRow {
  id: string;
  title: string;
  priority: string;
  layer: string;
  serviceId: string;
  route: string | null;
  status: string;
  needsReview: boolean;
  reportCount: number;
  createdAt: Date;
}

export interface ReportDetail {
  id: string;
  channel: string;
  language: string | null;
  status: string;
  flags: string[];
  receivedAt: Date;
  textEn: string | null;
  /** `null` unless the originals were asked for. */
  original: { text: string; reporter: string; followUps: string[] } | null;
  attachments: { id: string; status: string; vision: unknown; rejectionReason: string | null }[];
  extraction: unknown;
  decisions: { purpose: string; question: string; answer: unknown; model: string; latencyMs: number }[];
}

export interface IncidentDetail extends IncidentRow {
  urgency: unknown;
  routing: unknown;
  github: { repo: string; issue: number } | null;
  evidence: unknown;
  events: { type: string; actor: string; before: unknown; after: unknown; createdAt: Date }[];
  feedback: { field: string; predicted: unknown; corrected: unknown; userId: string; createdAt: Date }[];
  reports: ReportDetail[];
}

const MAX_ROWS = 200;

export class DashboardStore {
  constructor(
    private readonly db: NodePgDatabase,
    private readonly cipher: FieldCipher,
  ) {}

  async findUser(email: string): Promise<User | null> {
    const [row] = await this.db.select().from(users).where(eq(users.email, email.toLowerCase()));
    return row ? { id: row.id, email: row.email, passwordHash: row.passwordHash, role: row.role as Role } : null;
  }

  async createUser(email: string, passwordHash: string, role: Role): Promise<boolean> {
    const inserted = await this.db
      .insert(users)
      .values({ id: uuid(), email: email.toLowerCase(), passwordHash, role })
      .onConflictDoNothing()
      .returning({ id: users.id });
    if (inserted.length > 0) await this.audit("cli", "user.created", email.toLowerCase(), { role });
    return inserted.length > 0;
  }

  async audit(actor: string, action: string, target: string, metadata?: Record<string, unknown>): Promise<void> {
    await this.db.insert(auditLog).values({ id: uuid(), actor, action, target, metadata: metadata ?? null });
  }

  async listIncidents(filters: IncidentFilters = {}): Promise<IncidentRow[]> {
    const where: SQL[] = [];
    if (filters.priority) where.push(eq(incidents.priority, filters.priority));
    if (filters.layer) where.push(eq(incidents.layer, filters.layer));
    if (filters.service) where.push(eq(incidents.serviceId, filters.service));
    if (filters.status) where.push(eq(incidents.status, filters.status));
    if (filters.route) where.push(sql`${incidents.route}->>'route' = ${filters.route}`);
    if (filters.needsReview) where.push(eq(incidents.needsReview, true));
    // Channel and language belong to the reports: an incident matches if one of them does.
    if (filters.channel) {
      where.push(sql`EXISTS (SELECT 1 FROM reports r WHERE r.incident_id = ${incidents.id} AND r.channel_kind = ${filters.channel})`);
    }
    if (filters.language) {
      where.push(sql`EXISTS (SELECT 1 FROM reports r WHERE r.incident_id = ${incidents.id} AND r.language = ${filters.language})`);
    }
    const rows = await this.db
      .select()
      .from(incidents)
      .where(where.length ? and(...where) : undefined)
      .orderBy(asc(incidents.priority), desc(incidents.createdAt))
      .limit(MAX_ROWS);
    return rows.map(toRow);
  }

  /** `originals` decrypts what reporters wrote; only for roles allowed to see it (R17.3). */
  async getIncidentDetail(id: string, originals: boolean): Promise<IncidentDetail | null> {
    const [row] = await this.db.select().from(incidents).where(eq(incidents.id, id));
    if (!row) return null;
    const linked = await this.db.select().from(reports).where(eq(reports.incidentId, id)).orderBy(asc(reports.receivedAt));
    const ids = linked.map((r) => r.id);
    const files = ids.length ? await this.db.select().from(attachments).where(inArray(attachments.reportId, ids)).orderBy(asc(attachments.position)) : [];
    const triages = ids.length ? await this.db.select().from(triageResults).where(inArray(triageResults.reportId, ids)).orderBy(asc(triageResults.createdAt)) : [];
    const decisions = triages.length
      ? await this.db.select().from(decisionsLog).where(inArray(decisionsLog.triageResultId, triages.map((t) => t.id))).orderBy(asc(decisionsLog.createdAt), asc(decisionsLog.id))
      : [];
    const followUps = originals && ids.length
      ? (await this.db.execute(sql`SELECT report_id, original_text FROM follow_ups WHERE report_id IN ${ids} ORDER BY received_at`)).rows as { report_id: string; original_text: string }[]
      : [];
    const events = await this.db.select().from(incidentEvents).where(eq(incidentEvents.incidentId, id)).orderBy(asc(incidentEvents.createdAt), asc(incidentEvents.id));
    const feedback = await this.db.select().from(feedbackLabels).where(eq(feedbackLabels.incidentId, id)).orderBy(asc(feedbackLabels.createdAt));

    return {
      ...toRow(row),
      urgency: row.urgency,
      routing: row.route,
      github: row.githubRepo && row.githubIssue !== null ? { repo: row.githubRepo, issue: row.githubIssue } : null,
      evidence: row.evidence,
      events: events.map((e) => ({ type: e.type, actor: e.actor, before: e.before, after: e.after, createdAt: e.createdAt })),
      feedback: feedback.map((f) => ({ field: f.field, predicted: f.predicted, corrected: f.corrected, userId: f.userId, createdAt: f.createdAt })),
      reports: linked.map((report) => {
        const own = triages.filter((t) => t.reportId === report.id);
        const latest = own.at(-1);
        return {
          id: report.id,
          channel: report.channelKind,
          language: report.language,
          status: report.status,
          flags: report.flags,
          receivedAt: report.receivedAt,
          textEn: report.textEn,
          original: originals
            ? {
                text: this.cipher.decrypt(report.originalText, "reports.original_text"),
                reporter: this.cipher.decrypt(report.reporterExternalId, "reports.reporter_external_id"),
                followUps: followUps.filter((f) => f.report_id === report.id).map((f) => this.cipher.decrypt(f.original_text, "follow_ups.original_text")),
              }
            : null,
          attachments: files
            .filter((a) => a.reportId === report.id)
            .map((a) => ({ id: a.id, status: a.status, vision: a.vision, rejectionReason: a.rejectionReason })),
          extraction: latest?.extraction ?? null,
          decisions: decisions
            .filter((d) => own.some((t) => t.id === d.triageResultId))
            .map((d) => ({ purpose: d.purpose, question: d.questionKey, answer: d.answer, model: d.model, latencyMs: d.latencyMs })),
        };
      }),
    };
  }

  async findAttachment(id: string): Promise<{ storageKey: string; mime: string } | null> {
    const [row] = await this.db.select().from(attachments).where(eq(attachments.id, id));
    return row?.storageKey && row.mime ? { storageKey: row.storageKey, mime: row.mime } : null;
  }

  /** A failed report goes back to the queue. */
  async requeue(reportId: string): Promise<boolean> {
    const updated = await this.db
      .update(reports)
      .set({ status: "queued" })
      .where(and(eq(reports.id, reportId), eq(reports.status, "failed")))
      .returning({ id: reports.id });
    return updated.length > 0;
  }
}

const toRow = (row: typeof incidents.$inferSelect): IncidentRow => ({
  id: row.id,
  title: row.title,
  priority: row.priority,
  layer: row.layer,
  serviceId: row.serviceId,
  route: (row.route as { route?: string } | null)?.route ?? null,
  status: row.status,
  needsReview: row.needsReview,
  reportCount: row.reportCount,
  createdAt: row.createdAt,
});
