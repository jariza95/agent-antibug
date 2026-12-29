/**
 * Validates the dataset and checks that the images exist.
 *
 *   pnpm eval:validate [path/dataset.jsonl]
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { validateDataset, type DatasetRow } from "../packages/eval/src/dataset";

const file = pathToFileURL(resolve(process.argv[2] ?? "eval/dataset.jsonl"));
const { rows, errors } = validateDataset(file);

const tally = (key: (row: DatasetRow) => string) =>
  rows.reduce<Record<string, number>>((acc, row) => ((acc[key(row)] = (acc[key(row)] ?? 0) + 1), acc), {});

console.log(`${rows.length} reports`);
console.log("language", tally((r) => r.language));
console.log("layer", tally((r) => r.labels.layer));
console.log("split", tally((r) => r.split));
const gold = rows.filter((r) => r.gold);
console.log(`gold ${gold.length} (reviewed by hand: ${gold.filter((r) => r.reviewed).length})`);
console.log(`with screenshots ${rows.filter((r) => r.images.length > 0).length}`);

if (errors.length > 0) {
  console.error(`\n${errors.length} errors:`);
  for (const error of errors.slice(0, 50)) console.error(`- ${error}`);
  process.exit(1);
}
console.log("Dataset is valid");
