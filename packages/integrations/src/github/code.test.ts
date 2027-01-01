import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { GitHubCodeHost, type DraftPullRequest } from "./code";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
});

type Reply = [status: number, body: unknown];

function github(overrides: Record<string, Reply> = {}) {
  const calls: { method: string; path: string; body: Record<string, unknown> | undefined }[] = [];
  const routes: Record<string, Reply> = {
    "GET /repos/demo/shop/installation": [200, { id: 7 }],
    "POST /app/installations/7/access_tokens": [201, { token: "t", expires_at: "2099-01-01T00:00:00Z" }],
    "GET /repos/demo/shop/pulls": [200, []],
    "GET /repos/demo/shop/git/commits/base": [200, { tree: { sha: "basetree" } }],
    "POST /repos/demo/shop/git/trees": [201, { sha: "newtree" }],
    "POST /repos/demo/shop/git/commits": [201, { sha: "newcommit" }],
    "POST /repos/demo/shop/git/refs": [201, {}],
    "POST /repos/demo/shop/pulls": [201, { number: 9, html_url: "https://github.com/demo/shop/pull/9" }],
    ...overrides,
  };
  const fetchFake = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    calls.push({ method, path: url.pathname, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    const [status, body] = routes[`${method} ${url.pathname}`] ?? [404, { message: "Not Found" }];
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { calls, code: new GitHubCodeHost({ appId: "1", privateKey, fetch: fetchFake }) };
}

const pull: DraftPullRequest = {
  repo: "demo/shop",
  baseBranch: "main",
  baseSha: "base",
  branch: "antibug/fix-1",
  title: "fix: total",
  body: "Fixes #3",
  files: [{ path: "a.ts", content: "a" }],
};

describe("GitHubCodeHost", () => {
  it("commits the files on a new branch and opens a draft", async () => {
    const { code, calls } = github();
    expect(await code.openDraftPullRequest(pull)).toEqual({ number: 9, url: "https://github.com/demo/shop/pull/9" });
    const sent = (path: string) => calls.find((c) => c.method === "POST" && c.path.endsWith(path))!.body;
    expect(sent("/git/trees")).toEqual({ base_tree: "basetree", tree: [{ path: "a.ts", mode: "100644", type: "blob", content: "a" }] });
    expect(sent("/git/commits")).toMatchObject({ parents: ["base"], tree: "newtree" });
    expect(sent("/git/refs")).toEqual({ ref: "refs/heads/antibug/fix-1", sha: "newcommit" });
    expect(sent("/pulls")).toMatchObject({ draft: true, base: "main", head: "antibug/fix-1" });
  });

  it("never writes to another branch than its own", async () => {
    const { code, calls } = github();
    for (const branch of ["main", "release", "antibug/main"]) {
      const baseBranch = branch === "antibug/main" ? "antibug/main" : "main";
      await expect(code.openDraftPullRequest({ ...pull, branch, baseBranch })).rejects.toThrow("refusing");
    }
    expect(calls).toEqual([]);
  });

  it("returns the Pull Request already opened", async () => {
    const { code, calls } = github({ "GET /repos/demo/shop/pulls": [200, [{ number: 4, html_url: "u" }]] });
    expect(await code.openDraftPullRequest(pull)).toEqual({ number: 4, url: "u" });
    expect(calls.some((c) => c.path.includes("/git/"))).toBe(false);
  });
});
