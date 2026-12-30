/** What GitHub tells about issues and Pull Requests (R14.1 and R14.6). */
import { verify } from "@octokit/webhooks-methods";
import { z } from "zod";
import type { IssueResolved } from "@antibug/core";

/** `X-Hub-Signature-256` over the exact bytes received, compared in constant time. */
export async function verifyGitHubSignature(secret: string, rawBody: Buffer, signature: unknown): Promise<boolean> {
  if (typeof signature !== "string" || !signature.startsWith("sha256=") || rawBody.length === 0) return false;
  return verify(secret, rawBody.toString("utf8"), signature);
}

const repository = z.object({ full_name: z.string(), default_branch: z.string() });

const IssueClosed = z.object({
  action: z.literal("closed"),
  repository,
  // Closed as not planned, or as a duplicate, is not a fix.
  issue: z.object({ number: z.int(), state_reason: z.literal("completed"), closed_at: z.iso.datetime({ offset: true }) }),
});

const PullRequestMerged = z.object({
  action: z.literal("closed"),
  repository,
  pull_request: z.object({
    number: z.int(),
    html_url: z.url(),
    title: z.string(),
    body: z.string().nullable(),
    merged: z.literal(true),
    merged_at: z.iso.datetime({ offset: true }),
    base: z.object({ ref: z.string() }),
  }),
});

/** GitHub's closing keywords, before `#1`, `owner/name#1` or the address of an issue. */
const CLOSING =
  /\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)\b:?[ \t]+(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/|([\w.-]+\/[\w.-]+)?#)(\d+)\b/gi;
const MAX_REFERENCES = 20;

/** The issues a text says it closes. A mere mention of an issue does not count. */
export function closedIssues(text: string, ownRepo: string): { repo: string; issue: number }[] {
  // Templates explain the keywords inside comments.
  const visible = text.replace(/<!--[\s\S]*?(-->|$)/g, " ");
  const found = new Map<string, { repo: string; issue: number }>();
  for (const match of visible.matchAll(CLOSING)) {
    const reference = { repo: match[1] ?? match[2] ?? ownRepo, issue: Number(match[3]) };
    found.set(`${reference.repo.toLowerCase()}#${reference.issue}`, reference);
  }
  return [...found.values()].slice(0, MAX_REFERENCES);
}

/** The issues an event resolves; none for every other event. */
export function resolvedIssues(event: unknown, payload: unknown): IssueResolved[] {
  if (event === "issues") {
    const parsed = IssueClosed.safeParse(payload);
    if (!parsed.success) return [];
    const { repository, issue } = parsed.data;
    return [{ repo: repository.full_name, issue: issue.number, closedAt: issue.closed_at }];
  }
  if (event === "pull_request") {
    const parsed = PullRequestMerged.safeParse(payload);
    if (!parsed.success) return [];
    const { repository, pull_request: pr } = parsed.data;
    // Merged into another branch, the fix is not released yet. GitHub closes issues the same way.
    if (pr.base.ref !== repository.default_branch) return [];
    const pullRequest = { repo: repository.full_name, number: pr.number, url: pr.html_url };
    return closedIssues(`${pr.title}\n${pr.body ?? ""}`, repository.full_name).map((reference) => ({
      ...reference,
      closedAt: pr.merged_at,
      pullRequest,
    }));
  }
  return [];
}
