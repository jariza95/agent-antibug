// First, so that errors during startup are tracked too.
import { Sentry } from "./instrument";
import pg from "pg";
import { createClient } from "redis";
import { createApp } from "./app";
import type { Db } from "./db";
import { migrate, seedLoad } from "./migrate";
import { ORDERS_QUEUE } from "./queue";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const db = pool as unknown as Db;
const redis = createClient({ url: process.env.REDIS_URL ?? "redis://localhost:6379" });
redis.on("error", (error: Error) => console.error(`redis: ${error.message}`));

await migrate(db, (script) => pool.query(script));
await seedLoad(db, Number(process.env.SEED_ORDER_ITEMS ?? 0));
await redis.connect();

const port = Number(process.env.PORT ?? 3000);
createApp({
  db,
  logError(error, module) {
    console.error(error);
    Sentry.captureException(error, { tags: { module } });
  },
  queue: {
    async push(orderId) {
      await redis.lPush(ORDERS_QUEUE, String(orderId));
    },
  },
}).listen(port, () => console.log(`demo-shop api on :${port}`));
