import { createHash } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { ConfigDocumentPairStore } from '@tokedex/ports';
import type { Database } from './schema.js';

export function createPostgresConfigDocumentPairStore(
  db: Kysely<Database>,
  options: { readonly location: string; readonly name?: string },
): ConfigDocumentPairStore {
  const name = options.name ?? 'gateway';
  const catalogueName = `${name}.catalogue`;
  return {
    location: `${options.location} document ${name}`,
    catalogueLocation: `${options.location} document ${catalogueName}`,
    catalogueBackupLocation: (id) => `${catalogueName}.${backupId(id)}`,
    async read() {
      const rows = await db.selectFrom('aa_config_documents').select(['name', 'document'])
        .where('name', 'in', [name, catalogueName]).execute();
      const operator = rows.find((row) => row.name === name)?.document;
      const catalogue = rows.find((row) => row.name === catalogueName)?.document;
      return { ...(operator === undefined ? {} : { operator }), ...(catalogue === undefined ? {} : { catalogue }) };
    },
    transaction: (operation) => db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${name}))`.execute(trx);
      const rows = await trx.selectFrom('aa_config_documents').select(['name', 'document'])
        .where('name', 'in', [name, catalogueName]).forUpdate().execute();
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
  if (!/^unreadable-[0-9a-f]{16,64}$/u.test(id)) throw new Error('invalid catalogue backup identity');
  return id;
}
