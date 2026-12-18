import { validateFixtureCompiled as validateCompiledProviderConfiguration, compileFixtureProviderConfiguration as compileProviderConfiguration } from '../../provider-configuration/src/compiled-validation.fixtures.js';
import { createUpstreamCapabilityAuthority, CatalogueArtifactSchema, projectUpstreamCapabilities } from '@tokedex/provider-configuration';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { RouterError } from '@tokedex/core';
import { createInMemoryContinuationLeaseStore, createInvocationSecretRegistry, FidelityError, type CanonicalResponseRequest, type ModelStreamEvent, type IngressRequestContext } from '@tokedex/core/ir';
import { decodeCanonicalResponsesRequest, encodeCanonicalResponsesResponse } from '@tokedex/codecs/responses';
import { decodeCompiledAnthropicRequest } from '@tokedex/codecs/anthropic';
import { decodeCompiledGoogleGenerateContentRequest, encodeCompiledGoogleGenerateContentResponse } from '@tokedex/codecs/google';
import { createRequestAuthorizerRegistry, createWorkloadIdentityMinter } from '@tokedex/core/provider-utils';
import { providerFileUrlOwner } from '@tokedex/codecs/internal/input-modalities';
import { createEngine, type CompiledAuthenticationResolver } from '@tokedex/engine';
import { contentDigest, sealArtifact } from '@tokedex/provider-configuration/artifact-digests';
import { VERTEX_CHAT_HOST, VERTEX_GENERATE_CONTENT_HOST, VERTEX_MESSAGES_HOST, VERTEX_SERVICE_ACCOUNT_PROFILE, VERTEX_SERVICE_ACCOUNT_PROFILE_ID } from '@tokedex/provider-configuration/vertex-hosts';
import { AdapterRegistrySnapshotSchema, type AdapterManifest } from '@tokedex/provider-configuration/schemas';
import {
  getAdapterRegistrySnapshot,
  getBehaviorContractRegistrySnapshot,
  getProjectionContractRegistrySnapshot,
  getRoutingStrategyRegistrySnapshot,
} from './compiled-authority.js';
import { exchangeBindingCredentials, installTrustedAdapters, resolveAuthProfile, workloadIdentityOf } from './trusted-adapters.js';
import { createTrustedGatewayProjectionRegistry, createTrustedGatewayRoutingStrategyRegistry } from './trusted-composition.js';

// Vertex's three reviewed rows through the real trusted composition, an invented
// catalogue, the real request authorizer registry and a stub token endpoint.
// The service-account key is generated per run; every project, location,
// model and token is invented. Nothing reaches a network.

const PROJECT = 'fixture-project';
const LOCATION = 'north-east1';
const BEHAVIORS = [
  { behaviorContractId: 'behavior.chat.history.v1', parameterBindings: [] },
  { behaviorContractId: 'behavior.openai.chat-completions.streaming.v1', parameterBindings: [] },
];
const ACCESS_TOKEN = 'fixture-vertex-access-token';

