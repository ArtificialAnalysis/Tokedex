// The provider continuation lease store on Postgres: leases with their
// lookup keys in a side table, with an expiry the reads honour and the writes
// sweep. It mirrors the managed worker's D1 store so the two gateway variants keep the
// same bounds. The response continuation store, which carries its own
// capacity ledger and reservations, lives in `response-continuation.ts`.

import { sql, type Kysely } from 'kysely';
import { cloneProviderContinuationLease, type ContinuationLeaseLookup, type ContinuationLeaseStore, type ProviderContinuationLease } from '@tokedex/core/ir';
import {
  assertLeaseBounds,
  encodedLeaseKeys,
  encodedLookupKeys,
  parseContinuationLease,
  parseContinuationLookupKey,
  pruneReplayItems,
} from '@tokedex/engine';
import type { Database } from './schema.js';

export interface ContinuationStoreOptions {
  readonly now?: () => number;
}

// Housekeeping cadence for expired lease rows.
const SWEEP_INTERVAL_MS = 60_000;

/**
 * Postgres `text` cannot hold a NUL byte, and both the canonical lookup-key
 * id and the compiled public model group namespace join their parts with
 * one, so those columns store a base64url form. The encoding is total and
 * injective, and a stored value is only ever compared against another stored
 * value, so de-duplication, conflict detection and `consume()` matching keep
 * the semantics `continuationKeyId` and the namespace define.
 */
function storedText(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url');
}

export function createPostgresContinuationLeaseStore(db: Kysely<Database>, options: ContinuationStoreOptions = {}): ContinuationLeaseStore {
  const now = options.now ?? Date.now;

  // Expired leases and their keys go first, then any lease left without keys.
  // Reads already filter on expiry, so the sweep is housekeeping that runs at
  // most once per interval rather than three statements on every request.
  let lastSweptAt = Number.NEGATIVE_INFINITY;
  async function sweep(trx: Kysely<Database>): Promise<void> {
    const at = now();
    if (at - lastSweptAt < SWEEP_INTERVAL_MS) return;
    lastSweptAt = at;
    await trx
      .deleteFrom('aa_continuation_keys')
      .where('lease_id', 'in', (eb) => eb.selectFrom('aa_continuation_leases').select('lease_id').where('expires_at', '<=', at))
      .execute();
    await trx.deleteFrom('aa_continuation_leases').where('expires_at', '<=', at).execute();
    await deleteOrphanLeases(trx);
  }

  // A lease left without lookup keys is unreachable; drop it (optionally
  // sparing the lease being written, whose keys land right after).
  async function deleteOrphanLeases(trx: Kysely<Database>, exceptLeaseId?: string): Promise<void> {
    let query = trx
      .deleteFrom('aa_continuation_leases')
      .where((eb) =>
        eb.not(eb.exists(eb.selectFrom('aa_continuation_keys').select('lease_id').whereRef('aa_continuation_keys.lease_id', '=', 'aa_continuation_leases.lease_id')))
      );
    if (exceptLeaseId !== undefined) query = query.where('lease_id', '!=', exceptLeaseId);
    await query.execute();
  }

  return {
    async put(lease) {
      lease = cloneProviderContinuationLease(lease);
      const keys = encodedLeaseKeys(lease.keys);
      const encoded = assertLeaseBounds(lease, keys);
      await db.transaction().execute(async (trx) => {
        await sweep(trx);
        const ids = keys.map((key) => storedText(key.id));
        const group = storedText(lease.publicModelGroup);
        // Replace this lease's keys and steal any of its lookup keys another
        // lease of the same owner and group still holds.
        await trx
          .deleteFrom('aa_continuation_keys')
          .where((eb) =>
            eb.or([
              eb('lease_id', '=', lease.leaseId),
              eb('lease_id', 'in', (sub) =>
                sub
                  .selectFrom('aa_continuation_keys')
                  .select('lease_id')
                  .where('owner_key', '=', lease.ownerKey)
                  .where('public_model_group', '=', group)
                  .where('lookup_key', 'in', ids)
              ),
            ])
          )
          .execute();
        await deleteOrphanLeases(trx, lease.leaseId);
        await trx
          .insertInto('aa_continuation_leases')
          .values({ lease_id: lease.leaseId, owner_key: lease.ownerKey, public_model_group: group, lease_json: encoded, expires_at: lease.expiresAt })
          .onConflict((conflict) =>
            conflict.column('lease_id').doUpdateSet({ owner_key: lease.ownerKey, public_model_group: group, lease_json: encoded, expires_at: lease.expiresAt })
          )
          .execute();
        await trx
          .insertInto('aa_continuation_keys')
          .values(keys.map((key) => ({ owner_key: lease.ownerKey, public_model_group: group, lookup_key: storedText(key.id), lease_id: lease.leaseId, key_json: key.json })))
          .execute();
      });
    },

    async resolve(lookup: ContinuationLeaseLookup) {
      // A long history names the calls of many leases, so one statement takes
      // the whole lookup as an array: one round trip and one snapshot.
      const ids = encodedLookupKeys(lookup.keys).map((key) => storedText(key.id));
      if (ids.length === 0) return [];
      const at = now();
      const rows = await db
        .selectFrom('aa_continuation_leases as leases')
        .innerJoin('aa_continuation_keys as keys', 'keys.lease_id', 'leases.lease_id')
        .select(['leases.lease_id', 'leases.lease_json', 'keys.key_json'])
        .where('leases.lease_id', 'in', (eb) =>
          eb
            .selectFrom('aa_continuation_keys')
            .select('lease_id')
            .where('owner_key', '=', lookup.ownerKey)
            .where('public_model_group', '=', storedText(lookup.publicModelGroup))
            .where('lookup_key', '=', sql<string>`any(${ids}::text[])`)
        )
        .where('leases.expires_at', '>', at)
        .orderBy('leases.lease_id')
        .orderBy('keys.lookup_key')
        .execute();
      const leases = new Map<string, ProviderContinuationLease>();
      for (const row of rows) {
        const existing = leases.get(row.lease_id);
        const lease = existing ?? parseContinuationLease(row.lease_json);
        const key = parseContinuationLookupKey(JSON.parse(row.key_json) as unknown);
        leases.set(row.lease_id, { ...lease, keys: [...lease.keys, key] });
      }
      return [...leases.values()].map(pruneReplayItems);
    },

    async consume(lookup: ContinuationLeaseLookup) {
      if (lookup.keys.length === 0) return;
      const ids = encodedLookupKeys(lookup.keys).map((key) => storedText(key.id));
      await db.transaction().execute(async (trx) => {
        if (ids.length > 0) {
          await trx
            .deleteFrom('aa_continuation_keys')
            .where('owner_key', '=', lookup.ownerKey)
            .where('public_model_group', '=', storedText(lookup.publicModelGroup))
            .where('lookup_key', '=', sql<string>`any(${ids}::text[])`)
            .execute();
        }
        await sweep(trx);
      });
    },
  };
}
