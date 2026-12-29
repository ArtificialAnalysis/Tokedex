import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { onTestFinished, test } from 'vitest';
import type { AccessStore } from '@tokedex/ports';
import {
  DEFAULT_WORKSPACE_ID, MASTER_AUTH, MEMBER_USER, ORIGIN, PLANE_ENV, PROJECT_VIEWER, PROJECT_WORKSPACE, T0,
  accessHarness, bearer, chunkedPost, mintManagementKey, seedIdentity, signIn, workspaceEntity,
} from './control-plane.fixtures.js';
import { STEP_UP_WINDOW_MS } from './contract/index.js';
import { AUTH_MAX_BODY_BYTES } from './identity/auth-routes.js';
import { GOOD_PASSWORD, JSON_POST, errorCode, json, pageOf, passwordLogin, setPassword } from './identity/identity.fixtures.js';
import { defaultWorkspace, serializeWorkspace } from './workspaces/model.js';

const dashboardAssets = { html: '<!doctype html><title>Synthetic HTTP contract fixture</title>' };

function keys(value: object, expected: string[]): void {
  assert.deepEqual(Object.keys(value).sort(), [...expected].sort());
}

function authHeaders(response: Response): void {
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('vary'), 'Cookie');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('content-type'), 'application/json');
}