const PEM = (der: ArrayBuffer) => `-----BEGIN PRIVATE KEY-----\n${Buffer.from(der).toString('base64')}\n-----END PRIVATE KEY-----\n`;
const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const PRIVATE_KEY = PEM(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
const SERVICE_ACCOUNT = JSON.stringify({
  type: 'service_account', project_id: PROJECT, private_key_id: 'fixture-key-id', private_key: PRIVATE_KEY,
  client_email: 'fixture-robot@fixture-project.iam.gserviceaccount.example', token_uri: 'https://token.example.invalid/ignored',
});
const ENV: Readonly<Record<string, string>> = { VERTEX_SERVICE_ACCOUNT_JSON: SERVICE_ACCOUNT, VERTEX_PROJECT: PROJECT, VERTEX_LOCATION: LOCATION, GEMINI_API_KEY: 'fixture-gemini-api-key' };

type Family = 'gemini' | 'claude' | 'chat';
const FAMILY = {
  gemini: { host: VERTEX_GENERATE_CONTENT_HOST, adapterId: 'vertex.generate-content', installedAdapterId: 'google.generate-content', upstream: 'fixture-gemini-model', model: 'fixture-vertex-gemini', domain: 'vertex.generate-content.conversation' },
  claude: { host: VERTEX_MESSAGES_HOST, adapterId: 'vertex.messages', installedAdapterId: 'anthropic.messages', upstream: 'fixture-claude-model@20260101', model: 'fixture-vertex-claude', domain: 'anthropic.messages.conversation' },
  // A partner model on Vertex's OpenAI endpoint, on the shared Chat continuation domain.
  chat: { host: VERTEX_CHAT_HOST, adapterId: 'vertex.chat-completions', installedAdapterId: 'openai.chat-completions', upstream: 'fixture-publisher/fixture-partner-maas', model: 'fixture-vertex-partner', domain: 'openai.chat-completions.conversation' },
} as const;

interface Options {
  readonly family: Family;
  readonly federated?: boolean;
  readonly template?: 0 | 1;
  readonly origin?: string;
  readonly slots?: unknown;
  readonly profile?: unknown;
  readonly implementationId?: string;
  readonly operationFrom?: Family;
  readonly nativeTransport?: unknown;
  readonly providerTenantId?: string;
  readonly credential?: string;
  readonly slotRefs?: Readonly<Record<string, string>>;
  readonly token?: 'issued' | 'redirect' | 'refused' | 403 | 429 | 503;
  /** The environment slots and the key are read from; every value set unless replaced. */
  readonly env?: Readonly<Record<string, string>>;
  readonly behaviors?: readonly string[];
  readonly request?: CanonicalResponseRequest;
  // The public lane: Responses by default, or Gemini's own GenerateContent.
  readonly lane?: 'responses' | 'google' | 'messages';
  readonly domain?: string;
  readonly provider?: (url: string, init: RequestInit | undefined) => Response;
  /** Serve the Group from the Gemini API's installed adapter too, after the Vertex member, ordered with two attempts. */
  readonly alongsideDirect?: boolean;
}

// The installed operation of the family's direct adapter, restated for Vertex's adapter and profile.
function manifest(options: Options): AdapterManifest {
  const family = FAMILY[options.family];
  const source = getAdapterRegistrySnapshot().manifests.find((candidate) => candidate.adapterId === FAMILY[options.operationFrom ?? options.family].installedAdapterId)!;
  const operation = source.operations.find((candidate) => candidate.operationId === 'chat.completions')!;
  return {
    ...source, adapterId: FAMILY[options.operationFrom ?? options.family].adapterId, trustedImplementationId: options.implementationId ?? family.host.implementationId,
    operations: [{ ...operation, authProfileId: VERTEX_SERVICE_ACCOUNT_PROFILE_ID, behaviorCeiling: behaviorsOf(options),
      continuationDomainIds: [options.domain ?? family.domain] }],
  } as AdapterManifest;
}

// Each extra behavior with the parameter bindings its installed ceiling carries.
const INSTALLED_BINDINGS = new Map(getAdapterRegistrySnapshot().manifests.flatMap((entry) => entry.operations.flatMap((operation) => operation.behaviorCeiling))
  .map((binding) => [binding.behaviorContractId, binding] as const));
const REQUIRED = new Map(getBehaviorContractRegistrySnapshot().behaviorContracts.map((contract) => [contract.behaviorContractId, contract.requiredBehaviorContractIds ?? []] as const));
// The extras and every contract they require, each once.
function closure(ids: readonly string[]): string[] {
  const out: string[] = [];
  const visit = (id: string) => { if (out.includes(id) || BEHAVIORS.some((base) => base.behaviorContractId === id)) return; for (const required of REQUIRED.get(id) ?? []) visit(required); out.push(id); };
  for (const id of ids) visit(id);
  return out;
}
// The native Gemini projection reviews no Chat streaming behavior.
const behaviorsOf = (options: Options) => [...BEHAVIORS.filter((binding) => options.lane === undefined || options.lane === 'responses' || binding.behaviorContractId !== 'behavior.openai.chat-completions.streaming.v1'), ...closure(options.behaviors ?? []).map((behaviorContractId) => INSTALLED_BINDINGS.get(behaviorContractId) ?? { behaviorContractId, parameterBindings: [] })];

const decodeSegment = (segment: string) => JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as Record<string, unknown>;

function serve(options: Options) {
  const family = FAMILY[options.family];
  const template = family.host.templates[options.template ?? 0];
  const laneContract = options.lane === 'google'
    ? { clientDialectId: 'google.generate-content', projectionContractId: 'gateway.google-generate-content.v3', projectionContractVersion: '3.0.0' }
    : options.lane === 'messages'
    ? { clientDialectId: 'anthropic.messages', projectionContractId: 'gateway.anthropic-messages.v4', projectionContractVersion: '4.0.0' }
    : { clientDialectId: 'openai.responses', projectionContractId: 'gateway.openai-responses.v2', projectionContractVersion: '2.0.0' };
  const lane = { ...laneContract, operationId: getProjectionContractRegistrySnapshot().contracts.find((contract) => contract.projectionContractId === laneContract.projectionContractId)!.semanticOperationId };
  // The Gemini API's installed adapter, held to the same behavior ceiling as the Vertex member.
  const installed = getAdapterRegistrySnapshot().manifests.find((candidate) => candidate.adapterId === FAMILY.gemini.installedAdapterId)!;
  const direct = options.alongsideDirect === true ? {
    ...installed,
    operations: installed.operations.filter((candidate) => candidate.operationId === 'chat.completions').map((candidate) => ({ ...candidate, behaviorCeiling: behaviorsOf(options) })),
  } as AdapterManifest : undefined;
  const adapters = AdapterRegistrySnapshotSchema.parse(sealArtifact('adapter-registry-snapshot.v1', {
    schemaVersion: 'adapter-registry-snapshot.v1' as const, revisionInputs: { authorityRevision: 'fixture-vertex-v1' }, manifests: [manifest(options), ...(direct === undefined ? [] : [direct])],
  }));
  const directOperation = direct?.operations.find((candidate) => candidate.operationId === 'chat.completions');
  const directEndpointId = `google-fixture-direct--${family.model}`;
  const directDeploymentId = `${directEndpointId}--default`;
  const providerApiId = `vertex-fixture-${options.family}-${options.template === 1 ? 'global' : 'regional'}`;
  const endpointId = `${providerApiId}--${family.model}`;
  const deploymentId = `${endpointId}--default`;
  const operation = adapters.manifests[0]!.operations[0]!;
  const slots = (options.slots ?? template.slots) as Record<string, unknown>;
  const catalogue = sealArtifact('catalogue.v1', {
    schemaVersion: 'catalogue.v1' as const,
    revisionInputs: {
      kind: 'source-projection' as const,
      sourceSnapshotDigest: contentDigest('fixture-vertex-source', { providerApiId }), selectorDigest: contentDigest('fixture-vertex-selector', { providerApiId }),
      generatorContractVersion: 'provider-catalogue-generator.v1' as const,
    },
    providers: [{ providerId: 'vertex', displayName: 'Fixture Vertex' }, ...(direct === undefined ? [] : [{ providerId: 'google', displayName: 'Fixture Google' }])],
    providerApis: [{
      providerApiId, providerId: 'vertex', displayName: 'Fixture Vertex', origin: options.origin ?? template.origin, slots,
      nativeTransport: options.nativeTransport ?? family.host.nativeTransport,
      authProfiles: { [VERTEX_SERVICE_ACCOUNT_PROFILE_ID]: options.profile ?? VERTEX_SERVICE_ACCOUNT_PROFILE },
      adapterManifestRef: { adapterId: adapters.manifests[0]!.adapterId, adapterVersion: adapters.manifests[0]!.adapterVersion },
    }, ...(direct === undefined ? [] : [{
      providerApiId: 'google-fixture-direct', providerId: 'google', displayName: 'Fixture Google', origin: 'https://generativelanguage.googleapis.com',
      adapterManifestRef: { adapterId: direct.adapterId, adapterVersion: direct.adapterVersion },
    }])],
    models: [{ modelId: family.model, displayName: family.model }],
    endpoints: [{
      endpointId, providerApiId, modelId: family.model, upstreamModelId: family.upstream, maxOutputTokens: 1024,
      ...((options.operationFrom ?? options.family) === 'claude'
        ? { native: { adapterId: 'vertex.messages', messagesWire: { midConversationSystem: 'accepted', thinkingBlock: 'absent', adaptiveThinking: 'accepted', outputEffort: 'accepted', disabledThinking: 'accepted' } } }
        : {}),
      routes: [{ operationId: 'chat.completions', nativeOperationId: operation.nativeOperationIds[0], behaviorBindings: behaviorsOf(options), degradationIds: [] }],
    }, ...(directOperation === undefined ? [] : [{
      endpointId: directEndpointId, providerApiId: 'google-fixture-direct', modelId: family.model, upstreamModelId: family.upstream, maxOutputTokens: 1024,
      routes: [{ operationId: 'chat.completions', nativeOperationId: directOperation.nativeOperationIds[0], behaviorBindings: behaviorsOf(options), degradationIds: [] }],
    }])],
  });
  const slotRefs = Object.fromEntries(Object.keys(slots).map((name) => [name, options.slotRefs?.[name] !== undefined
    ? { kind: 'environment', reference: options.slotRefs[name] }
    : family.host.slotResolverRefs[name as keyof typeof family.host.slotResolverRefs] ?? { kind: 'environment', reference: `VERTEX_${name.toUpperCase()}` }]));
  const providerTenantId = options.providerTenantId ?? family.host.providerTenantId;
  const tenantConfiguration = sealArtifact('tenant-configuration.v1', {
    schemaVersion: 'tenant-configuration.v1' as const, revisionInputs: { authorityRevision: 'fixture-vertex-v1' }, tenantId: 'production',
    providerTenants: [{
      providerTenantId, providerId: 'vertex',
      credentialResolverRef: { kind: 'environment' as const, reference: options.credential ?? family.host.credential },
      slotResolverRefs: slotRefs, enabledEndpointIds: [endpointId],
    }, ...(direct === undefined ? [] : [{
      providerTenantId: 'google-default', providerId: 'google',
      credentialResolverRef: { kind: 'environment' as const, reference: 'GEMINI_API_KEY' }, slotResolverRefs: {}, enabledEndpointIds: [directEndpointId],
    }])],
    fidelityPolicies: [{ policyVersion: 'fidelity-admission-policy.v1' as const, policyId: 'fixture-strict', mode: 'strict' as const }],
    deployments: [{
      deploymentId, endpointId, providerTenantId, operationIds: ['chat.completions'], fidelityPolicyId: 'fixture-strict',
      continuationPolicies: [{ operationId: 'chat.completions', continuationDomainId: operation.continuationDomainIds[0]!, continuationPolicyId: operation.continuationPolicyIds[0]! }],
      behaviorSelections: [{ operationId: 'chat.completions', bindings: behaviorsOf(options) }], limits: { maxNativeAttempts: 1 }, enabled: true,
    }, ...(directOperation === undefined ? [] : [{
      deploymentId: directDeploymentId, endpointId: directEndpointId, providerTenantId: 'google-default', operationIds: ['chat.completions'], fidelityPolicyId: 'fixture-strict',
      continuationPolicies: [{ operationId: 'chat.completions', continuationDomainId: directOperation.continuationDomainIds[0]!, continuationPolicyId: directOperation.continuationPolicyIds[0]! }],
      behaviorSelections: [{ operationId: 'chat.completions', bindings: behaviorsOf(options) }], limits: { maxNativeAttempts: 1 }, enabled: true,
    }])],
    deploymentGroups: [{
      groupId: `${family.model}-${lane.clientDialectId}`, clientDialectId: lane.clientDialectId, publicModelId: family.model,
      projectionContractRef: { projectionContractId: lane.projectionContractId, projectionContractVersion: lane.projectionContractVersion },
      enabled: true, discovery: { listed: true }, deploymentIds: direct === undefined ? [deploymentId] : [deploymentId, directDeploymentId], operationId: lane.operationId,
      ...(lane.operationId === 'chat.completions' ? {} : { targetOperationId: 'chat.completions' }), behaviorSelections: behaviorsOf(options),
      routing: {
        routingStrategyRef: direct === undefined ? { routingStrategyId: 'routing.single.v1', routingStrategyVersion: '1.0.0' } : { routingStrategyId: 'routing.ordered.v1', routingStrategyVersion: '2.0.0' }, maxTotalNativeAttempts: direct === undefined ? 1 : 2,
        withinGroupRetryableFailureClasses: ['provider-unavailable' as const, 'rate-limited' as const, 'timeout' as const, 'transport-error' as const], fallbackRules: [],
      },
    }],
  });
  const { revision: _revision, contentDigest: _digest, ...behavior } = getBehaviorContractRegistrySnapshot();
  const behaviorRegistry = sealArtifact('behavior-contract-registry-snapshot.v1', { ...behavior, ...projectUpstreamCapabilities(CatalogueArtifactSchema.parse(catalogue), behavior.parameterDomains) });
  const authority = createUpstreamCapabilityAuthority(behaviorRegistry);
  const counts = { reads: 0, exchanges: 0, keyReads: 0 };
  const env = options.env ?? ENV;
  const exchanges: { url: string; redirect: RequestRedirect | undefined; assertion: string }[] = [];
  const sent: { url: string; headers: Headers; body: string; redirect: RequestRedirect | undefined }[] = [];
  const tokenFetch: typeof fetch = async (request, init) => {
    counts.exchanges += 1;
    exchanges.push({ url: String(request instanceof Request ? request.url : request), redirect: init?.redirect, assertion: new URLSearchParams(String(init?.body)).get(options.federated ? 'subject_token' : 'assertion') ?? '' });
    if (options.token === 'redirect') return new Response(null, { status: 307, headers: { location: 'https://token.example.invalid/elsewhere' } });
    if (typeof options.token === 'number') return Response.json({ error: 'fixture-assertion' }, { status: options.token });
    if (options.token === 'refused') return Response.json({ error: 'invalid_grant', error_description: `bad assertion ${exchanges.at(-1)!.assertion}` }, { status: 400 });
    return Response.json({ access_token: ACCESS_TOKEN, expires_in: 3600, token_type: 'Bearer' });
  };
  const workloadIdentity = createWorkloadIdentityMinter({ fetch: tokenFetch, sources: {
    bound: (source, binding) => source === 'pod' && binding === 'VERTEX_WORKLOAD_IDENTITY',
    read: async () => 'fixture-assertion',
  } });
  const registry = createRequestAuthorizerRegistry({ kinds: ['static-header', 'oauth2-jwt-bearer'], fetch: tokenFetch, workloadIdentity, now: () => Date.UTC(2026, 0, 2, 3, 4, 5) });
  const authentication: CompiledAuthenticationResolver = {
    resolve: (identity, op) => registry.authorizer(resolveAuthProfile(op) as never,
      { tenantId: 'production', providerTenantId: identity.deployment.providerTenantId, reference: identity.deployment.credentialResolverRef.reference },
      { candidateId: 'fixture', read: () => { counts.reads += 1; counts.keyReads += 1; if (options.federated) throw new Error('unexpected key read'); return env[identity.deployment.credentialResolverRef.reference] ?? ''; },
        readCompanion: (name) => {
          counts.reads += 1;
          return options.federated && name === 'VERTEX_WORKLOAD_IDENTITY'
            ? JSON.stringify({ source: 'pod', projectNumber: '12345', poolId: 'pool', providerId: 'issuer' }) : undefined;
        } },
      workloadIdentityOf(identity.deployment)),
    isReady: () => true,
  };
  const compile = () => compileProviderConfiguration({
    catalogue, tenantConfiguration, adapterRegistry: adapters, behaviorContractRegistry: behaviorRegistry,
    projectionContractRegistry: getProjectionContractRegistrySnapshot(), routingStrategyRegistry: getRoutingStrategyRegistrySnapshot(),
  } as unknown as Parameters<typeof compileProviderConfiguration>[0]);
  const validate = (value: unknown) => validateCompiledProviderConfiguration(value, authority);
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
            sent.push({ url, headers: new Headers(init?.headers), body: String(init?.body), redirect: init?.redirect });
            return options.provider?.(url, init) ?? reply(options.family, JSON.parse(String(init?.body)) as Record<string, unknown>, url);
          },
        },
      },
    });
  };
  const address = { tenantId: 'production', clientDialectId: lane.clientDialectId, publicModelId: family.model } as const;
  const owner = { ownerKey: 'owner' } as const;
  const request: CanonicalResponseRequest = options.request ?? { model: family.model, input: 'Hi', maxOutputTokens: 64 };
  return {
    counts, exchanges, sent, compile, validate,
    engine: build,
    respond: async (body: CanonicalResponseRequest = request) => build().respond(address, body, owner),
    stream: async () => {
      const events: ModelStreamEvent['event'][] = [];
      for await (const event of build().stream(address, { ...request, stream: true }, owner) as AsyncIterable<ModelStreamEvent>) events.push(event.event);
      return events;
    },
  };
}

