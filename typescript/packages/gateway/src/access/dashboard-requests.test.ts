// The dashboard's control-plane requests and refusals, held to the gateway
// that answers them. Its "Copy as curl" hands a request out as a script with
// an admin key unless the request is marked `sessionOnly`, so every request
// it can copy is checked against the gateway: a route the route table refuses
// to every key is marked by its builder, as is a person's own key, whose
// secret only that person's session may be shown though its route takes a
// key; a route whose target decides (administrative authority) is marked by
// its caller, by the dashboard's rule for which roles are administrative,
// held here to the gateway's own. A change to when someone's access ends is
// sent as the dashboard plans it, and the gateway's word on whether the
// reader may make it (`changeable`) is held to what the route then does; so
// is a change to a member's role from a workspace's Members tab or a person's
// access editor, which must keep every role it does not change. And
// a refusal reads in plain words only where the gateway's sentence was its
// generic one, each sentence the dashboard replaces held to the gateway's
// source, so rewording one there cannot quietly bring the developer's text
// back.
//
// The dependency runs gateway -> gateway-dashboard, so these tests live here,
// beside the gate, rather than beside the builders.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { PUBLIC_ERRORS } from '@tokedex/engine';
import type { RequestSpec } from '../../../gateway-dashboard/src/client.js';
import { SLACK_INSTALL_COPY, alertsRequests } from '../../../gateway-dashboard/src/user-management/alerts.js';
import type { RoleAssignmentView, UserView } from '../../../gateway-dashboard/src/user-management/shared-dto.js';
import {
  CONTROL_COPY,
  authRequests,
  controlErrorText,
  controlRequests,
  keyBudgetReset,
  meHolds,
  ownKeyBudgets,
  parseBudgetList,
  parseMe,
  parseReply,
  parseSessionEstablished,
  parseUser,
  type RoleAssignmentsBody,
} from '../../../gateway-dashboard/src/user-management/shared.js';
import {
  ACCESS_EDIT_PROVIDED,
  ACCESS_EDIT_STALE,
  MEMBER_CHANGE_STALE,
  accessEditBody,
  accessEditPlan,
  accessEditable,
  accessEndPlan,
  accessEndRequest,
  accessEntriesOf,
  accessOrgRoleOf,
  assignmentsWithEnd,
  endedRolesCleared,
  managesAssignment,
  memberChangeOffer,
  memberChangePlan,
  membersOf,
  workspaceInviteTarget,
  workspacesRequests,
  type AccessEntry,
  type WorkspaceRole,
} from '../../../gateway-dashboard/src/user-management/workspaces.js';
import { FOUNDATION_BODY_DISCRIMINATORS, guardFor, matchRoute, type RouteGuard } from './contract/index.js';
import { DEVELOPER_MAX_KEYS } from './workspaces/roles.js';
import { ORIGIN, assignmentEntity, mintManagementKey, signIn, type AccessHarness } from './control-plane.fixtures.js';
import { assignmentUniqueKey } from './identity/records.js';
import { ROUTE_TABLE } from './route-table.js';
import { BOB, DAN, DAY_MS, ERIN, FRANK, GRACE, PRIYA, TARIQ, as, master, mint, ok, refusal, setUpNorthwind, workspacesHarness, type Northwind } from './workspaces/workspaces.fixtures.js';

type KeyReach = 'never' | 'by target' | 'always';

/** What the route table lets a key do with a request: never, only for a target holding no administrative authority, or always. */
function keyReach(spec: RequestSpec): KeyReach {
  const url = new URL(spec.url, ORIGIN);
  const match = matchRoute(ROUTE_TABLE, spec.method, url.pathname);
  assert.ok(match, `${spec.method} ${url.pathname} matches a row`);
  const selection = guardFor(match.row, spec.body === undefined ? undefined : JSON.parse(spec.body), FOUNDATION_BODY_DISCRIMINATORS);
  assert.ok(selection !== undefined && selection.guard !== 'public', `${spec.method} ${url.pathname} has a principal guard`);
  const guard = selection.guard as RouteGuard;
  const keyKinds = guard.principalKinds === undefined || guard.principalKinds.some((kind) => kind === 'management_key' || kind === 'master');
  if (guard.sessionOnly === true || !keyKinds) return 'never';
  return guard.stepUp === 'admin_grade_target' ? 'by target' : 'always';
}

