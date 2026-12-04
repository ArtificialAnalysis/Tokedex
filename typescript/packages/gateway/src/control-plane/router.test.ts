import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { mintVirtualKey } from '../auth/virtual-key-verifier.js';
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import { createControlPlaneApp } from './router.js';
import { CredentialVersionConflictError } from './operations.js';
import { testCredentialCustody } from './credential-custody.fixtures.js';
import type { CredentialCustody } from './credential-custody.js';
import { createTestCompiledController as createGatewayController, type ControllerHostOptions } from './controller-hosts.fixtures.js';
import 'hono';
import type { Hono } from 'hono';
import { masterGated, masterGatedRoot } from './master-gated.fixtures.js';
import type { StoreState } from '../config/store-state.js';
import type { EnvSource } from '@tokedex/engine';
import { VERIFIER_ROOT_ENV } from '../auth/verifier-root.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import { testEnv } from '../test-env.fixtures.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';
import { openAiChatModel } from '../compiled/test-gateway.fixtures.js';
import { syntheticCatalogueReport } from '../../../gateway-dashboard/src/catalogue-report.fixtures.js';
import { sealArtifact, TenantConfigurationSchema } from '@tokedex/provider-configuration';
import type { GatewayController } from './controller.js';

// Called on Chat Completions and Responses, against an upstream that answers Chat Completions.
const CHAT_MODEL = openAiChatModel(undefined, ['openai.chat-completions', 'openai.responses']);

const MASTER = 'master-secret';
// ONE env for this harness. The controller builds the data plane from
// it and the control plane resolves its verifier root under it, so the
// legacy key seeded below is verifiable by `/v1/*` and revocable by
// `/control` by construction — the same wiring `startStandaloneServer` does.
const BASE_ENV = testEnv({ OPENAI_API_KEY: 'sk-test' });

// The legacy config key every base state holds; nothing mints one any more.
const SEEDED = mintVirtualKey(undefined, BASE_ENV);

function base(): StoreState {
  return {
    config: {

      server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, BASE_ENV)},
      virtualKeys: [{ ...SEEDED.entry, allowedModels: [CHAT_MODEL] }],
    },
  };
}

