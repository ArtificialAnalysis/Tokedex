import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { expandPreset } from './permissions.js';
import type { ControlPrincipal, SessionVia } from './principals.js';
import {
  FOUNDATION_BODY_DISCRIMINATORS,
  FOUNDATION_ROUTE_ROWS,
  guardFor,
  guardPrincipalDecision,
  isValidRoutePattern,
  matchRoute,
  requirementAllows,
  RESOURCE_EXTRACTORS,
  routeCoverage,
  routeTableProblems,
  type RouteGuard,
  type RouteRow,
} from './routes.js';

const NOW = 1_800_000_000_000;

function row(method: RouteRow['method'], pattern: string): RouteRow {
  const match = matchRoute(FOUNDATION_ROUTE_ROWS, method, pattern);
  assert.ok(match !== undefined, `${method} ${pattern} has a row`);
  return match.row;
}

/** The guard a body selects on a row; fails when the body fits no case. */
function selected(method: RouteRow['method'], pattern: string, body: unknown = {}): RouteGuard {
  const selection = guardFor(row(method, pattern), body, FOUNDATION_BODY_DISCRIMINATORS);
  assert.ok(selection !== undefined && selection.guard !== 'public', `${method} ${pattern} selects a guard`);
  return selection.guard;
}

const SESSION: SessionVia = {
  method: 'session',
  sessionId: 'ses_01J9ZX0000000000000000ABCD',
  csrfToken: 'csrf',
  authenticatedAt: NOW - 60_000,
  credentialBinding: { kind: 'user', authEpoch: 1 },
};
const ADMIN = expandPreset('admin');
const sessionUser: ControlPrincipal = { kind: 'user', userId: 'usr_01J9ZX0000000000000000EEE1', displayName: 'Priya', grants: ADMIN, via: SESSION };
const personalToken: ControlPrincipal = { ...sessionUser, via: { method: 'pat', keyId: '01J9ZX0000000000000000PAT1', generation: 0 } };
const adminKeySession: ControlPrincipal = {
  kind: 'management_key',
  keyId: '01J9ZX0000000000000000ADMN',
  generation: 0,
  owner: { kind: 'service', userId: 'svc_01J9ZX0000000000000000EEE8', workspaceId: null },
  grants: ADMIN,
  via: { ...SESSION, credentialBinding: { kind: 'management_key', keyId: '01J9ZX0000000000000000ADMN', generation: 0 } },
};
const masterSession: ControlPrincipal = { kind: 'master', breakGlass: false, credentialFingerprint: 'hmac1:v1:ab', via: { ...SESSION, credentialBinding: { kind: 'master', verifierDigest: 'd', bootEpoch: 1 } } };

