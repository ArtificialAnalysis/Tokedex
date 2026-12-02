import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'vitest';
import { Hono, type Context } from 'hono';
import { accessHarness, ADMIN_USER, MEMBER_USER, MASTER_AUTH, DEFAULT_WORKSPACE_ID, ORIGIN, signIn, type AccessHarness } from '../control-plane.fixtures.js';
import { STEP_UP_WINDOW_MS } from '../contract/index.js';
import { gateDecision } from '../control-gate.js';
import { withQualificationInferenceKey } from '../qualification-key.js';
import { errorCode, json, setPassword, signInWithPassword, pageOf, GOOD_PASSWORD, masterPage } from './identity.fixtures.js';
import { QUALIFICATION_DEVICE_HEADER } from './qualification-device.js';

async function setup() {
  return accessHarness({ customModels: [{ publicModelId: 'synthetic/device-model', upstreamModelId: 'synthetic-upstream', baseUrl: 'https://endpoint.example.test', protocol: 'openai.chat-completions', price: { free: true } }] });
}
function post(h: AccessHarness, path: string, body: unknown, headers: Record<string, string> = {}) {
  return h.request(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
}
async function begin(h: AccessHarness) {
  const secret = randomBytes(32).toString('base64url');
  const response = await post(h, '/control/v1/qualification-device/start', { secret });
  assert.equal(response.status, 200, await response.clone().text());
  const code = String((await json(response)).code);
  return { secret, code, headers: { [QUALIFICATION_DEVICE_HEADER]: `${code}.${secret}` } };
}
const approve = (h: AccessHarness, code: string, headers: Record<string, string>, consent = true) => post(h, '/auth/v1/qualification-device/approve', { code, consent }, headers);
const redeem = (h: AccessHarness, device: { code: string; secret: string }) => post(h, '/control/v1/qualification-device/redeem', device);
const progress = (h: AccessHarness, headers: Record<string, string>) => h.request('/control/compiled/custom-models', { headers });

test('device approval needs a fresh human, explicit consent and same-origin CSRF; keys never substitute', async () => {
  const h = await setup();
  try {
    const device = await begin(h);
    const admin = await signIn(h, ADMIN_USER);
    for (const headers of [{}, MASTER_AUTH, await signIn(h, null), await signIn(h, MEMBER_USER), { ...admin, origin: 'https://other.example.test' }, { ...admin, 'x-tokedex-csrf': 'wrong' }]) {
      assert.notEqual((await approve(h, device.code, headers)).status, 200);
    }
    assert.equal((await approve(h, device.code, admin, false)).status, 400);
    const stale = await signIn(h, ADMIN_USER, h.now - STEP_UP_WINDOW_MS - 1);
    const refused = await approve(h, device.code, stale);
    assert.equal(await errorCode(refused), 'reauthentication_required');
    assert.equal((await approve(h, device.code, admin)).status, 200);
    assert.equal((await approve(h, device.code, admin)).status, 401, 'approval cannot be overwritten');
    assert.equal((await progress(h, device.headers)).status, 401, 'approval alone is not redemption');
    assert.equal((await redeem(h, { ...device, secret: randomBytes(32).toString('base64url') })).status, 401);
    const results = await Promise.all([redeem(h, { code: device.code, secret: device.secret }), redeem(h, { code: device.code, secret: device.secret })]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 401]);
    assert.equal((await progress(h, device.headers)).status, 200);
    assert.equal((await redeem(h, { code: device.code, secret: device.secret })).status, 401);
    for (const headers of [{ ...device.headers, ...MASTER_AUTH }, { ...device.headers, cookie: admin.cookie! }, { ...device.headers, origin: admin.origin! }]) {
      assert.equal((await progress(h, headers)).status, 401, 'conflicting explicit credentials cannot fall back');
    }
    for (const path of ['/control/v1/me', '/control/v1/users', '/observability/v1/calls']) assert.equal((await h.request(path, { headers: device.headers })).status, 401);
    const records = await h.store.ephemeral.listByParent('qualification_device', 'approval', ADMIN_USER, new Date(h.now).toISOString(), 100);
    assert.doesNotMatch(JSON.stringify(records), new RegExp(device.secret));
    assert.equal(records.length, 1);
  } finally { await h.close(); }
});

