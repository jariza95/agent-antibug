/** The part of the shop a request belongs to; errors are tagged with it in Sentry. */
export type Module = "checkout" | "catalog" | "auth" | "other";

export function moduleOf(path: string): Module {
  if (/^\/(payments|orders)\b/.test(path)) return "checkout";
  if (/^\/products\b/.test(path)) return "catalog";
  if (/^\/(signup|login|me|password-reset)\b/.test(path)) return "auth";
  return "other";
}
