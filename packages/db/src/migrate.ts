import { readdir, readFile } from "node:fs/promises";
import type { Pool } from "pg";

const MIGRATIONS = new URL("./migrations/", import.meta.url);
/** `api` and `worker` may start at the same time; this lock makes one of them wait. */
const LOCK_ID = 4_221_107;

/** Applies the pending migrations in order. Returns the names of the ones applied. */
export async function migrate(pool: Pool, embeddingDim = 1536): Promise<string[]> {
  // pgvector's HNSW index takes up to 2000 dimensions.
  if (!Number.isInteger(embeddingDim) || embeddingDim < 1 || embeddingDim > 2000) {
    throw new Error("EMBEDDING_DIM must be an integer from 1 to 2000");
  }
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);
    await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)");
    const done = new Set((await client.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
    const applied: string[] = [];
    for (const name of (await readdir(MIGRATIONS)).filter((f) => f.endsWith(".sql")).sort()) {
      if (done.has(name)) continue;
      const sql = (await readFile(new URL(name, MIGRATIONS), "utf8")).replaceAll("__EMBEDDING_DIM__", String(embeddingDim));
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
      applied.push(name);
    }
    return applied;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]).catch(() => {});
    client.release();
  }
}
