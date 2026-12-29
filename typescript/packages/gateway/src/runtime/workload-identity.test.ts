import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { InMemoryKeyWrapper } from '@tokedex/credential-envelope';
import { createInMemoryAccessStore } from '@tokedex/ports';
import { workspacesComposition } from '../access/access.fixtures.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import { createInstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import { createCompiledGatewayApp } from '../compiled/app.js';
import { assertCredentialValue, providerConfigurations } from '../control-plane/provider-configuration.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';
import type { StateStore } from '../config/store.js';
import type { StoreState } from '../config/store-state.js';
import { createCredentialCustody } from '../control-plane/credential-custody.js';
import { listCredentialBindings } from '../control-plane/credential-bindings.js';
import { testEnv } from '../test-env.fixtures.js';
import { openAiContractFixtures } from '../../../providers/openai/src/contract.fixtures.js';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { workloadIdentityOf } from '@tokedex/provider-runtime-assets/trusted-composition';
import { DEFAULT_WORKSPACE_ID } from '../auth/access-types.js';
import { narrowProviderKeyPools } from '../config/provider-key-pools.js';
import { COMPILED_CONFIG_SCHEMA_VERSION } from '../compiled/config-file.js';
import { createCompiledGatewayController } from '../compiled/controller.js';
import { createCompiledGatewayDepsFromStore, createReviewedAuthenticationFromStore } from '../compiled/from-store.js';
import { createCompiledConfigGateway } from '../compiled/node.js';
import { identitySourcesFromEnv, workloadIdentityMinterFromEnv } from '../control-plane/identity-sources.js';
import { startStandaloneServer, type StandaloneServer } from './standalone.js';

const MASTER = 'workload-identity-master';
const TOKEN_ENDPOINT = 'https://auth.openai.com/oauth/token';
const installed = defaultTestAuthority();
// Synthetic JWT-shaped identity token; nothing parses it.
const IDENTITY_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJwb2QifQ.synthetic-signature';

// The store's journal is written beside its location, so the location is inside the test's directory.
async function gateway(dir: string, env: Record<string, string>, fetchImpl: typeof fetch, warn?: (message: string) => void): Promise<StandaloneServer> {
  const ENV = testEnv({ TOKEDEX_OBSERVABILITY: '0', ...env });
  let durable = initializeAdminState({
    config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV) } }, keys: {},
  } as unknown as StoreState, installed);
  const store: StateStore = {
    location: join(dir, 'store.json'),
    async read() { return durable; },
    async revision() { return '0'; },
    async createIfAbsent() { return false; },
    async write(candidate, options) { options?.guard?.(durable); durable = candidate; },
  };
  const wrapper = new InMemoryKeyWrapper({ kekId: 'urn:tokedex:test-workload-identity' });
  return startStandaloneServer({
    store, baseEnv: ENV, userManagement: workspacesComposition(createInMemoryAccessStore()),
    compiled: { ...installed, fetchImpl },
    custody: createCredentialCustody({}, { keyWrapper: () => wrapper }),
    ...(warn === undefined ? {} : { dataPlane: { warn } }),
  });
}

