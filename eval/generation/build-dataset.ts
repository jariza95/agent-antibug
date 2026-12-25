/**
 * Joins the slots (labels) with the written texts and writes `eval/dataset.jsonl` and the
 * review sheet `eval/review.csv`.
 *
 *   pnpm tsx eval/generation/build-dataset.ts
 *
 * Refuses to overwrite a dataset with rows already reviewed by a person.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { buildSlots } from "./build-slots";
import { SHOTS } from "./shots";

const dataset = new URL("../dataset.jsonl", import.meta.url);
const textsDir = new URL("./texts/", import.meta.url);

const lines = (url: URL) =>
  readFileSync(url, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "");

if (existsSync(dataset) && lines(dataset).some((l) => (JSON.parse(l) as { reviewed?: boolean }).reviewed)) {
  console.error("eval/dataset.jsonl has rows reviewed by hand: not overwriting it.");
  process.exit(1);
}

const texts = new Map<string, string>();
for (const name of readdirSync(textsDir).filter((f) => f.endsWith(".jsonl"))) {
  for (const line of lines(new URL(name, textsDir))) {
    const { id, text } = JSON.parse(line) as { id: string; text: string };
    texts.set(id, text.trim());
  }
}

const tags = new Map(SHOTS.flatMap((shot) => (shot.tag ? [[shot.id, shot.tag] as const] : [])));
// Labels corrected during review, overriding the ones from the slot.
const corrections = JSON.parse(readFileSync(new URL("./corrections.json", import.meta.url), "utf8")) as Record<string, object>;

const rows = buildSlots().map((slot) => {
  const text = texts.get(slot.id);
  if (!text) throw new Error(`Missing text for ${slot.id}`);
  const tag = tags.get(slot.id);
  return {
    id: slot.id,
    language: slot.language,
    text,
    images: slot.screenshot === null ? [] : [`images/${slot.id}.png`],
    labels: { ...slot.labels, ...corrections[slot.id] } as typeof slot.labels,
    split: slot.split,
    gold: slot.gold,
    reviewed: false,
    ...(tag ? { tags: [tag] } : {}),
  };
});
writeFileSync(dataset, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");

// Human review: the whole gold subset and a 10% sample of the rest.
const rest = rows.filter((r) => !r.gold);
const sample = rest.filter((_, i) => i % 10 === 3);
const cell = (value: unknown) => {
  let s = String(value);
  // Keeps a spreadsheet from reading the text as a formula.
  if (/^[=+\-@]/.test(s)) s = `'${s}`;
  return `"${s.replaceAll('"', '""')}"`;
};
// Optional local file with Spanish translations of texts in other languages, only for the reviewer.
const translationsFile = new URL("./review-translations.json", import.meta.url);
const translations = (existsSync(translationsFile) ? JSON.parse(readFileSync(translationsFile, "utf8")) : {}) as Record<string, string>;
// The reviewing agent's verdict. The ok and notes columns are left for a person.
const verdicts = { ok: "ok", wrong: "fixed", ambiguous: "unsure" } as const;
const agent = new Map(
  lines(new URL("./agent-review.jsonl", import.meta.url)).map((line) => {
    const { id, verdict, note } = JSON.parse(line) as { id: string; verdict: keyof typeof verdicts; note: string };
    return [id, [verdicts[verdict], note]] as const;
  }),
);
const header = ["id", "group", "text", "text_es", "image", "layer", "service", "severity", "complete", "blocked", "agent", "agent_note", "ok", "notes"];
const review = [...rows.filter((r) => r.gold).map((r) => ["gold", r] as const), ...sample.map((r) => ["sample", r] as const)].map(
  ([group, r]) =>
    [r.id, group, r.text, translations[r.id] ?? (r.language === "es" ? r.text : ""), r.images[0] ?? "", r.labels.layer, r.labels.service, r.labels.severity, r.labels.complete, r.labels.blocked, ...(agent.get(r.id) ?? ["", ""]), "", ""]
      .map(cell)
      .join(";"),
);
// The BOM makes Excel read accented characters as UTF-8. `;` separator: Excel splits it into columns under a Spanish regional setting.
const csv = "\uFEFF" + [header.join(";"), ...review].join("\r\n") + "\r\n";
const reviewFile = new URL("../review.csv", import.meta.url);
// Do not overwrite a sheet that a person has started marking (or that Excel has saved again).
if (existsSync(reviewFile) && readFileSync(reviewFile, "utf8") !== csv) {
  console.warn("eval/review.csv has changes: not overwriting it. Delete it to generate it again.");
} else {
  writeFileSync(reviewFile, csv);
}

console.log(`${rows.length} rows; to review: ${rows.length - rest.length} gold and ${sample.length} sampled`);