describe('the requests the dashboard offers as a script', () => {
  const WS = 'ws_01J9ZX0000000000000000SWEP';
  const KEY = 'mk_01J9ZX0000000000000000SWEP';
  const USER = 'usr_01J9ZX0000000000000000SWEP';
  const expiry = { expiresIn: '30d' } as const;
  // Every request a drawer or dialog shows "Copy as curl" beside, and the session-only ones besides.
  const requests: readonly (readonly [string, RequestSpec])[] = [
    ['sign-in settings', controlRequests.updateIdentitySettings({ sessionIdleMinutes: 45 })],
    ['sign everyone out', controlRequests.signOutEveryone()],
    ['identity-provider groups (dry run)', workspacesRequests.idpBindings(WS, [], {}, true)],
    ['policy file plan', workspacesRequests.planPolicy('version: 1')],
    ['policy file apply', workspacesRequests.applyPolicy('version: 1', 'digest')],
    ['an access token', controlRequests.createManagementKey({ name: 't', description: null, personal: true, preset: 'viewer', expiry })],
    ['an admin key', controlRequests.createManagementKey({ name: 'k', description: null, personal: false, preset: 'viewer', expiry })],
    ['offboard', controlRequests.deprovision(USER, { planDigest: 'digest', keys: {} })],
    ['reset link', controlRequests.resetLink(USER)],
    ['sign a person out everywhere', controlRequests.signUserOutEverywhere(USER)],
    ['end one of their sessions', controlRequests.endUserSession(USER, 'ses_1')],
    ['unlink an identity', controlRequests.unlinkIdentity(USER, 'idn_1')],
    ['pick up an offered key', controlRequests.pickupKey('ik_01J9ZX0000000000000000SWEP')],
    ['a playground key', controlRequests.mintPlaygroundKey(WS)],
    ['own sessions', controlRequests.sessions()],
    ['end own other sessions', controlRequests.endOtherSessions()],
    ['end one own session', controlRequests.endSession('ses_1')],
    ['the first account', controlRequests.createAccount({ displayName: 'x', email: 'x@example.test', password: 'x' })],
    ['rename oneself', controlRequests.renameSelf('x')],
    ['change own password', controlRequests.changePassword({ newPassword: 'x' })],
    ['rename a person', controlRequests.renameUser(USER, 'x')],
    ['save access', controlRequests.setAssignments(USER, { assignments: [{ role: 'member' }] })],
    ['invite', controlRequests.createInvite({ target: workspaceInviteTarget(WS, 'developer', null), email: null, expiresInHours: 72 })],
    ['rotate an admin key', controlRequests.rotateKey({ type: 'management', id: KEY, owner: { kind: 'none', userId: null, workspaceId: null } }, '24h')],
    ['edit a key', controlRequests.updateKey('management', KEY, { name: 'x', description: null })],
    ['a price', controlRequests.setPrice('google', 'gemini-3.5-flash-lite', { input: '1', output: '2' })],
    ['a key budget', controlRequests.createBudget({ kind: 'key', id: 'ik_01J9ZX0000000000000000SWEP' }, 'month', '50.00')],
    ["a key budget's limit", controlRequests.updateBudget('bud_1', '60.00')],
    ['remove a key budget', controlRequests.deleteBudget('bud_1')],
    ['reset a key budget', controlRequests.adjustBudget('bud_1', { amount: '-1.00', reasonCode: 'grant', windowStart: '2026-09-29T00:00:00.000Z' }, 'dash-1')],
    ['a key in a workspace', workspacesRequests.mintKey({ name: 'k', description: '', workspaceId: WS, owner: 'workspace', userId: null, templateId: null, allowedModels: null, expiry, rpm: null, heldBy: '' })],
    ['new workspace', workspacesRequests.create({ name: 'x', purpose: 'team' })],
    ['guardrail (dry run)', workspacesRequests.guardrail(WS, {}, {}, true)],
    ['rules (dry run)', workspacesRequests.rules(WS, {}, {}, true)],
    ['organisation policy (dry run)', workspacesRequests.putPolicy({}, {}, true)],
    ['workspace name', workspacesRequests.update(WS, { name: 'x' })],
    ['workspace admin key', workspacesRequests.mintAdminKey(WS, { name: 'x', preset: 'workspace-admin', expiry: { expiresIn: '90d' } })],
    ['connect a Slack app', alertsRequests.connectSlackApp({ clientId: '1234567890.1234567890', clientSecret: 'x'.repeat(32) })],
    ["replace the Slack app's credentials", alertsRequests.setSlackApp({ clientId: '1234567890.1234567890', clientSecret: 'x'.repeat(32) })],
    ['disconnect the Slack app', alertsRequests.removeSlackApp()],
    ['start Add to Slack', alertsRequests.startSlackInstall({ name: 'Finance' })],
    ['finish Add to Slack', alertsRequests.completeSlackInstall({ state: 's'.repeat(43), code: 'c', completionKey: 'k'.repeat(43) })],
    ['cancel Add to Slack', alertsRequests.cancelSlackInstall({ state: 's'.repeat(43), completionKey: 'k'.repeat(43) })],
  ];

  it('marks a request session-only exactly when the route table refuses it to every key, and leaves one whose target decides to its caller', () => {
    const wrong = requests.flatMap(([name, spec]) => {
      const reach = keyReach(spec);
      const marked = spec.sessionOnly === true;
      return marked === (reach === 'never') ? [] : [`${name}: ${reach}, ${marked ? 'marked' : 'not marked'}`];
    });
    assert.deepEqual(wrong, []);
    assert.deepEqual(requests.filter(([, spec]) => keyReach(spec) === 'by target').map(([name]) => name), ['rename a person', 'save access', 'invite']);
  });

});

