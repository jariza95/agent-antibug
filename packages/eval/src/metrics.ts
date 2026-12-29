/** Accuracy, calibration and thresholds (R16.1 and R16.3). Pure functions. */

export interface Item {
  correct: boolean;
  /** What the profile compares with its thresholds. */
  confidence: number;
  /** Probability given to the predicted answer: what calibration is measured on. */
  probability: number;
}

export interface CurvePoint {
  threshold: number;
  /** Share of the items at or above the threshold. */
  coverage: number;
  /** Share of those that are right; `null` if there are none. */
  precision: number | null;
  count: number;
}

export const ECE_BINS = 10;
export const CURVE_THRESHOLDS = [0, 0.5, 0.6, 0.7, 0.8, 0.85, 0.9, 0.95];
/** A threshold supported by fewer answers than this says little. */
export const MIN_SUPPORT = 30;

export function accuracy(items: readonly Item[]): number | null {
  return items.length === 0 ? null : items.filter((i) => i.correct).length / items.length;
}

/** Expected calibration error: how far the probabilities are from the share of right answers. */
export function ece(items: readonly Item[], bins = ECE_BINS): number | null {
  if (items.length === 0) return null;
  const sums = Array.from({ length: bins }, () => ({ probability: 0, correct: 0 }));
  for (const item of items) {
    const bin = sums[Math.min(bins - 1, Math.floor(item.probability * bins))]!;
    bin.probability += item.probability;
    bin.correct += item.correct ? 1 : 0;
  }
  // Each bin weighs by its size, so the size cancels out with its averages.
  return sums.reduce((total, bin) => total + Math.abs(bin.correct - bin.probability), 0) / items.length;
}

export function curve(items: readonly Item[], thresholds: readonly number[] = CURVE_THRESHOLDS): CurvePoint[] {
  return thresholds.map((threshold) => {
    const above = items.filter((i) => i.confidence >= threshold);
    return {
      threshold,
      coverage: items.length === 0 ? 0 : above.length / items.length,
      precision: accuracy(above),
      count: above.length,
    };
  });
}

/**
 * The lowest threshold, with two decimals, whose answers reach the target precision with enough
 * support, or `null` if none does.
 */
export function suggestThreshold(items: readonly Item[], target: number, minSupport = MIN_SUPPORT): CurvePoint | null {
  const candidates = Array.from({ length: 101 }, (_, i) => i / 100);
  return (
    curve(items, candidates).find((p) => p.count >= minSupport && p.precision !== null && p.precision >= target) ?? null
  );
}

/** Chance that a positive case scores above a negative one: 1 is perfect, 0.5 is chance. */
export function auc(scores: readonly { score: number; positive: boolean }[]): number | null {
  const positive = scores.filter((s) => s.positive);
  const negative = scores.filter((s) => !s.positive);
  if (positive.length === 0 || negative.length === 0) return null;
  let wins = 0;
  for (const p of positive) for (const n of negative) wins += p.score > n.score ? 1 : p.score === n.score ? 0.5 : 0;
  return wins / (positive.length * negative.length);
}
