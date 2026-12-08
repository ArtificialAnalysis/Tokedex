import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { AccessApiError } from './errors.js';
import {
  BASELINE_PERMISSIONS,
  FOUNDATION_PERMISSIONS,
  FOUNDATION_PRESETS,
  PERMISSION_REGISTRY,
  WORKSPACE_PERMISSIONS,
  WORKSPACE_PRESETS,
  allows,
  canonicalGrants,
  expandPreset,
  intersectGrants,
  isAdminGrade,
  isGrantSubset,
  parseGrantStatements,
  personalTokenGrants,
  presetPermissionNames,
  scopeFilterFor,
  withBaseline,
  withoutSessionOnly,
  type AuthzResource,
  type GrantScope,
  type GrantStatement,
} from './permissions.js';

const PERMISSION_NAME_PATTERN = /^[a-z][a-z_]*\.[a-z][a-z_]*$/;
const PRESET_ID_PATTERN = /^[a-z][a-z0-9-]{1,39}$/;

// ── A small, deterministic universe for the property tests ──────────────────

const PERMISSIONS = ['inference_keys.read', 'inference_keys.manage', 'usage.read', 'catalogue.read'] as const;
const WORKSPACES = ['ws_A', 'ws_B', 'ws_C'] as const;
const USERS = ['usr_1', 'usr_2', 'usr_3'] as const;

function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function subsetOf<T>(random: () => number, items: readonly T[], minimum = 0): T[] {
  const picked = items.filter(() => random() < 0.5);
  while (picked.length < minimum) {
    const item = items[Math.floor(random() * items.length)] as T;
    if (!picked.includes(item)) picked.push(item);
  }
  return picked;
}

function randomScope(random: () => number): GrantScope {
  const scope: { workspaceIds?: readonly string[]; userIds?: readonly string[]; self?: true } = {};
  if (random() < 0.4) scope.workspaceIds = subsetOf(random, WORKSPACES, 1);
  if (random() < 0.35) scope.userIds = subsetOf(random, USERS, 1);
  if (random() < 0.3) scope.self = true;
  return scope;
}

function randomGrants(random: () => number): GrantStatement[] {
  const count = Math.floor(random() * 4);
  return Array.from({ length: count }, () => ({ permissions: subsetOf(random, PERMISSIONS, 1), scope: randomScope(random) }));
}

function randomPrincipal(random: () => number): string | null {
  return random() < 0.2 ? null : (USERS[Math.floor(random() * USERS.length)] as string);
}

// Every combination of container and holder.
const RESOURCES: readonly AuthzResource[] = [null, ...WORKSPACES].flatMap((workspaceId) => [null, ...USERS].map((userId) => ({ workspaceId, userId })));

const ITERATIONS = 3000;

function forAllChecks(check: (permissionName: string, resource: AuthzResource) => void): void {
  for (const permissionName of PERMISSIONS) {
    for (const resource of RESOURCES) check(permissionName, resource);
  }
}