describe('foundation route table', () => {

  it('allows custom qualification and cancellation only with an interactive fresh session and every install right', () => {
    const permissions = ['catalogue.manage', 'credentials.manage', 'pricing.manage', 'inference_keys.manage', 'budgets.manage'];
    for (const suffix of ['qualification', 'qualification/cancel']) {
      const guard = selected('POST', `/control/compiled/custom-models/invented/${suffix}`);
      assert.deepEqual(guard.permission, { allOf: permissions });
      assert.equal(guard.resource, 'install');
      assert.equal(guardPrincipalDecision(guard, sessionUser, { adminGradeTarget: false }, NOW), 'ok');
      assert.equal(guardPrincipalDecision(guard, masterSession, { adminGradeTarget: false }, NOW), 'ok');
      for (const principal of [personalToken, adminKeySession, { ...masterSession, via: { method: 'bearer' as const } }]) {
        assert.notEqual(guardPrincipalDecision(guard, principal, { adminGradeTarget: false }, NOW), 'ok');
      }
      assert.equal(guardPrincipalDecision(guard, { ...sessionUser, via: { ...SESSION, authenticatedAt: NOW - 86_400_000 } }, { adminGradeTarget: false }, NOW), 'reauthentication_required');
      const authorized = { grants: [{ permissions, scope: {} }], resource: {}, principalUserId: null, unrestricted: false };
      assert.equal(requirementAllows(guard.permission, authorized), true);
      for (const omitted of permissions) assert.equal(requirementAllows(guard.permission, { ...authorized,
        grants: [{ permissions: permissions.filter((permission) => permission !== omitted), scope: {} }] }), false, omitted);
      assert.equal(requirementAllows(guard.permission, { ...authorized, grants: [{ permissions, scope: { workspaceIds: ['ws_default'] } }] }), false);
    }
  });

  it('gates strategy reads and mutations with install-wide catalogue permissions', () => {
    for (const [method, path, permission] of [
      ['GET', '/control/catalogue/reports', 'catalogue.read'],
      ['POST', '/control/catalogue/reports/synthetic-report/acknowledge', 'catalogue.manage'],
      ['GET', '/control/compiled/model-group-strategies', 'catalogue.read'],
      ['GET', '/control/compiled/model-group-strategies/ordered/explain', 'catalogue.read'],
      ['PUT', '/control/compiled/model-group-strategies/ordered', 'catalogue.manage'],
      ['PATCH', '/control/compiled/toggles', 'catalogue.manage'],
      ['DELETE', '/control/compiled/model-group-strategies/ordered', 'catalogue.manage'],
    ] as const) {
      const guard = selected(method, path);
      assert.deepEqual([guard.permission, guard.resource], [permission, 'install'], `${method} ${path}`);
      const authorized = { grants: [{ permissions: [permission], scope: {} }], resource: {}, principalUserId: null, unrestricted: false };
      assert.equal(requirementAllows(guard.permission, authorized), true);
      assert.equal(requirementAllows(guard.permission, { ...authorized, grants: [{ permissions: [permission], scope: { workspaceIds: ['ws_default'] } }] }), method === 'GET', 'catalogue.read is baseline; management authority remains install-wide');
      if (method !== 'GET') assert.equal(requirementAllows(guard.permission, { ...authorized, grants: [{ permissions: ['catalogue.read'], scope: {} }] }), false);
    }
  });

  it('serves a scoped reader only the lists and trace whose handlers filter, never the audit log', () => {
    const filtering = FOUNDATION_ROUTE_ROWS.filter((row) => row.filtersRows === true).map((row) => `${row.method} ${row.pattern}`);
    assert.deepEqual(filtering.sort(), [
      'GET /control/v1/budgets',
      'GET /control/v1/inference-keys',
      'GET /control/v1/invites',
      'GET /control/v1/invites/targets',
      'GET /control/v1/management-keys',
      'GET /control/v1/users',
      'GET /observability/v1/calls',
      'GET /observability/v1/traces',
      'GET /observability/v1/traces/:id',
      'GET /observability/v1/usage',
      'GET /observability/v1/usage/series',
      'POST /control/v1/staged-changes',
      'POST /control/v1/staged-changes/:stagedId/approve',
      'POST /control/v1/staged-changes/:stagedId/preview',
    ]);
  });

  it('names how each admin_grade_target step-up judges its target', () => {
    const judged = FOUNDATION_ROUTE_ROWS.flatMap((row) => {
      const guards = row.guard === undefined ? [] : 'byBody' in row.guard ? Object.values(row.guard.byBody.cases) : [row.guard];
      return guards.flatMap((guard) => (guard !== 'public' && guard.stepUp === 'admin_grade_target' ? [`${row.method} ${row.pattern} ${guard.adminGradeOf}`] : []));
    });
    assert.deepEqual(judged.sort(), [
      'PATCH /control/v1/users/:userId target_user',
      'POST /control/v1/invites invite_target',
      'POST /control/v1/invites/:inviteId/regenerate invite',
      'POST /control/v1/users/:userId/disable target_user',
      'POST /control/v1/users/:userId/enable target_user',
      'PUT /control/v1/users/:userId/role-assignments role_assignments',
    ]);
  });

  it('names each create\'s body extractor on its row, a personal access token resolves as its caller, and a budget is read apart from how it is written', () => {
    const resourceOf = (method: string, pattern: string, caseName?: string) => {
      const guard = FOUNDATION_ROUTE_ROWS.find((row) => row.method === method && row.pattern === pattern)?.guard;
      assert.ok(guard !== undefined);
      if (!('byBody' in guard)) return guard.resource;
      const choice = guard.byBody.cases[caseName ?? ''];
      assert.ok(choice !== undefined && choice !== 'public');
      return choice.resource;
    };
    assert.equal(resourceOf('POST', '/control/v1/inference-keys'), 'key_body');
    assert.equal(resourceOf('POST', '/control/v1/management-keys', 'service'), 'key_body');
    assert.equal(resourceOf('POST', '/control/v1/management-keys', 'personal'), 'self');
    assert.equal(resourceOf('POST', '/control/v1/budgets'), 'budget_body');
    assert.equal(resourceOf('POST', '/control/v1/invites'), 'invite_body');
    assert.equal(resourceOf('POST', '/control/v1/inference-keys/:keyId/pickup'), 'inference_key_offer');
    assert.equal(resourceOf('GET', '/control/v1/budgets/:budgetId'), 'budget_read', 'a budget is read as its reader may read it');
    for (const [method, pattern] of [['PATCH', '/control/v1/budgets/:budgetId'], ['DELETE', '/control/v1/budgets/:budgetId'], ['GET', '/control/v1/budgets/:budgetId/members']] as const) {
      assert.equal(resourceOf(method, pattern), 'budget', `${method} ${pattern} is authorized as the budget is written`);
    }
    const bodyRows = FOUNDATION_ROUTE_ROWS.filter((row) => row.guard !== undefined && !('byBody' in row.guard) && RESOURCE_EXTRACTORS[row.guard.resource].kind === 'create');
    assert.deepEqual(bodyRows.map((row) => `${row.method} ${row.pattern}`).sort(), ['POST /control/v1/budgets', 'POST /control/v1/inference-keys', 'POST /control/v1/invites']);
  });

  it('maps every control route registered today to a permission', () => {
    // The unversioned control plane and the events API as they stand, plus the
    // observability read and ingest routes: the single gate must cover them all.
    const today = [
      ['GET', '/control/status'], ['PATCH', '/control/compiled/groups/:groupId'], ['GET', '/control/keys'],
      ['PATCH', '/control/compiled/toggles'],
      ['PUT', '/control/keys/:name'], ['DELETE', '/control/keys/:name'], ['PUT', '/control/observability'],
      ['GET', '/control/v1/status'], ['GET', '/control/v1/events'], ['GET', '/control/v1/events/stream'], ['GET', '/control/v1/events/:eventId'],
      ['POST', '/observability/v1/traces'], ['GET', '/observability/v1/traces'], ['GET', '/observability/v1/traces/:id'],
      ['GET', '/observability/v1/usage'], ['GET', '/observability/v1/status'],
    ].map(([method, path]) => ({ method: method as string, path: path as string }));
    assert.deepEqual(routeCoverage(FOUNDATION_ROUTE_ROWS, today).uncovered, []);
  });

  it('declares the foundation resources and public auth routes', () => {
    const roots = new Set(FOUNDATION_ROUTE_ROWS.filter((entry) => entry.pattern.startsWith('/control/v1/')).map((entry) => entry.pattern.split('/')[3]));
    for (const root of ['me', 'features', 'permissions', 'catalogue', 'inference-keys', 'management-keys', 'playground-keys', 'budgets', 'pricing', 'spend', 'users', 'invites', 'sso-providers', 'sessions', 'profile', 'identity-settings', 'events', 'status']) {
      assert.ok(roots.has(root), root);
    }
    const auth = FOUNDATION_ROUTE_ROWS.filter((entry) => entry.plane === 'auth').map((entry) => entry.pattern.split('/')[3]);
    assert.deepEqual([...new Set(auth)].sort(), ['cli-sign-in', 'config', 'invites', 'logout', 'oidc', 'password', 'qualification-device', 'reset', 'session']);
    // A CLI sign-in is read and decided from a person's own session; the
    // handler asks for Confirm it's you on an approval, not on a denial.
    for (const action of ['lookup', 'decide']) {
      const cli = row('POST', `/auth/v1/cli-sign-in/${action}`);
      assert.equal(cli.access, 'cookie');
      const cliGuard = selected('POST', cli.pattern);
      assert.deepEqual(cliGuard.principalKinds, ['user']);
      assert.equal(cliGuard.sessionOnly, true);
    }
    const approval = row('POST', '/auth/v1/qualification-device/approve');
    assert.equal(approval.access, 'cookie');
    const guard = selected('POST', approval.pattern);
    assert.deepEqual(guard.principalKinds, ['user']);
    assert.equal(guard.sessionOnly, true);
    assert.equal(guard.stepUp, 'always');
    assert.deepEqual(guard.permission, { allOf: ['catalogue.manage', 'credentials.manage', 'pricing.manage', 'inference_keys.manage', 'budgets.manage'] });
  });

  it('keeps pre-authentication routes public and the ingest route self-authenticating', () => {
    assert.equal(row('GET', '/auth/v1/config').access, 'public');
    assert.equal(row('POST', '/auth/v1/invites/accept').access, 'public');
    assert.equal(row('GET', '/auth/v1/session').access, 'cookie');
    assert.equal(row('POST', '/observability/v1/traces').access, 'ingest');
    assert.equal(FOUNDATION_ROUTE_ROWS.filter((entry) => entry.plane !== 'auth' && entry.access === 'public').length, 0);
  });

  it('makes terminal identity actions install-scope, session-only and stepped-up', () => {
    for (const [method, path] of [['POST', '/control/v1/users/usr_x/deprovision'], ['POST', '/control/v1/users/usr_x/password-reset'], ['DELETE', '/control/v1/users/usr_x/sessions'], ['DELETE', '/control/v1/users/usr_x/sessions/ses_x'], ['PUT', '/control/v1/identity-settings']] as const) {
      const guard = row(method, path).guard as RouteGuard;
      assert.equal(guard.resource, 'install', path);
      assert.equal(guard.sessionOnly, true, path);
      assert.equal(guard.stepUp, 'always', path);
    }
  });

  it('scoped-admin-cannot-disable-or-enable: a scoped admin reaches only role assignments', () => {
    const scoped = [{ permissions: ['users.manage'], scope: { workspaceIds: ['ws_default'] } }];
    for (const [method, path, body] of [
      ['POST', '/control/v1/users/usr_x/disable', {}],
      ['POST', '/control/v1/users/usr_x/enable', {}],
      ['PATCH', '/control/v1/users/usr_x', { displayName: 'Priya' }],
    ] as const) {
      const guard = selected(method, path, body);
      assert.equal(guard.resource, 'install', path);
      assert.equal(guard.stepUp, 'admin_grade_target', `${path} is stepped up for admin-grade targets`);
      assert.equal(requirementAllows(guard.permission, { grants: scoped, resource: {}, principalUserId: 'usr_1', unrestricted: false }), false, path);
    }
    assert.equal(selected('PUT', '/control/v1/users/usr_x/role-assignments').resource, 'user');
  });

  it('keeps adjustments install-wide, so no scoped budget manager can credit spend away', () => {
    const guard = selected('POST', '/control/v1/budgets/bud_x/adjustments');
    assert.deepEqual([guard.permission, guard.resource], ['budgets.manage', 'install']);
    assert.equal(requirementAllows(guard.permission, { grants: [{ permissions: ['budgets.manage'], scope: { workspaceIds: ['ws_default'] } }], resource: {}, principalUserId: null, unrestricted: false }), false);
  });



  it('flags every route that reveals a secret once, and no read', () => {
    const revealing = FOUNDATION_ROUTE_ROWS.filter((entry) => entry.reveals === true).map((entry) => `${entry.method} ${entry.pattern}`).sort();
    assert.deepEqual(revealing, [
      'POST /control/v1/inference-keys',
      'POST /control/v1/inference-keys/:keyId/pickup',
      'POST /control/v1/inference-keys/:keyId/rotate',
      'POST /control/v1/invites',
      'POST /control/v1/invites/:inviteId/regenerate',
      'POST /control/v1/management-keys',
      'POST /control/v1/management-keys/:keyId/rotate',
      'POST /control/v1/playground-keys',
      'POST /control/v1/users/:userId/deprovision',
      'POST /control/v1/users/:userId/password-reset',
    ]);
  });
});