test('public HTTP pilot: me retains principal branches, optional fields and wire dates', async () => {
  const harness = await accessHarness({ dashboardAssets });
  onTestFinished(() => harness.close());
  const management = await mintManagementKey(harness, [{ permissions: ['status.read'], scope: {} }]);
  const person = await signIn(harness, MEMBER_USER);
  for (const { headers, expected, extra } of [
    // A key reports when it ends; a session reports its own expiry elsewhere.
    { headers: MASTER_AUTH, expected: { kind: 'master', id: null, name: 'Master key', breakGlass: true, via: 'bearer' }, extra: ['expiresAt'] },
    { headers: bearer(management.token), expected: { kind: 'management_key', id: management.keyId, name: 'ops', breakGlass: false, via: 'bearer' }, extra: ['expiresAt'] },
    { headers: person, expected: { kind: 'user', id: MEMBER_USER, name: 'Mo', breakGlass: false, via: 'session' }, extra: ['csrfToken', 'stepUpUntil', 'selfServe'] },
  ]) {
    const response = await harness.request('/control/v1/me', { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await json(response);
    keys(body, ['object', 'kind', 'id', 'name', 'breakGlass', 'via', 'grants', 'permissions', 'installPermissions', ...extra]);
    const { object, kind, id, name, breakGlass, via } = body;
    assert.deepEqual({ object, kind, id, name, breakGlass, via }, { object: 'principal', ...expected });
    assert.ok(Array.isArray(body.permissions));
    assert.deepEqual(body.permissions, [...body.permissions].sort());
    assert.ok(Array.isArray(body.installPermissions));
    assert.ok(body.installPermissions.every((permission: unknown) => (body.permissions as unknown[]).includes(permission)));
    if (expected.via === 'bearer') assert.equal(body.expiresAt, null, 'neither the master key nor this admin key expires');
    if (expected.kind === 'master') assert.equal(body.grants, null);
    else assert.ok(Array.isArray(body.grants));
    if (expected.kind === 'user') {
      assert.equal(body.csrfToken, person['x-tokedex-csrf']);
      assert.equal(body.stepUpUntil, new Date(T0 + STEP_UP_WINDOW_MS).toISOString());
      assert.ok(body.selfServe === 'none' || body.selfServe === 'direct');
    }
  }
  assert.equal(harness.upstream.calls, 0);
});

test('public HTTP pilot: catalogue models keep their exact projected fields behind the gate', async () => {
  const harness = await accessHarness({ dashboardAssets });
  onTestFinished(() => harness.close());
  const response = await harness.request('/control/v1/catalogue/models', { headers: MASTER_AUTH });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await json(response);
  keys(body, ['object', 'data']);
  assert.equal(body.object, 'list');
  assert.ok(Array.isArray(body.data) && body.data.length > 0);
  for (const model of body.data as Record<string, unknown>[]) {
    assert.equal(model.object, 'catalogue_model');
    assert.equal(typeof model.id, 'string');
    assert.ok(model.kind === 'group' || model.kind === 'model-group' || model.kind === 'custom');
    assert.ok(Array.isArray(model.clientDialects));
    assert.ok(model.clientDialects.every((dialect: unknown) => typeof dialect === 'string'));
    const expectsCodexSearch = model.kind !== 'custom' && model.clientDialects.includes('openai.responses');
    keys(model, [
      'object', 'id', 'clientDialects', 'kind',
      ...(model.kind === 'custom' ? [] : ['clientProfiles']),
      ...(expectsCodexSearch ? ['codexSearch'] : []),
    ]);
    if (expectsCodexSearch) {
      assert.ok(typeof model.codexSearch === 'string');
      assert.ok(['native', 'translated', 'cached', 'cached-translated', 'disabled', 'incompatible'].includes(model.codexSearch));
    }
    if (model.kind !== 'custom') {
      const profiles = model.clientProfiles as Record<string, Record<string, unknown>>;
      keys(profiles, model.clientDialects);
      for (const profile of Object.values(profiles)) {
        keys(profile, ['providerDialectIds', 'reasoningEfforts', 'reasoningModes', 'fidelityModes', ...['inputModalities', 'reasoningSummaries', 'functionTools', 'toolNamespaceModes', 'toolSearch', 'supportsScopedChatCaching', 'contextWindowTokens', 'maxOutputTokens'].filter((key) => profile[key] !== undefined)]);
        assert.ok(Array.isArray(profile.providerDialectIds));
        assert.ok(profile.providerDialectIds.every((protocol: unknown) => typeof protocol === 'string'));
        if (profile.inputModalities !== undefined) {
          assert.ok(Array.isArray(profile.inputModalities) && profile.inputModalities.length > 0);
          assert.ok(profile.inputModalities.every((kind: unknown) => kind === 'image' || kind === 'file'));
        }
        assert.ok(Array.isArray(profile.reasoningEfforts));
        assert.ok(profile.reasoningEfforts.every((effort: unknown) => typeof effort === 'string'));
        assert.ok(Array.isArray(profile.reasoningModes));
        assert.ok(profile.reasoningModes.every((mode: unknown) => typeof mode === 'string'));
        if (profile.reasoningSummaries !== undefined) {
          assert.ok(Array.isArray(profile.reasoningSummaries));
          assert.ok(profile.reasoningSummaries.every((summary: unknown) => typeof summary === 'string'));
        }
        assert.ok(Array.isArray(profile.fidelityModes));
        assert.ok(profile.fidelityModes.every((mode: unknown) => mode === 'strict' || mode === 'best_effort'));
        if (profile.supportsScopedChatCaching !== undefined) assert.equal(profile.supportsScopedChatCaching, true);
        if (profile.functionTools !== undefined) assert.equal(profile.functionTools, false);
        if (profile.toolSearch !== undefined) assert.equal(profile.toolSearch, true);
        if (profile.toolNamespaceModes !== undefined) {
          assert.ok(Array.isArray(profile.toolNamespaceModes) && profile.toolNamespaceModes.length > 0);
          assert.ok(profile.toolNamespaceModes.every((mode: unknown) => (profile.fidelityModes as unknown[]).includes(mode)));
        }
      }
    }
  }
  assert.equal((await harness.request('/control/v1/catalogue/models')).status, 401);
  assert.equal(harness.upstream.calls, 0);
});

test('public HTTP pilot: session GET uses its cookie alone and retains the session wire shape', async () => {
  const harness = await accessHarness({ dashboardAssets });
  onTestFinished(() => harness.close());
  const page = await signIn(harness, MEMBER_USER);
  const response = await harness.request('/auth/v1/session', { headers: page });
  assert.equal(response.status, 200);
  authHeaders(response);
  const body = await json(response);
  keys(body, ['object', 'principal', 'session', 'csrfToken']);
  assert.equal(body.object, 'session');
  assert.equal(body.csrfToken, page['x-tokedex-csrf']);
  assert.deepEqual(body.principal, { kind: 'user', id: MEMBER_USER, name: 'Mo', breakGlass: false });
  const session = body.session as Record<string, unknown>;
  keys(session, ['object', 'id', 'kind', 'method', 'createdAt', 'authenticatedAt', 'lastSeenAt', 'idleExpiresAt', 'absoluteExpiresAt', 'stepUpUntil', 'client']);
  assert.equal(session.object, 'session');
  assert.match(String(session.id), /^ses_/u);
  assert.equal(session.kind, 'user');
  assert.equal(session.method, 'password');
  keys(session.client as object, ['agent', 'ipPrefix']);
  for (const field of ['createdAt', 'authenticatedAt', 'lastSeenAt']) assert.equal(session[field], new Date(T0).toISOString());
  for (const field of ['idleExpiresAt', 'absoluteExpiresAt', 'stepUpUntil']) {
    assert.equal(typeof session[field], 'string');
    assert.equal(session[field], new Date(String(session[field])).toISOString());
  }
  for (const headers of [{}, MASTER_AUTH]) {
    const refused = await harness.request('/auth/v1/session', { headers });
    assert.equal(refused.status, 401);
    authHeaders(refused);
    assert.equal(await errorCode(refused), 'invalid_credentials');
  }
});

test('public HTTP pilot: password login keeps extras, cookie rotation and repeated headers', async () => {
  const harness = await accessHarness({ dashboardAssets });
  onTestFinished(() => harness.close());
  await setPassword(harness, MEMBER_USER);
  assert.equal((await passwordLogin(harness, 'mo@example.test', 'synthetic incorrect password')).status, 401);
  const response = await passwordLogin(harness, ' MO@example.test ', GOOD_PASSWORD);
  assert.equal(response.status, 200);
  authHeaders(response);
  const body = await json(response.clone());
  keys(body, ['object', 'principal', 'session', 'csrfToken', 'failedSinceLastSignIn']);
  assert.equal(body.object, 'session');
  assert.equal(body.failedSinceLastSignIn, 1);
  assert.deepEqual(body.principal, { kind: 'user', id: MEMBER_USER, name: 'Mo', breakGlass: false });
  assert.equal(typeof body.csrfToken, 'string');
  const cookies = response.headers.getSetCookie();
  assert.equal(cookies.length, 2);
  for (const cookie of cookies) assert.match(cookie, /HttpOnly; SameSite=Strict/u);
  const page = await pageOf(response);
  const next = await passwordLogin(harness, 'mo@example.test', GOOD_PASSWORD, page);
  assert.equal(next.status, 200);
  assert.equal((await json(next)).failedSinceLastSignIn, 0);
  assert.notEqual(next.headers.getSetCookie()[0], cookies[0]);
  const ended = await harness.request('/auth/v1/session', { headers: page });
  assert.equal(ended.status, 401);
  assert.equal(harness.upstream.calls, 0);
});

test('public HTTP pilot: gate, bounded body and field failures retain precedence', async () => {
  const harness = await accessHarness({ dashboardAssets });
  onTestFinished(() => harness.close());
  for (const { origin, headers, body, status, code, param } of [
    { origin: 'http://untrusted.example.test', headers: JSON_POST, body: '{', status: 421, code: 'misdirected_request', param: undefined },
    { origin: ORIGIN, headers: { ...JSON_POST, origin: 'https://elsewhere.example.test' }, body: '{', status: 403, code: 'csrf_failed', param: undefined },
    { origin: ORIGIN, headers: { ...JSON_POST, 'content-type': 'text/plain' }, body: '{', status: 400, code: 'validation_failed', param: 'content-type' },
    { origin: ORIGIN, headers: { ...JSON_POST, 'content-length': String(AUTH_MAX_BODY_BYTES + 1) }, body: '{', status: 413, code: 'payload_too_large', param: 'body' },
    { origin: ORIGIN, headers: JSON_POST, body: '{', status: 400, code: 'validation_failed', param: 'body' },
    { origin: ORIGIN, headers: JSON_POST, body: '[]', status: 400, code: 'validation_failed', param: 'body' },
    { origin: ORIGIN, headers: JSON_POST, body: '{"unexpected":true,"password":0}', status: 400, code: 'validation_failed', param: 'unexpected' },
    { origin: ORIGIN, headers: JSON_POST, body: '{"email":{},"password":0}', status: 400, code: 'validation_failed', param: 'password' },
  ]) {
    const response = await harness.request('/auth/v1/password/login', { method: 'POST', headers, body }, origin);
    assert.equal(response.status, status);
    authHeaders(response);
    const error = (await json(response)).error as Record<string, unknown>;
    assert.equal(error.code, code);
    assert.equal(error.param, param);
    assert.equal(response.headers.get('set-cookie'), null);
  }
  for (const email of [undefined, null, 42, {}, 'not an address']) {
    const response = await harness.request('/auth/v1/password/login', {
      method: 'POST', headers: JSON_POST, body: JSON.stringify({ email, password: 'synthetic incorrect password' }),
    });
    assert.equal(response.status, 401);
    assert.equal(await errorCode(response), 'invalid_credentials');
  }
  const chunked = chunkedPost(JSON_POST, '{', AUTH_MAX_BODY_BYTES * 32);
  const bounded = await harness.request('/auth/v1/password/login', chunked.init);
  assert.equal(bounded.status, 413);
  assert.equal(await errorCode(bounded), 'payload_too_large');
  assert.ok(chunked.pulled() < AUTH_MAX_BODY_BYTES * 32);
});

test('public HTTP pilot: secure transport still precedes parsing a malformed login body', async () => {
  const harness = await accessHarness({ dashboardAssets, planeEnv: { ...PLANE_ENV, TOKEDEX_ALLOW_HTTP_SIGN_IN: '' } });
  onTestFinished(() => harness.close());
  const response = await harness.request('/auth/v1/password/login', { method: 'POST', headers: JSON_POST, body: '{' });
  assert.equal(response.status, 403);
  authHeaders(response);
  assert.equal(await errorCode(response), 'insecure_transport');
  assert.equal(response.headers.get('set-cookie'), null);
});

test('public HTTP contracts: logout preserves gate precedence and accepts bounded malformed JSON without a response body', async () => {
  const harness = await accessHarness({ dashboardAssets });
  onTestFinished(() => harness.close());
  const page = await signIn(harness, MEMBER_USER);
  const tooLarge = { 'content-length': String(AUTH_MAX_BODY_BYTES + 1) };
  for (const { origin, headers, status, code, param } of [
    { origin: 'http://untrusted.example.test', headers: { ...JSON_POST, ...tooLarge }, status: 421, code: 'misdirected_request', param: undefined },
    { origin: ORIGIN, headers: { ...JSON_POST, ...tooLarge, origin: 'https://elsewhere.example.test', 'content-type': 'text/plain' }, status: 403, code: 'csrf_failed', param: undefined },
    { origin: ORIGIN, headers: { ...JSON_POST, ...tooLarge, 'content-type': 'text/plain' }, status: 400, code: 'validation_failed', param: 'content-type' },
    { origin: ORIGIN, headers: { ...JSON_POST, ...tooLarge }, status: 413, code: 'payload_too_large', param: 'body' },
    { origin: ORIGIN, headers: JSON_POST, status: 401, code: 'invalid_credentials', param: undefined },
    { origin: ORIGIN, headers: { ...JSON_POST, ...MASTER_AUTH }, status: 401, code: 'invalid_credentials', param: undefined },
    { origin: ORIGIN, headers: { ...JSON_POST, cookie: page.cookie! }, status: 403, code: 'csrf_failed', param: undefined },
  ]) {
    const response = await harness.request('/auth/v1/logout', { method: 'POST', headers, body: '{' }, origin);
    assert.equal(response.status, status);
    authHeaders(response);
    const error = (await json(response)).error as Record<string, unknown>;
    assert.equal(error.code, code);
    assert.equal(error.param, param);
    assert.equal(response.headers.get('set-cookie'), null);
  }
  const chunked = chunkedPost(JSON_POST, '{', AUTH_MAX_BODY_BYTES * 32);
  const bounded = await harness.request('/auth/v1/logout', chunked.init);
  assert.equal(bounded.status, 413);
  assert.equal(await errorCode(bounded), 'payload_too_large');
  assert.ok(chunked.pulled() < AUTH_MAX_BODY_BYTES * 32);
  assert.equal((await harness.request('/auth/v1/session', { headers: page })).status, 200, 'refusals did not revoke the session');

  const response = await harness.request('/auth/v1/logout', { method: 'POST', headers: page, body: '{' });
  assert.equal(response.status, 204);
  assert.equal(response.body, null);
  assert.equal(await response.text(), '');
  assert.equal(response.headers.get('content-type'), null);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('vary'), 'Cookie');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.getSetCookie().length, 1);
  assert.match(response.headers.get('set-cookie')!, /^tokedex_s_[a-z2-7]{8}=; Path=\/; HttpOnly; SameSite=Strict; Max-Age=0$/u);
  assert.equal((await harness.request('/auth/v1/session', { headers: page })).status, 401);
  assert.equal(harness.upstream.calls, 0);
});