function reply(family: Family, body: Record<string, unknown>, url: string): Response {
  const streaming = url.includes(':stream');
  if (family === 'chat') {
    // As the probe found Vertex's OpenAI endpoint answering: reasoning in reasoning_content, no reasoning token count.
    const usage = { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 };
    if (body['stream'] !== true) {
      return Response.json({ id: 'chatcmpl-fixture', object: 'chat.completion', created: 0, model: 'fixture', choices: [{ index: 0, message: { role: 'assistant', content: 'ready', reasoning_content: 'Thinking it over.' }, finish_reason: 'stop' }], usage });
    }
    const chunk = (fields: Record<string, unknown>) => ({ id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: 0, model: 'fixture', ...fields });
    const chunks = [
      chunk({ choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'Thinking it over.' }, finish_reason: null }] }),
      chunk({ choices: [{ index: 0, delta: { content: 'ready' }, finish_reason: null }] }),
      chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
      chunk({ choices: [], usage }),
    ];
    return new Response(`${chunks.map((entry) => `data: ${JSON.stringify(entry)}\n\n`).join('')}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  }
  if (family === 'gemini') {
    const chunk = { candidates: [{ content: { role: 'model', parts: [{ text: 'ready' }] }, finishReason: 'STOP', index: 0 }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } };
    return streaming ? new Response(`data: ${JSON.stringify(chunk)}\r\n\r\n`, { headers: { 'content-type': 'text/event-stream' } }) : Response.json(chunk);
  }
  if (body['stream'] === true) {
    const events = [
      { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ready' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ];
    return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  }
  return Response.json({ id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture', content: [{ type: 'text', text: 'ready' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
}

const REGIONAL = `https://${LOCATION}-aiplatform.googleapis.com/v1/projects/${PROJECT}/locations/${LOCATION}`;
const GLOBAL = `https://aiplatform.googleapis.com/v1/projects/${PROJECT}/locations/global`;
const EXPECTED_URL = {
  gemini: { buffered: '/publishers/google/models/fixture-gemini-model:generateContent', streamed: '/publishers/google/models/fixture-gemini-model:streamGenerateContent?alt=sse' },
  claude: { buffered: '/publishers/anthropic/models/fixture-claude-model%4020260101:rawPredict', streamed: '/publishers/anthropic/models/fixture-claude-model%4020260101:streamRawPredict' },
  chat: { buffered: '/endpoints/openapi/chat/completions', streamed: '/endpoints/openapi/chat/completions' },
} as const;

async function assertExchange(exchanges: readonly { url: string; redirect: RequestRedirect | undefined; assertion: string }[]): Promise<void> {
  assert.equal(exchanges.length, 1, 'one token exchange');
  assert.equal(exchanges[0]!.url, VERTEX_SERVICE_ACCOUNT_PROFILE.tokenEndpoint, "the reviewed endpoint, never the key's token_uri");
  assert.equal(exchanges[0]!.redirect, 'manual');
  const [header, claims, signature] = exchanges[0]!.assertion.split('.');
  assert.deepEqual(decodeSegment(header!), { alg: 'RS256', typ: 'JWT', kid: 'fixture-key-id' });
  const payload = decodeSegment(claims!);
  assert.equal(payload['aud'], VERTEX_SERVICE_ACCOUNT_PROFILE.tokenEndpoint);
  assert.equal(payload['scope'], VERTEX_SERVICE_ACCOUNT_PROFILE.scope);
  assert.equal(payload['iss'], 'fixture-robot@fixture-project.iam.gserviceaccount.example');
  assert.equal(Number(payload['exp']) - Number(payload['iat']), VERTEX_SERVICE_ACCOUNT_PROFILE.assertionLifetimeSeconds);
  const verified = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', pair.publicKey, Buffer.from(signature!, 'base64url'), new TextEncoder().encode(`${header}.${claims}`));
  assert.equal(verified, true, 'signed by the service account key');
}

for (const family of ['gemini', 'claude', 'chat'] as const) {
  for (const template of [0, 1] as const) {
    const where = template === 0 ? 'regional' : 'global';
    const origin = template === 0 ? REGIONAL : GLOBAL;
    test(`${family} on Vertex, ${where}: workload identity replaces the service-account key`, async () => {
      const served = serve({ family, template, federated: true });
      await served.respond();
      assert.deepEqual(served.exchanges, [{ url: 'https://sts.googleapis.com/v1/token', redirect: 'manual', assertion: 'fixture-assertion' }]);
      assert.equal(served.counts.keyReads, 0);
      assert.deepEqual(served.sent.map((call) => [call.url, call.headers.get('authorization')]),
        [[`${origin}${EXPECTED_URL[family].buffered}`, `Bearer ${ACCESS_TOKEN}`]]);
    });
    test(`${family} on Vertex, ${where}: buffered, through the reviewed token exchange`, async () => {
      const served = serve({ family, template });
      const result = await served.respond();
      assert.equal(result.responses[0]?.status, 'completed');
      assert.equal(result.responses[0]?.provider, FAMILY[family].host.providerId);
      await assertExchange(served.exchanges);
      assert.equal(served.sent.length, 1);
      const [call] = served.sent;
      assert.equal(call!.url, `${origin}${EXPECTED_URL[family].buffered}`);
      assert.equal(call!.headers.get('authorization'), `Bearer ${ACCESS_TOKEN}`);
      assert.equal(call!.redirect, 'manual', 'the data plane does not follow redirects');
      const body = JSON.parse(call!.body) as Record<string, unknown>;
      if (family === 'chat') {
        assert.equal(body['model'], FAMILY.chat.upstream, 'the model is named in the body, as Vertex names it');
        assert.notEqual(body['stream'], true, 'a buffered call does not stream');
        const output = JSON.stringify(result.responses[0]);
        assert.ok(output.includes('Thinking it over.'), 'reasoning_content is read as reasoning');
        return;
      }
      assert.equal(Object.hasOwn(body, 'model'), false, 'the model is addressed by the path');
      if (family === 'claude') {
        assert.equal(body['anthropic_version'], 'vertex-2023-10-16');
        assert.equal(call!.headers.has('anthropic-version'), false);
        assert.notEqual(body['stream'], true, 'a buffered call does not stream');
      } else {
        assert.ok((body['contents'] as { role?: string }[]).every((content) => typeof content.role === 'string'), 'Vertex requires a role on every content');
      }
    });

    test(`${family} on Vertex, ${where}: streamed`, async () => {
      const served = serve({ family, template });
      const events = await served.stream();
      const terminal = events.at(-1);
      assert.equal(terminal?.type, 'response.completed');
      assert.equal(terminal.response.provider, FAMILY[family].host.providerId);
      assert.equal(served.sent[0]?.url, `${origin}${EXPECTED_URL[family].streamed}`);
      assert.equal(served.sent[0]?.headers.get('authorization'), `Bearer ${ACCESS_TOKEN}`);
      if (family === 'chat') assert.equal((JSON.parse(served.sent[0]!.body) as Record<string, unknown>)['stream'], true, 'one path; the body chooses streaming');
      if (family === 'claude') {
        const body = JSON.parse(served.sent[0]!.body) as Record<string, unknown>;
        assert.equal(body['stream'], true, 'streamRawPredict keeps stream in the body');
        assert.equal(body['anthropic_version'], 'vertex-2023-10-16');
      }
    });
  }

  // Valid seals, one substitution each: nothing is read, exchanged or sent.
  const refusals: readonly [string, Omit<Options, 'family'>][] = [
    ['another host template', { origin: 'https://{location}-aiplatform.example.invalid/v1/projects/{project}/locations/{location}' }],
    ['another slot grammar', { slots: { location: { kind: 'host-label', pattern: '^.*$' }, project: { kind: 'path-segment', pattern: '^[a-z][a-z0-9-]{4,28}[a-z0-9]$' } } }],
    ['another token endpoint', { profile: { ...VERTEX_SERVICE_ACCOUNT_PROFILE, tokenEndpoint: 'https://token.example.invalid/token' } }],
    ['another scope', { profile: { ...VERTEX_SERVICE_ACCOUNT_PROFILE, scope: 'https://www.googleapis.com/auth/devstorage.read_only' } }],
    ['another assertion lifetime', { profile: { ...VERTEX_SERVICE_ACCOUNT_PROFILE, assertionLifetimeSeconds: 600 } }],
    ['a bearer override', { profile: { type: 'bearer', header: 'authorization' } }],
    ['an API-key override', { profile: { type: 'api-key', header: 'x-goog-api-key' } }],
    ['another native transport', { nativeTransport: { basePath: '', requestPath: '/publishers/fixture/models/{model}:predict', streamPath: '/publishers/fixture/models/{model}:streamPredict' } }],
    ['an unpinned implementation reading the key', { implementationId: `vertex.fixture-${family}` }],
    ['the other family\'s dialect', { operationFrom: family === 'gemini' ? 'claude' : 'gemini' }],
    // The row's own account: its ProviderTenant, credential and slot references.
    ['another ProviderTenant', { providerTenantId: 'vertex-fixture-other' }],
    ['another credential reference', { credential: 'VERTEX_FIXTURE_OTHER_KEY_JSON' }],
    ['another project slot reference, regional', { slotRefs: { project: 'VERTEX_FIXTURE_OTHER_PROJECT' } }],
    ['another location slot reference, regional', { slotRefs: { location: 'VERTEX_FIXTURE_OTHER_LOCATION' } }],
    ['another project slot reference, global', { template: 1, slotRefs: { project: 'VERTEX_FIXTURE_OTHER_PROJECT' } }],
    // The reserved key read by another implementation as a companion or a slot, with its own primary credential.
    ['the key as a SigV4 session-token companion', { implementationId: `vertex.fixture-${family}-signing`, credential: 'FIXTURE_SIGNING_SECRET',
      profile: { type: 'aws-sigv4', service: 'bedrock', accessKeyIdReference: 'FIXTURE_SIGNING_KEY_ID', sessionTokenReference: 'VERTEX_SERVICE_ACCOUNT_JSON' } }],
    ['the key as a SigV4 access-key companion', { implementationId: `vertex.fixture-${family}-signing`, credential: 'FIXTURE_SIGNING_SECRET',
      profile: { type: 'aws-sigv4', service: 'bedrock', accessKeyIdReference: 'VERTEX_SERVICE_ACCOUNT_JSON' } }],
    ['the key as a slot reference', { implementationId: `vertex.fixture-${family}-slot`, credential: 'FIXTURE_OTHER_SECRET', slotRefs: { project: 'VERTEX_SERVICE_ACCOUNT_JSON' } }],
  ];
  for (const [name, change] of refusals) {
    test(`${family} on Vertex refuses ${name} before any read, exchange or send`, async () => {
      const served = serve({ family, federated: true, ...change });
      // Refused by the trusted binding at admission, not by a later failure.
      await assert.rejects(served.respond(), /outside this trusted binding|bindings are not admitted/u);
      assert.deepEqual([served.counts.reads, served.counts.exchanges, served.sent.length], [0, 0, 0]);
    });
  }

  test(`${family} on Vertex: a refused or redirected exchange is an authentication failure with nothing sent and no secret disclosed`, async () => {
    for (const token of ['refused', 'redirect'] as const) {
      const served = serve({ family, token });
      const error = await served.respond().then(() => undefined, (caught: unknown) => caught);
      assert.ok(error !== undefined, token);
      assert.equal(served.sent.length, 0, token);
      const text = JSON.stringify(error, Object.getOwnPropertyNames(error as object)) + String(error);
      for (const secret of [served.exchanges[0]!.assertion, 'BEGIN PRIVATE KEY', PRIVATE_KEY.split('\n')[1]!.slice(0, 32)]) assert.equal(text.includes(secret), false, `${token} leaks`);
    }
  });

  test(`${family} on Vertex: provider errors and redirects carry no assertion, key or bearer`, async () => {
    for (const status of [401, 307]) {
      const served = serve({
        family,
        provider: () => new Response(JSON.stringify({ error: { code: status, message: `echo Bearer ${ACCESS_TOKEN}` } }), { status, headers: { 'content-type': 'application/json', location: 'https://elsewhere.example.invalid/' } }),
      });
      const error = await served.respond().then(() => undefined, (caught: unknown) => caught);
      assert.ok(error !== undefined, String(status));
      assert.equal(served.sent.length, 1, 'one send, no redirect followed');
      const text = JSON.stringify(error, Object.getOwnPropertyNames(error as object)) + String(error);
      for (const secret of [ACCESS_TOKEN, served.exchanges[0]!.assertion, 'BEGIN PRIVATE KEY']) assert.equal(text.includes(secret), false, `${status} leaks`);
    }
  });
}

test('a Vertex identity never mints on another provider or an unreviewed template', () => {
  for (const { host } of Object.values(FAMILY)) {
    const deployment = { providerId: host.providerId, trustedImplementationId: host.implementationId };
    for (const { origin } of host.templates) {
      assert.equal(workloadIdentityOf({ ...deployment, providerId: 'google', providerApiOrigin: origin }), undefined);
      assert.equal(workloadIdentityOf({ ...deployment, providerApiOrigin: origin.replace('.googleapis.com', '.example.invalid') }), undefined);
    }
  }
});

test('the service-account key is reserved to the two Vertex rows and is never a pool entry', () => {
  // Beside the Vertex key, only the workload identity principals are exchanged.
  assert.deepEqual(exchangeBindingCredentials(), [VERTEX_GENERATE_CONTENT_HOST.credential, 'OPENAI_WORKLOAD_IDENTITY', 'ANTHROPIC_WORKLOAD_IDENTITY', 'VERTEX_WORKLOAD_IDENTITY', 'AZURE_WORKLOAD_IDENTITY', 'AWS_BEDROCK_WORKLOAD_IDENTITY']);
  assert.equal(VERTEX_MESSAGES_HOST.credential, VERTEX_GENERATE_CONTENT_HOST.credential);
  assert.equal(VERTEX_CHAT_HOST.credential, VERTEX_GENERATE_CONTENT_HOST.credential);
});

for (const [template, missing] of [[0, 'VERTEX_LOCATION'], [0, 'VERTEX_PROJECT'], [1, 'VERTEX_PROJECT']] as const) {
  test(`chat on Vertex, ${template === 0 ? 'regional' : 'global'}: an unset ${missing} is not ready, before the key is read or exchanged`, async () => {
    const { [missing]: _unset, ...env } = ENV;
    const served = serve({ family: 'chat', template, env });
    await assert.rejects(served.respond(), /no credential-ready deployment with valid endpoint configuration/u);
    assert.deepEqual([served.counts.keyReads, served.counts.exchanges, served.sent.length], [0, 0, 0]);
  });
}

test("Gemini Files never selects a Vertex deployment: neither Vertex origin is a file store's", () => {
  // The engine keeps files only where the origin is the deployment provider's own file store.
  for (const origin of [REGIONAL, GLOBAL]) assert.equal(providerFileUrlOwner(`${origin}/`), undefined, origin);
});

// Replay. Vertex signs with the direct APIs' own state types, and no public
// envelope records which host issued a signature. Claude on Vertex shares the
// Anthropic Messages continuation domain, since Vertex, the Anthropic API,
// Bedrock and Azure accept each other's signed thinking: it admits the same
// signed replay, and an echoed signature is sent as the client returned it.
// Gemini on Vertex admits signed tool continuations, as the Gemini API does,
// and replays signatures as Google returned them; its Groups keep every member
// on Vertex, because Google refuses a signature the other host issued.
const SIGNED_REPLAY = {
  claude: ['behavior.anthropic.messages.signed-reasoning-state.v1', 'behavior.anthropic.messages.redacted-reasoning-state.v1', 'behavior.anthropic.messages.signed-tool-continuation.v1'],
  // google.generate-content.signed-tool-continuation.v1 needs include-thoughts,
  // which the installed Responses projection doesn't admit, so only the opaque
  // variant can reach a Vertex Responses Group at all.
  gemini: ['behavior.google.generate-content.opaque-signed-tool-continuation.v1'],
} as const;
const ROUNDTRIP = { claude: 'behavior.anthropic.messages.function-roundtrip.v1', gemini: 'behavior.google.generate-content.function-roundtrip.v1' } as const;
const INGRESS: IngressRequestContext = { dialect: 'openai.responses', clientProfile: 'openai-sdk', endpoint: '/v1/responses', transport: 'json', fidelityPolicy: 'strict', apiVersion: '2026-08-01' };
const TOOL = { type: 'function' as const, name: 'lookup', description: 'Find a fixture', parameters: { type: 'object', properties: { q: { type: 'string' } } } };

function decodePublic(body: unknown): CanonicalResponseRequest {
  const sensitiveValues = createInvocationSecretRegistry(() => 'vertex-hosts');
  try { return decodeCanonicalResponsesRequest(body, { request: INGRESS, sensitiveValues }).value.request; } finally { sensitiveValues.dispose(); }
}

// Turn 1 signs its reasoning (Claude) or its tool call (Gemini); turn 2 would answer.
function signedTurn(family: Family): (url: string, init: RequestInit | undefined) => Response {
  if (family === 'claude') {
    return () => Response.json({ id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture', stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
      content: [{ type: 'thinking', thinking: 'Look it up.', signature: 'fixture-vertex-signature' }, { type: 'tool_use', id: 'toolu_fixture', name: 'lookup', input: { q: 'x' } }] });
  }
  return () => Response.json({ usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'call_fixture', name: 'lookup', args: { q: 'x' } }, thoughtSignature: 'Zml4dHVyZS12ZXJ0ZXgtc2lnbmF0dXJl' }] }, finishReason: 'STOP', index: 0 }] });
}

