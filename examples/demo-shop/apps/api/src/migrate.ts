import { readdir, readFile } from "node:fs/promises";
import type { Db } from "./db";

const MIGRATIONS = new URL("../../../db/migrations/", import.meta.url);

/**
 * Applies pending migrations in order. `run` executes a script with several statements
 * (`pool.query` without parameters in `pg`, `exec` in PGlite).
 */
export async function migrate(db: Db, run: (script: string) => Promise<unknown>): Promise<string[]> {
  await run("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)");
  const done = new Set(
    (await db.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name),
  );
  const applied: string[] = [];
  for (const name of (await readdir(MIGRATIONS)).filter((f) => f.endsWith(".sql")).sort()) {
    if (done.has(name)) continue;
    const sql = await readFile(new URL(name, MIGRATIONS), "utf8");
    // The name comes from the migrations directory, not from external input.
    await run(`BEGIN;\n${sql}\nINSERT INTO schema_migrations (name) VALUES ('${name}');\nCOMMIT;`);
    applied.push(name);
  }
  return applied;
}

/**
 * Volume data so that the missing index on `order_items.product_id` becomes noticeable
 * (see BUGS.md). Only runs if there are fewer rows than requested.
 */
export async function seedLoad(db: Db, rows: number): Promise<void> {
  if (rows <= 0) return;
  const current = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM order_items");
  if ((current.rows[0]?.n ?? 0) >= rows) return;

  await db.query(
    `INSERT INTO products (name, description, price_cents, stock)
     SELECT 'Debug Mug Edition ' || g, 'Collector edition mug.', 1500, 10
     FROM generate_series(1, 120) AS g
     ON CONFLICT (name) DO NOTHING`,
  );
  await db.query(
    `INSERT INTO users (email, name, password_hash)
     VALUES ('load@example.com', 'Load data', 'disabled')
     ON CONFLICT (email) DO NOTHING`,
  );
  await db.query(
    `WITH o AS (
       INSERT INTO orders (user_id, total_cents, status)
       SELECT id, 0, 'confirmed' FROM users WHERE email = 'load@example.com'
       RETURNING id
     )
     INSERT INTO order_items (order_id, product_id, quantity, unit_price_cents)
     SELECT o.id, p.ids[1 + (g % array_length(p.ids, 1))], 1, 1500
     FROM o,
          (SELECT array_agg(id) AS ids FROM products) AS p,
          generate_series(1, $1::int) AS g`,
    [rows],
  );
  await db.query("ANALYZE");
}
