// The single gate: who a request is, whether its row lets it
// through, and what the refusal says. Driven through the assembled root, so
// the gate is exercised exactly where the standalone runtime registers it.

import assert from 'node:assert/strict';
import { afterAll as after, beforeAll as before, describe, it, vi, onTestFinished } from 'vitest';
import { Hono, type Context } from 'hono';
import { AccessStoreUnavailableError, type StoredCall } from '@tokedex/ports';
import { mintAccessToken, mintAccessTokenFor } from '../auth/access-token.js';
import { BASELINE_PERMISSIONS, PASSIVE_REQUEST_HEADER, RESOURCE_EXTRACTORS, type PermissionRequirement } from './contract/index.js';
import { DAN, FRANK, servedModel, TARIQ, api, as, mint, ok, priceEveryCall, setUpNorthwind, workspacesHarness, type Api, type Northwind } from './workspaces/workspaces.fixtures.js';
import { INFERENCE_KEY_ON_CONTROL, INVALID_CONTROL_CREDENTIAL } from './control-gate.js';
import { STORE_OUTAGE_WARN_INTERVAL_MS } from './http-errors.js';
import { ROUTE_TABLE } from './route-table.js';
import { createInstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import {
  ADMIN_USER,
  DEFAULT_WORKSPACE_ID,
  MASTER_AUTH,
  MASTER_TOKEN,
  MEMBER_USER,
  ORIGIN,
  OTHER_MEMBER,
  T0,
  accessModels,
  bearer,
  accessHarness,
  mintManagementKey,
  sessionLastSeen,
  signIn,
  type AccessHarness,
} from './control-plane.fixtures.js';

function unauthorized(message: string): unknown {
  return { error: { message, type: 'invalid_request_error', code: 'Unauthorized' } };
}

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

/** A few turns of the event loop: long enough for an allowed request to reach its handler's write. */
async function turns(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

async function errorCode(response: Response): Promise<string> {
  return ((await json(response))['error'] as { code: string }).code;
}

describe('control gate: principal resolution', () => {
  let harness: AccessHarness;
  before(async () => {
    harness = await accessHarness();
  });
  after(async () => {
    await harness.close();
  });

  it('keeps today\'s messages for a missing or malformed Authorization header', async () => {
    assert.deepEqual(await json(await harness.request('/control/status')), unauthorized('missing Authorization header'));
    assert.deepEqual(await json(await harness.request('/control/status', { headers: { authorization: 'Basic x' } })), unauthorized('Authorization header must be of the form "Bearer <key>"'));
  });

  it('accepts the master key, and names it break-glass once an account exists', async () => {
    const response = await harness.request('/control/v1/me', { headers: MASTER_AUTH });
    assert.equal(response.status, 200);
    const me = await json(response);
    assert.deepEqual([me['kind'], me['breakGlass'], me['via'], me['grants']], ['master', true, 'bearer', null]);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  });

  it('refuses an inference key by its prefix alone, with a hint and no HMAC', async () => {
    const minted = await harness.request('/control/v1/inference-keys', { method: 'POST', headers: bearer(MASTER_TOKEN), body: JSON.stringify({ name: 'ci', allowedModels: [accessModels().model] }) });
    const { token } = (await json(minted)) as { token: string };
    for (const credential of [token, `tokedex_ik_01J9ZX0000000000000000ABCD_${'x'.repeat(49)}`]) {
      const response = await harness.request('/control/status', { headers: { authorization: `Bearer ${credential}` } });
      assert.equal(response.status, 401);
      assert.deepEqual(await json(response), unauthorized(INFERENCE_KEY_ON_CONTROL));
    }
  });

  it('answers every failed control credential with one identical 401', async () => {
    const { keyId, token } = await mintManagementKey(harness, [{ permissions: ['status.read'], scope: {} }]);
    const wrongSecret = mintAccessTokenFor('mk', keyId).token;
    const unknown = mintAccessTokenFor('mk', '01J9ZX0000000000000000ZZZZ').token;
    const disabled = await mintManagementKey(harness, [{ permissions: ['status.read'], scope: {} }]);
    assert.equal((await harness.request(`/control/v1/management-keys/${disabled.keyId}/disable`, { method: 'POST', headers: bearer(MASTER_TOKEN) })).status, 200);
    const bodies = new Set<string>();
    for (const credential of ['not-the-master-key', wrongSecret, unknown, disabled.token, 'tokedex_vk_01J9ZX0000000000000000ABCD_secret', `tokedex_ss_01J9ZX0000000000000000ABCD_${'x'.repeat(49)}`]) {
      const response = await harness.request('/control/status', { headers: { authorization: `Bearer ${credential}` } });
      assert.equal(response.status, 401, credential);
      bodies.add(await response.text());
    }
    assert.deepEqual([...bodies], [JSON.stringify(unauthorized(INVALID_CONTROL_CREDENTIAL))]);
    assert.equal((await harness.request('/control/status', { headers: { authorization: `Bearer ${token}` } })).status, 200);
  });

  it('prefers an explicit Authorization header to a session cookie, and never falls back to it', async () => {
    const cookie = await signIn(harness, ADMIN_USER);
    const response = await harness.request('/control/v1/me', { headers: { ...cookie, authorization: 'Bearer wrong' } });
    assert.equal(response.status, 401);
    const me = await json(await harness.request('/control/v1/me', { headers: cookie }));
    assert.deepEqual([me['kind'], me['id'], me['via']], ['user', ADMIN_USER, 'session']);
    assert.equal(me['csrfToken'], cookie['x-tokedex-csrf']);
  });

  it('holds an ambient session to its CSRF token on unsafe methods', async () => {
    const cookie = await signIn(harness, ADMIN_USER);
    const refused = await harness.request('/control/v1/inference-keys', {
      method: 'POST',
      headers: { cookie: cookie['cookie']!, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'mine', allowedModels: [accessModels().model] }),
    });
    assert.equal(refused.status, 403);
    assert.equal(await errorCode(refused), 'csrf_failed');
    const accepted = await harness.request('/control/v1/inference-keys', { method: 'POST', headers: cookie, body: JSON.stringify({ name: 'mine', allowedModels: [accessModels().model] }) });
    assert.equal(accepted.status, 201, await accepted.clone().text());
  });

  it('resolves a personal access token to its user, narrowed by the user\'s role', async () => {
    const session = await signIn(harness, MEMBER_USER);
    const minted = await harness.request('/control/v1/management-keys', {
      method: 'POST',
      headers: session,
      body: JSON.stringify({
        name: 'my token',
        personal: true,
        expiresIn: '30d',
        // A member reads their own keys in the workspace they develop in, and their own tokens anywhere.
        grants: [{ permissions: ['inference_keys.read'], scope: { workspaceIds: [DEFAULT_WORKSPACE_ID], self: true } }, { permissions: ['management_keys.read'], scope: { self: true } }],
      }),
    });
    assert.equal(minted.status, 201, await minted.clone().text());
    const { token } = (await json(minted)) as { token: string };
    const me = await json(await harness.request('/control/v1/me', { headers: { authorization: `Bearer ${token}` } }));
    assert.deepEqual([me['kind'], me['id'], me['via']], ['user', MEMBER_USER, 'pat']);
    assert.deepEqual(me['permissions'], ['catalogue.read', 'inference_keys.read', 'management_keys.read']);
  });
});

describe('control gate: authorization', () => {
  let harness: AccessHarness;
  before(async () => {
    harness = await accessHarness();
  });
  after(async () => {
    await harness.close();
  });

  it('refuses an unmatched route with 403 once authenticated, and 401 before', async () => {
    assert.equal((await harness.request('/control/nothing-here')).status, 401);
    const refused = await harness.request('/control/nothing-here', { headers: MASTER_AUTH });
    assert.equal(refused.status, 403);
    assert.equal(await errorCode(refused), 'permission_denied');
    assert.equal((await harness.request('/observability/v1/nothing', { headers: MASTER_AUTH })).status, 403);
    assert.equal((await harness.request('/control/v1/me', { method: 'DELETE', headers: MASTER_AUTH })).status, 403);
  });

  it('lets a credentials.manage-only key set a service-account JSON without reading the binding list', async () => {
    // The installed catalogue, which binds Vertex's service-account JSON.
    const harness = await accessHarness({ installed: createInstalledCompiledGatewayAuthority() });
    onTestFinished(() => harness.close());
    const manager = await mintManagementKey(harness, [{ permissions: ['credentials.manage'], scope: {} }]);
    const headers = { ...bearer(manager.token), 'content-type': 'application/json' };
    // It cannot read the bindings, so a write that needed that read first would be out of its reach.
    const listed = await harness.request('/control/keys', { headers: bearer(manager.token) });
    assert.equal(listed.status, 403);
    assert.equal(((await json(listed))['error'] as { permission?: string }).permission, 'credentials.read');
    // An invented service-account-shaped JSON credential with spaces in its private key; no key material.
    const serviceAccount = JSON.stringify({ type: 'service_account', project_id: 'synthetic-project',
      private_key: 'synthetic private key material with spaces', client_email: 'synthetic-account@synthetic.invalid' });
    const set = await harness.request('/control/keys/VERTEX_SERVICE_ACCOUNT_JSON', { method: 'PUT', headers, body: JSON.stringify({ jsonCredential: serviceAccount }) });
    assert.equal(set.status, 200, await set.clone().text());
    assert.deepEqual(await json(set), { name: 'VERTEX_SERVICE_ACCOUNT_JSON', set: true });
    // The same write for an ordinary bearer is refused by the binding, not the gate.
    const ordinary = await harness.request('/control/keys/OPENAI_API_KEY', { method: 'PUT', headers, body: JSON.stringify({ jsonCredential: serviceAccount }) });
    assert.equal(ordinary.status, 400);
    assert.doesNotMatch(await ordinary.text(), /synthetic private key/u);
  });

  it('checks the row\'s permission, and a list only unscoped when its handler cannot filter', async () => {
    const viewer = await mintManagementKey(harness, [{ permissions: ['status.read', 'inference_keys.read'], scope: {} }]);
    const asViewer = bearer(viewer.token);
    assert.equal((await harness.request('/control/status', { headers: asViewer })).status, 200);
    const denied = await harness.request('/control/compiled/custom-models/my-model', { method: 'DELETE', headers: asViewer });
    assert.equal(denied.status, 403);
    assert.deepEqual(await json(denied), { error: { message: 'this principal lacks the permission this route requires', type: 'invalid_request_error', code: 'permission_denied', permission: 'catalogue.manage' } });
    assert.equal((await harness.request('/control/v1/events', { headers: asViewer })).status, 403);

    // The events list cannot filter by scope yet, so a scoped auditor is refused it.
    const scopedAuditor = await mintManagementKey(harness, [{ permissions: ['audit.read'], scope: { workspaceIds: ['ws_default'] } }]);
    const events = await harness.request('/control/v1/events', { headers: bearer(scopedAuditor.token) });
    assert.equal(events.status, 403);
    assert.equal(((await json(events))['error'] as { message?: string }).message, 'this list is served only to unscoped readers for now');

    // Usage filters span by span, so a member reads it, held to its own calls.
    const attributedTo = (userId: string, requestId: string, model: string): StoredCall => ({
      kind: 'provider_call', requestId, trajectoryId: `gate-${requestId}`, otelTraceId: null, title: 't', endpoint: 'chat_completions', agentName: null, projectId: null, projectName: null,
      provider: 'openai', model, status: 'ok', keyHash: null, keyLabel: null, startedAt: '2026-09-29T12:00:00.000Z', endedAt: null, durationMs: null, finishReason: 'stop',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, costUsd: 0.01 },
      requestShape: null, toolCalls: 0, toolCallNames: [], tags: [], error: null, captureText: false, requestJson: null, responseJson: null, events: [],
      keyId: '01J9ZX0000000000000000GAT1', userId, workspaceId: 'ws_default', principalKind: 'personal',
    });
    await harness.traces.recordBatch([attributedTo(MEMBER_USER, 'mine', 'gpt-4o-mini'), attributedTo(ADMIN_USER, 'theirs', 'gpt-4o')]);
    const session = await signIn(harness, MEMBER_USER);
    const usage = await harness.request('/observability/v1/usage?groupBy=model', { headers: session });
    assert.equal(usage.status, 200);
    const body = (await json(usage)) as { data: { name: string; calls: number }[]; summary: { calls: number } };
    assert.deepEqual(body.data.map((row) => [row.name, row.calls]), [['gpt-4o-mini', 1]], 'another person\'s call is not in a member\'s usage');
    assert.equal(body.summary.calls, 1);
    const all = (await json(await harness.request('/observability/v1/usage?groupBy=model', { headers: MASTER_AUTH }))) as { summary: { calls: number } };
    assert.equal(all.summary.calls, 2, 'the unscoped reader sees both');
  });

  it('holds a custom model, which names its own upstream credential, to credential authority too', async () => {
    const catalogue = await mintManagementKey(harness, [{ permissions: ['catalogue.manage'], scope: {} }]);
    const binds = await harness.request('/control/compiled/custom-models', {
      method: 'POST',
      headers: bearer(catalogue.token),
      body: JSON.stringify({ publicModelId: 'my-model', baseUrl: 'https://example.test', upstreamModelId: 'y', credential: { environment: 'AA_OPERATOR_KEY_X' } }),
    });
    assert.equal(binds.status, 403);
    assert.equal(((await json(binds))['error'] as { permission?: string }).permission, 'credentials.manage');
    const removed = await harness.request('/control/compiled/custom-models/my-model', { method: 'DELETE', headers: bearer(catalogue.token) });
    assert.equal(removed.status, 403);
    assert.equal(((await json(removed))['error'] as { permission?: string }).permission, 'pricing.manage');
    // Reading the declarations reads each one's upstream and credential source.
    const listed = await harness.request('/control/compiled/custom-models', { headers: bearer(catalogue.token) });
    assert.equal(listed.status, 403);
    assert.equal(((await json(listed))['error'] as { permission?: string }).permission, 'credentials.read');
    const credentials = await mintManagementKey(harness, [{ permissions: ['catalogue.read', 'credentials.read'], scope: {} }]);
    const allowed = await harness.request('/control/compiled/custom-models', { headers: bearer(credentials.token) });
    assert.notEqual(allowed.status, 403, await allowed.clone().text());
  });

  it('requires explicit pricing authority for every custom price authoring and removal path, including omission', async () => {
    const declaration = { publicModelId: 'synthetic-priced-endpoint', baseUrl: 'https://custom.example.test', upstreamModelId: 'synthetic-upstream',
      protocol: 'openai.chat-completions', price: { input: '2', output: '9' } };
    const root = await accessHarness({ customModels: [declaration] });
    try {
      const token = await mintManagementKey(root, [{ permissions: ['catalogue.manage', 'credentials.manage'], scope: {} }]);
      const headers = bearer(token.token);
      const before = await json(await root.request('/control/compiled/custom-models', { headers: MASTER_AUTH }));
      const row = (before['customModels'] as { revision: string; entryIndex: number; entryRevision: string }[])[0]!;
      const { price: _price, ...omitted } = declaration;
      for (const authored of [{ ...declaration, publicModelId: 'new-priced' }, { ...declaration, publicModelId: 'new-free', price: { free: true } }, { ...omitted, publicModelId: 'new-unpriced' }]) {
        const refused = await root.request('/control/compiled/custom-models', { method: 'POST', headers, body: JSON.stringify(authored) });
        assert.equal(refused.status, 403);
        assert.equal(((await json(refused))['error'] as { permission?: string }).permission, 'pricing.manage');
      }
      for (const authored of [declaration, { ...declaration, price: { free: true } }, omitted]) {
        const refused = await root.request(`/control/compiled/custom-models/${declaration.publicModelId}`, {
          method: 'PUT', headers, body: JSON.stringify({ revision: row.revision, declaration: authored }),
        });
        assert.equal(refused.status, 403);
        assert.equal(((await json(refused))['error'] as { permission?: string }).permission, 'pricing.manage');
      }
      for (const [path, body] of [[`/control/compiled/custom-models/${declaration.publicModelId}`, undefined],
        [`/control/compiled/custom-model-entries/${row.entryIndex}`, JSON.stringify({ revision: row.entryRevision })]] as const) {
        const refused = await root.request(path, { method: 'DELETE', headers, ...(body === undefined ? {} : { body }) });
        assert.equal(refused.status, 403);
        assert.equal(((await json(refused))['error'] as { permission?: string }).permission, 'pricing.manage');
      }
      assert.deepEqual(await json(await root.request('/control/compiled/custom-models', { headers: MASTER_AUTH })), before);
      assert.equal(root.upstream.calls, 0);
      assert.equal((await root.journal()).filter((record) => record['eventType'] === 'control.change.requested'
        && String((record['data'] as Record<string, unknown>)['action']).startsWith('provider.')).length, 0);
    } finally { await root.close(); }
  });

  it('keeps repeated qualification declaration and serving reads passive while manual reads remain activity', async () => {
    const root = await accessHarness({ customModels: [{ publicModelId: 'synthetic-status-endpoint', baseUrl: 'https://custom.example.test',
      upstreamModelId: 'synthetic-upstream', protocol: 'openai.responses', price: { free: true } }] });
    try {
      const page = await signIn(root, ADMIN_USER);
      const repeat = { ...page, [PASSIVE_REQUEST_HEADER]: '1' };
      const paths = ['/control/compiled/custom-models', '/control/v1/catalogue/custom-models'];
      const signedInAt = await sessionLastSeen(root, ADMIN_USER);
      for (let check = 0; check < 5; check++) {
        root.now += 60_000;
        for (const path of paths) assert.equal((await root.request(path, { headers: repeat })).status, 200);
      }
      assert.equal(await sessionLastSeen(root, ADMIN_USER), signedInAt, 'automatic joined status reads must not refresh idle activity');
      for (const path of paths) {
        root.now += 60_000;
        assert.equal((await root.request(path, { headers: page })).status, 200);
        assert.equal(await sessionLastSeen(root, ADMIN_USER), root.now, 'an explicit human read remains activity');
      }
      for (let check = 0; check < 3; check++) {
        root.now += 4.5 * 60 * 60_000;
        for (const path of paths) assert.equal((await root.request(path, { headers: repeat })).status, check === 0 ? 200 : 401);
      }
      assert.equal(root.upstream.calls, 0);
    } finally { await root.close(); }
  });

  it('refreshes spend and budgets at rollover without extending an idle dashboard session', async () => {
    const root = await accessHarness();
    try {
      const page = await signIn(root, ADMIN_USER);
      const repeat = { ...page, [PASSIVE_REQUEST_HEADER]: '1' };
      const paths = [
        '/control/v1/budgets',
        `/control/v1/spend/subject?workspaceId=${DEFAULT_WORKSPACE_ID}`,
        '/control/v1/workspaces/spend-report',
        `/control/v1/workspaces/${DEFAULT_WORKSPACE_ID}/spend-report`,
      ];
      const signedInAt = await sessionLastSeen(root, ADMIN_USER);
      for (const path of paths) {
        root.now += 60_000;
        assert.equal((await root.request(path, { headers: repeat })).status, 200, path);
        assert.equal(await sessionLastSeen(root, ADMIN_USER), signedInAt, path);
      }
      for (const path of paths) {
        root.now += 60_000;
        assert.equal((await root.request(path, { headers: page })).status, 200, path);
        assert.equal(await sessionLastSeen(root, ADMIN_USER), root.now, path);
      }
    } finally { await root.close(); }
  });

  it('journals correlated endpoint and price intents on one publication and refuses a failed price intent before writing', async (t) => {
    const declaration = { publicModelId: 'synthetic-audited-endpoint', baseUrl: 'https://custom.example.test/private-path-sentinel', upstreamModelId: 'synthetic-upstream',
      protocol: 'openai.responses', price: { free: true } };
    const root = await accessHarness({ customModels: [{ ...declaration, publicModelId: 'seed-endpoint' }] });
    try {
      const journal = root.coordinator.journal!;
      const append = journal.append.bind(journal);
      let blocked = 0;
      // node:test restored a case's `t.mock` replacements when the case ended.
      onTestFinished(() => { vi.restoreAllMocks(); });
      const fault = vi.spyOn(journal, 'append').mockImplementation(async (record: Record<string, unknown>) => {
        if (record['eventType'] === 'control.change.requested' && (record['data'] as Record<string, unknown>)['action'] === 'price_override.set') {
          blocked++;
          throw new Error('synthetic price-intent durability failure');
        }
        return append(record);
      });
      const save = () => root.request('/control/compiled/custom-models', { method: 'POST', headers: MASTER_AUTH, body: JSON.stringify(declaration) });
      const before = await json(await root.request('/control/compiled/custom-models', { headers: MASTER_AUTH }));
      assert.equal((await save()).status, 503);
      assert.equal(blocked, 1, 'the second audit intent really failed');
      assert.deepEqual(await json(await root.request('/control/compiled/custom-models', { headers: MASTER_AUTH })), before, 'no config write or activation after price-intent refusal');
      fault.mockRestore();
      const offset = (await root.journal()).length;
      assert.equal((await save()).status, 201);
      const events = (await root.journal()).slice(offset);
      assert.deepEqual(events.map((event) => [event['eventType'], (event['data'] as Record<string, unknown>)['action'], (event['data'] as Record<string, unknown>)['outcome']]), [
        ['control.change.requested', 'provider.create', undefined], ['control.change.requested', 'price_override.set', undefined],
        ['control.change.completed', 'price_override.set', 'committed'], ['control.change.completed', 'provider.create', 'committed'],
      ]);
      assert.deepEqual((events[1]!['data'] as Record<string, unknown>)['changedFields'], ['price']);
      assert.equal(new Set(events.map((event) => (event['correlation'] as Record<string, unknown>)['requestId'])).size, 1);
      assert.equal(new Set(events.map((event) => JSON.stringify(event['revisions']))).size, 1);
      assert.equal(root.upstream.calls, 0);
      assert.doesNotMatch(JSON.stringify(events), /private-path-sentinel/);
    } finally { await root.close(); }
  });

  it('shows the stored credential names in the status only to a credential reader', async () => {
    const withKey = await accessHarness({ credentials: { OPENAI_API_KEY: 'sk-placeholder-not-a-secret' } });
    try {
      const names = async (headers: Record<string, string>) => ((await json(await withKey.request('/control/status', { headers }))) as { keyNames: string[] }).keyNames;
      const status = await mintManagementKey(withKey, [{ permissions: ['status.read'], scope: {} }]);
      const reader = await mintManagementKey(withKey, [{ permissions: ['status.read', 'credentials.read'], scope: {} }]);
      assert.deepEqual(await names(bearer(status.token)), []);
      assert.deepEqual(await names(bearer(reader.token)), ['OPENAI_API_KEY']);
      assert.deepEqual(await names(MASTER_AUTH), ['OPENAI_API_KEY']);
    } finally {
      await withKey.close();
    }
  });

  it('keeps session-only routes from every bearer, the master key included', async () => {
    const response = await harness.request('/control/v1/playground-keys', { method: 'POST', headers: bearer(MASTER_TOKEN), body: JSON.stringify({ workspaceId: 'ws_default', allowedModels: [accessModels().model] }) });
    assert.equal(response.status, 403);
    assert.equal(await errorCode(response), 'session_required');
  });

  it('asks a stale session to sign in again before minting a management key', async () => {
    const stale = await signIn(harness, ADMIN_USER, harness.now - 11 * 60 * 1000);
    const response = await harness.request('/control/v1/management-keys', {
      method: 'POST',
      headers: stale,
      body: JSON.stringify({ name: 'automation', preset: 'viewer' }),
    });
    assert.equal(response.status, 403);
    assert.equal(await errorCode(response), 'reauthentication_required');
  });

  it('answers a key outside a scoped principal\'s reach with the 404 an unknown key gets', async () => {
    const minted = await harness.request('/control/v1/inference-keys', { method: 'POST', headers: bearer(MASTER_TOKEN), body: JSON.stringify({ name: 'not yours', allowedModels: null }) });
    const { id } = (await json(minted)) as { id: string };
    const member = await signIn(harness, MEMBER_USER);
    const hidden = await harness.request(`/control/v1/inference-keys/${id}`, { headers: member });
    const unknown = await harness.request('/control/v1/inference-keys/01J9ZX0000000000000000ZZZZ', { headers: member });
    assert.deepEqual([hidden.status, unknown.status], [404, 404]);
    assert.equal(await hidden.text(), await unknown.text());
  });

  it('journals each refusal of a matched row as a coalesced denial', async () => {
    await harness.request('/control/keys', { headers: { authorization: 'Bearer nope' } });
    const denials = (await harness.journal()).filter((record) => record['eventType'] === 'control.auth.denied');
    const data = denials.map((record) => record['data'] as { routeTemplate: string; reasonCode: string });
    assert.ok(data.some((entry) => entry.routeTemplate === '/control/keys' && entry.reasonCode === 'invalid_credentials'), JSON.stringify(data));
    assert.ok(data.some((entry) => entry.routeTemplate === '/control/v1/playground-keys' && entry.reasonCode === 'session_required'), JSON.stringify(data));
  });

  it('names the principal it refused; only a caller it could not identify goes unnamed', async () => {
    const narrow = await mintManagementKey(harness, [{ permissions: ['status.read'], scope: {} }]);
    assert.equal((await harness.request('/control/keys', { headers: bearer(narrow.token) })).status, 403);
    const member = await signIn(harness, MEMBER_USER);
    const forged = await harness.request('/control/v1/inference-keys', { method: 'POST', headers: { ...member, 'x-tokedex-csrf': 'forged' }, body: '{}' });
    assert.equal(await errorCode(forged), 'csrf_failed');
    assert.equal((await harness.request('/control/keys', { headers: { authorization: 'Bearer nope' } })).status, 401);

    // Journaled after the reply, never awaited by it.
    const actorOf = async (routeTemplate: string, reasonCode: string, id: string | null): Promise<Record<string, unknown> | undefined> => {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const found = (await harness.journal()).find((record) => {
          const data = record['data'] as { routeTemplate?: string; reasonCode?: string };
          const actor = record['actor'] as { id: string | null };
          return record['eventType'] === 'control.auth.denied' && data.routeTemplate === routeTemplate && data.reasonCode === reasonCode && actor.id === id;
        });
        if (found !== undefined) return found['actor'] as Record<string, unknown>;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return undefined;
    };
    assert.deepEqual(await actorOf('/control/keys', 'permission_denied', narrow.keyId), { kind: 'management_key', id: narrow.keyId, authMethod: 'bearer' });
    const session = await actorOf('/control/v1/inference-keys', 'csrf_failed', MEMBER_USER);
    assert.deepEqual([session?.['kind'], session?.['authMethod']], ['user', 'session']);
    assert.match(String(session?.['credentialId']), /^ses_/);
    assert.deepEqual(await actorOf('/control/keys', 'invalid_credentials', null), { kind: 'system', id: null, authMethod: 'none' });
  });

  it('answers the retired virtual-key routes as any path the table does not hold, even to the master key', async () => {
    const unmapped = await (await harness.request('/control/no-such-route', { method: 'POST', headers: bearer(MASTER_TOKEN), body: '{}' })).text();
    assert.match(unmapped, /"code":"permission_denied"/);
    for (const [method, path] of [['POST', '/control/virtual-keys'], ['GET', '/control/virtual-keys'], ['DELETE', '/control/virtual-keys/01J9ZX0000000000000000ABCD']] as const) {
      const response = await harness.request(path, { method, headers: bearer(MASTER_TOKEN), ...(method === 'POST' ? { body: '{}' } : {}) });
      assert.equal(response.status, 403, `${method} ${path}`);
      assert.equal(await response.text(), unmapped, `${method} ${path}`);
    }
  });
});

