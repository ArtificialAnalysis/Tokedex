// `/v1` with user management off and on.
//
// Keys are minted, rotated, disabled and suspended through the real access
// service over the workspaces model, and the gateway reads them only through the
// holder it is handed, as the standalone runtime wires it. An org policy here
// adds one model ceiling so an access key is seen obeying workspace policy. One clock drives the service and the gateway, so
// expiry and grace are exercised without waiting.

import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';
import type { LookupAddress } from 'node:dns';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'vitest';
import {
  getAdapterRegistrySnapshot,
  getBehaviorContractRegistrySnapshot,
  getProjectionContractRegistrySnapshot,
  getRoutingStrategyRegistrySnapshot,
} from '@tokedex/provider-runtime-assets/compiled-authority';
const ADAPTER_REGISTRY_SNAPSHOT = getAdapterRegistrySnapshot();
const BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT = getBehaviorContractRegistrySnapshot();
const PROJECTION_CONTRACT_REGISTRY_SNAPSHOT = getProjectionContractRegistrySnapshot();
const ROUTING_STRATEGY_REGISTRY_SNAPSHOT = getRoutingStrategyRegistrySnapshot();
import { OPERATOR_PROVIDER_ID } from '@tokedex/custom-models';
import { createInMemoryAccessStore, type AccessStore } from '@tokedex/ports';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import type { Hono } from 'hono';
import { mintAccessToken, mintAccessTokenFor } from '../auth/access-token.js';
import { INFERENCE_KEY_DENIAL_MESSAGES, OPERATOR_INVENTORY_REFUSAL, type InferenceKeyDenial } from '../auth/access-types.js';
import { MASTER_KEY_ON_V1_REFUSAL } from '../auth/authenticate.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { generateKeyId } from '../auth/key-id.js';
import { mintVirtualKey } from '../auth/virtual-key-verifier.js';
import { createCompiledGatewayApp } from '../compiled/app.js';
import { TRUST_HEADER } from '../compiled/app/response-headers.js';
import { createCompiledGatewayDepsFromStore } from '../compiled/from-store.js';
import { narrowOperatorDeclarations } from '../compiled/operator/declarations.js';
import { createOperatorServing } from '../compiled/operator/serving.js';
import { compiledOpenAiChatBinding } from '../compiled/standard-bindings.js';
import type { VirtualKey } from '../config/types.js';
import { userManagementOver } from '../limits/limits.fixtures.js';
import type { GatewayUserManagement } from '../limits/port.js';
import type { GatewayObservability, ObservabilityRequestContext } from '../observability/observability-recorder.js';
import { POISON_VERIFIER_ROOT_DIR, VERIFIER_ROOT_DIR_ENV, testEnv } from '../test-env.fixtures.js';
import { DEFAULT_WORKSPACE_ID, defaultWorkspace } from './workspaces/model.js';
import { MODEL_ACCESS_KIND, ORG_POLICY_KIND, PROVIDER_ACCESS_KIND, WORKSPACE_KIND } from './workspaces/state.js';
import { INFERENCE_DRAFT, MASTER as MASTER_PRINCIPAL, mintInferenceKey, workspacesService } from './access.fixtures.js';
import { accessModels, assignmentEntity, userEntity, workspaceEntity } from './control-plane.fixtures.js';
import { testCatalogueInstalledAuthority } from '../compiled/installed-authority.fixtures.js';
import { testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { selectGroup, selectGroups, traits } from '../../../provider-configuration/src/catalogue-traits.fixtures.js';
import { FALLBACK_NAMED_ID } from '../../../provider-configuration/src/provider-managed-fallback.fixtures.js';
import type { ControlPrincipal, KeyDraft } from './contract/index.js';
import type { AccessService } from './service.js';
import type { CoarseUsageRecorder } from './usage-recorder.js';

const ENV = testEnv({ OPENAI_API_KEY: 'sk-test', GEMINI_API_KEY: 'gemini-test' });
const MASTER = 'data-plane-master';
const T0 = 1_900_000_000_000;
const WORKSPACE = 'ws_01J9ZX0000000000000000EEE2';
const TEAM = 'ws_01J9ZX0000000000000000TEAM';
const HOLDER = 'usr_01J9ZX0000000000000000EEE1';

// ── The gateway ───────────────────────────────────────────────────────────────

type Wire = 'chat' | 'responses' | 'messages' | 'google';

const WIRES: readonly Wire[] = ['chat', 'responses', 'messages', 'google'];
// Not defaultTestAuthority(): this file also reads testCatalogue() directly, so its authority must be that catalogue's.
const installed = testCatalogueInstalledAuthority();
const { model: KEY_MODEL, otherModel: CEILING_ONLY } = accessModels(installed);
/** What the org policy's ceiling layer admits. */
const CEILING: readonly string[] = [KEY_MODEL, CEILING_ONLY];
/** Served, and outside the ceiling. */
const OUTSIDE = selectGroups(testCatalogue(), traits.onProvider('openai'), traits.onProviderApi('openai-chat-completions'), traits.onClientDialect('openai.chat-completions'))
  .find((view) => !view.group.publicModelId.startsWith('aa/'))!.group.publicModelId;
/** The operator inventory route, which inference keys may not read. */
const INVENTORY_PATH = '/v1/compiled/groups';

/** Each wire's discovery ids for a principal that may use exactly these models: one entry per installed client dialect serving the model. */
function listedAs(models: readonly string[]): readonly string[] {
  return models.flatMap((model) => [model, model, model, model]).sort();
}

const GOOGLE_RESPONSE = {
  responseId: 'google-1',
  modelVersion: KEY_MODEL,
  candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'hi there' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 2, totalTokenCount: 4 },
};

