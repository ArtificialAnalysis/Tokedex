import { GatewayError } from '@tokedex/engine';
import { Hono } from 'hono';
import assert from 'node:assert/strict';
import { sealArtifact, indexModelMetadata, type ModelMetadataArtifact, type CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import { DEFAULT_WORKSPACE_ID, DEFAULT_WORKSPACE_NAME } from '../access/workspaces/model.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { mintVirtualKey } from '../auth/virtual-key-verifier.js';
import { testEnv } from '../test-env.fixtures.js';
import { resolveAdminState } from './admin-lifecycle.js';
import { COMPILED_CONFIG_SCHEMA_VERSION, compiledConfigState, narrowCompiledConfigFile } from './config-file.js';
import { startCompiledConfigServer } from './config-server.js';
import { createCompiledConfigGateway } from './node.js';
import { createCompiledGatewayDepsFromStore } from './from-store.js';
import { testCatalogueInstalledAuthority as defaultTestAuthority, testAuthorityOver } from './installed-authority.fixtures.js';
import { testModelId } from '../../../provider-configuration/src/model-group-coverage.fixtures.js';
import { createProviderKeyPoolResolver } from '../config/provider-key-pools.js';

const ENV = testEnv({ OPENAI_API_KEY: 'compiled-config-openai-placeholder', TOKEDEX_OBSERVABILITY: '0' });
const MASTER = 'compiled-config-master';
const master = { authorization: `Bearer ${MASTER}` };
const json = { 'content-type': 'application/json' };

const ALIASES = {
  sourceEdits: { 'openai-fixture-openai-responses-namespace-chat': { enabled: false } },
  addresses: {
    'openai.chat-completions': { 'team-target': { target: { sourceGroupId: 'openai-fixture-openai-responses-native-chat' }, replaces: null } },
  },
};

function document(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: COMPILED_CONFIG_SCHEMA_VERSION,
    server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV) },
    aliases: ALIASES,
    ...overrides,
  };
}

function chatUpstream() {
  const models: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    assert.equal(url, 'https://api.openai.com/v1/chat/completions');
    const body = JSON.parse(String(init?.body)) as { model: string };
    models.push(body.model);
    return Response.json({
      id: 'chatcmpl-config', object: 'chat.completion', created: 1, model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    });
  };
  return { models, fetchImpl };
}

const chat = (model: string) => JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }] });

