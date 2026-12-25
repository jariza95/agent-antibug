/** The common subset of `pg.Pool` and PGlite that the application uses. */
export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}