describe('permission registry', () => {
  it('registers the foundation vocabulary, with its flags', () => {
    for (const name of [
      'status.read', 'catalogue.read', 'catalogue.manage', 'credentials.read', 'credentials.manage', 'settings.manage',
      'inference_keys.read', 'inference_keys.manage', 'management_keys.read', 'management_keys.manage', 'budgets.read',
      'budgets.manage', 'pricing.read', 'pricing.manage', 'spend.read', 'usage.read', 'traces.read', 'audit.read',
      'playground.use', 'users.read', 'users.manage', 'invites.create', 'identity.read', 'identity.manage',
    ]) {
      assert.ok(PERMISSION_REGISTRY.permissions.has(name), name);
    }
    const flags = (name: string) => PERMISSION_REGISTRY.permissions.get(name);
    assert.equal(flags('identity.manage')?.sessionOnly, true);
    assert.equal(flags('invites.create')?.scopable, true);
    assert.equal(flags('traces.read')?.contentBearing, true);
    const personalOnly = [...PERMISSION_REGISTRY.permissions.values()].filter((spec) => spec.personalOnly).map((spec) => spec.name);
    assert.deepEqual(personalOnly, ['idp_bindings.stage']);
    assert.equal(flags('idp_bindings.stage')?.adminGrade, false);
    assert.equal(flags('idp_bindings.stage')?.sessionOnly, false);
    assert.ok(!(expandPreset('admin')[0]?.permissions ?? []).includes('idp_bindings.stage'), 'a shared key\'s every_storable skips it');
    assert.ok((expandPreset('admin', {}, { personal: true })[0]?.permissions ?? []).includes('idp_bindings.stage'), 'a personal token\'s includes it');
    assert.throws(() => parseGrantStatements([{ permissions: ['idp_bindings.stage'], scope: {} }], { forKey: true }), (error: unknown) => error instanceof AccessApiError && error.code === 'invalid_capability');
    assert.doesNotThrow(() => parseGrantStatements([{ permissions: ['idp_bindings.stage'], scope: {} }], { forKey: true, personal: true }));
    const adminGrade = [...PERMISSION_REGISTRY.permissions.values()].filter((spec) => spec.adminGrade).map((spec) => spec.name).sort();
    assert.deepEqual(adminGrade, ['credentials.manage', 'identity.manage', 'idp_bindings.manage', 'management_keys.manage', 'policy.apply', 'users.manage']);
  });

  it('holds every permission and preset once, well named, and every preset to registered, storable permissions', () => {
    const permissions = [...FOUNDATION_PERMISSIONS, ...WORKSPACE_PERMISSIONS];
    assert.equal(PERMISSION_REGISTRY.permissions.size, permissions.length, 'no permission is declared twice');
    for (const spec of permissions) assert.match(spec.name, PERMISSION_NAME_PATTERN);
    const presets = [...FOUNDATION_PRESETS, ...WORKSPACE_PRESETS];
    assert.equal(PERMISSION_REGISTRY.presets.size, presets.length, 'no preset is declared twice');
    for (const preset of presets) {
      assert.match(preset.id, PRESET_ID_PATTERN);
      for (const name of presetPermissionNames(preset)) {
        const spec = PERMISSION_REGISTRY.permissions.get(name);
        assert.ok(spec !== undefined, `preset ${preset.id} names unregistered ${name}`);
        assert.ok(!spec.sessionOnly, `preset ${preset.id} names session-only ${name}`);
        if (preset.requiredScope !== undefined) assert.ok(spec.scopable, `scoped preset ${preset.id} names unscopable ${name}`);
      }
    }
  });

  it('expands every preset from the whole registry, never including session-only permissions', () => {
    const admin = expandPreset('admin')[0]?.permissions ?? [];
    assert.ok(admin.includes('workspaces.manage'), 'admin covers the workspaces permissions');
    assert.ok(!admin.includes('identity.manage') && !admin.includes('policy.apply'), 'admin keys never hold session-only permissions');
    const auditor = expandPreset('auditor')[0]?.permissions ?? [];
    assert.ok(auditor.includes('workspaces.read') && auditor.includes('audit.read') && auditor.includes('users.read'));
    assert.ok(!auditor.includes('traces.read'), 'the auditor never reads captured prompts');
    assert.ok(auditor.every((name) => name.endsWith('.read')));
  });

  it('refuses a scoped expansion of a preset that holds install-wide permissions', () => {
    assert.throws(() => expandPreset('viewer', { workspaceIds: ['ws_A'] }), (error: unknown) => error instanceof AccessApiError && error.code === 'invalid_capability');
    assert.deepEqual(expandPreset('key-manager', { workspaceIds: ['ws_A'] }), [
      { permissions: ['budgets.read', 'inference_keys.manage', 'inference_keys.read', 'spend.read', 'usage.read'], scope: { workspaceIds: ['ws_A'] } },
    ]);
  });

  it('marks grants admin-grade by registry flag, unless confined to the principal itself', () => {
    assert.equal(isAdminGrade([{ permissions: ['users.manage'], scope: { workspaceIds: ['ws_A'] } }]), true);
    assert.equal(isAdminGrade(expandPreset('viewer')), false);
    assert.equal(isAdminGrade([{ permissions: ['management_keys.manage'], scope: { self: true } }]), false, 'minting one\'s own tokens');
    assert.equal(isAdminGrade([{ permissions: ['management_keys.manage'], scope: { self: true, workspaceIds: ['ws_A'] } }]), false);
    assert.equal(isAdminGrade([{ permissions: ['management_keys.manage'], scope: { userIds: ['usr_1'] } }]), true);
  });
});