describe('compiled config file: shape', () => {
  it('dispatches a configured global key over real HTTP without ambient rescue, and never dispatches a disabled key', async () => {
    const installed = defaultTestAuthority();
    const authority = resolveAdminState(compiledConfigState(narrowCompiledConfigFile(document(), 'fixture.json'), installed), installed);
    const compiled = authority.input as CompiledProviderConfiguration;
    const group = compiled.deploymentGroups.find((candidate) => candidate.publicModelId === 'team-target');
    assert.ok(group);
    const deployment = compiled.deployments.find((candidate) => group.deploymentIds.includes(candidate.deploymentId))!;
    assert.ok(deployment);
    for (const mode of ['working', 'rejected', 'disabled'] as const) {
      const calls: string[] = [];
      const upstream = chatUpstream();
      const file = narrowCompiledConfigFile(document({ providerKeyPools: {
        slots: [{ slot: deployment.credentialResolverRef.reference, entries: [{
          id: 'configured', label: 'Configured', enabled: mode !== 'disabled', availability: 'global', healthGeneration: 0,
          secret: { environment: 'FIXTURE_POOL_KEY' },
        }] }], workspaces: [{ id: DEFAULT_WORKSPACE_ID }],
      } }), 'fixture.json');
      const server = await startCompiledConfigServer(file, {
        installed, hostname: '127.0.0.1', baseEnv: { ...ENV, FIXTURE_POOL_KEY: 'synthetic-pool-key' }, warn: () => {},
        fetchImpl: async (input, init) => {
          const header = new Headers(input instanceof Request ? input.headers : init?.headers).get('authorization');
          calls.push(header ?? '');
          if (mode === 'rejected' && header === 'Bearer synthetic-pool-key') return Response.json({ error: { message: 'synthetic refusal' } }, { status: 401 });
          return upstream.fetchImpl(input, init);
        },
      });
      try {
        const response = await fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
          method: 'POST', headers: { ...master, ...json }, body: chat('team-target'),
        });
        await response.text();
        if (mode === 'working') assert.equal(response.status, 200);
        else assert.notEqual(response.status, 200);
        if (mode === 'disabled') assert.deepEqual(calls, []);
        else {
          assert.ok(calls.length > 0);
          assert.deepEqual([...new Set(calls)], ['Bearer synthetic-pool-key']);
        }
      } finally { await server.close(); }
    }
  });

  it('validates dormant pool metadata against admitted slots without installing candidates or changing serving state', async () => {
    const installed = defaultTestAuthority();
    const plain = narrowCompiledConfigFile(document(), 'fixture.json');
    const before = compiledConfigState(plain, installed);
    const authority = resolveAdminState(before, installed);
    const deployments = (authority.input as CompiledProviderConfiguration).deployments;
    const deployment = deployments.find((candidate) => candidate.credentialResolverRef.kind === 'environment'
      && candidate.slots === undefined && candidate.slotResolverRefs === undefined)!;
    assert.ok(deployment);
    const providerKeyPools = {
      slots: [{ slot: deployment.credentialResolverRef.reference, entries: [{
        id: 'fixture-entry', label: 'Fixture', enabled: true, availability: 'global', healthGeneration: 4,
        secret: { environment: 'FIXTURE_POOL_SECRET' },
      }] }],
      workspaces: [{ id: DEFAULT_WORKSPACE_ID }],
    };
    const file = narrowCompiledConfigFile(document({ providerKeyPools }), 'fixture.json');
    const after = compiledConfigState(file, installed);
    assert.deepEqual(after, before, 'dormant metadata does not enter the serving state');
    const deps = createCompiledGatewayDepsFromStore({ state: after, baseEnv: ENV, authority: resolveAdminState(after, installed) });
    assert.equal(deps.compiled.ports.authentication.candidates, undefined);
    assert.throws(() => compiledConfigState(narrowCompiledConfigFile(document({ providerKeyPools: {
      ...providerKeyPools, slots: [{ ...providerKeyPools.slots[0]!, slot: 'UNBOUND_FIXTURE_SLOT' }],
    } }), 'fixture.json'), installed), /compiled credential reference/u);

    const reads: string[] = [];
    const resolve = createProviderKeyPoolResolver(file.providerKeyPools, deployments);
    assert.throws(() => resolve({
      slot: deployment.credentialResolverRef.reference, workspaceId: DEFAULT_WORKSPACE_NAME,
      authorizer: () => { throw new Error('a display name must not reach credentials'); },
    }), /explicit declared workspace/u);
    const candidate = resolve({
      slot: deployment.credentialResolverRef.reference, workspaceId: DEFAULT_WORKSPACE_ID,
      authorizer: (reference, entryId) => () => async (request) => {
        reads.push(reference, entryId);
        return { ...request.headers, authorization: 'synthetic-credential' };
      },
    }).candidates[0]!;
    assert.equal(candidate.enabled, true);
    assert.ok(candidate.enabled);
    const authorize = candidate.authorizer(deployment.operations[0]!);
    assert.deepEqual(reads, [], 'listing and choosing the operation read nothing');
    const headers = await authorize({ url: 'https://fixture.invalid/', method: 'POST', headers: {}, body: '' }, { signal: new AbortController().signal, registerSensitiveValues: () => {} });
    assert.equal(headers.authorization, 'synthetic-credential');
    assert.deepEqual(reads, ['FIXTURE_POOL_SECRET', 'fixture-entry']);

    let ambientReads = 0;
    const failing = resolve({
      slot: deployment.credentialResolverRef.reference, workspaceId: DEFAULT_WORKSPACE_ID,
      environmentCandidate: {
        candidateId: 'ambient', healthGeneration: 0, origin: 'environment', enabled: true,
        authorizer: () => async () => { ambientReads++; return { authorization: 'synthetic-working-environment' }; },
      },
      authorizer: () => () => async () => { throw new Error('synthetic pool failure'); },
    });
    assert.equal(failing.candidates.length, 1, 'a configured global pool never exposes ambient rescue');
    const failedKey = failing.candidates[0]!;
    assert.ok(failedKey.enabled);
    await assert.rejects(failedKey.authorizer(deployment.operations[0]!)(
      { url: 'https://fixture.invalid/', method: 'POST', headers: {}, body: '' },
      { signal: new AbortController().signal, registerSensitiveValues: () => {} },
    ), /synthetic pool failure/u);
    assert.equal(ambientReads, 0);
  });


  it('refuses unsupported schema versions and alias keys with the generic shape errors', () => {
    const v1Aliases = {
      sourceEdits: { 'openai-fixture-openai-responses-native-chat': { publicModelId: 'house-target' } },
      customAliases: { team: { publicModelId: 'team-target', surfaces: { 'openai.chat-completions': { sourceGroupId: 'openai-fixture-openai-responses-native-chat' } } } },
    };
    assert.throws(() => narrowCompiledConfigFile(document({ schemaVersion: 'compiled-gateway-config.v1', aliases: v1Aliases }), 'g.yaml'),
      /schemaVersion must be "compiled-gateway-config\.v2"/);
    for (const aliases of [v1Aliases, { customAliases: {} }, { sourceEdits: { 'openai-fixture-openai-responses-native-chat': { publicModelId: 'house-target' } } }]) {
      assert.throws(() => narrowCompiledConfigFile(document({ aliases }), 'g.yaml'),
        /admin configuration has an unexpected field/);
    }
  });

  it('refuses plaintext credentials of every kind', () => {
    const verifier = computeMasterKeyVerifier(MASTER, ENV);
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ keys: { OPENAI_API_KEY: 'sk-plaintext' } }, /provider credentials are never read from a config file/],
      [{ sealedKeys: {} }, /provider credentials are never read from a config file/],
      [{ server: { port: 0, masterKey: MASTER } }, /server\.masterKeyVerifier is required/],
      [{ server: { port: 0, masterKeyVerifier: MASTER } }, /must be a stored verifier/],
      [{ server: { port: 0, masterKeyVerifier: verifier, basicAuth: { username: 'u', password: 'p' } } }, /unknown key "server\.basicAuth"/],
      [{ virtualKeys: [{ key: 'tokedex_vk_plaintext' }] }, /plaintext bearer token/],
    ];
    for (const [overrides, expected] of cases) {
      assert.throws(() => narrowCompiledConfigFile(document(overrides), 'gateway.yaml'), expected, JSON.stringify(Object.keys(overrides)));
    }
  });

  it('refuses an unknown version, key or alias field', () => {
    assert.throws(() => narrowCompiledConfigFile(document({ schemaVersion: 'compiled-gateway-config.v3' }), 'g.yaml'), /schemaVersion must be "compiled-gateway-config\.v2"/);
    assert.throws(() => narrowCompiledConfigFile(document({ modelGroups: {} }), 'g.yaml'), /unknown key "modelGroups"/);
    assert.throws(
      () => narrowCompiledConfigFile(document({ server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV), host: '0.0.0.0' } }), 'g.yaml'),
      /unknown key "server\.host"/,
    );
    for (const aliases of [
      { sourceEdits: { 'openai-fixture-openai-responses-native-chat': { enabled: false, weight: 1 } } },
      { modelGroupEdits: { 'fast-group': { enabled: true, maxRequestNativeAttempts: 1 } } },
    ]) {
      assert.throws(() => narrowCompiledConfigFile(document({ aliases }), 'g.yaml'), /config "g\.yaml": admin configuration has an unexpected field/);
    }
  });
});

