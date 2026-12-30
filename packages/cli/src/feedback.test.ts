import { describe, expect, it } from "vitest";
import { measure, type EvalRecord } from "@antibug/eval";
import { feedbackRows } from "./feedback";

const reports = [
  { incidentId: "i1", text: "Paying fails", layer: "database", service: "orders-db", checked: ["layer" as const] },
  { incidentId: "i1", text: "Cannot pay", layer: "database", service: "orders-db", checked: ["layer" as const] },
];

describe("feedbackRows", () => {
  it("keeps one bug in one block and marks which labels are known", () => {
    const rows = feedbackRows(reports);
    expect(rows.map((r) => r.id)).toEqual(["en-900000", "en-900001"]);
    expect(rows[0]).toMatchObject({ labels: { layer: "database", dup_group: "i1" }, known: ["layer"], reviewed: true });
    expect(rows[0]!.split).toBe(rows[1]!.split);
  });

  it("measures only the labels a person checked", () => {
    const [row] = feedbackRows(reports);
    const answer = { type: "choice" as const, choice: "backend", probabilities: { backend: 1 }, confidence: 1 };
    const yes = { type: "noul" as const, noul: 1 };
    const record: EvalRecord = {
      model: "m",
      input: "translated",
      sendImages: true,
      id: row!.id,
      language: "en",
      split: "eval",
      hasImage: false,
      labels: row!.labels,
      known: row!.known,
      detected: "en",
      flags: [],
      facts: null,
      answers: { layer: answer, service: answer, severity: { type: "score", score: 0, probabilities: { minor: 1 }, confidence: 1 }, complete: yes, blocked: yes },
    };
    const metrics = measure([record]);
    expect(metrics.layer).toMatchObject({ count: 1, accuracy: 0 });
    expect(metrics.service).toMatchObject({ count: 0, accuracy: null });
    expect(metrics.blocked).toMatchObject({ count: 0 });
  });
});