let upstreamCalls = 0;
const upstream = (body: unknown): typeof fetch => async () => {
  upstreamCalls += 1;
  return Response.json(body);
};

/** The installed test authority, with its fixed HTTP bindings. */
function compiledAuthority() {
  return installed.authority;
}

function build({ userManagement, now, virtualKeys }: { readonly userManagement?: GatewayUserManagement; readonly now: () => number; readonly virtualKeys?: readonly VirtualKey[] }): Hono {
  const deps = createCompiledGatewayDepsFromStore({
    state: {
      config: {
        server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV) },
        ...(virtualKeys === undefined ? {} : { virtualKeys: [...virtualKeys] }),
      },
    },
    baseEnv: ENV,
    authority: compiledAuthority(), installed: compiledAuthority(),
    fetchImpl: upstream(GOOGLE_RESPONSE),
    now,
    logger: () => undefined,
    ...(userManagement === undefined ? {} : { userManagement }),
  });
  return createCompiledGatewayApp(deps).app;
}

function request(app: Hono, wire: Wire, token: string, model = KEY_MODEL): Promise<Response> {
  if (wire === 'google') {
    return Promise.resolve(app.request(`/v1/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'x-goog-api-key': token, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    }));
  }
  const path = wire === 'chat' ? '/v1/chat/completions' : wire === 'responses' ? '/v1/responses' : '/v1/messages';
  const body = wire === 'chat'
    ? { model, messages: [{ role: 'user', content: 'hi' }] }
    : wire === 'responses'
      ? { model, input: 'hi', store: false }
      : { model, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] };
  return Promise.resolve(app.request(path, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }));
}

async function listed(app: Hono, token: string): Promise<readonly string[]> {
  const response = await app.request('/v1/models', { headers: { authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200, await response.clone().text());
  return ((await response.json()) as { data: { id: string }[] }).data.map((entry) => entry.id).sort();
}

// ── Expected envelopes: one per wire ─────────────────────────────────────────

function denialBody(wire: Wire, code: InferenceKeyDenial): unknown {
  const message = INFERENCE_KEY_DENIAL_MESSAGES[code];
  if (wire === 'messages') return { type: 'error', error: { type: 'permission_error', message, code } };
  if (wire === 'google') {
    return { error: { code: 403, status: 'PERMISSION_DENIED', message, details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: code.toUpperCase(), domain: 'tokedex' }] } };
  }
  return { error: { message, type: 'invalid_request_error', code } };
}

function invalidKeyBody(wire: Wire | 'models' | 'inventory', message = 'authentication failed'): unknown {
  if (wire === 'messages') return { type: 'error', error: { code: 'invalid_api_key', type: 'authentication_error', message } };
  if (wire === 'google') return { error: { code: 401, status: 'UNAUTHENTICATED', message } };
  return { error: { code: 'invalid_api_key', message, type: 'invalid_request_error' } };
}

async function assertBody(response: Response, status: number, body: unknown, label: string): Promise<string> {
  const text = await response.text();
  assert.equal(response.status, status, `${label}: ${text}`);
  assert.deepEqual(JSON.parse(text), body, label);
  return text;
}

// ── The workspaces model: its org policy and its people ─────────────────────

/** An org policy whose one layer is a model ceiling, which every key in every workspace is held to. */
async function setCeiling(service: AccessService, ceiling: readonly string[]): Promise<void> {
  await service.mutate(MASTER_PRINCIPAL, {
    action: 'policy.org_update',
    resource: { type: 'policy', id: 'cfg_default' },
    plan: (tx) => tx.entities.put(ORG_POLICY_KIND, 'cfg_default', { policy: { models: ceiling }, lockIdpBindings: false, policyRevision: 1 }),
  });
}

/** A store holding a person who develops in the Team workspace. */
async function storeWithHolder(): Promise<AccessStore> {
  const store = createInMemoryAccessStore();
  await store.commit('seed', [
    { op: 'put_entity', entity: userEntity(HOLDER, 'Eve'), expectedRevision: null },
    { op: 'put_entity', entity: workspaceEntity(TEAM, 'Team'), expectedRevision: null },
    { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000EEE1', HOLDER, 'workspace_developer', { workspaceId: TEAM }), expectedRevision: null },
  ]);
  return store;
}

/** A person's own key in the Team workspace: offered by the master key, then picked up by its holder, the only one its secret is revealed to. */
async function mintPersonalKey(service: AccessService, draft: Omit<KeyDraft, 'owner'>): Promise<{ readonly keyId: string; readonly token: string }> {
  const keyId = generateKeyId(T0);
  const resource = { type: 'inference_key', id: keyId };
  await service.mutate(MASTER_PRINCIPAL, {
    action: 'inference_key.create',
    resource,
    plan: (tx) => tx.keys.create({ ...draft, owner: { kind: 'personal', userId: HOLDER, workspaceId: TEAM } }, { keyId, secretless: true }),
  });
  const session: ControlPrincipal = {
    kind: 'user',
    userId: HOLDER,
    displayName: 'Eve',
    grants: [{ permissions: ['inference_keys.manage'], scope: { workspaceIds: [TEAM], self: true } }],
    via: { method: 'session', sessionId: 'ses_01J9ZX0000000000000000SES1', csrfToken: 'csrf', authenticatedAt: T0, credentialBinding: { kind: 'user', authEpoch: 0 } },
  };
  const { token } = await service.mutate(session, { action: 'inference_key.pickup', resource, plan: (tx) => tx.keys.issueFirstSecret(keyId) });
  return { keyId, token };
}

describe('/v1 with user management off', () => {
  it('serves the master key and a legacy key, and refuses an inference token as any unknown key', async () => {
    const legacy = mintVirtualKey(undefined, ENV);
    const app = build({ now: () => T0, virtualKeys: [{ ...legacy.entry, allowedModels: [KEY_MODEL] }] });
    for (const wire of WIRES) {
      assert.equal((await request(app, wire, MASTER)).status, 200, `${wire}: master`);
      assert.equal((await request(app, wire, legacy.token)).status, 200, `${wire}: legacy key`);
    }
    assert.ok((await listed(app, MASTER)).includes(OUTSIDE), 'the master key lists everything');
    const inference = mintAccessToken('ik', 0).token;
    for (const wire of WIRES) await assertBody(await request(app, wire, inference), 401, invalidKeyBody(wire), `${wire}: inference token`);
    assert.equal((await app.request(INVENTORY_PATH, { headers: { authorization: `Bearer ${MASTER}` } })).status, 200, 'the operator inventory serves the master key');
  });
});

describe('/v1 with user management on', async () => {
  let clock = T0;
  const now = () => clock;
  const legacy = mintVirtualKey(undefined, ENV);
  const legacyRow: VirtualKey = { ...legacy.entry, allowedModels: [KEY_MODEL] };
  const unscopedLegacy = mintVirtualKey(undefined, ENV);
  const legacyKeys = [legacyRow, unscopedLegacy.entry];
  const { service, holder } = await workspacesService({ now });
  await setCeiling(service, CEILING);
  const draft = { ...INFERENCE_DRAFT, allowedModels: [KEY_MODEL] };
  const keyAction = (action: string, keyId: string) => ({ action: `inference_key.${action}`, resource: { type: 'inference_key', id: keyId } });

  const active = await mintInferenceKey(service, draft);
  const rotating = await mintInferenceKey(service, draft);
  const rotated = await service.mutate(MASTER_PRINCIPAL, { ...keyAction('rotate', rotating.keyId), plan: (tx) => tx.keys.rotate(rotating.keyId, { grace: '1h' }) });
  const disabled = await mintInferenceKey(service, draft);
  await service.mutate(MASTER_PRINCIPAL, { ...keyAction('disable', disabled.keyId), plan: (tx) => tx.keys.disable(disabled.keyId) });
  const expiring = await mintInferenceKey(service, { ...draft, expiresAt: T0 + 60_000 });
  const acme = { ...defaultWorkspace(), slug: 'acme-corp', name: 'Acme Corp', purpose: 'project' as const };
  await service.mutate(MASTER_PRINCIPAL, {
    action: 'workspace.create',
    resource: { type: 'workspace', id: WORKSPACE },
    plan: (tx) => tx.entities.put(WORKSPACE_KIND, WORKSPACE, acme),
  });
  const suspended = await mintInferenceKey(service, { ...draft, owner: { kind: 'service', userId: null, workspaceId: WORKSPACE } });
  await service.mutate(MASTER_PRINCIPAL, {
    action: 'workspace.pause',
    resource: { type: 'workspace', id: WORKSPACE },
    plan: (tx) => tx.entities.put(WORKSPACE_KIND, WORKSPACE, { ...acme, status: 'paused' }),
  });
  const userManagement = await userManagementOver(holder, now);
  const app = build({ userManagement, now, virtualKeys: legacyKeys });

  it('serves an active inference key on every wire, and notes the use of its generation', async () => {
    clock = T0;
    (holder.usage as CoarseUsageRecorder).drain(clock);
    for (const wire of WIRES) assert.equal((await request(app, wire, active.token)).status, 200, wire);
    assert.deepEqual((holder.usage as CoarseUsageRecorder).drain(clock).map((use) => [use.keyId, use.generation]), [[active.keyId, 0]]);
    const viaApiKey = await app.request('/v1/models', { headers: { 'x-api-key': active.token } });
    assert.equal(viaApiKey.status, 200, 'discovery takes the key as x-api-key too');
  });

  it('serves both secrets of a rotated key inside the grace window', async () => {
    clock = T0;
    for (const wire of WIRES) {
      assert.equal((await request(app, wire, rotated.token)).status, 200, `${wire}: new secret`);
      assert.equal((await request(app, wire, rotating.token)).status, 200, `${wire}: old secret`);
    }
  });

  it('answers a verified key\'s own state with a 403 naming the state and nobody, identically across wires', async () => {
    clock = T0 + 120_000;
    const cases: readonly [string, InferenceKeyDenial][] = [[disabled.token, 'key_disabled'], [expiring.token, 'key_expired'], [suspended.token, 'key_suspended']];
    const calls = upstreamCalls;
    for (const [token, code] of cases) {
      for (const wire of WIRES) {
        const text = await assertBody(await request(app, wire, token), 403, denialBody(wire, code), `${wire}: ${code}`);
        assert.doesNotMatch(text, /Acme|ws_|owner|workspace/i, 'a denial never names an owner, client or workspace');
      }
      assert.equal((await app.request('/v1/models', { headers: { authorization: `Bearer ${token}` } })).status, 403, `/v1/models: ${code}`);
    }
    assert.equal(upstreamCalls, calls, 'no refused request reaches a provider');
  });

  it('answers every other credential with one byte-identical 401 per route, and tells the master key what to send instead', async () => {
    clock = T0 + 2 * 3_600_000;
    const badChecksum = `${active.token.slice(0, -1)}${active.token.endsWith('A') ? 'B' : 'A'}`;
    const credentials: readonly [string, string][] = [
      ['a wrong master key', `${MASTER}-not`],
      ['a management key', mintAccessToken('mk', 0).token],
      ['a management key named like an inference key', mintAccessTokenFor('mk', active.keyId).token],
      ['an unknown inference key', mintAccessToken('ik', 0).token],
      ['a bad checksum', badChecksum],
      ['a wrong secret', mintAccessTokenFor('ik', active.keyId).token],
      ['a secret whose grace has ended', rotating.token],
      ['a wrong secret for a disabled key', mintAccessTokenFor('ik', disabled.keyId).token],
      ['a legacy key the store has never seen', mintVirtualKey(undefined, ENV).token],
    ];
    const calls = upstreamCalls;
    const routes: readonly (readonly [Wire | 'models' | 'inventory', (token: string) => Promise<Response>])[] = [
      ...WIRES.map((wire) => [wire, (token: string) => request(app, wire, token)] as const),
      ['models', (token) => Promise.resolve(app.request('/v1/models', { headers: { authorization: `Bearer ${token}` } }))],
      // Discovery takes the Anthropic SDK's header too, and holds it to the same keys.
      ['models', (token) => Promise.resolve(app.request('/v1/models', { headers: { 'x-api-key': token } }))],
      ['inventory', (token) => Promise.resolve(app.request(INVENTORY_PATH, { headers: { authorization: `Bearer ${token}` } }))],
    ];
    for (const [route, send] of routes) {
      const bodies = new Set<string>();
      for (const [label, token] of credentials) bodies.add(await assertBody(await send(token), 401, invalidKeyBody(route), `${route}: ${label}`));
      assert.equal(bodies.size, 1, `${route}: one byte-identical body`);
      // Only the master key's holder can earn these words.
      await assertBody(await send(MASTER), 401, invalidKeyBody(route, MASTER_KEY_ON_V1_REFUSAL), `${route}: the master key`);
    }
    assert.equal(upstreamCalls, calls);
    assert.equal((await request(app, 'chat', rotated.token)).status, 200, 'the current secret outlives the old one\'s grace');
  });

  it('evaluates every model layer per request, and lists only what they all admit', async () => {
    clock = T0;
    // The key's own list and the org's ceiling both admit it.
    assert.deepEqual(await listed(app, active.token), listedAs([KEY_MODEL]));
    for (const model of [CEILING_ONLY, OUTSIDE]) {
      for (const wire of WIRES) assert.equal((await request(app, wire, active.token, model)).status, 403, `${wire}: ${model} is outside the key's own layer`);
    }
  });

  it('keeps a key\'s continuations its own across a rotation', async () => {
    clock = T0;
    const store = async (token: string, previous?: string): Promise<Response> => app.request('/v1/responses', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: KEY_MODEL, input: 'hi', store: true, ...(previous === undefined ? {} : { previous_response_id: previous }) }),
    });
    const first = await store(rotating.token);
    assert.equal(first.status, 200, await first.clone().text());
    const { id } = (await first.json()) as { id: string };
    assert.equal((await store(active.token, id)).status, 404, 'another key cannot continue it');
    const continued = await store(rotated.token, id);
    assert.equal(continued.status, 200, `the same key under its new secret continues it: ${await continued.clone().text()}`);
  });

  it('refuses a tokedex_vk_ config key as any unknown key: only the access snapshot authenticates', async () => {
    clock = T0;
    for (const token of [legacy.token, unscopedLegacy.token]) {
      for (const wire of WIRES) assert.equal((await request(app, wire, token)).status, 401, wire);
    }
  });

  it('refuses an inference key the operator inventory, pointing at the control plane', async () => {
    clock = T0;
    await assertBody(
      await app.request(INVENTORY_PATH, { headers: { authorization: `Bearer ${active.token}` } }),
      403,
      { error: { code: 'permission_denied', message: OPERATOR_INVENTORY_REFUSAL, type: 'invalid_request_error' } },
      'inventory',
    );
    assert.match(OPERATOR_INVENTORY_REFUSAL, /\/control\/v1\/catalogue\//);
  });
});