test('gemini on Vertex: a Group selecting the opaque signed tool continuation compiles', () => {
  const served = serve({ family: 'gemini', behaviors: [ROUNDTRIP.gemini, ...SIGNED_REPLAY.gemini] });
  const compiled = served.compile() as unknown as { deploymentGroups: { capabilities: string[] }[] };
  assert.ok(compiled.deploymentGroups[0]!.capabilities.includes('continuation.signed-tool-state'));
});

test('gemini on Vertex beside the Gemini API: a Group serving both compiles and validates, each member on its own continuation domain', () => {
  const served = serve({ family: 'gemini', behaviors: [ROUNDTRIP.gemini, ...SIGNED_REPLAY.gemini], alongsideDirect: true });
  const compiled = served.compile() as unknown as { deployments: { trustedImplementationId: string; operations: { continuationDomainId: string }[] }[]; deploymentGroups: { deploymentIds: string[] }[] };
  assert.equal(compiled.deploymentGroups[0]!.deploymentIds.length, 2);
  assert.deepEqual(compiled.deployments.map((deployment) => deployment.trustedImplementationId).sort(), ['google.direct', 'google.vertex']);
  assert.equal(new Set(compiled.deployments.map((deployment) => deployment.operations[0]!.continuationDomainId)).size, 2);
  served.validate(compiled);
});