const UPSTREAM_COMPLETION = {
  id: 'chatcmpl-upstream',
  model: 'gpt-4o-mini',
  choices: [{ index: 0, message: { role: 'assistant', content: 'hi there' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
};

interface UpstreamCall {
  readonly url: string;
  readonly authorization: string | null;
}

function recordingFetch(): { fetch: typeof fetch; calls: UpstreamCall[] } {
  const calls: UpstreamCall[] = [];
  const f: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    calls.push({ url, authorization: headers.get('authorization') });
    return new Response(JSON.stringify(UPSTREAM_COMPLETION), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  return { fetch: f, calls };
}

interface Harness {
  /** The control plane alone, behind the master-key gate the standalone root gives it. */
  readonly app: Hono;
  /** The control plane behind the master key on a root, beside the data plane. */
  readonly standalone: () => Hono;
  readonly controller: ReturnType<typeof createGatewayController>;
  readonly persisted: StoreState[];
  /** The same custody the app writes through — used to OPEN what it stored. */
  readonly custody: CredentialCustody;
}

function harness(
  initial: StoreState = base(),
  opts: {
    baseEnv?: EnvSource;
    dataPlane?: ControllerHostOptions['dataPlane'];
    custody?: CredentialCustody;
    /** Throw from `persist` to model a durable write that fails. */
    persistFails?: () => boolean;
  } = {}
): Harness {
  // One custody shared by the control plane (which seals) and the controller
  // (which opens) — the same wiring `startStandaloneServer` does, so a test that
  // stores a key and then makes a data-plane request exercises the real path.
  const custody = opts.custody ?? testCredentialCustody();
  const baseEnv = opts.baseEnv ?? BASE_ENV;
  const installed = defaultTestAuthority();
  initial = initializeAdminState(initial, { authoring: installed.authoring, admit: installed.admit });
  const controller = createGatewayController(initial, {
    baseEnv,
    resolveSealedKeys: (state) => custody.resolve(state),
    ...(opts.dataPlane !== undefined ? { dataPlane: opts.dataPlane } : {}),
  });
  const persisted: StoreState[] = [];
  // Computed under the harness's OWN env, not the module-level one: a case that
  // hands in a different root must get a verifier that root can check.
  const masterKey = { verifier: computeMasterKeyVerifier(MASTER, baseEnv), env: baseEnv };
  const control = createControlPlaneApp({
    masterKeyVerifier: masterKey.verifier,
    controller,
    // The SAME map the controller got — that is what makes mint-here /
    // verify-there agree on one root.
    env: baseEnv,
    persist: (state) => {
      if (opts.persistFails?.() === true) throw new Error('the durable write failed');
      persisted.push(state);
    },
    custody,
  });
  return { app: masterGated(control, masterKey.verifier, baseEnv), standalone: () => masterGatedRoot(controller, control, masterKey), controller, persisted, custody };
}

// The binding fields these tests pin; `providerInfo` is covered in credential-bindings.test.ts.
function bindingRows(listed: unknown): { name: string; source: string; providers: string[] }[] {
  return (listed as { name: string; source: string; providers: string[] }[]).map(({ name, source, providers }) => ({ name, source, providers }));
}

function authed(method: string, body?: unknown, key = MASTER): RequestInit {
  return {
    method,
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
}

function dataPlanePost(model: string, key = MASTER): RequestInit {
  return {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
  };
}

describe('control-plane API: master-key gating', () => {
  it('rejects requests with no Authorization header (401)', async () => {
    const { app } = harness();
    const res = await app.request('/status', { method: 'GET' });
    assert.equal(res.status, 401);
  });

  it('rejects a valid virtual key — control plane is master-only (401)', async () => {
    const { app } = harness();
    const res = await app.request('/status', authed('GET', undefined, 'vk-1'));
    assert.equal(res.status, 401);
  });

});

describe('control-plane API: keys and virtual-keys', () => {
  // One signing tenant binds all four kinds the init wizard asks for. Each is listed before it is set, with that kind,
  // and each credential kind can be set by name and then reads as stored.
  for (const [kind, name, settable] of [['key', 'FIXTURE_SECRET_ACCESS_KEY', true], ['companion', 'FIXTURE_ACCESS_KEY_ID', true],
    ['bearer-token', 'FIXTURE_BEARER_TOKEN', true], ['slot', 'FIXTURE_SIGNING_REGION', false]] as const) {
    it(`lists and sets the ${kind} a signing provider binds, as the init wizard asks for it`, async () => {
      const installed = defaultTestAuthority().authoring;
      const { revision: _revision, contentDigest: _digest, ...tenant } = TenantConfigurationSchema.parse(installed.tenantConfiguration);
      let state: StoreState = { ...base(), compiledAuthoring: {
        ...installed,
        catalogue: {
          providers: [{ providerId: 'fixture-provider', displayName: 'Fixture Provider' }],
          endpoints: [{ endpointId: 'fixture-endpoint', providerApiId: 'fixture-api' }],
          providerApis: [{ providerId: 'fixture-provider', providerApiId: 'fixture-api', slots: {
            region: { kind: 'host-label', pattern: '^[a-z]{2}-[a-z]+-[0-9]$' },
          }, authProfiles: { fixture: { type: 'aws-sigv4', accessKeyIdReference: 'FIXTURE_ACCESS_KEY_ID', bearerTokenReference: 'FIXTURE_BEARER_TOKEN' } } }],
        },
        tenantConfiguration: sealArtifact('tenant-configuration.v1', { ...tenant, providerTenants: [{
          providerId: 'fixture-provider', providerTenantId: 'fixture-tenant', enabledEndpointIds: ['fixture-endpoint'],
          credentialResolverRef: { kind: 'environment' as const, reference: 'FIXTURE_SECRET_ACCESS_KEY' },
          slotResolverRefs: { region: { kind: 'environment' as const, reference: 'FIXTURE_SIGNING_REGION' } },
        }] }),
      } };
      const handler = () => new Response();
      const controller: GatewayController = {
        state: () => state, fetch: handler, prepare: (next) => ({ state: next, handler }),
        activate: (prepared) => { state = prepared.state; }, apply: (next) => { state = next; },
      };
      const custody = testCredentialCustody();
      const verifier = computeMasterKeyVerifier(MASTER, BASE_ENV);
      const app = masterGated(createControlPlaneApp({ controller, env: BASE_ENV, custody, masterKeyVerifier: verifier, persist: () => {} }), verifier, BASE_ENV);
      const row = async () => ((await (await app.request('/keys', authed('GET'))).json()) as { name: string; source: string; kind?: string; fieldOnly?: true }[])
        .find((entry) => entry.name === name);

      const before = await row();
      assert.deepEqual([before?.source, before?.kind, before?.fieldOnly], ['unset', kind, kind === 'key' ? undefined : true]);
      if (!settable) return;
      const secret = `fixture-${kind}-value`;
      assert.equal((await app.request(`/keys/${name}`, authed('PUT', { value: secret }))).status, 200);
      assert.equal(custody.resolveBinding(state, name), secret);
      const after = await row();
      assert.deepEqual([after?.source, after?.kind], ['store', kind]);
    });
  }

  it('validates catalogue settings and saves them atomically with sealed credentials', async () => {
    const installed = defaultTestAuthority().authoring;
    const { revision: _revision, contentDigest: _digest, ...tenant } = TenantConfigurationSchema.parse(installed.tenantConfiguration);
    const credential = 'FIXTURE_SIGNING_KEY';
    const bearer = 'FIXTURE_PROVIDER_BEARER';
    const region = 'FIXTURE_REGION';
    let state: StoreState = { ...base(), compiledAuthoring: {
      ...installed,
      catalogue: {
        providers: [{ providerId: 'fixture-provider', displayName: 'Fixture Provider' }],
        endpoints: [{ endpointId: 'fixture-endpoint', providerApiId: 'fixture-api' }],
        providerApis: [{ providerId: 'fixture-provider', providerApiId: 'fixture-api', slots: {
          region: { kind: 'host-label', pattern: '^[a-z]{2}-[a-z]+-[0-9]$' },
        }, authProfiles: { fixture: { type: 'aws-sigv4', accessKeyIdReference: 'FIXTURE_ACCESS_ID', bearerTokenReference: bearer } } }],
      },
      tenantConfiguration: sealArtifact('tenant-configuration.v1', { ...tenant, providerTenants: [{
        providerId: 'fixture-provider', providerTenantId: 'fixture-tenant', enabledEndpointIds: ['fixture-endpoint'],
        credentialResolverRef: { kind: 'environment' as const, reference: credential },
        slotResolverRefs: { region: { kind: 'environment' as const, reference: region } },
      }] }),
    } };
    const handler = () => new Response();
    const controller: GatewayController = {
      state: () => state, fetch: handler, prepare: (next) => ({ state: next, handler }),
      activate: (prepared) => { state = prepared.state; }, apply: (next) => { state = next; },
    };
    const custody = testCredentialCustody();
    const persisted: StoreState[] = [];
    let fail = false;
    const verifier = computeMasterKeyVerifier(MASTER, BASE_ENV);
    const app = masterGated(createControlPlaneApp({ controller, env: BASE_ENV, custody, masterKeyVerifier: verifier,
      persist: (next) => {
        if (fail) throw new Error('fixture persist failure');
        persisted.push(next);
      } }), verifier, BASE_ENV);
    const secret = 'fixture-provider-credential';
    const save = (value: string) => app.request(`/keys/${bearer}`, authed('PUT', { configuration: {
      credentials: { [bearer]: secret }, settings: { [region]: value },
    } }));

    const inventory = await (await app.request('/keys', authed('GET'))).json();
    assert.deepEqual(inventory.find((row: { name: string }) => row.name === credential).configuration.map(
      (method: { label: string; fields: { name: string }[] }) => [method.label, method.fields.map(({ name }) => name)]), [
      ['API key', [bearer, region]], ['AWS access keys (SigV4)', [credential, 'FIXTURE_ACCESS_ID', region]],
    ]);
    assert.equal((await save('invalid.region')).status, 400);
    assert.equal((await app.request(`/keys/${bearer}`, authed('PUT', { configuration: {
      credentials: {}, settings: { [region]: 'us-west-2', [bearer]: 'fixture-visible-secret' },
    } }))).status, 400);
    fail = true;
    assert.equal((await save('us-west-2')).status, 500);
    assert.equal(state.sealedKeys, undefined);
    assert.equal(persisted.length, 0);

    fail = false;
    assert.equal((await save('US-WEST-2')).status, 200);
    assert.equal(persisted.length, 1);
    const [saved] = persisted;
    assert.deepEqual(Object.keys(saved?.sealedKeys ?? {}).sort(), [bearer, region]);
    assert.equal(custody.resolveBinding(state, bearer), secret);
    assert.equal(custody.resolveBinding(state, region), 'us-west-2');
    assert.ok(!JSON.stringify(saved).includes(secret));
    const reply = await (await app.request('/keys', authed('GET'))).text();
    assert.ok(!reply.includes(secret));
    assert.deepEqual(JSON.parse(reply).find((row: { name: string }) => row.name === region), {
      name: region, source: 'store', providers: ['fixture-provider'],
      providerInfo: [{ displayName: 'Fixture Provider', id: 'fixture-provider', apiKeyUrl: null }],
      kind: 'slot', fieldOnly: true, setting: { label: 'Region', value: 'us-west-2' },
    });
  });

  it('takes one JSON object with whitespace inside it for a JSON credential binding, and leaves other bindings as they were', async () => {
    const installed = defaultTestAuthority().authoring;
    const { revision: _revision, contentDigest: _digest, ...tenant } = TenantConfigurationSchema.parse(installed.tenantConfiguration);
    const binding = 'FIXTURE_SERVICE_ACCOUNT_JSON';
    let state: StoreState = { ...base(), compiledAuthoring: {
      ...installed,
      catalogue: {
        providers: [{ providerId: 'fixture-provider', displayName: 'Fixture Provider' }],
        endpoints: [{ endpointId: 'fixture-endpoint', providerApiId: 'fixture-api' }],
        providerApis: [{ providerId: 'fixture-provider', providerApiId: 'fixture-api', authProfiles: { fixture: {
          type: 'oauth2-jwt-bearer', header: 'authorization', credentialFormat: 'service-account-json.v1', tokenEndpoint: 'https://token.invalid/token',
          scope: 'synthetic-scope', assertionLifetimeSeconds: 3600, refreshSkewSeconds: 60, exchangeTimeoutSeconds: 10,
        } } }],
      },
      tenantConfiguration: sealArtifact('tenant-configuration.v1', { ...tenant, providerTenants: [{
        providerId: 'fixture-provider', providerTenantId: 'fixture-tenant', enabledEndpointIds: ['fixture-endpoint'],
        credentialResolverRef: { kind: 'environment' as const, reference: binding },
      }] }),
    } };
    const handler = () => new Response();
    const controller: GatewayController = {
      state: () => state, fetch: handler, prepare: (next) => ({ state: next, handler }),
      activate: (prepared) => { state = prepared.state; }, apply: (next) => { state = next; },
    };
    const custody = testCredentialCustody();
    const verifier = computeMasterKeyVerifier(MASTER, BASE_ENV);
    const app = masterGated(createControlPlaneApp({ controller, env: BASE_ENV, custody, masterKeyVerifier: verifier, persist: () => {} }), verifier, BASE_ENV);
    // An invented service-account-shaped JSON credential. Its private key holds spaces even when the JSON is compacted; no key material.
    const serviceAccount = JSON.stringify({ type: 'service_account', project_id: 'synthetic-project', private_key_id: 'synthetic-key-id',
      private_key: 'synthetic private key material with spaces', client_email: 'synthetic-account@synthetic.invalid' });
    const put = (name: string, body: unknown) => app.request(`/keys/${name}`, authed('PUT', body));

    assert.equal((await put(binding, { value: serviceAccount })).status, 200);
    assert.equal(custody.resolveBinding(state, binding), serviceAccount);
    for (const value of ['synthetic-not-json', ` ${serviceAccount}`, `${serviceAccount}\n`, serviceAccount.slice(0, -1), '["synthetic"]']) {
      const refused = await put(binding, { value });
      assert.equal(refused.status, 400);
      assert.doesNotMatch(await refused.text(), /synthetic private key|synthetic-not-json/u);
      assert.equal(custody.resolveBinding(state, binding), serviceAccount);
    }
    // The configuration form checks its service-account field the same way.
    assert.equal((await put(binding, { configuration: { settings: {}, credentials: { [binding]: 'synthetic-not-json' } } })).status, 400);
    assert.equal((await put(binding, { configuration: { settings: {}, credentials: { [binding]: serviceAccount } } })).status, 200);
    // A binding the catalogue does not read as JSON takes its value exactly as before.
    assert.equal((await put('FIXTURE_OTHER_KEY', { value: 'synthetic words with spaces' })).status, 200);
  });

  it('takes a jsonCredential write only for a binding that reads JSON in the snapshot it seals from', async () => {
    const installed = defaultTestAuthority().authoring;
    const { revision: _revision, contentDigest: _digest, ...tenant } = TenantConfigurationSchema.parse(installed.tenantConfiguration);
    const binding = 'FIXTURE_SERVICE_ACCOUNT_JSON';
    // The same tenant binding, read as a service-account JSON or (rebound) as an ordinary API key.
    const authoring = (json: boolean): NonNullable<StoreState['compiledAuthoring']> => ({
      ...installed,
      catalogue: {
        providers: [{ providerId: 'fixture-provider', displayName: 'Fixture Provider' }],
        endpoints: [{ endpointId: 'fixture-endpoint', providerApiId: 'fixture-api' }],
        providerApis: [{ providerId: 'fixture-provider', providerApiId: 'fixture-api', authProfiles: json ? { fixture: {
          type: 'oauth2-jwt-bearer', header: 'authorization', credentialFormat: 'service-account-json.v1', tokenEndpoint: 'https://token.invalid/token',
          scope: 'synthetic-scope', assertionLifetimeSeconds: 3600, refreshSkewSeconds: 60, exchangeTimeoutSeconds: 10,
        } } : {} }],
      },
      tenantConfiguration: sealArtifact('tenant-configuration.v1', { ...tenant, providerTenants: [{
        providerId: 'fixture-provider', providerTenantId: 'fixture-tenant', enabledEndpointIds: ['fixture-endpoint'],
        credentialResolverRef: { kind: 'environment' as const, reference: binding },
      }] }),
    });
    let state: StoreState = { ...base(), compiledAuthoring: authoring(true) };
    const handler = () => new Response();
    const controller: GatewayController = {
      state: () => state, fetch: handler, prepare: (next) => ({ state: next, handler }),
      activate: (prepared) => { state = prepared.state; }, apply: (next) => { state = next; },
    };
    const custody = testCredentialCustody();
    // Set per case: runs inside seal, after this attempt's binding check and before its write.
    let duringSeal: (() => void) | undefined;
    const spy: CredentialCustody = { ...custody, seal: async (...args) => { const hook = duringSeal; duringSeal = undefined; hook?.(); return custody.seal(...args); } };
    const verifier = computeMasterKeyVerifier(MASTER, BASE_ENV);
    const app = masterGated(createControlPlaneApp({ controller, env: BASE_ENV, custody: spy, masterKeyVerifier: verifier, persist: () => {} }), verifier, BASE_ENV);
    // An invented service-account-shaped JSON credential; no key material.
    const serviceAccount = JSON.stringify({ type: 'service_account', project_id: 'synthetic-project',
      private_key: 'synthetic private key material with spaces', client_email: 'synthetic-account@synthetic.invalid' });
    const put = (name: string, body: unknown) => app.request(`/keys/${name}`, authed('PUT', body));

    assert.equal((await put(binding, { jsonCredential: serviceAccount })).status, 200);
    assert.equal(custody.resolveBinding(state, binding), serviceAccount);
    // Refused: an ordinary binding, a value that is not one JSON object, and any other field beside it.
    for (const [name, body] of [['FIXTURE_OTHER_KEY', { jsonCredential: serviceAccount }], [binding, { jsonCredential: 'synthetic-not-json' }],
      [binding, { jsonCredential: ` ${serviceAccount}` }], [binding, { jsonCredential: serviceAccount, value: 'synthetic-value' }]] as const) {
      const refused = await put(name, body);
      assert.equal(refused.status, 400, name);
      assert.doesNotMatch(await refused.text(), /synthetic private key|synthetic-not-json|synthetic-value/u);
    }
    assert.equal(state.sealedKeys?.['FIXTURE_OTHER_KEY'], undefined);

    // Rebound mid-call: the catalogue stops reading the binding as JSON while the first attempt seals, and that attempt
    // loses its write race. The retry re-reads the state and refuses, so nothing is written.
    const before = state.sealedKeys?.[binding];
    duringSeal = () => {
      state = { ...state, compiledAuthoring: authoring(false) };
      throw new CredentialVersionConflictError(binding, 2);
    };
    const rebound = await put(binding, { jsonCredential: serviceAccount.replace('synthetic-project', 'synthetic-other-project') });
    assert.equal(rebound.status, 400);
    assert.match(await rebound.text(), /not a JSON credential binding/u);
    assert.equal(duringSeal, undefined, 'the first attempt reached the seal');
    assert.equal(state.sealedKeys?.[binding], before);
    assert.equal(custody.resolveBinding(state, binding), serviceAccount);
    // The plain value form keeps its contract: the rebound, ordinary binding takes any nonempty value as before.
    assert.equal((await put(binding, { value: 'synthetic words with spaces' })).status, 200);
  });

  it('sets a key (PUT) as a SEALED ENVELOPE — never a raw value — persisting + applying', async () => {
    // This assertion used to read
    // `controller.state().keys['ANTHROPIC_API_KEY'] === 'sk-ant'`, i.e. it
    // asserted the defect: the raw provider key sitting in the persisted state
    // while the boot banner advertised a KEK file.
    const { app, controller, persisted, custody } = harness();
    const res = await app.request('/keys/ANTHROPIC_API_KEY', authed('PUT', { value: 'sk-ant' }));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(!JSON.stringify(body).includes('sk-ant'), 'response never echoes the secret');

    const state = controller.state();
    // ABSENCE, over the whole persisted state rather than one field: the value
    // must not be anywhere in it, including a key we forgot to look at.
    assert.equal(JSON.stringify(state).includes('sk-ant'), false, 'the raw credential is in the state the control plane holds');
    assert.equal(persisted.length, 1);
    assert.equal(JSON.stringify(persisted[0]).includes('sk-ant'), false, 'the raw credential reached the persist callback');

    // PRESENCE, paired: a real envelope that really holds THAT credential —
    // otherwise "no plaintext found" is satisfied by having stored nothing.
    const envelope = state.sealedKeys?.['ANTHROPIC_API_KEY'];
    assert.ok(envelope !== undefined, 'no envelope was stored for the binding');
    assert.equal(Buffer.from(envelope.ciphertext, 'base64').length, 'sk-ant'.length + 16, 'ciphertext is not AES-GCM over exactly the credential');
    // …and the running data plane resolves it back, which is what makes the
    // credential usable without a restart.
    assert.deepEqual(custody.resolve(state), { ANTHROPIC_API_KEY: 'sk-ant' });
  });

  // ── TOKEDEX_* IS RESERVED ──────────────────────────────────────
  it('REFUSES a reserved TOKEDEX_* binding with a 400, before custody is asked to seal', async () => {
    // A stored `TOKEDEX_VERIFIER_ROOT` is layered OVER the process env by the
    // controller, so it would hand the data plane a different verifier root —
    // silently reconfiguring the gateway's own authentication through the
    // credential API. The refusal comes BEFORE `custody.seal`, so no KEK work is
    // done and nothing is staged for a mutation that must not happen.
    const custody = testCredentialCustody();
    let sealCalls = 0;
    const spy: CredentialCustody = { ...custody, seal: (...args) => { sealCalls += 1; return custody.seal(...args); } };
    const { app, controller, persisted } = harness(base(), { custody: spy });
    const before = JSON.stringify(controller.state());

    const res = await app.request('/keys/TOKEDEX_VERIFIER_ROOT', authed('PUT', { value: 'b'.repeat(64) }));
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { error: { message: string } }).error.message, /reserved/);
    assert.equal(sealCalls, 0, 'custody was asked to seal a credential the plane had already decided to refuse');
    assert.equal(persisted.length, 0, 'a refused write reached the persist callback');
    assert.equal(JSON.stringify(controller.state()), before, 'the running state changed');
  });


  it('reports a credential the environment supplies but the store does not', async () => {
    // The self-host container's whole credential story: compose forwards
    // ANTHROPIC_API_KEY into the process, nothing writes it to the store, and
    // the old listing — built from stored names only — said "No keys yet" while
    // the gateway routed live traffic with it.
    const state = base();
    const listed = await (await harness(
      { ...state, config: { ...state.config, } },
      { baseEnv: testEnv({ OPENAI_API_KEY: 'sk-test', ANTHROPIC_API_KEY: 'sk-ant-from-env' }) },
    ).app.request('/keys', authed('GET'))).json();
    assert.deepEqual(bindingRows(listed).filter((row) => ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'].includes(row.name)), [
      { name: 'ANTHROPIC_API_KEY', source: 'environment', providers: ['anthropic'] },
      { name: 'OPENAI_API_KEY', source: 'environment', providers: ['openai'] },
    ]);
    assert.ok(!JSON.stringify(listed).includes('sk-ant-from-env'), 'the listing must never carry a value');
  });


  it('lists key names only', async () => {
    const { app } = harness();
    const res = await app.request('/keys', authed('GET'));
    const body = await res.json();
    assert.ok(!JSON.stringify(body).includes('sk-test'));
  });


  it('serves no virtual-keys route: listing, creating and revoking are unknown paths', async () => {
    const { app, controller, persisted } = harness();
    const before = controller.state();
    for (const [method, path] of [['GET', '/virtual-keys'], ['POST', '/virtual-keys'], ['DELETE', `/virtual-keys/${SEEDED.entry.keyId}`]] as const) {
      const res = await app.request(path, authed(method, method === 'POST' ? { allowedModels: [CHAT_MODEL] } : undefined));
      assert.equal(res.status, 404, `${method} ${path}`);
    }
    assert.equal(controller.state(), before);
    assert.deepEqual(persisted, []);
  });

  // THE INVARIANT, under a root the PROCESS does not have.
  it('a key minted under an injected root verifies on the data plane under that root only', async () => {
    // The data plane resolves the verifier root from the env it was handed. If
    // it reached for `process.env` this would 401: the key was minted under a
    // root the process does not have. The injected root DIFFERS from the
    // process pin deliberately: with both roots equal the case passes whether
    // or not the env is threaded.
    const injected = { ...BASE_ENV, [VERIFIER_ROOT_ENV]: 'c'.repeat(64) };
    assert.notEqual(injected[VERIFIER_ROOT_ENV], process.env[VERIFIER_ROOT_ENV], 'fixture roots must conflict');
    const minted = mintVirtualKey(undefined, injected);
    const initial: StoreState = {
      config: {

        server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, injected) },
        virtualKeys: [{ ...minted.entry, allowedModels: [CHAT_MODEL] }],
      },
    };
    const upstream = recordingFetch();
    const { standalone } = harness(initial, {
      baseEnv: injected,
      custody: testCredentialCustody(),
      dataPlane: { fetchImpl: upstream.fetch },
    });
    const root = standalone();

    const used = await root.request('/v1/chat/completions', dataPlanePost(CHAT_MODEL, minted.token));
    assert.equal(used.status, 200, 'a key minted under the injected root was rejected by the data plane');
  });
});

describe('control-plane API: key resolution at request time', () => {
  it('a rotated key overrides baseEnv for the next upstream request', async () => {
    const upstream = recordingFetch();
    // Initial keys empty → the provider key resolves from baseEnv ("sk-original").
    const initial: StoreState = {
      config: {

        server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, BASE_ENV)},
      },
    };
    const { standalone } = harness(initial, {
      baseEnv: testEnv({ OPENAI_API_KEY: 'sk-original' }),
      dataPlane: { fetchImpl: upstream.fetch },
    });
    const root = standalone();

    const put = await root.request('/control/keys/OPENAI_API_KEY', authed('PUT', { value: 'sk-rotated' }));
    assert.equal(put.status, 200);

    const chat = await root.request('/v1/chat/completions', dataPlanePost(CHAT_MODEL));
    assert.equal(chat.status, 200);
    const last = upstream.calls.at(-1);
    assert.ok(last !== undefined);
    assert.equal(last.authorization, 'Bearer sk-rotated', 'keys map overrides baseEnv at request time');
  });

  it('REPLACING a credential advances its stored version, so the retired envelope stops opening', async () => {
    // End-to-end wiring for the anti-resurrection property: the route, the pure
    // operation that records the column, and the custody that reconstructs the
    // AAD from it. The unit-level statement is in `credential-custody.test.ts`.
    const { app, persisted, custody } = harness({ ...base() });

    await app.request('/keys/OPENAI_API_KEY', authed('PUT', { value: 'sk-first' }));
    const afterFirst = persisted.at(-1);
    assert.ok(afterFirst !== undefined);
    assert.equal(afterFirst.credentialVersions?.['OPENAI_API_KEY'], 1);
    const retired = afterFirst.sealedKeys?.['OPENAI_API_KEY'];
    assert.ok(retired !== undefined);

    await app.request('/keys/OPENAI_API_KEY', authed('PUT', { value: 'sk-second' }));
    const afterSecond = persisted.at(-1);
    assert.ok(afterSecond !== undefined);
    assert.equal(afterSecond.credentialVersions?.['OPENAI_API_KEY'], 2, 'a replacement must advance the version column');

    // Paste the retired envelope back into the persisted row and reboot onto it:
    // the store still expects version 2, so the old envelope must not open.
    await assert.rejects(
      () => testCredentialCustody().prime({ ...afterSecond, sealedKeys: { OPENAI_API_KEY: retired } }),
      'a retired envelope opened under a binding that had moved past it'
    );
    // …and the credential that IS current still resolves through the live custody.
    assert.deepEqual(custody.resolve(afterSecond), { OPENAI_API_KEY: 'sk-second' });
  });

  it('a REPLACEMENT whose persistence fails must not leave the rejected credential resolvable', async () => {
    // THE REVIEWER'S REPRODUCTION. Custody used to install the new plaintext into
    // the resolved cache inside `seal()` — i.e. BEFORE `commit` had persisted
    // anything. When the durable write then failed, disk and the controller kept
    // the OLD envelope while the cache held the REJECTED value, and the next
    // unrelated mutation rebuilt the data plane from the old persisted state
    // while resolving the new cached plaintext. A credential that was never
    // committed goes live, presented to a real upstream.
    const upstream = recordingFetch();
    let failPersist = false;
    const { standalone, persisted } = harness(
      { ...base() },
      { baseEnv: testEnv({ OPENAI_API_KEY: 'sk-env' }), dataPlane: { fetchImpl: upstream.fetch }, persistFails: () => failPersist }
    );
    const root = standalone();

    // 1. A credential that DOES commit. This is also the arm that proves the fix
    //    cannot be "never cache until commit" naively: `prepare` builds the
    //    candidate data plane and must resolve this brand-new binding, so a
    //    creation that could not see its own plaintext would 400 right here.
    const created = await root.request('/control/keys/OPENAI_API_KEY', authed('PUT', { value: 'sk-committed' }));
    assert.equal(created.status, 200);

    // 2. A REPLACEMENT that does not. Same binding name, new value, failed write.
    failPersist = true;
    const rejected = await root.request('/control/keys/OPENAI_API_KEY', authed('PUT', { value: 'sk-rejected' }));
    assert.equal(rejected.status, 500, 'a failed durable write must not report success');
    failPersist = false;

    // 3. AN UNRELATED MUTATION — the trigger. It rebuilds the data plane from the
    //    state the controller still holds, which carries the OLD envelope.
    const toggled = await root.request('/control/observability', authed('PUT', { enabled: true }));
    assert.equal(toggled.status, 200);

    // 4. THE ASSERTION. What the upstream is shown must be what was committed.
    const chat = await root.request('/v1/chat/completions', dataPlanePost(CHAT_MODEL));
    assert.equal(chat.status, 200);
    assert.equal(
      upstream.calls.at(-1)?.authorization,
      'Bearer sk-committed',
      'a credential whose persistence FAILED was activated on the data plane'
    );

    // …and nothing about the rejected value reached disk either.
    assert.equal(JSON.stringify(persisted).includes('sk-rejected'), false);
  });
});

