import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { PROVIDER_DESCRIPTORS, type ProviderDescriptor } from '@tokedex/engine';
import { sealArtifact, TenantConfigurationSchema } from '@tokedex/provider-configuration';

import { compiledCredentials, listCredentialBindings, type CredentialBinding, type CredentialBindingReads } from './credential-bindings.js';
import { createInstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import { testEnv } from '../test-env.fixtures.js';
import type { StoreState } from '../config/store-state.js';
import { testCatalogueInstalledAuthority as defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';
import { unopenedEnvelope } from './credential-custody.fixtures.js';

// The defect these pin: a listing built from stored names alone reported
// "No keys yet" on a container gateway that was routing live traffic, because
// every credential it had came from the process environment and nothing writes
// those to the store. The compiled tenant document names the credential authority.

const VERIFIER = 'hmac1:v1:1f2e3d4c5b6a798807162534435261708f9e0d1c2b3a49586776859403a2b1c0';

// The binding fields most tests pin; `providerInfo` has its own tests below.
function rows(bindings: ReadonlyArray<CredentialBinding>) {
  return bindings.map(({ name, source, providers }) => ({ name, source, providers }));
}

function compiled(sealed: readonly string[] = []): StoreState {
  return {

    compiledAuthoring: defaultTestAuthority().authoring,
    config: {  server: { port: 0, masterKeyVerifier: VERIFIER } },
    ...(sealed.length === 0 ? {} : { sealedKeys: Object.fromEntries(sealed.map((name) => [name, unopenedEnvelope(name)])) }),
  };
}

describe('credential bindings — gateway', () => {
  it('reads the tenant document, not model_list', () => {
    // GEMINI_API_KEY is the case that proves it: `servableModelList` projects
    // only the OpenAI and Anthropic rows, so a model_list-based listing would
    // have hidden the Google credential while Google routes served traffic.
    const bindings = listCredentialBindings(
      compiled(),
      testEnv({ OPENAI_API_KEY: 'sk-o', ANTHROPIC_API_KEY: 'sk-a', GEMINI_API_KEY: 'sk-g', XAI_API_KEY: 'sk-x', FIREWORKS_API_KEY: 'sk-f', DEEPINFRA_API_KEY: 'sk-d', DEEPSEEK_API_KEY: 'sk-ds', LEGACY_ONLY_API_KEY: 'sk-l' }),
    );
    // The provider ids come from the tenant document itself, so the dashboard
    // no longer has to guess the mapping from model_list plus descriptor
    // defaults — which cannot see an operator-chosen compiled reference.
    assert.deepEqual(rows(bindings), [
      { name: 'ANTHROPIC_API_KEY', source: 'environment', providers: ['anthropic'] },
      { name: 'DEEPINFRA_API_KEY', source: 'environment', providers: ['deepinfra'] },
      { name: 'FIREWORKS_API_KEY', source: 'environment', providers: ['fireworks'] },
      { name: 'GEMINI_API_KEY', source: 'environment', providers: ['google'] },
      { name: 'OPENAI_API_KEY', source: 'environment', providers: ['openai'] },
      { name: 'XAI_API_KEY', source: 'environment', providers: ['xai'] },
    ]);
  });

  it('reports a bound credential nothing supplies as unset', () => {
    const bindings = listCredentialBindings(compiled(), testEnv({ OPENAI_API_KEY: 'sk-o' }));
    assert.deepEqual(bindings.filter((b) => b.source === 'unset').map((b) => b.name), ['ANTHROPIC_API_KEY', 'DEEPINFRA_API_KEY', 'FIREWORKS_API_KEY', 'GEMINI_API_KEY', 'XAI_API_KEY']);
  });

  it('includes an explicit Novita credential binding in the inventory', () => {
    const state = compiled();
    const authoring = state.compiledAuthoring!;
    const { revision: _revision, contentDigest: _digest, ...tenant } = TenantConfigurationSchema.parse(authoring.tenantConfiguration);
    const withNovita = { ...state, compiledAuthoring: { ...authoring, tenantConfiguration: sealArtifact('tenant-configuration.v1', { ...tenant, providerTenants: [...tenant.providerTenants, {
      providerTenantId: 'fixture-novita-tenant', providerId: 'novita',
      credentialResolverRef: { kind: 'environment' as const, reference: 'NOVITA_API_KEY' },
      enabledEndpointIds: ['fixture-novita-endpoint'],
    }] }) } };
    const bindings = listCredentialBindings(withNovita, testEnv({ NOVITA_API_KEY: 'synthetic-novita-key' }));
    assert.deepEqual(rows(bindings).find(({ name }) => name === 'NOVITA_API_KEY'), { name: 'NOVITA_API_KEY', source: 'environment', providers: ['novita'] });
    assert.equal(bindings.length, 7);
  });


  it('reports the alias spelling the environment actually holds', () => {
    // A Gemini key kept as GOOGLE_AI_API_KEY satisfies the GEMINI_API_KEY
    // binding HERE, because the compiled credential resolver really does walk
    // `credentialSpellings` at execution time.
    const bindings = listCredentialBindings(compiled(), testEnv({ GOOGLE_AI_API_KEY: 'sk-g' }));
    assert.deepEqual(rows(bindings).find((b) => b.source === 'environment'), { name: 'GOOGLE_AI_API_KEY', source: 'environment', providers: ['google'] });
    assert.ok(!bindings.some((b) => b.name === 'GEMINI_API_KEY'), 'the unsatisfied primary spelling must not also appear');
  });

  it('warns that a key or key pool beside a workload identity principal is ignored, and what to fix when the principal cannot be used', () => {
    const principal = '{"identityProviderId":"idp-fixture","serviceAccountId":"sa-fixture","source":"pod"}';
    const bound = { TOKEDEX_IDENTITY_SOURCES: JSON.stringify({ pod: { file: '/var/run/secrets/tokens/openai', binding: 'OPENAI_WORKLOAD_IDENTITY' } }) };
    const warnings = (env: Record<string, string>, reads: CredentialBindingReads = {}, state = compiled()) =>
      listCredentialBindings(state, testEnv(env), reads).flatMap(({ name, warning, ignored }) => (warning === undefined ? [] : [{ name, warning, ...(ignored === undefined ? {} : { ignored }) }]));
    // The principal's own row is not warned: it is the credential in use.
    assert.deepEqual(warnings({ ...bound, OPENAI_API_KEY: 'sk-o', OPENAI_WORKLOAD_IDENTITY: principal, ANTHROPIC_API_KEY: 'sk-a' }), [
      { name: 'OPENAI_API_KEY', warning: 'Not used: OPENAI_WORKLOAD_IDENTITY is set and takes precedence. Remove this key.', ignored: { by: 'OPENAI_WORKLOAD_IDENTITY', what: 'key' } },
    ]);
    assert.deepEqual(warnings({ ...bound, OPENAI_WORKLOAD_IDENTITY: principal }, { pooledReferences: new Set(['OPENAI_API_KEY']) }), [
      { name: 'OPENAI_API_KEY', warning: 'Not used: OPENAI_WORKLOAD_IDENTITY is set and takes precedence. It is used in place of this key pool, in the workspaces the pool serves.', ignored: { by: 'OPENAI_WORKLOAD_IDENTITY', what: 'key pool' } },
    ]);
    // A stored key custody cannot read yet is not set, so it changes nothing beside a principal.
    assert.deepEqual(warnings({ ...bound, OPENAI_WORKLOAD_IDENTITY: principal }, { sealedReady: () => false }, compiled(['OPENAI_API_KEY'])), []);
    assert.deepEqual(warnings({ OPENAI_WORKLOAD_IDENTITY: principal }), [{ name: 'OPENAI_WORKLOAD_IDENTITY',
      warning: 'OPENAI_WORKLOAD_IDENTITY names an identity source that TOKEDEX_IDENTITY_SOURCES does not bind to it, so requests to OpenAI fail. '
        + 'Bind that source to OPENAI_WORKLOAD_IDENTITY, or remove OPENAI_WORKLOAD_IDENTITY to use a key.' }]);
    // A principal of only whitespace is set, so it is refused as invalid rather than making way for the key.
    assert.deepEqual(warnings({ ...bound, OPENAI_API_KEY: 'sk-o', OPENAI_WORKLOAD_IDENTITY: '   ' }), [
      { name: 'OPENAI_API_KEY', warning: 'Not used: OPENAI_WORKLOAD_IDENTITY is set and takes precedence. Remove this key.', ignored: { by: 'OPENAI_WORKLOAD_IDENTITY', what: 'key' } },
      { name: 'OPENAI_WORKLOAD_IDENTITY', warning: 'OPENAI_WORKLOAD_IDENTITY is not a valid workload identity principal, so requests to OpenAI fail. Correct it, or remove OPENAI_WORKLOAD_IDENTITY to use a key.' },
    ]);
    assert.deepEqual(warnings({ OPENAI_API_KEY: 'sk-o' }), [], 'a key alone is used');
    assert.deepEqual(warnings({ ...bound, OPENAI_WORKLOAD_IDENTITY: principal }), [], 'a principal alone is used');
  });

  it('reports only stored credentials when a compiled store carries no authoring', () => {
    // A static installed authority the control plane cannot enumerate from
    // state. Falling back to `model_list` would describe routes this gateway
    // does not serve.
    const { compiledAuthoring: _authoring, ...staticAuthority } = compiled(['SPARE_API_KEY']);
    assert.deepEqual(
      listCredentialBindings(staticAuthority, testEnv({ LEGACY_ONLY_API_KEY: 'sk-l' })),
      [{ name: 'SPARE_API_KEY', source: 'store', providers: [], providerInfo: [] }],
    );
  });

});

describe('credential bindings — provider info', () => {
  it('names each provider from the catalogue and links a key page from the engine descriptor', () => {
    const state = compiled();
    const catalogue = state.compiledAuthoring!.catalogue as { providers: { providerId: string; displayName: string }[] };
    const displayNames = new Map(catalogue.providers.map((provider) => [provider.providerId, provider.displayName]));
    const descriptors = PROVIDER_DESCRIPTORS as Readonly<Record<string, ProviderDescriptor | undefined>>;
    const bindings = listCredentialBindings(state, testEnv({}));
    assert.ok(bindings.length > 0);
    for (const binding of bindings) {
      assert.deepEqual(binding.providerInfo.map(({ id }) => id), binding.providers, 'aligned with providers');
      for (const info of binding.providerInfo) {
        assert.equal(info.displayName, displayNames.get(info.id) ?? info.id);
        assert.equal(info.apiKeyUrl, descriptors[info.id]?.apiKeyUrl ?? null);
      }
    }
    // At least one provider with a descriptor URL and one without, so both
    // branches above ran.
    const infos = bindings.flatMap((binding) => binding.providerInfo);
    assert.ok(infos.some((info) => info.apiKeyUrl !== null));
    assert.ok(infos.some((info) => info.apiKeyUrl === null));
  });

  it('falls back to the provider id when the catalogue does not name it', () => {
    const state = compiled();
    const authoring = state.compiledAuthoring!;
    const unnamed = { ...state, compiledAuthoring: { ...authoring, catalogue: { ...(authoring.catalogue as object), providers: [] } } };
    for (const binding of listCredentialBindings(unnamed, testEnv({}))) {
      for (const info of binding.providerInfo) assert.equal(info.displayName, info.id);
    }
  });
});

describe('credential bindings — redaction', () => {
  it('never carries a value', () => {
    const bindings = listCredentialBindings(
      compiled(['OPENAI_API_KEY']),
      testEnv({ OPENAI_API_KEY: 'sk-also-secret' }),
    );
    assert.ok(!JSON.stringify(bindings).includes('sk-'), 'a binding listing must be secret-free');
  });
});

describe('credential bindings — every compiled credential kind, as the init wizard asks for them', () => {
  it('lists each value the installed catalogue binds once, with the kind the wizard gives it', () => {
    const installed = createInstalledCompiledGatewayAuthority();
    const state: StoreState = { ...compiled(), compiledAuthoring: installed.authoring };
    const listed = new Map(listCredentialBindings(state, testEnv({})).map((row) => [row.name, row.kind]));
    const wizard = compiledCredentials(installed.authoring);
    for (const { name, kind } of wizard) assert.equal(listed.get(name), kind, name);
    // The Bedrock key pair's companion and its bearer-token alternative are listed before either is set.
    assert.deepEqual(['AWS_BEDROCK_SECRET_ACCESS_KEY', 'AWS_BEDROCK_ACCESS_KEY_ID', 'AWS_BEDROCK_API_KEY'].map((name) => listed.get(name)),
      ['key', 'companion', 'bearer-token']);
  });

  it('lists the shipped optional AWS session token as a companion, set or not, and the bearer token once, as its own kind', () => {
    const installed = createInstalledCompiledGatewayAuthority();
    const state: StoreState = { ...compiled(), compiledAuthoring: installed.authoring };
    // Not one the wizard asks for: it is optional, read only when it is set.
    assert.equal(compiledCredentials(installed.authoring).some(({ name }) => name === 'AWS_BEDROCK_SESSION_TOKEN'), false);
    for (const [env, source] of [[{}, 'unset'], [{ AWS_BEDROCK_SESSION_TOKEN: 'synthetic-session-token' }, 'environment']] as const) {
      const bindings = listCredentialBindings(state, testEnv(env));
      const token = bindings.filter(({ name }) => name === 'AWS_BEDROCK_SESSION_TOKEN');
      assert.deepEqual(token.map(({ source: found, kind, fieldOnly }) => [found, kind, fieldOnly]), [[source, 'companion', true]]);
      assert.deepEqual(bindings.filter(({ name }) => name === 'AWS_BEDROCK_API_KEY').map(({ kind }) => kind), ['bearer-token']);
      assert.ok(!JSON.stringify(bindings).includes('synthetic-session-token'));
    }
  });
});

it('Bedrock shows the projected identity method with its region and marks each supplied key and companion as ignored', () => {
  const state: StoreState = { ...compiled(), compiledAuthoring: createInstalledCompiledGatewayAuthority().authoring };
  const binding = 'AWS_BEDROCK_WORKLOAD_IDENTITY';
  const pair = ['AWS_BEDROCK_SECRET_ACCESS_KEY', 'AWS_BEDROCK_ACCESS_KEY_ID', 'AWS_BEDROCK_SESSION_TOKEN'];
  for (const names of [['AWS_BEDROCK_API_KEY'], ['AWS_BEDROCK_API_KEY', ...pair]]) {
    const env = testEnv({
      ...Object.fromEntries(names.map((name) => [name, 'fixture-secret'])),
      AWS_BEDROCK_REGION: 'us-west-2',
      [binding]: JSON.stringify({ source: 'pod', roleArn: 'arn:aws:iam::000000000000:role/fixture' }),
      TOKEDEX_IDENTITY_SOURCES: JSON.stringify({ pod: { file: '/nonexistent/token', binding } }),
    });
    const rows = listCredentialBindings(state, env);
    const ignored = rows.filter((row) => row.ignored?.by === binding);
    assert.deepEqual(ignored.map((row) => row.name).sort(), [...names].sort());
    for (const row of ignored) assert.match(row.warning!, /^Not used: AWS_BEDROCK_WORKLOAD_IDENTITY/u);
    const method = rows.flatMap((row) => row.configuration ?? []).find((entry) => entry.binding === binding);
    assert.deepEqual(method?.fields.map(({ name, kind }) => [name, kind]), [[binding, 'secret-json'], ['AWS_BEDROCK_REGION', 'setting']]);
    assert.ok(!JSON.stringify(rows).includes('fixture-secret'));
  }
});