test('approval binds the live same-human password session after rotation', async () => {
  const h = await setup();
  try {
    await setPassword(h, ADMIN_USER);
    let page = await signInWithPassword(h, h.plane.identity.user(ADMIN_USER)!.email);
    const original = (await h.plane.sessions.list(ADMIN_USER))[0]!;
    h.now += STEP_UP_WINDOW_MS + 1;
    const device = await begin(h);
    assert.equal(await errorCode(await approve(h, device.code, page)), 'reauthentication_required');
    const reauth = await post(h, '/auth/v1/password/reauth', { password: 'not-the-password' }, page);
    assert.notEqual(reauth.status, 200);
    page = await pageOf(await post(h, '/auth/v1/password/reauth', { password: GOOD_PASSWORD }, page));
    const live = (await h.plane.sessions.list(ADMIN_USER))[0]!;
    assert.notEqual(live.id, original.id);
    assert.equal((await approve(h, device.code, page)).status, 200);
    const stored = (await h.store.ephemeral.listByParent('qualification_device', 'approval', ADMIN_USER, new Date(h.now).toISOString(), 10))[0]!;
    assert.equal(stored.body.sessionId, live.id);
    assert.equal((await redeem(h, { code: device.code, secret: device.secret })).status, 200);
    assert.equal((await progress(h, device.headers)).status, 200);
    await h.plane.sessions.revoke(ADMIN_USER, live.id);
    assert.equal((await progress(h, device.headers)).status, 401);
  } finally { await h.close(); }
});

test('device deadline is fixed by approval and browser-session revocation ends it immediately', async () => {
  const h = await setup();
  try {
    const page = await signIn(h, ADMIN_USER);
    const session = (await h.plane.sessions.list(ADMIN_USER))[0]!;
    const device = await begin(h);
    assert.equal((await approve(h, device.code, page)).status, 200);
    assert.equal((await redeem(h, { code: device.code, secret: device.secret })).status, 200);
    h.now += STEP_UP_WINDOW_MS - 1;
    assert.equal((await progress(h, device.headers)).status, 200);
    await h.plane.sessions.restamp(session.id, h.now);
    h.now += 1;
    assert.equal((await progress(h, device.headers)).status, 401, 'restamping never extends a device deadline');
    const next = await begin(h);
    assert.equal((await approve(h, next.code, page)).status, 200);
    assert.equal((await redeem(h, { code: next.code, secret: next.secret })).status, 200);
    await h.plane.sessions.revoke(ADMIN_USER, session.id);
    assert.equal((await progress(h, next.headers)).status, 401);
  } finally { await h.close(); }
});

test('pending challenges expire and public device exchange refuses ambient or conflicting credentials', async () => {
  const h = await setup();
  try {
    const page = await signIn(h, ADMIN_USER);
    const device = await begin(h);
    for (const headers of [MASTER_AUTH, { cookie: page.cookie! }, { origin: page.origin! }, device.headers]) {
      assert.equal((await post(h, '/control/v1/qualification-device/start', { secret: device.secret }, headers)).status, 401);
      assert.equal((await post(h, '/control/v1/qualification-device/redeem', { code: device.code, secret: device.secret }, headers)).status, 401);
    }
    h.now += 5 * 60_000;
    assert.equal((await approve(h, device.code, page)).status, 401);
    assert.equal((await redeem(h, { code: device.code, secret: device.secret })).status, 401);
    assert.equal((await progress(h, device.headers)).status, 401);
  } finally { await h.close(); }
});

test('signing out all human sessions revokes redeemed qualification authority through the authentication epoch', async () => {
  const h = await setup();
  try {
    const page = await signIn(h, ADMIN_USER);
    const device = await begin(h);
    assert.equal((await approve(h, device.code, page)).status, 200);
    assert.equal((await redeem(h, { code: device.code, secret: device.secret })).status, 200);
    const signedOut = await h.request(`/control/v1/users/${ADMIN_USER}/sessions`, { method: 'DELETE', headers: page });
    assert.equal(signedOut.status, 200, await signedOut.clone().text());
    assert.equal((await progress(h, device.headers)).status, 401);
  } finally { await h.close(); }
});

test('concurrent human approvals have one winner and cannot replace its session binding', async () => {
  const h = await setup();
  try {
    const master = await masterPage(h);
    const promoted = await h.request(`/control/v1/users/${MEMBER_USER}/role-assignments`, { method: 'PUT', headers: master, body: JSON.stringify({ assignments: [{ role: 'admin' }] }) });
    assert.equal(promoted.status, 200, await promoted.clone().text());
    const users = [ADMIN_USER, MEMBER_USER];
    const pages = await Promise.all(users.map((id) => signIn(h, id)));
    const sessions = await Promise.all(users.map(async (id) => (await h.plane.sessions.list(id))[0]!));
    const device = await begin(h);
    const results = await Promise.all(pages.map((page) => approve(h, device.code, page)));
    assert.deepEqual(results.map((response) => response.status).sort(), [200, 401]);
    const winner = results.findIndex((response) => response.status === 200);
    const loser = 1 - winner;
    assert.equal((await redeem(h, { code: device.code, secret: device.secret })).status, 200);
    await h.plane.sessions.revoke(users[loser]!, sessions[loser]!.id);
    assert.equal((await progress(h, device.headers)).status, 200);
    await h.plane.sessions.revoke(users[winner]!, sessions[winner]!.id);
    assert.equal((await progress(h, device.headers)).status, 401);
  } finally { await h.close(); }
});

