/**
 * Writes `eval/review-images.html`: each report with a screenshot, next to its text and labels.
 * Does not touch `review.csv`.
 *
 *   pnpm tsx eval/generation/review-images.ts
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { DatasetRow } from "../../packages/eval/src/dataset";

const rows = readFileSync(new URL("../dataset.jsonl", import.meta.url), "utf8")
  .split("\n")
  .filter((line) => line.trim() !== "")
  .map((line) => JSON.parse(line) as DatasetRow)
  .filter((row) => row.images.length > 0);

// Optional local file; see build-dataset.ts.
const translationsFile = new URL("./review-translations.json", import.meta.url);
const translations = (existsSync(translationsFile) ? JSON.parse(readFileSync(translationsFile, "utf8")) : {}) as Record<string, string>;

const escape = (value: unknown) =>
  String(value).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

const cards = rows.map((row) => {
  const labels = (["layer", "service", "severity", "complete", "blocked"] as const)
    .map((key) => `<tr><th>${key}</th><td>${escape(row.labels[key])}</td></tr>`)
    .join("");
  const images = row.images
    .map((src) => `<a href="${escape(src)}" target="_blank"><img src="${escape(src)}" alt="${escape(row.id)}"></a>`)
    .join("");
  return `<article><div><h2>${escape(row.id)}</h2><p>${escape(translations[row.id] ?? row.text)}</p>${translations[row.id] ? `<p><small>Original: ${escape(row.text)}</small></p>` : ""}<table>${labels}</table></div>${images}</article>`;
});

writeFileSync(
  new URL("../review-images.html", import.meta.url),
  `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Reports with screenshots</title>
<style>
body { font-family: system-ui, sans-serif; background: #eef0f3; margin: 24px; }
article { display: grid; grid-template-columns: 1fr 520px; gap: 16px; background: #fff; padding: 16px; margin-bottom: 16px; border-radius: 8px; }
p { white-space: pre-wrap; }
img { width: 100%; border: 1px solid #ccc; }
th { text-align: left; padding-right: 12px; }
</style></head><body>
<h1>${rows.length} reports with screenshots</h1>
<p>Look up each id in review.csv and mark the result there. Click an image to see it full size.</p>
${cards.join("\n")}
</body></html>
`,
);
console.log(`${rows.length} reports in eval/review-images.html`);
