import { PGlite } from "@electric-sql/pglite";
import request from "supertest";
import { createApp } from "./app";
import type { Db } from "./db";
import { migrate } from "./migrate";

/** In-memory Postgres database (PGlite) with the real migrations applied. */
export async function createTestDb(): Promise<{ db: Db; close: () => Promise<void> }> {
  const pglite = new PGlite();
  const db = pglite as unknown as Db;
  await migrate(db, (script) => pglite.exec(script));
  return { db, close: () => pglite.close() };
}

export async function createTestShop() {
  const { db, close } = await createTestDb();
  const queued: number[] = [];
  const errors: unknown[] = [];
  const app = createApp({
    db,
    queue: {
      async push(orderId) {
        queued.push(orderId);
      },
    },
    logError: (error) => errors.push(error),
  });
  let n = 0;
  async function signup(): Promise<string> {
    const res = await request(app)
      .post("/signup")
      .send({ name: "Test", email: `user${++n}@example.com`, password: "correct horse" });
    return res.body.token as string;
  }
  return { app, db, queued, errors, signup, close };
}
