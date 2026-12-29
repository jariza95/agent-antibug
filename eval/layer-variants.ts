/**
 * Compares wordings of the layer question on the calibration split, so that the evaluation
 * split stays untouched for measuring. Sends the original text to the Decider only.
 *
 *   pnpm tsx eval/layer-variants.ts [--size 100]
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { parseProfile } from "../packages/core/src/index";
import { createDecisionEngine, triageQuestions, type Question } from "../packages/decider/src/index";
import type { DatasetRow } from "../packages/eval/src/dataset";

/** Descriptions are about layers in general, never about demo-shop or the dataset's cases. */
const DETAILED: Record<string, string> = {
  frontend:
    "Code running in the user's browser or app: something is displayed or calculated wrongly on screen, a control does nothing, state is lost, or it fails only on some browsers or devices",
  backend:
    "Server-side application code: a request is rejected or answered with an error, a business rule is applied wrongly, or something the server should do after a request never happens",
  database:
    "The data store itself: stored data is missing, wrong or garbled, queries are very slow or time out, or the database refuses connections or writes",
  architecture:
    "Several parts of the system disagree or interfere: things happen twice, concurrent actions conflict, or one part shows a state that another part contradicts",
  infrastructure:
    "What the application runs on or depends on: an external provider, a message queue, the network, certificates, a deployment or maintenance",
  server_outage: "The whole site or API cannot be reached: every page or action fails",
  unknown: "The report does not say enough to tell what fails",
};

const size = Number(process.argv[process.argv.indexOf("--size") + 1]) || 100;
const at = (path: string) => new URL(path, import.meta.url);

const parsed = parseProfile(readFileSync(at("../examples/demo-shop/system-profile.yaml"), "utf8"));
if (!parsed.ok) throw new Error("the demo profile must be valid");
const current = triageQuestions(parsed.profile).layer;
if (current.type !== "choice") throw new Error("the layer question must be a choice");

const variants: Record<string, Question> = {
  current,
  detailed: { ...current, criteria: DETAILED },
  rootCause: {
    type: "choice",
    instructions:
      "In which layer is the root cause of the problem described in user_report? Think about what has to be fixed, which may not be where the symptom is seen.",
    criteria: DETAILED,
  },
};

function sample(rows: DatasetRow[]): DatasetRow[] {
  let state = 7;
  const random = () => (state = (state * 48271) % 2147483647) / 2147483647;
  return rows
    .filter((r) => r.split === "calibration" && r.images.length === 0)
    .map((row) => ({ row, key: random() }))
    .sort((a, b) => a.key - b.key)
    .slice(0, size)
    .map(({ row }) => row);
}

interface Result {
  id: string;
  label: string;
  answers: Record<string, string>;
}

const read = <T>(url: URL): T[] =>
  readFileSync(url, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as T);

mkdirSync(at("./results/"), { recursive: true });
const output = at(`./results/layer-variants-${size}.jsonl`);
const done = new Map((existsSync(output) ? read<Result>(output) : []).map((r) => [r.id, r]));
const rows = sample(read<DatasetRow>(at("./dataset.jsonl")));
const engine = createDecisionEngine();

for (const row of rows) {
  if (done.has(row.id)) continue;
  const { answers } = await engine.evaluate({
    state: { system: parsed.profile.project.description, user_report: { symptom: row.text } },
    questions: variants,
  });
  const result: Result = {
    id: row.id,
    label: row.labels.layer,
    answers: Object.fromEntries(Object.entries(answers).map(([name, a]) => [name, a.type === "choice" ? a.choice : ""])),
  };
  done.set(row.id, result);
  appendFileSync(output, `${JSON.stringify(result)}\n`);
}

const results = rows.flatMap((row) => done.get(row.id) ?? []);
const layers = [...new Set(results.map((r) => r.label))].sort();
const hits = (name: string, subset: Result[]) => `${subset.filter((r) => r.answers[name] === r.label).length}/${subset.length}`;
console.log(`Layer question, ${results.length} calibration reports\n`);
console.log(`| Layer | ${Object.keys(variants).join(" | ")} |`);
console.log(`|---|${Object.keys(variants).map(() => "---").join("|")}|`);
for (const layer of layers) {
  const subset = results.filter((r) => r.label === layer);
  console.log(`| ${layer} | ${Object.keys(variants).map((name) => hits(name, subset)).join(" | ")} |`);
}
console.log(`| **total** | ${Object.keys(variants).map((name) => hits(name, results)).join(" | ")} |`);
