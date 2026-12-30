import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { IssueResolved } from "@antibug/core";
import { buildServer } from "./server";

const SECRET = "a-webhook-secret-of-24-characters";
const payload = JSON.stringify({
  action: "closed",
  repository: { full_name: "demo/shop", default_branch: "main" },
  issue: { number: 3, state_reason: "completed", closed_at: "2026-01-02T00:00:00Z" },
});

function setup() {
  const events: IssueResolved[] = [];
  const queued: [string, string, number][] = [];
  const app = buildServer({
    githubWebhook: {
      secret: SECRET,
      store: {
        resolveByIssue: async (event) => {
          events.push(event);
          return ["i1"];
        },
      },
      queue: { resolve: async (id, key, delayMs) => void queued.push([id, key, delayMs]) },
    },
  });
  const post = (body: string, signature = `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`, event = "issues") =>
    app.inject({
      method: "POST",
      url: "/webhooks/github",
      headers: { "content-type": "application/json", "x-github-event": event, "x-hub-signature-256": signature },
      payload: body,
    });
  return { app, post, events, queued };
}

describe("POST /webhooks/github", () => {
  it("resolves the incidents of a closed issue and leaves the rest to the worker", async () => {
    const { post, events, queued } = setup();
    expect((await post(payload)).statusCode).toBe(200);
    expect(events).toEqual([{ repo: "demo/shop", issue: 3, closedAt: "2026-01-02T00:00:00Z" }]);
    expect(queued).toEqual([["i1", "issue", 30_000]]);
  });

  it("does nothing without the right signature", async () => {
    const { post, events } = setup();
    for (const signature of ["sha256=0000", ""]) expect((await post(payload, signature)).statusCode).toBe(401);
    expect(events).toEqual([]);
  });

  it("accepts other events without acting, and asks for JSON", async () => {
    const { post, events } = setup();
    expect((await post(payload, undefined, "ping")).statusCode).toBe(200);
    expect((await post("payload=%7B%7D")).statusCode).toBe(400);
    expect(events).toEqual([]);
  });

  it("does not exist without a secret", async () => {
    const res = await buildServer().inject({ method: "POST", url: "/webhooks/github", payload: "{}" });
    expect(res.statusCode).toBe(404);
  });
});
