// The audit journal on Postgres: an append-only event table whose sequence
// is allocated under a row lock on the journal row, so every replica of a
// fleet appends into one ordered stream. There is no single-writer marker
// and no segment rotation: the database is the shared writer, and retention
// is by age and an optional row cap. The fingerprint key is supplied by the
// gateway (a fleet must share one so a principal fingerprints identically on
// every replica).

import { createHmac, randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { JournalDegradedError, type AppendResult, type AuditJournal, type JournalEntry, type JournalHealth, type JournalRecord, type OwnerMarker } from '@tokedex/ports';
import type { Database } from './schema.js';

export interface PostgresAuditJournalOptions {
  /** Journal name; default `control`. */
  readonly name?: string;
  /** Per-open replica identity, reported in ownership and stamped on records' node. */
  readonly replicaId?: string;
  /** Hex or opaque key material for principal fingerprints; shared fleet-wide. */
  readonly fingerprintKey: string;
  readonly now?: () => Date;
  readonly validate?: (stampedRecord: Record<string, unknown>) => void;
  readonly retention?: {
    readonly maxAgeMs?: number;
    readonly maxEvents?: number;
  };
}

const DEFAULT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

interface JournalRow {
  readonly journal_id: string;
  readonly node_id: string;
  readonly generation: number;
  readonly last_sequence: number;
}

/**
 * Reads beyond the audit journal port, which the gateway's events API uses
 * where a backend offers them, so a page or a detail parses only the rows it
 * returns instead of every retained one.
 */
export interface PostgresJournalPagedReads {
  /** Entries before `sequence`, newest first, at most `limit`: a backward walk of the primary key. */
  readBefore(sequence: number, limit: number): Promise<ReadonlyArray<JournalEntry>>;
  /** The retained entry whose record carries this `eventId`, if any. */
  findByEventId(eventId: string): Promise<JournalEntry | undefined>;
}

/** Open (creating on first use) the named journal. */
export async function openPostgresAuditJournal(db: Kysely<Database>, options: PostgresAuditJournalOptions): Promise<AuditJournal & PostgresJournalPagedReads> {
  const name = options.name ?? 'control';
  const now = options.now ?? (() => new Date());
  const replicaId = options.replicaId ?? randomUUID();
  const maxAgeMs = options.retention?.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const maxEvents = options.retention?.maxEvents;

  await db
    .insertInto('aa_journals')
    .values({ name, journal_id: randomUUID(), node_id: randomUUID(), generation: 1, last_sequence: 0, created_at: sql`now()` })
    .onConflict((conflict) => conflict.column('name').doNothing())
    .execute();
  const meta = (await db.selectFrom('aa_journals').select(['journal_id', 'node_id', 'generation', 'last_sequence']).where('name', '=', name).executeTakeFirstOrThrow()) as JournalRow;
  const acquiredAt = now().toISOString();
  let closed = false;
  let health: JournalHealth = {
    degraded: false,
    degradedReason: null,
    recoveredTruncatedBytes: null,
    lastSequence: Number(meta.last_sequence),
    earliestSequence: null,
    activeSegmentBytes: 0,
    totalBytes: 0,
    segments: 1,
    generation: meta.generation,
    oldestRecordedAt: null,
  };

  async function refreshHealth(): Promise<void> {
    const agg = await db
      .selectFrom('aa_control_events')
      .select((eb) => [
        eb.fn.min('sequence').as('earliest'),
        eb.fn.max('sequence').as('latest'),
        eb.fn.count('sequence').as('n'),
        sql<number>`coalesce(sum(length(record)), 0)`.as('bytes'),
        eb.fn.min('recorded_at').as('oldest'),
      ])
      .where('journal_name', '=', name)
      .executeTakeFirstOrThrow();
    const row = await db.selectFrom('aa_journals').select(['generation', 'last_sequence']).where('name', '=', name).executeTakeFirstOrThrow();
    const oldest = agg.oldest;
    health = {
      degraded: false,
      degradedReason: null,
      recoveredTruncatedBytes: null,
      lastSequence: Number(row.last_sequence),
      earliestSequence: agg.earliest === null || agg.earliest === undefined ? null : Number(agg.earliest),
      activeSegmentBytes: Number(agg.bytes),
      totalBytes: Number(agg.bytes),
      segments: Number(agg.n) > 0 ? 1 : 0,
      generation: row.generation,
      oldestRecordedAt: oldest === null || oldest === undefined ? null : new Date(oldest as unknown as string | Date).toISOString(),
    };
  }
  await refreshHealth();

  const marker = (): OwnerMarker => ({
    ownerId: replicaId,
    ownerNodeId: meta.node_id,
    ownerReplicaId: replicaId,
    ownerLanguage: 'typescript',
    pid: process.pid,
    acquiredAt,
    heartbeatAt: now().toISOString(),
  });

  function toEntry(row: { sequence: number | string | bigint; record: string }): JournalEntry {
    return { sequence: Number(row.sequence), record: JSON.parse(row.record) as unknown };
  }

  return {
    journalId: meta.journal_id,
    nodeId: meta.node_id,
    replicaId,
    fingerprint(value) {
      if (value === '') return '';
      return createHmac('sha256', options.fingerprintKey).update(value).digest('hex');
    },
    async append(record: JournalRecord): Promise<AppendResult> {
      if (closed) throw new JournalDegradedError('journal is closed');
      const result = await db.transaction().execute(async (trx) => {
        const locked = await trx.selectFrom('aa_journals').select(['last_sequence']).where('name', '=', name).forUpdate().executeTakeFirstOrThrow();
        const sequence = Number(locked.last_sequence) + 1;
        const recordedAt = now().toISOString();
        const stamped = { ...record, journalId: meta.journal_id, sequence, recordedAt };
        // Validation runs inside the transaction: a refused record rolls back
        // and the sequence is not consumed.
        options.validate?.(stamped);
        const encoded = JSON.stringify(stamped);
        await trx.insertInto('aa_control_events').values({ journal_name: name, sequence, recorded_at: recordedAt, record: encoded }).execute();
        await trx.updateTable('aa_journals').set({ last_sequence: sequence }).where('name', '=', name).execute();
        return { journalId: meta.journal_id, sequence, recordedAt, bytes: Buffer.byteLength(encoded) };
      });
      // The append knows everything the aggregate would recount; a full
      // rescan of the journal per append grows with retention. Other
      // replicas' appends reach this view at the next open or prune.
      health = {
        ...health,
        lastSequence: result.sequence,
        earliestSequence: health.earliestSequence ?? result.sequence,
        activeSegmentBytes: health.activeSegmentBytes + result.bytes,
        totalBytes: health.totalBytes + result.bytes,
        segments: 1,
        oldestRecordedAt: health.oldestRecordedAt ?? result.recordedAt,
      };
      return { journalId: result.journalId, sequence: result.sequence, recordedAt: result.recordedAt };
    },
    async readAll() {
      const rows = await db.selectFrom('aa_control_events').select(['sequence', 'record']).where('journal_name', '=', name).orderBy('sequence', 'asc').execute();
      return rows.map(toEntry);
    },
    async readSince(sequence, limit) {
      let query = db.selectFrom('aa_control_events').select(['sequence', 'record']).where('journal_name', '=', name).where('sequence', '>', sequence).orderBy('sequence', 'asc');
      if (limit !== undefined) query = query.limit(limit);
      return (await query.execute()).map(toEntry);
    },
    async readBefore(sequence, limit) {
      let query = db.selectFrom('aa_control_events').select(['sequence', 'record']).where('journal_name', '=', name);
      if (Number.isFinite(sequence)) query = query.where('sequence', '<', sequence);
      return (await query.orderBy('sequence', 'desc').limit(limit).execute()).map(toEntry);
    },
    async findByEventId(eventId) {
      // The record is stored as the JSON it was appended as, so its eventId
      // appears verbatim; the database finds the few rows carrying that text
      // and only those are parsed here, then held to the exact field.
      const needle = `"eventId":${JSON.stringify(eventId)}`;
      const rows = await db.selectFrom('aa_control_events').select(['sequence', 'record']).where('journal_name', '=', name)
        .where(sql<boolean>`strpos(record, ${needle}) > 0`).orderBy('sequence', 'desc').execute();
      return rows.map(toEntry).find((entry) => (entry.record as { eventId?: unknown } | null)?.eventId === eventId);
    },
    health: () => health,
    ownership: () => ({ owned: !closed, ownerId: replicaId, self: closed ? null : marker(), conflict: null }),
    async prune() {
      const cutoff = new Date(now().getTime() - maxAgeMs).toISOString();
      await db.deleteFrom('aa_control_events').where('journal_name', '=', name).where('recorded_at', '<', new Date(cutoff)).execute();
      if (maxEvents !== undefined) {
        const keepFrom = await db.selectFrom('aa_control_events').select('sequence').where('journal_name', '=', name).orderBy('sequence', 'desc').offset(maxEvents).limit(1).executeTakeFirst();
        if (keepFrom !== undefined) {
          await db.deleteFrom('aa_control_events').where('journal_name', '=', name).where('sequence', '<=', keepFrom.sequence).execute();
        }
      }
      await refreshHealth();
    },
    async close() {
      closed = true;
    },
  };
}
