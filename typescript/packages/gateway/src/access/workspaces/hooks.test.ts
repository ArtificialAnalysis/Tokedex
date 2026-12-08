// Each part of the workspaces model on its own, over a state built the way
// the snapshot builder builds it: grants from role assignments only, sign-in
// mapping keyed by provider, invite targets inside the actor's reach, the
// issue-time clamps and their adjustments, what the request path is handed,
// who sees which amounts, budgets as policy, progressive
// disclosure, offboarding, and the review digest.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  NO_HOLDER_FACTS,
  PLAYGROUND_TAG,
  PRINCIPAL_CAPS,
  composeSnapshotKey,
  isGrantSubset,
  type AccessKeyRecord,
  type ControlPrincipal,
  type GrantStatement,
  type KeyWriteValidation,
  type NormalizedClaims,
  type RoleAssignment,
  type UserRecord,
} from '../contract/index.js';
import {
  authorizeBudgetWrite,
  budgetReadResource,
  budgetResource,
  buildWorkspacesState,
  canSelfServeKey,
  describeAttributionId,
  grantsFor,
  offboardingPlan,
  requestPolicy,
  userInScope,
  validateKeyWrite,
} from './index.js';
import { mapIdentityClaims, parseInviteTarget, parseOrgRoleMapping } from './identity.js';
import { documentOf, withWorkspace, type BudgetSetting, type PolicyDocument } from './document.js';
import { features } from './features.js';
import { DEFAULT_WORKSPACE_ID, parseIdpBindings, type IdpBinding, type WorkspaceRecord } from './model.js';
import { exportYaml, parsePolicyFile } from './policy-file.js';
import { assertTightensOnly, effectivePolicy } from './policy.js';
import { computeReview } from './review.js';
import { DEVELOPER_MAX_KEYS } from './roles.js';
import type { WorkspacesState } from './state.js';

const NOW = Date.UTC(2026, 8, 29, 12);
const DAY = 86_400_000;
const ACME = 'ws_01J9ZX000000000000000ACME1';
const GLOBEX = 'ws_01J9ZX000000000000000GL0B1';
const SANDBOX = 'ws_01J9ZX000000000000000SANDB';

const OWNER = 'usr_01J9ZX00000000000000000WNR';
const DEV = 'usr_01J9ZX0000000000000000DEV1';
const VIEWER = 'usr_01J9ZX0000000000000000V1EW';
const CONTRACTOR = 'usr_01J9ZX00000000000000C0NTR';
const WS_ADMIN = 'usr_01J9ZX0000000000000000WSA1';
const MIXED = 'usr_01J9ZX0000000000000000M1XD';

function user(id: `usr_${string}`, status: UserRecord['status'] = 'active'): UserRecord {
  return {
    id, email: `${id}@example.test`, emailVerified: true, displayName: id.slice(-4), status, statusChangedAt: null, statusChangedBy: null,
    breakGlass: false, authEpoch: 0, via: 'invite', createdAt: 0, createdBy: { kind: 'system', id: null },
  };
}

let serial = 0;
function assignment(userId: `usr_${string}`, role: string, workspaceId?: string, expiresAt: number | null = null, source: RoleAssignment['source'] = 'manual', providerId: string | null = null): RoleAssignment {
  serial += 1;
  return {
    id: `rol_01J9ZX0000000000000000${String(serial).padStart(4, '0')}` as `rol_${string}`,
    userId, role, scope: workspaceId === undefined ? {} : { workspaceId }, source, providerId, expiresAt, createdAt: 0, createdBy: { kind: 'system', id: null },
  };
}

function workspace(overrides: Partial<WorkspaceRecord> & Pick<WorkspaceRecord, 'slug' | 'name'>): WorkspaceRecord {
  return {
    purpose: 'project', tags: [], status: 'active', statusChangedAt: null, statusReason: null, guardrail: {}, rules: {}, idpBindings: [],
    policyRevision: 1, createdAt: 0, ...overrides,
  };
}

function state(options: { readonly workspaces?: Readonly<Record<string, WorkspaceRecord>>; readonly assignments?: readonly RoleAssignment[]; readonly users?: readonly UserRecord[]; readonly org?: WorkspaceRecord['guardrail']; readonly lock?: boolean } = {}): WorkspacesState {
  const entities = new Map<string, Map<string, unknown>>();
  entities.set('workspace', new Map(Object.entries(options.workspaces ?? {})));
  if (options.org !== undefined || options.lock !== undefined) entities.set('org_policy', new Map([['cfg_default', { policy: options.org ?? {}, lockIdpBindings: options.lock ?? false, policyRevision: 3 }]]));
  const byUser = new Map<string, RoleAssignment[]>();
  for (const held of options.assignments ?? []) byUser.set(held.userId, [...(byUser.get(held.userId) ?? []), held]);
  const users = new Map((options.users ?? [OWNER, DEV, VIEWER, CONTRACTOR, WS_ADMIN, MIXED].map((id) => user(id as `usr_${string}`))).map((record) => [record.id, record]));
  return buildWorkspacesState({ entities, identity: { users, assignments: byUser } });
}

function key(overrides: Partial<AccessKeyRecord> = {}): AccessKeyRecord {
  return {
    keyId: '01J9ZX0000000000000000KEY1', type: 'inference', name: 'k', description: null, status: 'active',
    owner: { kind: 'service', userId: null, workspaceId: ACME }, createdAt: NOW, createdBy: { kind: 'system', id: null }, updatedAt: NOW,
    expiresAt: null, disabledAt: null, revokedAt: null, revokedReason: null, allowedModels: null, allowedProviders: null, grants: null, preset: null, limits: { rpm: null }, tags: [],
    extensions: {}, secrets: [{ generation: 0, format: 'v2', verifier: 'hmac1:v1:0', createdAt: NOW, notAfter: null, retiredAt: null }], heldBy: null, recordRevision: 1, ...overrides,
  };
}

function session(userId: `usr_${string}`, grants: readonly GrantStatement[] = []): ControlPrincipal {
  return { kind: 'user', userId, displayName: 'x', grants, via: { method: 'session', sessionId: 'ses_01J9ZX0000000000000000ABCD', csrfToken: 'c', authenticatedAt: NOW, credentialBinding: { kind: 'user', authEpoch: 0 } } };
}

const MASTER: ControlPrincipal = { kind: 'master', breakGlass: false, credentialFingerprint: 'x', via: { method: 'bearer' } };

