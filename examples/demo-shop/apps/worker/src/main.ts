// First: it reports the crashes of the worker.
import "../../api/src/instrument";
import { ORDERS_QUEUE } from "../../api/src/queue";
import pg from "pg";
import { createClient } from "redis";
import { processOrder, type Db } from "./worker";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const redis = createClient({ url: process.env.REDIS_URL ?? "redis://localhost:6379" });
await redis.connect();
console.log("demo-shop worker waiting for orders");

for (;;) {
  const job = await redis.brPop(ORDERS_QUEUE, 5);
  if (!job) continue;
  const orderId = Number(job.element);
  await processOrder(pool as unknown as Db, orderId, async (to, subject) => {
    console.log(`simulated email to ${to.replace(/^[^@]*/, "***")}: ${subject}`);
  });
}