describe("a person's own key, minted and rotated", () => {
  let harness: AccessHarness;
  let nw: Northwind;
  beforeAll(async () => {
    harness = await workspacesHarness();
    nw = await setUpNorthwind(harness);
  });
  afterAll(() => harness.close());

  /** `spec` sent as the copied script would send it (a bearer key), or from a session's headers. */
  const send = (spec: RequestSpec, headers: Record<string, string>) => harness.request(spec.url, { method: spec.method, headers: { ...spec.headers, ...headers }, ...(spec.body === undefined ? {} : { body: spec.body }) });
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  it('is made and rotated by its holder alone, in her session or with her own access token; her access token only in her session', async () => {
    // Her own access tokens, one that reads and one that manages her keys in Search, and an org admin key.
    const viewer = await ok(await nw.priya.post('/control/v1/management-keys', { name: 'scripts', personal: true, preset: 'viewer', expiresIn: '30d' }), 201);
    const scripts = await ok(await nw.priya.post('/control/v1/management-keys', { name: 'key scripts', personal: true, preset: 'workspace-key-manager', scope: { workspaceIds: [nw.search] }, expiresIn: '30d' }), 201);
    const { token: adminKey } = await mintManagementKey(harness, [{ permissions: ['inference_keys.manage', 'management_keys.manage'], scope: {} }]);
    const own = bearer(String(scripts['token']));

    const owner = { kind: 'personal', userId: PRIYA, workspaceId: nw.search } as const;
    const mine = controlRequests.createInferenceKey({ name: 'mine', allowedModels: null, expiry: { expiresIn: '30d' }, owner });
    const inWorkspace = workspacesRequests.mintKey({ name: 'mine', description: '', workspaceId: nw.search, owner: 'personal', userId: PRIYA, templateId: null, allowedModels: null, expiry: { expiresIn: '30d' }, rpm: null, heldBy: '' });
    for (const spec of [mine, inWorkspace]) {
      // Copied as a script, it works with her own access token, which acts as her, and with no other key.
      assert.equal(spec.sessionOnly, undefined);
      assert.equal((await send(spec, bearer(adminKey))).status, 403, `${spec.url}, minted with an org admin key`);
      assert.equal((await send(spec, bearer(String(viewer['token'])))).status, 403, `${spec.url}, minted with her token that only reads`);
      const scripted = await ok(await send(spec, own), 201);
      assert.equal((scripted['heldBy'] as Record<string, unknown>)['viaKeyId'], scripts['id'], 'held by her, through that token');
    }
    const minted = await ok(await send(mine, await signIn(harness, PRIYA)), 201);
    // Offered secretless, it is picked up later by its holder, so a key may offer it.
    const offer = controlRequests.createInferenceKey({ name: 'offered', allowedModels: null, expiry: { expiresIn: '30d' }, owner, secretless: true });
    assert.equal(offer.sessionOnly, undefined);
    assert.equal((await send(offer, bearer(adminKey))).status, 201);

    const rotateKey = controlRequests.rotateKey({ type: 'inference', id: String(minted['id']), owner }, 'now');
    assert.equal(rotateKey.sessionOnly, undefined);
    assert.equal((await send(rotateKey, bearer(adminKey))).status, 403, 'rotated with an org admin key');
    assert.equal((await send(rotateKey, own)).status, 201, 'rotated with her own access token');
    assert.equal((await send(rotateKey, await signIn(harness, PRIYA))).status, 201, 'rotated from her session');
    // Her access token itself is minted and rotated only in her own session.
    const rotateToken = controlRequests.rotateKey({ type: 'management', id: String(viewer['id']), owner: { kind: 'personal', userId: PRIYA, workspaceId: null } }, 'now');
    assert.equal(rotateToken.sessionOnly, true);
    assert.equal(keyReach(rotateToken), 'always', 'refused below the route table');
    for (const token of [String(viewer['token']), String(scripts['token']), adminKey]) assert.equal((await send(rotateToken, bearer(token))).status, 403, 'rotated with a key');
    assert.equal((await send(rotateToken, await signIn(harness, PRIYA))).status, 201, 'from her own session');
    // Nobody's key is a key's to rotate.
    const service = await mint(nw.priya, { name: 'search-app', owner: { kind: 'service', workspaceId: nw.search } });
    const rotateService = controlRequests.rotateKey({ type: 'inference', id: service.id, owner: { kind: 'service', userId: null, workspaceId: nw.search } }, 'now');
    assert.equal(rotateService.sessionOnly, undefined);
    assert.equal((await send(rotateService, bearer(adminKey))).status, 201);
  });
});

