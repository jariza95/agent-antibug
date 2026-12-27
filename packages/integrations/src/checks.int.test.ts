import { PutBucketPolicyCommand, S3Client } from "@aws-sdk/client-s3";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import { Redis } from "ioredis";
import pg from "pg";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkPostgres, checkRedis, checkStorage } from "./checks";
import { createAttachmentStore } from "./storage/s3";

const USER = "antibug";
const PASSWORD = "test-only-password";

let postgres: StartedPostgreSqlContainer;
let redisContainer: StartedRedisContainer;
let minio: StartedTestContainer;
let redis: Redis;

beforeAll(async () => {
  [postgres, redisContainer, minio] = await Promise.all([
    new PostgreSqlContainer("postgres:16-alpine").start(),
    new RedisContainer("redis:7").start(),
    new GenericContainer("pgsty/silo:RELEASE.2026-12-16T00-00-00Z")
      .withCommand(["server", "/data"])
      .withEnvironment({ MINIO_ROOT_USER: USER, MINIO_ROOT_PASSWORD: PASSWORD })
      .withExposedPorts(9000)
      .withWaitStrategy(Wait.forHttp("/minio/health/live", 9000))
      .start(),
  ]);
  redis = new Redis(redisContainer.getConnectionUrl());
});

afterAll(async () => {
  redis?.disconnect();
  await Promise.all([postgres?.stop(), redisContainer?.stop(), minio?.stop()]);
});

const endpoint = () => `http://${minio.getHost()}:${minio.getMappedPort(9000)}`;
const storageFor = (bucket: string) =>
  createAttachmentStore({
    S3_ENDPOINT: endpoint(),
    S3_BUCKET: bucket,
    S3_ACCESS_KEY_ID: USER,
    S3_SECRET_ACCESS_KEY: PASSWORD,
  });

describe("startup checks", () => {
  it("fails on a Postgres without pgvector", async () => {
    const pool = new pg.Pool({ connectionString: postgres.getConnectionUri() });
    await expect(checkPostgres(pool)).rejects.toThrow(/pgvector\) is missing/);
    await pool.end();
  });

  it("accepts Redis with noeviction and fails with allkeys-lru", async () => {
    expect(await checkRedis(redis)).toBeNull();
    await redis.config("SET", "maxmemory-policy", "allkeys-lru");
    await expect(checkRedis(redis)).rejects.toThrow(/"allkeys-lru": set it to noeviction/);
    await redis.config("SET", "maxmemory-policy", "noeviction");
  });

  it("only warns if Redis does not allow CONFIG", async () => {
    await redis.call("ACL", "SETUSER", "restricted", "on", `>${PASSWORD}`, "~*", "+@all", "-config");
    const url = new URL(redisContainer.getConnectionUrl());
    const restricted = new Redis({ host: url.hostname, port: Number(url.port), username: "restricted", password: PASSWORD });
    expect(await checkRedis(restricted)).toMatch(/does not allow CONFIG/);
    restricted.disconnect();
  });

  it("fails on a bucket that does not exist, unless it may create it", async () => {
    await expect(checkStorage(storageFor("missing"), { createBucket: false })).rejects.toThrow(/Does the bucket exist/);
    await checkStorage(storageFor("created"), { createBucket: true });
    await checkStorage(storageFor("created"), { createBucket: false });
  });

  it("fails on a public bucket", async () => {
    await storageFor("public").ensureBucket();
    const client = new S3Client({
      endpoint: endpoint(),
      region: "us-east-1",
      forcePathStyle: true,
      credentials: { accessKeyId: USER, secretAccessKey: PASSWORD },
    });
    const policy = {
      Version: "2012-10-17",
      Statement: [{ Effect: "Allow", Principal: { AWS: ["*"] }, Action: ["s3:GetObject"], Resource: ["arn:aws:s3:::public/*"] }],
    };
    await client.send(new PutBucketPolicyCommand({ Bucket: "public", Policy: JSON.stringify(policy) }));
    await expect(checkStorage(storageFor("public"), { createBucket: false })).rejects.toThrow(/the bucket is public/);
  });
});
