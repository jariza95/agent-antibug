import { readFileSync } from "node:fs";
import { checkApproval, type SystemProfile } from "@antibug/core";

/** The worker must not consume any report without an approved profile (R13.6). */
export function requireApprovedProfile(path: string): SystemProfile {
  let source: string | null;
  try {
    source = readFileSync(path, "utf8");
  } catch {
    source = null;
  }
  const approval = checkApproval(source);
  if (approval.status === "approved") return approval.profile;
  throw new Error(`no approved profile at ${path}: ${approval.reason}. Run "agent-antibug profile approve".`);
}