describe('compiled config file: custom models', () => {
  const SENTINEL_PATH = 'config-sentinel-path-q7x';
  const SENTINEL_NAME = 'AA_OPERATOR_KEY_CONFIG_SENTINEL_Q7X';
  const SENTINEL_VALUE = 'config-sentinel-value-q7x';
  const declaration = (baseUrl: string, publicModelId = 'local-qwen') =>
    ({ publicModelId, baseUrl, upstreamModelId: 'qwen2.5', protocol: 'openai.chat-completions', credential: { environment: SENTINEL_NAME } });
  const assertNoSentinel = (label: string, text: string) => {
    for (const sentinel of [SENTINEL_PATH, SENTINEL_NAME, SENTINEL_VALUE]) assert.ok(!text.includes(sentinel), `${label} carries ${sentinel}`);
  };

  it('refuses customModels with qualification guidance for control-plane store mode', () => {
    assert.throws(() => narrowCompiledConfigFile(document({ customModels: [declaration('https://models.example.test')] }), 'gateway.yaml'),
      /customModels.*qualification.*control-plane.*store mode/);
  });

  it('refuses customModels of any shape and the private-network switch in the file', () => {
    for (const customModels of [{}, [], [declaration('http://127.0.0.1:9')]]) {
      assert.throws(() => narrowCompiledConfigFile(document({ customModels }), 'g.yaml'), /customModels.*qualification.*control-plane.*store mode/);
    }
    assert.throws(
      () => narrowCompiledConfigFile(document({ server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV), allowPrivateNetworkOrigins: true } }), 'g.yaml'),
      /server\.allowPrivateNetworkOrigins is not read from a config file; set TOKEDEX_ALLOW_PRIVATE_NETWORK_ORIGINS=true in the environment/,
    );
  });

  it('refuses a custom declaration without leaking its path or credential, while the reviewed catalogue still serves', async () => {
    assert.throws(() => narrowCompiledConfigFile(document({ customModels: [declaration(`https://models.example.test/${SENTINEL_PATH}`)] }), 'gateway.yaml'),
      (error: unknown) => {
        assert.ok(error instanceof GatewayError);
        assert.match(error.message, /customModels.*qualification.*control-plane.*store mode/);
        assertNoSentinel('configuration error', error.message);
        return true;
      });
    const warnings: string[] = [];
    const logs: string[] = [];
    const reviewed = chatUpstream();
    const file = narrowCompiledConfigFile(document(), 'gateway.yaml');
    const server = await startCompiledConfigServer(file, {
      installed: defaultTestAuthority(), hostname: '127.0.0.1',
      baseEnv: ENV, fetchImpl: reviewed.fetchImpl,
      warn: (message) => warnings.push(message), logger: (entry) => logs.push(JSON.stringify(entry)),
    });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const missing = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { ...master, ...json }, body: chat('local-qwen') });
      assert.equal(missing.status, 404, await missing.text());
      assert.deepEqual(reviewed.models, [], 'a refused custom declaration is never dispatched');
      const response = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { ...master, ...json }, body: chat('team-target') });
      const body = await response.text();
      assert.equal(response.status, 200, body);
      assert.equal(response.headers.get('x-tokedex-trust'), null);
      assert.deepEqual(reviewed.models, ['fixture-openai-responses-native']);
      const status = await (await fetch(`${base}/v1/compiled/custom-models`, { headers: master })).text();
      assert.deepEqual((JSON.parse(status) as { customModels: Array<{ publicModelId: string; status: string }> }).customModels
        .map((model) => [model.publicModelId, model.status]), []);
      assert.ok(logs.length > 0, 'the request was logged');
      for (const [label, text] of [['warnings', warnings.join('\n')], ['request log', logs.join('\n')], ['response', body], ['status', status], ['headers', JSON.stringify([...response.headers])]] as const)
        assertNoSentinel(label, text);
    } finally {
      await server.close();
    }
  });

  it('refuses private origins, custody, reserved names and file-authored qualification before any activation', () => {
    const cases = [
      [declaration('http://127.0.0.1:9')],
      [{ ...declaration('https://models.example.com'), credential: { custody: SENTINEL_NAME } }],
      [{ ...declaration('https://models.example.com'), credential: { environment: 'OPENAI_API_KEY' } }, declaration('https://models.example.com', 'aa/local')],
      [{ ...declaration('https://models.example.com'), price: { free: true }, qualification: { status: 'enabled', runId: 'forged-file-run' } }],
    ];
    for (const customModels of cases) {
      assert.throws(() => narrowCompiledConfigFile(document({ customModels }), 'gateway.yaml'), /customModels.*qualification.*control-plane.*store mode/);
    }
  });

  for (const [label, publicModelId, overrides, reviewedStatus] of [
    ['an id the file\'s address table claims', 'Team-Target', {}, 200],
    // o3 is in no ModelGroup, so the file may disable its Groups.
    ['a reviewed id whose Groups the file disables', 'fixture-openai-responses-namespace', { aliases: { sourceEdits: {
      'openai-fixture-openai-responses-namespace-chat': { enabled: false }, 'openai-fixture-openai-responses-namespace-responses': { enabled: false }, 'anthropic-fixture-openai-responses-namespace-messages': { enabled: false },
    } } }, 404],
  ] as const) {
    it(`refuses a custom declaration on ${label}, while reviewed serving keeps the id`, async () => {
      const warnings: string[] = [];
      const logs: string[] = [];
      assert.throws(() => narrowCompiledConfigFile(document({ ...overrides, customModels: [declaration(`https://models.example.test/${SENTINEL_PATH}`, publicModelId)] }), 'gateway.yaml'),
        /customModels.*qualification.*control-plane.*store mode/);
      const file = narrowCompiledConfigFile(document(overrides), 'gateway.yaml');
      const reviewed = chatUpstream();
      const server = await startCompiledConfigServer(file, {
        installed: defaultTestAuthority(), hostname: '127.0.0.1',
        baseEnv: ENV, fetchImpl: reviewed.fetchImpl,
        warn: (message) => warnings.push(message), logger: (entry) => logs.push(JSON.stringify(entry)),
      });
      try {
        const base = `http://127.0.0.1:${server.port}`;
        const response = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { ...master, ...json }, body: chat(publicModelId.toLowerCase()) });
        const body = await response.text();
        assert.equal(response.status, reviewedStatus, body);
        assert.equal(response.headers.get('x-tokedex-trust'), null);
        assert.deepEqual(reviewed.models, reviewedStatus === 200 ? ['fixture-openai-responses-native'] : [], 'only the reviewed address can dispatch');
        for (const [where, text] of [['warnings', warnings.join('\n')], ['request log', logs.join('\n')], ['response', body]] as const)
          assertNoSentinel(where, text);
      } finally {
        await server.close();
      }
    });
  }
});