describe('grant parsing: a restriction is never read as a grant', () => {
  const refuse = (raw: unknown, forKey = true): string => {
    try {
      parseGrantStatements(raw, { forKey });
    } catch (error) {
      assert.ok(error instanceof AccessApiError);
      return error.code;
    }
    assert.fail(`accepted ${JSON.stringify(raw)}`);
  };

  it('refuses wildcards, unknown permissions and empty permission lists', () => {
    assert.equal(refuse([{ permissions: ['*'], scope: {} }]), 'validation_failed');
    assert.equal(refuse([{ permissions: ['inference_keys.*'], scope: {} }]), 'validation_failed');
    assert.equal(refuse([{ permissions: ['admin'], scope: {} }]), 'validation_failed');
    assert.equal(refuse([{ permissions: [], scope: {} }]), 'validation_failed');
    assert.equal(refuse([]), 'validation_failed');
  });

  it('refuses an omitted scope and empty scope lists instead of reading them as install-wide', () => {
    assert.equal(refuse([{ permissions: ['usage.read'] }]), 'validation_failed');
    assert.equal(refuse([{ permissions: ['usage.read'], scope: { workspaceIds: [] } }]), 'validation_failed');
    assert.equal(refuse([{ permissions: ['usage.read'], scope: { userIds: [] } }]), 'validation_failed');
    assert.equal(refuse([{ permissions: ['usage.read'], scope: { self: false } }]), 'validation_failed');
    assert.equal(refuse([{ permissions: ['usage.read'], scope: { routes: ['/control'] } }]), 'validation_failed');
    assert.equal(refuse([{ permissions: ['usage.read'], scope: {}, allowed_routes: ['/control'] }]), 'validation_failed');
  });

  it('refuses ids that are not containers or principals', () => {
    assert.equal(refuse([{ permissions: ['usage.read'], scope: { workspaceIds: ['usr_01J9ZX0000000000000000ABCD'] } }]), 'validation_failed');
    assert.equal(refuse([{ permissions: ['usage.read'], scope: { userIds: ['ws_default'] } }]), 'validation_failed');
  });

  it('refuses session-only permissions on keys and scoped install-wide permissions', () => {
    assert.equal(refuse([{ permissions: ['identity.manage'], scope: {} }]), 'invalid_capability');
    assert.equal(refuse([{ permissions: ['pricing.read'], scope: { workspaceIds: ['ws_default'] } }]), 'invalid_capability');
    assert.deepEqual(parseGrantStatements([{ permissions: ['identity.manage'], scope: {} }], { forKey: false }), [
      { permissions: ['identity.manage'], scope: {} },
    ]);
  });

  it('orders canonical grants by code unit, never by locale', () => {
    const upper = { permissions: ['usage.read'], scope: { userIds: ['usr_01J9ZX0000000000000000ZZZZ'] } };
    const lower = { permissions: ['usage.read'], scope: { userIds: ['usr_01J9ZX0000000000000000aaaa'] } };
    // A locale collation puts "a" before "Z"; UTF-16 code units put "Z" (0x5A) first.
    assert.deepEqual(canonicalGrants([lower, upper]), [upper, lower]);
    assert.deepEqual(canonicalGrants([upper, lower]), [upper, lower]);
  });

});

describe('allows', () => {
  it('covers an install resource only with an unscoped statement', () => {
    assert.equal(allows([{ permissions: ['usage.read'], scope: {} }], 'usage.read', {}, null), true);
    assert.equal(allows([{ permissions: ['usage.read'], scope: { workspaceIds: ['ws_A'] } }], 'usage.read', {}, null), false);
  });

  it('treats scope dimensions as conjunctive', () => {
    const grants: GrantStatement[] = [{ permissions: ['inference_keys.manage'], scope: { workspaceIds: ['ws_A'], self: true } }];
    assert.equal(allows(grants, 'inference_keys.manage', { workspaceId: 'ws_A', userId: 'usr_1' }, 'usr_1'), true);
    assert.equal(allows(grants, 'inference_keys.manage', { workspaceId: 'ws_A', userId: 'usr_2' }, 'usr_1'), false);
    assert.equal(allows(grants, 'inference_keys.manage', { workspaceId: 'ws_B', userId: 'usr_1' }, 'usr_1'), false);
  });

  it('matches nothing through an empty list or a self grant without a principal', () => {
    assert.equal(allows([{ permissions: ['usage.read'], scope: { workspaceIds: [] } }], 'usage.read', { workspaceId: 'ws_A' }, null), false);
    assert.equal(allows([{ permissions: ['usage.read'], scope: { self: true } }], 'usage.read', { userId: 'usr_1' }, null), false);
    assert.equal(allows([], 'usage.read', {}, null), false);
  });

  it('adds only the baseline to every principal', () => {
    assert.deepEqual(BASELINE_PERMISSIONS, ['catalogue.read']);
    assert.equal(allows(withBaseline([]), 'catalogue.read', {}, null), true);
    assert.equal(allows(withBaseline([]), 'status.read', {}, null), false);
  });
});

describe('intersectGrants (property)', () => {
  it('allows exactly what both sides allow', () => {
    const random = prng(7);
    for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
      const left = randomGrants(random);
      const right = randomGrants(random);
      const principal = randomPrincipal(random);
      const both = intersectGrants(left, right);
      forAllChecks((permissionName, resource) => {
        const intersected = allows(both, permissionName, resource, principal);
        const each = allows(left, permissionName, resource, principal) && allows(right, permissionName, resource, principal);
        const context = JSON.stringify({ left, right, principal, permissionName, resource });
        assert.equal(intersected, each, context);
      });
      assert.equal(isGrantSubset(both, left, { targetUserId: principal, actorUserId: principal }), true);
      assert.equal(isGrantSubset(both, right, { targetUserId: principal, actorUserId: principal }), true);
    }
  });

});