describe('/v1 observability labels and attribution with user management on', () => {
  /** What each observed request was labelled as, served or refused. */
  function capture(): { readonly observability: GatewayObservability; readonly contexts: ObservabilityRequestContext[] } {
    const contexts: ObservabilityRequestContext[] = [];
    return {
      contexts,
      observability: {
        sinkFor: (context) => (contexts.push(context), undefined),
        recordGatewayRequestOutcome: (context) => void contexts.push(context),
      },
    };
  }

  it('names no key in a compiled refusal before one is identified, without an HMAC or a fingerprint', async () => {
    const { holder } = await workspacesService({ now: () => T0 });
    const { observability, contexts } = capture();
    // No verifier root: any HMAC throws, and the outcome would go unrecorded.
    const noRoot = { GEMINI_API_KEY: 'gemini-test', [VERIFIER_ROOT_DIR_ENV]: POISON_VERIFIER_ROOT_DIR };
    const app = createCompiledGatewayApp(createCompiledGatewayDepsFromStore({
      state: { config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV) } } },
      baseEnv: noRoot,
      authority: compiledAuthority(), installed: compiledAuthority(),
      fetchImpl: upstream(GOOGLE_RESPONSE),
      now: () => T0,
      logger: () => undefined,
      observability,
      observabilityEnabled: true,
      userManagement: await userManagementOver(holder, () => T0),
    })).app;
    // Credentials spelled as access tokens; a bare one would be checked against the master key, at one HMAC.
    for (const token of [mintAccessToken('ik', 0).token, mintAccessToken('mk', 0).token]) {
      const response = await request(app, 'chat', token);
      await assertBody(response, 401, invalidKeyBody('chat'), 'refused');
    }
    assert.equal(contexts.length, 2, 'both refusals were recorded, so no HMAC ran');
    for (const context of contexts) {
      assert.equal(context.keyLabel, undefined, 'a refused request names no key');
      assert.equal(context.keyHash, undefined, 'no fingerprint is taken of what the caller sent');
      assert.equal(context.attribution, undefined);
    }
  });

  it('names a served key by its id and attributes it to its owner and container', async () => {
    const { service, holder } = await workspacesService({ store: await storeWithHolder(), now: () => T0 });
    const { keyId, token } = await mintPersonalKey(service, { ...INFERENCE_DRAFT, allowedModels: [KEY_MODEL] });
    const { observability, contexts } = capture();
    const userManagement = await userManagementOver(holder, () => T0);
    const app = createCompiledGatewayApp(createCompiledGatewayDepsFromStore({
      state: { config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV) } } },
      baseEnv: ENV, authority: compiledAuthority(), installed: compiledAuthority(), fetchImpl: upstream(GOOGLE_RESPONSE), now: () => T0, logger: () => undefined,
      observability, observabilityEnabled: true, traceByDefault: true, userManagement,
    })).app;
    const response = await request(app, 'chat', token);
    assert.equal(response.status, 200, await response.text());
    assert.ok(contexts.length > 0, 'observed');
    for (const context of contexts) {
      assert.equal(context.keyLabel, keyId);
      assert.equal(context.keyHash, undefined, 'the key id replaces the fingerprint, and its HMAC');
      assert.deepEqual(context.attribution, { keyId, userId: HOLDER, workspaceId: TEAM, principalKind: 'personal' });
    }
  });
});