describe("a change to when someone's access ends", () => {
  let harness: AccessHarness;
  let nw: Northwind;
  beforeAll(async () => {
    harness = await workspacesHarness();
    nw = await setUpNorthwind(harness);
  });
  afterAll(() => harness.close());

  const send = (spec: RequestSpec, headers: Record<string, string>) => harness.request(spec.url, { method: spec.method, headers: { ...spec.headers, ...headers }, ...(spec.body === undefined ? {} : { body: spec.body }) });
  const read = async (headers: Record<string, string>, userId: string) => parseUser(await ok(await send(controlRequests.user(userId), headers)));
  /** A person's role in a workspace, or their org role for null, as `user` shows it. */
  const roleIn = (user: UserView, workspaceId: string | null): RoleAssignmentView | undefined => user.assignments.find((assignment) => assignment.scope['workspaceId'] === (workspaceId ?? undefined));
  /**
   * What the dialog that moves the end of the person's running role in
   * `workspaceId` would send from `headers`, with the person and the reader
   * read as it reads them.
   */
  async function planned(headers: Record<string, string>, userId: string, workspaceId: string | null, expiresAt: string | null) {
    const me = parseMe(await ok(await send(controlRequests.me(), headers)));
    const user = await read(headers, userId);
    const role = user.assignments.find((assignment) => assignment.scope['workspaceId'] === (workspaceId ?? undefined) && (assignment.expiresAt === null || Date.parse(assignment.expiresAt) > harness.now))!;
    const manages = (assignment: RoleAssignmentView) => managesAssignment(me, assignment);
    const spec = accessEndRequest(user, role.id, expiresAt, { manages, seesEveryRole: meHolds(me, 'users.read', 'install'), now: harness.now });
    return { user, role, manages, spec, plan: accessEndPlan(user, role.id, role.expiresAt, expiresAt, manages, harness.now) };
  }
  const assignmentsSent = (spec: RequestSpec | null) => (JSON.parse(spec!.body!) as { assignments: { role: string; scope?: { workspaceId: string }; expiresAt?: string | null }[] }).assignments;

  it('moves the one role, names its place alone, leaves the rest there as it stands, and clears the roles there that have already ended', async () => {
    // Tariq runs Support: his body is Grace's role there alone, marked for a session since he cannot see all she holds.
    const tariq = await signIn(harness, TARIQ);
    const supportEnds = new Date(harness.now + 30 * DAY_MS).toISOString();
    const inSupport = await planned(tariq, GRACE, nw.support, supportEnds);
    assert.equal(inSupport.role.changeable, true);
    assert.equal(inSupport.spec?.sessionOnly, true);
    assert.deepEqual(assignmentsSent(inSupport.spec), [{ role: 'workspace_developer', scope: { workspaceId: nw.support }, expiresAt: supportEnds }]);
    assert.ok('body' in inSupport.plan);
    assert.equal(roleIn(parseUser(await ok(await send(inSupport.spec!, tariq))), nw.support)?.expiresAt, supportEnds);
    const asPriya = await read(await signIn(harness, PRIYA), GRACE);
    assert.deepEqual([roleIn(asPriya, nw.search)?.expiresAt, roleIn(asPriya, null)?.role], [null, 'member']);

    // A Viewer role in Search and one in Sandbox that end tomorrow, two days on: they have ended, and the route takes no past end.
    const ended = new Date(harness.now + DAY_MS).toISOString();
    await ok(await nw.priya.put(`/control/v1/users/${GRACE}/role-assignments`, {
      assignments: [
        { role: 'member' },
        { role: 'workspace_developer', scope: { workspaceId: nw.search } },
        { role: 'workspace_viewer', scope: { workspaceId: nw.search }, expiresAt: ended },
        { role: 'workspace_developer', scope: { workspaceId: nw.support }, expiresAt: supportEnds },
        { role: 'workspace_viewer', scope: { workspaceId: nw.sandbox }, expiresAt: ended },
      ],
    }));
    harness.now += 2 * DAY_MS;
    const bob = await signIn(harness, BOB);
    const searchEnds = new Date(harness.now + 7 * DAY_MS).toISOString();
    const inSearch = await planned(bob, GRACE, nw.search, searchEnds);
    assert.deepEqual(endedRolesCleared(inSearch.user, assignmentsWithEnd(inSearch.user, inSearch.role.id, null, inSearch.manages, harness.now), inSearch.manages, harness.now).map((assignment) => [assignment.role, assignment.scope['workspaceId']]), [['workspace_viewer', nw.search]]);
    const sent = assignmentsSent(inSearch.spec);
    assert.deepEqual(sent, [{ role: 'workspace_developer', scope: { workspaceId: nw.search }, expiresAt: searchEnds }]);
    const resent = await refusal(await send(controlRequests.setAssignments(GRACE, { assignments: [...sent, { role: 'workspace_viewer', scope: { workspaceId: nw.search }, expiresAt: ended }], places: [{ workspaceId: nw.search }] }), bob));
    assert.deepEqual([resent.status, resent.code], [400, 'validation_failed'], 'sending the ended role back as it stands');
    const changed = parseUser(await ok(await send(inSearch.spec!, bob)));
    const placed = (workspaceId: string | undefined) => changed.assignments.filter((assignment) => assignment.scope['workspaceId'] === workspaceId).map((assignment) => [assignment.role, assignment.expiresAt]);
    assert.deepEqual([placed(nw.search), placed(nw.support), placed(nw.sandbox), placed(undefined)], [
      [['workspace_developer', searchEnds]],
      [['workspace_developer', supportEnds]],
      [['workspace_viewer', ended]],
      [['member', null]],
    ]);
  });

  it('is offered exactly where the route takes it', async () => {
    const end = new Date(harness.now + 30 * DAY_MS).toISOString();
    // An admin key signed in to the dashboard: Tariq holds administrative authority, which only a person's session changes.
    const minted = await ok(await master(harness).post('/control/v1/management-keys', { name: 'ops', preset: 'admin', owner: { kind: 'none', userId: null, workspaceId: null } }), 201);
    const exchange = authRequests.exchange(String(minted['token']));
    const signedIn = await harness.request(exchange.url, { method: exchange.method, headers: { ...exchange.headers, origin: ORIGIN }, body: exchange.body! });
    const keySession = { cookie: signedIn.headers.get('set-cookie')!.split(';')[0]!, 'x-tokedex-csrf': parseSessionEstablished(await signedIn.json()).csrfToken, origin: ORIGIN };
    const tariqs = await planned(keySession, TARIQ, nw.support, end);
    assert.deepEqual([tariqs.role.changeable, tariqs.spec?.sessionOnly, 'problem' in tariqs.plan], [false, true, true]);
    const keyRefused = await refusal(await send(tariqs.spec!, keySession));
    assert.deepEqual([keyRefused.status, keyRefused.code], [403, 'session_required']);
    // On Grace, who holds none, the key may, and its copied script, unmarked, works with the key itself.
    const graces = await planned(keySession, GRACE, nw.search, end);
    assert.deepEqual([graces.role.changeable, graces.spec?.sessionOnly], [true, undefined]);
    assert.equal(roleIn(parseUser(await ok(await send(graces.spec!, { authorization: `Bearer ${String(minted['token'])}` }))), nw.search)?.expiresAt, end);

    // Bob, an org Admin, may not end the Owner's role: it confers more than he holds.
    const bob = await signIn(harness, BOB);
    const priyas = await planned(bob, PRIYA, null, end);
    assert.deepEqual([priyas.role.changeable, 'problem' in priyas.plan], [false, true]);
    const outranked = await refusal(await send(priyas.spec!, bob));
    assert.deepEqual([outranked.status, outranked.code], [403, 'grant_not_permitted']);

    // Erin reads everyone and manages nobody: the dashboard has no body to send, and the route refuses the role alone.
    const erin = await signIn(harness, ERIN);
    const viewed = await planned(erin, GRACE, nw.search, end);
    assert.deepEqual([viewed.role.changeable, viewed.spec, 'problem' in viewed.plan], [false, null, true]);
    const unmanaged = await refusal(await send(controlRequests.setAssignments(GRACE, { assignments: [{ role: viewed.role.role, scope: viewed.role.scope, expiresAt: end }] }), erin));
    assert.deepEqual([unmanaged.status, unmanaged.code], [403, 'permission_denied']);
  });


});