for (const change of ['rights-removed', 'disabled'] as const) test(`redeemed device cannot mint after its human is ${change}`, async () => {
  const h = await setup();
  try {
    const master = await masterPage(h);
    const page = await signIn(h, ADMIN_USER);
    const device = await begin(h);
    assert.equal((await approve(h, device.code, page)).status, 200);
    assert.equal((await redeem(h, { code: device.code, secret: device.secret })).status, 200);
    const changed = change === 'disabled'
      ? await post(h, `/control/v1/users/${ADMIN_USER}/disable`, {}, master)
      : await h.request(`/control/v1/users/${ADMIN_USER}/role-assignments`, { method: 'PUT', headers: master, body: JSON.stringify({ assignments: [{ role: 'member' }] }) });
    assert.equal(changed.status, 200, await changed.clone().text());
    const refused = await post(h, '/control/compiled/custom-models/synthetic%2Fdevice-model/qualification', { workspaceId: DEFAULT_WORKSPACE_ID, capUsd: '0.10', consent: true }, device.headers);
    assert.equal(refused.status, change === 'disabled' ? 401 : 403, await refused.clone().text());
    assert.equal([...h.runtime.service.model().records.values()].filter((key) => key.name === 'Custom model qualification').length, 0);
  } finally { await h.close(); }
});

for (const change of ['parent-revoked', 'device-expired'] as const) test(`queued qualification mint rechecks ${change} even when the access model is unchanged`, async () => {
  const h = await setup();
  let release: () => void = () => undefined;
  try {
    const page = await signIn(h, ADMIN_USER);
    const session = (await h.plane.sessions.list(ADMIN_USER))[0]!;
    const device = await begin(h);
    assert.equal((await approve(h, device.code, page)).status, 200);
    assert.equal((await redeem(h, { code: device.code, secret: device.secret })).status, 200);
    const root = new Hono();
    root.use('/control/*', h.plane.gate.middleware);
    let context!: Context;
    root.get('/control/compiled/custom-models', (c) => { context = c; return c.body(null, 204); });
    assert.equal((await root.request(`${ORIGIN}/control/compiled/custom-models`, { headers: device.headers })).status, 204);
    const service = h.runtime.service;
    const unchanged = service.model();
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    const held = service.serialiser.run(async () => { entered(); await barrier; });
    await inside;
    let checked!: () => void;
    const passed = new Promise<void>((resolve) => { checked = resolve; });
    let minted = false;
    const mint = withQualificationInferenceKey({ service, principal: gateDecision(context).principal,
      workspaceId: DEFAULT_WORKSPACE_ID, publicModelId: 'synthetic/device-model', protocol: 'openai.chat-completions',
      capUsd: '0.10', sessionIdleDeadline: h.now + STEP_UP_WINDOW_MS, now: () => h.now, signal: new AbortController().signal,
      stillAuthorized: async () => { const allowed = await h.plane.stillAuthorized(context); assert.equal(allowed, true); checked(); return allowed; },
      handler: () => { throw new Error('a refused mint cannot dispatch'); },
    }, async () => { minted = true; });
    const refused = assert.rejects(mint);
    await Promise.race([passed, mint.then(() => { throw new Error('mint unexpectedly completed before the barrier'); })]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    // Deletion precedes its serialized audit, which must wait for this barrier.
    const revocation = change === 'parent-revoked' ? h.plane.sessions.revoke(ADMIN_USER, session.id) : undefined;
    if (change === 'device-expired') h.now += STEP_UP_WINDOW_MS;
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (change === 'parent-revoked') assert.equal(await h.plane.sessions.inspect(session.id, service.model(), { settled: true }), undefined);
    assert.equal(service.model(), unchanged, 'ephemeral revocation and time do not publish an access model');
    release();
    await held;
    await revocation;
    await refused;
    assert.equal(minted, false);
    assert.equal([...service.model().records.values()].filter((key) => key.name === 'Custom model qualification').length, 0, 'not even a subsequently revoked key was minted');
  } finally { release(); await h.close(); }
});
