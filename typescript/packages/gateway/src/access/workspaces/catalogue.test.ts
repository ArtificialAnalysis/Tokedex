// What the workspaces model declares, held to the rules the foundation
// relies on without re-checking at run time: its role catalogue and where
// each role may be assigned, a single source of grants (no entity kind or
// extension stores a role), the route table it joins, and the reveal routes
// the canary lane scans.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  FOUNDATION_ROUTE_ROWS,
  PERMISSION_REGISTRY,
  bindSelfScope,
  isContainerId,
  isSeededEntityId,
  normalizeRoutePattern,
  roleBearingFields,
  type RouteRow,
  type UserRecord,
} from '../contract/index.js';
import { WORKSPACES_REVEAL_ROUTES } from '../../sentinel-canary.fixtures.js';
import {
  DEFAULT_WORKSPACE_ID,
  WORKSPACE_ENTITY_KINDS,
  WORKSPACE_ROUTE_ROWS,
  buildWorkspacesState,
  userInScope,
} from './index.js';
import { SEEDED_TEMPLATES } from './model.js';

function duplicates(values: readonly string[]): readonly string[] {
  return values.filter((value, index) => values.indexOf(value) !== index);
}

/** The `/control/v1/<root>` a pattern sits under, or undefined outside it. */
function versionedRoot(pattern: string): string | undefined {
  return pattern.startsWith('/control/v1/') ? pattern.slice('/control/v1/'.length).split('/')[0] : undefined;
}

describe('workspaces catalogue: roles', () => {


  it('keeps policy files away from bearer keys, since they can rebind identity-provider groups', () => {
    assert.equal(PERMISSION_REGISTRY.permissions.get('policy.apply')?.sessionOnly, true);
    for (const pattern of ['/control/v1/policy/plan', '/control/v1/policy/apply']) {
      const row = WORKSPACE_ROUTE_ROWS.find((entry) => entry.method === 'POST' && entry.pattern === pattern);
      assert.ok(row?.guard !== undefined && !('byBody' in row.guard) && row.guard.sessionOnly === true, pattern);
    }
  });

  it('reaches only the principal through a self scope, and nobody through one left unbound', () => {
    const user: UserRecord = {
      id: 'usr_01J9ZX0000000000000000EEE1', email: 'priya@example.test', emailVerified: true, displayName: 'Priya', status: 'active', statusChangedAt: null,
      statusChangedBy: null, breakGlass: false, authEpoch: 0, via: 'invite', createdAt: 0, createdBy: { kind: 'master_key', id: null },
    };
    const other: UserRecord = { ...user, id: 'usr_01J9ZX0000000000000000EEE3' };
    const vs = buildWorkspacesState({ entities: new Map(), identity: { users: new Map(), assignments: new Map() } });
    const self = { self: true } as const;
    assert.equal(userInScope(other, self, vs, 0), false, 'an unbound self does not reach another user');
    assert.equal(userInScope(user, self, vs, 0), false, 'nor anyone, with no principal to mean');
    const bound = bindSelfScope(self, user.id)!;
    assert.equal(userInScope(user, bound, vs, 0), true, 'bound, it reaches the principal');
    assert.equal(userInScope(other, bound, vs, 0), false, 'and only the principal');
    assert.equal(bindSelfScope(self, null), undefined, 'a principal with no user binds self to nothing');
  });
});

describe('workspaces catalogue: a single grant source', () => {
  it('stores no role in an entity kind', () => {
    assert.ok(WORKSPACE_ENTITY_KINDS.length > 0);
    assert.deepEqual(duplicates(WORKSPACE_ENTITY_KINDS.map((spec) => spec.kind)), []);
    for (const spec of WORKSPACE_ENTITY_KINDS) {
      assert.deepEqual(roleBearingFields(spec), [], `${spec.kind}: roles live only in role assignments`);
    }
  });

});

describe('workspaces catalogue: what it adds to the foundation', () => {
  it('seeds the Default workspace and its templates under ids no minted record can take', () => {
    assert.ok(isContainerId(DEFAULT_WORKSPACE_ID), 'a legacy config key lives in the Default workspace, a container');
    const ids = SEEDED_TEMPLATES.map((template) => template.id);
    assert.deepEqual(duplicates(ids), [], 'no two seeded templates share an id');
    for (const id of ids) assert.ok(isSeededEntityId(id), id);
  });
});

describe('workspaces catalogue: routes', () => {

  it('serves principal-gated control rows under its own roots only, none a foundation resource', () => {
    const roots = ['workspaces', 'templates', 'policy'];
    const foundationRoots = new Set(FOUNDATION_ROUTE_ROWS.map((row) => versionedRoot(row.pattern)).filter((root) => root !== undefined));
    for (const root of roots) assert.ok(!foundationRoots.has(root), `${root} is a foundation resource`);
    assert.ok(WORKSPACE_ROUTE_ROWS.some((row) => row.filtersRows === true), 'its lists filter by the reader\'s scope');
    for (const row of WORKSPACE_ROUTE_ROWS) {
      const at = `${row.method} ${row.pattern}`;
      assert.ok(row.plane === 'control' && row.access === 'principal', `${at} is a principal-gated control route`);
      assert.ok(roots.includes(versionedRoot(row.pattern) ?? ''), `${at} is under its own roots`);
    }
  });

  it('registers every row that reveals a secret for the canary lane', () => {
    const shape = (route: Pick<RouteRow, 'method' | 'pattern'>) => `${route.method} /${normalizeRoutePattern(route.pattern)}`;
    assert.deepEqual(WORKSPACE_ROUTE_ROWS.filter((row) => row.reveals === true).map(shape).sort(), WORKSPACES_REVEAL_ROUTES.map(shape).sort());
  });
});