// Each host answers the other's thought signature with HTTP 400 INVALID_ARGUMENT.
// The native lane admits the signed tool continuation that carries thoughts.
const NATIVE_SIGNED_TOOL = 'behavior.google.generate-content.signed-tool-continuation.v1';
const refusedSignature = (message: string) => Response.json({ error: { code: 400, message, status: 'INVALID_ARGUMENT' } }, { status: 400 });
const SIGNED_CALL_HISTORY = { contents: [
  { role: 'user', parts: [{ text: 'Find it.' }] },
  { role: 'model', parts: [{ functionCall: { id: 'call_fixture', name: 'lookup', args: { q: 'x' } }, thoughtSignature: 'Zml4dHVyZS1kaXJlY3Qtc2lnbmF0dXJl' }] },
  { role: 'user', parts: [{ functionResponse: { id: 'call_fixture', name: 'lookup', response: { result: 'found' } } }] },
], tools: [{ functionDeclarations: [{ name: 'lookup', description: 'Find a fixture', parameters: { type: 'object', properties: { q: { type: 'string' } } } }] }] };

test('gemini on Vertex beside the Gemini API, native lane: a thought signature one host refuses is retried on the other host', async () => {
  const served = serve({ family: 'gemini', lane: 'google', behaviors: [ROUNDTRIP.gemini, NATIVE_SIGNED_TOOL], alongsideDirect: true,
    provider: (url, init) => (url.includes('aiplatform') ? refusedSignature('Invalid thought signature.') : reply('gemini', JSON.parse(String(init?.body)) as Record<string, unknown>, url)) });
  const decode = (body: unknown) => decodeCompiledGoogleGenerateContentRequest(body, { publicModelId: FAMILY.gemini.model, stream: false });
  await served.respond(decode(SIGNED_CALL_HISTORY));
  assert.deepEqual(served.sent.map((entry) => new URL(entry.url).host), [`${LOCATION}-aiplatform.googleapis.com`, 'generativelanguage.googleapis.com']);
  for (const entry of served.sent) assert.match(entry.body, /"thoughtSignature":"Zml4dHVyZS1kaXJlY3Qtc2lnbmF0dXJl"/u);
});

