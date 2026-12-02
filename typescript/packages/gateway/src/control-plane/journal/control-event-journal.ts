// The local control-event journal — FILE LAYER (OBS1).
//
// SCOPE: this module is the CONTRACT-INDEPENDENT half of OBS1 — the append-only
// JSONL journal beside the config store: directory layout, owner-only perms, a
// per-install HMAC `fingerprint.key`, sequence allocation, newline-as-commit with
// fsync, size/day rotation, age/byte retention, and truncated-tail recovery +
// interior-corruption quarantine. It deliberately does NOT know the event
// ENVELOPE or the audit/operational event shapes — those are pinned by the OBS0
// contract (task #16) and layered on top by the mutation coordinator later. A
// record here is an opaque JSON object; the journal only stamps the three
// journal-OWNED plumbing fields (`journalId`, `sequence`, `recordedAt`) and
// writes the rest verbatim.
//
// The writer never opens a socket. Appends are serialized (Node is single
// threaded here) and synced before returning, so a returned AppendResult means
// the line is durable — the property the coordinator needs for `local-required`.

import { chmodSync, closeSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { createHmac, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { FINGERPRINT_KEY_FILE, ensureFingerprintKeyIn } from '../../fingerprint-key.js';

export const JOURNAL_FORMAT_VERSION = 1;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const MANIFEST_FILE = 'manifest.json';
const FINGERPRINT_FILE = FINGERPRINT_KEY_FILE;
const ACTIVE_SEGMENT = 'control-active.jsonl';
const ROTATED_PREFIX = 'control-';
const ROTATED_SUFFIX = '.jsonl';

// OSS defaults (roadmap §Rotation, retention, and recovery).
const DEFAULT_MAX_SEGMENT_BYTES = 16 * 1024 * 1024; // rotate at 16 MiB or UTC day
const DEFAULT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // retain 30 days
const DEFAULT_MAX_TOTAL_BYTES = 256 * 1024 * 1024; // …or 256 MiB, whichever first

// Single-writer ownership (roadmap §One coordinator per store). The owning writer
// refreshes its heartbeat; a marker older than the stale window is reclaimable.
const DEFAULT_HEARTBEAT_MS = 5_000;
const DEFAULT_OWNER_STALE_MS = 15_000; // ~3 missed heartbeats

// The record and status shapes are the audit journal PORT's (`@tokedex/ports`):
// this file is the file-backed implementation, and `asAuditJournal` below is
// how the coordinator consumes it through the port every other backend
// implements.
import {
  JournalDegradedError,
  JournalWriteConflictError,
  type AppendResult,
  type AuditJournal,
  type JournalEntry,
  type JournalHealth,
  type JournalRecord,
  type OwnerMarker,
  type OwnershipStatus,
} from '@tokedex/ports';

export { JournalDegradedError, JournalWriteConflictError };
export type { AppendResult, JournalEntry, JournalHealth, JournalRecord, OwnerMarker, OwnershipStatus };

export interface JournalOptions {
  // Journal directory; defaults to `<configDir>/events`. Callers pass the config
  // store's directory; this appends `events/`.
  readonly dir: string;
  readonly now?: () => Date;
  readonly maxSegmentBytes?: number;
  readonly maxAgeMs?: number;
  readonly maxTotalBytes?: number;
  // Append-boundary gate. Called with the fully-STAMPED record (journalId /
  // sequence / recordedAt already applied) immediately BEFORE the line is
  // written; throwing REJECTS the append so nothing unvalidated ever hits JSONL
  // and the sequence is NOT consumed. The journal stays contract-independent —
  // the coordinator injects the OBS0 `validateControlEvent` + forbidden-key guard
  // here. Absent → no validation (the file layer accepts any JSON record).
  readonly validate?: (stampedRecord: Record<string, unknown>) => void;
  // Single-writer ownership. A `writer` open (default) claims the exclusive owner
  // marker; if another live writer holds it, this open still succeeds for READS
  // but every `append` throws `JournalWriteConflictError` (a second process
  // refuses to MUTATE while reads stay fine). A `reader` open never claims and
  // never conflicts. Stale markers (heartbeat older than `ownerStaleMs`) are
  // reclaimed on open.
  readonly writer?: boolean;
  readonly heartbeatMs?: number;
  readonly ownerStaleMs?: number;
}

// The language of THIS writer implementation. The marker is cross-language
// (per the pinned roadmap): a Rust/Python owner writes its own value, so a
// conflicting process's language can be shown in the dashboard banner ("held by
// a rust process"). Ports MUST write their own here.
export const OWNER_LANGUAGE = 'typescript' as const;

interface Manifest {
  readonly formatVersion: number;
  // Journal generation — bumped by an explicit repair that mints a new segment
  // lineage. 1 for a fresh store; persisted so it survives restarts.
  readonly generation: number;
  readonly journalId: string;
  // Stable install identity — DISTINCT from journalId, which can shift when a
  // journal repair mints a new generation. nodeId must survive that for audit
  // correlation, so it is persisted once and never regenerated.
  readonly nodeId: string;
  readonly fingerprintKeyFile: string;
  readonly activeSegment: string;
  readonly createdAt: string;
  // Convenience mirror of the last allocated sequence; the JSONL is authoritative
  // (recovered by scan), so this is not fsynced per append.
  lastSequence: number;
  activeSegmentFirstSequence: number;
  activeSegmentStartedAt: string;
  owner?: OwnerMarker | null;
}

export interface ControlEventJournal {
  readonly journalId: string;
  // Stable install identity (survives journal repair) — feeds the owner marker
  // and the coordinator's event `node.nodeId`.
  readonly nodeId: string;
  // Per-open replica identity (matches the owner marker's ownerReplicaId).
  readonly replicaId: string;
  readonly dir: string;
  // HMAC-SHA256 fingerprint of a principal/secret using the install-local
  // `fingerprint.key`, hex. The key never leaves the journal — the coordinator
  // fingerprints actor principals through here so no raw secret/id is copied
  // into an event. Empty input → empty string (no actor).
  fingerprint(value: string): string;
  // Append one record. Stamps journalId/sequence/recordedAt, writes one synced
  // line, and returns the durable coordinates. Throws if the journal is degraded.
  append(record: JournalRecord): AppendResult;
  // All entries in sequence order across every retained segment (for recovery
  // reconciliation at open). Unparseable lines are skipped and mark the
  // journal degraded.
  readAll(): ReadonlyArray<JournalEntry>;
  // The reads a request makes (the events list, a detail, the stream's poll),
  // each touching only the lines it returns through the line index; see
  // `openControlEventJournal`. Entries after `sequence`, ascending, at most `limit`.
  readSince(sequence: number, limit?: number): ReadonlyArray<JournalEntry>;
  // Entries before `sequence`, newest first, at most `limit`.
  readBefore(sequence: number, limit: number): ReadonlyArray<JournalEntry>;
  // The retained entry whose record carries this `eventId`, if any.
  findByEventId(eventId: string): JournalEntry | undefined;
  health(): JournalHealth;
  // Single-writer ownership status (surfaced in /control/v1/status).
  ownership(): OwnershipStatus;
  // Retention prune (age + total bytes), oldest-first, never the active segment.
  prune(): void;
  close(): void;
}

export function openControlEventJournal(options: JournalOptions): ControlEventJournal {
  const now = options.now ?? (() => new Date());
  const maxSegmentBytes = options.maxSegmentBytes ?? DEFAULT_MAX_SEGMENT_BYTES;
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const dir = options.dir;
  const activePath = join(dir, ACTIVE_SEGMENT);

  mkdirSync(dir, { recursive: true, mode: DIR_MODE });

  const manifest = loadOrCreateManifest(dir, now);
  ensureFingerprintKey(dir);
  const fingerprintKey = readFileSync(join(dir, FINGERPRINT_FILE), 'utf8').trim();

  // --- startup recovery: quarantine a truncated tail, detect interior corruption.
  let degradedReason: string | null = null;
  let recoveredTruncatedBytes: number | null = null;
  const recovery = recoverActiveSegment(activePath);
  if (recovery.truncatedBytes > 0) recoveredTruncatedBytes = recovery.truncatedBytes;
  if (recovery.interiorCorruption) degradedReason = 'interior corruption in the active segment';

  // --- the line index -------------------------------------------------------
  // Where every retained line is: its sequence, byte offset and length, and a
  // hash of its eventId, per segment file. A request reads only the lines it
  // returns, never every segment: before this, each events list and each
  // stream poll (every second, per subscriber) re-read and parsed the whole
  // journal, up to its 256 MiB cap, on the event loop. The index costs a few
  // dozen bytes per retained line and is built by the scan open already made;
  // after that a read indexes only what was appended since (by any process),
  // and a segment that rotated keeps its index under its new name.
  const segments = new Map<string, SegmentIndex>();
  let segmentOrder: readonly string[] = [];

  function syncIndex(markDegraded: boolean): void {
    const files = orderedSegmentFiles(dir);
    const byInode = new Map<number, SegmentIndex>();
    for (const segment of segments.values()) byInode.set(segment.inode, segment);
    const kept = new Map<string, SegmentIndex>();
    for (const file of files) {
      const path = join(dir, file);
      let stat: { readonly ino: number; readonly size: number };
      try {
        stat = statSync(path);
      } catch (err) {
        if (isNotFound(err)) continue;
        throw err;
      }
      let segment = segments.get(file);
      if (segment === undefined || segment.inode !== stat.ino || stat.size < segment.indexedBytes) {
        // A rotated segment is the file the active one was, renamed: same
        // inode, same bytes. Anything else is indexed afresh.
        const renamed = byInode.get(stat.ino);
        segment = renamed !== undefined && stat.size >= renamed.indexedBytes && firstSequenceIn(path, renamed) ? renamed : emptySegment(stat.ino);
      }
      if (stat.size > segment.indexedBytes) indexAppended(path, segment, stat.size);
      if (markDegraded && segment.badLines > 0) degradedReason ??= `unparseable line in ${file}`;
      kept.set(file, segment);
    }
    segments.clear();
    for (const [file, segment] of kept) segments.set(file, segment);
    segmentOrder = [...kept.keys()];
  }

  syncIndex(false);
  // Authoritative last sequence: the max across every segment's parsed lines.
  let lastSequence = manifest.lastSequence;
  for (const segment of segments.values()) for (const sequence of segment.sequences) lastSequence = Math.max(lastSequence, sequence);
  manifest.lastSequence = lastSequence;

  // --- single-writer ownership ------------------------------------------------
  const isWriter = options.writer !== false; // default: writer
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const ownerStaleMs = options.ownerStaleMs ?? DEFAULT_OWNER_STALE_MS;
  const myOwnerId = randomUUID();
  const myReplicaId = randomUUID();
  let owned = false;
  let conflict: OwnerMarker | null = null;

  const makeMarker = (acquiredAt: string, heartbeatAt: string): OwnerMarker => ({
    ownerId: myOwnerId,
    ownerNodeId: manifest.nodeId,
    ownerReplicaId: myReplicaId,
    ownerLanguage: OWNER_LANGUAGE,
    pid: process.pid,
    acquiredAt,
    heartbeatAt,
  });

  if (isWriter) {
    const existing = manifest.owner ?? null;
    const fresh = existing !== null && now().getTime() - Date.parse(existing.heartbeatAt) <= ownerStaleMs;
    if (fresh && existing.ownerId !== myOwnerId) {
      // Another LIVE writer owns the store. Serve reads, refuse mutations.
      conflict = existing;
      owned = false;
    } else {
      // Free, or a STALE marker → reclaim atomically (persistManifest is temp+rename).
      const nowIso = now().toISOString();
      manifest.owner = makeMarker(nowIso, nowIso);
      owned = true;
    }
  }

  enforcePerms(dir);
  persistManifest(dir, manifest);

  // Heartbeat: refresh our marker so it doesn't go stale. Re-read first so a
  // takeover (another process reclaimed us as stale) is detected and we stand
  // down. Unref'd — never keeps the process alive.
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  function startHeartbeat(): void {
    if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      const onDisk = loadOrCreateManifest(dir, now).owner ?? null;
      if (onDisk !== null && onDisk.ownerId !== myOwnerId) {
        owned = false;
        conflict = onDisk;
        if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
        return;
      }
      manifest.owner = makeMarker(manifest.owner?.acquiredAt ?? now().toISOString(), now().toISOString());
      persistManifest(dir, manifest);
    }, heartbeatMs);
    heartbeatTimer.unref?.();
  }
  if (isWriter && owned) startHeartbeat();

  // Lazy reacquire: ownership used to be reclaimable only at open, so a
  // non-owner kept reporting a phantom conflict after the real owner released
  // or went stale. A conflicted writer re-checks the on-disk marker on demand
  // (mutation attempts and status polls) and takes over when it's free/stale.
  function tryReacquire(): boolean {
    if (!isWriter || owned) return owned;
    const onDisk = loadOrCreateManifest(dir, now).owner ?? null;
    const fresh = onDisk !== null && now().getTime() - Date.parse(onDisk.heartbeatAt) <= ownerStaleMs;
    if (fresh && onDisk.ownerId !== myOwnerId) {
      conflict = onDisk; // keep the surfaced owner current (it may have changed)
      return false;
    }
    const nowIso = now().toISOString();
    manifest.owner = makeMarker(nowIso, nowIso);
    persistManifest(dir, manifest);
    owned = true;
    conflict = null;
    startHeartbeat();
    return true;
  }

  function currentActiveBytes(): number {
    return sizeOf(activePath);
  }

  function rotateIfNeeded(pendingBytes: number): void {
    const activeBytes = currentActiveBytes();
    const dayRolled = utcDay(now()) !== utcDay(new Date(manifest.activeSegmentStartedAt));
    const sizeExceeded = activeBytes > 0 && activeBytes + pendingBytes > maxSegmentBytes;
    if (!dayRolled && !sizeExceeded) return;
    if (activeBytes === 0) {
      // Nothing to rotate yet (empty active segment); just re-stamp the day.
      manifest.activeSegmentStartedAt = now().toISOString();
      manifest.activeSegmentFirstSequence = lastSequence + 1;
      persistManifest(dir, manifest);
      return;
    }
    const rotatedName = `${ROTATED_PREFIX}${manifest.activeSegmentFirstSequence}-${fsSafe(manifest.activeSegmentStartedAt)}${ROTATED_SUFFIX}`;
    renameSync(activePath, join(dir, rotatedName));
    manifest.activeSegmentFirstSequence = lastSequence + 1;
    manifest.activeSegmentStartedAt = now().toISOString();
    // Fresh empty active segment with owner-only perms.
    writeFileSync(activePath, '', { mode: FILE_MODE });
    persistManifest(dir, manifest);
    pruneInternal();
  }

  function append(record: JournalRecord): AppendResult {
    if (degradedReason !== null) throw new JournalDegradedError(degradedReason);
    // Single-writer: a non-owning writer (or a reader) must never mutate — but a
    // conflicted writer gets one on-demand chance to reacquire a freed lock.
    if (!owned && !tryReacquire()) throw new JournalWriteConflictError(conflict);
    const sequence = lastSequence + 1;
    const recordedAt = now().toISOString();
    // Journal-owned plumbing fields overwrite any caller-supplied same-named keys.
    const stamped = { ...record, journalId: manifest.journalId, sequence, recordedAt };
    // Append-boundary validation: reject BEFORE writing (and before consuming the
    // sequence) so nothing unvalidated ever reaches JSONL.
    options.validate?.(stamped);
    const line = `${JSON.stringify(stamped)}\n`;
    const bytes = Buffer.byteLength(line, 'utf8');
    rotateIfNeeded(bytes);
    appendSynced(activePath, line);
    lastSequence = sequence;
    manifest.lastSequence = sequence;
    return { journalId: manifest.journalId, sequence, recordedAt };
  }

  function readAll(): ReadonlyArray<JournalEntry> {
    const entries: JournalEntry[] = [];
    for (const file of orderedSegmentFiles(dir)) {
      const text = readMaybe(join(dir, file));
      if (text === undefined) continue;
      for (const rawLine of text.split('\n')) {
        if (rawLine === '') continue;
        try {
          const record = JSON.parse(rawLine) as { sequence?: unknown };
          const sequence = typeof record.sequence === 'number' ? record.sequence : -1;
          entries.push({ sequence, record });
        } catch {
          degradedReason ??= `unparseable line in ${file}`;
        }
      }
    }
    entries.sort((a, b) => a.sequence - b.sequence);
    return entries;
  }

  function readSince(sequence: number, limit?: number): ReadonlyArray<JournalEntry> {
    syncIndex(true);
    const entries: JournalEntry[] = [];
    for (const file of segmentOrder) {
      const remaining = limit === undefined ? Number.POSITIVE_INFINITY : limit - entries.length;
      if (remaining <= 0) break;
      const segment = segments.get(file)!;
      const from = firstAbove(segment.sequences, sequence);
      for (const entry of readIndexed(join(dir, file), segment, from, Math.min(segment.sequences.length, from + remaining))) entries.push(entry);
    }
    return entries;
  }

  function readBefore(sequence: number, limit: number): ReadonlyArray<JournalEntry> {
    syncIndex(true);
    const entries: JournalEntry[] = [];
    for (let position = segmentOrder.length - 1; position >= 0 && entries.length < limit; position -= 1) {
      const file = segmentOrder[position]!;
      const segment = segments.get(file)!;
      const to = firstAtLeast(segment.sequences, sequence);
      const from = Math.max(0, to - (limit - entries.length));
      for (const entry of readIndexed(join(dir, file), segment, from, to).reverse()) entries.push(entry);
    }
    return entries;
  }

  function findByEventId(eventId: string): JournalEntry | undefined {
    syncIndex(true);
    const wanted = eventIdHash(eventId);
    for (let position = segmentOrder.length - 1; position >= 0; position -= 1) {
      const file = segmentOrder[position]!;
      const segment = segments.get(file)!;
      for (let line = segment.ids.length - 1; line >= 0; line -= 1) {
        if (segment.ids[line] !== wanted) continue;
        const [entry] = readIndexed(join(dir, file), segment, line, line + 1);
        if (entry !== undefined && (entry.record as { eventId?: unknown }).eventId === eventId) return entry;
      }
    }
    return undefined;
  }

  /** The first retained line: its sequence and when it was recorded. */
  function earliestIndexed(): { readonly sequence: number; readonly recordedAt: string | null } | null {
    for (const file of segmentOrder) {
      const segment = segments.get(file)!;
      if (segment.sequences.length === 0) continue;
      const [entry] = readIndexed(join(dir, file), segment, 0, 1);
      const recordedAt = (entry?.record as { recordedAt?: unknown } | undefined)?.recordedAt;
      return { sequence: segment.sequences[0]!, recordedAt: typeof recordedAt === 'string' ? recordedAt : null };
    }
    return null;
  }

  function pruneInternal(): void {
    const rotated = orderedSegmentFiles(dir).filter((f) => f !== ACTIVE_SEGMENT);
    const cutoff = now().getTime() - maxAgeMs;
    let totalBytes = rotated.reduce((sum, f) => sum + sizeOf(join(dir, f)), 0) + currentActiveBytes();
    for (const file of rotated) {
      const path = join(dir, file);
      const mtime = statSync(path).mtimeMs;
      const tooOld = mtime < cutoff;
      const overBudget = totalBytes > maxTotalBytes;
      if (!tooOld && !overBudget) break; // oldest-first; once one is kept, the rest are newer
      const size = sizeOf(path);
      unlinkSync(path);
      totalBytes -= size;
    }
  }

  function health(): JournalHealth {
    syncIndex(false);
    const totalBytes = segmentOrder.reduce((sum, f) => sum + sizeOf(join(dir, f)), 0);
    const earliest = earliestIndexed();
    return {
      degraded: degradedReason !== null,
      degradedReason,
      recoveredTruncatedBytes,
      lastSequence,
      earliestSequence: earliest?.sequence ?? null,
      activeSegmentBytes: currentActiveBytes(),
      totalBytes,
      segments: segmentOrder.length,
      generation: manifest.generation,
      oldestRecordedAt: earliest?.recordedAt ?? null,
    };
  }

  function fingerprint(value: string): string {
    if (value === '') return '';
    return createHmac('sha256', fingerprintKey).update(value).digest('hex');
  }

  function ownership(): OwnershipStatus {
    // A status poll also re-checks a conflicted lock, so the dashboard's
    // conflict banner clears once the real owner releases — no restart needed.
    if (!owned) tryReacquire();
    return { owned, ownerId: myOwnerId, self: owned ? (manifest.owner ?? null) : null, conflict };
  }

  function close(): void {
    if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
    // Release our ownership so the next writer acquires immediately (only if we
    // still hold it — never stomp a marker that took over from us).
    if (isWriter && owned) {
      const onDisk = loadOrCreateManifest(dir, now).owner ?? null;
      if (onDisk === null || onDisk.ownerId === myOwnerId) manifest.owner = null;
    }
    persistManifest(dir, manifest);
  }

  return { journalId: manifest.journalId, nodeId: manifest.nodeId, replicaId: myReplicaId, dir, fingerprint, append, readAll, readSince, readBefore, findByEventId, health, ownership, prune: pruneInternal, close };
}