describe("a change to someone's roles from a workspace's Members tab or their access editor", () => {
  let harness: AccessHarness;
  let nw: Northwind;
  beforeAll(async () => {
    harness = await workspacesHarness();
    nw = await setUpNorthwind(harness);
  });
  afterAll(() => harness.close());

  const send = (spec: RequestSpec, headers: Record<string, string>) => harness.request(spec.url, { method: spec.method, headers: { ...spec.headers, ...headers }, ...(spec.body === undefined ? {} : { body: spec.body }) });
  const read = async (headers: Record<string, string>, userId: string) => parseUser(await ok(await send(controlRequests.user(userId), headers)));
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  /** Who `headers` signs in, as the dashboard reads them, and which roles it sees them manage. */
  async function reader(headers: Record<string, string>) {
    const me = parseMe(await ok(await send(controlRequests.me(), headers)));
    return { me, manages: (assignment: RoleAssignmentView) => managesAssignment(me, assignment) };
  }
  /** Priya, the Owner, gives someone these roles, replacing theirs. */
  const give = async (userId: string, assignments: readonly { role: string; scope?: { workspaceId: string }; expiresAt?: string }[]) => ok(await send(controlRequests.setAssignments(userId, { assignments }), await signIn(harness, PRIYA)));
  /** A role an identity provider grants, which it does not keep in sync at sign-in: no provider named okta is configured here. */
  async function provided(id: string, userId: `usr_${string}`, role: string, workspaceId: string | null): Promise<void> {
    const scope = workspaceId === null ? {} : { workspaceId };
    const entity = assignmentEntity(id, userId, role, scope);
    await harness.store.commit(randomUUID(), [
      { op: 'put_entity', entity: { ...entity, uniqueKey: assignmentUniqueKey(userId, role, scope, 'okta'), parentId: userId, body: { ...entity.body, source: 'idp', providerId: 'okta' } }, expectedRevision: null },
    ]);
    const service = harness.runtime.service;
    await service.serialiser.run(() => service.refreshUnserialized());
  }
  /** Someone's roles as Priya, who reads everyone, sees them: what, where (null for the org), until when, and from whom. */
  const rolesOf = async (userId: string) =>
    (await read(await signIn(harness, PRIYA), userId)).assignments.map((assignment) => [assignment.role, assignment.scope['workspaceId'] ?? null, assignment.expiresAt, assignment.source]).sort();
  /** A change from the Members tab of `workspaceId`, made from `headers` as the tab makes it: the row as read, then planned on the person read again. */
  async function memberChange(headers: Record<string, string>, userId: string, workspaceId: string, role: WorkspaceRole | null) {
    const { me, manages } = await reader(headers);
    const row = membersOf([await read(headers, userId)], workspaceId, harness.now)[0]!;
    return { row, offered: memberChangeOffer(row, me), plan: memberChangePlan(await read(headers, userId), row, workspaceId, role, manages, harness.now) };
  }
  /** Sends a plan's body, which must have been planned. */
  const sent = async (plan: { readonly body: RoleAssignmentsBody } | { readonly problem: string }, userId: string, headers: Record<string, string>) => {
    assert.ok('body' in plan, 'problem' in plan ? plan.problem : '');
    return ok(await send(controlRequests.setAssignments(userId, plan.body), headers));
  };

  it('changes the role a Members row shows, keeping a lower second role there and a provider\'s role elsewhere, and removes only their roles there', async () => {
    // Dan is Support's Admin until next week and a Viewer there for good; okta grants him Sandbox's Viewer role.
    const adminEnds = new Date(harness.now + 7 * DAY_MS).toISOString();
    await give(DAN, [
      { role: 'member' },
      { role: 'workspace_developer', scope: { workspaceId: nw.search } },
      { role: 'workspace_admin', scope: { workspaceId: nw.support }, expiresAt: adminEnds },
      { role: 'workspace_viewer', scope: { workspaceId: nw.support } },
    ]);
    await provided('rol_01J9ZX0000000000000000PRV4', DAN, 'workspace_viewer', nw.sandbox);
    const bob = await signIn(harness, BOB);
    const toDeveloper = await memberChange(bob, DAN, nw.support, 'developer');
    assert.deepEqual([toDeveloper.row.role, toDeveloper.offered], ['admin', true]);
    await sent(toDeveloper.plan, DAN, bob);
    assert.deepEqual(await rolesOf(DAN), [
      ['member', null, null, 'manual'],
      ['workspace_developer', nw.search, null, 'manual'],
      ['workspace_developer', nw.support, adminEnds, 'manual'],
      ['workspace_viewer', nw.sandbox, null, 'idp'],
      ['workspace_viewer', nw.support, null, 'manual'],
    ].sort());

    const removed = await memberChange(bob, DAN, nw.support, null);
    assert.equal(removed.row.role, 'developer');
    await sent(removed.plan, DAN, bob);
    const left = [['member', null, null, 'manual'], ['workspace_developer', nw.search, null, 'manual'], ['workspace_viewer', nw.sandbox, null, 'idp']];
    assert.deepEqual(await rolesOf(DAN), left);
    // Left out of a body, the provider's role goes: okta does not sync it at sign-in.
    await ok(await send(controlRequests.setAssignments(DAN, { assignments: [{ role: 'member' }, { role: 'workspace_developer', scope: { workspaceId: nw.search } }] }), bob));
    assert.deepEqual(await rolesOf(DAN), left.slice(0, 2));
  });




  it('refuses an access editor save when the org role it started from ended while it was open, and never gives that role again', async () => {
    // Erin's org Admin role ends tomorrow; Bob opens her drawer now and saves a change to her Support role two days on.
    const tomorrow = new Date(harness.now + DAY_MS).toISOString();
    await give(ERIN, [{ role: 'admin', expiresAt: tomorrow }, { role: 'workspace_developer', scope: { workspaceId: nw.support } }]);
    const startedAt = harness.now;
    const erin = await read(await signIn(harness, BOB), ERIN);
    assert.equal(accessOrgRoleOf(erin, startedAt), 'admin');
    const edited = accessEntriesOf(erin).map((entry): AccessEntry => ({ ...entry, role: 'viewer' }));
    harness.now += 2 * DAY_MS;
    const bob = await signIn(harness, BOB);
    const { manages } = await reader(bob);
    assert.deepEqual(accessEditPlan(erin, await read(bob, ERIN), 'admin', edited, manages, harness.now, startedAt), { problem: ACCESS_EDIT_STALE });
    // What the drawer would copy as a script changes Support's role alone, and leaves the Admin role that has ended as it is.
    const body = accessEditBody(erin, 'admin', edited, manages, harness.now, startedAt);
    assert.deepEqual([body?.assignments, body?.places], [[{ role: 'workspace_viewer', scope: { workspaceId: nw.support }, expiresAt: null }], [{ workspaceId: nw.support }]]);
    await ok(await send(controlRequests.setAssignments(ERIN, body!), bob));
    assert.deepEqual(await rolesOf(ERIN), [['admin', null, tomorrow, 'manual'], ['workspace_viewer', nw.support, null, 'manual']]);
  });


  it('changes, for a reader whose users.manage reaches roles its users.read does not, only the place it is shown, so the roles it cannot see stay', async () => {
    await give(GRACE, [{ role: 'member' }, { role: 'workspace_developer', scope: { workspaceId: nw.search } }, { role: 'workspace_developer', scope: { workspaceId: nw.support } }]);
    // Two admin keys that manage everyone's roles and every workspace, holding all a workspace role confers: one reads everyone's roles, the other only Support's.
    const manager = { permissions: ['users.manage', 'workspaces.manage', 'workspaces.read', 'budgets.read', 'inference_keys.read', 'inference_keys.manage', 'usage.read', 'spend.read', 'audit.read', 'playground.use', 'management_keys.read', 'management_keys.manage'], scope: {} };
    const wide = bearer((await mintManagementKey(harness, [manager, { permissions: ['users.read'], scope: {} }])).token);
    const narrow = bearer((await mintManagementKey(harness, [manager, { permissions: ['users.read'], scope: { workspaceIds: [nw.support] } }])).token);

    const widely = await memberChange(wide, GRACE, nw.support, 'viewer');
    assert.deepEqual([widely.row.assignment.changeable, widely.offered, 'body' in widely.plan, accessEditable((await reader(wide)).me, await read(wide, GRACE))], [true, true, true, true]);
    const narrowly = await memberChange(narrow, GRACE, nw.support, 'viewer');
    const shown = await read(narrow, GRACE);
    assert.deepEqual(shown.assignments.map((assignment) => assignment.scope['workspaceId']), [nw.support], 'shown her Support role alone');
    // Its Members change names Support alone; its access editor, which rewrites every place, it is not offered.
    assert.deepEqual([narrowly.row.assignment.changeable, narrowly.offered, 'body' in narrowly.plan, accessEditable((await reader(narrow)).me, shown)], [true, true, true, false]);
    await sent(narrowly.plan, GRACE, narrow);
    const byHand = async () => (await rolesOf(GRACE)).filter(([, , , source]) => source === 'manual');
    assert.deepEqual(await byHand(), [['member', null, null, 'manual'], ['workspace_developer', nw.search, null, 'manual'], ['workspace_viewer', nw.support, null, 'manual']]);

    // A body that names no place, as the dashboard sent before, removes every role the key manages that the body leaves out.
    await ok(await send(controlRequests.setAssignments(GRACE, { assignments: [{ role: 'workspace_viewer', scope: { workspaceId: nw.support }, expiresAt: null }] }), narrow));
    assert.deepEqual(await rolesOf(GRACE), [['workspace_viewer', nw.support, null, 'manual']]);
  });

  it('refuses a change when the roles in its place changed between the read and the save, and lets a change elsewhere stand', async () => {
    const SUPPORT = { workspaceId: nw.support };
    const SANDBOX = { workspaceId: nw.sandbox };
    await give(DAN, [{ role: 'member' }, { role: 'workspace_developer', scope: { workspaceId: nw.search } }, { role: 'workspace_developer', scope: SUPPORT }]);
    const bob = await signIn(harness, BOB);
    const { manages } = await reader(bob);
    const priya = await signIn(harness, PRIYA);
    // Bob plans Dan's Support role as Viewer; meanwhile Priya gives him a Sandbox role, which the change does not touch.
    const toViewer = await memberChange(bob, DAN, nw.support, 'viewer');
    await ok(await send(controlRequests.setAssignments(DAN, { assignments: [{ role: 'workspace_viewer', scope: SANDBOX }], places: [SANDBOX] }), priya));
    await sent(toViewer.plan, DAN, bob);
    assert.deepEqual(await rolesOf(DAN), [
      ['member', null, null, 'manual'],
      ['workspace_developer', nw.search, null, 'manual'],
      ['workspace_viewer', nw.sandbox, null, 'manual'],
      ['workspace_viewer', nw.support, null, 'manual'],
    ].sort());

    // He plans it as Developer; meanwhile Priya makes Dan Support's Admin too. The change is refused, and her Admin role stays.
    const back = await memberChange(bob, DAN, nw.support, 'developer');
    await ok(await send(controlRequests.setAssignments(DAN, { assignments: [{ role: 'workspace_viewer', scope: SUPPORT }, { role: 'workspace_admin', scope: SUPPORT }], places: [SUPPORT] }), priya));
    assert.ok('body' in back.plan);
    const raced = await refusal(await send(controlRequests.setAssignments(DAN, back.plan.body), bob));
    assert.deepEqual([raced.status, raced.code], [409, 'write_conflict']);
    assert.ok((await rolesOf(DAN)).some(([role, place]) => role === 'workspace_admin' && place === nw.support));

    // The access editor, which takes Sandbox away, the same: Priya changes his Sandbox role first.
    const dan = await read(bob, DAN);
    const plan = accessEditPlan(dan, await read(bob, DAN), accessOrgRoleOf(dan, harness.now), accessEntriesOf(dan).filter((entry) => entry.workspaceId !== nw.sandbox), manages, harness.now, harness.now);
    assert.ok('body' in plan);
    await ok(await send(controlRequests.setAssignments(DAN, { assignments: [{ role: 'workspace_developer', scope: SANDBOX }], places: [SANDBOX] }), priya));
    const editorRaced = await refusal(await send(controlRequests.setAssignments(DAN, plan.body), bob));
    assert.deepEqual([editorRaced.status, editorRaced.code], [409, 'write_conflict']);
    assert.ok((await rolesOf(DAN)).some(([role, place]) => role === 'workspace_developer' && place === nw.sandbox));
  });

  it('refuses a Members demotion when a role was given there since the page was read, which it would take away unseen', async () => {
    const SUPPORT = { workspaceId: nw.support };
    await give(DAN, [{ role: 'member' }, { role: 'workspace_admin', scope: SUPPORT }]);
    const bob = await signIn(harness, BOB);
    const { manages } = await reader(bob);
    const row = membersOf([await read(bob, DAN)], nw.support, harness.now)[0]!;
    // Priya makes him a Developer there too, which the row, still his Admin role, does not show.
    await ok(await send(controlRequests.setAssignments(DAN, { assignments: [{ role: 'workspace_admin', scope: SUPPORT }, { role: 'workspace_developer', scope: SUPPORT }], places: [SUPPORT] }), await signIn(harness, PRIYA)));
    const fresh = await read(bob, DAN);
    assert.equal(membersOf([fresh], nw.support, harness.now)[0]!.assignment.id, row.assignment.id);
    assert.deepEqual(memberChangePlan(fresh, row, nw.support, 'viewer', manages, harness.now), { problem: MEMBER_CHANGE_STALE });
    assert.ok((await rolesOf(DAN)).some(([role, place]) => role === 'workspace_developer' && place === nw.support));
  });

  it('gives nothing by hand, from the access editor, that only a provider grants in that place, which the route would take for the provider\'s', async () => {
    // okta makes Frank an org Viewer; he holds no org role by hand.
    await give(FRANK, [{ role: 'workspace_developer', scope: { workspaceId: nw.support } }]);
    await provided('rol_01J9ZX0000000000000000PRV7', FRANK, 'viewer', null);
    const bob = await signIn(harness, BOB);
    const { manages } = await reader(bob);
    const frank = await read(bob, FRANK);
    assert.equal(accessOrgRoleOf(frank, harness.now), null);
    assert.deepEqual(accessEditPlan(frank, await read(bob, FRANK), 'viewer', accessEntriesOf(frank), manages, harness.now, harness.now), { problem: ACCESS_EDIT_PROVIDED });
    // Why: the route finds the provider's role at that place and end, and gives no role by hand.
    const expected = frank.assignments.filter((assignment) => assignment.scope['workspaceId'] === undefined).map((assignment) => ({ id: assignment.id, expiresAt: assignment.expiresAt }));
    await ok(await send(controlRequests.setAssignments(FRANK, { assignments: [{ role: 'viewer', expiresAt: null }], places: [{}], expected }), bob));
    assert.deepEqual((await rolesOf(FRANK)).filter(([, place]) => place === null), [['viewer', null, null, 'idp']]);

    // Frank, an org Admin for good and an org Viewer by hand until next month, beside okta's Viewer role for good: a
    // demotion to Viewer would send a Viewer role for good, which the route finds in okta's, leaving his own as it was.
    const viewerEnds = new Date(harness.now + 30 * DAY_MS).toISOString();
    await give(FRANK, [{ role: 'admin' }, { role: 'viewer', expiresAt: viewerEnds }, { role: 'workspace_developer', scope: { workspaceId: nw.support } }]);
    const admin = await read(bob, FRANK);
    assert.equal(accessOrgRoleOf(admin, harness.now), 'admin');
    assert.deepEqual(accessEditPlan(admin, await read(bob, FRANK), 'viewer', accessEntriesOf(admin), manages, harness.now, harness.now), { problem: ACCESS_EDIT_PROVIDED });
    const seen = admin.assignments.filter((assignment) => assignment.scope['workspaceId'] === undefined).map((assignment) => ({ id: assignment.id, expiresAt: assignment.expiresAt }));
    await ok(await send(controlRequests.setAssignments(FRANK, { assignments: [{ role: 'viewer', expiresAt: null }], places: [{}], expected: seen }), bob));
    assert.deepEqual((await rolesOf(FRANK)).filter(([, place]) => place === null), [['viewer', null, null, 'idp'], ['viewer', null, viewerEnds, 'manual']]);
  });


  it('changes the role of someone who holds more roles than one body may carry, since it names only the place it changes', async () => {
    // okta grants Erin a Viewer role in 70 other workspaces, besides her roles by hand.
    await give(ERIN, [{ role: 'viewer' }, { role: 'workspace_developer', scope: { workspaceId: nw.support } }]);
    await harness.store.commit(randomUUID(), Array.from({ length: 70 }, (_, index) => {
      const scope = { workspaceId: `ws_01J9ZXW${'0'.repeat(16)}${String(index).padStart(3, '0')}` };
      const entity = assignmentEntity(`rol_01J9ZXP${'0'.repeat(16)}${String(index).padStart(3, '0')}`, ERIN, 'workspace_viewer', scope);
      return { op: 'put_entity' as const, entity: { ...entity, uniqueKey: assignmentUniqueKey(ERIN, 'workspace_viewer', scope, 'okta'), parentId: ERIN, body: { ...entity.body, source: 'idp', providerId: 'okta' } }, expectedRevision: null };
    }));
    const service = harness.runtime.service;
    await service.serialiser.run(() => service.refreshUnserialized());
    const bob = await signIn(harness, BOB);
    const toAdmin = await memberChange(bob, ERIN, nw.support, 'admin');
    assert.ok('body' in toAdmin.plan);
    assert.deepEqual(toAdmin.plan.body.assignments, [{ role: 'workspace_admin', scope: { workspaceId: nw.support }, expiresAt: null }]);
    await sent(toAdmin.plan, ERIN, bob);
    const roles = await rolesOf(ERIN);
    assert.deepEqual([roles.filter(([, , , source]) => source === 'idp').length, roles.filter(([, , , source]) => source === 'manual')], [70, [['viewer', null, null, 'manual'], ['workspace_admin', nw.support, null, 'manual']]]);
    // Every role she holds, in one body, is more than the route takes.
    const whole = (await read(bob, ERIN)).assignments.map((assignment) => ({ role: assignment.role, ...(Object.keys(assignment.scope).length === 0 ? {} : { scope: assignment.scope }), expiresAt: assignment.expiresAt }));
    const tooMany = await refusal(await send(controlRequests.setAssignments(ERIN, { assignments: whole }), bob));
    assert.deepEqual([whole.length, tooMany.status, tooMany.code], [72, 400, 'validation_failed']);
  });
});

