import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Redis } from "ioredis";
import { afterAll, describe, expect, it } from "vitest";
import { checkRedis } from "./checks";
import { loadServiceConfig, tlsWarnings, withSecretFiles } from "./config";

const base = {
  DATABASE_URL: "postgres://u:p@postgres:5432/antibug",
  REDIS_URL: "redis://redis:6379",
  ANTIBUG_DATA_KEY: "a".repeat(64),
};

describe("service configuration", () => {
  const dir = mkdtempSync(join(tmpdir(), "antibug-config-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("applies the defaults", () => {
    expect(loadServiceConfig(base)).toMatchObject({ EMBEDDING_DIM: 1536, S3_CREATE_BUCKET: false });
  });

  it("names the variables that are wrong, never their values", () => {
    const load = () => loadServiceConfig({ ...base, DATABASE_URL: "mysql://user:hunter2@x", ANTIBUG_DATA_KEY: "" });
    expect(load).toThrow(/DATABASE_URL must be a URL.*ANTIBUG_DATA_KEY is not set/);
    expect(load).not.toThrow(/hunter2/);
  });

  it("reads NAME_FILE secrets", () => {
    const file = join(dir, "key");
    writeFileSync(file, `${"b".repeat(64)}\n`);
    const env = withSecretFiles({ ...base, ANTIBUG_DATA_KEY: "", ANTIBUG_DATA_KEY_FILE: file });
    expect(loadServiceConfig(env).ANTIBUG_DATA_KEY).toBe("b".repeat(64));
  });

  it("warns about external services without TLS", () => {
    expect(tlsWarnings(loadServiceConfig(base))).toEqual([]);
    const external = loadServiceConfig({
      ...base,
      DATABASE_URL: "postgres://u:p@db.example.com/antibug",
      REDIS_URL: "redis://cache.example.com",
      S3_ENDPOINT: "http://s3.example.com",
    });
    expect(tlsWarnings(external)).toHaveLength(3);
    const secure = loadServiceConfig({
      ...base,
      DATABASE_URL: "postgres://u:p@db.example.com/antibug?sslmode=verify-full",
      REDIS_URL: "rediss://cache.example.com",
      S3_ENDPOINT: "https://s3.example.com",
    });
    expect(tlsWarnings(secure)).toEqual([]);
  });

  it("only warns when a managed Redis does not allow CONFIG", async () => {
    const managed = {
      config: async () => {
        throw new Error("unknown command");
      },
      ping: async () => "PONG",
    } as unknown as Redis;
    expect(await checkRedis(managed)).toContain("noeviction");
  });
});