// --- the line index ----------------------------------------------------------

interface SegmentIndex {
  // The file's identity: a rename keeps it, a fresh active segment has its own.
  readonly inode: number;
  // Bytes through the last complete line indexed; a line still being written
  // is indexed once its newline lands.
  indexedBytes: number;
  badLines: number;
  // Per line, in file order, which is sequence order: the single writer
  // appends lastSequence + 1. A line with no numeric sequence cannot be
  // addressed by a cursor and is not indexed.
  readonly sequences: number[];
  readonly offsets: number[];
  readonly lengths: number[];
  // A 32-bit hash of the line's eventId (0 for none): a detail lookup parses
  // only the lines whose hash matches.
  readonly ids: number[];
}

function emptySegment(inode: number): SegmentIndex {
  return { inode, indexedBytes: 0, badLines: 0, sequences: [], offsets: [], lengths: [], ids: [] };
}

function eventIdHash(value: unknown): number {
  if (typeof value !== 'string') return 0;
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0 || 1;
}

function readAt(path: string, position: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  const fd = openSync(path, 'r');
  try {
    let filled = 0;
    while (filled < length) {
      const read = readSync(fd, buffer, filled, length - filled, position + filled);
      if (read === 0) break;
      filled += read;
    }
    return filled === length ? buffer : buffer.subarray(0, filled);
  } finally {
    closeSync(fd);
  }
}

