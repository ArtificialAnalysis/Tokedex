// The provider file store on Postgres: which key owns each file the gateway
// uploaded to a provider under its own provider key, and the uploads still
// open. Starting an upload checks the owner's ceilings and then writes, so it
// runs in a transaction under a per-owner advisory lock: two uploads from one
// owner cannot both take its last room. Different owners never contend, since
// the ceilings are per owner. Expired rows are swept on each write.

import { sql, type Kysely } from 'kysely';
import {
  ProviderFileCapacityError,
  ProviderFileRecordError,
  ProviderFileStoreUnavailableError,
  assertProviderFilePageRequest,
  assertProviderFileSessionUrl,
  assertProviderFileUpload,
  assertStoredProviderFile,
  decodeProviderFileCursor,
  decodeProviderFileResource,
  encodeProviderFileCursor,
  encodeProviderFileResource,
  resolveProviderFileCapacity,
  type ProviderFileCapacity,
  type ProviderFileStore,
  type StoredProviderFile,
} from '@tokedex/ports';
import type { Database, ProviderFileTable } from './schema.js';
import { reachable } from './unavailable.js';

export interface PostgresProviderFileStoreOptions extends Partial<ProviderFileCapacity> {
  readonly now?: () => number;
}

// A private lock class, apart from the migration lock and the continuation
// claim lock; the object id is the owner's hash.
const OWNER_LOCK_CLASS = 0x6161_6669;

function storedFile(row: ProviderFileTable): StoredProviderFile {
  return {
    ownerKey: row.owner_key,
    name: row.name,
    account: row.account,
    sizeBytes: Number(row.size_bytes),
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    resource: decodeProviderFileResource(row.resource),
  };
}