describe('control gate: a refusal never tells whether an id exists', () => {
  const UNKNOWN_WORKSPACE = 'ws_01J9ZX000000000000000N0NE1';
  /** A well-formed id of the same kind that names nothing. */
  const unknownLike = (id: string): string => `${id.slice(0, -4)}ZZZZ`;

  /** One call with a record that exists and with an id that names nothing. */
  type Probe = readonly [label: string, call: (id: string) => Promise<Response>, existing: string, unknown: string];

  let harness: AccessHarness;
  let nw: Northwind;
  let member: Api;
  let keyId: string;
  let budgetId: string;
  let inviteId: string;

  before(async () => {
    harness = await workspacesHarness();
    nw = await setUpNorthwind(harness);
    // Frank is an org Member and nothing else, so he holds no workspace permission anywhere.
    await ok(await nw.priya.put(`/control/v1/users/${FRANK}/role-assignments`, { assignments: [{ role: 'member' }] }));
    member = await as(harness, FRANK);
    await priceEveryCall(harness);
    keyId = (await mint(nw.priya, { name: 'search-bot', owner: { kind: 'service', workspaceId: nw.search } })).id;
    // A workspace key's own budget: in Search, but read only by who may read that key's spend.
    budgetId = String((await ok(await nw.priya.post('/control/v1/budgets', { target: { kind: 'key', id: keyId }, window: 'month', limit: '300.00' }), 201))['id']);
    inviteId = String((await ok(await nw.priya.post('/control/v1/invites', { target: { workspaceId: nw.search, role: 'developer' }, email: 'new@example.test' }), 201))['id']);
  });
  after(async () => {
    await harness.close();
  });

  /** The probe's two refusals, which must be the same bytes; the one error they share. */
  async function refusedAlike([label, call, existing, unknown]: Probe): Promise<{ readonly status: number; readonly error: Record<string, unknown> }> {
    const hit = await call(existing);
    const text = await hit.text();
    const miss = await call(unknown);
    assert.deepEqual([miss.status, await miss.text()], [hit.status, text], `${label}: an existing id and an unknown one are refused alike`);
    return { status: hit.status, error: (JSON.parse(text) as { error: Record<string, unknown> }).error };
  }

  /** A permission held nowhere: 403 naming it, whether the id exists or not. */
  async function deniedAlike(probe: Probe, permission: string): Promise<void> {
    const refused = await refusedAlike(probe);
    assert.deepEqual([refused.status, refused.error['code'], refused.error['permission']], [403, 'permission_denied', permission], probe[0]);
  }

  /** A permission held elsewhere: a record out of reach is the 404 an unknown id is. */
  async function hiddenAlike(probe: Probe): Promise<void> {
    const refused = await refusedAlike(probe);
    assert.deepEqual([refused.status, refused.error['code']], [404, 'not_found'], probe[0]);
  }

  it('answers an org Member the same 403, naming the permission, for every record a route names that it holds nowhere', async () => {
    const workspace = (label: string, call: Probe[1]): Probe => [label, call, nw.search, UNKNOWN_WORKSPACE];
    const named = (label: string, call: Probe[1], existing: string): Probe => [label, call, existing, unknownLike(existing)];
    const probes: readonly (readonly [Probe, string])[] = [
      [workspace('GET /workspaces/:id', (id) => member.get(`/control/v1/workspaces/${id}`)), 'workspaces.read'],
      [workspace('PATCH /workspaces/:id', (id) => member.patch(`/control/v1/workspaces/${id}`, { name: 'Renamed' })), 'workspaces.manage'],
      [workspace('PUT /workspaces/:id/guardrail', (id) => member.put(`/control/v1/workspaces/${id}/guardrail`, { guardrail: {} })), 'workspaces.manage'],
      [workspace('PUT /workspaces/:id/rules', (id) => member.put(`/control/v1/workspaces/${id}/rules`, { rules: {} })), 'workspace_rules.manage'],
      [workspace('POST /workspaces/:id/pause', (id) => member.post(`/control/v1/workspaces/${id}/pause`, {})), 'workspaces.manage'],
      [workspace('POST /workspaces/:id/resume', (id) => member.post(`/control/v1/workspaces/${id}/resume`, {})), 'workspaces.manage'],
      [workspace('POST /workspaces/:id/archive', (id) => member.post(`/control/v1/workspaces/${id}/archive`, {})), 'workspaces.manage'],
      [workspace('POST /workspaces/:id/restore', (id) => member.post(`/control/v1/workspaces/${id}/restore`, {})), 'workspaces.manage'],
      [workspace('PUT /workspaces/:id/idp-bindings', (id) => member.put(`/control/v1/workspaces/${id}/idp-bindings`, { bindings: [] })), 'idp_bindings.manage'],
      [workspace('GET /workspaces/:id/keys/:keyId/provenance', (id) => member.get(`/control/v1/workspaces/${id}/keys/${keyId}/provenance`)), 'workspaces.read'],
      [workspace('GET /workspaces/:id/spend-report', (id) => member.get(`/control/v1/workspaces/${id}/spend-report`)), 'spend.read'],
      [named('GET /inference-keys/:id', (id) => member.get(`/control/v1/inference-keys/${id}`), keyId), 'inference_keys.read'],
      [named('POST /inference-keys/:id/disable', (id) => member.post(`/control/v1/inference-keys/${id}/disable`, {}), keyId), 'inference_keys.manage'],
      [named('GET /spend/subject?keyId=', (id) => member.get(`/control/v1/spend/subject?keyId=${id}`), keyId), 'spend.read'],
      [named('GET /budgets/:id', (id) => member.get(`/control/v1/budgets/${id}`), budgetId), 'budgets.read'],
      [named('PATCH /budgets/:id', (id) => member.patch(`/control/v1/budgets/${id}`, { limit: '1.00' }), budgetId), 'budgets.manage'],
      [named('DELETE /invites/:id', (id) => member.delete(`/control/v1/invites/${id}`), inviteId), 'invites.create'],
      [named('PUT /users/:id/role-assignments', (id) => member.put(`/control/v1/users/${id}/role-assignments`, { assignments: [{ role: 'member' }] }), TARIQ), 'users.manage'],
      // A price override's id is `provider:model`, so an unknown one is guessable, not just confirmable.
      [['PATCH /pricing/overrides/:id', (id) => member.patch(`/control/v1/pricing/overrides/${id}`, { note: 'x' }), `${servedModel().provider}:${servedModel().upstream}`, `${servedModel().provider}:some-unpriced-model`], 'pricing.manage'],
    ];
    for (const [probe, permission] of probes) await deniedAlike(probe, permission);

    // Where the Member holds the permission somewhere (`self` over a person,
    // their own access tokens), a record out of reach is the 404 an unknown one is.
    await hiddenAlike(named('GET /users/:id', (id) => member.get(`/control/v1/users/${id}`), TARIQ));
    const adminKeyId = (await mintManagementKey(harness, [{ permissions: ['status.read'], scope: {} }])).keyId;
    await hiddenAlike(named('GET /management-keys/:id', (id) => member.get(`/control/v1/management-keys/${id}`), adminKeyId));
  });

  it('holds a workspace admin and a developer to it: 403 alike where they hold a permission nowhere, 404 alike where they hold it elsewhere', async () => {
    const tariq = await as(harness, TARIQ); // Support's admin, nothing in Search
    const dan = await as(harness, DAN); // a developer in Search, nothing in Support
    // workspaces.manage is never scoped, so no workspace role holds it anywhere.
    await deniedAlike(['admin: PATCH /workspaces/:id', (id) => tariq.patch(`/control/v1/workspaces/${id}`, { name: 'Renamed' }), nw.search, UNKNOWN_WORKSPACE], 'workspaces.manage');
    await deniedAlike(['admin: POST /workspaces/:id/archive', (id) => tariq.post(`/control/v1/workspaces/${id}/archive`, {}), nw.search, UNKNOWN_WORKSPACE], 'workspaces.manage');
    await hiddenAlike(['admin: GET /workspaces/:id', (id) => tariq.get(`/control/v1/workspaces/${id}`), nw.search, UNKNOWN_WORKSPACE]);
    await hiddenAlike(['admin: PUT /workspaces/:id/rules', (id) => tariq.put(`/control/v1/workspaces/${id}/rules`, { rules: {} }), nw.search, UNKNOWN_WORKSPACE]);

    await deniedAlike(['developer: PUT /workspaces/:id/rules', (id) => dan.put(`/control/v1/workspaces/${id}/rules`, { rules: {} }), nw.support, UNKNOWN_WORKSPACE], 'workspace_rules.manage');
    await deniedAlike(['developer: PATCH /budgets/:id', (id) => dan.patch(`/control/v1/budgets/${id}`, { limit: '1.00' }), budgetId, unknownLike(budgetId)], 'budgets.manage');
    await hiddenAlike(['developer: GET /workspaces/:id', (id) => dan.get(`/control/v1/workspaces/${id}`), nw.support, UNKNOWN_WORKSPACE]);
    await hiddenAlike(['developer: GET /budgets/:id', (id) => dan.get(`/control/v1/budgets/${id}`), budgetId, unknownLike(budgetId)]);
  });

  it('holds an admin key to it: 403 alike where it holds a permission nowhere, 404 alike where its scope stops short', async () => {
    const status = api(harness, bearer((await mintManagementKey(harness, [{ permissions: ['status.read'], scope: {} }])).token));
    await deniedAlike(['status key: GET /inference-keys/:id', (id) => status.get(`/control/v1/inference-keys/${id}`), keyId, unknownLike(keyId)], 'inference_keys.read');
    await deniedAlike(['status key: GET /workspaces/:id', (id) => status.get(`/control/v1/workspaces/${id}`), nw.search, UNKNOWN_WORKSPACE], 'workspaces.read');
    await deniedAlike(['status key: GET /budgets/:id', (id) => status.get(`/control/v1/budgets/${id}`), budgetId, unknownLike(budgetId)], 'budgets.read');

    const supportOnly = api(harness, bearer((await mintManagementKey(harness, [{ permissions: ['inference_keys.read', 'workspaces.read'], scope: { workspaceIds: [nw.support] } }])).token));
    await hiddenAlike(['Support key: GET /inference-keys/:id', (id) => supportOnly.get(`/control/v1/inference-keys/${id}`), keyId, unknownLike(keyId)]);
    await hiddenAlike(['Support key: GET /workspaces/:id', (id) => supportOnly.get(`/control/v1/workspaces/${id}`), nw.search, UNKNOWN_WORKSPACE]);
  });

  it('refuses a route held at install scope 403, and an invite target named in a body 404, whether the id exists or not', async () => {
    const tariq = await as(harness, TARIQ); // Support's admin: people administration in Support only
    await deniedAlike(['admin: POST /users/:id/disable', (id) => tariq.post(`/control/v1/users/${id}/disable`, {}), DAN, unknownLike(DAN)], 'users.manage');
    await deniedAlike(['admin: GET /users/:id/sessions', (id) => tariq.get(`/control/v1/users/${id}/sessions`), DAN, unknownLike(DAN)], 'users.read');
    // Holds budgets.manage over the budget itself, but an adjustment is install-wide.
    const searchBudgets = api(harness, bearer((await mintManagementKey(harness, [{ permissions: ['budgets.manage'], scope: { workspaceIds: [nw.search] } }])).token));
    await deniedAlike(['Search key: POST /budgets/:id/adjustments', (id) => searchBudgets.post(`/control/v1/budgets/${id}/adjustments`, { amount: '-1.00', reason: 'refund' }), budgetId, unknownLike(budgetId)], 'budgets.manage');

    // Anyone may read their own person, so a key granted nothing over people is answered 404 for every person.
    const status = api(harness, bearer((await mintManagementKey(harness, [{ permissions: ['status.read'], scope: {} }])).token));
    await hiddenAlike(['status key: GET /users/:id', (id) => status.get(`/control/v1/users/${id}`), DAN, unknownLike(DAN)]);
    const invite = (caller: Api) => (id: string): Promise<Response> => caller.post('/control/v1/invites', { target: { workspaceId: id, role: 'developer' }, email: 'probe@example.test' });
    await hiddenAlike(['member: POST /invites', invite(member), nw.search, UNKNOWN_WORKSPACE]);
    await hiddenAlike(['status key: POST /invites', invite(status), nw.search, UNKNOWN_WORKSPACE]);
  });

  it('refuses every entity row to a principal that holds its permission nowhere, whatever id it names', async () => {
    const permissions = ['status.read'];
    const granted = new Set<string>([...permissions, ...BASELINE_PERMISSIONS]);
    const holds = (requirement: PermissionRequirement): boolean => {
      if (typeof requirement === 'string') return requirement === 'authenticated' || requirement === 'self' || granted.has(requirement);
      return 'anyOf' in requirement ? requirement.anyOf.some(holds) : requirement.allOf.every(holds);
    };
    /** The first permission a requirement needs that the key holds nowhere: the one its refusal names. */
    const lacked = (requirement: PermissionRequirement): string | undefined => {
      if (holds(requirement)) return undefined;
      if (typeof requirement === 'string') return requirement;
      return ('anyOf' in requirement ? requirement.anyOf : requirement.allOf).map(lacked).find((missing) => missing !== undefined);
    };
    // A session-only row refuses a bearer key `session_required` before any
    // permission is weighed, so it would say nothing here; the Member's
    // session above meets the one such entity row (idp-bindings).
    const rows = ROUTE_TABLE.flatMap((row) => {
      const guard = row.guard;
      if (guard === undefined || 'byBody' in guard || guard.sessionOnly === true || RESOURCE_EXTRACTORS[guard.resource].kind !== 'entity') return [];
      const permission = lacked(guard.permission);
      return permission === undefined ? [] : [{ row, permission }];
    });
    assert.ok(rows.length > 30, `sanity: the table has its entity rows (${rows.length})`);
    const { token } = await mintManagementKey(harness, [{ permissions, scope: {} }]);
    for (const { row, permission } of rows) {
      // Ids that name nothing, which the gate never looks up for this key.
      const path = row.pattern.replace(/:[A-Za-z]+/g, (param) => (param === ':workspaceId' ? UNKNOWN_WORKSPACE : '01J9ZX0000000000000000ZZZZ'));
      const before = harness.decisions.length;
      const response = await harness.request(path, { method: row.method, headers: bearer(token), ...(row.method === 'GET' ? {} : { body: '{}' }) });
      const text = await response.text();
      assert.deepEqual(harness.decisions.slice(before).map((event) => [event.row, event.outcome]), [[row, 'refused']], `${row.method} ${path} was refused by its own row`);
      const { error } = JSON.parse(text) as { error: Record<string, unknown> };
      assert.deepEqual([response.status, error['code'], error['permission']], [403, 'permission_denied', permission], `${row.method} ${row.pattern}: ${text}`);
    }
  });
});

