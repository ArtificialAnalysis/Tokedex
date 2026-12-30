// Internal canonical/provider parity composition. This is not an SDK resource.
import { ConfigurationError } from '@tokedex/core';
import { createRequestAuthorizerRegistry, publicDocumentFetch } from '@tokedex/core/provider-utils';
import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import { createReplayableChatSdkStreamProjector, decodeChatSdkRequest, encodeReplayableChatSdkResponse } from '@tokedex/codecs/openai-chat';
import { admitCompiledGroups, anthropicMessagesDialectBinding, BACKGROUND_EXECUTION_REFUSAL, CompiledBindingError, createEngine, createHealthTracker, createInMemoryResponseContinuationStore, DEFAULT_CONTINUATION_TTL_MS, DialectRoutePlan, DialectRouteTable, GatewayError, googleGenerateContentDialectBinding, openAiChatDialectBinding, openAiResponsesDialectBinding, routeTarget, serveCompiled, withRequestedFidelity } from '@tokedex/engine';
import { compileOperatorAuthority, createOperatorAdapterRegistry, createOperatorProjectionRegistry, operatorCredentialPorts } from '@tokedex/custom-models';
import { validateCompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { getAdapterRegistrySnapshot, getBehaviorContractRegistrySnapshot, getCompiledProviderConfiguration, getProjectionContractRegistrySnapshot, getRoutingStrategyRegistrySnapshot, validateCompiledAuthority } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
import { getInstalledComposition, createTrustedGatewayRoutingStrategyRegistry, resolveAuthProfile, trustedBindingCredentials } from '@tokedex/provider-runtime-assets/trusted-composition';

const nativeBindings = [openAiResponsesDialectBinding(), openAiChatDialectBinding(), anthropicMessagesDialectBinding()];
const bindings = new DialectRouteTable([...nativeBindings, googleGenerateContentDialectBinding()]);
const invalid = (message) => new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message });
const refusal = (reason) => new GatewayError(reason.kind === 'previous-response-not-found' ? 'PreviousResponseNotFound' : reason.kind === 'missing-serving-handle' ? 'ProviderInvalidResponse' : reason.kind === 'continuation-unavailable' ? 'ServiceUnavailable' : 'BadRequest', reason.kind === 'previous-response-not-found' ? 'previousResponseId is missing, expired, or belongs to another owner or model' : reason.kind === 'missing-serving-handle' ? 'the provider returned no response handle to continue from' : reason.kind);

/** A canonical caller is handed the provider's own items, so its answer is never written for a client API that may have no place for one. */
const canonicalBinding = (binding) => ({ ...binding, codec: { ...binding.codec, encode: () => ({}) }, continuation: binding.continuation ?? { kind: 'responses' } });

let installedPlan;

/** The installed authority, admitted once per process: each client serves its compiled Groups through fresh ports. */
function installedAuthorityPlan() {
  return installedPlan ??= admitCompiledGroups(getCompiledProviderConfiguration(), getInstalledComposition());
}

