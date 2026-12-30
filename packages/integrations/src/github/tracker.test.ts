import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { IssueContent } from "@antibug/core";
import { createIssueTracker, GitHubIssueTracker, RateLimitedError } from "./tracker";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
});

const issue: IssueContent = {
  repo: "demo/shop",
  title: "Paying fails",
  body: "<!-- antibug:incident:1 -->\nbody",
  labels: ["antibug", "priority:P1"],
  assignees: ["ana"],
  marker: "<!-- antibug:incident:1 -->",
};

interface Call {
  method: string;
  path: string;
  body: unknown;
  auth: string;
}

type Reply = [status: number, body: unknown, headers?: Record<string, string>];

/** GitHub's REST API, as far as the tracker uses it. */
function github(overrides: Record<string, Reply> = {}) {
  const calls: Call[] = [];
  const routes: Record<string, Reply> = {
    "GET /repos/demo/shop/installation": [200, { id: 7 }],
    "POST /app/installations/7/access_tokens": [201, { token: "installation-token", expires_at: "2099-01-01T00:00:00Z" }],
    "GET /repos/demo/shop/issues": [200, []],
    "POST /repos/demo/shop/labels": [201, {}],
    "POST /repos/demo/shop/issues": [201, { number: 42, html_url: "https://github.com/demo/shop/issues/42" }],
    ...overrides,
  };
  const fetchFake = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    calls.push({
      method,
      path: url.pathname,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      auth: headers.get("authorization") ?? "",
    });
    const [status, body, extra] = routes[`${method} ${url.pathname}`] ?? [404, { message: "Not Found" }];
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...extra } });
  }) as typeof fetch;
  return { calls, tracker: new GitHubIssueTracker({ appId: "1", privateKey, fetch: fetchFake }) };
}