describe("a reset of a key's spend", () => {
  it('names the window the dashboard read it in: a retry is answered again once that window has ended, and a reset worked out in it then gives back nothing, in plain words', async () => {
    const harness = await workspacesHarness();
    try {
      const nw = await setUpNorthwind(harness);
      const send = (spec: RequestSpec, headers: Record<string, string>) => harness.request(spec.url, { method: spec.method, headers: { ...spec.headers, ...headers }, ...(spec.body === undefined ? {} : { body: spec.body }) });
      // Bob, an org Admin, writes the key's budgets as the install does.
      const bob = await signIn(harness, BOB);
      const key = await mint(nw.priya, { name: 'agent', owner: { kind: 'service', workspaceId: nw.support } });
      await ok(await send(controlRequests.createBudget({ kind: 'key', id: key.id }, 'day', '10.00'), bob), 201);
      const own = async () => ownKeyBudgets(parseBudgetList(await ok(await send(controlRequests.budgets({ kind: 'key', id: key.id }), bob))), key.id)[0]!;
      // $3 counted today.
      await ok(await send(controlRequests.adjustBudget((await own()).id, { amount: '3.00', reasonCode: 'correction', windowStart: null }, 'debit-1'), bob), 201);
      const read = await own();
      const reset = keyBudgetReset(read, 'grant', 'dash-1')!;
      assert.deepEqual(JSON.parse(reset.body!), { amount: '-3.000000', reasonCode: 'grant', windowStart: read.progress?.windowStart });
      const first = await ok(await send(reset, bob), 201);
      // The next day (Bob signs in again), the same request again, its answer lost, is answered as the first was.
      harness.now = Date.parse(read.progress!.resetsAt!) + 60_000;
      const tomorrow = await signIn(harness, BOB);
      assert.deepEqual(await ok(await send(reset, tomorrow), 201), first);
      // Another reset worked out from yesterday's count gives back nothing, and says so.
      const late = await send(keyBudgetReset(read, 'grant', 'dash-2')!, tomorrow);
      const { json, error } = parseReply(await late.text());
      assert.deepEqual([late.status, error.code, controlErrorText(late.status, json)], [
        409,
        'budget_window_ended',
        'Its window ended before this reached the gateway, so nothing was given back. Close this and reset it again to give back what the new window has counted.',
      ]);
    } finally {
      await harness.close();
    }
  });
});