export function createPostgresProviderFileStore(db: Kysely<Database>, options: PostgresProviderFileStoreOptions = {}): ProviderFileStore {
  const now = options.now ?? Date.now;
  const { maxFilesPerOwner, maxBytesPerOwner } = resolveProviderFileCapacity(options);
  const unavailable = (cause: unknown) => new ProviderFileStoreUnavailableError(cause);
  const run = <T>(body: () => Promise<T>) => reachable(body, unavailable);

  const sweep = async (trx: Kysely<Database>, ownerKey: string, at: number): Promise<void> => {
    await trx.deleteFrom('aa_provider_files').where('owner_key', '=', ownerKey).where('expires_at', '<=', at).execute();
    await trx.deleteFrom('aa_provider_file_uploads').where('owner_key', '=', ownerKey).where('expires_at', '<=', at).execute();
  };

  return {
    beginUpload: (upload) => run(async () => {
      assertProviderFileUpload(upload);
      await db.transaction().execute(async (trx) => {
        await sql`SELECT pg_advisory_xact_lock(${OWNER_LOCK_CLASS}::int, hashtext(${upload.ownerKey}))`.execute(trx);
        await sweep(trx, upload.ownerKey, now());
        const { rows } = await sql<{ files: string; bytes: string }>`
          SELECT
            (SELECT COUNT(*) FROM aa_provider_files WHERE owner_key = ${upload.ownerKey})
              + (SELECT COUNT(*) FROM aa_provider_file_uploads WHERE owner_key = ${upload.ownerKey}) AS files,
            (SELECT COALESCE(SUM(size_bytes), 0) FROM aa_provider_files WHERE owner_key = ${upload.ownerKey})
              + (SELECT COALESCE(SUM(declared_bytes), 0) FROM aa_provider_file_uploads WHERE owner_key = ${upload.ownerKey}) AS bytes
        `.execute(trx);
        const usage = rows[0]!;
        if (Number(usage.files) + 1 > maxFilesPerOwner || Number(usage.bytes) + upload.declaredBytes > maxBytesPerOwner) {
          throw new ProviderFileCapacityError();
        }
        await trx.insertInto('aa_provider_file_uploads').values({
          owner_key: upload.ownerKey,
          upload_id: upload.uploadId,
          account: upload.account,
          session_url: upload.sessionUrl ?? '',
          declared_bytes: upload.declaredBytes,
          created_at: upload.createdAt,
          expires_at: upload.expiresAt,
        }).execute();
      });
    }),

    activateUpload: (ownerKey, uploadId, sessionUrl) => run(async () => {
      assertProviderFileSessionUrl(sessionUrl);
      const changed = await db.updateTable('aa_provider_file_uploads').set({ session_url: sessionUrl })
        .where('owner_key', '=', ownerKey).where('upload_id', '=', uploadId)
        .where('session_url', '=', '').where('expires_at', '>', now()).executeTakeFirst();
      return Number(changed.numUpdatedRows) === 1;
    }),

    getUpload: (ownerKey, uploadId) => run(async () => {
      const row = await db.selectFrom('aa_provider_file_uploads').selectAll()
        .where('owner_key', '=', ownerKey).where('upload_id', '=', uploadId).where('expires_at', '>', now())
        .where('session_url', '!=', '')
        .executeTakeFirst();
      return row === undefined ? undefined : {
        ownerKey: row.owner_key,
        uploadId: row.upload_id,
        account: row.account,
        sessionUrl: row.session_url,
        declaredBytes: Number(row.declared_bytes),
        createdAt: Number(row.created_at),
        expiresAt: Number(row.expires_at),
      };
    }),

    completeUpload: (ownerKey, uploadId, file) => run(async () => {
      assertStoredProviderFile(file);
      if (file.ownerKey !== ownerKey) throw new ProviderFileRecordError('a completed upload must belong to its owner');
      const resource = encodeProviderFileResource(file.resource);
      return db.transaction().execute(async (trx) => {
        const removed = await trx.deleteFrom('aa_provider_file_uploads')
          .where('owner_key', '=', ownerKey).where('upload_id', '=', uploadId).where('expires_at', '>', now())
          .where('account', '=', file.account).where('session_url', '!=', '')
          .executeTakeFirst();
        if (Number(removed.numDeletedRows) === 0) return false;
        const written = await trx.insertInto('aa_provider_files').values({
          owner_key: file.ownerKey,
          name: file.name,
          account: file.account,
          size_bytes: file.sizeBytes,
          created_at: file.createdAt,
          expires_at: file.expiresAt,
          resource,
        }).onConflict((conflict) => conflict.columns(['owner_key', 'name']).doUpdateSet({
          size_bytes: file.sizeBytes,
          created_at: file.createdAt,
          expires_at: file.expiresAt,
          resource,
        }).where('aa_provider_files.account', '=', file.account)).executeTakeFirst();
        return Number(written.numInsertedOrUpdatedRows) === 1;
      });
    }),

    abandonUpload: (ownerKey, uploadId) => run(async () => {
      await db.deleteFrom('aa_provider_file_uploads').where('owner_key', '=', ownerKey).where('upload_id', '=', uploadId).execute();
    }),

    getFile: (ownerKey, name) => run(async () => {
      const row = await db.selectFrom('aa_provider_files').selectAll()
        .where('owner_key', '=', ownerKey).where('name', '=', name).where('expires_at', '>', now())
        .executeTakeFirst();
      return row === undefined ? undefined : storedFile(row);
    }),

    refreshFile: (file) => run(async () => {
      assertStoredProviderFile(file);
      await db.updateTable('aa_provider_files')
        .set({ resource: encodeProviderFileResource(file.resource), expires_at: file.expiresAt })
        .where('owner_key', '=', file.ownerKey).where('name', '=', file.name)
        .where('account', '=', file.account)
        .execute();
    }),

    listFiles: (ownerKey, page) => run(async () => {
      assertProviderFilePageRequest(page);
      const cursor = page.pageToken === undefined ? undefined : decodeProviderFileCursor(page.pageToken);
      if (page.pageToken !== undefined && cursor === undefined) throw new ProviderFileRecordError('pageToken is invalid');
      let query = db.selectFrom('aa_provider_files').selectAll()
        .where('owner_key', '=', ownerKey).where('expires_at', '>', now());
      if (page.account !== undefined) query = query.where('account', '=', page.account);
      // Newest first, then by name descending in byte order, as the engine's
      // cursor compares: the row after the cursor is older, or as old with a
      // smaller name.
      if (cursor !== undefined) {
        query = query.where((eb) => eb.or([
          eb('created_at', '<', cursor.createdAt),
          eb.and([eb('created_at', '=', cursor.createdAt), sql<boolean>`name COLLATE "C" < ${cursor.name}`]),
        ]));
      }
      const rows = await query.orderBy('created_at', 'desc').orderBy(sql`name COLLATE "C"`, 'desc').limit(page.pageSize + 1).execute();
      const files = rows.slice(0, page.pageSize).map(storedFile);
      const last = files.at(-1);
      return rows.length > page.pageSize && last !== undefined ? { files, nextPageToken: encodeProviderFileCursor(last) } : { files };
    }),

    deleteFile: (ownerKey, name, account) => run(async () => {
      let query = db.deleteFrom('aa_provider_files')
        .where('owner_key', '=', ownerKey).where('name', '=', name).where('expires_at', '>', now());
      if (account !== undefined) query = query.where('account', '=', account);
      const removed = await query.executeTakeFirst();
      return Number(removed.numDeletedRows) > 0;
    }),
  };
}
