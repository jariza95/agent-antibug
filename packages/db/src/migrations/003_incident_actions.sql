-- Low confidence sends an incident to the review queue.

ALTER TABLE incidents ADD COLUMN needs_review boolean NOT NULL DEFAULT false;

-- For the job that looks for incidents without an issue.
CREATE INDEX incidents_unsynced ON incidents (status, created_at) WHERE github_issue IS NULL;
