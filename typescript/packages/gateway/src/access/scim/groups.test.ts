import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll as after, beforeAll as before, describe, it } from 'vitest';
import { ADMIN_USER, MEMBER_USER, OTHER_MEMBER, PLANE_ENV, PROJECT_WORKSPACE, accessHarness, signIn, type AccessHarness } from '../control-plane.fixtures.js';
import { json } from '../identity/identity.fixtures.js';
import { signInThrough } from './scim.fixtures.js';
import { startMockIdp, type MockIdp } from '../identity/oidc/mock-idp.fixtures.js';
import { NANO_USD_PER_USD } from '../contract/budgets.js';
import type { BudgetWindow } from '../contract/budgets.js';
import { newScimGroupId } from './groups.js';
import { ScimError, parseGroupResource } from './protocol.js';
import { scimRecordById } from './scim-tx.js';

const ENTRA_TOKEN = 'entra-groups-test-token-'.padEnd(48, '4');
const OKTA_TOKEN = 'okta-groups-test-token-'.padEnd(48, '5');
const PATCH_OP = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';

function scim(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/scim+json' };
}

describe('SCIM groups', () => {
  let harness: AccessHarness;
  let entra: MockIdp;
  let okta: MockIdp;
  let dir: string;

  const call = async (provider: string, token: string, method: string, path: string, body?: unknown) => {
    const response = await harness.request(`/scim/v2/${provider}${path}`, { method, headers: scim(token), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: response.status === 204 ? {} : await json(response) };
  };
  const toEntra = (method: string, path: string, body?: unknown) => call('entra', ENTRA_TOKEN, method, path, body);
  const pushUser = async (email: string, oid: string, provider = 'entra', token = ENTRA_TOKEN) => {
    const created = await call(provider, token, 'POST', '/Users', { userName: email, externalId: oid, emails: [{ value: email, primary: true }], active: true });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const person = [...harness.runtime.service.model().identity.users.values()].find((user) => user.email === email)!;
    return { recordId: String(created.body['id']), userId: person.id };
  };
  const pushGroup = async (displayName: string, externalId: string, members: readonly string[]) => {
    const created = await toEntra('POST', '/Groups', { displayName, externalId, members: members.map((value) => ({ value })) });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return String(created.body['id']);
  };
  const members = (groupId: string, op: 'add' | 'remove', ids: readonly string[]) =>
    toEntra('PATCH', `/Groups/${groupId}`, { schemas: [PATCH_OP], Operations: [{ op, path: 'members', value: ids.map((value) => ({ value })) }] });
  /** What Entra gives a person: each role it assigned, and where. */
  const roles = (userId: string, providerId = 'entra') => (harness.runtime.service.model().identity.assignments.get(userId) ?? [])
    .filter((held) => held.source === 'idp' && held.providerId === providerId)
    .map((held) => `${held.role}@${held.scope.workspaceId ?? 'org'}`)
    .sort();
  const bind = async (bindings: readonly Record<string, unknown>[], as: `usr_${string}` = ADMIN_USER) => {
    const admin = await signIn(harness, as);
    const path = `/control/v1/workspaces/${PROJECT_WORKSPACE}/idp-bindings`;
    const preview = await json(await harness.request(`${path}?dryRun=true`, { method: 'PUT', headers: admin, body: JSON.stringify({ bindings }) }));
    const applied = await harness.request(path, { method: 'PUT', headers: admin, body: JSON.stringify({ bindings, acknowledge: (preview['review'] as Record<string, unknown>)['digest'] }) });
    assert.equal(applied.status, 200, await applied.clone().text());
  };
  /** The project workspace's bindings as they stand, to edit. */
  const bindings = async (): Promise<Record<string, unknown>[]> => {
    const detail = await json(await harness.request(`/control/v1/workspaces/${PROJECT_WORKSPACE}`, { headers: await signIn(harness, ADMIN_USER) }));
    return (detail['idpBindings'] as Record<string, unknown>[]).map(({ pushed: _pushed, groupName: _groupName, ...binding }) => binding);
  };
  const groupIdOf = async (externalId: string) => String(((await toEntra('GET', `/Groups?filter=${encodeURIComponent(`externalId eq "${externalId}"`)}`)).body['Resources'] as Record<string, unknown>[])[0]!['id']) as `scg_${string}`;
  let adaRecord = '';
  let owners = '';
  const budgetIdOf = (userId: string) => harness.runtime.service.mutate({ kind: 'system' }, {
    action: 'budget.update', resource: { type: 'budget', id: 'read' }, changedFields: [],
    plan: (tx) => tx.budgets.get(target(userId), 'month')?.budgetId,
  }, { skipIfUnchanged: true });
  const target = (userId: string) => ({ kind: 'user' as const, id: userId, within: { kind: 'workspace' as const, id: PROJECT_WORKSPACE } });
  /** A person's budget in the project workspace, in dollars, as a transaction reads it. */
  const budget = (userId: string, window: BudgetWindow = 'month') => harness.runtime.service.mutate({ kind: 'system' }, {
    action: 'budget.update', resource: { type: 'budget', id: 'read' }, changedFields: [],
    plan: (tx) => {
      const held = tx.budgets.get(target(userId), window);
      return held === undefined ? null : held.limitNanoUsd / NANO_USD_PER_USD;
    },
  }, { skipIfUnchanged: true });

  before(async () => {
    entra = await startMockIdp({ clientId: 'tokedex-entra', clientSecret: 'entra-client-secret' });
    okta = await startMockIdp({ clientId: 'tokedex-okta', clientSecret: 'okta-client-secret' });
    dir = mkdtempSync(join(tmpdir(), 'aa-scim-groups-'));
    const file = join(dir, 'providers.json');
    const common = { allowInsecureHttp: true, allowedEmailDomains: ['northwind.test', 'example.test'], roleMapping: { sync: 'on_login', orgRoles: {} } };
    writeFileSync(file, JSON.stringify({
      providers: [
        { id: 'entra', displayName: 'Entra', issuer: entra.issuer, clientId: entra.clientId, clientSecretEnv: 'TOKEDEX_OIDC_ENTRA_SECRET', ...common, roleMapping: { sync: 'on_login', allowSuperRole: true, orgRoles: { owner: ['grp-owners'] } }, scim: { tokenEnv: 'TOKEDEX_OIDC_ENTRA_SCIM', linkClaim: 'oid', groups: { key: 'externalId' } } },
        { id: 'okta', displayName: 'Okta', issuer: okta.issuer, clientId: okta.clientId, clientSecretEnv: 'TOKEDEX_OIDC_OKTA_SECRET', ...common, scim: { tokenEnv: 'TOKEDEX_OIDC_OKTA_SCIM', linkClaim: 'sub', groups: { key: 'displayName' } } },
      ],
    }));
    harness = await accessHarness({
      planeEnv: {
        ...PLANE_ENV,
        TOKEDEX_OIDC_PROVIDERS_FILE: file,
        TOKEDEX_OIDC_ENTRA_SECRET: entra.clientSecret,
        TOKEDEX_OIDC_OKTA_SECRET: okta.clientSecret,
        TOKEDEX_OIDC_ENTRA_SCIM: ENTRA_TOKEN,
        TOKEDEX_OIDC_OKTA_SCIM: OKTA_TOKEN,
      },
    });
    harness.now = Date.now();
    await bind([
      { providerId: 'entra', group: 'grp-eng', role: 'developer', budget: { window: 'month', limit: '50.00' } },
      { providerId: 'entra', group: 'grp-leads', role: 'admin', budget: { window: 'month', limit: '200.00' } },
    ]);
  });

  after(async () => {
    await harness.close();
    await entra.close();
    await okta.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('gives a group\'s bindings to its members as the push lands, and takes them back when they leave', async () => {
    const ivy = await pushUser('ivy@northwind.test', 'oid-ivy');
    const eng = await pushGroup('Engineering', 'grp-eng', [ivy.recordId]);
    assert.deepEqual(roles(ivy.userId), ['member@org', `workspace_developer@${PROJECT_WORKSPACE}`]);
    // The workspace marks the binding whose group Entra has not pushed yet, and names the one it has.
    const detail = await json(await harness.request(`/control/v1/workspaces/${PROJECT_WORKSPACE}`, { headers: await signIn(harness, ADMIN_USER) }));
    assert.deepEqual((detail['idpBindings'] as Record<string, unknown>[]).map((binding) => [binding['group'], binding['pushed'], binding['groupName']]), [['grp-eng', true, 'Engineering'], ['grp-leads', false, undefined]]);
    // Entra reads the group back without its members.
    const read = await toEntra('GET', `/Groups?filter=${encodeURIComponent('displayName eq "Engineering"')}&excludedAttributes=members`);
    assert.deepEqual((read.body['Resources'] as Record<string, unknown>[]).map((group) => [group['id'], group['members']]), [[eng, undefined]]);
    assert.equal((await members(eng, 'remove', [ivy.recordId])).status, 204);
    assert.deepEqual(roles(ivy.userId), []);
  });

  it('refuses a membership naming another provider\'s user, and changes nothing', async () => {
    const own = await pushUser('ann@northwind.test', 'oid-ann');
    const stranger = await pushUser('sam@northwind.test', 'okta-sam', 'okta', OKTA_TOKEN);
    const eng = await pushGroup('Engineering 2', 'grp-eng-2', []);
    const refused = await toEntra('PATCH', `/Groups/${eng}`, { schemas: [PATCH_OP], Operations: [{ op: 'add', path: 'members', value: [{ value: own.recordId }, { value: stranger.recordId }] }] });
    assert.deepEqual([refused.status, refused.body['scimType']], [400, 'invalidValue']);
    const read = await toEntra('GET', `/Groups/${eng}`);
    assert.deepEqual(read.body['members'], [], 'not even the member of its own provider');
  });

  it('binds a group by its id alone: a rename to another group\'s id gives nothing', async () => {
    const lee = await pushUser('lee@northwind.test', 'oid-lee');
    const other = await pushGroup('Design', 'grp-design', [lee.recordId]);
    assert.equal((await toEntra('PATCH', `/Groups/${other}`, { schemas: [PATCH_OP], Operations: [{ op: 'Replace', path: 'displayName', value: 'grp-leads' }] })).status, 204);
    assert.deepEqual(roles(lee.userId), []);
  });

  it('takes a role back from everyone in a group when a policy file removes its binding', async () => {
    const kim = await pushUser('kim@northwind.test', 'oid-kim');
    await pushGroup('Leads', 'grp-leads', [kim.recordId]);
    assert.deepEqual(roles(kim.userId), ['member@org', `workspace_admin@${PROJECT_WORKSPACE}`]);
    const admin = await signIn(harness, ADMIN_USER);
    const file = await json(await harness.request('/control/v1/policy/export?format=json', { headers: admin }));
    const workspaces = (file['workspaces'] as Record<string, unknown>[]).map((workspace) => ({
      ...workspace,
      idpBindings: ((workspace['idpBindings'] ?? []) as Record<string, unknown>[]).filter((binding) => binding['group'] !== 'grp-leads'),
    }));
    const document = JSON.stringify({ ...file, workspaces });
    const planned = await json(await harness.request('/control/v1/policy/plan', { method: 'POST', headers: admin, body: JSON.stringify({ document }) }));
    const narrowed = ((planned['review'] as Record<string, unknown>)['bindingsNarrowed'] as Record<string, unknown>[]).find((entry) => entry['group'] === 'grp-leads');
    assert.equal(narrowed?.['takesEffect'], 'now for people the provider provisions, next sign-in for others');
    const applied = await harness.request('/control/v1/policy/apply', { method: 'POST', headers: admin, body: JSON.stringify({ document, acknowledge: (planned['review'] as Record<string, unknown>)['digest'] }) });
    assert.equal(applied.status, 200, await applied.clone().text());
    assert.deepEqual(roles(kim.userId), []);
    await bind([
      { providerId: 'entra', group: 'grp-eng', role: 'developer', budget: { window: 'month', limit: '50.00' } },
      { providerId: 'entra', group: 'grp-leads', role: 'admin', budget: { window: 'month', limit: '200.00' } },
    ]);
  });

  it('sets the group default budget in the workspace, the most generous of a person\'s groups, and leaves an administrator\'s', async () => {
    const pat = await pushUser('pat@northwind.test', 'oid-pat');
    const eng = await pushGroup('Engineering 3', 'grp-eng-3', []);
    await bind([
      { providerId: 'entra', group: 'grp-eng', role: 'developer', budget: { window: 'month', limit: '50.00' } },
      { providerId: 'entra', group: 'grp-eng-3', role: 'developer', budget: { window: 'month', limit: '50.00' } },
      { providerId: 'entra', group: 'grp-leads', role: 'admin', budget: { window: 'month', limit: '200.00' } },
    ]);
    // The group default applies.
    await members(eng, 'add', [pat.recordId]);
    assert.equal(await budget(pat.userId), 50);
    // The most generous of two groups wins.
    const leads = (await toEntra('GET', `/Groups?filter=${encodeURIComponent('externalId eq "grp-leads"')}`)).body['Resources'] as Record<string, unknown>[];
    await members(String(leads[0]!['id']), 'add', [pat.recordId]);
    assert.equal(await budget(pat.userId), 200);
    await members(String(leads[0]!['id']), 'remove', [pat.recordId]);
    assert.equal(await budget(pat.userId), 50);
    // An administrator's budget wins: the groups neither change nor remove it.
    await harness.runtime.service.mutate({ kind: 'system' }, {
      action: 'budget.update', resource: { type: 'budget', id: 'override' }, changedFields: ['budgetLimit'],
      plan: (tx) => {
        const held = tx.budgets.get(target(pat.userId), 'month')!;
        tx.budgets.put({ budgetId: held.budgetId, target: target(pat.userId), window: 'month', limitNanoUsd: 75 * NANO_USD_PER_USD, unknownPrice: 'block', alertThresholds: [100], note: 'Set by an administrator' });
      },
    });
    await members(String(leads[0]!['id']), 'add', [pat.recordId]);
    await members(eng, 'remove', [pat.recordId]);
    await members(String(leads[0]!['id']), 'remove', [pat.recordId]);
    assert.equal(await budget(pat.userId), 75);
  });

  it('signs a provisioned person in with the groups the provider pushed, not the token\'s', async () => {
    const dee = await pushUser('dee@northwind.test', 'oid-dee');
    // The token's groups give nothing; the group the provider pushed gives developer.
    const eng = ((await toEntra('GET', `/Groups?filter=${encodeURIComponent('externalId eq "grp-eng"')}`)).body['Resources'] as Record<string, unknown>[])[0]!;
    await members(String(eng['id']), 'add', [dee.recordId]);
    assert.equal((await signInThrough(harness, entra, 'entra', { sub: 'entra-pairwise-dee', email: 'dee@northwind.test', groups: ['grp-unbound'], extra: { oid: 'oid-dee' } })).target, '/');
    assert.deepEqual(roles(dee.userId), ['member@org', `workspace_developer@${PROJECT_WORKSPACE}`]);
  });

  it('keeps a bound person on their pushed groups when their token carries no object id', async () => {
    const eli = await pushUser('eli@northwind.test', 'oid-eli');
    await members(await groupIdOf('grp-eng'), 'add', [eli.recordId]);
    assert.equal((await signInThrough(harness, entra, 'entra', { sub: 'entra-pairwise-eli', email: 'eli@northwind.test', groups: [], extra: { oid: 'oid-eli' } })).target, '/');
    // The token names no bound group, and no object id to find a record by: her pushed groups still decide.
    assert.equal((await signInThrough(harness, entra, 'entra', { sub: 'entra-pairwise-eli', email: 'eli@northwind.test', groups: ['grp-unbound'] })).target, '/');
    assert.deepEqual(roles(eli.userId), ['member@org', `workspace_developer@${PROJECT_WORKSPACE}`]);
  });

  it('maps a linked person by their token\'s groups while the record naming them waits', async () => {
    const mo = harness.runtime.service.model().identity.users.get(MEMBER_USER)!;
    const page = await signIn(harness, MEMBER_USER);
    assert.equal((await signInThrough(harness, entra, 'entra', { sub: 'entra-pairwise-mo', email: mo.email, groups: ['grp-leads'], extra: { oid: 'oid-mo' } }, 'link', page)).target, '/account/');
    // Pushed with an address Noor holds, the record cannot bind Mo, so it waits.
    const noor = harness.runtime.service.model().identity.users.get(OTHER_MEMBER)!;
    const waiting = await toEntra('POST', '/Users', { userName: noor.email, externalId: 'oid-mo', emails: [{ value: noor.email, primary: true }], active: true });
    assert.equal(waiting.status, 201, JSON.stringify(waiting.body));
    assert.equal((await members(await groupIdOf('grp-eng'), 'add', [String(waiting.body['id'])])).status, 204);
    assert.equal((await signInThrough(harness, entra, 'entra', { sub: 'entra-pairwise-mo', email: mo.email, groups: ['grp-leads'], extra: { oid: 'oid-mo' } })).target, '/');
    assert.equal(scimRecordById(harness.runtime.service.model().entities, String(waiting.body['id']))?.userId, null, 'still waiting');
    assert.deepEqual(roles(MEMBER_USER), ['member@org', `workspace_admin@${PROJECT_WORKSPACE}`]);
  });

  it('binds a waiting record at a linked person\'s sign-in and maps its pushed groups, whatever the token\'s say', async () => {
    const rio = await harness.runtime.service.mutate({ kind: 'system' }, {
      action: 'user.create', resource: { type: 'user', id: 'pat' }, changedFields: ['status'],
      plan: (tx) => tx.users.createUser({ email: 'rio@northwind.test', emailVerified: true, displayName: 'Rio', via: 'invite' }),
    });
    // Linked before Entra's object id was recorded, so the push that follows waits for Rio.
    assert.equal((await signInThrough(harness, entra, 'entra', { sub: 'entra-pairwise-rio', email: rio.email, groups: ['grp-eng'] }, 'link', await signIn(harness, rio.id))).target, '/account/');
    const waiting = await toEntra('POST', '/Users', { userName: rio.email, externalId: 'oid-rio', emails: [{ value: rio.email, primary: true }], active: true });
    assert.equal(waiting.status, 201, JSON.stringify(waiting.body));
    assert.equal(scimRecordById(harness.runtime.service.model().entities, String(waiting.body['id']))?.userId, null);
    assert.equal((await members(await groupIdOf('grp-eng'), 'add', [String(waiting.body['id'])])).status, 204);
    assert.equal((await signInThrough(harness, entra, 'entra', { sub: 'entra-pairwise-rio', email: rio.email, groups: [], extra: { oid: 'oid-rio' } })).target, '/');
    assert.equal(scimRecordById(harness.runtime.service.model().entities, String(waiting.body['id']))?.userId, rio.id);
    assert.deepEqual(roles(rio.id), ['member@org', `workspace_developer@${PROJECT_WORKSPACE}`]);
  });

  it('signs a provisioned person in, or links them, for the first time when Entra sends a group overage', async () => {
    const quill = await pushUser('quill@northwind.test', 'oid-quill');
    assert.equal((await members(await groupIdOf('grp-eng'), 'add', [quill.recordId])).status, 204);
    // No groups claim, only Entra's marker that it has too many to list: the pushed groups decide.
    assert.equal((await signInThrough(harness, entra, 'entra', { sub: 'entra-pairwise-quill', email: 'quill@northwind.test', extra: { oid: 'oid-quill', hasgroups: true } })).target, '/');
    assert.deepEqual(roles(quill.userId), ['member@org', `workspace_developer@${PROJECT_WORKSPACE}`]);
    // And when they link Entra from a session they already have.
    const sal = await pushUser('sal@northwind.test', 'oid-sal');
    assert.equal((await members(await groupIdOf('grp-eng'), 'add', [sal.recordId])).status, 204);
    assert.equal((await signInThrough(harness, entra, 'entra', { sub: 'entra-pairwise-sal', email: 'sal@northwind.test', extra: { oid: 'oid-sal', hasgroups: true } }, 'link', await signIn(harness, sal.userId as `usr_${string}`))).target, '/account/');
  });

  it('refuses a push that would change the groups of a person whose identity is disputed', async () => {
    const cy = await pushUser('cy@northwind.test', 'oid-cy');
    await pushGroup('Cy\'s team', 'grp-cy', [cy.recordId]);
    await harness.runtime.service.mutate({ kind: 'system' }, {
      action: 'scim_user.update', resource: { type: 'scim_user', id: cy.recordId }, changedFields: ['provisioning'],
      plan: (tx) => tx.scim.put({ ...tx.scim.user(cy.recordId)!, conflictUserId: OTHER_MEMBER }),
    });
    const eng = await groupIdOf('grp-eng');
    const refused = await members(eng, 'add', [cy.recordId]);
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.deepEqual(roles(cy.userId), []);
    assert.ok(!((await toEntra('GET', `/Groups/${eng}`)).body['members'] as Record<string, unknown>[]).some((member) => member['value'] === cy.recordId));
    // Nor does a binding change give them anything through a group they were already in.
    await bind([...await bindings(), { providerId: 'entra', group: 'grp-cy', role: 'developer' }]);
    assert.deepEqual(roles(cy.userId), []);
  });

  it('leaves the groups and people of an issuer the provider no longer has alone', async () => {
    const ola = await pushUser('ola@northwind.test', 'oid-ola');
    const signInOla = () => signInThrough(harness, entra, 'entra', { sub: 'entra-pairwise-ola', email: 'ola@northwind.test', groups: ['grp-leads'], extra: { oid: 'oid-ola' } });
    const old = newScimGroupId(Date.now());
    const eng = await groupIdOf('grp-eng');
    // Linked while the current issuer provisions her, then out of every group.
    await members(eng, 'add', [ola.recordId]);
    assert.equal((await signInOla()).target, '/');
    await members(eng, 'remove', [ola.recordId]);
    // As the provider's old issuer left them: a record and a group bound to grp-eng.
    await harness.runtime.service.mutate({ kind: 'system' }, {
      action: 'scim_group.create', resource: { type: 'scim_group', id: old }, changedFields: ['provisioning'],
      plan: (tx) => {
        tx.scim.putGroup({ id: old, providerId: 'entra', issuer: 'https://old-issuer.test', displayName: 'Old engineering', externalId: 'grp-eng' });
        tx.scim.put({ ...tx.scim.user(ola.recordId)!, issuer: 'https://old-issuer.test', groupIds: [old, eng] });
      },
    });
    assert.equal((await toEntra('GET', `/Groups/${old}`)).status, 404);
    assert.equal((await toEntra('DELETE', `/Groups/${old}`)).status, 404);
    await pushGroup('Old engineering', 'grp-new-engineering', []);
    await bind(await bindings());
    assert.deepEqual(roles(ola.userId), [], 'a binding change gives the old record nothing');
    assert.equal((await signInOla()).target, '/');
    assert.deepEqual(roles(ola.userId), ['member@org', `workspace_admin@${PROJECT_WORKSPACE}`], 'at sign-in her token\'s groups govern her, not the old record\'s');
  });

  it('lets a workspace admin take back a binding they added', async () => {
    await harness.runtime.service.mutate({ kind: 'system' }, {
      action: 'user.roles_set', resource: { type: 'user', id: OTHER_MEMBER }, changedFields: ['roleAssignments'],
      plan: (tx) => tx.users.putAssignment(OTHER_MEMBER, { role: 'workspace_admin', scope: { workspaceId: PROJECT_WORKSPACE } }, { source: 'manual' }),
    });
    const zed = await pushUser('zed@northwind.test', 'oid-zed');
    await pushGroup('Ops', 'grp-ops', [zed.recordId]);
    const before = await bindings();
    // Zed holds no role here yet, so nothing of theirs is within the admin's own reach.
    await bind([...before, { providerId: 'entra', group: 'grp-ops', role: 'developer', budget: { window: 'month', limit: '20.00' } }], OTHER_MEMBER);
    assert.deepEqual(roles(zed.userId), ['member@org', `workspace_developer@${PROJECT_WORKSPACE}`]);
    assert.equal(await budget(zed.userId), 20);
    await bind(before, OTHER_MEMBER);
    assert.deepEqual(roles(zed.userId), []);
    assert.equal(await budget(zed.userId), null, 'unbinding removes the group default');
  });

  it('replaces a group\'s members only from a list the replacement names', async () => {
    const flo = await pushUser('flo@northwind.test', 'oid-flo');
    const support = await pushGroup('Support', 'grp-support', [flo.recordId]);
    await bind([...await bindings(), { providerId: 'entra', group: 'grp-support', role: 'viewer' }]);
    assert.deepEqual(roles(flo.userId), ['member@org', `workspace_viewer@${PROJECT_WORKSPACE}`]);
    const unnamed = await toEntra('PUT', `/Groups/${support}`, { displayName: 'Support', externalId: 'grp-support' });
    assert.deepEqual([unnamed.status, unnamed.body['scimType']], [400, 'invalidValue']);
    assert.deepEqual(roles(flo.userId), ['member@org', `workspace_viewer@${PROJECT_WORKSPACE}`], 'nothing changed');
    assert.equal((await toEntra('PUT', `/Groups/${support}`, { displayName: 'Support', externalId: 'grp-support', members: [] })).status, 200);
    assert.deepEqual(roles(flo.userId), []);
  });

  it('keeps an administrator\'s change to any field of a group default, and one they set before the person joined', async () => {
    const quinn = await pushUser('quinn@northwind.test', 'oid-quinn');
    const rae = await pushUser('rae@northwind.test', 'oid-rae');
    const tess = await pushUser('tess@northwind.test', 'oid-tess');
    const team = await pushGroup('Quality', 'grp-quality', [quinn.recordId, tess.recordId]);
    await bind([...await bindings(), { providerId: 'entra', group: 'grp-quality', role: 'viewer', budget: { window: 'month', limit: '30.00' } }]);
    assert.equal(await budget(quinn.userId), 30);
    // An administrator changes only Quinn's note and only Tess's alert recipients, and sets Rae's budget before Rae joins.
    await harness.runtime.service.mutate({ kind: 'system' }, {
      action: 'budget.update', resource: { type: 'budget', id: 'edit' }, changedFields: ['budgetLimit'],
      plan: (tx) => {
        const held = tx.budgets.get(target(quinn.userId), 'month')!;
        tx.budgets.put({ budgetId: held.budgetId, target: target(quinn.userId), window: 'month', limitNanoUsd: held.limitNanoUsd, unknownPrice: held.unknownPrice, alertThresholds: [...held.alertThresholds], note: 'Agreed with finance' });
        const tessHeld = tx.budgets.get(target(tess.userId), 'month')!;
        tx.budgets.put({ budgetId: tessHeld.budgetId, target: target(tess.userId), window: 'month', limitNanoUsd: tessHeld.limitNanoUsd, unknownPrice: tessHeld.unknownPrice, alertThresholds: [...tessHeld.alertThresholds], note: tessHeld.note, alertRecipients: ['admins'] });
        tx.budgets.put({ target: target(rae.userId), window: 'month', limitNanoUsd: 5 * NANO_USD_PER_USD, unknownPrice: 'block', alertThresholds: [100], note: 'Contractor' });
      },
    });
    await members(team, 'add', [rae.recordId]);
    const raised = (await bindings()).map((binding) => (binding['group'] === 'grp-quality' ? { ...binding, budget: { window: 'month', limit: '40.00' } } : binding));
    const preview = await json(await harness.request(`/control/v1/workspaces/${PROJECT_WORKSPACE}/idp-bindings?dryRun=true`, { method: 'PUT', headers: await signIn(harness, ADMIN_USER), body: JSON.stringify({ bindings: raised }) }));
    assert.ok(((preview['review'] as Record<string, unknown>)['widening'] as Record<string, unknown>[]).some((entry) => String(entry['path']).endsWith('grp-quality.budget') && entry['reason'] === 'budget raised'), 'the review names the raise');
    await bind(raised);
    assert.deepEqual([await budget(quinn.userId), await budget(tess.userId), await budget(rae.userId)], [30, 30, 5]);
  });

  it('puts a group default back in the same commit when an administrator deletes a person\'s budget', async () => {
    const quinn = harness.runtime.service.model().identity.users.get([...harness.runtime.service.model().identity.users.values()].find((user) => user.email === 'quinn@northwind.test')!.id)!;
    const removed = await harness.request(`/control/v1/budgets/${String(await budgetIdOf(quinn.id))}`, { method: 'DELETE', headers: await signIn(harness, ADMIN_USER) });
    assert.equal(removed.status, 200, await removed.clone().text());
    assert.equal(await budget(quinn.id), 40, 'the administrator\'s budget went, and the group default is back');
  });

  it('heals a provisioned person\'s group default at their sign-in', async () => {
    const eli = [...harness.runtime.service.model().identity.users.values()].find((user) => user.email === 'eli@northwind.test')!;
    // Removed behind the gateway's back, as a missed recompute would leave it.
    await harness.runtime.service.mutate({ kind: 'system' }, {
      action: 'budget.delete', resource: { type: 'budget', id: 'gone' }, changedFields: ['budgetLimit'],
      plan: (tx) => tx.budgets.remove(tx.budgets.get(target(eli.id), 'month')!.budgetId),
    });
    assert.equal(await budget(eli.id), null);
    assert.equal((await signInThrough(harness, entra, 'entra', { sub: 'entra-pairwise-eli', email: eli.email, groups: [], extra: { oid: 'oid-eli' } })).target, '/');
    assert.equal(await budget(eli.id), 50);
  });

  it('follows Okta\'s group requests: create, add, rename with its own id, remove by filter, replace', async () => {
    await bind([...await bindings(), { providerId: 'okta', group: 'Okta engineers', role: 'developer' }, { providerId: 'okta', group: 'Okta builders', role: 'viewer' }]);
    const okta = (method: string, path: string, body?: unknown) => call('okta', OKTA_TOKEN, method, path, body);
    const uma = await pushUser('uma@northwind.test', 'okta-uma', 'okta', OKTA_TOKEN);
    const created = await okta('POST', '/Groups', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'], displayName: 'Okta engineers', members: [] });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const group = String(created.body['id']);
    assert.equal((await okta('PATCH', `/Groups/${group}`, { schemas: [PATCH_OP], Operations: [{ op: 'add', path: 'members', value: [{ value: uma.recordId, display: 'uma@northwind.test' }] }] })).status, 204);
    assert.deepEqual(roles(uma.userId, 'okta'), ['member@org', `workspace_developer@${PROJECT_WORKSPACE}`]);
    const renamed = await okta('PATCH', `/Groups/${group}`, { schemas: [PATCH_OP], Operations: [{ op: 'replace', value: { id: group, displayName: 'Okta builders' } }] });
    assert.equal(renamed.status, 204, JSON.stringify(renamed.body));
    assert.deepEqual(roles(uma.userId, 'okta'), ['member@org', `workspace_viewer@${PROJECT_WORKSPACE}`], 'the rename moves the binding');
    // The binding that still names the old name now gives nothing, and the operator is told.
    const unbound = harness.warnings.filter((line) => line.includes(`renamed pushed group ${group}`));
    assert.deepEqual(unbound, [`[tokedex] okta renamed pushed group ${group} from "Okta engineers", but bindings in 1 workspace still name that, so they no longer give its members anything; rename them to match`]);
    assert.equal((await okta('PATCH', `/Groups/${group}`, { schemas: [PATCH_OP], Operations: [{ op: 'remove', path: `members[value eq "${uma.recordId}"]` }] })).status, 204);
    assert.deepEqual(roles(uma.userId, 'okta'), []);
    const replaced = await okta('PUT', `/Groups/${group}`, { schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'], id: group, displayName: 'Okta builders', members: [{ value: uma.recordId, display: 'uma@northwind.test' }] });
    assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
    assert.deepEqual(roles(uma.userId, 'okta'), ['member@org', `workspace_viewer@${PROJECT_WORKSPACE}`]);
    assert.equal(harness.warnings.filter((line) => line.includes(`renamed pushed group ${group}`)).length, 1, 'a push that keeps the name warns of nothing');
  });

  it('leaves out a member the provider has deleted, and adds the rest', async () => {
    const vic = await pushUser('vic@northwind.test', 'oid-vic');
    const wes = await pushUser('wes@northwind.test', 'oid-wes');
    assert.equal((await toEntra('DELETE', `/Users/${wes.recordId}`)).status, 204);
    const team = await pushGroup('Platform', 'grp-platform', []);
    assert.equal((await members(team, 'add', [vic.recordId, wes.recordId])).status, 204);
    assert.deepEqual(((await toEntra('GET', `/Groups/${team}`)).body['members'] as Record<string, unknown>[]).map((member) => member['value']), [vic.recordId]);
  });

  it('refuses a lifetime group default budget', async () => {
    const path = `/control/v1/workspaces/${PROJECT_WORKSPACE}/idp-bindings?dryRun=true`;
    const refused = await harness.request(path, { method: 'PUT', headers: await signIn(harness, ADMIN_USER), body: JSON.stringify({ bindings: [{ providerId: 'entra', group: 'grp-forever', role: 'viewer', budget: { window: 'total', limit: '5.00' } }] }) });
    assert.equal(refused.status, 400);
  });

  it('keeps the last Owner\'s role when their group stops giving it', async () => {
    // Ada is the only Owner. Entra provisions her, and its owners group gives her the role.
    const ada = harness.runtime.service.model().identity.users.get(ADMIN_USER)!;
    const page = await signIn(harness, ADMIN_USER);
    assert.equal((await signInThrough(harness, entra, 'entra', { sub: 'entra-pairwise-ada', email: ada.email, groups: ['grp-owners'], extra: { oid: 'oid-ada' } }, 'link', page)).target, '/account/');
    const created = await toEntra('POST', '/Users', { userName: ada.email, externalId: 'oid-ada', emails: [{ value: ada.email, primary: true }], active: true });
    assert.equal(created.status, 201);
    adaRecord = String(created.body['id']);
    owners = await pushGroup('Owners', 'grp-owners', [adaRecord]);
    assert.deepEqual(roles(ADMIN_USER), ['owner@org']);
    // Her Owner role from the group is now her only one.
    await harness.runtime.service.mutate({ kind: 'system' }, {
      action: 'user.roles_set', resource: { type: 'user', id: ADMIN_USER }, changedFields: ['roleAssignments'],
      plan: (tx) => {
        for (const held of tx.users.assignments(ADMIN_USER)) if (held.source !== 'idp') tx.users.removeAssignment(held.id);
      },
    });
    assert.equal((await members(owners, 'remove', [adaRecord])).status, 204);
    assert.deepEqual(roles(ADMIN_USER), ['owner@org'], 'she keeps the Owner role');
    assert.ok(harness.warnings.some((line) => line.includes('last_admin_kept') && line.includes(ADMIN_USER)), harness.warnings.join('\n'));
  });

  it('still signs the last Owner in and re-authenticates them once their groups give no role', async () => {
    const ada = harness.runtime.service.model().identity.users.get(ADMIN_USER)!;
    const identity = { sub: 'entra-pairwise-ada', email: ada.email, groups: [], extra: { oid: 'oid-ada' } };
    assert.equal((await signInThrough(harness, entra, 'entra', identity)).target, '/');
    assert.doesNotMatch((await signInThrough(harness, entra, 'entra', identity, 'reauth', await signIn(harness, ADMIN_USER))).target, /auth_error/);
  });

  it('hands the Owner role over in one push, leaving only its new holder', async () => {
    const bo = await pushUser('bo@northwind.test', 'oid-bo');
    await members(owners, 'add', [adaRecord]);
    const replaced = await toEntra('PUT', `/Groups/${owners}`, { displayName: 'Owners', externalId: 'grp-owners', members: [{ value: bo.recordId }] });
    assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
    assert.deepEqual(roles(bo.userId), ['owner@org']);
    assert.deepEqual(roles(ADMIN_USER), []);
  });

  it('signs the last Owner in for the first time once their groups give no role', async () => {
    const bo = [...harness.runtime.service.model().identity.users.values()].find((user) => user.email === 'bo@northwind.test')!;
    assert.equal((await toEntra('PUT', `/Groups/${owners}`, { displayName: 'Owners', externalId: 'grp-owners', members: [] })).status, 200);
    assert.deepEqual(roles(bo.id), ['owner@org'], 'kept as the last active Owner');
    assert.equal((await signInThrough(harness, entra, 'entra', { sub: 'entra-pairwise-bo', email: 'bo@northwind.test', groups: [], extra: { oid: 'oid-bo' } })).target, '/');
  });
});

describe('SCIM group size', () => {
  it('takes a group of 5,000 members and refuses 5,001', () => {
    const group = (size: number) => ({ schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'], displayName: 'Everyone', members: Array.from({ length: size }, (_, index) => ({ value: `scu_${index}` })) });
    assert.equal(parseGroupResource(group(5_000)).members?.length, 5_000);
    assert.throws(() => parseGroupResource(group(5_001)), (error: unknown) => error instanceof ScimError && error.status === 400 && error.scimType === 'tooMany');
  });
});
