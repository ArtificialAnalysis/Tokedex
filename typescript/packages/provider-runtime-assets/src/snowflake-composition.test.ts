import { validateFixtureCompiled as validateCompiledProviderConfiguration, compileFixtureProviderConfiguration as compileProviderConfiguration } from '../../provider-configuration/src/compiled-validation.fixtures.js';
import { createUpstreamCapabilityAuthority, CatalogueArtifactSchema, projectUpstreamCapabilities } from '@tokedex/provider-configuration';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, createHash, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'vitest';
import { createInMemoryContinuationLeaseStore, type CanonicalResponseRequest } from '@tokedex/core/ir';
import { createRequestAuthorizerRegistry } from '@tokedex/core/provider-utils';
import { createEngine, type CompiledAuthenticationResolver } from '@tokedex/engine';
import { contentDigest, sealArtifact } from '@tokedex/provider-configuration/artifact-digests';
import { AdapterRegistrySnapshotSchema, type AdapterManifest } from '@tokedex/provider-configuration/schemas';
import { openAiCompatibleHost, type OpenAiCompatibleHost } from '@tokedex/openai-compatible';
import {
  getAdapterRegistrySnapshot,
  getBehaviorContractRegistrySnapshot,
  getProjectionContractRegistrySnapshot,
  getRoutingStrategyRegistrySnapshot,
} from './compiled-authority.js';
import { exchangeBindingCredentials, installTrustedAdapters, resolveAuthProfile, signingBindingCredentials, trustedBindingCredentials } from './trusted-adapters.js';
import { createTrustedGatewayProjectionRegistry, createTrustedGatewayRoutingStrategyRegistry } from './trusted-composition.js';

// Snowflake's Chat row through the real trusted composition, an invented
// catalogue and the real request authorizer registry. The key is the shared
// disposable fixture key; the account, user and model are invented. Nothing
// reaches a network.

const ROW = openAiCompatibleHost('snowflake') as OpenAiCompatibleHost;
const PROFILE = ROW.authProfile?.type === 'snowflake-keypair-jwt' ? ROW.authProfile : assert.fail('the Snowflake row signs with its key-pair profile');
const PROFILE_ID = `snowflake.${PROFILE.type}`;
const IMPLEMENTATION = 'snowflake.openai-compatible';
const ACCOUNT = 'fixture-account';
const USER = 'fixture_user';
const MODEL = 'fixture-snowflake-model';
const UPSTREAM = 'fixture-upstream-model';
const CHAT_URL = `https://${ACCOUNT}.snowflakecomputing.com/api/v2/cortex/v1/chat/completions`;
const NOW_MS = Date.UTC(2026, 0, 2, 3, 4, 5);

const DER = readFileSync(new URL('../../../../conformance/fixtures/snowflake-keypair-jwt/test-key.der', import.meta.url));
// Armored from labels, so no literal key block appears in source.
const armor = (label: string) => `${'-'.repeat(5)}${label}${'-'.repeat(5)}`;
const PRIVATE_KEY = `${armor('BEGIN PRIVATE KEY')}\n${DER.toString('base64').match(/.{1,64}/gu)!.join('\n')}\n${armor('END PRIVATE KEY')}\n`;
const PUBLIC_KEY = createPublicKey(createPrivateKey({ key: DER, format: 'der', type: 'pkcs8' }));
const FINGERPRINT = `SHA256:${createHash('sha256').update(PUBLIC_KEY.export({ format: 'der', type: 'spki' })).digest('base64')}`;
const ENV: Readonly<Record<string, string>> = { SNOWFLAKE_PRIVATE_KEY: PRIVATE_KEY, SNOWFLAKE_ACCOUNT: ACCOUNT, SNOWFLAKE_USER: USER };

const BEHAVIORS = [
  { behaviorContractId: 'behavior.chat.history.v1', parameterBindings: [] },
  { behaviorContractId: 'behavior.openai.chat-completions.streaming.v1', parameterBindings: [] },
];

interface Options {
  readonly origin?: string;
  readonly slots?: unknown;
  readonly profile?: unknown;
  readonly providerTenantId?: string;
  readonly credential?: string;
  readonly slotRefs?: Readonly<Record<string, string>>;
  readonly nativeTransport?: unknown;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly provider?: (url: string, init: RequestInit | undefined) => Response;
}