function call(server: StandaloneServer, method: string, path: string, body?: unknown, token = MASTER): Promise<Response> {
  return fetch(`http://127.0.0.1:${server.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test('a principal written through the key endpoint is exchanged once per identity token and sent as the only bearer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tokedex-identity-'));
  const file = join(dir, 'openai-token');
  await writeFile(file, `${IDENTITY_TOKEN}\n`);
  const exchanges: unknown[] = [];
  const upstream: (string | null)[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === TOKEN_ENDPOINT) {
      exchanges.push(JSON.parse(String(init?.body)));
      return Response.json({ access_token: `minted-${exchanges.length}`, token_type: 'Bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600 });
    }
    assert.equal(url, 'https://api.openai.com/v1/chat/completions');
    upstream.push(new Headers(init?.headers).get('authorization'));
    const body = String(init?.body);
    assert.ok(!body.includes(IDENTITY_TOKEN) && !body.includes('idp-fixture'));
    return Response.json(openAiContractFixtures.base.basicNativeResponse);
  };
  const server = await gateway(dir, { TOKEDEX_IDENTITY_SOURCES: JSON.stringify({ pod: { file, binding: 'OPENAI_WORKLOAD_IDENTITY' } }) }, fetchImpl);
  try {
    const minted = await call(server, 'POST', '/control/v1/inference-keys', { name: 'workload-identity', allowedModels: null });
    assert.equal(minted.status, 201, await minted.clone().text());
    const { token } = (await minted.json()) as { token: string };
    const chat = () => call(server, 'POST', '/v1/chat/completions', { model: 'fixture/fixture-openai-responses-native', messages: [{ role: 'user', content: 'Hi' }] }, token);
    const principal = (source: string) => ({ identityProviderId: 'idp-fixture', serviceAccountId: 'sa-fixture', source });

    // A source the deployer did not bind is refused at write, before any file read or exchange.
    const unbound = await call(server, 'PUT', '/control/keys/OPENAI_WORKLOAD_IDENTITY', { jsonCredential: JSON.stringify(principal('other')) });
    assert.equal(unbound.status, 400);
    assert.ok(!(await unbound.text()).includes('other'));
    assert.equal((await chat()).status === 200, false);

    // Formatted JSON is one JSON object: accepted.
    assert.ok((await call(server, 'PUT', '/control/keys/OPENAI_WORKLOAD_IDENTITY', { jsonCredential: JSON.stringify(principal('pod'), null, 2) })).ok);
    const first = await chat();
    assert.equal(first.status, 200, await first.text());
    assert.deepEqual(exchanges, [{
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', subject_token: IDENTITY_TOKEN,
      subject_token_type: 'urn:ietf:params:oauth:token-type:jwt', identity_provider_id: 'idp-fixture', service_account_id: 'sa-fixture',
    }]);
    assert.deepEqual(upstream, ['Bearer minted-1']);
    // Custom-model admission sees the same credentials as inference: OpenAI is offered on its principal alone.
    const choices = await (await call(server, 'GET', '/control/compiled/custom-model-providers')).json() as { providers: { providerId: string; unavailableReason?: string }[] };
    const openai = choices.providers.find(({ providerId }) => providerId === 'openai');
    assert.ok(openai !== undefined && openai.unavailableReason === undefined, JSON.stringify(openai));

    // A store change rebuilds the data plane but not the minter: no second exchange.
    assert.ok((await call(server, 'PUT', '/control/keys/UNRELATED_MARKER', { value: 'marker' })).ok);
    assert.equal((await chat()).status, 200);
    assert.equal(exchanges.length, 1);
    assert.deepEqual(upstream, ['Bearer minted-1', 'Bearer minted-1']);

    // Back to a key alone, then to the same principal written compact: the token it minted is still served.
    assert.ok((await call(server, 'PUT', '/control/keys/OPENAI_API_KEY', { value: 'sk-fixture-key' })).ok);
    assert.ok((await call(server, 'DELETE', '/control/keys/OPENAI_WORKLOAD_IDENTITY')).ok);
    assert.equal((await chat()).status, 200);
    assert.deepEqual(upstream, ['Bearer minted-1', 'Bearer minted-1', 'Bearer sk-fixture-key']);
    assert.ok((await call(server, 'PUT', '/control/keys/OPENAI_WORKLOAD_IDENTITY', { jsonCredential: JSON.stringify(principal('pod')) })).ok);
    assert.ok((await call(server, 'DELETE', '/control/keys/OPENAI_API_KEY')).ok);
    assert.equal((await chat()).status, 200);
    assert.equal(exchanges.length, 1);
    assert.equal(upstream.at(-1), 'Bearer minted-1');
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a key beside a principal is ignored with a warning, and a principal that fails never falls back to it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tokedex-identity-'));
  const file = join(dir, 'openai-token');
  await writeFile(file, IDENTITY_TOKEN);
  let refuse = false;
  const upstream: (string | null)[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === TOKEN_ENDPOINT) return refuse ? Response.json({ error: 'invalid_grant' }, { status: 401 })
      : Response.json({ access_token: 'minted-1', token_type: 'Bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600 });
    upstream.push(new Headers(init?.headers).get('authorization'));
    return Response.json(openAiContractFixtures.base.basicNativeResponse);
  };
  const warnings: string[] = [];
  const server = await gateway(dir, {
    TOKEDEX_IDENTITY_SOURCES: JSON.stringify({ pod: { file, binding: 'OPENAI_WORKLOAD_IDENTITY' } }),
    OPENAI_API_KEY: 'sk-fixture-key', OPENAI_WORKLOAD_IDENTITY: principalJson('pod'),
  }, fetchImpl, (message) => warnings.push(message));
  try {
    const ignored = 'Not used: OPENAI_WORKLOAD_IDENTITY is set and takes precedence. Remove this key.';
    assert.ok(warnings.includes(`[tokedex] OPENAI_API_KEY: ${ignored}`), JSON.stringify(warnings));
    const keys = await (await call(server, 'GET', '/control/keys')).json() as { name: string; warning?: string }[];
    assert.equal(keys.find(({ name }) => name === 'OPENAI_API_KEY')?.warning, ignored);

    const minted = await call(server, 'POST', '/control/v1/inference-keys', { name: 'workload-identity', allowedModels: null });
    const { token } = (await minted.json()) as { token: string };
    const chat = () => call(server, 'POST', '/v1/chat/completions', { model: 'fixture/fixture-openai-responses-native', messages: [{ role: 'user', content: 'Hi' }] }, token);
    const first = await chat();
    assert.equal(first.status, 200, await first.text());
    assert.deepEqual(upstream, ['Bearer minted-1']);

    // A principal whose exchange is refused fails the request; the key beside it is never sent.
    refuse = true;
    assert.ok((await call(server, 'PUT', '/control/keys/OPENAI_WORKLOAD_IDENTITY', { jsonCredential: JSON.stringify({ identityProviderId: 'idp-fixture', serviceAccountId: 'sa-other', source: 'pod' }) })).ok);
    assert.notEqual((await chat()).status, 200);
    assert.deepEqual(upstream, ['Bearer minted-1']);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

const principalJson = (source: string) => JSON.stringify({ identityProviderId: 'idp-fixture', serviceAccountId: 'sa-fixture', source });

test('readiness needs a principal naming a bound source, and a key pool beside a principal is ignored', () => {
  const deployment = (installed.authority.input as CompiledProviderConfiguration).deployments.find((candidate) => workloadIdentityOf(candidate)?.reference === 'OPENAI_WORKLOAD_IDENTITY')!;
  const sources = JSON.stringify({ pod: { file: '/nonexistent/token', binding: 'OPENAI_WORKLOAD_IDENTITY' } });
  const state = initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, testEnv()) } }, keys: {} } as unknown as StoreState, installed);
  const pools = narrowProviderKeyPools({ slots: [{ slot: deployment.credentialResolverRef.reference, entries: [{
    id: 'one', label: 'One', enabled: true, availability: 'global', healthGeneration: 0, secret: { environment: 'FIXTURE_POOL' },
  }] }], workspaces: [{ id: DEFAULT_WORKSPACE_ID }] });
  const authentication = (env: Record<string, string>, pooled: boolean) => {
    const baseEnv = testEnv({ TOKEDEX_IDENTITY_SOURCES: sources, ...env });
    return createCompiledGatewayDepsFromStore({ state, authority: installed.authority, baseEnv, ...(pooled ? { providerKeyPools: pools } : {}),
      workloadIdentity: workloadIdentityMinterFromEnv(baseEnv, async () => { throw new Error('readiness never exchanges'); }, () => undefined)! }).compiled.ports.authentication;
  };
  const identity = { tenantId: installed.authority.tenantId, deployment };
  assert.equal(authentication({ OPENAI_WORKLOAD_IDENTITY: principalJson('pod') }, false).isReady(identity), true);
  // A principal from the environment naming a source the deployer did not bind is not ready, so no Group routes to it.
  assert.equal(authentication({ OPENAI_WORKLOAD_IDENTITY: principalJson('other') }, false).isReady(identity), false);
  const pooled = authentication({ FIXTURE_POOL: 'sk-pool-fixture' }, true);
  assert.equal(pooled.isReady(identity), true);
  assert.equal(pooled.candidates!(identity, DEFAULT_WORKSPACE_ID).candidates.length, 1);
  // A principal beside the pool wins: the one candidate is the principal's, and the pool is ignored.
  const both = authentication({ FIXTURE_POOL: 'sk-pool-fixture', OPENAI_WORKLOAD_IDENTITY: principalJson('pod') }, true);
  assert.equal(both.isReady(identity), true);
  assert.deepEqual(both.candidates!(identity, DEFAULT_WORKSPACE_ID).candidates.map(({ candidateId }) => candidateId), [deployment.credentialResolverRef.reference]);
  assert.equal(both.candidates!(identity, DEFAULT_WORKSPACE_ID).pooled, false);
});

test('a principal beside a key pool serves only the workspaces the pool serves', async () => {
  const deployment = (installed.authority.input as CompiledProviderConfiguration).deployments.find((candidate) => workloadIdentityOf(candidate)?.reference === 'OPENAI_WORKLOAD_IDENTITY')!;
  const state = initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, testEnv()) } }, keys: {} } as unknown as StoreState, installed);
  // The pool's one key serves the default workspace only.
  const pools = narrowProviderKeyPools({ slots: [{ slot: deployment.credentialResolverRef.reference, entries: [{
    id: 'one', label: 'One', enabled: true, availability: [DEFAULT_WORKSPACE_ID], healthGeneration: 0, secret: { environment: 'FIXTURE_POOL' },
  }] }], workspaces: [{ id: DEFAULT_WORKSPACE_ID }, { id: 'ws_left_out' }] });
  const baseEnv = testEnv({ TOKEDEX_IDENTITY_SOURCES: JSON.stringify({ pod: { file: '/nonexistent/token', binding: 'OPENAI_WORKLOAD_IDENTITY' } }), FIXTURE_POOL: 'sk-pool-fixture', OPENAI_WORKLOAD_IDENTITY: principalJson('pod') });
  const { authentication } = createCompiledGatewayDepsFromStore({ state, authority: installed.authority, baseEnv, providerKeyPools: pools,
    workloadIdentity: workloadIdentityMinterFromEnv(baseEnv, async () => { throw new Error('readiness never exchanges'); }, () => undefined)! }).compiled.ports;
  const identity = { tenantId: installed.authority.tenantId, deployment };
  const ids = (workspaceId: string) => authentication.candidates!(identity, workspaceId).candidates.map(({ candidateId }) => candidateId);
  assert.equal(authentication.isReady(identity), true);
  // The principal takes the pool's place where the pool served, and gives the Provider to no other workspace.
  assert.deepEqual(ids(DEFAULT_WORKSPACE_ID), [deployment.credentialResolverRef.reference]);
  assert.deepEqual(ids('ws_left_out'), []);
  // A workspace's Providers page and model counts read readiness through that workspace's own keys.
  const controller = createCompiledGatewayController(state, { createDeps: (next) => createCompiledGatewayDepsFromStore({ state: next, authority: installed.authority, baseEnv, providerKeyPools: pools,
    workloadIdentity: workloadIdentityMinterFromEnv(baseEnv, async () => { throw new Error('readiness never exchanges'); }, () => undefined)! }) });
  try {
    const seen = (workspaceId?: string) => {
      const catalogue = controller.catalogue!(workspaceId);
      return [catalogue.providers.find(({ id }) => id === deployment.providerId)?.ready,
        catalogue.reach.some((model) => model.deploymentIds?.includes(deployment.deploymentId) === true && model.readyProviders.includes(deployment.providerId))];
    };
    assert.deepEqual(seen(), [true, true]);
    assert.deepEqual(seen(DEFAULT_WORKSPACE_ID), [true, true]);
    assert.deepEqual(seen('ws_left_out'), [false, false]);
  } finally {
    await controller.close();
  }
});

test('a workspace a key pool leaves out reads its provider as not configured over HTTP, with a principal beside the pool', async () => {
  const deployment = (installed.authority.input as CompiledProviderConfiguration).deployments.find((candidate) => workloadIdentityOf(candidate)?.reference === 'OPENAI_WORKLOAD_IDENTITY')!;
  const dir = await mkdtemp(join(tmpdir(), 'tokedex-identity-'));
  const pools = join(dir, 'pools.json');
  // The pool serves the default workspace only.
  await writeFile(pools, JSON.stringify({ slots: [{ slot: deployment.credentialResolverRef.reference, entries: [{
    id: 'one', label: 'One', enabled: true, availability: 'global', healthGeneration: 0, secret: { environment: 'FIXTURE_POOL' },
  }] }], workspaces: [{ id: DEFAULT_WORKSPACE_ID }] }));
  const server = await gateway(dir, {
    TOKEDEX_IDENTITY_SOURCES: JSON.stringify({ pod: { file: '/nonexistent/token', binding: 'OPENAI_WORKLOAD_IDENTITY' } }),
    TOKEDEX_PROVIDER_KEY_POOLS_FILE: pools, FIXTURE_POOL: 'sk-pool-fixture', OPENAI_WORKLOAD_IDENTITY: principalJson('pod'),
  }, async () => { throw new Error('nothing is sent'); });
  try {
    const created = await call(server, 'POST', '/control/v1/workspaces', { name: 'Left out', purpose: 'project' });
    assert.equal(created.status, 201, await created.clone().text());
    const leftOut = String(((await created.json()) as { id: string }).id);
    const openai = async (workspaceId: string) => {
      const response = await call(server, 'GET', `/control/v1/workspaces/${workspaceId}/availability`);
      assert.equal(response.status, 200, await response.clone().text());
      const body = await response.json() as { providers: { id: string; status: string; callableModels: number }[] };
      const row = body.providers.find(({ id }) => id === deployment.providerId)!;
      return [row.status, row.callableModels > 0];
    };
    assert.deepEqual(await openai(DEFAULT_WORKSPACE_ID), ['connected', true]);
    assert.deepEqual(await openai(leftOut), ['not_configured', false]);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a candidate refuses to sign when a principal is set or removed after it was chosen', async () => {
  const deployment = (installed.authority.input as CompiledProviderConfiguration).deployments.find((candidate) => workloadIdentityOf(candidate)?.reference === 'OPENAI_WORKLOAD_IDENTITY')!;
  const state = initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, testEnv()) } }, keys: {} } as unknown as StoreState, installed);
  const pools = narrowProviderKeyPools({ slots: [{ slot: deployment.credentialResolverRef.reference, entries: [{
    id: 'one', label: 'One', enabled: true, availability: 'global', healthGeneration: 0, secret: { environment: 'FIXTURE_POOL' },
  }] }], workspaces: [{ id: DEFAULT_WORKSPACE_ID }] });
  // A host may change its environment object in place, as an embedded gateway's can.
  const baseEnv: Record<string, string | undefined> = testEnv({ TOKEDEX_IDENTITY_SOURCES: JSON.stringify({ pod: { file: '/nonexistent/token', binding: 'OPENAI_WORKLOAD_IDENTITY' } }), FIXTURE_POOL: 'sk-pool-fixture' });
  const { authentication } = createCompiledGatewayDepsFromStore({ state, authority: installed.authority, baseEnv, providerKeyPools: pools,
    workloadIdentity: workloadIdentityMinterFromEnv(baseEnv, async () => { throw new Error('no exchange'); }, () => undefined)! }).compiled.ports;
  const identity = { tenantId: installed.authority.tenantId, deployment };
  const operation = deployment.operations[0]!;
  const sign = async (authorize: ReturnType<NonNullable<Extract<ReturnType<NonNullable<typeof authentication.candidates>>['candidates'][number], { enabled: true }>['authorizer']>>) =>
    authorize({ method: 'POST', url: 'https://api.openai.com/v1/responses', headers: {}, body: '{}' }, { signal: new AbortController().signal, registerSensitiveValues: () => undefined });
  const refusal = (error: unknown) => error instanceof Error && error.message === 'Request authorization is unavailable';

  // Chosen as a pool key: a principal set before it signs refuses, and the pool key is not sent.
  const [pooled] = authentication.candidates!(identity, DEFAULT_WORKSPACE_ID).candidates;
  assert.equal(pooled?.candidateId, 'one');
  const poolKey = pooled.enabled ? pooled.authorizer(operation) : assert.fail('enabled');
  baseEnv.OPENAI_WORKLOAD_IDENTITY = principalJson('pod');
  await assert.rejects(sign(poolKey), refusal);

  // Chosen as the principal: once it is removed, the candidate refuses rather than send a key.
  const [principal] = authentication.candidates!(identity, DEFAULT_WORKSPACE_ID).candidates;
  assert.equal(principal?.candidateId, deployment.credentialResolverRef.reference);
  delete baseEnv.OPENAI_WORKLOAD_IDENTITY;
  assert.throws(() => principal.enabled && principal.authorizer(operation), refusal);

  // Chosen as the environment key a pool falls back to: its authorizer is built before the principal
  // is set, so only the check at signing stops the key.
  const keyEnv: Record<string, string | undefined> = testEnv({ TOKEDEX_IDENTITY_SOURCES: JSON.stringify({ pod: { file: '/nonexistent/token', binding: 'OPENAI_WORKLOAD_IDENTITY' } }), OPENAI_API_KEY: 'sk-fixture-key', FIXTURE_POOL: 'sk-pool-fixture' });
  const fallbackPools = narrowProviderKeyPools({ slots: [{ slot: deployment.credentialResolverRef.reference, entries: [{
    id: 'other', label: 'Other', enabled: true, availability: ['ws_other'], healthGeneration: 0, secret: { environment: 'FIXTURE_POOL' },
  }] }], workspaces: [{ id: DEFAULT_WORKSPACE_ID }, { id: 'ws_other' }] });
  const fallback = createCompiledGatewayDepsFromStore({ state, authority: installed.authority, baseEnv: keyEnv, providerKeyPools: fallbackPools,
    workloadIdentity: workloadIdentityMinterFromEnv(keyEnv, async () => { throw new Error('no exchange'); }, () => undefined)! }).compiled.ports.authentication;
  const [key] = fallback.candidates!(identity, DEFAULT_WORKSPACE_ID).candidates;
  assert.equal(key?.candidateId, `${deployment.credentialResolverRef.reference}:environment`);
  const keyAuthorizer = key.enabled ? key.authorizer(operation) : assert.fail('enabled');
  keyEnv.OPENAI_WORKLOAD_IDENTITY = principalJson('pod');
  await assert.rejects(sign(keyAuthorizer), refusal);
});

test('a stored principal this gateway cannot open still wins: its Provider is not ready, and neither the key nor the pool is used', () => {
  const deployment = (installed.authority.input as CompiledProviderConfiguration).deployments.find((candidate) => workloadIdentityOf(candidate)?.reference === 'OPENAI_WORKLOAD_IDENTITY')!;
  const admin = initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, testEnv()) } }, keys: {} } as unknown as StoreState, installed);
  // Custody holds the sealed principal but has not opened it into this process.
  const state = { ...admin, sealedKeys: { OPENAI_WORKLOAD_IDENTITY: {} } } as unknown as StoreState;
  const pools = narrowProviderKeyPools({ slots: [{ slot: deployment.credentialResolverRef.reference, entries: [{
    id: 'one', label: 'One', enabled: true, availability: 'global', healthGeneration: 0, secret: { environment: 'FIXTURE_POOL' },
  }] }], workspaces: [{ id: DEFAULT_WORKSPACE_ID }] });
  const baseEnv = testEnv({ TOKEDEX_IDENTITY_SOURCES: JSON.stringify({ pod: { file: '/nonexistent/token', binding: 'OPENAI_WORKLOAD_IDENTITY' } }), OPENAI_API_KEY: 'sk-fixture-key', FIXTURE_POOL: 'sk-pool-fixture' });
  const identity = { tenantId: installed.authority.tenantId, deployment };
  for (const pooled of [false, true]) {
    const { authentication } = createCompiledGatewayDepsFromStore({ state, authority: installed.authority, baseEnv, ...(pooled ? { providerKeyPools: pools } : {}),
      isSealedKeyReady: () => false, resolveSealedKey: () => { throw new Error('not opened'); },
      workloadIdentity: workloadIdentityMinterFromEnv(baseEnv, async () => { throw new Error('readiness never exchanges'); }, () => undefined)! }).compiled.ports;
    assert.equal(authentication.isReady(identity), false, `pooled: ${pooled}`);
    // Beside a pool, no candidate is offered: neither the pool's key nor the principal's slot.
    if (pooled) assert.deepEqual(authentication.candidates!(identity, DEFAULT_WORKSPACE_ID), { strategy: 'fill-first', pooled: false, candidates: [] });
  }
  const rows = listCredentialBindings(state, baseEnv, { unseal: () => { throw new Error('not opened'); }, sealedReady: () => false, pooledReferences: new Set([deployment.credentialResolverRef.reference]) });
  assert.deepEqual(rows.filter(({ warning }) => warning !== undefined).map(({ name, warning }) => [name, warning]), [
    ['OPENAI_API_KEY', 'Not used: OPENAI_WORKLOAD_IDENTITY is set and takes precedence. It is used in place of this key and key pool, in the workspaces the pool serves.'],
    ['OPENAI_WORKLOAD_IDENTITY', 'OPENAI_WORKLOAD_IDENTITY is stored, but this gateway cannot open it, so requests to OpenAI fail. Save it again, or remove OPENAI_WORKLOAD_IDENTITY to use a key.'],
  ]);
});

test('a declarative gateway installs the minter, serves a principal from the environment and logs the key it ignores', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tokedex-identity-'));
  const file = join(dir, 'openai-token');
  await writeFile(file, IDENTITY_TOKEN);
  const exchanges: unknown[] = [];
  const upstream: (string | null)[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === TOKEN_ENDPOINT) {
      exchanges.push(JSON.parse(String(init?.body)));
      return Response.json({ access_token: 'minted-declarative', token_type: 'Bearer', expires_in: 3600 });
    }
    upstream.push(new Headers(init?.headers).get('authorization'));
    return Response.json(openAiContractFixtures.base.basicNativeResponse);
  };
  const baseEnv = testEnv({ TOKEDEX_OBSERVABILITY: '0', TOKEDEX_IDENTITY_SOURCES: JSON.stringify({ pod: { file, binding: 'OPENAI_WORKLOAD_IDENTITY' } }), OPENAI_WORKLOAD_IDENTITY: principalJson('pod'), OPENAI_API_KEY: 'sk-fixture-key' });
  const warnings: string[] = [];
  const { gateway, close } = await createCompiledConfigGateway({
    schemaVersion: COMPILED_CONFIG_SCHEMA_VERSION, server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, baseEnv) },
  }, { installed, baseEnv, fetchImpl, warn: (message) => warnings.push(message) });
  try {
    const response = await gateway.app.request('/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${MASTER}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'fixture/fixture-openai-responses-native', messages: [{ role: 'user', content: 'Hi' }] }) });
    assert.equal(response.status, 200, await response.text());
    assert.equal(exchanges.length, 1);
    assert.deepEqual(upstream, ['Bearer minted-declarative']);
    // With no Providers page, the log says the key is ignored.
    assert.ok(warnings.includes('[tokedex] OPENAI_API_KEY: Not used: OPENAI_WORKLOAD_IDENTITY is set and takes precedence. Remove this key.'), JSON.stringify(warnings));
  } finally {
    await close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a token path that is a pipe with no writer is refused at once, never left holding a filesystem thread', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tokedex-identity-pipe-'));
  try {
    const pipe = join(dir, 'token');
    execFileSync('mkfifo', [pipe]);
    const sources = identitySourcesFromEnv(testEnv({ TOKEDEX_IDENTITY_SOURCES: JSON.stringify({ pod: { file: pipe, binding: 'OPENAI_WORKLOAD_IDENTITY' } }) }))!;
    await assert.rejects(sources.read('pod'), /identity source pod is not a token file/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a key pool manifest validates the Bedrock route before principal lookup and credits only the selected credential', async () => {
  const { createInstalledCompiledGatewayAuthority } = await import('../compiled/installed-authority.js');
  const { authority, authoring } = createInstalledCompiledGatewayAuthority();
  const deployment = (authority.input as CompiledProviderConfiguration).deployments.find((row) => row.trustedImplementationId === 'amazon-bedrock.converse')!;
  const identity = { tenantId: authority.tenantId, deployment };
  const binding = 'AWS_BEDROCK_WORKLOAD_IDENTITY';
  const baseEnv = testEnv({ AWS_BEDROCK_REGION: 'us-west-2',
    TOKEDEX_IDENTITY_SOURCES: JSON.stringify({ pod: { file: '/nonexistent/token', binding } }) });
  const state = { config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, baseEnv) } },
    compiledAuthoring: authoring, sealedKeys: { [deployment.credentialResolverRef.reference]: {} } } as unknown as StoreState;
  let reads = 0;
  Object.defineProperty(baseEnv, binding, { get() {
    reads++;
    return JSON.stringify({ source: 'pod', roleArn: 'arn:aws:iam::000000000000:role/fixture' });
  } });
  const auth = createCompiledGatewayDepsFromStore({ state, authority, baseEnv,
    providerKeyPools: narrowProviderKeyPools({ slots: [], workspaces: [{ id: DEFAULT_WORKSPACE_ID }] }),
    workloadIdentity: workloadIdentityMinterFromEnv(baseEnv, async () => { throw new Error('unexpected exchange'); }, () => undefined)!,
  }).compiled.ports.authentication;
  reads = 0;
  const invalid = { ...deployment, credentialResolverRef: { ...deployment.credentialResolverRef, reference: 'AWS_BEDROCK_API_KEY' } };
  const unsupported = { ...deployment, operations: deployment.operations.map(({ authProfile: _profile, ...operation }) =>
    ({ ...operation, authProfileId: 'unsupported' })) };
  for (const rejected of [invalid, unsupported]) {
    assert.deepEqual(auth.candidates!({ ...identity, deployment: rejected }, DEFAULT_WORKSPACE_ID).candidates, []);
  }
  const rejectedReads = reads;
  const origins = auth.candidates!(identity, DEFAULT_WORKSPACE_ID).candidates.map(({ origin }) => origin);
  assert.deepEqual({ rejectedReads, origins }, { rejectedReads: 0, origins: ['environment'] });
});

test('Bedrock gateway readiness and signing use the projected token file and refuse a mismatched route before custody', async () => {
  const { createInstalledCompiledGatewayAuthority } = await import('../compiled/installed-authority.js');
  const { authority, authoring } = createInstalledCompiledGatewayAuthority();
  const state: StoreState = { config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, testEnv()) } }, compiledAuthoring: authoring };
  const binding = 'AWS_BEDROCK_WORKLOAD_IDENTITY';
  const directory = await mkdtemp(join(tmpdir(), 'tokedex-identity-'));
  try {
    const file = join(directory, 'bedrock-token');
    await writeFile(file, IDENTITY_TOKEN + '\n');
    const exchanges: string[] = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      exchanges.push(String(url));
      assert.equal(new URLSearchParams(String(init?.body)).get('WebIdentityToken'), IDENTITY_TOKEN);
      return new Response('<AssumeRoleWithWebIdentityResponse><AssumeRoleWithWebIdentityResult><Credentials><AccessKeyId>FIXTURETEMP</AccessKeyId>'
        + '<SecretAccessKey>fixture-secret</SecretAccessKey><SessionToken>fixture-session</SessionToken><Expiration>2099-01-01T01:00:00Z</Expiration>'
        + '</Credentials></AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>');
    };
    const deployment = (authority.input as CompiledProviderConfiguration).deployments.find((row) => row.trustedImplementationId === 'amazon-bedrock.converse')!;
    const identity = { tenantId: authority.tenantId, deployment };
    const principal = JSON.stringify({ source: 'pod', roleArn: 'arn:aws:iam::000000000000:role/fixture' });
    const authentication = (value: string, region = 'us-west-2', emptySeal = false) => {
      const baseEnv = testEnv({ AWS_BEDROCK_REGION: region, AWS_BEDROCK_API_KEY: 'fixture-unused', [binding]: value,
        TOKEDEX_IDENTITY_SOURCES: JSON.stringify({ pod: { file, binding } }) });
      return createCompiledGatewayDepsFromStore({ state, authority, baseEnv,
        ...(emptySeal ? { state: { ...state, sealedKeys: { [binding]: {} } } as unknown as StoreState, resolveSealedKey: () => '' } : {}),
        workloadIdentity: workloadIdentityMinterFromEnv(baseEnv, fetchImpl, () => undefined)! }).compiled.ports.authentication;
    };
    const auth = authentication(principal);
    const operation = deployment.operations[0]!;
    const wrong = { ...identity, deployment: { ...deployment, providerApiOrigin: 'https://unreviewed.invalid' } };
    assert.equal(auth.isReady(wrong), false);
    assert.throws(() => auth.resolve(wrong, operation));
    assert.equal(authentication('   ').isReady(identity), false);
    assert.equal(authentication(principal.replace('pod', 'unbound')).isReady(identity), false);
    assert.equal(authentication(principal, 'us-gov-west-1').isReady(identity), false);
    assert.equal(authentication('', 'us-gov-west-1').isReady(identity), true);
    assert.equal(auth.isReady(identity), true);
    assert.equal(exchanges.length, 0);
    const sign = auth.resolve(identity, operation);
    const sensitive: string[] = [];
    const request = { method: 'POST', url: 'https://bedrock-runtime.us-west-2.amazonaws.com/model/fixture/converse', body: '{}', headers: {} } as const;
    const signing = { signal: new AbortController().signal, registerSensitiveValues: (...values: string[]) => sensitive.push(...values) };
    const unreadable = authentication(principal, 'us-west-2', true);
    assert.equal(unreadable.isReady(identity), false);
    await assert.rejects(unreadable.resolve(identity, operation)(request, signing), /Request authorization is unavailable/u);
    await assert.rejects(sign({ ...request, url: 'https://unreviewed.invalid/model/fixture/converse' }, signing));
    assert.equal(exchanges.length, 0);
    const headers = await sign(request, signing);
    assert.deepEqual(exchanges, ['https://sts.us-west-2.amazonaws.com/']);
    assert.match(headers['authorization']!, /Credential=FIXTURETEMP\/\d+\/us-west-2\/bedrock\/aws4_request/u);
    assert.equal(headers['x-amz-security-token'], 'fixture-session');
    for (const value of [principal, IDENTITY_TOKEN, 'FIXTURETEMP', 'fixture-session', 'fixture-secret']) assert.ok(sensitive.includes(value));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('Vertex uses its projected token for partner Chat and ignores the service-account key', async () => {
  const vertex = createInstalledCompiledGatewayAuthority();
  const compiled = vertex.authority.input as CompiledProviderConfiguration;
  const deployment = compiled.deployments.find((row) => row.enabled && row.trustedImplementationId === 'openai-compatible.vertex')!;
  const group = compiled.deploymentGroups.find((row) => row.enabled && row.clientDialectId === 'openai.chat-completions' && row.deploymentIds.includes(deployment.deploymentId))!;
  const dir = await mkdtemp(join(tmpdir(), 'tokedex-vertex-'));
  const file = join(dir, 'token');
  const principal = JSON.stringify({ source: 'pod', projectNumber: '12345', poolId: 'pool', providerId: 'issuer' });
  const env = testEnv({
    TOKEDEX_IDENTITY_SOURCES: JSON.stringify({ pod: { file, binding: 'VERTEX_WORKLOAD_IDENTITY' } }),
    VERTEX_PROJECT: 'fixture-project', VERTEX_WORKLOAD_IDENTITY: principal, VERTEX_SERVICE_ACCOUNT_JSON: 'ignored',
  });
  const state = initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, env) } }, keys: {} } as unknown as StoreState, vertex);
  const requests: Request[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    requests.push(request);
    if (request.url === 'https://sts.googleapis.com/v1/token') {
      return Response.json({ access_token: 'fixture-federated', token_type: 'Bearer', expires_in: 3600 });
    }
    return Response.json(openAiContractFixtures.base.basicNativeResponse);
  };
  try {
    const method = providerConfigurations(state).find(({ provider }) => provider === 'vertex')!.methods.find(({ key }) => key === 'VERTEX_WORKLOAD_IDENTITY');
    assert.deepEqual(method?.fields.map(({ name }) => name), ['VERTEX_WORKLOAD_IDENTITY', 'VERTEX_PROJECT']);
    assertCredentialValue(state, 'VERTEX_WORKLOAD_IDENTITY', principal, env);
    assert.throws(() => assertCredentialValue(state, 'VERTEX_WORKLOAD_IDENTITY', principal.replace('pod', 'other'), env), /bound/u);
    const bindings = listCredentialBindings(state, env);
    assert.match(bindings.find(({ name }) => name === 'VERTEX_SERVICE_ACCOUNT_JSON')!.warning!, /VERTEX_WORKLOAD_IDENTITY is set and takes precedence/u);
    // Exercise the resolver directly, before the engine's own deployment admission.
    const reads: string[] = [];
    const baseEnv = new Proxy(env, { get(target, name: string) {
      if (name === 'VERTEX_WORKLOAD_IDENTITY' || name === 'VERTEX_SERVICE_ACCOUNT_JSON') reads.push(name);
      return target[name];
    } });
    const pooled = createReviewedAuthenticationFromStore({ state, baseEnv, authority: vertex.authority,
      providerKeyPools: narrowProviderKeyPools({ slots: [], workspaces: [{ id: DEFAULT_WORKSPACE_ID }] }),
      workloadIdentity: workloadIdentityMinterFromEnv(env, fetchImpl, () => undefined)! });
    reads.length = 0;
    const bearer = deployment.operations.map(({ authProfile: _profile, ...operation }) => ({ ...operation, authProfileId: 'openai.bearer' }));
    for (const invalid of [{ ...deployment, providerApiOrigin: 'https://unreviewed.invalid' }, { ...deployment, operations: bearer }]) {
      const rejected = { tenantId: vertex.authority.tenantId, deployment: invalid };
      const ready = pooled.isReady(rejected);
      const candidates = pooled.candidates!(rejected, DEFAULT_WORKSPACE_ID).candidates;
      assert.deepEqual({ ready, candidates: candidates.length, reads }, { ready: false, candidates: 0, reads: [] });
      assert.throws(() => pooled.resolve(rejected, invalid.operations[0]!), /reviewed Vertex binding/u);
    }
    assert.deepEqual(reads, []);
    assert.equal(pooled.candidates!({ tenantId: vertex.authority.tenantId, deployment }, DEFAULT_WORKSPACE_ID).candidates.length, 1);
    // Operator inventory above may inspect presence. Inference must not resolve the ignored key.
    let keyReads = 0;
    Object.defineProperty(env, 'VERTEX_SERVICE_ACCOUNT_JSON', { get() { keyReads++; throw new Error('unexpected key read'); } });
    const deps = createCompiledGatewayDepsFromStore({ state, baseEnv: env, authority: vertex.authority, fetchImpl,
      workloadIdentity: workloadIdentityMinterFromEnv(env, fetchImpl, () => undefined)!, observabilityEnabled: false, logger: () => {} });
    const identity = { tenantId: vertex.authority.tenantId, deployment };
    const auth = deps.compiled.ports.authentication;
    const request = { method: 'POST', url: 'https://aiplatform.googleapis.com/v1/projects/fixture-project/locations/global/endpoints/openapi/chat/completions', headers: {}, body: '{}' };
    const context = { signal: new AbortController().signal, registerSensitiveValues: () => undefined };
    const operation = deployment.operations[0]!;
    for (const invalid of ['{', principal.replace('pod', 'other')]) {
      env.VERTEX_WORKLOAD_IDENTITY = invalid;
      assert.equal(auth.isReady(identity), false);
      await assert.rejects(auth.resolve(identity, operation)(request, context), /workload identity/u);
    }
    env.VERTEX_WORKLOAD_IDENTITY = principal;
    assert.ok(auth.isReady(identity));
    assert.equal(requests.length, 0);
    await writeFile(file, `${IDENTITY_TOKEN}\n`);
    const gateway = createCompiledGatewayApp(deps);
    try {
      const response = await gateway.app.request('/v1/chat/completions', {
        method: 'POST', headers: { authorization: `Bearer ${MASTER}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: group.publicModelId, messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(response.status, 200, await response.text());
      // Stream-cut accounting asks which credential signed. It must observe the same principal.
      const origins: string[] = [];
      await auth.resolve(identity, operation, (origin) => origins.push(origin))(request, context);
      assert.deepEqual(origins, ['environment']);
      assert.equal(keyReads, 0);
      assert.deepEqual(requests.map((sent) => sent.url), ['https://sts.googleapis.com/v1/token', request.url]);
      assert.equal(new URLSearchParams(await requests[0]!.text()).get('subject_token'), IDENTITY_TOKEN);
      assert.equal(requests[1]!.headers.get('authorization'), 'Bearer fixture-federated');
    } finally { await gateway.runtime.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
