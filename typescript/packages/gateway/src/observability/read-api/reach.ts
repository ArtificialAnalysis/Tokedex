// What a scoped principal may read of the span store, as queries the read
// model can answer exactly.
//
// The access plane answers a principal's reach as `scopeFilterFor` does for
// any list: conjunctive filters, any one of which admits a row (`self` in a
// workspace is `{ workspaceIds: [ws], userIds: [me] }`). The read model's
// `AttributionScope` is an OR over key, user and workspace lists, so it holds
// every single-dimension filter at once, but not a conjunctive one. A span
// carries exactly one user and one workspace, so the spans of distinct
// (workspace, user) cells are disjoint, and a cell that no single-dimension
// filter already reaches is disjoint from those too. The reach is therefore
// one scope query plus one query per such cell, and a report sums them
// without counting any span twice.

import type { AttributionScope, TraceFilters } from '@tokedex/ports';

/** One conjunctive scope filter: every present list must hold the span's id. */
export interface SpanScopeFilter {
  readonly workspaceIds?: readonly string[];
  readonly userIds?: readonly string[];
}

/** The principal's reach, as the gate decided it for the row. */
export type SpanScopeDecision =
  | { readonly kind: 'all' }
  | { readonly kind: 'none' }
  | { readonly kind: 'some'; readonly filters: readonly SpanScopeFilter[] };

export type SpanPiece =
  | { readonly kind: 'scope'; readonly scope: AttributionScope }
  | { readonly kind: 'cell'; readonly workspaceId: string; readonly userId: string };

/** `pieces` are pairwise disjoint; none at all reaches nothing. */
export type SpanReach =
  | { readonly kind: 'all' }
  | { readonly kind: 'pieces'; readonly pieces: readonly SpanPiece[] };

/**
 * A bound on the queries one read may fan out to. A reach wider than this is
 * refused rather than answered slowly: it takes a grant naming many
 * workspaces and many people in one conjunctive statement.
 */
export const MAX_REACH_PIECES = 64;

function unique(values: readonly string[]): readonly string[] {
  return [...new Set(values)].sort();
}

/** The reach as disjoint pieces, or `too_wide` past `MAX_REACH_PIECES`. */
export function spanReach(decision: SpanScopeDecision): SpanReach | 'too_wide' {
  if (decision.kind === 'all') return { kind: 'all' };
  if (decision.kind === 'none') return { kind: 'pieces', pieces: [] };
  const users: string[] = [];
  const workspaces: string[] = [];
  for (const filter of decision.filters) {
    if (filter.userIds !== undefined && filter.workspaceIds === undefined) users.push(...filter.userIds);
    if (filter.workspaceIds !== undefined && filter.userIds === undefined) workspaces.push(...filter.workspaceIds);
  }
  const scope: AttributionScope = { keyIds: [], userIds: unique(users), workspaceIds: unique(workspaces) };
  const reachedUsers = new Set(scope.userIds);
  const reachedWorkspaces = new Set(scope.workspaceIds);
  const cells = new Map<string, SpanPiece>();
  for (const filter of decision.filters) {
    if (filter.userIds === undefined || filter.workspaceIds === undefined) continue;
    for (const workspaceId of filter.workspaceIds) {
      if (reachedWorkspaces.has(workspaceId)) continue;
      for (const userId of filter.userIds) {
        if (reachedUsers.has(userId)) continue;
        cells.set(JSON.stringify([workspaceId, userId]), { kind: 'cell', workspaceId, userId });
        if (cells.size > MAX_REACH_PIECES) return 'too_wide';
      }
    }
  }
  const pieces: SpanPiece[] = scope.userIds.length + scope.workspaceIds.length > 0 ? [{ kind: 'scope', scope }] : [];
  pieces.push(...[...cells.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)).map(([, cell]) => cell));
  return pieces.length > MAX_REACH_PIECES ? 'too_wide' : { kind: 'pieces', pieces };
}

/**
 * Whether the reach holds one span, as its pieces' queries would admit it:
 * a scope piece when any of its lists holds the span's key, person or
 * workspace, a cell when the span is that person's in that workspace. For a
 * span already in hand, where a query per piece would only ask this again.
 */
export function spanInReach(span: { readonly keyId: string | null; readonly userId: string | null; readonly workspaceId: string | null }, reach: SpanReach): boolean {
  if (reach.kind === 'all') return true;
  return reach.pieces.some((piece) => piece.kind === 'scope'
    ? (span.keyId !== null && piece.scope.keyIds.includes(span.keyId)) ||
      (span.userId !== null && piece.scope.userIds.includes(span.userId)) ||
      (span.workspaceId !== null && piece.scope.workspaceIds.includes(span.workspaceId))
    : span.userId === piece.userId && span.workspaceId === piece.workspaceId);
}

/**
 * The filter sets one read runs, pairwise disjoint: the caller's filters as
 * they are for an unscoped reader, and narrowed to each piece otherwise. A
 * caller's own user or workspace filter outside a cell leaves that cell out,
 * so a filter can narrow a reach and never widen it.
 */
export function reachFilters(filters: TraceFilters, reach: SpanReach): readonly TraceFilters[] {
  if (reach.kind === 'all') return [filters];
  const out: TraceFilters[] = [];
  for (const piece of reach.pieces) {
    if (piece.kind === 'scope') {
      out.push({ ...filters, scope: piece.scope });
      continue;
    }
    if ((filters.userId ?? null) !== null && filters.userId !== piece.userId) continue;
    if ((filters.workspaceId ?? null) !== null && filters.workspaceId !== piece.workspaceId) continue;
    out.push({ ...filters, userId: piece.userId, workspaceId: piece.workspaceId });
  }
  return out;
}