describe('compiled config file: serving', () => {
  it('embeds the declarative handler in a parent app with virtual-key auth and no listener', async () => {
    const upstream = chatUpstream();
    const virtual = mintVirtualKey(0, ENV);
    const { gateway, close } = await createCompiledConfigGateway(
      document({ virtualKeys: [{ ...virtual.entry, allowedModels: ['team-target'] }] }),
      { installed: defaultTestAuthority(), baseEnv: ENV, fetchImpl: upstream.fetchImpl },
    );
    const app = new Hono();
    app.use('*', async (context, next) => {
      await next();
      context.header('x-parent', 'embedded');
    });
    app.all('*', (context) => gateway.app.fetch(context.req.raw));
    try {
      const call = (model: string, headers: Record<string, string>) => app.request('/v1/chat/completions', {
        method: 'POST', headers: { ...json, ...headers }, body: chat(model),
      });
      const scoped = { authorization: `Bearer ${virtual.token}` };
      assert.equal((await call('team-target', {})).status, 401);
      assert.equal((await call('fixture/fixture-openai-responses-native', scoped)).status, 403);
      const served = await call('team-target', scoped);
      assert.equal(served.status, 200, await served.clone().text());
      assert.equal(served.headers.get('x-parent'), 'embedded');
      assert.deepEqual(upstream.models, ['fixture-openai-responses-native']);
      assert.equal(close(), close());
    } finally {
      await close();
    }
  });

  it('boots read-only, serves reviewed Groups and added addresses, and honours file virtual keys', async () => {
    const upstream = chatUpstream();
    const virtual = mintVirtualKey(0, ENV);
    const file = narrowCompiledConfigFile(document({ virtualKeys: [{ ...virtual.entry, allowedModels: ['team-target'] }] }), 'gateway.yaml');
    const server = await startCompiledConfigServer(file, { installed: defaultTestAuthority(), hostname: '127.0.0.1', baseEnv: ENV, fetchImpl: upstream.fetchImpl, warn: () => {} });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const models = (await (await fetch(`${base}/v1/models`, { headers: master })).json()) as { data: Array<{ id: string }> };
      const ids = models.data.map((model) => model.id);
      assert.ok(ids.includes('fixture/fixture-openai-responses-native') && ids.includes('team-target'), ids.join(', '));

      const groups = (await (await fetch(`${base}/v1/compiled/groups`, { headers: master })).json()) as { data: Array<{ groupId: string; enabled: boolean }> };
      assert.equal(groups.data.find((group) => group.groupId === 'openai-fixture-openai-responses-namespace-chat')?.enabled, false);

      const aliased = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { ...master, ...json }, body: chat('team-target') });
      assert.equal(aliased.status, 200, await aliased.clone().text());
      assert.deepEqual(upstream.models, ['fixture-openai-responses-native'], 'the alias serves its reviewed source Group');

      const scoped = { authorization: `Bearer ${virtual.token}`, ...json };
      assert.equal((await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: scoped, body: chat('team-target') })).status, 200);
      assert.equal((await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: scoped, body: chat('fixture/fixture-openai-responses-native') })).status, 403);

      for (const [method, path] of [['GET', '/control/status'], ['POST', '/control/compiled/groups'], ['PATCH', '/control/compiled/groups/openai-fixture-openai-responses-native-chat'], ['GET', '/observability/v1/usage']] as const) {
        const response = await fetch(`${base}${path}`, { method, headers: { ...master, ...json }, ...(method === 'GET' ? {} : { body: '{}' }) });
        assert.equal(response.status, 404, `${method} ${path} is not mounted`);
      }
    } finally {
      await server.close();
    }
  });

  // A test that sends requests names the address: macOS can give a server on every
  // interface a port another program holds on 127.0.0.1, and that program answers.
  it('listens on every interface, or only on the address it is given', async () => {
    const file = narrowCompiledConfigFile(document(), 'gateway.yaml');
    const boundTo = async (address: { hostname?: string }) => {
      const server = await startCompiledConfigServer(file, { installed: defaultTestAuthority(), baseEnv: ENV, warn: () => {}, ...address });
      await server.close();
      return server.host;
    };
    const host = await boundTo({});
    assert.ok(['::', '0.0.0.0'].includes(host), `binds every interface, got ${host}`);
    assert.equal(await boundTo({ hostname: '127.0.0.1' }), '127.0.0.1');
  });

  it('refuses to boot without a verifier root it can check the file against', async () => {
    const file = narrowCompiledConfigFile(document(), 'gateway.yaml');
    const { TOKEDEX_VERIFIER_ROOT: _root, ...rootless } = ENV;
    const dir = await mkdtemp(join(tmpdir(), 'aa-gw-compiled-config-root-'));
    try {
      for (const baseEnv of [rootless, { ...rootless, TOKEDEX_VERIFIER_ROOT: '' }, { ...rootless, TOKEDEX_VERIFIER_ROOT_DIR: dir }]) {
        await assert.rejects(
          startCompiledConfigServer(file, { installed: defaultTestAuthority(), baseEnv, warn: () => {} }),
          /requires TOKEDEX_VERIFIER_ROOT, or TOKEDEX_VERIFIER_ROOT_DIR holding an existing verifier-root\.key/,
        );
      }
      assert.deepEqual(await readdir(dir), [], 'no root is minted');
      await writeFile(join(dir, 'verifier-root.key'), `${ENV.TOKEDEX_VERIFIER_ROOT}\n`, { mode: 0o644 });
      const server = await startCompiledConfigServer(file, { installed: defaultTestAuthority(), hostname: '127.0.0.1', baseEnv: { ...rootless, TOKEDEX_VERIFIER_ROOT_DIR: dir }, warn: () => {} });
      try {
        assert.equal((await stat(join(dir, 'verifier-root.key'))).mode & 0o777, 0o600, 'a world-readable root is tightened, as store mode does');
        await rm(join(dir, 'verifier-root.key'));
        const models = await fetch(`http://127.0.0.1:${server.port}/v1/models`, { headers: master });
        assert.equal(models.status, 200, 'the root read at boot checks the file verifier');
        assert.deepEqual(await readdir(dir), [], 'serving never mints a root, even after the file is gone');
      } finally {
        await server.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });


});