describe('matchRoute', () => {
  it('prefers a static segment to a parameter whatever the table order', () => {
    assert.equal(row('GET', '/control/v1/events/stream').guard !== undefined, true);
    const reversed = [...FOUNDATION_ROUTE_ROWS].reverse();
    assert.equal(matchRoute(reversed, 'GET', '/control/v1/events/stream')?.row.pattern, '/control/v1/events/stream');
    assert.equal(matchRoute(reversed, 'GET', '/control/v1/events/ev_1')?.row.pattern, '/control/v1/events/:eventId');
    assert.deepEqual(matchRoute(FOUNDATION_ROUTE_ROWS, 'GET', '/control/v1/events/ev_1')?.params, { eventId: 'ev_1' });
  });

  it('matches HEAD as GET, and nothing for unknown methods, paths or undecodable segments', () => {
    assert.equal(matchRoute(FOUNDATION_ROUTE_ROWS, 'HEAD', '/control/status')?.row.pattern, '/control/status');
    assert.equal(matchRoute(FOUNDATION_ROUTE_ROWS, 'POST', '/control/status'), undefined);
    assert.equal(matchRoute(FOUNDATION_ROUTE_ROWS, 'GET', '/control/v1/nothing-here'), undefined);
    assert.equal(matchRoute(FOUNDATION_ROUTE_ROWS, 'GET', '/control/v1/users/%E0%A4%A'), undefined);
    assert.equal(matchRoute(FOUNDATION_ROUTE_ROWS, 'GET', '/control/v1/users/'), undefined);
  });

  it('validates patterns', () => {
    assert.equal(isValidRoutePattern('/control/v1/workspaces/:workspaceId'), true);
    assert.equal(isValidRoutePattern('/control/v1/workspaces/'), false);
    assert.equal(isValidRoutePattern('/control/v1/*'), false);
    assert.equal(isValidRoutePattern('control/v1'), false);
  });
});

