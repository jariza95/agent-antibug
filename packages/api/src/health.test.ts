import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  createHealthConfigFromEnv,
  httpChecker,
  runHealthChecks,
  tcpChecker,
  type HealthChecker,
} from "./health";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function listenHttp(status: number): Promise<number> {
  const server = http.createServer((_req, res) => {
    res.statusCode = status;
    res.end("x");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise((r) => server.close(() => r())));
  return (server.address() as AddressInfo).port;
}

async function listenTcp(): Promise<number> {
  const server = net.createServer((s) => s.end());
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise((r) => server.close(() => r())));
  return (server.address() as AddressInfo).port;
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((r) => server.close(() => r()));
  return port;
}

describe("runHealthChecks", () => {
  it("marks down a checker that rejects, hangs or throws something that is not an Error", async () => {
    const checkers: HealthChecker[] = [
      { name: "a", check: () => Promise.resolve() },
      { name: "b", check: () => Promise.reject(new Error("boom")) },
      { name: "c", check: () => new Promise<void>(() => undefined) },
      { name: "d", check: () => Promise.reject("weird") },
    ];
    const report = await runHealthChecks(checkers, 50);
    expect(report.status).toBe("down");
    expect(report.dependencies["a"]?.status).toBe("up");
    expect(report.dependencies["b"]).toMatchObject({ status: "down", error: "boom" });
    expect(report.dependencies["c"]).toMatchObject({ status: "down", error: "timeout" });
    expect(report.dependencies["d"]).toMatchObject({ status: "down", error: "error" });
  });
});

describe("tcpChecker", () => {
  it("resolves if the port accepts connections", async () => {
    const port = await listenTcp();
    await expect(tcpChecker("t", "127.0.0.1", port).check(new AbortController().signal)).resolves.toBeUndefined();
  });

  it("rejects if nothing is listening", async () => {
    const port = await freePort();
    await expect(tcpChecker("t", "127.0.0.1", port).check(new AbortController().signal)).rejects.toThrow("unreachable");
  });
});

describe("httpChecker", () => {
  it("resolves on 200 and rejects on 500", async () => {
    const ok = await listenHttp(200);
    const bad = await listenHttp(500);
    const signal = new AbortController().signal;
    await expect(httpChecker("h", `http://127.0.0.1:${ok}/`).check(signal)).resolves.toBeUndefined();
    await expect(httpChecker("h", `http://127.0.0.1:${bad}/`).check(signal)).rejects.toThrow("http 500");
  });

  it("rejects if there is no server", async () => {
    const port = await freePort();
    await expect(httpChecker("h", `http://127.0.0.1:${port}/`).check(new AbortController().signal)).rejects.toThrow(
      "unreachable",
    );
  });
});

describe("createHealthConfigFromEnv", () => {
  it("uses postgres, redis, minio and litellm, and honors HEALTH_TIMEOUT_MS", () => {
    const cfg = createHealthConfigFromEnv({ HEALTH_TIMEOUT_MS: "750" });
    expect(cfg.checkers.map((c) => c.name)).toEqual(["postgres", "redis", "minio", "litellm"]);
    expect(cfg.timeoutMs).toBe(750);
  });

  it("falls back to the default timeout if HEALTH_TIMEOUT_MS is invalid", () => {
    expect(createHealthConfigFromEnv({ HEALTH_TIMEOUT_MS: "abc" }).timeoutMs).toBe(2000);
  });

  it("reads hosts and ports from the environment URLs", async () => {
    const pgPort = await listenTcp();
    const redisPort = await listenTcp();
    const minioPort = await listenHttp(200);
    const litellmPort = await listenHttp(200);
    const cfg = createHealthConfigFromEnv({
      DATABASE_URL: `postgres://user:pw@127.0.0.1:${pgPort}/antibug`,
      REDIS_URL: `redis://127.0.0.1:${redisPort}`,
      MINIO_URL: `http://127.0.0.1:${minioPort}/`,
      LITELLM_URL: `http://127.0.0.1:${litellmPort}`,
    });
    const report = await runHealthChecks(cfg.checkers, cfg.timeoutMs);
    expect(report.status).toBe("ok");
    expect(Object.keys(report.dependencies)).toEqual(["postgres", "redis", "minio", "litellm"]);
  });
});
