// The enterprise journey, scripted against the API as Northwind would drive
// it, with sign-in through an in-process OpenID provider standing in for
// Okta: each step asserts the outcome. Priya runs the platform, Tariq leads
// Support, Erin is finance (and so is an admin key from the finance preset),
// Grace leaves, Dan moves team, Bob changes a budget.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll as after, beforeAll as before, describe, it } from 'vitest';
import { PLANE_ENV, bearer, signIn, type AccessHarness } from '../control-plane.fixtures.js';
import { GOOD_PASSWORD, JSON_POST, masterPage, passwordLogin, setPassword } from '../identity/identity.fixtures.js';
import { startMockIdp, type MockIdentity, type MockIdp } from '../identity/oidc/mock-idp.fixtures.js';
import {
  BOB,
  ERIN,
  GRACE,
  otherModel,
  PRIYA,
  servedModel,
  TARIQ,
  api,
  as,
  infer,
  master,
  mint,
  ok,
  priceEveryCall,
  refusal,
  reviewThenApply,
  setUpNorthwind,
  workspacesHarness,
  type Api,
  type Body,
  type Northwind,
} from './workspaces.fixtures.js';


const PROVIDER = 'okta';

interface Trip {
  readonly target: string;
  readonly session: string | undefined;
}

function hopTarget(html: string): string {
  const match = /content="0;url=([^"]*)"/.exec(html);
  return (match?.[1] ?? '').replace(/&#(\d+);/g, (_all, code: string) => String.fromCharCode(Number(code)));
}

/** One round trip through the provider: start, the provider's redirect, the callback. */
async function roundTrip(harness: AccessHarness, idp: MockIdp, identity: MockIdentity, options: { readonly intent?: string; readonly headers?: Record<string, string> } = {}): Promise<Trip> {
  const started = await harness.request(`/auth/v1/oidc/${PROVIDER}/start`, { method: 'POST', headers: options.headers ?? JSON_POST, body: JSON.stringify({ intent: options.intent ?? 'login', returnTo: '/workspaces/' }) });
  assert.equal(started.status, 200, await started.clone().text());
  const txCookie = started.headers.get('set-cookie')!.split(';')[0]!;
  const redirect = new URL(idp.authorize(String(((await started.json()) as Body)['authorizeUrl']), identity));
  const cookie = [txCookie, options.headers?.['cookie']].filter((value) => value !== undefined).join('; ');
  const callback = await harness.request(`${redirect.pathname}${redirect.search}`, { headers: { cookie } });
  const session = callback.headers.getSetCookie().find((value) => value.startsWith('tokedex_s_'))?.split(';')[0];
  return { target: hopTarget(await callback.text()), session };
}

/** A page for the session a sign-in set. */
async function pageFor(harness: AccessHarness, sessionCookie: string): Promise<Api> {
  const session = (await (await harness.request('/auth/v1/session', { headers: { cookie: sessionCookie } })).json()) as Body;
  return api(harness, { cookie: sessionCookie, 'x-tokedex-csrf': String(session['csrfToken']), ...JSON_POST });
}

function userByEmail(harness: AccessHarness, email: string) {
  return [...harness.runtime.service.model().identity.users.values()].find((user) => user.email === email && user.status !== 'deprovisioned');
}

function rolesOf(harness: AccessHarness, userId: string): readonly string[] {
  return (harness.runtime.service.model().identity.assignments.get(userId) ?? []).map((assignment) => `${assignment.role}${assignment.scope.workspaceId === undefined ? '' : `@${assignment.scope.workspaceId}`}:${assignment.source}`).sort();
}