describe('guards', () => {
  it('holds a break-glass toggle to identity authority in a stepped-up session', () => {
    assert.equal(selected('PATCH', '/control/v1/users/usr_x', { displayName: 'Priya' }).permission, 'users.manage');
    const toggle = selected('PATCH', '/control/v1/users/usr_x', { breakGlass: true });
    assert.deepEqual([toggle.permission, toggle.sessionOnly, toggle.stepUp], ['identity.manage', true, 'always']);
  });

  it('lets only the owner mint a personal access token, in their own session, and says which case it chose', () => {
    const mint = row('POST', '/control/v1/management-keys');
    const personal = guardFor(mint, { personal: true }, FOUNDATION_BODY_DISCRIMINATORS);
    assert.equal(personal?.caseName, 'personal');
    assert.ok(personal !== undefined && personal.guard !== 'public');
    assert.equal(personal.guard.sessionOnly, true);
    assert.deepEqual(personal.guard.principalKinds, ['user']);
    assert.equal(guardFor(mint, { name: 'ci', owner: { kind: 'service', userId: null, workspaceId: null } }, FOUNDATION_BODY_DISCRIMINATORS)?.caseName, 'service');
    // A token for someone else fits no case, however the body spells it.
    for (const body of [{ owner: { kind: 'personal', userId: 'usr_x', workspaceId: null } }, { personal: true, owner: { kind: 'personal', userId: 'usr_x' } }, { personal: 'yes' }]) {
      assert.equal(guardFor(mint, body, FOUNDATION_BODY_DISCRIMINATORS), undefined, JSON.stringify(body));
    }
  });

  it('opens only the login and invite intents of an SSO start to anonymous callers', () => {
    const start = row('POST', '/auth/v1/oidc/okta/start');
    assert.deepEqual(guardFor(start, { intent: 'login' }, FOUNDATION_BODY_DISCRIMINATORS), { caseName: 'login', guard: 'public' });
    assert.deepEqual(guardFor(start, { intent: 'invite' }, FOUNDATION_BODY_DISCRIMINATORS), { caseName: 'invite', guard: 'public' });
    for (const intent of ['bootstrap', 'reauth', 'link', 'test']) {
      const guard = selected('POST', '/auth/v1/oidc/okta/start', { intent });
      assert.equal(guard.sessionOnly, true, `${intent} never accepts a bearer`);
    }
    assert.equal(guardFor(start, { intent: 'admin' }, FOUNDATION_BODY_DISCRIMINATORS), undefined);
    assert.equal(guardFor(start, { intent: 'toString' }, FOUNDATION_BODY_DISCRIMINATORS), undefined);
  });

  it('refuses a personal access token on link and reauth: it could otherwise attach an attacker\'s IdP identity', () => {
    for (const intent of ['link', 'reauth']) {
      const guard = selected('POST', '/auth/v1/oidc/okta/start', { intent });
      assert.equal(guardPrincipalDecision(guard, personalToken, { adminGradeTarget: false }, NOW), 'session_required', intent);
      assert.equal(guardPrincipalDecision(guard, sessionUser, { adminGradeTarget: false }, NOW), 'ok', intent);
    }
  });

  it('treats a management key exchanged for a session as a bearer credential', () => {
    for (const [method, path, body] of [
      ['POST', '/control/v1/users/usr_x/password-reset', {}],
      ['POST', '/control/v1/users/usr_x/deprovision', {}],
      ['DELETE', '/control/v1/users/usr_x/sessions', {}],
    ] as const) {
      const guard = selected(method, path, body);
      assert.equal(guardPrincipalDecision(guard, adminKeySession, { adminGradeTarget: false }, NOW), 'session_required', path);
      assert.equal(guardPrincipalDecision(guard, sessionUser, { adminGradeTarget: false }, NOW), 'ok', path);
      assert.equal(guardPrincipalDecision(guard, masterSession, { adminGradeTarget: false }, NOW), 'ok', path);
    }
    const invite = selected('POST', '/control/v1/invites', { target: {} });
    assert.equal(guardPrincipalDecision(invite, adminKeySession, { adminGradeTarget: true }, NOW), 'session_required', 'an admin-grade invite');
    assert.equal(guardPrincipalDecision(invite, adminKeySession, { adminGradeTarget: false }, NOW), 'ok', 'a member invite');
    assert.equal(guardPrincipalDecision(invite, sessionUser, { adminGradeTarget: true }, NOW), 'ok');
  });

  it('checks the principal kind before the session', () => {
    const bootstrap = selected('POST', '/control/v1/profile');
    assert.equal(guardPrincipalDecision(bootstrap, sessionUser, { adminGradeTarget: false }, NOW), 'permission_denied');
    assert.equal(guardPrincipalDecision(bootstrap, masterSession, { adminGradeTarget: false }, NOW), 'ok');
    assert.equal(guardPrincipalDecision(bootstrap, { ...masterSession, via: { method: 'bearer' } }, { adminGradeTarget: false }, NOW), 'session_required');
  });

  it('evaluates requirements with the baseline, self and combinations', () => {
    const context = { grants: [{ permissions: ['users.read'], scope: { userIds: ['usr_1'] } }], resource: { userId: 'usr_1' }, principalUserId: 'usr_2', unrestricted: false };
    assert.equal(requirementAllows('users.read', context), true);
    assert.equal(requirementAllows('catalogue.read', { ...context, resource: {} }), true);
    assert.equal(requirementAllows('users.manage', context), false);
    assert.equal(requirementAllows({ anyOf: ['users.manage', 'self'] }, { ...context, pathUserId: 'usr_2' }), true);
    assert.equal(requirementAllows({ allOf: ['users.read', 'self'] }, { ...context, pathUserId: 'usr_1' }), false);
    assert.equal(requirementAllows('credentials.manage', { ...context, unrestricted: true }), true);
  });
});