// ── THE STRIP AT THE LAYERING SITE ─────────────────────────────────
//
// Write-time rejection stops NEW reserved rows. This is the other half: a store
// written by a build that predates the check must still boot, and the row it
// carries must not take effect. Stripping rather than throwing is deliberate —
// `build()` runs inside `prepare()` and at startup, so a throw would make the
// store unbootable and unfixable through the very API that would remove the row.
describe('controller: a stored TOKEDEX_* row cannot reconfigure authentication', () => {
  it('ignores a state.keys row that would swap the verifier root under the data plane', async () => {
    // The poisoned row names a DIFFERENT root from the one the master-key
    // verifier was computed under. Layered unstripped it wins over `baseEnv`, so
    // the data plane would resolve root 'b' and reject the operator's own key —
    // an install locked out of itself by a credential-API write.
    const poisoned: StoreState = {
      ...base(),
    };
    const controller = createGatewayController(poisoned, { baseEnv: BASE_ENV, dataPlane: { fetchImpl: recordingFetch().fetch } });
    const res = await controller.fetch(new Request('http://local/v1/models', { headers: { Authorization: `Bearer ${MASTER}` } }));
    assert.equal(res.status, 200, 'the stored row changed the root the data plane authenticates under');
  });

  it('keeps sealed ordinary bindings ahead of the environment', async () => {
    const upstream = recordingFetch();
    const { app, controller } = harness({ ...base() }, {
      baseEnv: testEnv({ OPENAI_API_KEY: 'sk-from-the-env' }), dataPlane: { fetchImpl: upstream.fetch },
    });
    const stored = await app.request('/keys/OPENAI_API_KEY', authed('PUT', { value: 'sk-from-the-store' }));
    assert.equal(stored.status, 200);
    const res = await controller.fetch(new Request('http://local/v1/chat/completions', dataPlanePost(CHAT_MODEL)));
    assert.equal(res.status, 200);
    assert.equal(upstream.calls[0]?.authorization, 'Bearer sk-from-the-store');
  });
});

