import { createHash } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { ConfigDocumentPairStore, LockedAccessKeyScope } from '@tokedex/ports';
import type { Database } from './schema.js';

export function createPostgresConfigDocumentPairStore(
  db: Kysely<Database>,
  /** `lockedAccess`: the access store is in this database, so a publication can hold its key writes off. */
  options: { readonly location: string; readonly name?: string; readonly lockedAccess?: true },
): ConfigDocumentPairStore {
  const name = options.name ?? 'gateway';
  const catalogueName = `${name}.catalogue`;
  return {
    location: `${options.location} document ${name}`,
    catalogueLocation: `${options.location} document ${catalogueName}`,
    catalogueBackupLocation: (id) => `${catalogueName}.${backupId(id)}`,
    async readCatalogueBackup(id) {
      return (await db.selectFrom('aa_config_documents').select('document').where('name', '=', `${catalogueName}.${backupId(id)}`).executeTakeFirst())?.document;
    },
    async read() {
      const rows = await db.selectFrom('aa_config_documents').select(['name', 'document'])
        .where('name', 'in', [name, catalogueName]).execute();
      const operator = rows.find((row) => row.name === name)?.document;
      const catalogue = rows.find((row) => row.name === catalogueName)?.document;
      return { ...(operator === undefined ? {} : { operator }), ...(catalogue === undefined ? {} : { catalogue }) };
    },
    // READ COMMITTED whatever the server's default: each statement reads the latest commits, so the key read under
    // the access lock sees every key write the lock waited for, not a snapshot taken before it.
    transaction: (operation, transactionOptions) => db.transaction().setIsolationLevel('read committed').execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${name}))`.execute(trx);
      const rows = await trx.selectFrom('aa_config_documents').select(['name', 'document'])
        .where('name', 'in', [name, catalogueName]).forUpdate().execute();
      if (transactionOptions?.underAccessLock !== undefined) {
        if (options.lockedAccess !== true) await transactionOptions.underAccessLock(undefined);
        else {
          // Every access-store commit writes the metadata row: it inserts it in an empty store, else advances its
          // revision. A SHARE lock on the table holds both off until this publication commits. Plain reads of the
          // access store do not wait on it. The keys are read through this transaction, never another connection.
          await sql`LOCK TABLE aa_access_meta IN SHARE MODE`.execute(trx);
          await transactionOptions.underAccessLock(async () => (await sql<{ key_id: string; key_type: string; status: string; allowed_models: string[] | null; allowed_providers: string[] | null }>`
            SELECT key_id, key_type, status, allowed_models, allowed_providers FROM aa_access_keys ORDER BY key_id`.execute(trx)).rows
            .map((row) => ({ keyId: row.key_id, type: row.key_type as LockedAccessKeyScope['type'], status: row.status as LockedAccessKeyScope['status'],
              allowedModels: row.allowed_models, allowedProviders: row.allowed_providers })));
        }
      }
      const operator = rows.find((row) => row.name === name)?.document;
      const catalogue = rows.find((row) => row.name === catalogueName)?.document;
      const mutation = operation({ ...(operator === undefined ? {} : { operator }), ...(catalogue === undefined ? {} : { catalogue }) });
      if (mutation.catalogueBackup !== undefined) {
        const backup = mutation.catalogueBackup;
        const backupName = `${catalogueName}.${backupId(backup.id)}`;
        await trx.insertInto('aa_config_documents').values({ name: backupName, document: backup.document,
          revision: createHash('sha256').update(backup.document).digest('hex'), updated_at: sql`now()` })
          .onConflict((conflict) => conflict.column('name').doNothing()).execute();
        // Exact-name, byte-only comparison; backups never enter a document codec.
        const existing = await trx.selectFrom('aa_config_documents').select('document').where('name', '=', backupName).executeTakeFirstOrThrow();
        if (existing.document !== backup.document) throw new Error('catalogue backup collision');
      }
      for (const [documentName, text, before] of [[name, mutation.operator, operator], [catalogueName, mutation.catalogue, catalogue]] as const) {
        if (text === undefined || text === before) continue;
        const revision = createHash('sha256').update(text).digest('hex');
        await trx.insertInto('aa_config_documents').values({ name: documentName, document: text, revision, updated_at: sql`now()` })
          .onConflict((conflict) => conflict.column('name').doUpdateSet({ document: text, revision, updated_at: sql`now()` })).execute();
      }
      return mutation.result;
    }),
  };
}

function backupId(id: string): string {
  if (!/^(?:unreadable|replaced)-[0-9a-f]{16,64}$/u.test(id)) throw new Error('invalid catalogue backup identity');
  return id;
}