function create(vs: WorkspacesState, proposed: AccessKeyRecord, actor: ControlPrincipal = MASTER, held = 0): KeyWriteValidation {
  return validateKeyWrite({ kind: 'create', type: proposed.type, before: undefined, proposed, holderKeyCount: held, actorKey: null, now: NOW }, actor, vs);
}

describe('workspaces: the module', () => {

  it('has a Default workspace, named "Default", on every install, whether or not it was ever written', () => {
    const vs = state();
    assert.equal(vs.workspaces.get(DEFAULT_WORKSPACE_ID)?.name, 'Default');
    assert.equal(vs.workspaces.get(DEFAULT_WORKSPACE_ID)?.slug, 'default');
  });
});

describe('workspaces: grants come from role assignments only', () => {
  const vs = state({ workspaces: { [ACME]: workspace({ slug: 'acme', name: 'Acme' }), [GLOBEX]: workspace({ slug: 'globex', name: 'Globex' }) } });

  it('org roles: an owner holds everything, an admin all but sign-in settings, a viewer reads and uses the playground, a member only the playground (and their own tokens)', () => {
    const owner = grantsFor(user(OWNER), [assignment(OWNER, 'owner')], vs, NOW);
    assert.ok(owner.some((statement) => statement.permissions.includes('identity.manage')));
    const admin = grantsFor(user(OWNER), [assignment(OWNER, 'admin')], vs, NOW);
    assert.ok(!admin.some((statement) => statement.permissions.includes('identity.manage')));
    assert.ok(admin.some((statement) => statement.permissions.includes('policy.apply')));
    assert.equal(isGrantSubset(owner, admin, { targetUserId: DEV, actorUserId: OWNER }), false, 'only an owner grants owner');
    const others = (grants: readonly GrantStatement[]) => grants.filter((statement) => statement.scope.self !== true);
    const viewer = grantsFor(user(OWNER), [assignment(OWNER, 'viewer')], vs, NOW);
    assert.ok(others(viewer).every((statement) => statement.permissions.every((name) => name.endsWith('.read') || name === 'playground.use')));
    assert.ok(viewer.some((statement) => statement.permissions.includes('playground.use')));
    assert.deepEqual(others(grantsFor(user(OWNER), [assignment(OWNER, 'member')], vs, NOW)).flatMap((statement) => statement.permissions), ['playground.use']);
  });

  it('workspace roles reach their workspace only: admin > developer > viewer', () => {
    const admin = grantsFor(user(WS_ADMIN), [assignment(WS_ADMIN, 'workspace_admin', ACME)], vs, NOW);
    assert.ok(admin.some((statement) => statement.permissions.includes('inference_keys.manage') && statement.scope.workspaceIds?.[0] === ACME && statement.scope.self !== true));
    assert.ok(!admin.some((statement) => statement.permissions.includes('workspaces.manage')), 'policy and budgets are the org\'s');
    // Held over their workspace alone, it reaches only people's and models' budgets there (`authorizeBudgetWrite`): never a key's, nor the workspace's own.
    const budgets = admin.filter((statement) => statement.permissions.includes('budgets.manage'));
    assert.ok(budgets.length > 0 && budgets.every((statement) => statement.scope.workspaceIds?.length === 1 && statement.scope.workspaceIds[0] === ACME && statement.scope.self !== true));
    const developer = grantsFor(user(DEV), [assignment(DEV, 'workspace_developer', ACME)], vs, NOW);
    assert.ok(developer.some((statement) => statement.permissions.includes('inference_keys.manage') && statement.scope.self === true && statement.scope.workspaceIds?.[0] === ACME));
    const viewer = grantsFor(user(VIEWER), [assignment(VIEWER, 'workspace_viewer', ACME)], vs, NOW);
    assert.ok(viewer.every((statement) => statement.permissions.every((name) => name.endsWith('.read'))));
    assert.ok(!viewer.some((statement) => statement.permissions.includes('playground.use')), 'a workspace viewer has no playground');
    assert.equal(isGrantSubset(admin, developer, { targetUserId: WS_ADMIN, actorUserId: DEV }), false);
    assert.equal(isGrantSubset(developer, admin, { targetUserId: DEV, actorUserId: WS_ADMIN }), true, 'an admin can make someone a developer');
    assert.equal(isGrantSubset(grantsFor(user(DEV), [assignment(DEV, 'workspace_developer', GLOBEX)], vs, NOW), admin, { targetUserId: DEV, actorUserId: WS_ADMIN }), false, 'never into another workspace');
  });





  it('self-service: org administrators and workspace admins and developers mint their own; a viewer does not', () => {
    assert.equal(canSelfServeKey(user(OWNER), [assignment(OWNER, 'owner')], NOW).mode, 'direct');
    assert.equal(canSelfServeKey(user(DEV), [assignment(DEV, 'workspace_developer', ACME)], NOW).mode, 'direct');
    const developer = canSelfServeKey(user(DEV), [assignment(DEV, 'workspace_developer', ACME)], NOW);
    assert.equal(developer.mode === 'direct' ? developer.policy.maxKeys : 0, 25, 'developers\' own keys are capped');
    assert.equal(canSelfServeKey(user(VIEWER), [assignment(VIEWER, 'workspace_viewer', ACME)], NOW).mode, 'none');
  });

});

