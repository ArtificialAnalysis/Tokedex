// Opaque keyset cursor for `GET /observability/v1/traces` (DASH2), and the
// token every filtered list's cursor shares.
//
// The list is ordered (startedAt DESC, id DESC); the cursor encodes the last
// returned row's (startedAt, id) plus a fingerprint of the active filter set.
// It is OPAQUE to the client: a base64url token echoed back verbatim, carrying
// no offset and no client-parseable meaning.
//
// Why keyset (not offset): retention pruning deletes OLD rows, which would shift
// an OFFSET cursor's meaning; a keyset seek (`WHERE (startedAt,id) < (cur)`) is
// unaffected — if the exact named row is itself pruned, the strict `<` seek just
// steps over the gap. No row is served twice or skipped as a result of pruning.
//
// The filter fingerprint travels IN the cursor so a cursor presented with a
// different filter set is rejected (400 invalid_cursor) rather than silently
// returning mismatched pages. Another list (the events journal, the key
// directory) builds its cursor with `opaqueCursor`: its own position, refused
// in its own error shape.

import { createHash } from 'node:crypto';
import { GatewayError } from '@tokedex/engine';

const CURSOR_VERSION = 1;

/** How one list's cursor carries its position, and how that list refuses a cursor it cannot use. */
export interface CursorFormat<Position> {
  /** The position's fields as the token carries them, after the version. */
  readonly pack: (position: Position) => Readonly<Record<string, string | number>>;
  /** The position a decoded token names; undefined when a field is missing or of the wrong type. */
  readonly unpack: (payload: Readonly<Record<string, unknown>>) => Position | undefined;
  /** The token field the filter fingerprint travels in, after the position. */
  readonly filterField: string;
  /** The list's own error; `message` says what is wrong with the cursor. */
  readonly refuse: (message: string) => Error;
}

export interface OpaqueCursor<Position> {
  readonly encode: (position: Position, filterHash: string) => string;
  /**
   * A malformed token, wrong version, or filter-fingerprint mismatch is
   * refused, never a silently mismatched page.
   */
  readonly decode: (token: string, expectedFilterHash: string) => Position;
}

// A stable fingerprint of the filter set. Any change in filters mints a different
// hash, so a cursor can't be replayed against a different scope.
export function filterFingerprint(filterKey: string): string {
  return createHash('sha256').update(filterKey).digest('hex').slice(0, 16);
}

export function opaqueCursor<Position>(format: CursorFormat<Position>): OpaqueCursor<Position> {
  return {
    encode: (position, filterHash) => {
      const payload = { v: CURSOR_VERSION, ...format.pack(position), [format.filterField]: filterHash };
      return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    },
    decode: (token, expectedFilterHash) => {
      let payload: unknown;
      try {
        payload = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
      } catch {
        throw format.refuse('cursor is not a valid token');
      }
      if (payload === null || typeof payload !== 'object') throw format.refuse('cursor is malformed');
      const fields = payload as Readonly<Record<string, unknown>>;
      const filterHash = fields[format.filterField];
      const position = fields['v'] === CURSOR_VERSION && typeof filterHash === 'string' ? format.unpack(fields) : undefined;
      if (position === undefined) throw format.refuse('cursor is malformed');
      if (filterHash !== expectedFilterHash) throw format.refuse('cursor does not match the current filters');
      return position;
    },
  };
}

/** The gateway-error refusal the observability and events lists answer a bad cursor with: a 400. */
export function invalidCursor(message: string): GatewayError {
  return new GatewayError('BadRequest', `invalid_cursor: ${message}`);
}

export interface CursorPosition {
  readonly startedAt: string;
  readonly id: string;
}

export const { encode: encodeCursor, decode: decodeCursor } = opaqueCursor<CursorPosition>({
  pack: ({ startedAt, id }) => ({ startedAt, id }),
  unpack: ({ startedAt, id }) => (typeof startedAt === 'string' && typeof id === 'string' ? { startedAt, id } : undefined),
  filterField: 'filterHash',
  refuse: invalidCursor,
});