describe('control gate: faults and long-lived requests', () => {
  let harness: AccessHarness;
  before(async () => {
    harness = await accessHarness();
  });
  after(async () => {
    await harness.close();
  });

  it('answers an access store it cannot read with a 503 that names nothing of the store', async () => {
    const ephemeral = harness.store.ephemeral;
    const original = ephemeral.get;
    ephemeral.get = async () => {
      throw new AccessStoreUnavailableError('access store at /srv/secret/path/access.db is unavailable');
    };
    try {
      // A stranger's well-formed session cookie reaches the store before anyone is authenticated.
      const forged = { cookie: `${harness.plane.sessions.cookieName}=${mintAccessToken('ss').token}` };
      const response = await harness.request('/control/v1/me', { headers: forged });
      assert.equal(response.status, 503);
      const text = await response.text();
      assert.equal((JSON.parse(text) as { error: { code: string } }).error.code, 'access_store_unavailable');
      assert.doesNotMatch(text, /srv\/secret/);
    } finally {
      ephemeral.get = original;
    }
  });

  it('logs a store outage with its cause, once a minute however many requests it refuses', async () => {
    const outages = () => harness.warnings.filter((line) => /refused with 503/.test(line));
    // Past the minute the outage above was logged in.
    harness.now = T0 + STORE_OUTAGE_WARN_INTERVAL_MS;
    const already = outages().length;
    const commit = harness.store.commit;
    harness.store.commit = async () => {
      throw new AccessStoreUnavailableError('access store at /srv/access.db is unavailable', { cause: new Error('SQLITE_IOERR: disk I/O error') });
    };
    const mint = () => harness.request('/control/v1/inference-keys', { method: 'POST', headers: bearer(MASTER_TOKEN), body: JSON.stringify({ name: 'ci', allowedModels: null }) });
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) assert.equal((await mint()).status, 503);
      const logged = outages().slice(already);
      assert.equal(logged.length, 1, 'three refusals, one line');
      assert.match(logged[0]!, /access store cannot be read or written .*: access store at \/srv\/access\.db is unavailable: SQLITE_IOERR: disk I\/O error$/);
      harness.now += STORE_OUTAGE_WARN_INTERVAL_MS;
      assert.equal((await mint()).status, 503);
      assert.equal(outages().length - already, 2, 'a minute later it is logged again');
    } finally {
      harness.store.commit = commit;
      harness.now = T0;
    }
  });

  it('re-judges a request it allowed: a revoked session or a disabled key no longer passes', async () => {
    const root = new Hono();
    root.use('/control/*', harness.plane.gate.middleware);
    const opened: Context[] = [];
    root.get('/control/v1/events/stream', (c) => {
      opened.push(c);
      return c.body(null, 204);
    });
    const open = async (headers: Record<string, string>): Promise<Context> => {
      const response = await root.request(`${ORIGIN}/control/v1/events/stream`, { headers });
      assert.equal(response.status, 204, await response.text());
      return opened.at(-1)!;
    };

    const session = await signIn(harness, null);
    const bySession = await open(session);
    assert.equal(await harness.plane.gate.stillAuthorized(bySession), true);
    const current = (await json(await harness.request('/control/v1/sessions', { headers: session })))['data'] as { id: string; current: boolean }[];
    const ended = await harness.request(`/control/v1/sessions/${current.find((view) => view.current)!.id}`, { method: 'DELETE', headers: session });
    assert.equal(ended.status, 200);
    assert.equal(await harness.plane.gate.stillAuthorized(bySession), false);

    const auditor = await mintManagementKey(harness, [{ permissions: ['audit.read'], scope: {} }]);
    const byKey = await open(bearer(auditor.token));
    assert.equal(await harness.plane.gate.stillAuthorized(byKey), true);
    assert.equal((await harness.request(`/control/v1/management-keys/${auditor.keyId}/disable`, { method: 'POST', headers: bearer(MASTER_TOKEN) })).status, 200);
    assert.equal(await harness.plane.gate.stillAuthorized(byKey), false);
  });

  it('judges a write again when a commit lands while it waits its turn, so a key revoked meanwhile writes nothing', async () => {
    const ops = await mintManagementKey(harness, [{ permissions: ['inference_keys.manage'], scope: {} }]);
    const mint = (name: string) => harness.request('/control/v1/inference-keys', {
      method: 'POST',
      headers: bearer(ops.token),
      body: JSON.stringify({ name, owner: { kind: 'service', workspaceId: DEFAULT_WORKSPACE_ID }, allowedModels: null }),
    });
    assert.equal((await mint('ops-before')).status, 201);
    // Access writes wait their turn behind this until it is released.
    let release!: () => void;
    const held = harness.runtime.service.serialiser.run(() => new Promise<void>((resolve) => (release = resolve)));
    const from = harness.decisions.length;
    const revoking = harness.request(`/control/v1/management-keys/${ops.keyId}/revoke`, { method: 'POST', headers: bearer(MASTER_TOKEN), body: '{}' });
    await turns();
    // Judged now, while the revocation waits ahead of it.
    const minting = mint('ops-raced');
    await turns();
    release();
    await held;
    assert.equal((await revoking).status, 200);
    const raced = await minting;
    assert.deepEqual(harness.decisions.slice(from).map((decision) => decision.outcome), ['allowed', 'allowed'], 'the gate let both through');
    assert.equal(raced.status, 401, await raced.text());
    assert.equal((await harness.store.load({ namespaces: ['access'] })).keys.some((key) => key.name === 'ops-raced'), false);
  });

  it('judges a session again where its write waits, without waiting on itself, when a commit ends it meanwhile', async () => {
    const member = { ...(await signIn(harness, OTHER_MEMBER)), 'content-type': 'application/json' };
    const admin = { ...(await signIn(harness, ADMIN_USER)), 'content-type': 'application/json' };
    const mint = () => harness.request('/control/v1/playground-keys', { method: 'POST', headers: member, body: JSON.stringify({ workspaceId: 'ws_default', allowedModels: [accessModels().model] }) });
    assert.equal((await mint()).status, 201);
    let release!: () => void;
    const held = harness.runtime.service.serialiser.run(() => new Promise<void>((resolve) => (release = resolve)));
    const from = harness.decisions.length;
    // Ends every session by its epoch, leaving the session's record in place.
    const ending = harness.request('/control/v1/identity-settings/sign-out-everyone', { method: 'POST', headers: admin, body: '{}' });
    await turns();
    const minting = mint();
    await turns();
    release();
    await held;
    const ended = await ending;
    assert.equal(ended.status, 200, await ended.text());
    const raced = await minting;
    assert.deepEqual(harness.decisions.slice(from).map((decision) => decision.outcome), ['allowed', 'allowed'], 'the gate let both through');
    assert.equal(raced.status, 401, await raced.text());
  });
});
