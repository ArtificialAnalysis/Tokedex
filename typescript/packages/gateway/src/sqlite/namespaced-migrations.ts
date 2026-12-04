// Forward-only migrations keyed by namespace, for an SQLite file several
// owners share. The observability store keys its history on `PRAGMA
// user_version`, which a file has only one of; `access.sqlite` holds the
// foundation's `access` and `limits` tables and may later hold tables of the
// workspaces namespace, each with its own history. A namespace whose tables
// are dropped leaves only inert rows in `aa_migrations`, never a gap another
// namespace trips over.
//
// Each migration runs in its own `BEGIN IMMEDIATE` transaction together with
// the row recording it, so two processes opening the file at once apply it
// once, and a failure leaves neither the tables nor the record.

import type { DatabaseSync } from 'node:sqlite';

export interface SqliteMigration {
  /** Applied in array order, which must also be name order. Never edit or remove a shipped one. */
  readonly name: string;
  readonly statements: readonly string[];
}

export class SqliteMigrationError extends Error {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message);
    this.name = 'SqliteMigrationError';
    if (options?.cause !== undefined) (this as { cause?: unknown }).cause = options.cause;
  }
}

const NAMESPACE = /^[a-z][a-z0-9_]{0,63}$/;

function appliedNames(db: DatabaseSync, namespace: string): string[] {
  return (db.prepare('SELECT name FROM aa_migrations WHERE namespace = ? ORDER BY name').all(namespace) as Array<{ name: string }>).map((row) => row.name);
}

/**
 * Apply the namespace's pending migrations in order and return the names
 * applied now. Refuses a file whose history this code does not know — a
 * newer gateway's migration, or a known one skipped — rather than guessing.
 */
/** Refuse a file whose namespace history is not exactly `migrations`, without writing: for a read-only open. */
export function assertNamespacedSqliteSchemaCurrent(db: DatabaseSync, namespace: string, migrations: readonly SqliteMigration[]): void {
  const applied = appliedNames(db, namespace);
  const known = migrations.map((migration) => migration.name);
  if (applied.length !== known.length || applied.some((name, index) => known[index] !== name)) {
    throw new SqliteMigrationError(`the ${namespace} schema is not the one this gateway expects (applied: ${applied.join(', ') || 'none'})`);
  }
}

export function runNamespacedSqliteMigrations(db: DatabaseSync, namespace: string, migrations: readonly SqliteMigration[], now: () => number = Date.now): readonly string[] {
  if (!NAMESPACE.test(namespace)) throw new SqliteMigrationError(`invalid migration namespace "${namespace}"`);
  migrations.forEach((migration, index) => {
    if (index > 0 && migrations[index - 1]!.name >= migration.name) throw new SqliteMigrationError(`${namespace} migrations must be listed in strictly increasing name order`);
  });
  db.exec(`CREATE TABLE IF NOT EXISTS aa_migrations (
    namespace TEXT NOT NULL,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL,
    PRIMARY KEY (namespace, name)
  ) STRICT`);
  const known = migrations.map((migration) => migration.name);
  const check = (applied: readonly string[]): void => {
    const unknown = applied.filter((name) => !known.includes(name));
    if (unknown.length > 0) throw new SqliteMigrationError(`the ${namespace} schema is newer than this gateway: unknown migration(s) ${unknown.join(', ')}`);
    if (applied.some((name, index) => known[index] !== name)) throw new SqliteMigrationError(`the ${namespace} schema history skips a migration this gateway expects`);
  };
  check(appliedNames(db, namespace));
  const appliedNow: string[] = [];
  for (const migration of migrations) {
    db.exec('BEGIN IMMEDIATE');
    try {
      // Re-read under the write lock: another process may have applied it
      // between our first read and this transaction.
      const applied = appliedNames(db, namespace);
      check(applied);
      if (applied.includes(migration.name)) {
        db.exec('COMMIT');
        continue;
      }
      for (const statement of migration.statements) db.exec(statement);
      db.prepare('INSERT INTO aa_migrations (namespace, name, applied_at) VALUES (?, ?, ?)').run(namespace, migration.name, new Date(now()).toISOString());
      db.exec('COMMIT');
      appliedNow.push(migration.name);
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // The original failure is the actionable one.
      }
      if (error instanceof SqliteMigrationError) throw error;
      throw new SqliteMigrationError(`${namespace} migration ${migration.name} failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  return appliedNow;
}

/**
 * The statements that rebuild a table under a new definition and keep its
 * rows, since SQLite cannot alter a CHECK: `create` is the table's new
 * `CREATE TABLE` (same columns, in the same order), `indexes` its
 * `CREATE INDEX` statements, which go with the old table. Only for a table no
 * foreign key references: dropping one that is would cascade into its
 * children.
 */
export function rebuildTable(table: string, create: string, indexes: readonly string[] = []): readonly string[] {
  const next = `${table}_next`;
  const opening = `CREATE TABLE ${table} (`;
  if (!create.startsWith(opening)) throw new SqliteMigrationError(`a rebuild of ${table} needs its CREATE TABLE statement`);
  return [
    `CREATE TABLE ${next} (${create.slice(opening.length)}`,
    `INSERT INTO ${next} SELECT * FROM ${table}`,
    `DROP TABLE ${table}`,
    `ALTER TABLE ${next} RENAME TO ${table}`,
    ...indexes,
  ];
}

/** One shipped statement of a migration, found by how it begins: a later migration rebuilds from it. */
export function shippedStatement(migration: SqliteMigration, opening: string): string {
  const found = migration.statements.filter((statement) => statement.startsWith(opening));
  if (found.length !== 1) throw new SqliteMigrationError(`${migration.name} has no single statement beginning ${opening}`);
  return found[0]!;
}

