/**
 * Read-only access to the repository being analyzed. Nothing outside the given path is read
 * (R13.8): symbolic links are not followed, and no code from the repository is executed.
 */
import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

const SKIPPED_DIRS = new Set([
  ".git",
  ".venv",
  "__pycache__",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "target",
  "vendor",
  "venv",
]);
const MAX_FILE_BYTES = 1_000_000;
const MAX_FILES = 20_000;

/** Relative paths with `/`, sorted. */
export async function listFiles(repoRoot: string): Promise<string[]> {
  const files: string[] = [];
  const pending = [""];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    for (const entry of await readdir(join(repoRoot, dir), { withFileTypes: true })) {
      const path = `${dir}${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) pending.push(`${path}/`);
      } else if (entry.isFile()) {
        files.push(path);
        if (files.length > MAX_FILES) throw new Error(`more than ${MAX_FILES} files; point to a smaller path`);
      }
    }
  }
  return files.sort();
}

export async function findFiles(repoRoot: string, pattern: RegExp): Promise<string[]> {
  return (await listFiles(repoRoot)).filter((path) => pattern.test(path));
}

/** Text of a file returned by `listFiles`, or `null` if it is too big or not a regular file. */
export async function readText(repoRoot: string, path: string): Promise<string | null> {
  const full = join(repoRoot, path);
  const info = await lstat(full).catch(() => null);
  if (!info?.isFile() || info.size > MAX_FILE_BYTES) return null;
  return (await readFile(full, "utf8")).replace(/^\uFEFF/, "");
}

export const dirOf = (path: string): string => path.slice(0, path.lastIndexOf("/") + 1);

export const baseName = (dir: string): string => dir.replace(/\/$/, "").split("/").pop() ?? "";

export function kebab(name: string): string {
  return name
    .replace(/^@[^/]+\//, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** 1-based line of the first match, or 1. */
export function lineOf(text: string, pattern: RegExp | string): number {
  const index = text.split("\n").findIndex((line) => (typeof pattern === "string" ? line.includes(pattern) : pattern.test(line)));
  return index + 1 || 1;
}
