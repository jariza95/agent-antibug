/** Startup checks of the data services (R19.9). Each one explains what to change. */
import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import type { S3Store } from "./storage/s3";

export async function checkPostgres(pool: Pool): Promise<void> {
  try {
    await pool.query("CREATE EXTENSION IF NOT EXISTS vector");
  } catch (error) {
    throw new Error(
      `Postgres is not usable: the "vector" extension (pgvector) is missing. Use a Postgres that offers it, or ask an ` +
        `administrator to run CREATE EXTENSION vector. (${(error as Error).message})`,
      { cause: error },
    );
  }
}

/** Returns a warning if the setting cannot be read, as on some managed services. */
export async function checkRedis(redis: Redis): Promise<string | null> {
  let policy: string | undefined;
  try {
    const reply = (await redis.config("GET", "maxmemory-policy")) as string[];
    policy = reply[1];
  } catch {
    await redis.ping();
    return "Redis does not allow CONFIG: make sure maxmemory-policy is noeviction, or queued reports may be lost";
  }
  if (policy !== "noeviction") {
    throw new Error(`Redis maxmemory-policy is "${policy}": set it to noeviction, or queued reports may be deleted`);
  }
  return null;
}

/** Writes, reads and deletes a test object, and makes sure it cannot be read without credentials. */
export async function checkStorage(store: S3Store, options: { createBucket: boolean }): Promise<void> {
  const key = `antibug-check/${randomUUID()}`;
  const step = async <T>(what: string, action: () => Promise<T>): Promise<T> => {
    try {
      return await action();
    } catch (error) {
      throw new Error(`the object storage check failed: ${what} (${(error as Error).name})`, { cause: error });
    }
  };
  if (options.createBucket) await step("cannot create the bucket", () => store.ensureBucket());
  await step("cannot write. Does the bucket exist, and do the credentials allow writing?", () =>
    store.put(key, Buffer.from("ok"), "text/plain"),
  );
  try {
    await step("cannot read. Do the credentials allow reading?", () => store.get(key));
    const unsigned = (await store.signedUrl(key)).split("?")[0]!;
    const response = await step("cannot reach the bucket URL", () => fetch(unsigned));
    await response.body?.cancel();
    if (response.ok) throw new Error("the object storage check failed: the bucket is public. Remove public read access.");
  } finally {
    await step("cannot delete. Do the credentials allow deleting?", () => store.delete(key));
  }
}
