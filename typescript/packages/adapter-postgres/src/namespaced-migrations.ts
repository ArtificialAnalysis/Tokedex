// Migrations with a history per namespace, beside the main list. The main
// `MIGRATIONS` and its `kysely_migration` table are untouched: the access
// store (`access`) and the spend ledger (`limits`) each keep their own Kysely
// history table. They run after the main list, under the same advisory lock,
// so replicas starting together still apply each migration once.

import { Migrator, sql, type Kysely, type Migration } from 'kysely';
import { migratorStatus, runMigrationHistory, type MigrateMode, type MigrationStatus } from './migrations.js';
import type { Database } from './schema.js';

export interface NamespacedMigrations {
  /** `access` or `limits`; names the history tables. */
  readonly namespace: string;
  /** Applied in name order. Never edit or remove a shipped one. */
  readonly migrations: Readonly<Record<string, Migration>>;
}

const NAMESPACE = /^[a-z][a-z0-9_]{0,40}$/;

function migratorFor(db: Kysely<Database>, schema: string, set: NamespacedMigrations): Migrator {
  if (!NAMESPACE.test(set.namespace)) throw new Error(`invalid migration namespace "${set.namespace}"`);
  return new Migrator({
    db,
    provider: { getMigrations: async () => set.migrations },
    migrationTableSchema: schema,
    migrationTableName: `aa_${set.namespace}_migration`,
    migrationLockTableName: `aa_${set.namespace}_migration_lock`,
  });
}

export async function namespacedMigrationStatus(db: Kysely<Database>, schema: string, set: NamespacedMigrations): Promise<MigrationStatus> {
  return migratorStatus(migratorFor(db, schema, set));
}

/** Apply or verify one namespace's schema, with `runMigrations`' modes and lock. */
export async function runNamespacedMigrations(db: Kysely<Database>, schema: string, mode: MigrateMode, set: NamespacedMigrations): Promise<MigrationStatus> {
  return runMigrationHistory(db, schema, mode, (handle) => migratorFor(handle, schema, set), `${set.namespace}/`);
}

/** Run a migration's static DDL, statement by statement, inside Kysely's migration transaction. */
export async function executeStatements(db: Kysely<unknown>, statements: readonly string[]): Promise<void> {
  for (const statement of statements) await sql.raw(statement).execute(db);
}

/**
 * The statements that swap a column's `IN (...)` CHECK for one over other
 * values, keeping the name Postgres gave the column constraint
 * (`<table>_<column>_check`), so a later swap finds it again.
 */
export function replaceInCheck(table: string, column: string, values: readonly string[]): string {
  const name = `${table}_${column}_check`;
  const list = values.map((value) => `'${value}'`).join(', ');
  return `ALTER TABLE ${table} DROP CONSTRAINT ${name}, ADD CONSTRAINT ${name} CHECK (${column} IN (${list}))`;
}