/** Compose the engine's real serving sessions for tests of canonical internals. */
export function createEngineClient(options = {}) {
  const now = options.now ?? Date.now;
  const continuation = options.continuation ?? {};
  const store = continuation.store ?? createInMemoryResponseContinuationStore({ now });
  const leases = continuation.leaseStore ?? createInMemoryContinuationLeaseStore({ now });
  const ownerKey = continuation.ownerKey ?? `engine-fixture_${crypto.randomUUID()}`;
  const ttlMs = continuation.ttlMs ?? DEFAULT_CONTINUATION_TTL_MS;
  const transport = options.fetch ?? globalThis.fetch;
  const credentials = options.credentials ?? process.env;
  const read = typeof credentials === 'function' ? credentials : (name) => credentials[name];
  const installed = options.authority === undefined ? installedAuthorityPlan() : undefined;
  const authority = installed?.input ?? validateCompiledAuthority(options.authority);
  const authorizers = createRequestAuthorizerRegistry({ kinds: ['static-header', 'aws-sigv4', 'oauth2-jwt-bearer'], fetch: transport, now });
  const credentialNames = new Set([...authority.deployments.map((deployment) => deployment.credentialResolverRef.reference), ...trustedBindingCredentials().map((binding) => binding.credential)]);
  const health = createHealthTracker({ now });
  const engine = createEngine({ mode: 'compiled', compiled: { input: authority, composition: installed?.createComposition() ?? getInstalledComposition(), ports: {
    fetchImpl: transport, now, health, continuationStore: leases,
    documentFetch: publicDocumentFetch({ transport: options.documentFetch ?? (() => { throw new Error('internal fixture refuses unrecorded document fetch'); }), maxBytes: 16 * 1024 * 1024 }),
    documentLimits: { maxTotalDocumentBytes: 16 * 1024 * 1024 },
    slotResolver: { resolve: ({ deployment }, slot) => credentialNames.has(slot.reference) || slot.reference.startsWith('TOKEDEX_') || !Object.values(deployment.slotResolverRefs ?? {}).some((ref) => ref.reference === slot.reference) ? undefined : read(slot.reference) },
    authentication: {
      isReady: ({ deployment }) => deployment.credentialResolverRef.kind === 'environment' && Boolean(read(deployment.credentialResolverRef.reference)) && deployment.operations.every((operation) => {
        try { return authorizers.supports(resolveAuthProfile(operation)); } catch { return false; }
      }),
      resolve: ({ tenantId, deployment }, operation) => {
        const { reference, kind } = deployment.credentialResolverRef;
        if (kind !== 'environment') throw new CompiledBindingError('fixture requires environment credential references');
        return authorizers.authorizer(resolveAuthProfile(operation), { tenantId, providerTenantId: deployment.providerTenantId, reference }, { candidateId: reference, read: () => {
          const value = read(reference);
          if (!value) throw new CompiledBindingError(`credential ${reference} is not set`);
          return value;
        }, readCompanion: read });
      },
    },
  } } });
  const host = (engine, table) => ({ engine, plan: new DialectRoutePlan(engine, table), tenantId: engine.configurationIdentity().tenantId });
  const catalogue = host(engine, bindings);
  const custom = options.customModels ?? [];
  const customIds = new Set(custom.map((model) => model.model));
  if (customIds.size !== custom.length) throw invalid('customModels declare one model id twice');
  const models = custom.map((model, index) => {
    if (!model.model || model.model.startsWith('aa/') || engine.all().some((group) => group.publicModelId === model.model) || engine.modelGroups().some((group) => group.publicModelId === model.model)) throw invalid('custom model collides with the catalogue');
    let origin;
    try { origin = new URL(model.baseUrl); } catch { throw invalid('custom model has an invalid baseUrl'); }
    if (!['http:', 'https:'].includes(origin.protocol)) throw invalid('custom model baseUrl must be http or https');
    origin.pathname = origin.pathname.replace(/\/+$/u, '').replace(/\/v1$/u, '');
    return { declaration: { publicModelId: model.model, upstreamModelId: model.upstreamModel ?? model.model, protocol: model.protocol, listed: model.listed ?? true,
      ...(model.messages === undefined ? {} : { messages: model.messages }), ...(model.apiKey === undefined ? {} : { credential: { environment: `FIXTURE_CUSTOM_${index}` } }) },
    baseUrl: origin.href.replace(/\/+$/u, ''), apiKey: model.apiKey };
  });
  let customHost;
  if (models.length > 0) {
    const compiled = compileOperatorAuthority(models, { reviewedAdapterRegistry: getAdapterRegistrySnapshot(), projectionContractRegistry: getProjectionContractRegistrySnapshot(), routingStrategyRegistry: getRoutingStrategyRegistrySnapshot(), behaviorContractRegistry: getBehaviorContractRegistrySnapshot() }, nativeBindings);
    const keys = new Map(models.filter((model) => model.declaration.credential).map((model) => [model.declaration.credential.environment, model.apiKey]));
    const operatorEngine = createEngine({ mode: 'compiled', compiled: {
      input: compiled.compiled,
      composition: { adapters: createOperatorAdapterRegistry(compiled, { baseUrl: (deployment) => deployment.model.baseUrl, fetch: () => transport }), projections: createOperatorProjectionRegistry(getProjectionContractRegistrySnapshot(), nativeBindings), routingStrategies: createTrustedGatewayRoutingStrategyRegistry(getRoutingStrategyRegistrySnapshot()), behaviors: compiled.capabilityAuthority, validator: { validate: validateCompiledProviderConfiguration } },
      ports: { ...operatorCredentialPorts(compiled, { resolve: (reference) => () => {
        const value = keys.get(reference.environment);
        const secret = typeof value === 'function' ? value() : value;
        if (!secret) throw new CompiledBindingError('custom model key is empty');
        return secret;
      }, isReady: (reference) => keys.has(reference.environment) }), continuationStore: leases, health, now },
    } });
    customHost = host(operatorEngine, nativeBindings);
  }
  const open = async (request, options = {}, chat = false) => {
    if (typeof request.model !== 'string' || request.model.trim() === '') throw invalid('call model must be a non-empty string');
    if (request.background === true || request.extensions?.['openai.responses']?.background === true) throw new GatewayError('BadRequest', BACKGROUND_EXECUTION_REFUSAL);
    const selected = customIds.has(request.model) ? customHost : catalogue;
    const order = chat ? [bindings.bindings()[1], bindings.bindings()[0], ...bindings.bindings().slice(2)] : bindings.bindings();
    for (const binding of order) {
      const address = { tenantId: selected.tenantId, clientDialectId: binding.clientDialectId, publicModelId: request.model };
      const target = routeTarget(selected.plan, address);
      if (target === undefined) continue;
      return serveCompiled({ ...selected, address, target, binding: chat ? binding : canonicalBinding(binding),
        request: withRequestedFidelity(request, request.fidelity === 'strict' || options.fidelity === 'strict' ? 'strict' : options.fidelity ?? request.fidelity),
        ownerKey, exposureScope: { kind: 'unrestricted' },
        continuation: { store, now, ttlMs, reservationTtlMs: Math.min(ttlMs, 5 * 60_000) },
        context: { observer: options.observer ?? optionsObserver, secrets: options.secrets, admitFidelity: options.admitFidelity, onFidelityDecision: options.onFidelityDecision }, refusal,
      });
    }
    throw new GatewayError('NotFound', `model ${request.model} is not served by this engine`);
  };
  const optionsObserver = options.observer;
  const events = async function* (request, options, chat) {
    const session = await open({ ...request, stream: true }, options, chat);
    try {
      for await (const packet of session.stream(options?.signal ?? new AbortController().signal, { hostStreamProjection: chat ? createReplayableChatSdkStreamProjector : () => ({ project: (event) => [event.event] }) })) yield* packet.publicEvents;
    } finally { await session.close(); }
  };
  return {
    async respond(request, options) {
      const session = await open(request, options);
      const { nativeResult } = await session.respond(options?.signal ?? new AbortController().signal);
      if (nativeResult.responses.length !== 1) throw invalid('expected one response');
      return nativeResult.responses[0];
    },
    streamResponse(request, options) { return events(request, options, false); },
    async chat(request, options) {
      const session = await open(decodeChatSdkRequest(request), options, true);
      return encodeReplayableChatSdkResponse((await session.respond(options?.signal ?? new AbortController().signal)).nativeResult);
    },
    streamChat(request, options) { return events(decodeChatSdkRequest({ ...request, stream: true }), options, true); },
  };
}
