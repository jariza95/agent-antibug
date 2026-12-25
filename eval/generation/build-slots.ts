/**
 * Deterministically generates the slot for each report (language, labels and style) and
 * splits the slots into batches for an LLM to write the texts.
 *
 *   pnpm tsx eval/generation/build-slots.ts
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SCENARIOS, UNKNOWN_BRIEFS, type Scenario } from "./scenarios";
import { SHOTS } from "./shots";

export const LANGUAGE_TARGETS = { es: 630, en: 315, pt: 55, fr: 50 } as const;
type Language = keyof typeof LANGUAGE_TARGETS;

const UNKNOWN_COUNT = 80;
const GOLD_COUNT = 130;
const BATCH_SIZE = 105;

const STYLES = [
  "short chat message, casual, lowercase, maybe a typo",
  "one or two sentences, neutral",
  "detailed, with numbered steps and what was expected vs what happened",
  "email with greeting and signature (invented first name)",
  "frustrated and emphatic",
  "written by a support agent relaying what a customer said",
  "technical user quoting status codes or console output",
  "rambling, mixes irrelevant context with the problem",
  "polite question asking whether this is known",
  "written from a phone, abbreviations",
];
const DEVICES = ["Chrome on Windows", "Safari on iPhone", "Firefox on Linux", "Chrome on Android", "Edge", "Safari on Mac", null, null, null, null];

export interface Slot {
  id: string;
  language: Language;
  scenario: string;
  brief: string;
  complete: boolean;
  blocked: boolean;
  style: string;
  device: string | null;
  screenshot: string | null;
  labels: {
    layer: string;
    service: string;
    severity: string;
    complete: boolean;
    blocked: boolean;
    dup_group: string;
  };
  split: "calibration" | "eval";
  gold: boolean;
}

/** mulberry32 PRNG: the same seed always produces the same slots. */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(items: T[], rnd: () => number): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [items[i], items[j]] = [items[j] as T, items[i] as T];
  }
  return items;
}

function pick<T>(items: readonly T[], rnd: () => number): T {
  return items[Math.floor(rnd() * items.length)] as T;
}

/** A whole `dup_group` goes to calibration or evaluation, alternating within each layer. */
function assignSplits(): Map<string, "calibration" | "eval"> {
  const seen = new Map<string, number>();
  const splits = new Map<string, "calibration" | "eval">();
  for (const scenario of SCENARIOS) {
    const n = seen.get(scenario.layer) ?? 0;
    seen.set(scenario.layer, n + 1);
    splits.set(scenario.key, n % 2 === 0 ? "eval" : "calibration");
  }
  return splits;
}

export function buildSlots(seed = 42): Slot[] {
  const rnd = random(seed);
  const total = Object.values(LANGUAGE_TARGETS).reduce((a, b) => a + b, 0);
  const splits = assignSplits();
  const byKey = new Map<string, Scenario>(SCENARIOS.map((sc) => [sc.key, sc]));

  // Reports are distributed across scenarios in proportion to their weight.
  const weightSum = SCENARIOS.reduce((a, sc) => a + sc.weight, 0);
  const known = total - UNKNOWN_COUNT;
  const plan: (string | null)[] = [];
  for (const sc of SCENARIOS) {
    const n = Math.floor((known * sc.weight) / weightSum);
    for (let i = 0; i < n; i++) plan.push(sc.key);
  }
  for (let i = 0; plan.length < known; i++) plan.push((SCENARIOS[i % SCENARIOS.length] as Scenario).key);
  for (let i = 0; i < UNKNOWN_COUNT; i++) plan.push(null);

  // Screenshots take up reports already planned for their scenario.
  for (const shot of SHOTS) {
    const at = plan.indexOf(shot.scenario);
    if (at === -1) throw new Error(`No free reports for screenshot ${shot.id} (${shot.scenario})`);
    plan.splice(at, 1);
  }
  shuffle(plan, rnd);

  const shotIds = new Set(SHOTS.map((shot) => shot.id));
  const free: { id: string; language: Language }[] = [];
  for (const [language, count] of Object.entries(LANGUAGE_TARGETS) as [Language, number][]) {
    for (let i = 1; i <= count; i++) {
      const id = `${language}-${String(i).padStart(3, "0")}`;
      if (!shotIds.has(id)) free.push({ id, language });
    }
  }
  shuffle(free, rnd);
  if (free.length !== plan.length) throw new Error("The plan and the free ids do not match");

  const make = (
    id: string,
    language: Language,
    key: string | null,
    shot: (typeof SHOTS)[number] | null,
  ): Slot => {
    const sc = key === null ? null : (byKey.get(key) as Scenario);
    const complete = sc === null ? false : shot !== null || rnd() < 0.7;
    const blocked = sc === null ? false : rnd() < sc.blockedRate;
    const dupGroup = sc === null ? `unknown-${id}` : sc.key;
    return {
      id,
      language,
      scenario: sc?.key ?? "unknown",
      brief: sc === null ? pick(UNKNOWN_BRIEFS, rnd) : sc.brief,
      complete,
      blocked,
      style: pick(STYLES, rnd),
      device: pick(DEVICES, rnd),
      screenshot: shot?.shows ?? null,
      labels: {
        layer: sc?.layer ?? "unknown",
        service: sc?.service ?? "unknown",
        severity: sc?.severity ?? "minor",
        complete,
        blocked,
        dup_group: dupGroup,
      },
      split: sc === null ? (rnd() < 0.5 ? "calibration" : "eval") : (splits.get(sc.key) as Slot["split"]),
      gold: false,
    };
  };

  const slots = free.map((f, i) => make(f.id, f.language, plan[i] ?? null, null));
  for (const shot of SHOTS) {
    const language = shot.id.slice(0, 2) as Language;
    slots.push(make(shot.id, language, shot.scenario, shot));
  }

  // `gold` reference set: all screenshots, with the rest picked at random.
  const order = shuffle(slots.filter((slot) => slot.screenshot === null), rnd);
  for (const slot of slots) if (slot.screenshot !== null) slot.gold = true;
  for (const slot of order.slice(0, GOLD_COUNT - SHOTS.length)) slot.gold = true;

  return slots.sort((a, b) => a.id.localeCompare(b.id));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const slots = buildSlots();
  const out = new URL("./batches/", import.meta.url);
  mkdirSync(out, { recursive: true });
  // Shuffled so that each batch mixes scenarios and languages.
  const mixed = shuffle([...slots], random(7));
  let batch = 0;
  for (let i = 0; i < mixed.length; i += BATCH_SIZE) {
    batch++;
    const lines = mixed.slice(i, i + BATCH_SIZE).map(({ id, language, brief, complete, blocked, style, device, screenshot, scenario }) =>
      JSON.stringify({ id, language, scenario, brief, complete, blocked, style, device, ...(screenshot ? { screenshot } : {}) }),
    );
    writeFileSync(new URL(`batch-${String(batch).padStart(2, "0")}.jsonl`, out), lines.join("\n") + "\n");
  }
  console.log(`${slots.length} slots in ${batch} batches`);
}