test('public HTTP contracts: status keeps its exact projection and credential-name authorization', async () => {
  const harness = await accessHarness({ dashboardAssets, credentials: { OPENAI_API_KEY: 'synthetic-not-a-secret' } });
  onTestFinished(() => harness.close());
  const statusOnly = await mintManagementKey(harness, [{ permissions: ['status.read'], scope: {} }]);
  const reader = await mintManagementKey(harness, [{ permissions: ['status.read', 'credentials.read'], scope: {} }]);
  let projection: Record<string, unknown> | undefined;
  for (const { headers, names } of [
    { headers: MASTER_AUTH, names: ['OPENAI_API_KEY'] },
    { headers: bearer(reader.token), names: ['OPENAI_API_KEY'] },
    { headers: bearer(statusOnly.token), names: [] },
  ]) {
    const response = await harness.request('/control/status', { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), null);
    assert.equal(response.headers.get('content-type'), 'application/json');
    const { keyNames, ...body } = await json(response);
    keys(body, ['deploymentGroups', 'modelGroups']);
    assert.ok(Array.isArray(body.deploymentGroups) && body.deploymentGroups.length > 0);
    for (const group of body.deploymentGroups as object[]) keys(group, ['groupId', 'clientDialectId', 'publicModelId', 'enabled', 'listed']);
    assert.ok(Array.isArray(body.modelGroups));
    for (const group of body.modelGroups as object[]) keys(group, ['modelGroupId', 'publicModelId']);
    assert.deepEqual(keyNames, names);
    if (projection === undefined) projection = body;
    else assert.deepEqual(body, projection, 'credential authority changes only the names');
  }
  const noStatus = await mintManagementKey(harness, [{ permissions: ['usage.read'], scope: {} }]);
  const scoped = await mintManagementKey(harness, [{ permissions: ['usage.read'], scope: { workspaceIds: [PROJECT_WORKSPACE] } }]);
  for (const headers of [bearer(noStatus.token), bearer(scoped.token)]) {
    const response = await harness.request('/control/status', { headers });
    assert.equal(response.status, 403);
    assert.equal(await errorCode(response), 'permission_denied');
  }
  assert.equal((await harness.request('/control/status')).status, 401);
  assert.equal(harness.upstream.calls, 0);
});

