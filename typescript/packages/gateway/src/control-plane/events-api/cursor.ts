// Opaque keyset cursor for `GET /control/v1/events` (+ the SSE stream id).
//
// The control cursor is based on `(journalId, sequence)` — the ONLY local total
// order (OBS0) — NOT startedAt/id. Sequence-keyset is stable across segment
// ROTATION and PRUNING: a strict `<`/`>` seek steps over any pruned gap, so no
// event is served twice or skipped. It is OPAQUE to the client: a base64url
// token echoed back verbatim, carrying no offset and no client-parseable meaning.
//
// The filter fingerprint travels IN the cursor so a cursor presented against a
// DIFFERENT filter set is rejected (400 invalid_cursor) rather than silently
// returning mismatched pages. The `journalId` is carried so a cursor minted
// against a repaired/replaced journal generation is caught rather than misread.
//
// A cursor whose position has been PRUNED away (its sequence is older than the
// earliest retained event) yields `410 CursorExpired` with the earliest cursor,
// so a resuming consumer (or SSE `Last-Event-ID`) can detect the gap and restart.

import { invalidCursor, opaqueCursor } from '../../observability/read-api/cursor.js';

export interface CursorPosition {
  readonly journalId: string;
  readonly sequence: number;
}

// 410 Gone — the cursor points before the earliest retained event (pruned). Not
// a GatewayError kind (those map to the OpenAI wire table); the events router
// maps this to 410 with the earliest still-valid cursor so a client can resume.
export class CursorExpiredError extends Error {
  readonly earliest: string | null;
  constructor(earliest: string | null) {
    super('cursor refers to a pruned position; resume from the earliest retained cursor');
    this.name = 'CursorExpiredError';
    this.earliest = earliest;
  }
}

// A malformed token, wrong version, or filter-fingerprint mismatch is a 400
// (`invalid_cursor`) — never a silently mismatched page.
export const { encode: encodeCursor, decode: decodeCursor } = opaqueCursor<CursorPosition>({
  pack: ({ journalId, sequence }) => ({ j: journalId, s: sequence }),
  unpack: ({ j, s }) => (typeof j === 'string' && typeof s === 'number' ? { journalId: j, sequence: s } : undefined),
  filterField: 'f',
  refuse: invalidCursor,
});
