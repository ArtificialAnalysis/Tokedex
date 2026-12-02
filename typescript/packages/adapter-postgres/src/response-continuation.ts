// The response continuation store on Postgres: `previous_response_id` and
// `store: true` records, plus the write reservations the compiled runtime
// takes before it promises storage and opens an upstream stream.
//
// A reservation holds capacity, so a live one is counted against the ceilings
// exactly as a record is — that is the whole point of the port: a readiness
// probe cannot safely reserve aggregate retention. Reservations live in their
// own table and both are swept on expiry.
//
// Claiming capacity is read-then-write, so it runs inside a transaction under
// an advisory lock. The lock is store-wide, not per-owner: the aggregate
// ceilings are read across every owner, so two owners claiming concurrently
// would both see the same last store slot and both take it. A claim is a
// handful of indexed statements; the two-argument lock form keeps this out of
// the space the migration lock uses.

import { sql, type Kysely } from 'kysely';
import {
  ResponseContinuationBoundsError,
  ResponseContinuationCapacityError,
  ResponseContinuationCorruptError,
  assertResponseContinuationKey,
  assertResponseContinuationFits,
  assertResponseContinuationWriteRequest,
  encodeResponseContinuationRecord,
  guardResponseContinuationStore,
  parseStoredResponseContinuation,
  resolveResponseContinuationCapacity,
  responseContinuationByteLength,
  type ReservableResponseContinuationStore,
  type ResponseContinuationCapacityOptions,
  type ResponseContinuationCapacityScope,
  type ResponseContinuationWriteReservation,
  type StoredResponseContinuation,
} from '@tokedex/engine';
import type { Database } from './schema.js';

export interface PostgresResponseContinuationOptions extends ResponseContinuationCapacityOptions {
  readonly now?: () => number;
}

// A private class and object id for the capacity-claim lock, so it can never
// collide with the single-argument lock `runMigrations` holds.
const CLAIM_LOCK_CLASS = 0x6161_726f;
const CLAIM_LOCK_ID = 0x7263_6170;

interface Usage {
  readonly ownerRecords: number;
  readonly ownerBytes: number;
  readonly ownerHeld: number;
  readonly ownerHeldBytes: number;
  readonly storeRecords: number;
  readonly storeBytes: number;
}