describe('the words a refused request is shown in', () => {
  let harness: AccessHarness;
  let nw: Northwind;

  beforeAll(async () => {
    harness = await workspacesHarness();
    nw = await setUpNorthwind(harness);
  });
  afterAll(() => harness.close());

  /** What a person reads for `spec` sent from `headers`: the page's own boundary over the gateway's reply. */
  async function shown(spec: RequestSpec, headers: Record<string, string>): Promise<{ readonly status: number; readonly code: string | null; readonly text: string }> {
    const response = await harness.request(spec.url, { method: spec.method, headers: { ...spec.headers, ...headers }, ...(spec.body === undefined ? {} : { body: spec.body }) });
    assert.ok(!response.ok, `${spec.url}: ${response.status}`);
    const { json, error } = parseReply(await response.text());
    return { status: response.status, code: error.code, text: controlErrorText(response.status, json) };
  }



  it('replaces only sentences the gateway says, each beside the code it sends it under', () => {
    const src = dirname(dirname(fileURLToPath(import.meta.url)));
    const sources = readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts') && !file.endsWith('.fixtures.ts'))
      .map((file) => readFileSync(join(src, file), 'utf8'));
    // `invalid(param, sentence)` refuses under `validation_failed`.
    const names = (source: string, code: string) => source.includes(`'${code}'`) || (code === 'validation_failed' && source.includes('invalid('));
    // The data plane's sentences live in the engine's public error registry.
    const registry = PUBLIC_ERRORS as Readonly<Record<string, { readonly message: string }>>;
    const said = (code: string, sentence: string) => registry[code]?.message === sentence || sources.some((source) => names(source, code) && source.includes(`'${sentence}'`));
    // Add to Slack's own rewording of its refusals under general codes, as the general copy is.
    const unsaid = [CONTROL_COPY, SLACK_INSTALL_COPY].flatMap((copy) =>
      Object.entries(copy).flatMap(([code, sentences]) => Object.keys(sentences).filter((sentence) => !said(code, sentence)).map((sentence) => `${code}: ${sentence}`)),
    );
    assert.deepEqual(unsaid, []);
  });

  it('keeps a refusal that already says something specific under a generic code, as the gateway words it', async () => {
    // Grace at her own-key cap in Support: the fix is to revoke one, which advice to ask an administrator would hide.
    const grace = await as(harness, GRACE);
    const owner = { kind: 'personal', userId: GRACE, workspaceId: nw.support } as const;
    for (let index = 0; index < DEVELOPER_MAX_KEYS; index += 1) await ok(await grace.post('/control/v1/inference-keys', { name: `grace-${index}`, owner, allowedModels: null, expiresIn: 'never' }), 201);
    const capped = await shown(workspacesRequests.mintKey({ name: 'one more', description: '', workspaceId: nw.support, owner: 'personal', userId: GRACE, templateId: null, allowedModels: null, expiry: { expiresIn: '30d' }, rpm: null, heldBy: '' }), await signIn(harness, GRACE));
    assert.equal(capped.code, 'permission_denied');
    assert.match(capped.text, /^this account may hold at most \d+ keys of its own; revoke one first$/);
    // A paused workspace says which and until when.
    const initech = String((await ok(await nw.priya.post('/control/v1/workspaces', { name: 'Initech', purpose: 'project' }), 201))['id']);
    const key = await mint(nw.priya, { name: 'initech-app', owner: { kind: 'service', workspaceId: initech } });
    const preview = (await ok(await nw.priya.post(`/control/v1/workspaces/${initech}/pause?dryRun=true`, { reason: 'audit' })))['review'] as Record<string, unknown>;
    await ok(await nw.priya.post(`/control/v1/workspaces/${initech}/pause`, { reason: 'audit', acknowledge: preview['digest'] }));
    const paused = await shown(controlRequests.rotateKey({ type: 'inference', id: key.id, owner: { kind: 'service', userId: null, workspaceId: initech } }, '24h'), await signIn(harness, PRIYA));
    assert.deepEqual(paused, { status: 409, code: 'workspace_paused', text: 'Initech is paused: no key is created or rotated there until it is resumed' });
  });
});