describe('file-configured operator strategy availability', () => {
  it('boots the same valid file after metadata withdrawal, reports and refuses the unavailable group', async () => {
    const installed = defaultTestAuthority();
    const aliases = { sourceEdits: {}, addresses: { 'openai.chat-completions': { 'team-measured': { target: { modelGroupId: 'measured' }, replaces: null } } },
      modelGroupStrategies: { measured: { language: 'strategy-tree.v1', strategy: { pipeline: [{ filter: { intelligence: { '>=': 0 } } }] }, facts: { intelligence: { metric: 'aa-intelligence-index.v5' } }, maximumNativeAttempts: 1, fallbackEligibleFailureClasses: [] } },
      modelGroups: { measured: { strategy: { operator: 'measured' }, members: [{ sourceGroupIds: { 'openai.chat-completions': 'openai-fixture-openai-chat-none-tools-chat' }, rankingVariantId: 'high' }], maxRequestNativeAttempts: 1, fallbackEligibleFailureClasses: [], enabled: true, listed: true } } };
    const file = narrowCompiledConfigFile(document({ aliases }), 'gateway.yaml');
    const upstream = chatUpstream();
    const before = await startCompiledConfigServer(file, { baseEnv: ENV, installed, fetchImpl: upstream.fetchImpl, warn: () => {} });
    try {
      assert.equal((await before.gateway.app.fetch(new Request('http://gateway.test/v1/chat/completions', { method: 'POST', headers: { ...master, ...json }, body: chat('team-measured') }))).status, 200);
    } finally { await before.close(); }
    const { revision: _revision, contentDigest: _digest, ...metadata } = installed.authoring.modelMetadata as ModelMetadataArtifact;
    const memberModelId = testModelId('fixture/fixture-openai-chat-none-tools');
    const withdrawn = sealArtifact('model-metadata.v3', { ...metadata, models: metadata.models.map((model) => model.modelId === memberModelId ? { ...model, variants: model.variants.filter((variant) => variant.variantId !== 'high') } : model) });
    const trusted = indexModelMetadata(withdrawn);
    const changed = testAuthorityOver({ ...installed.authoring, modelMetadata: withdrawn }, trusted);
    const warnings: string[] = [];
    const after = await startCompiledConfigServer(file, { baseEnv: ENV, installed: changed, fetchImpl: upstream.fetchImpl, warn: (message) => warnings.push(message) });
    try {
      assert.ok(warnings.some((warning) => warning.includes('measured') && warning.includes('no qualifying member') && warning.includes('unknown-variant')));
      const response = await after.gateway.app.fetch(new Request('http://gateway.test/v1/chat/completions', { method: 'POST', headers: { ...master, ...json }, body: chat('team-measured') }));
      assert.equal(after.gateway.runtime.modelGroups().some((group) => group.publicModelId === 'team-measured'), false);
      assert.equal(response.status, 404);
      assert.equal((await response.json() as { error: { code: string } }).error.code, 'model_not_found');
      assert.equal(upstream.models.length, 1);
    } finally { await after.close(); }
    assert.throws(() => compiledConfigState(narrowCompiledConfigFile(document({ aliases: { ...aliases, modelGroupStrategies: {} } }), 'gateway.yaml'), installed), /unknown operator strategy measured/);
    assert.throws(() => narrowCompiledConfigFile(document({ aliases: { ...aliases, modelGroupStrategies: { measured: { ...aliases.modelGroupStrategies.measured, strategy: { use: 'other' } } } } }), 'gateway.yaml'), /reserved-operator/);
  });
});


