import { drizzle } from "drizzle-orm/node-postgres";
import pg, { type Pool } from "pg";
import { v7 as uuid } from "uuid";
import { FieldCipher } from "./crypto";
import { Store } from "./store";

export { FieldCipher } from "./crypto";
export { migrate } from "./migrate";
export * as schema from "./schema";
export * from "./store";

/** Time-ordered ids (uuid v7). */
export const newId = (): string => uuid();

export const createPool = (url: string): Pool => new pg.Pool({ connectionString: url, max: 10 });

export const createStore = (pool: Pool, dataKey: string): Store => new Store(drizzle(pool), new FieldCipher(dataKey));