describe('custom models with user management on', () => {
  it('serves an unreviewed custom model only when the key or inherited policy names it, and keeps its status off /v1', async () => {
    let calls = 0;
    const server = createServer((incoming, outgoing) => {
      incoming.resume();
      incoming.on('end', () => {
        calls += 1;
        outgoing.setHeader('content-type', 'application/json');
        outgoing.end(JSON.stringify({
          id: 'chatcmpl-operator', object: 'chat.completion', created: 1, model: 'Qwen/Qwen2.5-7B-Instruct',
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'hi' } }],
          usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 },
        }));
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    const env = testEnv({ AA_OPERATOR_KEY_VLLM: 'operator-secret', OPENAI_API_KEY: 'sk-test' });
    const policy = { allowPrivateNetworkOrigins: true };
    const toLoopback = (_hostname: string, _options: unknown, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => {
      callback(null, [{ address: '127.0.0.1', family: 4 }]);
    };
    const operator = createOperatorServing({
      models: narrowOperatorDeclarations(
        [{ publicModelId: 'my-qwen', protocol: 'openai.chat-completions', baseUrl: `http://vllm.test:${port}`, upstreamModelId: 'Qwen/Qwen2.5-7B-Instruct', credential: { environment: 'AA_OPERATOR_KEY_VLLM' } }],
        { policy, reservedCredentialNames: new Set(), custody: false },
      ),
      reviewedAddresses: (installed.authority.input as CompiledProviderConfiguration).deploymentGroups.map((group) => group.publicModelId),
      bindings: [compiledOpenAiChatBinding()],
      snapshots: {
        adapterRegistry: ADAPTER_REGISTRY_SNAPSHOT,
        projectionContractRegistry: PROJECTION_CONTRACT_REGISTRY_SNAPSHOT,
        routingStrategyRegistry: ROUTING_STRATEGY_REGISTRY_SNAPSHOT,
        behaviorContractRegistry: BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT,
      },
      credentials: { reserved: new Set(), state: undefined, baseEnv: env },
      egress: { policy, resolve: toLoopback },
    });
    const { service, holder } = await workspacesService({ now: () => T0 });
    const unrestricted = await mintInferenceKey(service, { ...INFERENCE_DRAFT, allowedModels: null });
    const named = await mintInferenceKey(service, { ...INFERENCE_DRAFT, allowedModels: ['my-qwen'] });
    const { app } = createCompiledGatewayApp({
      ...createCompiledGatewayDepsFromStore({
        state: { config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, env) } } },
        baseEnv: env,
        authority: compiledAuthority(), installed: compiledAuthority(),
        now: () => T0,
        logger: () => undefined,
        userManagement: await userManagementOver(holder, () => T0),
      }),
      operator,
    });
    const chat = (token: string) => app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'my-qwen', messages: [{ role: 'user', content: 'Hi' }] }),
    });
    const listed = async (token: string) => ((await (await app.request('/v1/models', { headers: { authorization: `Bearer ${token}` } })).json()) as { data: { id: string; trust?: string }[] }).data
      .filter((entry) => entry.trust === 'unreviewed').map((entry) => entry.id);
    try {
      assert.equal((await chat(unrestricted.token)).status, 403, 'an implicit all-models grant does not reach unreviewed models');
      const served = await chat(named.token);
      assert.equal(served.status, 200, await served.clone().text());
      assert.equal(served.headers.get(TRUST_HEADER), 'unreviewed');
      assert.deepEqual(await listed(unrestricted.token), []);
      assert.deepEqual(await listed(named.token), ['my-qwen']);
      const status = await app.request('/v1/compiled/custom-models', { headers: { authorization: `Bearer ${named.token}` } });
      assert.deepEqual([status.status, (await status.json() as { error: { message: string } }).error.message], [403, OPERATOR_INVENTORY_REFUSAL]);
      assert.equal(calls, 1);

      await setCeiling(service, ['my-qwen']);
      const inherited = await chat(unrestricted.token);
      assert.equal(inherited.status, 200, await inherited.clone().text());
      assert.deepEqual(await listed(unrestricted.token), ['my-qwen'], 'an inherited model policy explicitly grants the custom model');
      assert.equal(calls, 2);

      await setCeiling(service, [KEY_MODEL]);
      assert.equal((await chat(named.token)).status, 403, 'a key’s explicit scope cannot bypass an inherited model policy');
      assert.deepEqual(await listed(named.token), []);
      assert.equal(calls, 2, 'a policy refusal never reaches the custom endpoint');
    } finally {
      await operator.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('refuses a custom model where its provider is off with the usual 403 and leaves it out of /v1/models: a reviewed provider\'s API is that provider\'s, any other server Custom endpoints', async () => {
    let calls = 0;
    const server = createServer((incoming, outgoing) => {
      incoming.resume();
      incoming.on('end', () => {
        calls += 1;
        outgoing.setHeader('content-type', 'application/json');
        outgoing.end(JSON.stringify({
          id: 'chatcmpl-operator', object: 'chat.completion', created: 1, model: 'served-upstream',
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'hi' } }],
          usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 },
        }));
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    // A reviewed provider's API, as a fine-tune on it would name it.
    const reviewed = (installed.authority.input as CompiledProviderConfiguration).deployments.find((deployment) => deployment.providerApiOrigin.startsWith('https://') && !deployment.providerApiOrigin.includes('{'))!;
    const provider = reviewed.providerId;
    const env = testEnv({ AA_OPERATOR_KEY_SELF: 'operator-secret', AA_OPERATOR_KEY_TUNE: 'operator-secret' });
    const policy = { allowPrivateNetworkOrigins: true };
    const toLoopback = (_hostname: string, _options: unknown, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => {
      callback(null, [{ address: '127.0.0.1', family: 4 }]);
    };
    const operator = createOperatorServing({
      models: narrowOperatorDeclarations([
        { publicModelId: 'self-hosted', protocol: 'openai.chat-completions', baseUrl: `http://vllm.test:${port}`, upstreamModelId: 'served-upstream', credential: { environment: 'AA_OPERATOR_KEY_SELF' } },
        { publicModelId: 'provider-tune', protocol: 'openai.chat-completions', baseUrl: new URL(reviewed.providerApiOrigin).origin, upstreamModelId: 'tuned-upstream', credential: { environment: 'AA_OPERATOR_KEY_TUNE' } },
      ], { policy, reservedCredentialNames: new Set(), custody: false }),
      reviewedAddresses: (installed.authority.input as CompiledProviderConfiguration).deploymentGroups.map((group) => group.publicModelId),
      bindings: [compiledOpenAiChatBinding()],
      snapshots: {
        adapterRegistry: ADAPTER_REGISTRY_SNAPSHOT,
        projectionContractRegistry: PROJECTION_CONTRACT_REGISTRY_SNAPSHOT,
        routingStrategyRegistry: ROUTING_STRATEGY_REGISTRY_SNAPSHOT,
        behaviorContractRegistry: BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT,
      },
      credentials: { reserved: new Set(), state: undefined, baseEnv: env },
      egress: { policy, resolve: toLoopback },
    });
    const { service, holder } = await workspacesService({ now: () => T0 });
    const owner = { kind: 'service', userId: null, workspaceId: DEFAULT_WORKSPACE_ID } as const;
    const key = await mintInferenceKey(service, { ...INFERENCE_DRAFT, owner, allowedModels: ['self-hosted', 'provider-tune'] });
    const elsewhere = await mintInferenceKey(service, { ...INFERENCE_DRAFT, owner, allowedModels: [KEY_MODEL] });
    const { app } = createCompiledGatewayApp({
      ...createCompiledGatewayDepsFromStore({
        state: { config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, env) } } },
        baseEnv: env,
        authority: compiledAuthority(), installed: compiledAuthority(),
        now: () => T0,
        logger: () => undefined,
        userManagement: await userManagementOver(holder, () => T0),
      }),
      operator,
    });
    const chat = (token: string, model: string) => app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Hi' }] }),
    });
    const listed = async (token = key.token) => ((await (await app.request('/v1/models', { headers: { authorization: `Bearer ${token}` } })).json()) as { data: { id: string; trust?: string }[] }).data
      .filter((entry) => entry.trust === 'unreviewed').map((entry) => entry.id).sort();
    // Off in the Default workspace, where the key is: on only in another.
    const restrict = (providerId: string, workspaceIds: readonly string[] | null, entityId: string) => service.mutate(MASTER_PRINCIPAL, {
      action: 'policy.org_update',
      resource: { type: 'policy', id: 'cfg_default' },
      plan: (tx) => tx.entities.put(PROVIDER_ACCESS_KIND, entityId, { providerId, workspaceIds }),
    });
    // The 403 a key gets for a model it may not call.
    const usual = await chat(elsewhere.token, 'self-hosted');
    assert.equal(usual.status, 403);
    const usualBody = await usual.json();
    try {
      assert.deepEqual(await listed(), ['provider-tune', 'self-hosted']);
      assert.equal((await chat(key.token, 'self-hosted')).status, 200);

      await restrict(provider, [TEAM], 'pac_01J9ZX0000000000000000EEE1');
      const tune = await chat(key.token, 'provider-tune');
      assert.equal(tune.status, 403);
      assert.deepEqual(await tune.json(), usualBody, 'the usual refusal, naming no provider');
      assert.deepEqual(await listed(), ['self-hosted'], 'a custom model on the provider\'s API is the provider\'s');
      assert.equal((await chat(key.token, 'self-hosted')).status, 200, 'a custom model on another server is not');

      await restrict(OPERATOR_PROVIDER_ID, [TEAM], 'pac_01J9ZX0000000000000000EEE2');
      const selfHosted = await chat(key.token, 'self-hosted');
      assert.equal(selfHosted.status, 403);
      assert.deepEqual(await selfHosted.json(), usualBody);
      assert.deepEqual(await listed(), []);

      // Custom endpoints off and the provider on again: the custom model on the provider's API is the provider's, so it is dispatched.
      await restrict(provider, null, 'pac_01J9ZX0000000000000000EEE1');
      assert.deepEqual(await listed(), ['provider-tune']);
      // Dispatched, not refused: the provider's API is not reachable from this test, so its upstream is unavailable.
      const dispatched = await chat(key.token, 'provider-tune');
      assert.deepEqual([dispatched.status, ((await dispatched.json()) as { error: { code: string } }).error.code], [503, 'provider_unavailable']);

      await restrict(OPERATOR_PROVIDER_ID, null, 'pac_01J9ZX0000000000000000EEE2');
      assert.equal((await chat(key.token, 'self-hosted')).status, 200, 'served again once Custom endpoints is on there');
      assert.deepEqual(await listed(), ['provider-tune', 'self-hosted']);
      assert.equal(calls, 3, 'no refused call reached a server');
      const selected = await mintInferenceKey(service, { ...INFERENCE_DRAFT, owner, allowedModels: ['self-hosted'], allowedProviders: [provider] });
      const scoped = await chat(selected.token, 'self-hosted');
      assert.equal(scoped.status, 403);
      assert.match(await scoped.text(), /this API key \(key\)/u);
      assert.equal(calls, 3, 'a Selected key never contacts the unreviewed endpoint');
      assert.deepEqual(await listed(selected.token), [], 'an explicitly scoped custom model is hidden when its provider cannot be proved');
      await service.mutate(MASTER_PRINCIPAL, {
        action: 'policy.org_update', resource: { type: 'policy', id: 'cfg_default' },
        plan: (tx) => tx.entities.put(ORG_POLICY_KIND, 'cfg_default', { policy: { providers: [provider] }, lockIdpBindings: false, policyRevision: 1 }),
      });
      const narrowedAll = await chat(key.token, 'self-hosted');
      assert.equal(narrowedAll.status, 403);
      assert.match(await narrowedAll.text(), /organization policy \(org\)/u);
      assert.equal(calls, 3, 'a policy-narrowed All key also fails closed');
      assert.deepEqual(await listed(), [], 'policy-narrowed All also hides unprovable custom entries');
    } finally {
      await operator.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('provider-managed fallbacks with user management on', () => {
  // The source serves a named-fallback Messages Group; the target is the first model its fallback-target domain names.
  const catalogue = testCatalogue();
  const source = selectGroup(catalogue, traits.namedFallback, traits.onClientDialect('anthropic.messages'));
  const targetDomainId = singleWireOperation(source.group).effectiveBehaviorBindings.find((binding) => binding.behaviorContractId === FALLBACK_NAMED_ID)!.parameterBindings[0]!.parameterDomainId;
  const targetDomain = catalogue.compiled.parameterDomainDefinitions.find((definition) => definition.parameterDomainId === targetDomainId)!.domain;
  assert.ok(targetDomain.kind === 'enum');
  const SOURCE = source.group.publicModelId;
  const target = catalogue.compiled.deploymentGroups.find((group) => group.canonicalModelId === targetDomain.values[0] && group.clientDialectId === source.group.clientDialectId && !group.publicModelId.startsWith('aa/'))!;
  const TARGET = target.publicModelId;
  const sourceWireModel = source.deployments[0]!.upstreamModelId;
  const targetWireModel = catalogue.compiled.deployments.find((deployment) => deployment.deploymentId === target.deploymentIds[0])!.upstreamModelId;
  const ANTHROPIC_MESSAGE = { id: 'msg_fallback', type: 'message', role: 'assistant', model: sourceWireModel, content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 4, output_tokens: 3 } };

  async function messagesGateway() {
    const sent: unknown[] = [];
    const { service, holder } = await workspacesService({ now: () => T0 });
    const app = createCompiledGatewayApp(createCompiledGatewayDepsFromStore({
      state: { config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV) } } },
      baseEnv: testEnv({ ANTHROPIC_API_KEY: 'sk-ant-test' }),
      authority: compiledAuthority(), installed: compiledAuthority(),
      fetchImpl: async (_input, init) => {
        sent.push(JSON.parse(String(init?.body ?? '{}')));
        return Response.json(ANTHROPIC_MESSAGE);
      },
      now: () => T0,
      logger: () => undefined,
      userManagement: await userManagementOver(holder, () => T0),
    })).app;
    const messages = (token: string, fallbacks: unknown) => app.request('/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': token, 'content-type': 'application/json', 'anthropic-beta': 'server-side-fallback-2026-07-01' },
      body: JSON.stringify({ model: SOURCE, max_tokens: 32, messages: [{ role: 'user', content: 'hello' }], fallbacks }),
    });
    return { service, sent, messages };
  }

  it('holds an inference key\'s fallback targets to the models its scope admits', async () => {
    const { service, sent, messages } = await messagesGateway();
    const narrow = await mintInferenceKey(service, { ...INFERENCE_DRAFT, allowedModels: [SOURCE] });
    const both = await mintInferenceKey(service, { ...INFERENCE_DRAFT, allowedModels: [SOURCE, TARGET] });
    const refused = await messages(narrow.token, [{ model: targetWireModel }]);
    const wire = await refused.text();
    assert.equal(refused.status, 403, wire);
    assert.match(wire, /\$\.fallbacks\[0\]\.model/u);
    assert.equal(sent.length, 0, 'refused before any provider call');
    const served = await messages(both.token, [{ model: targetWireModel }]);
    assert.equal(served.status, 200, await served.clone().text());
    assert.deepEqual((sent[0] as { fallbacks?: unknown }).fallbacks, [{ model: targetWireModel }]);
  });

  it('refuses a named fallback to a model the organisation keeps from the key\'s workspace, and serves it once lifted', async () => {
    const { service, sent, messages } = await messagesGateway();
    // No model list of its own: only the restriction keeps the target from it.
    const key = await mintInferenceKey(service, { ...INFERENCE_DRAFT, allowedModels: null, owner: { kind: 'service', userId: null, workspaceId: DEFAULT_WORKSPACE_ID } });
    const restrictTarget = (workspaceIds: readonly string[] | null) => service.mutate(MASTER_PRINCIPAL, {
      action: 'policy.org_update',
      resource: { type: 'policy', id: 'cfg_default' },
      plan: (tx) => tx.entities.put(MODEL_ACCESS_KIND, 'mac_01J9ZX0000000000000000EEE1', { modelId: TARGET, workspaceIds }),
    });
    await restrictTarget([TEAM]);
    const refused = await messages(key.token, [{ model: targetWireModel }]);
    const wire = await refused.text();
    assert.equal(refused.status, 403, wire);
    assert.match(wire, /\$\.fallbacks\[0\]\.model/u);
    assert.equal(sent.length, 0, 'refused before any provider call');
    await restrictTarget(null);
    const served = await messages(key.token, [{ model: targetWireModel }]);
    assert.equal(served.status, 200, await served.clone().text());
    assert.deepEqual((sent[0] as { fallbacks?: unknown }).fallbacks, [{ model: targetWireModel }]);
  });

  it('keeps the provider\'s default fallback policy from a scoped inference key', async () => {
    const { service, sent, messages } = await messagesGateway();
    const scoped = await mintInferenceKey(service, { ...INFERENCE_DRAFT, allowedModels: [SOURCE, TARGET] });
    const refused = await messages(scoped.token, 'default');
    assert.equal(refused.status, 403, await refused.clone().text());
    assert.match(await refused.text(), /permission_denied/u);
    assert.equal(sent.length, 0);
  });
});
