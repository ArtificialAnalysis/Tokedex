// A reader's reach, as the gate decides it, becomes queries the read model can
// answer exactly: one OR-scope for every single-dimension filter, and one
// query per (workspace, person) cell no such filter already reaches. Proved
// here against every span a small universe can hold: the pieces admit exactly
// the spans the reach does, and no span twice.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { EMPTY_TRACE_FILTERS, type TraceFilters } from '@tokedex/ports';
import { MAX_REACH_PIECES, reachFilters, spanInReach, spanReach, type SpanReach, type SpanScopeDecision, type SpanScopeFilter } from './reach.js';

const USERS = ['svc_a', 'svc_b', 'usr_c'];
const WORKSPACES = ['ws_1', 'ws_2', 'ws_3'];

interface Span {
  readonly userId: string | null;
  readonly workspaceId: string | null;
}

// Every attribution a span can carry here, unattributed and half-attributed ones included.
const SPANS: readonly Span[] = [null, ...USERS].flatMap((userId) => [null, ...WORKSPACES].map((workspaceId) => ({ userId, workspaceId })));

/** What the gate's filter admits: any filter whose every present list holds the span. */
function reachAdmits(decision: SpanScopeDecision, span: Span): boolean {
  if (decision.kind !== 'some') return decision.kind === 'all';
  return decision.filters.some((filter) =>
    (filter.userIds === undefined || (span.userId !== null && filter.userIds.includes(span.userId))) &&
    (filter.workspaceIds === undefined || (span.workspaceId !== null && filter.workspaceIds.includes(span.workspaceId))));
}

/** What one filter set admits, as every store applies it. */
function filtersAdmit(filters: TraceFilters, span: Span): boolean {
  if ((filters.userId ?? null) !== null && span.userId !== filters.userId) return false;
  if ((filters.workspaceId ?? null) !== null && span.workspaceId !== filters.workspaceId) return false;
  const scope = filters.scope ?? null;
  if (scope === null) return true;
  return (span.userId !== null && scope.userIds.includes(span.userId)) || (span.workspaceId !== null && scope.workspaceIds.includes(span.workspaceId));
}

function pieces(decision: SpanScopeDecision): SpanReach {
  const reach = spanReach(decision);
  assert.notEqual(reach, 'too_wide');
  return reach as SpanReach;
}

function subsets<T>(items: readonly T[]): readonly (readonly T[])[] {
  return items.reduce<(readonly T[])[]>((all, item) => [...all, ...all.map((subset) => [...subset, item])], [[]]);
}

describe('span reach', () => {
  it('admits exactly the spans the reach does, each once, for every pair of filters over a small universe', () => {
    const lists = { users: subsets(USERS).filter((ids) => ids.length > 0), workspaces: subsets(WORKSPACES).filter((ids) => ids.length > 0) };
    const filters: SpanScopeFilter[] = [
      ...lists.users.map((userIds) => ({ userIds })),
      ...lists.workspaces.map((workspaceIds) => ({ workspaceIds })),
      ...lists.users.flatMap((userIds) => lists.workspaces.map((workspaceIds) => ({ userIds, workspaceIds }))),
    ];
    let checked = 0;
    for (let first = 0; first < filters.length; first += 1) {
      for (let second = first; second < filters.length; second += 1) {
        const decision: SpanScopeDecision = { kind: 'some', filters: [filters[first]!, filters[second]!] };
        const reach = pieces(decision);
        const sets = reachFilters(EMPTY_TRACE_FILTERS, reach);
        for (const span of SPANS) {
          const hits = sets.filter((set) => filtersAdmit(set, span)).length;
          assert.equal(hits, reachAdmits(decision, span) ? 1 : 0, `${JSON.stringify(decision.filters)} on ${JSON.stringify(span)}`);
          // A span in hand is held to the same reach its queries would apply.
          assert.equal(spanInReach({ keyId: null, ...span }, reach), hits === 1, `in hand: ${JSON.stringify(decision.filters)} on ${JSON.stringify(span)}`);
        }
        checked += 1;
      }
    }
    assert.equal(checked, (filters.length * (filters.length + 1)) / 2, 'sanity: the sweep covered every pair');
  });



  it('narrows by a caller\'s own filters and never widens past them', () => {
    const reach = pieces({ kind: 'some', filters: [{ workspaceIds: ['ws_1', 'ws_2'], userIds: ['svc_a'] }] });
    const narrowed = reachFilters({ ...EMPTY_TRACE_FILTERS, workspaceId: 'ws_2' }, reach);
    assert.deepEqual(narrowed.map((set) => [set.workspaceId, set.userId]), [['ws_2', 'svc_a']]);
    assert.deepEqual(reachFilters({ ...EMPTY_TRACE_FILTERS, userId: 'svc_b' }, reach), [], 'a person outside the reach reads nothing');
    const scoped = pieces({ kind: 'some', filters: [{ userIds: ['svc_a'] }] });
    assert.deepEqual(reachFilters({ ...EMPTY_TRACE_FILTERS, userId: 'svc_b' }, scoped).map((set) => [set.userId, set.scope]), [['svc_b', { keyIds: [], userIds: ['svc_a'], workspaceIds: [] }]], 'both must hold, so nothing matches');
  });

  it('refuses a reach past the bound rather than fanning out without one', () => {
    const ids = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}${index}`);
    assert.notEqual(spanReach({ kind: 'some', filters: [{ workspaceIds: ids('ws_', 8), userIds: ids('svc_', 8) }] }), 'too_wide');
    assert.equal(MAX_REACH_PIECES, 64);
    assert.equal(spanReach({ kind: 'some', filters: [{ workspaceIds: ids('ws_', 9), userIds: ids('svc_', 8) }] }), 'too_wide');
  });
});