describe('workspaces: a role\'s end is judged at the caller\'s clock, never when the state was built', () => {
  // The state is rebuilt only when an entity changes, so it can be hours old
  // when it is asked: a contractor's admin role here ends a minute after it
  // was built, and the questions come an hour later.
  const ENDS = NOW + 60_000;
  const LATER = NOW + 3_600_000;
  const contractorRoles = [assignment(CONTRACTOR, 'member'), assignment(CONTRACTOR, 'workspace_admin', ACME, ENDS)];
  const mixedRoles = [assignment(MIXED, 'member'), assignment(MIXED, 'workspace_admin', ACME, ENDS), assignment(MIXED, 'workspace_developer', GLOBEX)];
  const vs = state({
    workspaces: { [ACME]: workspace({ slug: 'acme', name: 'Acme' }), [GLOBEX]: workspace({ slug: 'globex', name: 'Globex' }) },
    assignments: [...contractorRoles, ...mixedRoles, assignment(WS_ADMIN, 'workspace_admin', ACME)],
  });

  it('carries no clock of its own', () => {
    assert.equal('now' in vs, false);
  });

  it('reaches a person from a workspace only while their role there lasts', () => {
    assert.equal(userInScope(user(CONTRACTOR), { workspaceIds: [ACME] }, vs, NOW), true);
    assert.equal(userInScope(user(CONTRACTOR), { workspaceIds: [ACME] }, vs, LATER), false);
  });



  it('holds keys, and refuses an invite\'s end, by the clock it is asked at', () => {
    const personal = key({ owner: { kind: 'personal', userId: CONTRACTOR, workspaceId: ACME } });
    assert.deepEqual([requestPolicy(personal, vs, NOW).suspended, requestPolicy(personal, vs, NOW).notAfterMs], [null, ENDS]);
    assert.equal(requestPolicy(personal, vs, LATER).suspended, 'no_role');
    const mint = (now: number) => validateKeyWrite({ kind: 'create', type: 'inference', before: undefined, proposed: personal, holderKeyCount: 0, actorKey: null, now }, session(CONTRACTOR), vs);
    assert.doesNotThrow(() => mint(NOW));
    assert.throws(() => mint(LATER), { code: 'holder_cannot_hold_keys' });
    const admin = session(WS_ADMIN, grantsFor(user(WS_ADMIN), [assignment(WS_ADMIN, 'workspace_admin', ACME)], vs, NOW));
    const target = { workspaceId: ACME, role: 'developer', accessEndsAt: new Date(NOW + 1_800_000).toISOString() } as const;
    assert.equal(parseInviteTarget(target, admin, vs, NOW).assignments[0]?.expiresAt, NOW + 1_800_000);
    assert.throws(() => parseInviteTarget(target, admin, vs, LATER), /future/, 'an end that has passed is refused, however old the state');
  });
});

