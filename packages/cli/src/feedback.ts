/** Turns what people checked in the dashboard into dataset rows (R16.4). */
import { createHash } from "node:crypto";
import { createDashboardStore, createPool, type FeedbackReport } from "@antibug/db";
import type { LAYERS, SERVICES, DatasetRow } from "@antibug/eval";

export async function readFeedback(env: NodeJS.ProcessEnv): Promise<FeedbackReport[]> {
  const url = env["DATABASE_URL"];
  const key = env["ANTIBUG_DATA_KEY"];
  if (!url || !key) throw new Error("DATABASE_URL and ANTIBUG_DATA_KEY must be set");
  const pool = createPool(url);
  try {
    return await createDashboardStore(pool, key).feedbackReports();
  } finally {
    await pool.end();
  }
}

/**
 * The text is the sanitized English one, so no personal data leaves the database. Only the checked
 * labels count; the others are placeholders.
 */
export function feedbackRows(reports: readonly FeedbackReport[]): DatasetRow[] {
  return reports.map((report, i) => ({
    id: `en-${900_000 + i}`,
    language: "en",
    text: report.text,
    images: [],
    labels: {
      // The dataset has the ids of the bundled example; other services stay as they are.
      layer: report.layer as (typeof LAYERS)[number],
      service: report.service as (typeof SERVICES)[number],
      severity: "minor",
      complete: true,
      blocked: false,
      dup_group: report.incidentId,
    },
    // By incident, so that reports of one bug are never in both blocks.
    split: createHash("sha256").update(report.incidentId).digest()[0]! % 2 ? "calibration" : "eval",
    gold: false,
    reviewed: true,
    known: report.checked,
  }));
}