test('public HTTP contracts: features retain authority-sensitive fields and workspace stage branches', async () => {
  const seedDefaultWorkspace = async (store: AccessStore): Promise<void> => {
    const entity = workspaceEntity(DEFAULT_WORKSPACE_ID, 'Fixture harbor');
    await store.commit('00000000-0000-4000-8000-000000000002', [{ op: 'put_entity', entity: {
      ...entity, uniqueKey: 'slug:default', body: serializeWorkspace({ ...defaultWorkspace(), name: 'Fixture harbor' }),
    }, expectedRevision: null }]);
  };
  const harness = await accessHarness({ dashboardAssets, seed: async (store) => {
    await seedIdentity(store, { projectViewer: true });
    await seedDefaultWorkspace(store);
  } });
  onTestFinished(() => harness.close());
  const response = await harness.request('/control/v1/features', { headers: MASTER_AUTH });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('content-type'), 'application/json');
  const body = await json(response);
  keys(body, ['object', 'identityTier', 'tokenFormat', 'accessStore', 'workspaces']);
  assert.deepEqual([body.object, body.identityTier, body.tokenFormat], ['features', 'team', 'tokedex-v2']);
  const store = body.accessStore as Record<string, unknown>;
  keys(store, ['backend', 'revision', 'replicated', 'propagationBoundMs', 'snapshotAgeMs']);
  assert.equal(typeof store.revision, 'number');
  assert.deepEqual({ ...store, revision: 0 }, { backend: 'memory', revision: 0, replicated: false, propagationBoundMs: 0, snapshotAgeMs: 0 });
  assert.deepEqual(body.workspaces, { stage: 'team', defaultName: 'Fixture harbor', switcher: true, pause: true, workspaceCount: 2, people: true, invites: true, roles: true, policies: true, delegated: false, idpBindings: false, lockIdpBindings: false });
  harness.now += 3_600_000;
  const idle = await json(await harness.request('/control/v1/features', { headers: MASTER_AUTH }));
  assert.equal((idle.accessStore as Record<string, unknown>).snapshotAgeMs, 0);
  const narrow = await mintManagementKey(harness, [{ permissions: ['usage.read'], scope: { workspaceIds: [PROJECT_WORKSPACE] } }]);
  const withoutStatus = await json(await harness.request('/control/v1/features', { headers: bearer(narrow.token) }));
  keys(withoutStatus, ['object', 'identityTier', 'tokenFormat', 'workspaces']);
  const viewer = await signIn(harness, PROJECT_VIEWER);
  const scoped = await json(await harness.request('/control/v1/features', { headers: viewer }));
  assert.equal('accessStore' in scoped, false);
  assert.deepEqual(scoped.workspaces, { stage: 'scoped', switcher: false, lockedWorkspaceId: PROJECT_WORKSPACE, mintsOwnKeys: false });

  const solo = await accessHarness({ dashboardAssets, seed: seedDefaultWorkspace });
  onTestFinished(() => solo.close());
  assert.deepEqual((await json(await solo.request('/control/v1/features', { headers: MASTER_AUTH }))).workspaces, { stage: 'solo', defaultName: 'Fixture harbor' });
  const multi = await accessHarness({ dashboardAssets, seed: async (store) => {
    await seedDefaultWorkspace(store);
    await store.commit('00000000-0000-4000-8000-000000000001', [{ op: 'put_entity', entity: workspaceEntity(PROJECT_WORKSPACE, 'Project'), expectedRevision: null }]);
  } });
  onTestFinished(() => multi.close());
  assert.deepEqual((await json(await multi.request('/control/v1/features', { headers: MASTER_AUTH }))).workspaces, { stage: 'multi', defaultName: 'Fixture harbor', switcher: true, pause: true, workspaceCount: 2 });
  assert.equal((await harness.request('/control/v1/features')).status, 401);
  assert.equal(harness.upstream.calls + solo.upstream.calls + multi.upstream.calls, 0);
});

