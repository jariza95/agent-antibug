/** Small counters in Redis, shared by every process. */
import { createHash } from "node:crypto";
import type { Redis } from "ioredis";

/** Whether this is at most the `max`-th time for `key` in the current window. */
export async function underLimit(redis: Redis, key: string, max: number, windowSeconds: number): Promise<boolean> {
  // Hashed, so that addresses are not readable in Redis.
  const name = `antibug-limit:${createHash("sha256").update(key).digest("hex")}:${Math.floor(Date.now() / 1000 / windowSeconds)}`;
  const count = await redis.incr(name);
  if (count === 1) await redis.expire(name, windowSeconds);
  return count <= max;
}
