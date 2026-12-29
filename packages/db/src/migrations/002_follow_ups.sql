-- Replies in the thread of a report, and files downloaded from a channel.

ALTER TABLE follow_ups ADD COLUMN message_id text NOT NULL;
CREATE UNIQUE INDEX follow_ups_message ON follow_ups (report_id, message_id);

-- Identifier of the file in its channel, so that a retried job does not store it twice.
ALTER TABLE attachments ADD COLUMN source_id text;
CREATE UNIQUE INDEX attachments_source ON attachments (report_id, source_id);

CREATE INDEX reports_thread ON reports (channel_kind, workspace_id, channel_id, thread_id);