test('public HTTP contracts: inference key reads retain exact fields, wire dates and secret metadata', async () => {
  const harness = await accessHarness({ dashboardAssets });
  onTestFinished(() => harness.close());
  const minted = await harness.request('/control/v1/inference-keys', {
    method: 'POST', headers: { ...MASTER_AUTH, ...JSON_POST },
    body: JSON.stringify({ name: 'synthetic-directory-key', allowedModels: null, expiresIn: '7d', tags: ['example'] }),
  });
  assert.equal(minted.status, 201);
  const issued = await json(minted);
  const response = await harness.request(`/control/v1/inference-keys/${String(issued.id)}`, { headers: MASTER_AUTH });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('content-type'), 'application/json');
  const body = await json(response);
  keys(body, ['object', 'id', 'name', 'description', 'preview', 'status', 'owner', 'allowedModels', 'allowedProviders', 'limits', 'tags', 'extensions', 'heldBy', 'createdAt', 'createdBy', 'updatedAt', 'expiresAt', 'disabledAt', 'revokedAt', 'revokedReason', 'lastUsedAt', 'legacyFormat', 'revision', 'secrets']);
  assert.deepEqual([body.object, body.id, body.name, body.status], ['inference_key', issued.id, 'synthetic-directory-key', 'active']);
  assert.equal(body.preview, `tokedex_ik_${String(issued.id)}_…`);
  assert.deepEqual(body.tags, ['example']);
  assert.equal(body.allowedModels, null);
  assert.equal(body.allowedProviders, null);
  assert.equal(body.description, null);
  assert.equal(body.createdAt, new Date(T0).toISOString());
  assert.equal(body.updatedAt, new Date(T0).toISOString());
  assert.equal(body.expiresAt, new Date(T0 + 7 * 86_400_000).toISOString());
  for (const field of ['disabledAt', 'revokedAt', 'revokedReason', 'lastUsedAt']) assert.equal(body[field], null);
  assert.equal(body.legacyFormat, false);
  assert.equal(typeof body.revision, 'number');
  assert.equal(typeof body.extensions, 'object');
  assert.deepEqual(body.secrets, [{ generation: 0, state: 'current', format: 'v2', createdAt: new Date(T0).toISOString(), notAfter: null, retiredAt: null, lastUsedAt: null }]);
  assert.doesNotMatch(JSON.stringify(body), /"token"|"verifier"|hmac1/u);
  assert.equal(JSON.stringify(body).includes(String(issued.token)), false);
  const listed = await harness.request('/control/v1/inference-keys', { headers: MASTER_AUTH });
  assert.equal(listed.status, 200);
  assert.equal(listed.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await json(listed), { object: 'list', data: [body], page: { next: null, hasMore: false, limit: 50 } });

  const management = await mintManagementKey(harness, [{ permissions: ['usage.read'], scope: {} }]);
  const wrongFamily = await harness.request(`/control/v1/inference-keys/${management.keyId}`, { headers: MASTER_AUTH });
  assert.equal(wrongFamily.status, 404);
  const managementRead = await json(await harness.request(`/control/v1/management-keys/${management.keyId}`, { headers: MASTER_AUTH }));
  assert.equal(managementRead.object, 'management_key');
  assert.equal('allowedModels' in managementRead, false);
  assert.deepEqual(managementRead.grants, [{ permissions: ['usage.read'], scope: {} }]);
  assert.equal('token' in managementRead, false);
  assert.equal(harness.upstream.calls, 0);
});