// The installed OpenAI Chat operation, restated for Snowflake's adapter and profile.
function manifest(): AdapterManifest {
  const source = getAdapterRegistrySnapshot().manifests.find((candidate) => candidate.adapterId === 'openai.chat-completions')!;
  const operation = source.operations.find((candidate) => candidate.operationId === 'chat.completions')!;
  return {
    schemaVersion: 'adapter-manifest.v1', adapterId: 'snowflake.chat-completions', adapterVersion: '1.0.0', trustedImplementationId: IMPLEMENTATION,
    operations: [{ ...operation, authProfileId: PROFILE_ID, behaviorCeiling: BEHAVIORS }],
  } as AdapterManifest;
}

function serve(options: Options = {}) {
  const adapters = AdapterRegistrySnapshotSchema.parse(sealArtifact('adapter-registry-snapshot.v1', {
    schemaVersion: 'adapter-registry-snapshot.v1' as const, revisionInputs: { authorityRevision: 'fixture-snowflake-v1' }, manifests: [manifest()],
  }));
  const providerApiId = 'snowflake-fixture-chat';
  const endpointId = `${providerApiId}--${MODEL}`;
  const deploymentId = `${endpointId}--default`;
  const slots = (options.slots ?? ROW.slots) as Record<string, unknown>;
  const catalogue = sealArtifact('catalogue.v1', {
    schemaVersion: 'catalogue.v1' as const,
    revisionInputs: {
      kind: 'source-projection' as const,
      sourceSnapshotDigest: contentDigest('fixture-snowflake-source', { providerApiId }), selectorDigest: contentDigest('fixture-snowflake-selector', { providerApiId }),
      generatorContractVersion: 'provider-catalogue-generator.v1' as const,
    },
    providers: [{ providerId: 'snowflake', displayName: 'Fixture Snowflake' }],
    providerApis: [{
      providerApiId, providerId: 'snowflake', displayName: 'Fixture Snowflake Chat', origin: options.origin ?? ROW.origin, slots,
      ...(options.nativeTransport === undefined ? {} : { nativeTransport: options.nativeTransport }),
      authProfiles: { [PROFILE_ID]: options.profile ?? PROFILE },
      adapterManifestRef: { adapterId: 'snowflake.chat-completions', adapterVersion: '1.0.0' },
    }],
    models: [{ modelId: MODEL, displayName: MODEL }],
    endpoints: [{
      endpointId, providerApiId, modelId: MODEL, upstreamModelId: UPSTREAM, maxOutputTokens: 1024,
      routes: [{ operationId: 'chat.completions', nativeOperationId: 'openai.chat-completions.create', behaviorBindings: BEHAVIORS, degradationIds: [] }],
    }],
  });
  const slotRefs = Object.fromEntries(Object.keys(slots).map((name) => [name, { kind: 'environment', reference: options.slotRefs?.[name] ?? ROW.slotResolverRefs![name]!.reference }]));
  const providerTenantId = options.providerTenantId ?? 'snowflake-default';
  const tenantConfiguration = sealArtifact('tenant-configuration.v1', {
    schemaVersion: 'tenant-configuration.v1' as const, revisionInputs: { authorityRevision: 'fixture-snowflake-v1' }, tenantId: 'production',
    providerTenants: [{
      providerTenantId, providerId: 'snowflake',
      credentialResolverRef: { kind: 'environment' as const, reference: options.credential ?? ROW.credential },
      slotResolverRefs: slotRefs, enabledEndpointIds: [endpointId],
    }],
    fidelityPolicies: [{ policyVersion: 'fidelity-admission-policy.v1' as const, policyId: 'fixture-strict', mode: 'strict' as const }],
    deployments: [{
      deploymentId, endpointId, providerTenantId, operationIds: ['chat.completions'], fidelityPolicyId: 'fixture-strict',
      continuationPolicies: [{ operationId: 'chat.completions', continuationDomainId: 'openai.chat-completions.conversation', continuationPolicyId: 'canonical-history' }],
      behaviorSelections: [{ operationId: 'chat.completions', bindings: BEHAVIORS }], limits: { maxNativeAttempts: 1 }, enabled: true,
    }],
    deploymentGroups: [{
      groupId: `${MODEL}-chat`, clientDialectId: 'openai.chat-completions', publicModelId: MODEL,
      projectionContractRef: { projectionContractId: 'gateway.openai-chat.v5', projectionContractVersion: '5.0.0' },
      enabled: true, discovery: { listed: true }, deploymentIds: [deploymentId], operationId: 'chat.completions', behaviorSelections: BEHAVIORS,
      routing: {
        routingStrategyRef: { routingStrategyId: 'routing.single.v1', routingStrategyVersion: '1.0.0' }, maxTotalNativeAttempts: 1,
        withinGroupRetryableFailureClasses: ['provider-unavailable' as const, 'rate-limited' as const, 'timeout' as const, 'transport-error' as const], fallbackRules: [],
      },
    }],
  });
  const { revision: _revision, contentDigest: _digest, ...behavior } = getBehaviorContractRegistrySnapshot();
  const behaviorRegistry = sealArtifact('behavior-contract-registry-snapshot.v1', { ...behavior, ...projectUpstreamCapabilities(CatalogueArtifactSchema.parse(catalogue), behavior.parameterDomains) });
  const authority = createUpstreamCapabilityAuthority(behaviorRegistry);
  const env = options.env ?? ENV;
  const counts = { reads: 0 };
  const sent: { url: string; headers: Headers; body: Record<string, unknown>; redirect: RequestRedirect | undefined }[] = [];
  const registry = createRequestAuthorizerRegistry({ kinds: ['static-header', 'snowflake-keypair-jwt'], now: () => NOW_MS });
  const authentication: CompiledAuthenticationResolver = {
    resolve: (identity, op) => registry.authorizer(resolveAuthProfile(op) as never,
      { tenantId: 'production', providerTenantId: identity.deployment.providerTenantId, reference: identity.deployment.credentialResolverRef.reference },
      {
        candidateId: 'fixture',
        read: () => { counts.reads += 1; return env[identity.deployment.credentialResolverRef.reference] ?? ''; },
        readCompanion: (name) => { counts.reads += 1; return env[name]; },
      }),
    isReady: () => true,
  };
  const build = () => {
    const input = compileProviderConfiguration({
      catalogue, tenantConfiguration, adapterRegistry: adapters, behaviorContractRegistry: behaviorRegistry,
      projectionContractRegistry: getProjectionContractRegistrySnapshot(), routingStrategyRegistry: getRoutingStrategyRegistrySnapshot(),
    } as unknown as Parameters<typeof compileProviderConfiguration>[0]);
    return createEngine({
      mode: 'compiled',
      compiled: {
        input,
        composition: {
          adapters: installTrustedAdapters(adapters, input.deployments),
          projections: createTrustedGatewayProjectionRegistry(getProjectionContractRegistrySnapshot()),
          routingStrategies: createTrustedGatewayRoutingStrategyRegistry(getRoutingStrategyRegistrySnapshot()),
          behaviors: authority,
          validator: { validate: (value) => validateCompiledProviderConfiguration(value, authority) },
        },
        ports: {
          authentication,
          slotResolver: { resolve: (_identity, reference) => { counts.reads += 1; return reference.kind === 'environment' ? env[reference.reference] : undefined; } },
          continuationStore: createInMemoryContinuationLeaseStore(),
          fetchImpl: async (request, init) => {
            const url = typeof request === 'string' ? request : request instanceof URL ? request.href : request.url;
            const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
            sent.push({ url, headers: new Headers(init?.headers), body, redirect: init?.redirect });
            return options.provider?.(url, init) ?? (body['stream'] === true ? chunks(TERMINAL_CHUNKS) : completion());
          },
        },
      },
    });
  };
  const address = { tenantId: 'production', clientDialectId: 'openai.chat-completions', publicModelId: MODEL } as const;
  const owner = { ownerKey: 'owner' } as const;
  const request: CanonicalResponseRequest = { model: MODEL, input: 'Hi', maxOutputTokens: 64 };
  return {
    counts, sent,
    respond: async () => build().respond(address, request, owner),
    stream: async () => {
      const events: { type: string }[] = [];
      for await (const event of build().stream(address, { ...request, stream: true }, owner) as AsyncIterable<{ event: { type: string } }>) events.push(event.event);
      return events;
    },
  };
}