describe('workspaces: identity-provider groups', () => {
  const vs = state({
    workspaces: {
      [ACME]: workspace({ slug: 'search', name: 'Search', idpBindings: [{ providerId: 'okta', group: 'team-search', role: 'developer' }, { providerId: 'okta', group: 'search-leads', role: 'admin' }] }),
      [GLOBEX]: workspace({ slug: 'support', name: 'Support', idpBindings: [{ providerId: 'okta', group: 'support', role: 'viewer' }] }),
    },
  });
  const mapping = parseOrgRoleMapping({ admin: ['nw-platform'], viewer: ['nw-finance'] }, 'providers.okta.roleMapping.orgRoles');
  const claims = (groups: readonly string[] | null, providerId = 'okta'): NormalizedClaims => ({ providerId, issuer: 'https://idp.test', subject: 's', email: null, emailVerified: true, name: null, groups });



  it('refuses a person no org mapping and no binding matches (sso_no_role)', () => {
    const denied = mapIdentityClaims(claims(['sales']), mapping, vs.workspaces);
    assert.deepEqual(denied.outcome === 'deny' ? denied.reason : null, 'sso_no_role');
    assert.ok(denied.explain.length > 0, 'the trace says what was tried');
  });


  it('writes a binding only to a configured provider, keeping one held as it is whose provider left', () => {
    const held: readonly IdpBinding[] = [{ providerId: 'gone', group: 'g', role: 'viewer' }];
    const added = { providerId: 'okta', group: 'new', role: 'developer' };
    assert.deepEqual(parseIdpBindings([added, { providerId: 'gone', group: 'g', role: 'viewer' }], 'bindings', { configured: ['okta'], held }), [held[0], added]);
    const unconfigured = (at: number) => ({ code: 'validation_failed', message: `bindings[${at}].providerId names an identity provider this gateway configures`, details: { param: `bindings[${at}].providerId` } });
    // Indexed as sent, not as the bindings sort.
    assert.throws(() => parseIdpBindings([added, { providerId: 'gone', group: 'g', role: 'admin' }], 'bindings', { configured: ['okta'], held }), unconfigured(1), 'a held binding is not changed');
    assert.throws(() => parseIdpBindings([{ providerId: 'other', group: 'x', role: 'viewer' }], 'bindings', { configured: ['okta'], held }), unconfigured(0));
    assert.deepEqual(parseIdpBindings([...held], 'bindings', { configured: [], held }), held, 'with no provider configured, what is held is kept');
    assert.throws(() => parseIdpBindings([...held, added], 'bindings', { configured: [], held }), unconfigured(1));
  });

  it('plans an export that still holds a binding whose provider left, and refuses a new one at its line', () => {
    const document = documentOf(state({ workspaces: { [ACME]: workspace({ slug: 'acme', name: 'Acme', idpBindings: [{ providerId: 'gone', group: 'g', role: 'viewer' }] }) } }), undefined);
    const text = exportYaml(document);
    assert.ok(text.startsWith('# Tokedex organisation policy.'));
    assert.doesNotThrow(() => parsePolicyFile(text, document, NOW, ['okta']));
    const added = '      - { providerId: other, group: x, role: viewer }';
    const at = { line: text.split('\n').length, column: added.indexOf('other') + 1 };
    assert.throws(() => parsePolicyFile(`${text}${added}\n`, document, NOW, ['okta']), {
      code: 'policy_file_invalid', details: { param: 'workspaces[1].idpBindings[1].providerId', extra: { ...at, path: 'workspaces[1].idpBindings[1].providerId' } },
    });
  });

  it('refuses a malformed providers-file mapping at boot, naming where', () => {
    assert.throws(() => parseOrgRoleMapping({ workspace_admin: ['x'] }, 'providers.okta.roleMapping.orgRoles'), /providers\.okta\.roleMapping\.orgRoles\.workspace_admin/);
    assert.throws(() => parseOrgRoleMapping({ rules: [] }, 'p'), /p\.rules is not an org role/);
    assert.throws(() => parseOrgRoleMapping(['admins'], 'p'), /p is \{ owner\?/);
    assert.deepEqual(parseOrgRoleMapping(undefined, 'p'), {});
  });
});

describe('workspaces: invites', () => {
  const vs = state({ workspaces: { [ACME]: workspace({ slug: 'acme', name: 'Acme' }), [GLOBEX]: workspace({ slug: 'globex', name: 'Globex' }) } });
  const acmeAdmin = session(WS_ADMIN, grantsFor(user(WS_ADMIN), [assignment(WS_ADMIN, 'workspace_admin', ACME)], vs, NOW));

  it('places a contractor as a developer of one workspace until their access ends', () => {
    const parsed = parseInviteTarget({ workspaceId: ACME, role: 'developer', accessEndsAt: new Date(NOW + 30 * DAY).toISOString() }, acmeAdmin, vs, NOW);
    assert.deepEqual(parsed.assignments, [{ role: 'workspace_developer', scope: { workspaceId: ACME }, expiresAt: NOW + 30 * DAY }]);
    assert.deepEqual(parsed.resource, { workspaceId: ACME });
    assert.equal(parsed.label, 'Developer of Acme');
  });

  it('answers a workspace outside the inviter\'s reach as one that does not exist', () => {
    assert.throws(() => parseInviteTarget({ workspaceId: GLOBEX, role: 'viewer' }, acmeAdmin, vs, NOW), (error: Error & { code?: string }) => error.code === 'not_found');
    assert.throws(() => parseInviteTarget({ workspaceId: 'ws_01J9ZX000000000000000N0NE1', role: 'viewer' }, acmeAdmin, vs, NOW), (error: Error & { code?: string }) => error.code === 'not_found');
    assert.throws(() => parseInviteTarget({ workspaceId: ACME, role: 'developer', accessEndsAt: new Date(NOW - DAY).toISOString() }, acmeAdmin, vs, NOW), /future/);
  });

});

describe('workspaces: keys at issue time', () => {
  const vs = state({
    workspaces: {
      [ACME]: workspace({ slug: 'acme', name: 'Acme', guardrail: { models: ['fast', 'big'], maxKeyLifetimeDays: 90, keyRpmMax: 100 } }),
      [SANDBOX]: workspace({ slug: 'sandbox', name: 'Sandbox', status: 'paused' }),
    },
    assignments: [assignment(DEV, 'workspace_developer', ACME), assignment(VIEWER, 'workspace_viewer', ACME), assignment(CONTRACTOR, 'workspace_developer', ACME, NOW + 30 * DAY), assignment(OWNER, 'owner')],
  });



  it('ends a 30-day API key sooner where policy or its holder\'s access ends sooner, and leaves it at 30 days under a longer policy', () => {
    const thirty = NOW + 30 * DAY;
    const short = state({
      workspaces: { [ACME]: workspace({ slug: 'acme', name: 'Acme', guardrail: { maxKeyLifetimeDays: 7 } }) },
      assignments: [assignment(DEV, 'workspace_developer', ACME, NOW + 3 * DAY), assignment(OWNER, 'owner')],
    });
    assert.equal(create(short, key({ owner: { kind: 'none', userId: null, workspaceId: ACME }, expiresAt: thirty })).record.expiresAt, NOW + 7 * DAY, 'a 7-day policy');
    assert.equal(create(short, key({ owner: { kind: 'personal', userId: DEV, workspaceId: ACME }, expiresAt: thirty }), session(DEV)).record.expiresAt, NOW + 3 * DAY, 'access that ends in 3 days');
    // Acme's 90-day guardrail is a ceiling, not a lifetime: the key keeps its 30 days.
    const kept = create(vs, key({ owner: { kind: 'none', userId: null, workspaceId: ACME }, expiresAt: thirty }));
    assert.deepEqual([kept.record.expiresAt, kept.adjustments], [thirty, []]);
  });

  it('clamps selected providers, keeps All stored null and names the actual blocking layer', () => {
    const scoped = state({
      org: { providers: ['fixture-a', 'fixture-b'] },
      workspaces: { [ACME]: workspace({ slug: 'acme', name: 'Acme', guardrail: { providers: ['fixture-a'] }, rules: { providers: ['fixture-a', 'fixture-b'] } }) },
    });
    const minted = create(scoped, key({ allowedProviders: ['fixture-a', 'fixture-b'] }));
    assert.deepEqual(minted.record.allowedProviders, ['fixture-a']);
    assert.deepEqual(minted.adjustments.map((adjustment) => adjustment.field), ['allowedProviders']);
    assert.match(minted.adjustments[0]!.reason, /guardrail/);
    assert.doesNotMatch(minted.adjustments[0]!.reason, /rules/);
    const all = create(scoped, key()).record;
    assert.equal(all.allowedProviders, null);
    const snapshot = composeSnapshotKey(all, requestPolicy(all, scoped, NOW), NO_HOLDER_FACTS);
    assert.deepEqual(snapshot.providerConfinement, [
      { source: 'org', providers: ['fixture-a', 'fixture-b'] },
      { source: 'guardrail', providers: ['fixture-a'] },
      { source: 'rules', providers: ['fixture-a', 'fixture-b'] },
    ]);
    assert.throws(() => create(scoped, key({ allowedProviders: ['fixture-b'] })), { code: 'exceeds_policy', message: 'none of these providers is allowed in Acme (set by guardrail)' });
    const update = (allowedProviders: readonly string[] | null) => validateKeyWrite({ kind: 'update', type: 'inference', before: minted.record, proposed: { ...minted.record, allowedProviders }, holderKeyCount: 0, actorKey: null, now: NOW }, MASTER, scoped);
    assert.throws(() => update(['fixture-b']), { code: 'exceeds_policy', message: 'providers are not allowed in Acme (set by guardrail)' });
    assert.equal(update(null).record.allowedProviders, null, 'null removes only the additional key restriction');
    assert.deepEqual(requestPolicy(key({ owner: { kind: 'personal', userId: DEV, workspaceId: ACME } }), scoped, NOW).providerConfinement, snapshot.providerConfinement, 'personal keys inherit the workspace layers');
  });

  it('intersects provider layers without treating an empty intersection as All and validates tighten-only parents', () => {
    const parent = effectivePolicy([{ source: 'org', layer: { providers: ['fixture-a'] } }, { source: 'guardrail', layer: { providers: ['fixture-b'] } }]);
    assert.deepEqual(parent.providers.value, []);
    assert.throws(() => assertTightensOnly({ providers: ['fixture-a'] }, parent, 'rules'), { code: 'policy_widens_parent' });
    assert.doesNotThrow(() => assertTightensOnly({}, parent, 'rules'));
    const denied = state({ org: { providers: ['fixture-a'] }, workspaces: { [ACME]: workspace({ slug: 'acme', name: 'Acme', rules: { providers: ['fixture-b'] } }) } });
    assert.throws(() => create(denied, key({ allowedProviders: ['fixture-a'] })), { code: 'exceeds_policy' });
  });

  it('refuses a key none of whose models the workspace allows, and a forged provenance', () => {
    assert.throws(() => create(vs, key({ allowedModels: ['gpt-5'] })), { code: 'exceeds_policy' });
    assert.throws(() => create(vs, key({ extensions: { workspaces: { authority: 'owner' } } })), { code: 'provenance_is_stamped' });
  });



  it('gives a key minted from a budgeted template that budget as its own, and nothing else a budget', () => {
    const templated = (templateId: string, overrides: Partial<AccessKeyRecord> = {}) => create(vs, key({ extensions: { workspaces: { templateId } }, ...overrides }));
    assert.deepEqual(templated('coding-agent').budget, { window: 'month', limitNanoUsd: 500_000_000_000 });
    assert.deepEqual(templated('tpl_00000000000000000000000003').budget, { window: 'total', limitNanoUsd: 500_000_000_000 }, 'the contractor template, by id');
    assert.equal(templated('production-service').budget, undefined, 'a template with no budget');
    assert.equal(create(vs, key()).budget, undefined, 'no template');
    const grants = [{ permissions: ['inference_keys.read'], scope: { workspaceIds: [ACME] } }];
    assert.equal(templated('coding-agent', { type: 'management', allowedModels: null, grants, preset: null }).budget, undefined, 'an admin key spends nothing');
    const minted = templated('coding-agent').record;
    for (const kind of ['update', 'rotate'] as const) {
      const outcome = validateKeyWrite({ kind, type: 'inference', before: minted, proposed: minted, holderKeyCount: 0, actorKey: null, now: NOW }, MASTER, vs);
      assert.equal(outcome.budget, undefined, `${kind} writes no budget`);
    }
  });

  it('holds a person\'s own key to the per-person caps at create: the hard cap whoever mints it, the self-service cap on their own mint', () => {
    const own = key({ owner: { kind: 'personal', userId: DEV, workspaceId: ACME } });
    assert.doesNotThrow(() => create(vs, own, session(DEV), DEVELOPER_MAX_KEYS - 1));
    assert.throws(() => create(vs, own, session(DEV), DEVELOPER_MAX_KEYS), { code: 'permission_denied', message: `this account may hold at most ${DEVELOPER_MAX_KEYS} keys of its own; revoke one first` });
    assert.doesNotThrow(() => create(vs, own, MASTER, DEVELOPER_MAX_KEYS), 'minted for them, only the hard cap applies');
    assert.throws(() => create(vs, own, MASTER, PRINCIPAL_CAPS.inferenceKeysPerUser), { code: 'permission_denied', message: `a person holds at most ${PRINCIPAL_CAPS.inferenceKeysPerUser} inference keys; revoke one first` });
    const pat = key({ type: 'management', allowedModels: null, grants: [{ permissions: ['usage.read'], scope: { self: true } }], owner: { kind: 'personal', userId: DEV, workspaceId: null }, expiresAt: NOW + 30 * DAY });
    assert.doesNotThrow(() => create(vs, pat, session(DEV), PRINCIPAL_CAPS.personalTokensPerUser - 1));
    assert.throws(() => create(vs, pat, session(DEV), PRINCIPAL_CAPS.personalTokensPerUser), { code: 'permission_denied', message: `a person holds at most ${PRINCIPAL_CAPS.personalTokensPerUser} personal access tokens; revoke one first` });
    assert.doesNotThrow(() => create(vs, key(), MASTER, PRINCIPAL_CAPS.inferenceKeysPerUser), 'a workspace\'s key is no person\'s');
    const playground = key({ owner: { kind: 'personal', userId: DEV, workspaceId: ACME }, tags: [PLAYGROUND_TAG], expiresAt: NOW + 3_600_000, allowedModels: ['fixture/model'] });
    assert.doesNotThrow(() => create(vs, playground, session(DEV), PRINCIPAL_CAPS.inferenceKeysPerUser), 'a playground key is held to its session\'s cap instead');
  });

  it('holds a workspace admin key to its workspace, 90 days by default, a year at most, and its minter\'s own end', () => {
    const grants = [{ permissions: ['inference_keys.read'], scope: { workspaceIds: [ACME] } }];
    const admin = create(vs, key({ type: 'management', allowedModels: null, grants, preset: null }));
    assert.equal(admin.record.expiresAt, NOW + 90 * DAY);
    const minter = key({ type: 'management', expiresAt: NOW + 10 * DAY, grants, allowedModels: null });
    const bounded = validateKeyWrite({ kind: 'create', type: 'management', before: undefined, proposed: key({ type: 'management', allowedModels: null, grants, expiresAt: NOW + 30 * DAY }), holderKeyCount: 0, actorKey: minter, now: NOW }, MASTER, vs);
    assert.equal(bounded.record.expiresAt, NOW + 10 * DAY);
    assert.throws(() => create(vs, key({ type: 'management', allowedModels: null, grants: [{ permissions: ['inference_keys.read'], scope: {} }] })), { code: 'admin_key_scope' });
  });

  it('ends an admin key, a workspace\'s or the organisation\'s, when its holder\'s hold on what it can do is due to end, and says so', () => {
    const ends = NOW + 10 * DAY;
    const contracted = state({
      workspaces: { [ACME]: workspace({ slug: 'acme', name: 'Acme' }) },
      assignments: [assignment(WS_ADMIN, 'member'), assignment(WS_ADMIN, 'workspace_admin', ACME, ends), assignment(MIXED, 'admin', undefined, ends + DAY), assignment(OWNER, 'owner')],
    });
    const heldBy = (userId: string | null) => ({ userId, viaKeyId: null, label: null });
    const grants = [{ permissions: ['inference_keys.read'], scope: { workspaceIds: [ACME] } }];
    const workspaceKey = (userId: string | null) => create(contracted, key({ type: 'management', allowedModels: null, grants, heldBy: heldBy(userId) }), userId === null ? MASTER : session(userId as `usr_${string}`));
    const contractor = workspaceKey(WS_ADMIN);
    assert.equal(contractor.record.expiresAt, ends, 'its 90 days are brought in to the end of the role it stands on');
    assert.deepEqual(contractor.adjustments.map((adjustment) => [adjustment.field, adjustment.to]), [['expiresAt', new Date(NOW + 90 * DAY).toISOString()], ['expiresAt', new Date(ends).toISOString()]]);
    assert.match(String(contractor.adjustments[1]?.reason), /can't outlive it/);
    assert.equal(workspaceKey(OWNER).record.expiresAt, NOW + 90 * DAY, 'an open-ended holder keeps the default');
    assert.equal(workspaceKey(null).record.expiresAt, NOW + 90 * DAY, 'a key nobody holds has no holder to end with');
    // An expiry already before the role's end is never extended to it.
    const shortLived = create(contracted, key({ type: 'management', allowedModels: null, grants, heldBy: heldBy(WS_ADMIN), expiresAt: NOW + DAY }), session(WS_ADMIN));
    assert.deepEqual([shortLived.record.expiresAt, shortLived.adjustments], [NOW + DAY, []], 'asked to expire sooner');
    const minter = key({ type: 'management', allowedModels: null, grants, expiresAt: NOW + 2 * DAY });
    const throughShortLived = validateKeyWrite({ kind: 'create', type: 'management', before: undefined, proposed: key({ type: 'management', allowedModels: null, grants, heldBy: heldBy(WS_ADMIN) }), holderKeyCount: 0, actorKey: minter, now: NOW }, session(WS_ADMIN), contracted);
    assert.equal(throughShortLived.record.expiresAt, NOW + 2 * DAY, 'minted through a key that expires sooner');
    assert.deepEqual(throughShortLived.adjustments.map((adjustment) => adjustment.reason), ['an admin key expires; 90 days unless you choose', 'a key never outlives the key that minted it']);
    const orgKey = (userId: string) => create(contracted, key({ type: 'management', allowedModels: null, grants: [{ permissions: ['inference_keys.read'], scope: {} }], owner: { kind: 'none', userId: null, workspaceId: null }, heldBy: heldBy(userId) }), session(userId as `usr_${string}`));
    assert.equal(orgKey(MIXED).record.expiresAt, ends + DAY, 'an org admin until a set day');
    assert.equal(orgKey(OWNER).record.expiresAt, null, 'an org-level admin key may still never expire');
  });

  it('holds a workspace admin key to its workspace at every write after its mint: no update or transfer widens it', () => {
    const grants = [{ permissions: ['inference_keys.read'], scope: { workspaceIds: [ACME] } }];
    const minted = create(vs, key({ type: 'management', allowedModels: null, grants, preset: null })).record;
    const write = (kind: 'update' | 'transfer', before: AccessKeyRecord, proposed: AccessKeyRecord) => validateKeyWrite({ kind, type: 'management', before, proposed, holderKeyCount: 0, actorKey: null, now: NOW }, MASTER, vs);
    const wider: readonly (readonly GrantStatement[])[] = [
      [{ permissions: ['inference_keys.read', 'credentials.manage'], scope: {} }],
      [...grants, { permissions: ['usage.read'], scope: { workspaceIds: [SANDBOX] } }],
      [{ permissions: ['inference_keys.read'], scope: { workspaceIds: [ACME, SANDBOX] } }],
      [{ permissions: ['inference_keys.read'], scope: { userIds: [DEV] } }],
    ];
    for (const statements of wider) assert.throws(() => write('update', minted, { ...minted, grants: statements }), { code: 'admin_key_scope' }, JSON.stringify(statements));
    assert.doesNotThrow(() => write('update', minted, { ...minted, grants: [{ permissions: ['usage.read'], scope: { workspaceIds: [ACME] } }] }), 'other grants inside its workspace');
    assert.doesNotThrow(() => write('update', minted, { ...minted, name: 'renamed' }));
    const widened = { ...minted, grants: wider[0]! };
    assert.throws(() => write('transfer', widened, { ...widened, owner: { kind: 'none', userId: null, workspaceId: ACME } }), { code: 'admin_key_scope' });
    assert.doesNotThrow(() => write('update', key({ type: 'management', allowedModels: null, grants: wider[0]!, owner: { kind: 'none', userId: null, workspaceId: null } }), key({ type: 'management', allowedModels: null, grants: wider[0]!, owner: { kind: 'none', userId: null, workspaceId: null }, name: 'renamed' })), 'an org-level admin key is the subset rule\'s alone');
  });
});

describe('workspaces: what the request path is handed', () => {
  const vs = state({
    org: { models: ['fast', 'big', 'mini'] },
    workspaces: {
      [ACME]: workspace({ slug: 'acme', name: 'Acme', guardrail: { models: ['fast', 'big'], keyRpmMax: 60 }, rules: { models: ['fast'] } }),
      [SANDBOX]: workspace({ slug: 'sandbox', name: 'Sandbox', status: 'paused' }),
    },
    assignments: [assignment(DEV, 'workspace_developer', ACME), assignment(VIEWER, 'workspace_viewer', ACME), assignment(CONTRACTOR, 'workspace_developer', ACME, NOW + 30 * DAY)],
  });

  it('layers org, guardrail, rules and key, and the policy\'s rate ceiling', () => {
    const record = key({ allowedModels: ['fast'] });
    const policy = requestPolicy(record, vs, NOW);
    assert.deepEqual(policy.modelLayers, [['fast', 'big', 'mini'], ['fast', 'big'], ['fast']]);
    const projected = composeSnapshotKey(record, policy, NO_HOLDER_FACTS);
    assert.equal(projected.modelLayers.length, 4, 'at most org, guardrail, rules and key');
    assert.deepEqual(policy.rateLimits, [{ scope: { kind: 'key', id: record.keyId }, perMinute: 60 }]);
    assert.deepEqual(policy.limitSubject, { workspaceId: ACME });
    assert.deepEqual(policy.attribution, { userId: null, workspaceId: ACME });
  });



  it('suspends a paused workspace\'s keys and a viewer\'s personal keys, and ends a contractor\'s with their access', () => {
    assert.equal(requestPolicy(key({ owner: { kind: 'service', userId: null, workspaceId: SANDBOX } }), vs, NOW).suspended, 'container_paused');
    assert.equal(requestPolicy(key({ type: 'management', owner: { kind: 'service', userId: null, workspaceId: SANDBOX }, grants: [], allowedModels: null }), vs, NOW).suspended, null, 'its admin keys still clean up');
    assert.equal(requestPolicy(key({ owner: { kind: 'personal', userId: VIEWER, workspaceId: ACME } }), vs, NOW).suspended, 'no_role');
    const contractor = requestPolicy(key({ owner: { kind: 'personal', userId: CONTRACTOR, workspaceId: ACME } }), vs, NOW);
    assert.equal(contractor.suspended, null);
    assert.equal(contractor.notAfterMs, NOW + 30 * DAY);
    assert.deepEqual(contractor.limitSubject, { workspaceId: ACME, userId: CONTRACTOR });
  });

});

describe('workspaces: money', () => {
  const vs = state({
    workspaces: { [ACME]: workspace({ slug: 'acme', name: 'Acme' }), [GLOBEX]: workspace({ slug: 'globex', name: 'Globex' }) },
    assignments: [
      assignment(VIEWER, 'workspace_viewer', ACME), assignment(DEV, 'workspace_developer', ACME), assignment(OWNER, 'viewer'),
      assignment(MIXED, 'workspace_viewer', ACME), assignment(MIXED, 'workspace_developer', GLOBEX), assignment(CONTRACTOR, 'member'),
    ],
  });




  it('keeps policy budgets to the policy routes, and a key\'s own budget to the org', () => {
    assert.deepEqual(budgetResource({ kind: 'workspace', id: ACME }), { workspaceId: ACME });
    assert.deepEqual(budgetResource({ kind: 'key', id: 'k' }), {});
    for (const target of [{ kind: 'workspace', id: ACME }, { kind: 'org' }, { kind: 'each', member: 'key', within: { kind: 'workspace', id: ACME } }] as const) {
      assert.throws(() => authorizeBudgetWrite(MASTER, target, 'actor'), { code: 'managed_by_workspace_policy' }, target.kind);
      assert.equal(authorizeBudgetWrite(MASTER, target, 'policy'), null, target.kind);
    }
    assert.equal(authorizeBudgetWrite(MASTER, { kind: 'key', id: 'k' }, 'actor'), null);
    assert.deepEqual(describeAttributionId(ACME, vs), { name: 'Acme', state: 'active' });
  });

  it('reads a key\'s own budget as the key, for whoever reads its spend, and still writes it as the install', () => {
    const dev = session(DEV, grantsFor(user(DEV), [assignment(DEV, 'workspace_developer', ACME)], vs, NOW));
    const viewer = session(VIEWER, grantsFor(user(VIEWER), [assignment(VIEWER, 'workspace_viewer', ACME)], vs, NOW));
    const admin = session(WS_ADMIN, grantsFor(user(WS_ADMIN), [assignment(WS_ADMIN, 'workspace_admin', ACME)], vs, NOW));
    const target = { kind: 'key', id: 'k' } as const;
    const own = { workspaceId: ACME, userId: DEV };
    const colleague = { workspaceId: ACME, userId: MIXED };
    const service = { workspaceId: ACME, userId: null };
    const elsewhere = { workspaceId: GLOBEX, userId: null };

    assert.deepEqual(budgetReadResource(target, own, dev), own, 'a developer reads their own key\'s budget');
    assert.deepEqual(budgetReadResource(target, colleague, dev), {}, 'not a colleague\'s, though their budgets.read spans the workspace');
    assert.deepEqual(budgetReadResource(target, service, dev), {}, 'nor a workspace key\'s');
    for (const reader of [viewer, admin]) {
      for (const key of [own, colleague, service]) assert.deepEqual(budgetReadResource(target, key, reader), key, 'the workspace\'s readers read every key in it');
      assert.deepEqual(budgetReadResource(target, elsewhere, reader), {}, 'and no key outside it');
    }
    assert.deepEqual(budgetReadResource(target, own, MASTER), own);
    assert.deepEqual(budgetReadResource(target, undefined, viewer), {}, 'a key with no record is the install\'s');
    assert.deepEqual(budgetReadResource({ kind: 'workspace', id: ACME }, own, dev), { workspaceId: ACME }, 'any other budget is read as it is written');
    assert.deepEqual(budgetResource(target), {}, 'and a key\'s own is still written as the install');
  });
});

describe('workspaces: progressive disclosure', () => {


  it('a second workspace makes the multi stage, a second person the team stage, and a workspace viewer a scoped one', () => {
    const multi = state({ users: [user(OWNER)], assignments: [assignment(OWNER, 'owner')], workspaces: { [ACME]: workspace({ slug: 'acme', name: 'Acme' }) } });
    assert.equal(features(multi, session(OWNER), NOW).stage, 'multi');
    const team = state({ assignments: [assignment(OWNER, 'owner'), assignment(VIEWER, 'workspace_viewer', ACME)], workspaces: { [ACME]: workspace({ slug: 'acme', name: 'Acme' }) } });
    assert.equal(features(team, session(OWNER), NOW).stage, 'team');
    const scoped = features(team, session(VIEWER), NOW);
    assert.ok(scoped.stage === 'scoped');
    assert.deepEqual([scoped.lockedWorkspaceId, scoped.mintsOwnKeys], [ACME, false]);
  });
});

describe('workspaces: offboarding', () => {
  const vs = state({ workspaces: { [ACME]: workspace({ slug: 'search', name: 'Search' }) }, assignments: [assignment(DEV, 'workspace_developer', ACME, null, 'idp', 'okta')] });


  it('says a workspace\'s admin key stops with them when they hold its secret, and keeps working when they do not', () => {
    const grants = [{ permissions: ['inference_keys.read'], scope: { workspaceIds: [ACME] } }];
    const admin = (keyId: string, name: string) => key({ keyId, name, type: 'management', allowedModels: null, grants, heldBy: { userId: DEV, viaKeyId: null, label: null } });
    const held = admin('01J9ZX0000000000000000KEY2', 'search-ci');
    const handedOn = admin('01J9ZX0000000000000000KEY3', 'search-deploy');
    const { notes } = offboardingPlan(user(DEV), [held, handedOn], vs, new Set([held.keyId]));
    assert.deepEqual(notes.filter((note) => note.startsWith('Automation key')), [
      'Automation key search-ci, owned by Search: they hold its secret, so it stops when they leave; rotate it to keep it working, or revoke it',
      'Automation key search-deploy, owned by Search: they do not hold its secret, so it keeps working after they leave unless rotated or revoked here',
    ]);
  });
});

describe('workspaces: policy and review', () => {
  const vs = state({ workspaces: { [ACME]: workspace({ slug: 'acme', name: 'Acme', guardrail: { models: ['fast', 'big'], maxKeyLifetimeDays: 90 } }) } });

  it('tighten-only: a layer looser than the one above it is refused with the offending paths', () => {
    const parent = effectivePolicy([{ source: 'org', layer: { models: ['fast'], maxKeyLifetimeDays: 30 } }]);
    assert.throws(() => assertTightensOnly({ models: ['fast', 'big'], maxKeyLifetimeDays: 90 }, parent, 'guardrail'), (error: Error & { code?: string; details?: { extra?: { paths?: string[] } } }) => {
      assert.equal(error.code, 'policy_widens_parent');
      assert.deepEqual(error.details?.extra?.paths, ['guardrail.models[1]', 'guardrail.maxKeyLifetimeDays']);
      return true;
    });
    assert.doesNotThrow(() => assertTightensOnly({ models: ['fast'], maxKeyLifetimeDays: 7 }, parent, 'rules'));
  });

  function review(after: PolicyDocument, principal: ControlPrincipal, remediation: { clampExpiryDays: 7 } | null, keys: readonly AccessKeyRecord[]) {
    return computeReview({ kind: 'workspace.guardrail', target: ACME, scopeWorkspaceId: ACME, before: documentOf(vs, undefined), after, keys, revision: 7, now: NOW, principal, remediation });
  }

  it('reviews a provider ceiling against each key scope even when another provider still serves the model', () => {
    const before = documentOf(vs, undefined);
    const acme = before.workspaces.find((entry) => entry.id === ACME)!;
    const after = withWorkspace(before, { ...acme, guardrail: { ...acme.guardrail, providers: ['fixture-west'] } });
    const keys = [key({ allowedProviders: ['fixture-east'], expiresAt: NOW + DAY }), key({ keyId: '01J9ZX0000000000000000KEY2', expiresAt: NOW + DAY })];
    const reviewed = computeReview({ kind: 'workspace.guardrail', target: ACME, scopeWorkspaceId: ACME, before, after, keys, revision: 7, now: NOW, principal: MASTER, remediation: null, providerReach: new Map([['fast', ['fixture-east', 'fixture-west']]]) });
    assert.equal(reviewed.requiresAcknowledgment, true);
    assert.deepEqual(reviewed.keysLosingModels.map((entry) => [entry['keyId'], entry['providerOff']]), [[keys[0]!.keyId, ['fast']]]);
    assert.deepEqual(reviewed.newlyNonCompliant, [keys[0]!.keyId]);
    assert.deepEqual(reviewed.nonCompliant[0]?.['reasons'], ['providers']);
  });

  it('digest binds the change, the keys, the remediation and who asks, and not the order keys are listed in', () => {
    const before = documentOf(vs, undefined);
    const acme = before.workspaces.find((entry) => entry.id === ACME)!;
    const narrowed = withWorkspace(before, { ...acme, guardrail: { models: ['fast'], maxKeyLifetimeDays: 30 } });
    const keys = [key({ keyId: '01J9ZX0000000000000000KEY1', allowedModels: ['big'] }), key({ keyId: '01J9ZX0000000000000000KEY2', expiresAt: NOW + 80 * DAY })];
    const first = review(narrowed, MASTER, null, keys);
    assert.equal(first.requiresAcknowledgment, true);
    assert.deepEqual(first.keysLosingModels.map((entry) => entry['keyId']), ['01J9ZX0000000000000000KEY1', '01J9ZX0000000000000000KEY2']);
    // One now names a model outside the ceiling; the other outlives the shorter lifetime.
    assert.deepEqual(first.newlyNonCompliant, ['01J9ZX0000000000000000KEY1', '01J9ZX0000000000000000KEY2']);
    assert.equal(review(narrowed, MASTER, null, [...keys].reverse()).digest, first.digest, 'stable under reordering');
    assert.notEqual(review(narrowed, MASTER, { clampExpiryDays: 7 }, keys).digest, first.digest, 'the remediation choice is reviewed');
    assert.notEqual(review(narrowed, session(OWNER), null, keys).digest, first.digest, 'so is who asks');
    const widened = review(withWorkspace(before, { ...acme, guardrail: {} }), MASTER, null, keys);
    assert.equal(widened.requiresAcknowledgment, false, 'a change that only widens needs no acknowledgement');
    assert.notEqual(computeReview({ kind: 'workspace.guardrail', target: ACME, scopeWorkspaceId: ACME, before, after: narrowed, keys, revision: 8, now: NOW, principal: MASTER, remediation: null }).digest, first.digest, 'the store revision is reviewed');
  });



  it('reads only the named workspaces\' keys when a review lists them, though its scope is the whole install', () => {
    const two = state({ workspaces: { [ACME]: workspace({ slug: 'acme', name: 'Acme' }), [GLOBEX]: workspace({ slug: 'globex', name: 'Globex' }) } });
    const before = documentOf(two, undefined);
    const after: PolicyDocument = { ...before, org: { ...before.org, policy: { maxKeyLifetimeDays: 30 } } };
    const keys = [key(), key({ keyId: '01J9ZX0000000000000000KEY2', owner: { kind: 'service', userId: null, workspaceId: GLOBEX } })];
    const flagged = (reviewWorkspaceIds?: readonly string[]) =>
      computeReview({ kind: 'policy.apply', target: 'document', scopeWorkspaceId: null, ...(reviewWorkspaceIds === undefined ? {} : { reviewWorkspaceIds }), before, after, keys, revision: 7, now: NOW, principal: MASTER, remediation: null })
        .nonCompliant.map((entry) => entry['workspaceId']);
    assert.deepEqual(flagged(), [ACME, GLOBEX]);
    assert.deepEqual(flagged([ACME]), [ACME]);
  });

  it('reviews a workspace\'s per-key default against the org\'s it replaces, on each side of the change', () => {
    const month = (usd: number): BudgetSetting => ({ window: 'month', limitNanoUsd: usd * 1_000_000_000 });
    const document = (org: BudgetSetting | null, own: BudgetSetting | null): PolicyDocument => {
      const base = documentOf(vs, undefined);
      return withWorkspace({ ...base, org: { ...base.org, keyBudgetDefault: org } }, { ...base.workspaces.find((entry) => entry.id === ACME)!, keyBudgetDefault: own });
    };
    const reviewed = (before: PolicyDocument, after: PolicyDocument) =>
      computeReview({ kind: 'policy.apply', target: 'document', scopeWorkspaceId: null, before, after, keys: [], revision: 7, now: NOW, principal: MASTER, remediation: null });
    const workspaceLines = (review: ReturnType<typeof computeReview>) => [...review.budgetsLowered, ...review.widening].filter((entry) => entry['path'] === 'workspaces.acme.keyBudgetDefault');

    // Removed over a higher org default, its keys get more.
    assert.deepEqual(workspaceLines(reviewed(document(month(200), month(100)), document(month(200), null))), [{ path: 'workspaces.acme.keyBudgetDefault', reason: 'budget raised', before: { window: 'month', limit: '100.00' }, after: { window: 'month', limit: '200.00' } }]);
    // Removed in the same file that lowers the org's, its keys get the org's new one.
    const both = reviewed(document(month(10), month(100)), document(month(5), null));
    assert.deepEqual(workspaceLines(both), [{ path: 'workspaces.acme.keyBudgetDefault', before: { window: 'month', limit: '100.00' }, after: { window: 'month', limit: '5.00' } }]);
    assert.equal(both.requiresAcknowledgment, true);
    // Left as it is, it says nothing, whatever the org's does.
    assert.deepEqual(workspaceLines(reviewed(document(month(10), month(100)), document(month(5), month(100)))), []);
  });

});
