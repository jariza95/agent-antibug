import { resolve } from "node:path";
import type { ProfileError } from "@antibug/core";

/** Relative paths are resolved from where the user ran the command, also through `pnpm`. */
export function resolveFile(path: string): string {
  return resolve(process.env["INIT_CWD"] ?? process.cwd(), path);
}

export function formatErrors(file: string, errors: readonly ProfileError[]): string {
  const lines = errors.map((e) => `${file}:${e.line}:${e.column}  ${e.path ? `${e.path}: ` : ""}${e.message}`);
  const count = errors.length === 1 ? "1 error" : `${errors.length} errors`;
  return `${lines.join("\n")}\n${count} in the profile`;
}