test('gemini on Vertex beside the Gemini API, native lane: a missing signature is not retried, since no host could take it', async () => {
  const served = serve({ family: 'gemini', lane: 'google', behaviors: [ROUNDTRIP.gemini, NATIVE_SIGNED_TOOL], alongsideDirect: true,
    provider: () => refusedSignature('Function call is missing a thought_signature in functionCall parts.') });
  const decode = (body: unknown) => decodeCompiledGoogleGenerateContentRequest(body, { publicModelId: FAMILY.gemini.model, stream: false });
  await assert.rejects(served.respond(decode(SIGNED_CALL_HISTORY)));
  assert.equal(served.sent.length, 1);
});

test('claude on Vertex: a Group selecting every signed replay behavior compiles and validates on the Anthropic Messages continuation domain', () => {
  const served = serve({ family: 'claude', behaviors: [ROUNDTRIP.claude, ...SIGNED_REPLAY.claude] });
  const compiled = served.compile() as unknown as { deployments: { trustedImplementationId: string; operations: { continuationDomainId: string }[] }[]; deploymentGroups: { capabilities: string[] }[] };
  assert.deepEqual(compiled.deployments.map((deployment) => [deployment.trustedImplementationId, deployment.operations[0]!.continuationDomainId]), [['anthropic.vertex', 'anthropic.messages.conversation']]);
  for (const capability of ['reasoning.signed-state', 'reasoning.redacted-state', 'continuation.signed-tool-state']) {
    assert.ok(compiled.deploymentGroups[0]!.capabilities.includes(capability), capability);
  }
  served.validate(compiled);
});