describe('enterprise journey (workspaces)', () => {
  let harness: AccessHarness;
  let idp: MockIdp;
  let dir: string;
  let nw: Northwind;
  let tariq: Api;
  const served = servedModel().model;
  const engineers: { readonly email: string; readonly userId: string; readonly key: { readonly id: string; readonly token: string } }[] = [];

  before(async () => {
    idp = await startMockIdp();
    dir = mkdtempSync(join(tmpdir(), 'aa-ws-oidc-'));
    const file = join(dir, 'providers.json');
    writeFileSync(file, JSON.stringify({
      providers: [{
        id: PROVIDER,
        displayName: 'Okta',
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecretEnv: 'TOKEDEX_OIDC_OKTA_SECRET',
        allowInsecureHttp: true,
        jit: true,
        allowedEmailDomains: ['northwind.test'],
        roleMapping: { sync: 'on_login', allowSuperRole: false, orgRoles: { admin: ['nw-platform'], viewer: ['nw-finance'] } },
      }],
    }));
    harness = await workspacesHarness({ planeEnv: { ...PLANE_ENV, TOKEDEX_OIDC_PROVIDERS_FILE: file, TOKEDEX_OIDC_OKTA_SECRET: idp.clientSecret } });
    // The provider's tokens carry real times; the harness clock follows them.
    harness.now = Date.now();
    nw = await setUpNorthwind(harness);
    tariq = await as(harness, TARIQ);
    await priceEveryCall(harness);
  });

  after(async () => {
    await harness.close();
    await idp.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('connect the provider, bind groups to workspace roles, and prove the mapping before anyone signs in', async () => {
    const priya = api(harness, await signIn(harness, PRIYA));
    const bindings = { bindings: [{ providerId: PROVIDER, group: 'team-search', role: 'developer' }, { providerId: PROVIDER, group: 'search-leads', role: 'admin' }] };
    const { review } = await reviewThenApply((query, extra) => priya.put(`/control/v1/workspaces/${nw.search}/idp-bindings${query}`, { ...bindings, ...extra }));
    assert.equal((review['widening'] as Body[]).length, 2, 'binding groups is reviewed as widening access');
    await reviewThenApply((query, extra) => priya.put(`/control/v1/workspaces/${nw.support}/idp-bindings${query}`, { bindings: [{ providerId: PROVIDER, group: 'team-support', role: 'developer' }], ...extra }));
    await reviewThenApply((query, extra) => priya.put(`/control/v1/workspaces/${nw.search}/guardrail${query}`, { guardrail: { maxKeyLifetimeDays: 90 }, ...extra }));

    const users = harness.runtime.service.model().identity.users.size;
    // A test result is its own session's to read.
    const inspector = await signIn(harness, PRIYA);
    const trip = await roundTrip(harness, idp, { sub: 'probe-1', email: 'probe@northwind.test', groups: ['team-search'] }, { intent: 'test', headers: inspector });
    const resultId = trip.target.slice(trip.target.indexOf('#sso_test=') + '#sso_test='.length);
    const result = await ok(await api(harness, inspector).get(`/control/v1/sso-providers/test-results/${resultId}`));
    assert.equal(result['outcome'], 'creates_user');
    assert.deepEqual((result['assignments'] as Body[]).map((entry) => [entry['role'], (entry['scope'] as Body)['workspaceId'] ?? null]), [['member', null], ['workspace_developer', nw.search]], 'would join Search as Developer');
    assert.equal(harness.runtime.service.model().identity.users.size, users, 'and nobody was created');
    const nothing = await roundTrip(harness, idp, { sub: 'probe-2', email: 'probe2@northwind.test', groups: ['sales'] }, { intent: 'test', headers: inspector });
    const refused = await ok(await api(harness, inspector).get(`/control/v1/sso-providers/test-results/${nothing.target.slice(nothing.target.indexOf('#sso_test=') + 10)}`));
    assert.equal(refused['outcome'], 'sso_no_role', 'a group nothing maps is refused');
  });

  it('50 engineers each get a working, policy-compliant key with no per-person admin action', async () => {
    const before = (await harness.journal()).filter((record) => record['eventType'] === 'control.change.requested').length;
    for (let index = 0; index < 50; index += 1) {
      const email = `engineer${index}@northwind.test`;
      const trip = await roundTrip(harness, idp, { sub: `eng-${index}`, email, name: `Engineer ${index}`, groups: ['team-search'] });
      assert.ok(trip.session !== undefined, `engineer ${index} signed in`);
      const page = await pageFor(harness, trip.session);
      const userId = String((await ok(await page.get('/control/v1/me')))['id']);
      assert.deepEqual(rolesOf(harness, userId), ['member:idp', `workspace_developer@${nw.search}:idp`]);
      const minted = await ok(await page.post('/control/v1/inference-keys', { name: 'claude-code', allowedModels: null, owner: { kind: 'personal', userId, workspaceId: nw.search }, expiresIn: 'never', extension: { templateId: 'coding-agent' } }), 201);
      assert.deepEqual((minted['adjustments'] as Body[]).map((entry) => entry['field']), ['expiresAt'], 'clamped to Search\'s 90 days');
      engineers.push({ email, userId, key: { id: String(minted['id']), token: String(minted['token']) } });
      assert.equal((await infer(harness, String(minted['token']), served)).status, 200);
    }
    const journal = (await harness.journal()).filter((record) => record['eventType'] === 'control.change.requested').slice(before);
    const byPeople = journal.filter((record) => (record['actor'] as Body)['kind'] !== 'system' && (record['data'] as Body)['action'] !== 'inference_key.create');
    assert.equal(byPeople.length, 0, 'zero admin actions: provisioning was the provider\'s');
  });

  it('offboard Grace: her personal keys stop at once, her automation keeps working until handled, and the plan is reviewed', async () => {
    const priya = api(harness, await signIn(harness, PRIYA));
    await ok(await priya.put(`/control/v1/users/${GRACE}/role-assignments`, { assignments: [{ role: 'member' }, { role: 'workspace_developer', scope: { workspaceId: nw.search } }, { role: 'workspace_admin', scope: { workspaceId: nw.support } }] }));
    const grace = api(harness, await signIn(harness, GRACE));
    const personal = [0, 1, 2].map(async (index) => mint(grace, { name: `grace-${index}`, owner: { kind: 'personal', userId: GRACE, workspaceId: nw.search } }));
    const [kept, dropped, spare] = await Promise.all(personal);
    const pat = await ok(await grace.post('/control/v1/management-keys', { personal: true, name: 'grace-cli', grants: [{ permissions: ['workspaces.read'], scope: { workspaceIds: [nw.search] } }], expiresIn: '30d' }), 201);
    const supportCi = await ok(await grace.post('/control/v1/management-keys', { name: 'support-ci', preset: 'workspace-key-manager', scope: { workspaceIds: [nw.support] }, owner: { kind: 'service', workspaceId: nw.support } }), 201);
    // Re-secreted through itself: she presented its old secret, so she was shown the new one.
    const supportAdmin = await ok(await grace.post('/control/v1/management-keys', { name: 'support-admin', preset: 'workspace-admin', scope: { workspaceIds: [nw.support] }, owner: { kind: 'service', workspaceId: nw.support } }), 201);
    const supportAdminId = String(supportAdmin['id']);
    const selfRotated = api(harness, bearer(String((await ok(await api(harness, bearer(String(supportAdmin['token']))).post(`/control/v1/management-keys/${supportAdminId}/rotate`, { grace: 'now' }), 201))['token'])));
    const supportBot = await mint(grace, { name: 'support-bot', owner: { kind: 'service', workspaceId: nw.support } });
    const searchProd = await mint(priya, { name: 'search-prod', owner: { kind: 'service', workspaceId: nw.search } });

    // Disable first: reversible, and her personal keys are suspended by projection alone.
    await ok(await priya.post(`/control/v1/users/${GRACE}/disable`, {}));
    assert.equal((await infer(harness, kept!.token, served)).status, 403);
    assert.equal((await api(harness, bearer(String(pat['token']))).get('/control/v1/me')).status, 401);
    assert.equal((await infer(harness, supportBot.token, served)).status, 200, 'a workspace key keeps serving');
    assert.equal((await api(harness, bearer(String(supportCi['token']))).get('/control/v1/me')).status, 401, 'a management key whose secret she holds stops with her');
    assert.equal((await selfRotated.get('/control/v1/me')).status, 401, 'one she re-secreted through itself too');
    assert.equal((await selfRotated.post('/control/v1/inference-keys', { name: 'after-disable', allowedModels: null, owner: { kind: 'service', workspaceId: nw.support } })).status, 401, 'so it mints nothing for her');

    const plan = await ok(await priya.get(`/control/v1/users/${GRACE}/offboarding`));
    assert.deepEqual((plan['transferTargets'] as Body[]).map((target) => target['owner']), [{ kind: 'service', userId: null, workspaceId: nw.search }]);
    assert.deepEqual((plan['roles'] as Body[]).filter((role) => role['workspaceName'] === 'Support').map((role) => [role['role'], role['source']]), [['admin', 'manual']]);
    const notes = (plan['notes'] as string[]).join(' · ');
    assert.match(notes, /3 personal keys in Search/);
    assert.match(notes, /Admin of Support \(manual\)/);
    for (const name of ['support-ci', 'support-admin']) {
      assert.ok((plan['notes'] as string[]).includes(`Automation key ${name}, owned by Support: they hold its secret, so it stops when they leave; rotate it to keep it working, or revoke it`), notes);
    }
    assert.deepEqual((plan['automationKeys'] as Body[]).map((row) => row['keyId']).sort(), [String(supportCi['id']), supportAdminId, supportBot.id].sort());
    const adminRow = (plan['automationKeys'] as Body[]).find((row) => row['keyId'] === supportAdminId);
    assert.deepEqual([adminRow?.['holdsSecret'], adminRow?.['actions']], [true, ['rotate', 'revoke']], 'she holds its secret, so it is never offered keep');
    const keepRefused = await refusal(await priya.post(`/control/v1/users/${GRACE}/deprovision`, { planDigest: plan['planDigest'], keys: { [supportAdminId]: { action: 'keep' } } }));
    assert.deepEqual([keepRefused.status, keepRefused.code], [400, 'validation_failed']);
    const done = await ok(await priya.post(`/control/v1/users/${GRACE}/deprovision`, {
      planDigest: plan['planDigest'],
      keys: {
        [kept!.id]: { action: 'transfer', to: { kind: 'service', workspaceId: nw.search }, grace: '24h' },
        [String(supportCi['id'])]: { action: 'rotate', grace: 'now' },
        [supportBot.id]: { action: 'keep' },
      },
    }));
    assert.equal(done['status'], 'deprovisioned');
    const handedOver = String((done['revealed'] as Body[]).find((entry) => entry['keyId'] === supportAdminId)?.['token']);
    assert.deepEqual([(await selfRotated.get('/control/v1/me')).status, (await api(harness, bearer(handedOver)).get('/control/v1/me')).status], [401, 200], 'left to its default, it is rotated to whoever offboards her');
    const newSecret = String((done['revealed'] as Body[]).find((entry) => entry['keyId'] === kept!.id)?.['token']);
    assert.equal((await infer(harness, kept!.token, served)).status, 200, 'the moved key\'s old secret works through its grace');
    assert.equal((await infer(harness, newSecret, served)).status, 200);
    assert.equal(harness.runtime.service.model().records.get(kept!.id)?.owner.kind, 'service', 'and it is a Search workspace key now, same id');
    for (const gone of [dropped!, spare!]) assert.equal((await infer(harness, gone.token, served)).status, 401);
    assert.equal((await infer(harness, searchProd.token, served)).status, 200);
    assert.equal((await infer(harness, supportBot.token, served)).status, 200, 'kept, as the plan chose');
  });

  it('delegate Support to Tariq: people, keys and local rules there, nothing elsewhere', async () => {
    const key = await mint(tariq, { name: 'support-app', owner: { kind: 'service', workspaceId: nw.support } });
    assert.equal((await infer(harness, key.token, served)).status, 200);
    assert.equal((await tariq.get(`/control/v1/workspaces/${nw.search}`)).status, 404);
    assert.equal((await tariq.put(`/control/v1/workspaces/${nw.support}/guardrail`, { guardrail: {} })).status, 403, 'the guardrail is the org\'s');
    const detail = await ok(await tariq.get(`/control/v1/workspaces/${nw.support}`));
    assert.deepEqual([(detail['access'] as Body)['manage'], (detail['access'] as Body)['editRules']], [false, true]);
    const { applied } = await reviewThenApply((query, extra) => tariq.put(`/control/v1/workspaces/${nw.support}/rules${query}`, { rules: { keyRpmMax: 600 }, ...extra }));
    assert.deepEqual((((applied['workspace'] as Body)['effective'] as Body)['keyRpmMax']), { value: 600, source: 'rules' }, 'the local tightening is Support\'s own');
    await ok(await tariq.post('/control/v1/invites', { target: { workspaceId: nw.support, role: 'developer' } }), 201);
  });

  /** The org's report by workspace, its rows adding up to its total; Support has spent three $2 calls by now. */
  async function reconciledReport(reader: Api): Promise<void> {
    const report = await ok(await reader.get('/control/v1/workspaces/spend-report'));
    assert.equal(report['groupBy'], 'workspace');
    const rows = report['data'] as Body[];
    const nanos = (amount: unknown) => Math.round(Number(amount) * 1e6);
    assert.equal(rows.reduce((total, row) => total + nanos(row['costUsd']), 0), nanos((report['total'] as Body)['costUsd']), 'the rows and the other row add up to the total');
    assert.ok(nanos((report['total'] as Body)['costUsd']) > 0);
    const support = rows.find((row) => row['workspaceId'] === nw.support);
    assert.deepEqual([support?.['name'], support?.['costUsd'], support?.['calls']], ['Support', '6.000000', 3]);
  }

  it('finance reads the spend report, and is refused workspace, policy and service-key writes', async () => {
    const erin = await as(harness, ERIN);
    await reconciledReport(erin);
    for (const write of [
      () => erin.post('/control/v1/workspaces', { name: 'Nope' }),
      () => erin.put('/control/v1/policy', { policy: {} }),
      () => erin.post('/control/v1/inference-keys', { name: 'x', allowedModels: null, owner: { kind: 'service', workspaceId: nw.search } }),
      () => erin.post(`/control/v1/workspaces/${nw.search}/pause`, {}),
    ]) assert.equal((await write()).status, 403);
  });

  it('an admin key from the finance preset reads the workspaces and their spend report, and writes nothing', async () => {
    const minted = await ok(await master(harness).post('/control/v1/management-keys', { name: 'finance-export', preset: 'finance' }), 201);
    const finance = api(harness, bearer(String(minted['token'])));
    await reconciledReport(finance);
    const listed = (await ok(await finance.get('/control/v1/workspaces')))['data'] as Body[];
    assert.ok(listed.some((entry) => entry['id'] === nw.support), 'the Workspaces page, where the Spend tab lives');
    assert.equal((await finance.post('/control/v1/workspaces', { name: 'Nope' })).status, 403);
    assert.equal((await finance.put(`/control/v1/workspaces/${nw.support}/rules`, { rules: {} })).status, 403);
  });

  it('a 90-day maximum lifetime and a cheap-model Sandbox, with what happens to existing keys reported', async () => {
    const priya = api(harness, await signIn(harness, PRIYA));
    const forever = await mint(priya, { name: 'legacy-forever', owner: { kind: 'service', workspaceId: nw.support } });
    const preview = (await ok(await priya.put('/control/v1/policy?dryRun=true', { policy: { maxKeyLifetimeDays: 90 } })))['review'] as Body;
    assert.ok((preview['newlyNonCompliant'] as string[]).includes(forever.id), 'a key that never expires is flagged');
    assert.equal(preview['requiresAcknowledgment'], true);
    await ok(await priya.put('/control/v1/policy', { policy: { maxKeyLifetimeDays: 90 }, acknowledge: preview['digest'] }));
    assert.equal(harness.runtime.service.model().records.get(forever.id)?.expiresAt, null, 'flagged keys keep working unless the remediation is chosen');
    assert.equal((await infer(harness, forever.token, served)).status, 200);
    const clamped = await mint(priya, { name: 'new-forever', owner: { kind: 'service', workspaceId: nw.support }, expiresIn: 'never' });
    assert.deepEqual((clamped.body['adjustments'] as Body[]).map((entry) => [entry['field'], entry['from']]), [['expiresAt', null]]);
    // The Sandbox, narrowed as a policy file: plan, review, apply.
    const sandboxKey = await mint(priya, { name: 'sandbox-app', owner: { kind: 'service', workspaceId: nw.sandbox } });
    assert.equal((await infer(harness, sandboxKey.token, otherModel())).status, 200);
    const exported = await (await priya.get('/control/v1/policy/export')).text();
    const document = exported.replace(/(slug: sandbox\n(?:.*\n)*?\s+guardrail: )\{\}/, `$1{ models: [${served}] }`);
    const planned = await ok(await priya.post('/control/v1/policy/plan', { document }));
    const review = planned['review'] as Body;
    assert.deepEqual((review['keysLosingModels'] as Body[]).map((entry) => entry['keyId']), [sandboxKey.id], 'the plan names the key that loses a model');
    await ok(await priya.post('/control/v1/policy/apply', { document, acknowledge: review['digest'] }));
    assert.equal((await infer(harness, sandboxKey.token, otherModel())).status, 403);
    assert.equal((await infer(harness, sandboxKey.token, served)).status, 200);
    // And the remediation, chosen this time: flagged keys are shortened to fit.
    const remediate = (await ok(await priya.put('/control/v1/policy?dryRun=true', { policy: { maxKeyLifetimeDays: 90 }, remediation: { clampExpiryDays: 7 } })))['review'] as Body;
    assert.ok((remediate['remediationEffects'] as Body[]).some((entry) => entry['keyId'] === forever.id));
    await ok(await priya.put('/control/v1/policy', { policy: { maxKeyLifetimeDays: 90 }, remediation: { clampExpiryDays: 7 }, acknowledge: remediate['digest'] }));
    assert.notEqual(harness.runtime.service.model().records.get(forever.id)?.expiresAt, null);
  });

  it('"who changed support-bot\'s budget?" is answered by the audit log', async () => {
    const priya = api(harness, await signIn(harness, PRIYA));
    const bot = await mint(priya, { name: 'support-bot-2', owner: { kind: 'service', workspaceId: nw.support } });
    const created = await ok(await priya.post('/control/v1/budgets', { target: { kind: 'key', id: bot.id }, window: 'month', limit: '300.00' }), 201);
    const bob = await as(harness, BOB);
    await ok(await bob.patch(`/control/v1/budgets/${String(created['id'])}`, { limit: '250.00' }));
    const events = await ok(await priya.get(`/control/v1/events?resourceId=${String(created['id'])}`));
    const updates = (events['data'] as Body[]).filter((event) => (event['data'] as Body)['action'] === 'budget.update');
    assert.ok(updates.length > 0);
    assert.deepEqual([(updates[0]!['actor'] as Body)['kind'], (updates[0]!['actor'] as Body)['id'], (updates[0]!['actor'] as Body)['authMethod']], ['user', BOB, 'session']);
  });

  it('least-privilege automation for Support, from curl', async () => {
    const minted = await ok(await tariq.post('/control/v1/management-keys', { name: 'support-automation', preset: 'workspace-key-manager', scope: { workspaceIds: [nw.support] }, owner: { kind: 'service', workspaceId: nw.support }, expiresIn: '90d' }), 201);
    const curl = api(harness, bearer(String(minted['token'])));
    const inSupport = await curl.post('/control/v1/inference-keys', { name: 'ci-job', allowedModels: null, owner: { kind: 'service', workspaceId: nw.support } });
    assert.equal(inSupport.status, 201);
    assert.equal((await curl.post('/control/v1/inference-keys', { name: 'ci-job', allowedModels: null, owner: { kind: 'service', workspaceId: nw.search } })).status, 403);
    assert.equal((await curl.get(`/control/v1/inference-keys/${engineers[0]!.key.id}`)).status, 404, 'a Search key is not there');
    assert.equal((await curl.get('/control/v1/policy')).status, 403);
    assert.equal((await curl.post('/control/v1/management-keys', { name: 'wider', preset: 'workspace-admin', scope: { workspaceIds: [nw.support] }, owner: { kind: 'service', workspaceId: nw.support } })).status, 403);
  });

  it('recover a lost admin credential through the master key, break-glass', async () => {
    const lost = String(((await ok(await tariq.get('/control/v1/management-keys')))['data'] as Body[]).find((key) => key['name'] === 'support-automation')?.['id']);
    await setPassword(harness, TARIQ, GOOD_PASSWORD);
    const master = api(harness, await masterPage(harness));
    const link = await ok(await master.post(`/control/v1/users/${TARIQ}/password-reset`, {}), 201);
    const url = String(link['url']);
    const token = url.slice(url.indexOf('#reset=') + '#reset='.length);
    const completed = await harness.request('/auth/v1/reset/complete', { method: 'POST', headers: JSON_POST, body: JSON.stringify({ token, password: 'a recovered support passphrase' }) });
    assert.equal(completed.status, 200, await completed.clone().text());
    assert.equal((await passwordLogin(harness, 'tariq@example.test', 'a recovered support passphrase')).status, 200);
    // A reset ends every session Tariq had.
    assert.equal((await tariq.get('/control/v1/me')).status, 401);
    tariq = api(harness, await signIn(harness, TARIQ));
    // A lost automation key: its workspace admin revokes it by id.
    const revoked = await ok(await tariq.post(`/control/v1/management-keys/${lost}/revoke`, {}));
    assert.equal(revoked['status'], 'revoked');
  });

  it('every key says who authorized it and under which rule', async () => {
    const engineer = engineers[0]!;
    const priya = api(harness, await signIn(harness, PRIYA));
    const provenance = await ok(await priya.get(`/control/v1/workspaces/${nw.search}/keys/${engineer.key.id}/provenance`));
    assert.deepEqual(provenance['createdBy'], { kind: 'user', id: engineer.userId, name: 'Engineer 0' });
    assert.equal(provenance['authority'], 'workspace_developer', 'minted by a Search developer, as their own');
    assert.deepEqual(provenance['template'], { id: 'tpl_00000000000000000000000001', slug: 'coding-agent', name: 'Coding agent' });
    const minted = provenance['rulesRevision'] as Body;
    assert.equal(minted['org'], 0);
    assert.ok((minted['workspace'] as number) >= 1, 'under Search\'s guardrail revision at the time');
    assert.equal(provenance['policyChangedSince'], true, 'the org has changed its policy since, with the 90-day lifetime');
    // Out of reach, or in another workspace, it is not there.
    assert.equal((await tariq.get(`/control/v1/workspaces/${nw.support}/keys/${engineer.key.id}/provenance`)).status, 404);
    assert.equal((await tariq.get(`/control/v1/workspaces/${nw.search}/keys/${engineer.key.id}/provenance`)).status, 404);
  });

  it('Dan moves from the engineering group to Support in the provider; one sign-in later his Search keys stop and Support\'s role is his', async () => {
    const trip = await roundTrip(harness, idp, { sub: 'dan-sso', email: 'dan@northwind.test', name: 'Dan SSO', groups: ['team-search'] });
    const dan = await pageFor(harness, trip.session!);
    const danId = userByEmail(harness, 'dan@northwind.test')!.id;
    const key = await mint(dan, { name: 'dan-laptop', owner: { kind: 'personal', userId: danId, workspaceId: nw.search } });
    // Prediction: nothing changes until he signs in again (no SCIM)...
    assert.equal((await infer(harness, key.token, served)).status, 200);
    // ...and then the provider's groups are all that count.
    const moved = await roundTrip(harness, idp, { sub: 'dan-sso', email: 'dan@northwind.test', name: 'Dan SSO', groups: ['team-support'] });
    assert.ok(moved.session !== undefined, 'he still signs in: Support binds his new group');
    assert.deepEqual(rolesOf(harness, danId), ['member:idp', `workspace_developer@${nw.support}:idp`]);
    const refused = await infer(harness, key.token, served);
    assert.deepEqual([refused.status, (refused.body['error'] as Body)['code']], [403, 'key_suspended'], 'his Search key stops');
    const now = await pageFor(harness, moved.session!);
    assert.equal((await now.get(`/control/v1/workspaces/${nw.search}`)).status, 404, 'Search is gone from his reach');
    // Leaving every mapped group refuses the sign-in, after withdrawing what the provider gave.
    const left = await roundTrip(harness, idp, { sub: 'dan-sso', email: 'dan@northwind.test', groups: ['alumni'] });
    assert.equal(left.target, '/#auth_error=sso_no_role');
    assert.deepEqual(rolesOf(harness, danId), [], 'the withdrawal was committed before the refusal');
  });
});
