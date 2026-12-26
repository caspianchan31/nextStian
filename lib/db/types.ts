import type { PGlite } from '@electric-sql/pglite';
import type { ExtractTablesWithRelations } from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT, PgTransaction } from 'drizzle-orm/pg-core';
import type { Pool } from 'pg';
import type { Schema } from './schema';

export type DbDriver = 'postgres' | 'pglite';

export interface SharedPgQueryResult<TRow = Record<string, unknown>> {
  rows: TRow[];
  rowCount?: number | null;
  affectedRows?: number;
}

export interface SharedPgQueryResultHKT extends PgQueryResultHKT {
  type: SharedPgQueryResult<this['row']>;
}

export type AppDb = PgDatabase<SharedPgQueryResultHKT, Schema>;

export type AppTx = PgTransaction<
  SharedPgQueryResultHKT,
  Schema,
  ExtractTablesWithRelations<Schema>
>;

export type AppDbOrTx = AppDb | AppTx;

export interface DbTarget {
  driver: DbDriver;
  db: AppDb;
  pool?: Pool;
  pglite?: PGlite;
  dataDir?: string;
  lockPath?: string;
}