it('boots an unpublished metric file closed and names its metric and strategy in the warning', async () => {
  const strategyId = 'unpublished-score';
  const metricId = 'never-published.v1';
  const aliases = { sourceEdits: {}, addresses: { 'openai.chat-completions': { 'team-score': { target: { modelGroupId: 'team' }, replaces: null } } },
    modelGroupStrategies: { [strategyId]: { language: 'strategy-tree.v1', strategy: { pipeline: [{ sort: [{ intelligence: 'desc' }] }] }, facts: { intelligence: { metric: metricId } }, maximumNativeAttempts: 1, fallbackEligibleFailureClasses: [] } },
    modelGroups: { team: { strategy: { operator: strategyId }, members: [{ sourceGroupIds: { 'openai.chat-completions': 'openai-fixture-openai-chat-none-tools-chat' }, rankingVariantId: 'high' }], maxRequestNativeAttempts: 1, fallbackEligibleFailureClasses: [], enabled: true, listed: true } } };
  const warnings: string[] = [];
  const upstream = chatUpstream();
  const server = await startCompiledConfigServer(narrowCompiledConfigFile(document({ aliases }), 'gateway.yaml'), { installed: defaultTestAuthority(), baseEnv: ENV, fetchImpl: upstream.fetchImpl, warn: (warning) => warnings.push(warning) });
  try {
    const warning = warnings.find((value) => value.includes('operator_entry_disabled') && value.includes('operator-strategy'));
    assert.ok(warning);
    assert.equal(JSON.parse(warning).id, strategyId);
    assert.equal(JSON.parse(warning).reference, metricId);
    assert.ok(warning.includes('unknown-metric'));
    assert.equal(server.gateway.runtime.modelGroups().some((group) => group.publicModelId === 'team-score'), false);
    assert.ok(warnings.some((value) => JSON.parse(value).kind === 'model-group' && JSON.parse(value).id === 'team'));
    assert.ok(warnings.some((value) => JSON.parse(value).kind === 'address' && JSON.parse(value).id.endsWith('/team-score')));
    const response = await server.gateway.app.fetch(new Request('http://gateway.test/v1/chat/completions', { method: 'POST', headers: { ...master, ...json }, body: chat('team-score') }));
    assert.equal(response.status, 404);
    assert.deepEqual(upstream.models, []);
  } finally { await server.close(); }
});