// Index the complete lines between what is indexed and `size`.
function indexAppended(path: string, segment: SegmentIndex, size: number): void {
  const base = segment.indexedBytes;
  const bytes = readAt(path, base, size - base);
  let start = 0;
  for (let end = bytes.indexOf(0x0a, start); end >= 0; end = bytes.indexOf(0x0a, start)) {
    if (end > start) {
      try {
        const record = JSON.parse(bytes.toString('utf8', start, end)) as { sequence?: unknown; eventId?: unknown };
        if (typeof record.sequence === 'number') {
          segment.sequences.push(record.sequence);
          segment.offsets.push(base + start);
          segment.lengths.push(end - start);
          segment.ids.push(eventIdHash(record.eventId));
        }
      } catch {
        segment.badLines += 1;
      }
    }
    start = end + 1;
  }
  segment.indexedBytes = base + start;
}

// Whether the file at `path` starts with the line `segment` indexed first, so
// an index found by inode is this file's and not a recycled inode's.
function firstSequenceIn(path: string, segment: SegmentIndex): boolean {
  if (segment.sequences.length === 0) return true;
  const [entry] = readIndexed(path, segment, 0, 1);
  return entry !== undefined && (entry.record as { sequence?: unknown }).sequence === segment.sequences[0];
}

// The lines [from, to) of a segment, parsed, with one read of the span they cover.
function readIndexed(path: string, segment: SegmentIndex, from: number, to: number): JournalEntry[] {
  if (from >= to) return [];
  const start = segment.offsets[from]!;
  let bytes: Buffer;
  try {
    bytes = readAt(path, start, segment.offsets[to - 1]! + segment.lengths[to - 1]! - start);
  } catch (err) {
    // Pruned since the index was synced: those lines are no longer retained.
    if (isNotFound(err)) return [];
    throw err;
  }
  const entries: JournalEntry[] = [];
  for (let line = from; line < to; line += 1) {
    const offset = segment.offsets[line]! - start;
    try {
      entries.push({ sequence: segment.sequences[line]!, record: JSON.parse(bytes.toString('utf8', offset, offset + segment.lengths[line]!)) as unknown });
    } catch {
      // A line changed under the index; skipped, as readAll skips it.
    }
  }
  return entries;
}

