import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { getTableConfig } from "drizzle-orm/pg-core";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "./index";
import { migrate } from "./migrate";
import { ALL_TABLES } from "./schema";

let container: StartedPostgreSqlContainer;
let pool: Pool;

beforeAll(async () => {
  container = await new PostgreSqlContainer("pgvector/pgvector:pg16").start();
  pool = createPool(container.getConnectionUri());
});

afterAll(async () => {
  await pool?.end();
  await container?.stop();
});

describe("migrate", () => {
  it("applies each migration once, also when api and worker start together", async () => {
    const results = await Promise.all([migrate(pool), migrate(pool)]);
    expect(results.flat()).toEqual(["001_initial.sql", "002_follow_ups.sql", "003_incident_actions.sql"]);
    expect(await migrate(pool)).toEqual([]);
  });

  it("creates the tables and columns that the Drizzle schema declares", async () => {
    const { rows } = await pool.query<{ table: string; column: string; type: string; notNull: boolean }>(`
      SELECT c.relname AS table, a.attname AS column, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS "notNull"
      FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
        AND c.relname <> 'schema_migrations'`);
    const inDatabase = rows.map((r) => `${r.table}.${r.column} ${r.type}${r.notNull ? " not null" : ""}`);
    const declared = ALL_TABLES.flatMap((table) => {
      const { name, columns } = getTableConfig(table);
      return columns.map((c) => `${name}.${c.name} ${c.getSQLType()}${c.notNull ? " not null" : ""}`);
    });
    expect(inDatabase.sort()).toEqual(declared.sort());
  });

  it("rejects an embedding dimension that the index cannot hold", async () => {
    await expect(migrate(pool, 3072)).rejects.toThrow(/EMBEDDING_DIM/);
  });
});