describe('table validation', () => {

  it('refuses a bearer-reachable auth case, a key-reachable identity step-up and a revealing read', () => {
    const broken: RouteRow[] = [
      { plane: 'auth', method: 'POST', pattern: '/auth/v1/thing', access: 'public', guard: { byBody: { discriminator: 'oidc_intent', cases: { link: { permission: 'authenticated', resource: 'self' } } } } },
      { plane: 'control', method: 'POST', pattern: '/control/v1/users/:userId/reset', access: 'principal', guard: { permission: 'users.manage', resource: 'install', stepUp: 'always' } },
      { plane: 'control', method: 'GET', pattern: '/control/v1/secret', access: 'principal', reveals: true, guard: { permission: 'status.read', resource: 'install' } },
    ];
    const problems = routeTableProblems(broken, FOUNDATION_BODY_DISCRIMINATORS).join('\n');
    for (const expected of ['on the auth plane without sessionOnly', 'steps up an identity change without sessionOnly', 'reveals a secret on a GET row']) {
      assert.ok(problems.includes(expected), expected);
    }
  });

  it('refuses an admin-grade classifier on a guard without the admin_grade_target step-up', () => {
    const broken: RouteRow[] = [
      { plane: 'control', method: 'POST', pattern: '/control/v1/a', access: 'principal', guard: { permission: 'status.read', resource: 'install', adminGradeOf: 'invite' } },
      { plane: 'control', method: 'POST', pattern: '/control/v1/b', access: 'principal', guard: { permission: 'status.read', resource: 'install', stepUp: 'admin_grade_target', adminGradeOf: 'invite' } },
    ];
    assert.deepEqual(routeTableProblems(broken, FOUNDATION_BODY_DISCRIMINATORS), ['POST /control/v1/a judges an admin-grade target without an admin_grade_target step-up']);
  });

  it('lets only a list or trace row filter rows, since the gate hands out a list filter nowhere else', () => {
    const broken: RouteRow[] = [
      { plane: 'control', method: 'GET', pattern: '/control/v1/a', access: 'principal', filtersRows: true, guard: { permission: 'status.read', resource: 'install' } },
      { plane: 'control', method: 'POST', pattern: '/control/v1/b', access: 'principal', filtersRows: true, guard: { byBody: { discriminator: 'user_patch', cases: { profile: { permission: 'users.manage', resource: 'list' } } } } },
      { plane: 'observability', method: 'POST', pattern: '/observability/v1/c', access: 'ingest', filtersRows: true },
      { plane: 'control', method: 'GET', pattern: '/control/v1/d', access: 'principal', filtersRows: true, guard: { permission: 'users.read', resource: 'list' } },
      { plane: 'control', method: 'GET', pattern: '/control/v1/e/:id', access: 'principal', filtersRows: true, guard: { permission: 'usage.read', resource: 'trace' } },
      { plane: 'control', method: 'POST', pattern: '/control/v1/f', access: 'principal', filtersRows: true, guard: { permission: 'users.manage', resource: 'list' } },
    ];
    assert.deepEqual(routeTableProblems(broken, FOUNDATION_BODY_DISCRIMINATORS), [
      'GET /control/v1/a filters rows but is not a list or trace row',
      'POST /control/v1/b filters rows but is not a list or trace row',
      'POST /observability/v1/c filters rows but is not a list or trace row',
    ]);
  });

  it('lets only a GET the control gate resolves a principal for be passive, since a write is activity and no other gate honours it', () => {
    const broken: RouteRow[] = [
      { plane: 'control', method: 'GET', pattern: '/control/v1/a', access: 'principal', passive: true, guard: { permission: 'status.read', resource: 'install' } },
      { plane: 'control', method: 'POST', pattern: '/control/v1/b', access: 'principal', passive: true, guard: { permission: 'status.read', resource: 'install' } },
      { plane: 'control', method: 'DELETE', pattern: '/control/v1/c', access: 'principal', passive: true, guard: { permission: 'status.read', resource: 'install' } },
      { plane: 'auth', method: 'GET', pattern: '/auth/v1/d', access: 'cookie', passive: true, guard: { permission: 'authenticated', resource: 'self' } },
      { plane: 'auth', method: 'GET', pattern: '/auth/v1/e', access: 'principal', passive: true, guard: { permission: 'authenticated', resource: 'self', sessionOnly: true } },
      { plane: 'control', method: 'GET', pattern: '/control/v1/f', access: 'public', passive: true },
      { plane: 'observability', method: 'GET', pattern: '/observability/v1/g', access: 'ingest', passive: true },
      { plane: 'control', method: 'GET', pattern: '/control/v1/h', access: 'principal', passive: 'when-asked', guard: { permission: 'status.read', resource: 'install' } },
      { plane: 'control', method: 'POST', pattern: '/control/v1/i', access: 'principal', passive: 'when-asked', guard: { permission: 'status.read', resource: 'install' } },
    ];
    assert.deepEqual(routeTableProblems(broken, FOUNDATION_BODY_DISCRIMINATORS), [
      'POST /control/v1/b is passive but is not a GET the control gate resolves a principal for',
      'DELETE /control/v1/c is passive but is not a GET the control gate resolves a principal for',
      'GET /auth/v1/d is passive but is not a GET the control gate resolves a principal for',
      'GET /auth/v1/e is passive but is not a GET the control gate resolves a principal for',
      'GET /control/v1/f is passive but is not a GET the control gate resolves a principal for',
      'GET /observability/v1/g is passive but is not a GET the control gate resolves a principal for',
      'POST /control/v1/i is passive but is not a GET the control gate resolves a principal for',
    ]);
    assert.deepEqual(FOUNDATION_ROUTE_ROWS.filter((entry) => entry.passive !== undefined).map((entry) => [entry.pattern, entry.passive]), [
      ['/control/compiled/custom-models', 'when-asked'], ['/control/v1/catalogue/custom-models', 'when-asked'],
      ['/control/v1/budgets', 'when-asked'], ['/control/v1/spend/subject', 'when-asked'],
    ], 'only qualification status and spend rollover reads may be marked passive');
  });

});