describe("GitHubIssueTracker", () => {
  it("creates the labels and the issue as the installation of the repository", async () => {
    const { tracker, calls } = github();
    expect(await tracker.upsertIssue(issue)).toEqual({ repo: "demo/shop", number: 42, url: "https://github.com/demo/shop/issues/42" });
    const created = calls.find((c) => c.method === "POST" && c.path === "/repos/demo/shop/issues")!;
    expect(created.body).toEqual({ title: issue.title, body: issue.body, labels: issue.labels, assignees: ["ana"] });
    expect(created.auth).toBe("token installation-token");
    // The app authenticates itself with a signed token to find its installation.
    expect(calls[0]!.auth).toMatch(/^bearer ey/i);
    expect(calls.filter((c) => c.path.endsWith("/labels")).map((c) => (c.body as { name: string }).name)).toEqual(issue.labels);
  });

  it("returns the issue already opened for the incident instead of a second one", async () => {
    const { tracker, calls } = github({
      "GET /repos/demo/shop/issues": [200, [{ number: 9, html_url: "u", body: `text ${issue.marker}` }]],
    });
    expect(await tracker.upsertIssue(issue)).toMatchObject({ number: 9 });
    expect(calls.some((c) => c.method === "POST" && c.path.startsWith("/repos/"))).toBe(false);
  });

  it("goes on when a label already exists", async () => {
    const { tracker } = github({ "POST /repos/demo/shop/labels": [422, { message: "Validation Failed" }] });
    expect(await tracker.upsertIssue(issue)).toMatchObject({ number: 42 });
  });

  it.each<[string, Reply, number]>([
    ["retry-after", [403, { message: "secondary rate limit" }, { "retry-after": "30" }], 30_000],
    ["a bare 429", [429, { message: "slow down" }], 60_000],
  ])("says how long to wait with %s", async (_name, reply, wait) => {
    const { tracker } = github({ "POST /repos/demo/shop/issues": reply });
    const error = await tracker.upsertIssue(issue).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RateLimitedError);
    expect((error as RateLimitedError).retryAfterMs).toBe(wait);
  });

  it("waits until the quota resets", async () => {
    const reset = String(Math.floor(Date.now() / 1000) + 100);
    const { tracker } = github({
      "GET /repos/demo/shop/installation": [403, {}, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset }],
    });
    const error = (await tracker.upsertIssue(issue).catch((e: unknown) => e)) as RateLimitedError;
    expect(error.retryAfterMs).toBeGreaterThan(90_000);
  });

  it.each([403, 404, 500])("fails on any other %i", async (status) => {
    const { tracker } = github({ "POST /repos/demo/shop/issues": [status, { message: "no" }] });
    const error = await tracker.upsertIssue(issue).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(RateLimitedError);
    expect(error).toMatchObject({ status });
  });

  const comment = { marker: "<!-- antibug:report:r2 -->", body: "<!-- antibug:report:r2 -->\nAnother report", labels: ["priority:P0"] };
  const updateRoutes: Record<string, Reply> = {
    "GET /repos/demo/shop/issues/42/comments": [200, []],
    "POST /repos/demo/shop/issues/42/comments": [201, {}],
    "GET /repos/demo/shop/issues/42/labels": [200, [{ name: "antibug" }, { name: "priority:P2" }, { name: "wontfix" }]],
    "PUT /repos/demo/shop/issues/42/labels": [200, []],
  };

  it("comments and replaces the priority label, keeping what people added", async () => {
    const { tracker, calls } = github(updateRoutes);
    await tracker.updateIssue({ repo: "demo/shop", number: 42 }, comment);
    const sent = (method: string, path: string) => calls.find((c) => c.method === method && c.path.endsWith(path))?.body;
    expect(sent("POST", "/issues/42/comments")).toEqual({ body: comment.body });
    expect(sent("PUT", "/issues/42/labels")).toEqual({ labels: ["antibug", "wontfix", "priority:P0"] });
  });

  it("does not comment twice, nor touch labels that are right", async () => {
    const { tracker, calls } = github({
      ...updateRoutes,
      "GET /repos/demo/shop/issues/42/comments": [200, [{ body: comment.body }]],
      "GET /repos/demo/shop/issues/42/labels": [200, [{ name: "priority:P0" }]],
    });
    await tracker.updateIssue({ repo: "demo/shop", number: 42 }, comment);
    expect(calls.filter((c) => (c.method === "POST" && c.path.startsWith("/repos/")) || c.method === "PUT")).toEqual([]);
  });

  it("opens the issue again when the problem came back", async () => {
    const { tracker, calls } = github({ ...updateRoutes, "PATCH /repos/demo/shop/issues/42": [200, {}] });
    await tracker.updateIssue({ repo: "demo/shop", number: 42 }, { ...comment, reopen: true });
    expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ state: "open" });
  });

  const fix = { repo: "demo/shop", number: 8, url: "https://github.com/demo/shop/pull/8" };

  it("reads what people wrote about the fix, leaving bots out", async () => {
    const { tracker } = github({
      "GET /repos/demo/shop/issues/42/comments": [
        200,
        [
          { body: "Antibug says", user: { type: "Bot" } },
          { body: "Reload the page meanwhile", user: { type: "User" } },
        ],
      ],
      "GET /repos/demo/shop/pulls/8": [200, { title: "Round once", body: null }],
    });
    expect(await tracker.readResolution({ repo: "demo/shop", number: 42 }, [fix])).toEqual({
      pullRequests: [{ title: "Round once", body: "" }],
      comments: ["Reload the page meanwhile"],
    });
  });

  it("does without the Pull Request if it may not read it", async () => {
    const { tracker } = github({
      "GET /repos/demo/shop/issues/42/comments": [200, []],
      "GET /repos/demo/shop/pulls/8": [403, { message: "Resource not accessible by integration" }],
    });
    expect(await tracker.readResolution({ repo: "demo/shop", number: 42 }, [fix])).toEqual({ pullRequests: [], comments: [] });
  });

  it("is optional, but needs both settings", () => {
    expect(createIssueTracker({})).toBeNull();
    expect(() => createIssueTracker({ GITHUB_APP_ID: "1" })).toThrow(/both/);
    expect(createIssueTracker({ GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: privateKey.replace(/\n/g, "\\n") })).not.toBeNull();
  });
});