// The first position whose sequence is greater than `sequence`.
function firstAbove(sequences: readonly number[], sequence: number): number {
  let low = 0;
  let high = sequences.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (sequences[middle]! <= sequence) low = middle + 1;
    else high = middle;
  }
  return low;
}

// The first position whose sequence is at least `sequence`.
function firstAtLeast(sequences: readonly number[], sequence: number): number {
  let low = 0;
  let high = sequences.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (sequences[middle]! < sequence) low = middle + 1;
    else high = middle;
  }
  return low;
}

// --- filesystem helpers -----------------------------------------------------

function loadOrCreateManifest(dir: string, now: () => Date): Manifest {
  const path = join(dir, MANIFEST_FILE);
  const text = readMaybe(path);
  if (text !== undefined) {
    try {
      const parsed = JSON.parse(text) as Partial<Manifest>;
      if (typeof parsed.journalId === 'string' && typeof parsed.activeSegmentFirstSequence === 'number') {
        return {
          formatVersion: JOURNAL_FORMAT_VERSION,
          generation: typeof parsed.generation === 'number' ? parsed.generation : 1,
          journalId: parsed.journalId,
          nodeId: typeof parsed.nodeId === 'string' ? parsed.nodeId : randomUUID(),
          fingerprintKeyFile: FINGERPRINT_FILE,
          activeSegment: ACTIVE_SEGMENT,
          createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : now().toISOString(),
          lastSequence: typeof parsed.lastSequence === 'number' ? parsed.lastSequence : 0,
          activeSegmentFirstSequence: parsed.activeSegmentFirstSequence,
          activeSegmentStartedAt: typeof parsed.activeSegmentStartedAt === 'string' ? parsed.activeSegmentStartedAt : now().toISOString(),
          owner: isOwnerMarker(parsed.owner) ? parsed.owner : null,
        };
      }
    } catch {
      // fall through to a fresh manifest; the JSONL remains authoritative
    }
  }
  const created = now().toISOString();
  return {
    formatVersion: JOURNAL_FORMAT_VERSION,
    generation: 1,
    journalId: randomUUID(),
    nodeId: randomUUID(),
    fingerprintKeyFile: FINGERPRINT_FILE,
    activeSegment: ACTIVE_SEGMENT,
    createdAt: created,
    lastSequence: 0,
    activeSegmentFirstSequence: 1,
    activeSegmentStartedAt: created,
    owner: null,
  };
}