function completion(): Response {
  return Response.json({
    id: 'chatcmpl-fixture', object: 'chat.completion', created: 1, model: UPSTREAM,
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ready' } }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
}

type Chunk = Record<string, unknown>;
const chunk = (choices: unknown[], extra: Chunk = {}): Chunk => ({ id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: 1, model: UPSTREAM, choices, ...extra });
const USAGE = { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
const TERMINAL_CHUNKS: readonly Chunk[] = [
  chunk([{ index: 0, delta: { role: 'assistant', content: 'ready' }, finish_reason: null }]),
  chunk([{ index: 0, delta: {}, finish_reason: 'stop' }], USAGE),
];
function chunks(list: readonly Chunk[]): Response {
  return new Response(`${list.map((entry) => `data: ${JSON.stringify(entry)}\n\n`).join('')}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
}

const decodeSegment = (segment: string) => JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as Record<string, unknown>;

function assertSigned(headers: Headers): string {
  assert.equal(headers.get('x-snowflake-authorization-token-type'), 'KEYPAIR_JWT');
  const match = /^Bearer ([^.\s]+)\.([^.\s]+)\.([^.\s]+)$/u.exec(headers.get('authorization') ?? '');
  assert.ok(match !== null, 'a bearer JWT');
  const [, header, claims, signature] = match;
  assert.deepEqual(decodeSegment(header!), { alg: 'RS256', typ: 'JWT' });
  const issuedAt = Math.floor(NOW_MS / 1000);
  assert.deepEqual(decodeSegment(claims!), {
    iss: `FIXTURE-ACCOUNT.FIXTURE_USER.${FINGERPRINT}`, sub: 'FIXTURE-ACCOUNT.FIXTURE_USER', iat: issuedAt, exp: issuedAt + PROFILE.tokenLifetimeSeconds,
  });
  assert.equal(verify('sha256', Buffer.from(`${header}.${claims}`), PUBLIC_KEY, Buffer.from(signature!, 'base64url')), true, 'signed by the fixture key');
  return `${header}.${claims}.${signature}`;
}

test('the Snowflake row is its reviewed Chat host: account template, key-pair profile and max_completion_tokens', () => {
  assert.deepEqual({ origin: ROW.origin, pathPrefix: ROW.pathPrefix, credential: ROW.credential, slots: ROW.slots, slotResolverRefs: ROW.slotResolverRefs, authProfile: ROW.authProfile, maxTokensField: ROW.maxTokensField, catalogueAdmission: ROW.catalogueAdmission }, {
    origin: 'https://{account}.snowflakecomputing.com/api/v2/cortex', pathPrefix: '/v1', credential: 'SNOWFLAKE_PRIVATE_KEY',
    slots: { account: { kind: 'host-label', pattern: '^[a-z][a-z0-9]*-[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$' } },
    slotResolverRefs: { account: { kind: 'environment', reference: 'SNOWFLAKE_ACCOUNT' } },
    authProfile: { type: 'snowflake-keypair-jwt', header: 'authorization', credentialFormat: 'pkcs8-pem.v1', userReference: 'SNOWFLAKE_USER', tokenLifetimeSeconds: 3600, refreshSkewSeconds: 300 },
    maxTokensField: 'max_completion_tokens', catalogueAdmission: false,
  });
});

test('the Snowflake key and user are signing credentials, never a token exchange, and owned by Snowflake alone', () => {
  for (const name of ['SNOWFLAKE_PRIVATE_KEY', 'SNOWFLAKE_USER']) {
    assert.ok(signingBindingCredentials().includes(name), name);
    assert.deepEqual(trustedBindingCredentials().filter((binding) => binding.credential === name).map((binding) => binding.providerId), ['snowflake'], name);
  }
  assert.equal(exchangeBindingCredentials().includes('SNOWFLAKE_PRIVATE_KEY'), false);
});

test('a Snowflake Chat request is signed with a key-pair JWT for its account and user, at the exact Chat URL', async () => {
  const served = serve();
  const result = await served.respond();
  assert.equal(result.responses[0]?.status, 'completed');
  assert.equal(served.sent.length, 1);
  const [call] = served.sent;
  assert.equal(call!.url, CHAT_URL);
  assert.equal(call!.redirect, 'manual', 'the data plane does not follow redirects');
  assertSigned(call!.headers);
  assert.equal(call!.body['model'], UPSTREAM);
  assert.equal(call!.body['max_completion_tokens'], 64);
  assert.equal(Object.hasOwn(call!.body, 'max_tokens'), false, 'Snowflake refuses max_tokens');
  assert.equal(JSON.stringify(call!.body).includes('PRIVATE KEY'), false);
});

test('a Snowflake account as Snowflake prints it, in uppercase, reaches its lowercase host and keeps its uppercase claims', async () => {
  const served = serve({ env: { ...ENV, SNOWFLAKE_ACCOUNT: ACCOUNT.toUpperCase() } });
  const result = await served.respond();
  assert.equal(result.responses[0]?.status, 'completed');
  assert.equal(served.sent.length, 1);
  assert.equal(served.sent[0]!.url, CHAT_URL);
  assertSigned(served.sent[0]!.headers);
});

test('a Snowflake Chat stream is signed the same way and completes on its finish_reason', async () => {
  const served = serve();
  const events = await served.stream();
  assert.equal(events.at(-1)?.type, 'response.completed');
  assert.equal(served.sent[0]?.url, CHAT_URL);
  assert.equal(served.sent[0]?.body['stream'], true);
  assertSigned(served.sent[0]!.headers);
});

// A Claude stream on Snowflake may end without a finish_reason. Until that
// terminal shape is reviewed on the wire, such a stream is a truncated one:
// it fails as a transport error and is never reported as a completed answer.
test('a Snowflake stream that ends without a finish_reason fails as truncated, never completed', async () => {
  for (const [name, list] of [
    ['usage after the last delta', [TERMINAL_CHUNKS[0]!, chunk([], USAGE)]],
    ['no usage', [TERMINAL_CHUNKS[0]!]],
  ] as const) {
    const served = serve({ provider: () => chunks(list) });
    const outcome = await served.stream().then((events) => events.at(-1)?.type, (error: unknown) => (error instanceof Error ? error.name : 'thrown'));
    assert.equal(outcome, 'NetworkError', name);
  }
});

// Valid seals, one substitution each: nothing is read, signed or sent.
const refusals: readonly [string, Options][] = [
  ['another host template', { origin: 'https://{account}.snowflakecomputing.example/api/v2/cortex' }],
  ['another slot grammar', { slots: { account: { kind: 'host-label', pattern: '^[a-z0-9-]+$' } } }],
  ['a bearer override', { profile: { type: 'bearer', header: 'authorization' } }],
  ['another user companion', { profile: { ...PROFILE, userReference: 'SNOWFLAKE_FIXTURE_OTHER_USER' } }],
  ['another token lifetime', { profile: { ...PROFILE, tokenLifetimeSeconds: 600 } }],
  ['a native transport', { nativeTransport: { basePath: '', requestPath: '/v1/chat/completions' } }],
  // The row's own account: its ProviderTenant, credential and slot reference.
  ['another ProviderTenant', { providerTenantId: 'snowflake-fixture-other' }],
  ['another credential reference', { credential: 'SNOWFLAKE_FIXTURE_OTHER_KEY' }],
  ['another account slot reference', { slotRefs: { account: 'SNOWFLAKE_FIXTURE_OTHER_ACCOUNT' } }],
  // Each reserved name only in its own role.
  ['the user as the primary credential', { credential: 'SNOWFLAKE_USER' }],
  ['the key as the user companion', { profile: { ...PROFILE, userReference: 'SNOWFLAKE_PRIVATE_KEY' } }],
  ['the key as the account slot', { slotRefs: { account: 'SNOWFLAKE_PRIVATE_KEY' } }],
  ['the user as the account slot', { slotRefs: { account: 'SNOWFLAKE_USER' } }],
];
for (const [name, change] of refusals) {
  test(`Snowflake refuses ${name} before any read, signature or send`, async () => {
    const served = serve(change);
    await assert.rejects(served.respond(), /outside this trusted binding|bindings are not admitted|does not match its trusted ProviderAPI|slot/u);
    assert.deepEqual([served.counts.reads, served.sent.length], [0, 0]);
  });
}

test('a missing Snowflake user or key fails authorization with nothing sent and no key text in the error', async () => {
  for (const [name, env] of [
    ['no user', { ...ENV, SNOWFLAKE_USER: undefined }],
    ['no key', { ...ENV, SNOWFLAKE_PRIVATE_KEY: undefined }],
    ['an encrypted key', { ...ENV, SNOWFLAKE_PRIVATE_KEY: PRIVATE_KEY.replaceAll('PRIVATE KEY', 'ENCRYPTED PRIVATE KEY') }],
  ] as const) {
    const served = serve({ env });
    const error = await served.respond().then(() => undefined, (caught: unknown) => caught);
    assert.ok(error !== undefined, name);
    assert.equal(served.sent.length, 0, name);
    const text = JSON.stringify(error, Object.getOwnPropertyNames(error as object)) + String(error);
    for (const secret of ['PRIVATE KEY', DER.toString('base64').slice(0, 32), USER]) assert.equal(text.includes(secret), false, `${name} leaks`);
  }
});

test('Snowflake provider errors and redirects carry no JWT or key, and no redirect is followed', async () => {
  for (const status of [401, 307]) {
    const served = serve({
      provider: (_url, init) => {
        const authorization = new Headers(init?.headers).get('authorization') ?? '';
        return new Response(JSON.stringify({ code: '390144', message: `JWT token is invalid: ${authorization}` }), { status, headers: { 'content-type': 'application/json', location: 'https://elsewhere.example.invalid/' } });
      },
    });
    const error = await served.respond().then(() => undefined, (caught: unknown) => caught);
    assert.ok(error !== undefined, String(status));
    assert.equal(served.sent.length, 1, 'one send, no redirect followed');
    const jwt = assertSigned(served.sent[0]!.headers);
    const text = JSON.stringify(error, Object.getOwnPropertyNames(error as object)) + String(error);
    for (const secret of [jwt, jwt.split('.')[2]!, 'PRIVATE KEY']) assert.equal(text.includes(secret), false, `${status} leaks`);
  }
});

// With the generic provider-error scrub, every caller-visible field of an
// upstream error is scrubbed of the signed JWT, not just its message.
test("a Snowflake error's code, type and request id never echo the signed JWT", async () => {
  const served = serve({
    provider: (_url, init) => {
      const authorization = new Headers(init?.headers).get('authorization') ?? '';
      const jwt = authorization.replace(/^Bearer /u, '');
      return new Response(JSON.stringify({ error: { message: `JWT token is invalid: ${authorization}`, code: `bad_jwt:${jwt}`, type: `auth:${authorization}` } }), {
        status: 401, headers: { 'content-type': 'application/json', 'x-request-id': `req-${jwt}` },
      });
    },
  });
  const error = await served.respond().then(() => undefined, (caught: unknown) => caught);
  assert.equal(served.sent.length, 1);
  const jwt = assertSigned(served.sent[0]!.headers);
  let data: Record<string, unknown> | undefined;
  for (let cause: unknown = error; cause instanceof Error && data === undefined; cause = cause.cause) {
    const candidate = (cause as { data?: Record<string, unknown> }).data;
    if (candidate !== undefined && 'providerCode' in candidate) data = candidate;
  }
  assert.ok(data !== undefined, 'a provider error with its upstream fields');
  assert.deepEqual([data['providerCode'], data['providerType'], data['requestId']], ['bad_jwt:[redacted]', 'auth:[redacted]', 'req-[redacted]']);
  const text = JSON.stringify(error, Object.getOwnPropertyNames(error as object)) + String(error) + JSON.stringify(data);
  for (const secret of [jwt, jwt.split('.')[2]!]) assert.equal(text.includes(secret), false);
});
