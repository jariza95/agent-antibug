import { describe, expect, it } from "vitest";
import { buildServer } from "./server";
import type { HealthChecker } from "./health";

const up = (name: string): HealthChecker => ({ name, check: () => Promise.resolve() });
const down = (name: string, msg = "unreachable"): HealthChecker => ({
  name,
  check: () => Promise.reject(new Error(msg)),
});

describe("api server", () => {
  // inject opens no sockets, so there is no need to close the server.
  it("GET /health responds 200 with status ok and no dependencies configured", async () => {
    const app = buildServer();
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "ok", service: "agent-antibug", dependencies: {} });
  });

  it("GET /health shows configuration warnings", async () => {
    const warnings = ["REDIS_URL points to another host without TLS: use rediss://"];
    const res = await buildServer({ warnings }).inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "ok", warnings });
  });

  it("a non-existent route responds 404", async () => {
    const res = await buildServer().inject({ method: "GET", url: "/nope" });
    expect(res.statusCode).toBe(404);
  });
});

describe("GET /health with dependencies", () => {
  it("responds 200 with the status of each dependency when all are up", async () => {
    const app = buildServer({
      healthCheckers: [up("postgres"), up("redis"), up("minio"), up("litellm")],
    });
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe("ok");
    expect(Object.keys(body.dependencies)).toEqual(["postgres", "redis", "minio", "litellm"]);
    for (const dep of Object.values<{ status: string }>(body.dependencies)) expect(dep.status).toBe("up");
  });

  it("responds 503 and identifies the dependency that is down", async () => {
    const app = buildServer({
      healthCheckers: [up("postgres"), down("redis"), up("minio"), up("litellm")],
    });
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(503);
    const body = res.json();
    expect(body.status).toBe("down");
    expect(body.dependencies.redis).toMatchObject({ status: "down", error: "unreachable" });
    expect(body.dependencies.postgres.status).toBe("up");
  });

  it("responds 503 with timeout if a check hangs", async () => {
    const hang: HealthChecker = { name: "litellm", check: () => new Promise<void>(() => undefined) };
    const app = buildServer({ healthCheckers: [up("postgres"), hang], healthTimeoutMs: 50 });
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(503);
    expect(res.json().dependencies.litellm).toMatchObject({ status: "down", error: "timeout" });
  });
});