describe('isGrantSubset (property)', () => {

  it('is reflexive for the same principal, and every grant set covers the empty one', () => {
    const random = prng(13);
    for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
      const grants = randomGrants(random);
      const principal = randomPrincipal(random);
      assert.equal(isGrantSubset(grants, grants, { targetUserId: principal, actorUserId: principal }), true, JSON.stringify(grants));
      assert.equal(isGrantSubset([], grants, { targetUserId: principal, actorUserId: principal }), true);
    }
  });




  it('never treats a scope in one dimension as a subset of a scope in another', () => {
    const byUser: GrantStatement[] = [{ permissions: ['usage.read'], scope: { userIds: ['usr_1'] } }];
    const byWorkspace: GrantStatement[] = [{ permissions: ['usage.read'], scope: { workspaceIds: ['ws_A'] } }];
    const binding = { targetUserId: null, actorUserId: null };
    assert.equal(isGrantSubset(byWorkspace, byUser, binding), false);
    assert.equal(isGrantSubset(byUser, byWorkspace, binding), false);
    assert.equal(isGrantSubset([{ permissions: ['usage.read'], scope: { workspaceIds: ['ws_A'], userIds: ['usr_1'] } }], byUser, binding), true);
    assert.equal(isGrantSubset([{ permissions: ['usage.read'], scope: {} }], byWorkspace, binding), false);
  });

  it('combines actor statements that differ only in list values', () => {
    const actor: GrantStatement[] = [
      { permissions: ['usage.read'], scope: { workspaceIds: ['ws_A'] } },
      { permissions: ['usage.read'], scope: { workspaceIds: ['ws_B'] } },
    ];
    assert.equal(isGrantSubset([{ permissions: ['usage.read'], scope: { workspaceIds: ['ws_A', 'ws_B'] } }], actor, { targetUserId: null, actorUserId: null }), true);
    assert.equal(isGrantSubset([{ permissions: ['usage.read'], scope: { workspaceIds: ['ws_A', 'ws_C'] } }], actor, { targetUserId: null, actorUserId: null }), false);
  });

  it('lets a scoped delegate hand out the baseline it does not hold explicitly', () => {
    const developer: GrantStatement[] = [
      { permissions: ['catalogue.read'], scope: {} },
      { permissions: ['inference_keys.manage'], scope: { workspaceIds: ['ws_A'], self: true } },
    ];
    const workspaceAdmin: GrantStatement[] = [{ permissions: ['inference_keys.manage'], scope: { workspaceIds: ['ws_A'] } }];
    assert.equal(isGrantSubset(developer, workspaceAdmin, { targetUserId: 'usr_9', actorUserId: 'usr_1' }), true);
    assert.equal(isGrantSubset([{ permissions: ['status.read'], scope: {} }], workspaceAdmin, { targetUserId: 'usr_9', actorUserId: 'usr_1' }), false);
  });
});

describe('scopeFilterFor (property)', () => {

  it('answers none, never all, for grants that restrict to nothing', () => {
    assert.deepEqual(scopeFilterFor([{ permissions: ['usage.read'], scope: { workspaceIds: [] } }], 'usage.read', null), { kind: 'none' });
    assert.deepEqual(scopeFilterFor([{ permissions: ['usage.read'], scope: { self: true } }], 'usage.read', null), { kind: 'none' });
    assert.deepEqual(scopeFilterFor([], 'usage.read', 'usr_1'), { kind: 'none' });
    assert.deepEqual(scopeFilterFor([{ permissions: ['usage.read'], scope: {} }], 'usage.read', null), { kind: 'all' });
  });
});

describe('personal access tokens', () => {
  it('act with stored ∩ holder, minus session-only permissions', () => {
    const stored = parseGrantStatements([{ permissions: ['inference_keys.manage', 'usage.read'], scope: {} }], { forKey: true });
    const holder: GrantStatement[] = [{ permissions: ['usage.read', 'identity.manage'], scope: {} }];
    assert.deepEqual(personalTokenGrants(stored, holder), [{ permissions: ['usage.read'], scope: {} }]);
    assert.deepEqual(personalTokenGrants(stored, []), [], 'a demoted holder narrows every token at once');
    assert.deepEqual(withoutSessionOnly([{ permissions: ['identity.manage'], scope: {} }]), []);
    assert.deepEqual(canonicalGrants([]), []);
  });
});