test('claude on Vertex: an echoed thinking signature is sent verbatim with the follow-up', async () => {
  const served = serve({ family: 'claude', behaviors: [ROUNDTRIP.claude, ...SIGNED_REPLAY.claude], provider: signedTurn('claude'),
    request: { model: FAMILY.claude.model, input: [{ type: 'message', role: 'user', content: 'Find it.' }], tools: [TOOL], maxOutputTokens: 64 } });
  const first = await served.respond();
  const published = JSON.parse(JSON.stringify(encodeCanonicalResponsesResponse(first, INGRESS))) as { output: { type: string; call_id?: string }[] };
  const call = published.output.find((item) => item.type === 'function_call');
  assert.ok(call?.call_id !== undefined, 'turn 1 published its tool call');
  const followUp = decodePublic({ model: FAMILY.claude.model, tools: [{ type: 'function', name: 'lookup', parameters: TOOL.parameters }],
    input: [{ role: 'user', content: 'Find it.' }, ...published.output, { type: 'function_call_output', call_id: call.call_id, output: 'found' }] });
  await served.respond({ ...followUp, maxOutputTokens: 64 }).catch(() => undefined);
  assert.equal(served.sent.length, 2, 'the follow-up was sent');
  assert.match(served.sent[1]!.body, /"type":"thinking","thinking":"Look it up\.","signature":"fixture-vertex-signature"/u);
});

test('gemini on Vertex: an echoed tool-call signature is sent verbatim with the follow-up', async () => {
  const served = serve({ family: 'gemini', behaviors: [ROUNDTRIP.gemini, ...SIGNED_REPLAY.gemini], provider: signedTurn('gemini'),
    request: { model: FAMILY.gemini.model, input: [{ type: 'message', role: 'user', content: 'Find it.' }], tools: [TOOL], maxOutputTokens: 64 } });
  const first = await served.respond();
  const published = JSON.parse(JSON.stringify(encodeCanonicalResponsesResponse(first, INGRESS))) as { output: { type: string; call_id?: string }[] };
  const call = published.output.find((item) => item.type === 'function_call');
  assert.ok(call?.call_id !== undefined, 'turn 1 published its tool call');
  const followUp = decodePublic({ model: FAMILY.gemini.model, tools: [{ type: 'function', name: 'lookup', parameters: TOOL.parameters }],
    input: [{ role: 'user', content: 'Find it.' }, ...published.output, { type: 'function_call_output', call_id: call.call_id, output: 'found' }] });
  await served.respond({ ...followUp, maxOutputTokens: 64 }).catch(() => undefined);
  assert.equal(served.sent.length, 2, 'the follow-up was sent');
  assert.match(served.sent[1]!.body, /"thoughtSignature":"Zml4dHVyZS12ZXJ0ZXgtc2lnbmF0dXJl"/u);
});

