// The audit journal port: the append-only record of every control-plane
// mutation. The mutation coordinator writes an intent before a change and a
// terminal after it; the events API reads. A record is an opaque JSON object;
// the journal stamps only its own plumbing fields (`journalId`, `sequence`,
// `recordedAt`).
//
// Every method that touches storage is asynchronous, because a shared
// backend is. `health()` and `ownership()` are synchronous snapshots of what
// the journal last learned, so a status endpoint never blocks on a round
// trip.

export type JournalRecord = Record<string, unknown>;

export interface AppendResult {
  readonly journalId: string;
  readonly sequence: number;
  readonly recordedAt: string;
}

export interface JournalEntry {
  readonly sequence: number;
  readonly record: unknown;
}

export interface JournalHealth {
  /** True once the journal has unreadable interior state; mutations must fail closed. */
  readonly degraded: boolean;
  readonly degradedReason: string | null;
  /** Bytes of a truncated final record quarantined at open (file journals), else null. */
  readonly recoveredTruncatedBytes: number | null;
  readonly lastSequence: number;
  readonly earliestSequence: number | null;
  readonly activeSegmentBytes: number;
  readonly totalBytes: number;
  readonly segments: number;
  /** Bumped by a journal repair; 1 for a fresh journal. */
  readonly generation: number;
  /** RFC-3339 recordedAt of the earliest retained event, or null when empty. */
  readonly oldestRecordedAt: string | null;
}

/** The writer holding a single-writer journal; shared backends report themselves as owner. */
export interface OwnerMarker {
  readonly ownerId: string;
  readonly ownerNodeId: string;
  readonly ownerReplicaId: string;
  readonly ownerLanguage: string;
  readonly pid: number;
  readonly acquiredAt: string;
  readonly heartbeatAt: string;
}

export interface OwnershipStatus {
  /** True when THIS handle may append. */
  readonly owned: boolean;
  readonly ownerId: string;
  readonly self: OwnerMarker | null;
  /** The live conflicting owner when `owned` is false, else null. */
  readonly conflict: OwnerMarker | null;
}

export class JournalWriteConflictError extends Error {
  readonly conflict: OwnerMarker | null;
  constructor(conflict: OwnerMarker | null) {
    super('control-event journal is owned by another writer; this process is read-only for mutations');
    this.name = 'JournalWriteConflictError';
    this.conflict = conflict;
  }
}

export class JournalDegradedError extends Error {
  constructor(reason: string) {
    super(`control-event journal is degraded: ${reason}`);
    this.name = 'JournalDegradedError';
  }
}

export interface AuditJournal {
  readonly journalId: string;
  /** Stable install identity; survives a journal repair. */
  readonly nodeId: string;
  /** Per-open replica identity. */
  readonly replicaId: string;
  /**
   * Keyed, non-reversible fingerprint of a principal or secret under the
   * install's fingerprint key. Empty input yields the empty string.
   */
  fingerprint(value: string): string;
  /** Append one record, stamping the plumbing fields. Rejects when degraded or not owned. */
  append(record: JournalRecord): Promise<AppendResult>;
  /** Every retained entry in ascending sequence order. */
  readAll(): Promise<ReadonlyArray<JournalEntry>>;
  /** Entries with a sequence strictly greater than `sequence`, ascending, at most `limit`. */
  readSince(sequence: number, limit?: number): Promise<ReadonlyArray<JournalEntry>>;
  health(): JournalHealth;
  ownership(): OwnershipStatus;
  /** Retention prune (age and total size), oldest first. */
  prune(): Promise<void>;
  close(): Promise<void>;
}

export interface InMemoryAuditJournalOptions {
  readonly journalId?: string;
  readonly nodeId?: string;
  readonly replicaId?: string;
  readonly now?: () => Date;
  /** The keyed fingerprint; the caller supplies the HMAC so this module stays runtime-neutral. */
  readonly fingerprint?: (value: string) => string;
  /** Append-boundary gate over the stamped record; throwing rejects the append. */
  readonly validate?: (stampedRecord: Record<string, unknown>) => void;
  readonly maxEvents?: number;
}

/**
 * The reference journal: an array in memory, always owned, never degraded.
 * Retention keeps at most `maxEvents` entries (oldest first).
 */
export function createInMemoryAuditJournal(options: InMemoryAuditJournalOptions = {}): AuditJournal {
  const now = options.now ?? (() => new Date());
  const journalId = options.journalId ?? `memory-${Math.random().toString(36).slice(2, 10)}`;
  const nodeId = options.nodeId ?? 'memory';
  const replicaId = options.replicaId ?? `${nodeId}-replica`;
  const fingerprint = options.fingerprint ?? ((value: string) => (value === '' ? '' : `unkeyed:${value.length}`));
  const entries: Array<{ readonly sequence: number; readonly record: Record<string, unknown> }> = [];
  let lastSequence = 0;
  let closed = false;
  const acquiredAt = now().toISOString();
  const marker = (): OwnerMarker => ({
    ownerId: replicaId,
    ownerNodeId: nodeId,
    ownerReplicaId: replicaId,
    ownerLanguage: 'typescript',
    pid: 0,
    acquiredAt,
    heartbeatAt: now().toISOString(),
  });

  return {
    journalId,
    nodeId,
    replicaId,
    fingerprint,
    async append(record) {
      if (closed) throw new JournalDegradedError('journal is closed');
      const sequence = lastSequence + 1;
      const recordedAt = now().toISOString();
      const stamped = { ...record, journalId, sequence, recordedAt };
      options.validate?.(stamped);
      entries.push({ sequence, record: stamped });
      lastSequence = sequence;
      if (options.maxEvents !== undefined && entries.length > options.maxEvents) {
        entries.splice(0, entries.length - options.maxEvents);
      }
      return { journalId, sequence, recordedAt };
    },
    async readAll() {
      return entries.map((entry) => ({ sequence: entry.sequence, record: entry.record }));
    },
    async readSince(sequence, limit) {
      const after = entries.filter((entry) => entry.sequence > sequence);
      return (limit === undefined ? after : after.slice(0, limit)).map((entry) => ({ sequence: entry.sequence, record: entry.record }));
    },
    health() {
      const totalBytes = entries.reduce((sum, entry) => sum + JSON.stringify(entry.record).length + 1, 0);
      const earliest = entries[0];
      return {
        degraded: false,
        degradedReason: null,
        recoveredTruncatedBytes: null,
        lastSequence,
        earliestSequence: earliest?.sequence ?? null,
        activeSegmentBytes: totalBytes,
        totalBytes,
        segments: entries.length > 0 ? 1 : 0,
        generation: 1,
        oldestRecordedAt: typeof earliest?.record['recordedAt'] === 'string' ? (earliest.record['recordedAt'] as string) : null,
      };
    },
    ownership() {
      return { owned: !closed, ownerId: replicaId, self: closed ? null : marker(), conflict: null };
    },
    async prune() {
      if (options.maxEvents !== undefined && entries.length > options.maxEvents) {
        entries.splice(0, entries.length - options.maxEvents);
      }
    },
    async close() {
      closed = true;
    },
  };
}
