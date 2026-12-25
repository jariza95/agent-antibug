import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { checkApproval, type ApprovalCheck } from "@antibug/core";

/** `ANTIBUG_PROFILE`, or `system-profile.yaml` in the folder where the server was started. */
export function profilePathFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env["INIT_CWD"] ?? process.cwd(), env["ANTIBUG_PROFILE"] || "system-profile.yaml");
}

/** Reads the file on every call, so that approving a profile takes effect without a restart. */
export function readApproval(path: string): ApprovalCheck {
  let source: string | null;
  try {
    source = readFileSync(path, "utf8");
  } catch {
    source = null;
  }
  return checkApproval(source);
}