// Signatures ride content parts too: a Gemini thoughtSignature on a text or
// thought part, and the Responses path's part-level state. On Vertex, as on the
// Gemini API, they're replayed as Google returned them.
const GEMINI_SIGNED_TEXT = () => Response.json({ usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
  candidates: [{ content: { role: 'model', parts: [
    { text: 'Thinking it over.', thought: true, thoughtSignature: 'Zml4dHVyZS10aG91Z2h0LXNpZw==' },
    { text: 'Here it is.', thoughtSignature: 'Zml4dHVyZS10ZXh0LXNpZw==' },
  ] }, finishReason: 'STOP', index: 0 }] });

for (const [variant, part] of [
  ['model text', { text: 'Here it is.', thoughtSignature: 'Zml4dHVyZS10ZXh0LXNpZw==' }],
  ['a thought', { text: 'Thinking it over.', thought: true, thoughtSignature: 'Zml4dHVyZS10aG91Z2h0LXNpZw==' }],
] as const) {
  test(`gemini on Vertex, native lane: an echoed signature on ${variant} is sent verbatim`, async () => {
    const served = serve({ family: 'gemini', lane: 'google', provider: GEMINI_SIGNED_TEXT });
    const decode = (body: unknown) => decodeCompiledGoogleGenerateContentRequest(body, { publicModelId: FAMILY.gemini.model, stream: false });
    const first = await served.respond(decode({ contents: [{ role: 'user', parts: [{ text: 'Find it.' }] }] }));
    const published = JSON.parse(JSON.stringify(encodeCompiledGoogleGenerateContentResponse(first))) as { candidates: { content: { parts: Record<string, unknown>[] } }[] };
    assert.ok(published.candidates[0]!.content.parts.some((entry) => entry.thoughtSignature === part.thoughtSignature), 'the public output carries the signature');
    const exchanges = served.counts.exchanges;
    const followUp = { contents: [{ role: 'user', parts: [{ text: 'Find it.' }] }, { role: 'model', parts: [part] }, { role: 'user', parts: [{ text: 'Again.' }] }] };
    await served.respond(decode(followUp));
    assert.equal(served.sent.length, 2, 'the follow-up was sent');
    assert.ok(served.counts.exchanges - exchanges <= 1, 'at most one token exchange for the follow-up');
    assert.deepEqual((JSON.parse(served.sent[1]!.body) as { contents: { parts: Record<string, unknown>[] }[] }).contents[1]!.parts[0], part);
  });
}

test('gemini on Vertex, native lane: the same history without signatures is sent', async () => {
  const served = serve({ family: 'gemini', lane: 'google' });
  const decode = (body: unknown) => decodeCompiledGoogleGenerateContentRequest(body, { publicModelId: FAMILY.gemini.model, stream: false });
  await served.respond(decode({ contents: [{ role: 'user', parts: [{ text: 'Find it.' }] }, { role: 'model', parts: [{ text: 'Thinking it over.', thought: true }, { text: 'Here it is.' }] }, { role: 'user', parts: [{ text: 'Again.' }] }] }));
  assert.equal(served.sent.length, 1);
  assert.equal(JSON.stringify(served.sent[0]!.body).includes('thoughtSignature'), false);
});

// The canonical Responses path: the part-level state the native decoder keeps
// on output text and on reasoning text reaches a Responses Group unchanged.
for (const [variant, part] of [
  ['output text', { text: 'Here it is.', thoughtSignature: 'Zml4dHVyZS10ZXh0LXNpZw==' }],
  ['reasoning text', { text: 'Thinking it over.', thought: true, thoughtSignature: 'Zml4dHVyZS10aG91Z2h0LXNpZw==' }],
] as const) {
  test(`gemini on Vertex, Responses lane: part-level signed state on ${variant} is sent verbatim`, async () => {
    const served = serve({ family: 'gemini' });
    const request = decodeCompiledGoogleGenerateContentRequest({ contents: [{ role: 'user', parts: [{ text: 'Find it.' }] }, { role: 'model', parts: [part] }, { role: 'user', parts: [{ text: 'Again.' }] }] },
      { publicModelId: FAMILY.gemini.model, stream: false });
    assert.match(JSON.stringify(request.input), /google\.thought_signature/u, 'the canonical request keeps the part-level state');
    await served.respond({ ...request, maxOutputTokens: 64 });
    assert.equal(served.sent.length, 1);
    assert.match(served.sent[0]!.body, new RegExp(`"thoughtSignature":"${part.thoughtSignature}"`, 'u'));
  });
}

// Claude's signatures ride thinking and redacted_thinking blocks.
for (const [variant, block] of [
  ['thinking block', { type: 'thinking', thinking: 'Look it up.', signature: 'fixture-vertex-signature' }],
  ['redacted_thinking block', { type: 'redacted_thinking', data: 'Zml4dHVyZS1yZWRhY3RlZA==' }],
] as const) {
  test(`claude on Vertex, native lane: an echoed ${variant} is sent verbatim`, async () => {
    const served = serve({ family: 'claude', lane: 'messages', behaviors: SIGNED_REPLAY.claude });
    const request = decodeCompiledAnthropicRequest({ model: FAMILY.claude.model, max_tokens: 64, messages: [
      { role: 'user', content: 'Find it.' }, { role: 'assistant', content: [block, { type: 'text', text: 'Here it is.' }] }, { role: 'user', content: 'Again.' },
    ] });
    await served.respond(request);
    assert.equal(served.sent.length, 1);
    assert.deepEqual((JSON.parse(served.sent[0]!.body) as { messages: { content: unknown[] }[] }).messages[1]!.content[0], block);
  });
}

test('claude on Vertex, native lane: the same history without thinking is sent', async () => {
  const served = serve({ family: 'claude', lane: 'messages' });
  await served.respond(decodeCompiledAnthropicRequest({ model: FAMILY.claude.model, max_tokens: 64, messages: [
    { role: 'user', content: 'Find it.' }, { role: 'assistant', content: [{ type: 'text', text: 'Here it is.' }] }, { role: 'user', content: 'Again.' },
  ] }));
  assert.equal(served.sent.length, 1);
});

test('partner Chat on Vertex preserves issuer failures before buffered and streamed dispatch', async () => {
  for (const [status, expected] of [[403, 'Authentication'], [429, 'RateLimit'], [503, 'ServiceUnavailable']] as const) {
    const served = serve({ family: 'chat', federated: true, token: status });
    for (const call of [() => served.respond(), () => served.stream()]) {
      await assert.rejects(call(), (error) => error instanceof RouterError && error.data.kind === 'Provider'
        && error.data.subkind === expected && (error.data.credentialFault === true) === (status === 403)
        && !JSON.stringify(error).includes('fixture-assertion'));
    }
    assert.deepEqual([served.counts.exchanges, served.counts.keyReads, served.sent.length], [1, 0, 0]);
  }
});
