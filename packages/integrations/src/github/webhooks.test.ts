import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { closedIssues, resolvedIssues, verifyGitHubSignature } from "./webhooks";

const SECRET = "a-webhook-secret-of-24-characters";
const sign = (body: Buffer, secret = SECRET) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

const repository = { full_name: "demo/shop", default_branch: "main" };
const closed = { action: "closed", repository, issue: { number: 3, state_reason: "completed", closed_at: "2026-01-02T00:00:00Z" } };
const merged = {
  action: "closed",
  repository,
  pull_request: {
    number: 9,
    html_url: "https://github.com/demo/shop/pull/9",
    title: "Round the total once",
    body: "Fixes #3 and resolves: demo/api#4",
    merged: true,
    merged_at: "2026-01-02T00:00:00Z",
    base: { ref: "main" },
  },
};

describe("verifyGitHubSignature", () => {
  const body = Buffer.from('{"action":"closed","text":"añ"}');

  it("accepts only the signature of those bytes with the secret", async () => {
    expect(await verifyGitHubSignature(SECRET, body, sign(body))).toBe(true);
    expect(await verifyGitHubSignature(SECRET, body, sign(body, "another-secret-of-24-characters"))).toBe(false);
    expect(await verifyGitHubSignature(SECRET, Buffer.concat([body, Buffer.from(" ")]), sign(body))).toBe(false);
    for (const signature of [undefined, "", "sha256=", "sha1=abc", ["sha256=a"]]) {
      expect(await verifyGitHubSignature(SECRET, body, signature)).toBe(false);
    }
    expect(await verifyGitHubSignature(SECRET, Buffer.alloc(0), sign(Buffer.alloc(0)))).toBe(false);
  });
});

describe("resolvedIssues", () => {
  it("takes an issue closed as completed", () => {
    expect(resolvedIssues("issues", closed)).toEqual([{ repo: "demo/shop", issue: 3, closedAt: "2026-01-02T00:00:00Z" }]);
    expect(resolvedIssues("issues", { ...closed, issue: { ...closed.issue, state_reason: "not_planned" } })).toEqual([]);
    expect(resolvedIssues("issues", { ...closed, action: "reopened" })).toEqual([]);
  });

  it("takes the issues a Pull Request merged into the default branch closes", () => {
    const pullRequest = { repo: "demo/shop", number: 9, url: "https://github.com/demo/shop/pull/9" };
    expect(resolvedIssues("pull_request", merged)).toEqual([
      { repo: "demo/shop", issue: 3, closedAt: "2026-01-02T00:00:00Z", pullRequest },
      { repo: "demo/api", issue: 4, closedAt: "2026-01-02T00:00:00Z", pullRequest },
    ]);
    const pr = (changes: object) => resolvedIssues("pull_request", { ...merged, pull_request: { ...merged.pull_request, ...changes } });
    expect(pr({ merged: false, merged_at: null })).toEqual([]);
    expect(pr({ base: { ref: "develop" } })).toEqual([]);
    expect(pr({ body: null })).toEqual([]);
  });

  it("ignores other events and payloads that are not what they say", () => {
    expect(resolvedIssues("push", closed)).toEqual([]);
    expect(resolvedIssues("issues", merged)).toEqual([]);
    expect(resolvedIssues("issues", null)).toEqual([]);
  });
});

describe("closedIssues", () => {
  it("needs a closing keyword, not a mention or an explanation in a comment", () => {
    const issues = (text: string) => closedIssues(text, "demo/shop").map((r) => `${r.repo}#${r.issue}`);
    expect(issues("closes #1, Fixed https://github.com/demo/api/issues/2 and close #1")).toEqual(["demo/shop#1", "demo/api#2"]);
    expect(issues("Related to #1. See #2, prefixes #3, fixes the bug in #4")).toEqual([]);
    expect(issues("<!-- Write: Fixes #123 -->\nNothing to close <!-- fixes #5")).toEqual([]);
  });
});