describe('standalone assembly: data plane + control plane share one server', () => {

  it('serves data-plane completions + responses after the control plane is mounted (no route shadowing)', async () => {
    const upstream = recordingFetch();
    const { standalone } = harness(base(), { dataPlane: { fetchImpl: upstream.fetch } });
    const root = standalone();

    const chat = await root.request('/v1/chat/completions', dataPlanePost(CHAT_MODEL));
    assert.equal(chat.status, 200);

    const responses = await root.request('/v1/responses', {
      method: 'POST',
      headers: { Authorization: `Bearer ${MASTER}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: CHAT_MODEL, input: 'hi' }),
    });
    assert.equal(responses.status, 200);
  });

});

describe('control-plane API: prepare → persist → activate ordering (OBS1 hazard fix)', () => {
  it('a persistence failure leaves the running gateway UNCHANGED and returns an error', async () => {
    const { fetch: f } = recordingFetch();
    const controller = createGatewayController(base(), { baseEnv: BASE_ENV, dataPlane: { fetchImpl: f } });
    let persistCalls = 0;
    const operatorLog: string[] = [];
    const app = createControlPlaneApp({
      controller,
      masterKeyVerifier: computeMasterKeyVerifier(MASTER, BASE_ENV),
      env: BASE_ENV,
      persist: () => {
        persistCalls += 1;
        throw new Error('disk full');
      },
      custody: testCredentialCustody(),
      warn: (message) => operatorLog.push(message),
    });

    const before = controller.state();
    const res = await app.request('/keys/ANTHROPIC_API_KEY', authed('PUT', { value: 'synthetic-provider-value' }));
    assert.ok(res.status >= 500, `persist failure surfaces as a server error, got ${res.status}`);
    assert.equal(persistCalls, 1, 'persist was attempted (after a successful prepare)');
    assert.ok(!(await res.text()).includes('disk full'), 'the reply says nothing about the fault');
    assert.ok(operatorLog.some((message) => message.includes('disk full')), 'the operator log has the detail');
    assert.equal(controller.state(), before, 'the running config is NOT activated when persistence fails');
  });

  it('controller.prepare builds without going live; activate is the swap', () => {
    const controller = createGatewayController(base(), { baseEnv: BASE_ENV });
    const s = controller.state();
    const next: StoreState = {
      ...s,
      config: {
        ...s.config,
        virtualKeys: [...s.config.virtualKeys ?? [], { ...mintVirtualKey(undefined, BASE_ENV).entry, allowedModels: [CHAT_MODEL] }],
      },
    };

    const prepared = controller.prepare(next);
    assert.deepEqual(
      controller.state().config.virtualKeys,
      s.config.virtualKeys,
      'prepare must NOT change the running config'
    );

    controller.activate(prepared);
    assert.deepEqual(
      controller.state().config.virtualKeys,
      next.config.virtualKeys,
      'activate swaps the prepared mutation in'
    );
  });

});


it('catalogue reports require authentication, acknowledge an exact ID and keep other pending reports', async () => {
  const second = { ...syntheticCatalogueReport, id: '22222222-2222-4222-8222-222222222222' };
  const { app, controller, persisted } = harness({ ...base(), catalogueReports: [syntheticCatalogueReport, second] });
  assert.equal((await app.request('/catalogue/reports')).status, 401);
  assert.equal((await app.request(`/catalogue/reports/${syntheticCatalogueReport.id}/acknowledge`, { method: 'POST' })).status, 401);
  assert.equal((await app.request('/catalogue/reports/missing/acknowledge', authed('POST'))).status, 400);
  assert.equal(persisted.length, 0);
  const read = await app.request('/catalogue/reports', authed('GET'));
  assert.deepEqual(await read.json(), { reports: [syntheticCatalogueReport, second] });
  const result = await app.request(`/catalogue/reports/${syntheticCatalogueReport.id}/acknowledge`, authed('POST'));
  assert.equal(result.status, 200);
  assert.ok(controller.state().catalogueReports![0]!.acknowledgedAt);
  assert.equal(controller.state().catalogueReports![1]!.acknowledgedAt, null);
  assert.equal(persisted.length, 1);
});
