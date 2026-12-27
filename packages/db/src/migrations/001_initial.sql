-- Data model of design.md §4. Columns marked "encrypted" hold AES-256-GCM ciphertext (R17.3).
-- __EMBEDDING_DIM__ is replaced by the migration runner with EMBEDDING_DIM.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE incidents (
  id             uuid PRIMARY KEY,
  status         text NOT NULL,
  title          text NOT NULL,
  service_id     text NOT NULL,
  layer          text NOT NULL,
  priority       text NOT NULL,
  urgency        jsonb NOT NULL,
  route          jsonb,
  report_count   integer NOT NULL DEFAULT 1,
  has_workaround boolean NOT NULL DEFAULT false,
  github_repo    text,
  github_issue   integer,
  evidence       jsonb,
  embedding      vector(__EMBEDDING_DIM__),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  resolved_at    timestamptz
);
CREATE INDEX incidents_status_updated ON incidents (status, updated_at);
CREATE INDEX incidents_embedding ON incidents USING hnsw (embedding vector_cosine_ops);

CREATE TABLE reports (
  id                   uuid PRIMARY KEY,
  incident_id          uuid REFERENCES incidents (id),
  channel_kind         text NOT NULL,
  workspace_id         text NOT NULL,
  channel_id           text NOT NULL,
  thread_id            text NOT NULL,
  message_id           text NOT NULL,
  idempotency_key      text NOT NULL UNIQUE,
  reporter_external_id text NOT NULL, -- encrypted
  reporter_name        text,          -- encrypted
  original_text        text NOT NULL, -- encrypted
  text_en              text,
  language             text,
  flags                text[] NOT NULL DEFAULT '{}',
  follow_up_rounds     integer NOT NULL DEFAULT 0,
  status               text NOT NULL,
  received_at          timestamptz NOT NULL
);
CREATE INDEX reports_incident ON reports (incident_id);

CREATE TABLE follow_ups (
  id            uuid PRIMARY KEY,
  report_id     uuid NOT NULL REFERENCES reports (id) ON DELETE CASCADE,
  original_text text NOT NULL, -- encrypted
  text_en       text,
  received_at   timestamptz NOT NULL
);

CREATE TABLE attachments (
  id               uuid PRIMARY KEY,
  report_id        uuid NOT NULL REFERENCES reports (id) ON DELETE CASCADE,
  position         integer NOT NULL,
  mime             text,
  bytes            integer NOT NULL,
  sha256           text,
  width            integer,
  height           integer,
  storage_key      text,
  status           text NOT NULL,
  rejection_reason text,
  vision           jsonb
);
CREATE INDEX attachments_report ON attachments (report_id);

CREATE TABLE triage_results (
  id               uuid PRIMARY KEY,
  report_id        uuid NOT NULL REFERENCES reports (id) ON DELETE CASCADE,
  incident_id      uuid REFERENCES incidents (id),
  extraction       jsonb,
  classification   jsonb,
  urgency          jsonb,
  routing          jsonb,
  flags            text[] NOT NULL DEFAULT '{}',
  profile_hash     text NOT NULL,
  decider_model    text NOT NULL,
  llm_model        text NOT NULL,
  pipeline_version text NOT NULL,
  duration_ms      integer NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX triage_results_report ON triage_results (report_id);

CREATE TABLE decisions_log (
  id               uuid PRIMARY KEY,
  triage_result_id uuid REFERENCES triage_results (id) ON DELETE CASCADE,
  purpose          text NOT NULL,
  question_key     text NOT NULL,
  question         jsonb NOT NULL,
  state_hash       text NOT NULL,
  answer           jsonb NOT NULL,
  model            text NOT NULL,
  latency_ms       integer NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX decisions_log_triage ON decisions_log (triage_result_id);

CREATE TABLE incident_events (
  id          uuid PRIMARY KEY,
  incident_id uuid NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
  type        text NOT NULL,
  before      jsonb,
  after       jsonb,
  actor       text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX incident_events_incident ON incident_events (incident_id);

CREATE TABLE fix_attempts (
  id            uuid PRIMARY KEY,
  incident_id   uuid NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
  status        text NOT NULL,
  diff          text,
  files_touched text[],
  new_tests     text[],
  reasoning     text,
  risks         jsonb,
  tokens_used   integer,
  duration_ms   integer,
  pr_url        text,
  logs_key      text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE knowledge_entries (
  id          uuid PRIMARY KEY,
  incident_id uuid NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
  symptom     text NOT NULL,
  root_cause  text,
  fix_summary text,
  workaround  text,
  pr_url      text,
  embedding   vector(__EMBEDDING_DIM__),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX knowledge_entries_embedding ON knowledge_entries USING hnsw (embedding vector_cosine_ops);

CREATE TABLE feedback_labels (
  id          uuid PRIMARY KEY,
  incident_id uuid NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
  report_id   uuid REFERENCES reports (id) ON DELETE SET NULL,
  field       text NOT NULL,
  predicted   jsonb,
  corrected   jsonb NOT NULL,
  user_id     text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE notifications (
  id          uuid PRIMARY KEY,
  incident_id uuid NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
  report_id   uuid NOT NULL REFERENCES reports (id) ON DELETE CASCADE,
  kind        text NOT NULL,
  language    text NOT NULL,
  status      text NOT NULL,
  sent_at     timestamptz
);

CREATE TABLE users (
  id            uuid PRIMARY KEY,
  email         text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  role          text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE audit_log (
  id         uuid PRIMARY KEY,
  actor      text NOT NULL,
  action     text NOT NULL,
  target     text NOT NULL,
  metadata   jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