test('public HTTP contracts: key query first values and validation still follow authentication and authorization', async () => {
  const harness = await accessHarness({ dashboardAssets });
  onTestFinished(() => harness.close());
  for (const [query, limit] of [
    ['', 50], ['?limit=&limit=2&unknown=ignored', 50],
    ['?limit=2&limit=invalid', 2], ['?limit=0x2', 2],
    ['?status=&owner=&idle=&expiring=&cursor=&includePlayground=&outsideLimits=', 50],
  ] as const) {
    const response = await harness.request(`/control/v1/inference-keys${query}`, { headers: MASTER_AUTH });
    assert.equal(response.status, 200);
    assert.deepEqual(await json(response), { object: 'list', data: [], page: { next: null, hasMore: false, limit } });
  }
  for (const [query, param] of [
    ['status=invalid&status=active&limit=invalid', 'status'],
    ['limit=invalid&limit=2&includePlayground=invalid', 'limit'],
    ['includePlayground=invalid&outsideLimits=invalid', 'includePlayground'],
    ['outsideLimits=invalid&owner=self', 'outsideLimits'],
    ['owner=self&heldBy=self&expiring=invalid', 'owner'],
    ['heldBy=self&expiring=invalid', 'heldBy'],
    ['expiring=invalid&idle=invalid&cursor=invalid', 'expiring'],
    ['idle=invalid&cursor=invalid', 'idle'],
  ]) {
    const response = await harness.request(`/control/v1/inference-keys?${query}`, { headers: MASTER_AUTH });
    assert.equal(response.status, 400);
    const error = (await json(response)).error as Record<string, unknown>;
    assert.deepEqual([error.code, error.param], ['validation_failed', param]);
  }
  const invalidCursor = await harness.request('/control/v1/inference-keys?cursor=invalid', { headers: MASTER_AUTH });
  assert.equal(await errorCode(invalidCursor), 'invalid_cursor');
  const noPermission = await mintManagementKey(harness, [{ permissions: ['usage.read'], scope: {} }]);
  const refused = await harness.request('/control/v1/inference-keys?status=invalid', { headers: bearer(noPermission.token) });
  assert.equal(refused.status, 403);
  assert.equal(await errorCode(refused), 'permission_denied');
  assert.equal((await harness.request('/control/v1/inference-keys?status=invalid')).status, 401);
  assert.equal(harness.upstream.calls, 0);
});

