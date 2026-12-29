/** Typed view of the tables in `migrations/`. A test checks that both agree. */
import { boolean, integer, jsonb, pgTable, text, timestamp, uuid, vector } from "drizzle-orm/pg-core";

const time = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = () => time("created_at").notNull().defaultNow();
/** The real size comes from EMBEDDING_DIM, which the migration applies. */
const embedding = () => vector("embedding", { dimensions: 1536 });

export const incidents = pgTable("incidents", {
  id: uuid("id").primaryKey(),
  status: text("status").notNull(),
  title: text("title").notNull(),
  serviceId: text("service_id").notNull(),
  layer: text("layer").notNull(),
  priority: text("priority").notNull(),
  urgency: jsonb("urgency").notNull(),
  route: jsonb("route"),
  reportCount: integer("report_count").notNull().default(1),
  hasWorkaround: boolean("has_workaround").notNull().default(false),
  githubRepo: text("github_repo"),
  githubIssue: integer("github_issue"),
  evidence: jsonb("evidence"),
  needsReview: boolean("needs_review").notNull().default(false),
  embedding: embedding(),
  createdAt: createdAt(),
  updatedAt: time("updated_at").notNull().defaultNow(),
  resolvedAt: time("resolved_at"),
});

export const reports = pgTable("reports", {
  id: uuid("id").primaryKey(),
  incidentId: uuid("incident_id"),
  channelKind: text("channel_kind").notNull(),
  workspaceId: text("workspace_id").notNull(),
  channelId: text("channel_id").notNull(),
  threadId: text("thread_id").notNull(),
  messageId: text("message_id").notNull(),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  reporterExternalId: text("reporter_external_id").notNull(),
  reporterName: text("reporter_name"),
  originalText: text("original_text").notNull(),
  textEn: text("text_en"),
  language: text("language"),
  flags: text("flags").array().notNull().default([]),
  followUpRounds: integer("follow_up_rounds").notNull().default(0),
  status: text("status").notNull(),
  receivedAt: time("received_at").notNull(),
});

export const followUps = pgTable("follow_ups", {
  id: uuid("id").primaryKey(),
  reportId: uuid("report_id").notNull(),
  originalText: text("original_text").notNull(),
  textEn: text("text_en"),
  receivedAt: time("received_at").notNull(),
  messageId: text("message_id").notNull(),
});

export const attachments = pgTable("attachments", {
  id: uuid("id").primaryKey(),
  reportId: uuid("report_id").notNull(),
  position: integer("position").notNull(),
  mime: text("mime"),
  bytes: integer("bytes").notNull(),
  sha256: text("sha256"),
  width: integer("width"),
  height: integer("height"),
  storageKey: text("storage_key"),
  status: text("status").notNull(),
  rejectionReason: text("rejection_reason"),
  vision: jsonb("vision"),
  sourceId: text("source_id"),
});

export const triageResults = pgTable("triage_results", {
  id: uuid("id").primaryKey(),
  reportId: uuid("report_id").notNull(),
  incidentId: uuid("incident_id"),
  extraction: jsonb("extraction"),
  classification: jsonb("classification"),
  urgency: jsonb("urgency"),
  routing: jsonb("routing"),
  flags: text("flags").array().notNull().default([]),
  profileHash: text("profile_hash").notNull(),
  deciderModel: text("decider_model").notNull(),
  llmModel: text("llm_model").notNull(),
  pipelineVersion: text("pipeline_version").notNull(),
  durationMs: integer("duration_ms").notNull(),
  createdAt: createdAt(),
});

export const decisionsLog = pgTable("decisions_log", {
  id: uuid("id").primaryKey(),
  triageResultId: uuid("triage_result_id"),
  purpose: text("purpose").notNull(),
  questionKey: text("question_key").notNull(),
  question: jsonb("question").notNull(),
  stateHash: text("state_hash").notNull(),
  answer: jsonb("answer").notNull(),
  model: text("model").notNull(),
  latencyMs: integer("latency_ms").notNull(),
  createdAt: createdAt(),
});

export const incidentEvents = pgTable("incident_events", {
  id: uuid("id").primaryKey(),
  incidentId: uuid("incident_id").notNull(),
  type: text("type").notNull(),
  before: jsonb("before"),
  after: jsonb("after"),
  actor: text("actor").notNull(),
  createdAt: createdAt(),
});

export const fixAttempts = pgTable("fix_attempts", {
  id: uuid("id").primaryKey(),
  incidentId: uuid("incident_id").notNull(),
  status: text("status").notNull(),
  diff: text("diff"),
  filesTouched: text("files_touched").array(),
  newTests: text("new_tests").array(),
  reasoning: text("reasoning"),
  risks: jsonb("risks"),
  tokensUsed: integer("tokens_used"),
  durationMs: integer("duration_ms"),
  prUrl: text("pr_url"),
  logsKey: text("logs_key"),
  createdAt: createdAt(),
});

export const knowledgeEntries = pgTable("knowledge_entries", {
  id: uuid("id").primaryKey(),
  incidentId: uuid("incident_id").notNull(),
  symptom: text("symptom").notNull(),
  rootCause: text("root_cause"),
  fixSummary: text("fix_summary"),
  workaround: text("workaround"),
  prUrl: text("pr_url"),
  embedding: embedding(),
  createdAt: createdAt(),
});

export const feedbackLabels = pgTable("feedback_labels", {
  id: uuid("id").primaryKey(),
  incidentId: uuid("incident_id").notNull(),
  reportId: uuid("report_id"),
  field: text("field").notNull(),
  predicted: jsonb("predicted"),
  corrected: jsonb("corrected").notNull(),
  userId: text("user_id").notNull(),
  createdAt: createdAt(),
});

export const notifications = pgTable("notifications", {
  id: uuid("id").primaryKey(),
  incidentId: uuid("incident_id").notNull(),
  reportId: uuid("report_id").notNull(),
  kind: text("kind").notNull(),
  language: text("language").notNull(),
  status: text("status").notNull(),
  sentAt: time("sent_at"),
});

export const users = pgTable("users", {
  id: uuid("id").primaryKey(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  role: text("role").notNull(),
  createdAt: createdAt(),
});

export const auditLog = pgTable("audit_log", {
  id: uuid("id").primaryKey(),
  actor: text("actor").notNull(),
  action: text("action").notNull(),
  target: text("target").notNull(),
  metadata: jsonb("metadata"),
  createdAt: createdAt(),
});

export const ALL_TABLES = [
  incidents,
  reports,
  followUps,
  attachments,
  triageResults,
  decisionsLog,
  incidentEvents,
  fixAttempts,
  knowledgeEntries,
  feedbackLabels,
  notifications,
  users,
  auditLog,
];
