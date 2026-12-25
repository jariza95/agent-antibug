/**
 * Generates `docs/system-profile.schema.json` for editor autocompletion.
 *
 *   pnpm schema:profile
 *
 * The JSON Schema covers types and ranges. Cross-field rules (cycles, references, cutoffs and
 * frustration weight) are only checked by `agent-antibug profile validate`.
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { SystemProfileSchema } from "../packages/core/src/profile/schema";

export function profileJsonSchema(): string {
  const schema = z.toJSONSchema(SystemProfileSchema, { io: "input" });
  return `${JSON.stringify({ title: "Agent Antibug system profile", ...schema }, null, 2)}\n`;
}

export const SCHEMA_FILE = new URL("../docs/system-profile.schema.json", import.meta.url);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(SCHEMA_FILE, profileJsonSchema());
  console.log("docs/system-profile.schema.json updated");
}