export function createPostgresResponseContinuationStore(
  db: Kysely<Database>,
  options: PostgresResponseContinuationOptions = {},
): ReservableResponseContinuationStore {
  const now = options.now ?? Date.now;
  const capacity = resolveResponseContinuationCapacity(options);
  const { maxRecords, maxRecordsPerOwner, maxBytes, maxBytesPerOwner } = capacity;

  const sweep = async (trx: Kysely<Database>, at: number): Promise<void> => {
    await trx.deleteFrom('aa_response_continuations').where('expires_at', '<=', at).execute();
    await trx.deleteFrom('aa_response_continuation_reservations').where('expires_at', '<=', at).execute();
  };

  const readUsage = async (trx: Kysely<Database>, ownerKey: string): Promise<Usage> => {
    const { rows } = await sql<{
      owner_records: string; owner_bytes: string; owner_held: string;
      owner_held_bytes: string; store_records: string; store_bytes: string;
    }>`
      SELECT
        (SELECT COUNT(*) FROM aa_response_continuations WHERE owner_key = ${ownerKey}) AS owner_records,
        (SELECT COALESCE(SUM(octet_length(record)), 0) FROM aa_response_continuations WHERE owner_key = ${ownerKey}) AS owner_bytes,
        (SELECT COUNT(*) FROM aa_response_continuation_reservations WHERE owner_key = ${ownerKey}) AS owner_held,
        (SELECT COALESCE(SUM(maximum_bytes), 0) FROM aa_response_continuation_reservations WHERE owner_key = ${ownerKey}) AS owner_held_bytes,
        (SELECT COUNT(*) FROM aa_response_continuations) + (SELECT COUNT(*) FROM aa_response_continuation_reservations) AS store_records,
        (SELECT COALESCE(SUM(octet_length(record)), 0) FROM aa_response_continuations)
          + (SELECT COALESCE(SUM(maximum_bytes), 0) FROM aa_response_continuation_reservations) AS store_bytes
    `.execute(trx);
    const row = rows[0]!;
    return {
      ownerRecords: Number(row.owner_records) + Number(row.owner_held),
      ownerBytes: Number(row.owner_bytes) + Number(row.owner_held_bytes),
      ownerHeld: Number(row.owner_held),
      ownerHeldBytes: Number(row.owner_held_bytes),
      storeRecords: Number(row.store_records),
      storeBytes: Number(row.store_bytes),
    };
  };

  /**
   * Hold room for `bytes` under this owner, evicting the owner's own records
   * if that is what it takes. Mirrors the engine's in-memory `claimCapacity`:
   * a live reservation and another owner's records are never evicted, so a
   * write they block is refused before anything is deleted. Postgres breaks a
   * tie on equal expiry by response id rather than by write order.
   */
  const claimCapacity = async (
    trx: Kysely<Database>,
    ownerKey: string,
    bytes: number,
    replacingResponseId?: string,
  ): Promise<void> => {
    const replaced = replacingResponseId === undefined
      ? undefined
      : await trx
        .selectFrom('aa_response_continuations')
        .select(sql<string>`octet_length(record)`.as('bytes'))
        .where('owner_key', '=', ownerKey)
        .where('response_id', '=', replacingResponseId)
        .executeTakeFirst();
    const replacedRecords = replaced === undefined ? 0 : 1;
    const replacedBytes = replaced === undefined ? 0 : Number(replaced.bytes);

    const measured = await readUsage(trx, ownerKey);
    // What the write must fit into: usage with the record it replaces already
    // taken out, since that one is about to go.
    let usage: Usage = {
      ...measured,
      ownerRecords: measured.ownerRecords - replacedRecords,
      ownerBytes: measured.ownerBytes - replacedBytes,
      storeRecords: measured.storeRecords - replacedRecords,
      storeBytes: measured.storeBytes - replacedBytes,
    };

    const exceeds = (at: Usage): ResponseContinuationCapacityScope | undefined => {
      if (at.ownerRecords + 1 > maxRecordsPerOwner || at.ownerBytes + bytes > maxBytesPerOwner) return 'owner';
      if (at.storeRecords + 1 > maxRecords || at.storeBytes + bytes > maxBytes) return 'store';
      return undefined;
    };

    // Eviction can only free this owner's committed records, so the floor the
    // write has to clear is what stays put: the owner's live reservations, and
    // store-wide everything except those same records. If it cannot fit even
    // then, refuse before deleting anything.
    const sparable = usage.ownerRecords - usage.ownerHeld;
    const sparableBytes = usage.ownerBytes - usage.ownerHeldBytes;
    const blocked = exceeds({
      ...usage,
      ownerRecords: usage.ownerHeld,
      ownerBytes: usage.ownerHeldBytes,
      storeRecords: usage.storeRecords - sparable,
      storeBytes: usage.storeBytes - sparableBytes,
    });
    if (blocked !== undefined) throw new ResponseContinuationCapacityError(blocked);

    // One statement per eviction, and the deltas are applied locally: the
    // aggregate re-read costs several full scans and is held under the
    // store-wide lock. Only `release` runs outside that lock and it can only
    // free capacity, so tracking locally is conservative — at worst it evicts
    // one record more than a re-read would have.
    for (let scope = exceeds(usage); scope !== undefined; scope = exceeds(usage)) {
      const victim = await sql<{ bytes: string }>`
        DELETE FROM aa_response_continuations
        WHERE (owner_key, response_id) = (
          SELECT owner_key, response_id FROM aa_response_continuations
          WHERE owner_key = ${ownerKey}
            ${replacingResponseId === undefined ? sql`` : sql`AND response_id <> ${replacingResponseId}`}
          ORDER BY expires_at ASC, response_id ASC
          LIMIT 1
        )
        RETURNING octet_length(record) AS bytes
      `.execute(trx);
      const freed = victim.rows[0];
      if (freed === undefined) throw new ResponseContinuationCapacityError(scope);
      const freedBytes = Number(freed.bytes);
      usage = {
        ...usage,
        ownerRecords: usage.ownerRecords - 1,
        ownerBytes: usage.ownerBytes - freedBytes,
        storeRecords: usage.storeRecords - 1,
        storeBytes: usage.storeBytes - freedBytes,
      };
    }
  };

  // Everything that claims or releases capacity runs under this one lock, so
  // no concurrent claim — whatever owner it is for — can read the same free
  // slot. Scoping it per owner would leave the store-wide ceilings unguarded.
  const withClaimLock = async <T>(action: (trx: Kysely<Database>) => Promise<T>): Promise<T> =>
    db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(${CLAIM_LOCK_CLASS}::int, ${CLAIM_LOCK_ID}::int)`.execute(trx);
      return action(trx);
    });

  return {
    async get(responseId, ownerKey) {
      assertResponseContinuationKey(responseId, 'Response continuation ID');
      assertResponseContinuationKey(ownerKey, 'Response continuation owner');
      const row = await guardResponseContinuationStore(async () =>
        db
          .selectFrom('aa_response_continuations')
          .select(['record', 'expires_at'])
          .where('owner_key', '=', ownerKey)
          .where('response_id', '=', responseId)
          .executeTakeFirst(),
      );
      if (row === undefined) return undefined;
      if (Number(row.expires_at) <= now()) return undefined;
      const record = parseStoredResponseContinuation(row.record);
      if (record.ownerKey !== ownerKey || record.responseId !== responseId) {
        throw new ResponseContinuationCorruptError(new TypeError('Stored response continuation identity is invalid.'));
      }
      return record;
    },

    async put(record) {
      const encoded = encodeResponseContinuationRecord(record);
      const bytes = responseContinuationByteLength(encoded);
      assertResponseContinuationFits(bytes, capacity);
      await guardResponseContinuationStore(async () =>
        withClaimLock(async (trx) => {
          const at = now();
          await sweep(trx, at);
          await claimCapacity(trx, record.ownerKey, bytes, record.responseId);
          await trx
            .insertInto('aa_response_continuations')
            .values({ owner_key: record.ownerKey, response_id: record.responseId, expires_at: record.expiresAt, record: encoded })
            .onConflict((conflict) =>
              conflict.columns(['owner_key', 'response_id']).doUpdateSet({ expires_at: record.expiresAt, record: encoded }),
            )
            .execute();
        }),
      );
    },

    async reserveWrite(request) {
      assertResponseContinuationWriteRequest(request, now);
      const { ownerKey, maximumBytes, expiresAt } = request;
      assertResponseContinuationFits(maximumBytes, capacity);
      const reservationId = crypto.randomUUID();
      await guardResponseContinuationStore(async () =>
        withClaimLock(async (trx) => {
          const at = now();
          await sweep(trx, at);
          await claimCapacity(trx, ownerKey, maximumBytes);
          await trx
            .insertInto('aa_response_continuation_reservations')
            .values({ reservation_id: reservationId, owner_key: ownerKey, maximum_bytes: maximumBytes, expires_at: expiresAt })
            .execute();
        }),
      );

      let state: 'active' | 'committing' | 'committed' | 'released' = 'active';
      const release = async (): Promise<void> => {
        if (state !== 'active') return;
        state = 'released';
        await guardResponseContinuationStore(async () => {
          await db
            .deleteFrom('aa_response_continuation_reservations')
            .where('reservation_id', '=', reservationId)
            .where('owner_key', '=', ownerKey)
            .execute();
        });
      };

      return Object.freeze({
        commit: async (record: StoredResponseContinuation): Promise<void> => {
          if (state !== 'active') throw new ResponseContinuationCapacityError();
          if (record.ownerKey !== ownerKey) throw new ResponseContinuationCapacityError();
          const encoded = encodeResponseContinuationRecord(record);
          if (responseContinuationByteLength(encoded) > maximumBytes) throw new ResponseContinuationBoundsError();
          const at = now();
          if (at >= expiresAt) {
            await release();
            throw new ResponseContinuationCapacityError();
          }
          state = 'committing';
          try {
            await guardResponseContinuationStore(async () =>
              withClaimLock(async (trx) => {
                // The reservation is the claim on this capacity, so the record
                // takes its place and no ceiling is re-tested. Its row going
                // missing means it expired or was released: the promise is
                // gone and the write has nothing holding room for it.
                const held = await trx
                  .deleteFrom('aa_response_continuation_reservations')
                  .where('reservation_id', '=', reservationId)
                  .where('owner_key', '=', ownerKey)
                  .where('expires_at', '>', at)
                  .returning('reservation_id')
                  .executeTakeFirst();
                if (held === undefined) throw new ResponseContinuationCapacityError();
                await trx
                  .insertInto('aa_response_continuations')
                  .values({ owner_key: record.ownerKey, response_id: record.responseId, expires_at: record.expiresAt, record: encoded })
                  .onConflict((conflict) =>
                    conflict.columns(['owner_key', 'response_id']).doUpdateSet({ expires_at: record.expiresAt, record: encoded }),
                  )
                  .execute();
              }),
            );
            state = 'committed';
          } catch (error) {
            state = 'active';
            await release().catch(() => undefined);
            throw error;
          }
        },
        release,
      } satisfies ResponseContinuationWriteReservation);
    },
  };
}