it('refuses reviewed-namespace operator definitions at file boot with a configuration error', async () => {
  for (const id of ['model-group.ordered.v1', 'model-group.unreferenced']) {
    const aliases = { sourceEdits: {}, addresses: {}, modelGroupStrategies: { [id]: { language: 'strategy-tree.v1', strategy: { pipeline: [] }, facts: {}, maximumNativeAttempts: 1, fallbackEligibleFailureClasses: [] } } };
    await assert.rejects(() => startCompiledConfigServer(narrowCompiledConfigFile(document({ aliases }), 'gateway.yaml'), { installed: defaultTestAuthority(), baseEnv: ENV, warn: () => {} }),
      (error: unknown) => error instanceof GatewayError && error.kind === 'Configuration' && error.message.includes(id) && error.message.includes('reviewed namespace'));
  }
});


it('rejects oversized metric ids at file parsing and bounds boot references for valid unpublished ids', async () => {
  const strategyId = 'unpublished-score';
  const metricId = 'never-published-' + 'x'.repeat(200);
  const aliases = { sourceEdits: {}, addresses: {}, modelGroupStrategies: { [strategyId]: {
    language: 'strategy-tree.v1', strategy: { pipeline: [{ sort: [{ intelligence: 'desc' }] }] },
    facts: { intelligence: { metric: metricId } }, maximumNativeAttempts: 1, fallbackEligibleFailureClasses: [],
  } } };
  const hugeMetric = 'x'.repeat(9_000);
  assert.throws(() => narrowCompiledConfigFile(document({ aliases: { ...aliases, modelGroupStrategies: { [strategyId]: {
    ...aliases.modelGroupStrategies[strategyId], facts: { intelligence: { metric: hugeMetric } },
  } } } }), 'gateway.yaml'), (error: unknown) => error instanceof Error && error.message.length < 1_000 && !error.message.includes(hugeMetric));
  const warnings: string[] = [];
  const server = await startCompiledConfigServer(narrowCompiledConfigFile(document({ aliases }), 'gateway.yaml'), { installed: defaultTestAuthority(), baseEnv: ENV, fetchImpl: chatUpstream().fetchImpl, warn: (warning) => warnings.push(warning) });
  try {
    const warning = warnings.find((value) => value.includes('operator_entry_disabled') && value.includes('operator-strategy'))!;
    assert.ok(warning);
    assert.equal(JSON.parse(warning).reference, metricId.slice(0, 64) + '…');
    assert.ok(warning.length < 1_000);
    assert.ok(!warning.includes(metricId));
    assert.ok(warning.includes('unknown-metric'));
  } finally { await server.close(); }
});