test('public HTTP contracts: captured inference create and revoke retain body validation and lifecycle replies', async () => {
  const harness = await accessHarness({ dashboardAssets });
  onTestFinished(() => harness.close());
  const headers = { ...MASTER_AUTH, ...JSON_POST };
  const minted = await harness.request('/control/v1/inference-keys', {
    method: 'POST', headers, body: JSON.stringify({ name: 'Synthetic contract key', allowedModels: null,
      description: 'Synthetic metadata', expiresAt: null, owner: { kind: 'none' }, secretless: null }),
  });
  assert.equal(minted.status, 201);
  const issued = await json(minted);
  assert.equal(typeof issued.token, 'string'); assert.equal(issued.status, 'active');
  assert.equal(issued.expiresAt, null); assert.equal(issued.description, 'Synthetic metadata');
  const revoked = await harness.request(`/control/v1/inference-keys/${String(issued.id)}/revoke`, {
    method: 'POST', headers, body: JSON.stringify({ reason: 'compromised' }),
  });
  assert.equal(revoked.status, 200);
  const body = await json(revoked);
  assert.equal(body.status, 'revoked'); assert.equal(body.revokedReason, 'compromised');
  assert.deepEqual(body.propagation, { boundMs: 0 }); assert.equal(Object.hasOwn(body, 'token'), false);
  for (const draft of [{ name: 'Synthetic missing policy' }, { name: 'Synthetic unknown field', allowedModels: null, unknown: true }]) {
    const refused = await harness.request('/control/v1/inference-keys', { method: 'POST', headers, body: JSON.stringify(draft) });
    assert.equal(await errorCode(refused), 'validation_failed');
  }
  const refused = await harness.request(`/control/v1/inference-keys/${String(issued.id)}/revoke`, {
    method: 'POST', headers, body: JSON.stringify({ reason: 'policy' }),
  });
  assert.equal(await errorCode(refused), 'validation_failed'); assert.equal(harness.upstream.calls, 0);
});

test('public HTTP contracts: captured inference disable, enable and rotate retain body validation and lifecycle replies', async () => {
  const harness = await accessHarness({ dashboardAssets });
  onTestFinished(() => harness.close());
  const headers = { ...MASTER_AUTH, ...JSON_POST };
  const issued = await json(await harness.request('/control/v1/inference-keys', {
    method: 'POST', headers, body: JSON.stringify({ name: 'Synthetic lifecycle key', allowedModels: null }),
  }));
  const route = (action: string) => `/control/v1/inference-keys/${String(issued.id)}/${action}`;
  const disabled = await harness.request(route('disable'), { method: 'POST', headers: MASTER_AUTH });
  assert.equal(disabled.status, 200);
  const off = await json(disabled);
  assert.equal(off.status, 'disabled'); assert.deepEqual(off.propagation, { boundMs: 0 });
  const enabled = await harness.request(route('enable'), { method: 'POST', headers, body: '{}' });
  assert.equal(enabled.status, 200);
  const on = await json(enabled);
  assert.equal(on.status, 'active'); assert.equal(Object.hasOwn(on, 'propagation'), false);
  for (const body of [{ grace: '12h' }, { endPreviousGrace: 'yes' }, { grace: 'now', unknown: true }]) {
    assert.equal(await errorCode(await harness.request(route('rotate'), { method: 'POST', headers, body: JSON.stringify(body) })), 'validation_failed');
  }
  const rotated = await harness.request(route('rotate'), { method: 'POST', headers, body: JSON.stringify({ grace: null, endPreviousGrace: null }) });
  assert.equal(rotated.status, 201);
  const first = await json(rotated);
  assert.equal(typeof first.token, 'string'); assert.notEqual(first.token, issued.token);
  const rotation = first.rotated as Record<string, unknown>;
  assert.equal(rotation.previousGeneration, (issued.secrets as { generation: number }[])[0]!.generation);
  assert.equal(typeof rotation.previousNotAfter, 'string');
  assert.equal(await errorCode(await harness.request(route('rotate'), { method: 'POST', headers, body: '{}' })), 'rotation_in_progress');
  const ended = await harness.request(route('rotate'), { method: 'POST', headers, body: JSON.stringify({ grace: 'now', endPreviousGrace: true }) });
  assert.equal(ended.status, 201);
  assert.equal(((await json(ended)).rotated as Record<string, unknown>).previousNotAfter, null);
  assert.equal(harness.upstream.calls, 0);
});

