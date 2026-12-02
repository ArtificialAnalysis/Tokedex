// Postgres backends for the self-host gateway's state ports. The gateway's
// composition root opens one database handle, runs or checks migrations,
// and builds the stores it needs over it; nothing here reads the process
// environment.

export { assertSchemaName, createPostgresDatabase, describeDatabaseUrl } from './database.js';
export type { PostgresDatabase, PostgresDatabaseOptions } from './database.js';
export { PendingMigrationsError, migrationStatus, runMigrations } from './migrations.js';
export type { MigrateMode, MigrationStatus } from './migrations.js';
export { namespacedMigrationStatus, runNamespacedMigrations } from './namespaced-migrations.js';
export type { NamespacedMigrations } from './namespaced-migrations.js';
export { createPostgresConfigDocumentPairStore } from './config-document-pair.js';
export { openPostgresAuditJournal } from './audit-journal.js';
export type { PostgresAuditJournalOptions } from './audit-journal.js';
export { createPostgresObservabilityReadModel, createPostgresObservabilityWriteStore } from './observability.js';
export { createPostgresContinuationLeaseStore } from './continuation.js';
export type { ContinuationStoreOptions } from './continuation.js';
export { createPostgresResponseContinuationStore } from './response-continuation.js';
export { createPostgresProviderFileStore, type PostgresProviderFileStoreOptions } from './provider-files.js';
export type { PostgresResponseContinuationOptions } from './response-continuation.js';
export { ACCESS_STORE_MIGRATIONS, createPostgresAccessStore } from './access-store.js';
export type { PostgresAccessStoreOptions } from './access-store.js';
export { SPEND_STORE_MIGRATIONS, createPostgresSpendStore } from './spend-store.js';
export type { PostgresSpendStoreOptions } from './spend-store.js';
export { SPEND_ALERT_STORE_MIGRATIONS, createPostgresSpendAlertStore } from './spend-alert-store.js';
export type { PostgresSpendAlertStoreOptions } from './spend-alert-store.js';
export type { Database } from './schema.js';
