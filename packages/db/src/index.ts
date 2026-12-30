import { drizzle } from "drizzle-orm/node-postgres";
import pg, { type Pool } from "pg";
import { v7 as uuid } from "uuid";
import { FieldCipher } from "./crypto";
import { CorrectionStore } from "./corrections";
import { DashboardStore } from "./dashboard";
import { Store } from "./store";

export { FieldCipher } from "./crypto";
export { migrate } from "./migrate";
export * as schema from "./schema";
export * from "./store";
export * from "./dashboard";
export * from "./password";
export * from "./corrections";
export { askPassword, createUser } from "./create-user";

/** Time-ordered ids (uuid v7). */
export const newId = (): string => uuid();

export const createPool = (url: string): Pool => new pg.Pool({ connectionString: url, max: 10 });

export const createDashboardStore = (pool: Pool, dataKey: string): DashboardStore =>
  new DashboardStore(drizzle(pool), new FieldCipher(dataKey));

export const createCorrectionStore = (pool: Pool): CorrectionStore => new CorrectionStore(drizzle(pool));

export const createStore = (pool: Pool, dataKey: string): Store => new Store(drizzle(pool), new FieldCipher(dataKey));
