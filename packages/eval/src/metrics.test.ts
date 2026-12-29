import { describe, expect, it } from "vitest";
import { accuracy, auc, curve, ece, suggestThreshold, type Item } from "./metrics";

const items = (probability: number, right: number, wrong: number): Item[] =>
  [...Array<boolean>(right).fill(true), ...Array<boolean>(wrong).fill(false)].map((correct) => ({
    correct,
    probability,
    confidence: probability,
  }));

describe("metrics", () => {
  it("gives an ECE of 0 to a perfectly calibrated model", () => {
    expect(ece([...items(1, 5, 0), ...items(0.75, 3, 1), ...items(0.25, 1, 3)])).toBeCloseTo(0);
  });

  it("measures the gap between confidence and accuracy, weighed by bin size", () => {
    expect(ece(items(0.9, 1, 1))).toBeCloseTo(0.4);
    // Half of the answers are off by 0.4 and half are exact.
    expect(ece([...items(0.9, 1, 1), ...items(1, 2, 0)])).toBeCloseTo(0.2);
    expect(ece([])).toBeNull();
  });

  it("draws precision against coverage", () => {
    const set = [...items(0.9, 3, 0), ...items(0.4, 0, 1)];
    expect(curve(set, [0, 0.5, 0.95])).toEqual([
      { threshold: 0, coverage: 1, precision: 0.75, count: 4 },
      { threshold: 0.5, coverage: 0.75, precision: 1, count: 3 },
      { threshold: 0.95, coverage: 0, precision: null, count: 0 },
    ]);
    expect(accuracy([])).toBeNull();
  });

  it("suggests the lowest threshold that reaches the target with enough support", () => {
    const set = [...items(0.95, 40, 0), ...items(0.7, 16, 4), ...items(0.3, 2, 38)];
    expect(suggestThreshold(set, 0.9)).toMatchObject({ threshold: 0.31, count: 60 });
    expect(suggestThreshold(set, 0.99)).toMatchObject({ threshold: 0.71, count: 40 });
    expect(suggestThreshold(set, 0.99, 41)).toBeNull();
    expect(suggestThreshold(items(0.9, 0, 40), 0.5)).toBeNull();
  });

  it("ranks with the area under the curve", () => {
    const scores = (positive: boolean, ...values: number[]) => values.map((score) => ({ score, positive }));
    expect(auc([...scores(true, 0.8, 0.9), ...scores(false, 0.1, 0.2)])).toBe(1);
    expect(auc([...scores(true, 0.5), ...scores(false, 0.5)])).toBe(0.5);
    expect(auc(scores(true, 1))).toBeNull();
  });
});