function isOwnerMarker(value: unknown): value is OwnerMarker {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as OwnerMarker).ownerId === 'string' &&
    typeof (value as OwnerMarker).heartbeatAt === 'string'
  );
}

// Atomic manifest write (temp + rename) so a concurrent reader never sees a
// half-written owner marker and ownership reclaim flips in one step.
function persistManifest(dir: string, manifest: Manifest): void {
  const finalPath = join(dir, MANIFEST_FILE);
  const tmpPath = `${finalPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: FILE_MODE });
  renameSync(tmpPath, finalPath);
}

// Random installation-local HMAC key material for principal/virtual-key
// fingerprints (used by the coordinator later). Never copied into an event.
//
// The load-or-create lives in `../../fingerprint-key.ts` now, because
// observability's per-request key fingerprint needs the SAME install key. This
// stays the file's owner in spirit — nothing else changed about the custody.
function ensureFingerprintKey(dir: string): void {
  ensureFingerprintKeyIn(dir);
}

interface RecoveryResult {
  readonly truncatedBytes: number;
  readonly interiorCorruption: boolean;
}

// Scan the active segment through its last complete newline. A single partial
// final line (no trailing newline) is crash residue → truncate it. An unparseable
// line BEFORE the end is interior corruption → do not touch, signal degraded.
function recoverActiveSegment(activePath: string): RecoveryResult {
  const buf = readBufferMaybe(activePath);
  if (buf === undefined || buf.length === 0) return { truncatedBytes: 0, interiorCorruption: false };
  const lastNewline = buf.lastIndexOf(0x0a); // '\n'
  let truncatedBytes = 0;
  let complete = buf;
  if (lastNewline !== buf.length - 1) {
    // Bytes after the final newline are an incomplete line → quarantine them.
    truncatedBytes = buf.length - (lastNewline + 1);
    complete = buf.subarray(0, lastNewline + 1);
    const fd = openSync(activePath, 'r+');
    try {
      // Truncate the file to the last complete newline.
      ftruncateSync(fd, complete.length);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  let interiorCorruption = false;
  for (const rawLine of complete.toString('utf8').split('\n')) {
    if (rawLine === '') continue;
    try {
      JSON.parse(rawLine);
    } catch {
      interiorCorruption = true;
      break;
    }
  }
  return { truncatedBytes, interiorCorruption };
}

function appendSynced(path: string, line: string): void {
  const fd = openSync(path, 'a', FILE_MODE);
  try {
    writeSync(fd, line);
    fsyncSync(fd); // newline is the commit boundary — the byte must be durable
  } finally {
    closeSync(fd);
  }
}

// All segment files (rotated + active), ordered oldest → newest. Rotated names
// embed the first sequence, so numeric sort on that orders them; the active
// segment is always newest.
function orderedSegmentFiles(dir: string): string[] {
  const files = readdirSync(dir).filter((f) => f.startsWith(ROTATED_PREFIX) && f.endsWith(ROTATED_SUFFIX));
  const rotated = files.filter((f) => f !== ACTIVE_SEGMENT).sort((a, b) => firstSeqOf(a) - firstSeqOf(b));
  const result = [...rotated];
  if (files.includes(ACTIVE_SEGMENT)) result.push(ACTIVE_SEGMENT);
  return result;
}

function firstSeqOf(file: string): number {
  const match = /^control-(\d+)-/.exec(file);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER; // active sorts last
}

function enforcePerms(dir: string): void {
  try {
    chmodSync(dir, DIR_MODE);
  } catch {
    // best-effort (non-POSIX)
  }
  for (const file of readdirSync(dir)) {
    try {
      chmodSync(join(dir, file), FILE_MODE);
    } catch {
      // best-effort
    }
  }
}

function sizeOf(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function readMaybe(path: string): string | undefined {
  const buf = readBufferMaybe(path);
  return buf === undefined ? undefined : buf.toString('utf8');
}

function readBufferMaybe(path: string): Buffer | undefined {
  try {
    return readFileSync(path);
  } catch (err) {
    if (isNotFound(err)) return undefined;
    throw err;
  }
}

function isNotFound(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === 'ENOENT';
}

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10); // YYYY-MM-DD
}

function fsSafe(iso: string): string {
  return iso.replace(/[:.]/g, '-');
}

/**
 * Reads beyond the audit journal port that let the events API answer a page,
 * a detail or a stream poll in work bounded by what it returns. The file
 * journal and the Postgres one offer them; any other backend is read whole,
 * as the port allows (`events-api/queries.ts`).
 */
export interface PagedJournalReads {
  /** Entries before `sequence`, newest first, at most `limit`. */
  readBefore(sequence: number, limit: number): Promise<ReadonlyArray<JournalEntry>>;
  /** The retained entry whose record carries this `eventId`, if any. */
  findByEventId(eventId: string): Promise<JournalEntry | undefined>;
}

/**
 * The file journal through the audit journal PORT. The file layer is
 * synchronous by design (fsync before return is the durability guarantee),
 * so the port's asynchronous methods resolve immediately.
 */
export function asAuditJournal(journal: ControlEventJournal): AuditJournal & PagedJournalReads {
  return {
    journalId: journal.journalId,
    nodeId: journal.nodeId,
    replicaId: journal.replicaId,
    fingerprint: (value) => journal.fingerprint(value),
    append: async (record) => journal.append(record),
    readAll: async () => journal.readAll(),
    readSince: async (sequence, limit) => journal.readSince(sequence, limit),
    readBefore: async (sequence, limit) => journal.readBefore(sequence, limit),
    findByEventId: async (eventId) => journal.findByEventId(eventId),
    health: () => journal.health(),
    ownership: () => journal.ownership(),
    prune: async () => journal.prune(),
    close: async () => journal.close(),
  };
}
