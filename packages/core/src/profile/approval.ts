import { createHash } from "node:crypto";
import { readProfileDocument, validateDocument, type ProfileError } from "./parse";
import type { SystemProfile } from "./schema";

/** JSON with sorted keys, so that key order, comments and layout do not change the hash. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Hash of the profile as written, without the `approved` block. */
export function profileHash(data: unknown): string {
  const { approved: _approved, ...content } = data as Record<string, unknown>;
  return `sha256:${createHash("sha256").update(canonical(content)).digest("hex")}`;
}

export type ApprovalCheck =
  | { status: "approved"; profile: SystemProfile }
  | { status: "not_approved"; reason: "not found" | "not approved" | "invalid" | "modified after approval" };

/** Tells whether reports may be processed with this profile (R13.6). `null`: there is no file. */
export function checkApproval(source: string | null): ApprovalCheck {
  if (source === null) return { status: "not_approved", reason: "not found" };
  const read = readProfileDocument(source);
  if ("errors" in read) return { status: "not_approved", reason: "invalid" };
  const result = validateDocument(read);
  if (!result.ok) return { status: "not_approved", reason: "invalid" };
  const { approved } = result.profile;
  if (!approved) return { status: "not_approved", reason: "not approved" };
  if (approved.hash !== profileHash(read.data)) {
    return { status: "not_approved", reason: "modified after approval" };
  }
  return { status: "approved", profile: result.profile };
}

export type ApprovalResult = { ok: true; yaml: string; profile: SystemProfile } | { ok: false; errors: ProfileError[] };

const HEADER = " Approved profile. After editing it, approve it again with `agent-antibug profile approve`.";

/** Validates a profile or draft and returns its approved version (design.md §5.2). */
export function approveProfile(source: string, approval: { by: string; at: string }): ApprovalResult {
  const read = readProfileDocument(source);
  if ("errors" in read) return { ok: false, errors: read.errors };
  const result = validateDocument(read);
  if (!result.ok) return result;

  const approved = { ...approval, hash: profileHash(read.data) };
  read.doc.set("approved", read.doc.createNode(approved));
  read.doc.commentBefore = HEADER;
  // The draft header is attached to the first key when there is a blank line after it.
  const first = (read.doc.contents as { items?: { key: { commentBefore?: string | null } }[] }).items?.[0];
  if (first) first.key.commentBefore = null;
  return { ok: true, yaml: read.doc.toString({ lineWidth: 0 }), profile: { ...result.profile, approved } };
}
