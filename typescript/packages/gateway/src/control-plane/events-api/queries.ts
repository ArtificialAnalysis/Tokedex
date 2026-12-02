// Read-side of `GET /control/v1/events` — filtering + keyset pagination over the
// journal, plus single-event lookup. PURE reads: nothing here appends, so
// serving the list/detail/stream can't recurse into new control events.
//
// Order is newest-first (sequence DESC) — the natural audit view. The opaque
// cursor is `(journalId, sequence)` keyset (see cursor.ts); a page's `next` is
// the oldest event returned, and `earliest` is the earliest RETAINED cursor so a
// consumer can detect a retention gap. A cursor older than the earliest retained
// event (pruned) throws `CursorExpiredError` → 410.
//
// Every read is bounded by what it returns, never by what the journal holds: a
// page walks back from its cursor a batch at a time and stops at a full page
// or after `MAX_EXAMINED` events, so a filter that matches nothing costs the
// same as one that matches everything. A page cut short that way still says
// `hasMore`, with `next` where it stopped. Reading the whole journal per page
// (and per stream poll) put up to its 256 MiB cap on the event loop each time.

import type { ControlEvent, ControlEventFilters, ControlEventList } from '@tokedex/gateway-dashboard/control-events';
import type { AuditJournal, JournalEntry } from '@tokedex/ports';
import type { PagedJournalReads } from '../journal/control-event-journal.js';
import { filterFingerprint } from '../../observability/read-api/cursor.js';
import { CursorExpiredError, decodeCursor, encodeCursor } from './cursor.js';

/** Events one page examines at most, matched or not. */
export const MAX_EXAMINED = 5_000;
const SCAN_BATCH = 500;

/**
 * The backend's own bounded reads, or, for one without them (the in-memory
 * journal), the same answers from the whole journal.
 */
export function pagedReads(journal: AuditJournal): PagedJournalReads {
  const offered = journal as AuditJournal & Partial<PagedJournalReads>;
  if (typeof offered.readBefore === 'function' && typeof offered.findByEventId === 'function') {
    return { readBefore: offered.readBefore.bind(journal), findByEventId: offered.findByEventId.bind(journal) };
  }
  return {
    async readBefore(sequence, limit) {
      return (await journal.readAll()).filter((entry) => entry.sequence < sequence).reverse().slice(0, limit);
    },
    async findByEventId(eventId) {
      return (await journal.readAll()).find((entry) => (entry.record as { eventId?: unknown } | null)?.eventId === eventId);
    },
  };
}

/** The earliest retained sequence (sequences start at 1), or null for an empty journal. */
export async function earliestSequence(journal: AuditJournal): Promise<number | null> {
  const [first] = await journal.readSince(0, 1);
  return first?.sequence ?? null;
}

/** The latest retained sequence, or 0 for an empty journal. */
export async function latestSequence(journal: AuditJournal): Promise<number> {
  const [last] = await pagedReads(journal).readBefore(Number.POSITIVE_INFINITY, 1);
  return last?.sequence ?? 0;
}

// Server-side filter set — exactly `ControlEventFilters` minus the pagination
// controls (`cursor`/`limit`), which are handled separately.
export type ControlEventQueryFilters = Omit<ControlEventFilters, 'cursor' | 'limit'>;

export interface ListParams {
  readonly filters: ControlEventQueryFilters;
  readonly cursor: string | undefined;
  readonly limit: number;
}

