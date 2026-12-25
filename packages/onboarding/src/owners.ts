import type { Fact, OwnerRule } from "./types";

/** Whether a `CODEOWNERS` pattern covers a directory (ending in `/`). Supports the common syntax. */
export function matchesDir(pattern: string, dir: string): boolean {
  if (pattern === "*" || pattern === "**") return true;
  const anchored = pattern.startsWith("/") || pattern.slice(0, -1).includes("/");
  const body = pattern.replace(/^\//, "").replace(/\/?(\*\*)?$/, "");
  const source = body
    .split(/(\*\*|\*)/)
    .map((part) => (part === "**" ? ".*" : part === "*" ? "[^/]*" : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`${anchored ? "^" : "(^|/)"}${source}/`).test(dir);
}

/**
 * Owners of a service directory. Rules for folders inside it are more specific and win;
 * otherwise the last matching rule applies, as on GitHub.
 */
export function ownersFor(rules: readonly OwnerRule[], dir: string): Fact<string[]> | undefined {
  const inside = dir
    ? rules.filter((rule) => rule.pattern.replace(/^\//, "").startsWith(dir) && rule.pattern.replace(/^\//, "") !== dir)
    : [];
  if (inside.length > 0) {
    const owners = [...new Set(inside.flatMap((rule) => rule.owners))];
    return { value: owners, source: inside.map((rule) => rule.source).join(", "), confidence: 0.7 };
  }
  const match = rules.findLast((rule) => matchesDir(rule.pattern, dir));
  if (!match) return undefined;
  // A catch-all rule says little about who owns this particular service.
  return { value: match.owners, source: match.source, confidence: match.pattern === "*" ? 0.3 : 0.9 };
}