for (const { label, draft, status, code, param } of [
  { label: 'holder refusal before optional metadata', draft: { name: 'Synthetic refused key', allowedModels: null,
    owner: { kind: 'personal', userId: MEMBER_USER }, description: 42 }, status: 403, code: 'permission_denied', param: undefined },
  { label: 'unknown model before secretless validation', draft: { name: 'Synthetic invalid policy',
    allowedModels: ['invented-unknown-contract-model'], secretless: 'invalid' }, status: 400, code: 'unknown_model', param: 'allowedModels' },
]) test(`public HTTP contracts: inference create preserves ${label}`, async () => {
  const harness = await accessHarness({ dashboardAssets });
  onTestFinished(() => harness.close());
  const response = await harness.request('/control/v1/inference-keys', {
    method: 'POST', headers: { ...MASTER_AUTH, ...JSON_POST }, body: JSON.stringify(draft),
  });
  assert.equal(response.status, status);
  const error = (await json(response)).error as Record<string, unknown>;
  assert.equal(error.code, code); assert.equal(error.param, param);
  const listed = await json(await harness.request('/control/v1/inference-keys', { headers: MASTER_AUTH }));
  assert.deepEqual(listed.data, []);
  assert.equal(harness.upstream.calls, 0);
});

for (const caller of ['master', 'management']) for (const kind of ['default', 'none', 'service', 'personal']) {
  test(`public HTTP contracts: ${caller} secretless ${kind} owner is ${kind === 'personal' ? 'accepted' : 'a validation refusal'}`, async () => {
    const harness = await accessHarness({ dashboardAssets });
    onTestFinished(() => harness.close());
    const headers = caller === 'master' ? MASTER_AUTH : bearer((await mintManagementKey(harness,
      [{ permissions: ['inference_keys.manage', 'inference_keys.read'], scope: {} }])).token);
    const owner = kind === 'default' ? undefined : { kind, ...(kind === 'personal' ? { userId: MEMBER_USER } : {}) };
    const response = await harness.request('/control/v1/inference-keys', {
      method: 'POST', headers: { ...headers, ...JSON_POST }, body: JSON.stringify({ name: 'Synthetic offer', allowedModels: null,
        secretless: true, ...(owner ? { owner } : {}) }),
    });
    const body = await json(response);
    const listed = await json(await harness.request('/control/v1/inference-keys', { headers: MASTER_AUTH }));
    if (kind === 'personal') {
      assert.equal(response.status, 201); assert.equal(body.status, 'awaiting_pickup'); assert.equal(body.token, null);
      assert.equal((listed.data as unknown[]).length, 1);
    } else {
      const error = body.error as Record<string, unknown>;
      assert.deepEqual({ status: response.status, code: error.code, param: error.param, keys: listed.data },
        { status: 400, code: 'validation_failed', param: 'secretless', keys: [] });
    }
    assert.equal(harness.upstream.calls, 0);
  });
}

test('public HTTP contracts: captured provider binding routes preserve sealed custody and public replies', async () => {
  const harness = await accessHarness({ dashboardAssets });
  onTestFinished(() => harness.close());
  const headers = { ...MASTER_AUTH, ...JSON_POST };
  const set = await harness.request('/control/keys/SYNTHETIC_CONTRACT_KEY', {
    method: 'PUT', headers, body: JSON.stringify({ value: 'synthetic-provider-placeholder', ignored: true }),
  });
  assert.equal(set.status, 200); assert.deepEqual(await json(set), { name: 'SYNTHETIC_CONTRACT_KEY', set: true });
  const listed = await harness.request('/control/keys', { headers: MASTER_AUTH });
  assert.equal(listed.status, 200);
  const rows = await listed.json() as { name: string; source: string }[];
  assert.equal(rows.find((row) => row.name === 'SYNTHETIC_CONTRACT_KEY')?.source, 'store');
  assert.doesNotMatch(JSON.stringify(rows), /synthetic-provider-placeholder/u);
  const refused = await harness.request('/control/keys/SYNTHETIC_CONTRACT_KEY', { method: 'PUT', headers, body: JSON.stringify({ value: 42 }) });
  assert.equal(refused.status, 400);
  const removed = await harness.request('/control/keys/SYNTHETIC_CONTRACT_KEY', { method: 'DELETE', headers: MASTER_AUTH });
  assert.equal(removed.status, 200); assert.deepEqual(await json(removed), { removed: 'SYNTHETIC_CONTRACT_KEY' });
  assert.equal(harness.upstream.calls, 0);
});

test('workspace HTTP types are not a gateway runtime entrypoint', () => {
  // Plain Node must not inherit tsx's workspace compiler-path aliases.
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    await assert.rejects(import('@tokedex/gateway/http-types'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
  `], { cwd: new URL('../../', import.meta.url), encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
});