export async function listControlEvents(journal: AuditJournal, params: ListParams): Promise<ControlEventList> {
  const filterHash = filterFingerprint(filterKey(params.filters));
  const earliestSeq = await earliestSequence(journal);
  const earliestCursor = earliestSeq !== null ? encodeCursor({ journalId: journal.journalId, sequence: earliestSeq }, filterHash) : null;

  let beforeSeq = Number.POSITIVE_INFINITY;
  if (params.cursor !== undefined && params.cursor !== '') {
    const pos = decodeCursor(params.cursor, filterHash);
    // A cursor from a different journal generation, or one whose position was
    // pruned (older than the earliest retained event), is expired → 410 + the
    // earliest cursor the client can safely resume from.
    if (pos.journalId !== journal.journalId || (earliestSeq !== null && pos.sequence < earliestSeq)) {
      throw new CursorExpiredError(earliestCursor);
    }
    beforeSeq = pos.sequence;
  }

  // Newest first from the cursor, one past the page to learn whether more match.
  const reads = pagedReads(journal);
  const matching: JournalEntry[] = [];
  let examined = 0;
  let scannedTo = beforeSeq;
  let exhausted = false;
  // A page's worth first, since most pages fill from it; wider while a filter keeps missing.
  let batchSize = params.limit + 1;
  while (matching.length <= params.limit && examined < MAX_EXAMINED) {
    const batch = await reads.readBefore(scannedTo, Math.min(batchSize, MAX_EXAMINED - examined));
    batchSize = Math.min(SCAN_BATCH, batchSize * 2);
    if (batch.length === 0) {
      exhausted = true;
      break;
    }
    for (const entry of batch) {
      examined += 1;
      scannedTo = entry.sequence;
      if (matchesFilters(entry.record, params.filters)) matching.push(entry);
      if (matching.length > params.limit) break;
    }
  }
  const pageRows = matching.slice(0, params.limit);
  const full = matching.length > params.limit;
  // Cut short by the budget: more may match further back, from where the scan stopped.
  const cut = !full && !exhausted && examined >= MAX_EXAMINED;
  const hasMore = full || cut;
  const last = pageRows[pageRows.length - 1];
  const resumeAt = full ? last?.sequence : cut ? scannedTo : undefined;
  const next = resumeAt !== undefined ? encodeCursor({ journalId: journal.journalId, sequence: resumeAt }, filterHash) : null;

  return {
    object: 'list',
    data: pageRows.map((e) => e.record as ControlEvent),
    page: { next, hasMore, limit: params.limit, earliest: earliestCursor },
  };
}

export async function getControlEvent(journal: AuditJournal, eventId: string): Promise<ControlEvent | undefined> {
  const entry = await pagedReads(journal).findByEventId(eventId);
  return entry?.record as ControlEvent | undefined;
}

// --- filtering --------------------------------------------------------------

function matchesFilters(record: unknown, filters: ControlEventQueryFilters): boolean {
  const o = asObject(record);
  if (o === undefined) return false;
  const data = asObject(o['data']) ?? {};
  const resource = asObject(o['resource']) ?? {};
  const correlation = asObject(o['correlation']) ?? {};
  const scope = asObject(o['scope']) ?? {};

  if (filters.category !== undefined && o['category'] !== filters.category) return false;
  if (filters.eventType !== undefined && o['eventType'] !== filters.eventType) return false;
  if (filters.action !== undefined && data['action'] !== filters.action) return false;
  if (filters.outcome !== undefined && data['outcome'] !== filters.outcome) return false;
  if (filters.resourceType !== undefined && resource['type'] !== filters.resourceType) return false;
  if (filters.resourceId !== undefined && resource['id'] !== filters.resourceId) return false;
  if (filters.operationId !== undefined && correlation['operationId'] !== filters.operationId) return false;
  if (filters.workspaceId !== undefined && scope['workspaceId'] !== filters.workspaceId) return false;

  // `since`/`until` bound the event's occurrence time (occurredAt) inclusively.
  const occurredAt = typeof o['occurredAt'] === 'string' ? Date.parse(o['occurredAt']) : Number.NaN;
  if (filters.since !== undefined) {
    const since = Date.parse(filters.since);
    if (Number.isFinite(since) && (!Number.isFinite(occurredAt) || occurredAt < since)) return false;
  }
  if (filters.until !== undefined) {
    const until = Date.parse(filters.until);
    if (Number.isFinite(until) && (!Number.isFinite(occurredAt) || occurredAt > until)) return false;
  }
  return true;
}

// Stable key over the filter set so the cursor's fingerprint changes whenever
// any filter changes (a cursor can't be replayed against a different scope).
function filterKey(filters: ControlEventQueryFilters): string {
  return JSON.stringify([
    filters.since ?? '',
    filters.until ?? '',
    filters.category ?? '',
    filters.eventType ?? '',
    filters.action ?? '',
    filters.outcome ?? '',
    filters.resourceType ?? '',
    filters.resourceId ?? '',
    filters.operationId ?? '',
    filters.workspaceId ?? '',
  ]);
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}
