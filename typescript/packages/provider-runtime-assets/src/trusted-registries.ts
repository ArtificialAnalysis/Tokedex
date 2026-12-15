import { publicStreamRecord } from '@tokedex/codecs/internal/public-wire';
import { createUpstreamCapabilityAuthority } from '@tokedex/provider-configuration';
import { compileReviewedModelGroupStrategy } from '@tokedex/provider-configuration/compiler';
import { canonicalizeCompiledAnthropicRequest, createAnthropicPublicEventProjector } from '@tokedex/codecs/anthropic';
import { createGoogleGenerateContentPublicEventProjector } from '@tokedex/codecs/google';
import { canonicalizeCompiledOpenAiChatRequest, createOpenAiChatPublicEventProjector } from '@tokedex/codecs/openai-chat';
import {
  assertCompiledOpenAiResponsesCustomTools,
  assertCompiledOpenAiResponsesNamespacedCustomTools,
  encodeCanonicalResponsesEvent,
} from '@tokedex/codecs/responses';
import type { ModelStreamEvent } from '@tokedex/core/ir';
import {
  CompiledBindingError,
  CompiledGroupError,
  type TrustedAdapterRegistry,
  type TrustedBehaviorRegistry,
  type TrustedModelGroupStrategyRegistry,
  type TrustedProjectionImplementation,
  type TrustedProjectionRegistry,
  type TrustedRoutingStrategyRegistry,
} from '@tokedex/engine';
import { assertArtifactDigest } from '@tokedex/provider-configuration/artifact-digests';
import {
  AdapterRegistrySnapshotSchema,
  ModelGroupStrategyRegistrySnapshotSchema,
  ProjectionContractRegistrySnapshotSchema,
  RoutingStrategyRegistrySnapshotSchema,
  type AdapterRegistrySnapshot,
  type BehaviorContractRegistrySnapshot,
  type CompiledDeployment,
  type ModelGroupStrategyRegistrySnapshot,
  type ProjectionContract,
  type ProjectionContractRegistrySnapshot,
  type RoutingStrategyRegistrySnapshot,
} from '@tokedex/provider-configuration/schemas';
import { installTrustedAdapters } from './trusted-adapters.js';

/**
 * The trusted registry builders, each told by its caller which digests to
 * admit. This module is not exported: only the pinned composition and the
 * explicit shipped-Worker/build composition roots can install these callbacks.
 */
export type AdmitDigest = (contentDigest: string) => void;

export function deepFreeze<Value>(value: Value): Value {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

// Replay domains whose target takes back, as unsigned reasoning text, the
// reasoning a Chat client echoes in reasoning_content. xAI's Responses API
// takes it as a reasoning item with no id (probed live, and already what a
// Messages client's unsigned thinking replays as). OpenAI's Responses API
// needs an id, Anthropic a signature, and Gemini has no such item, so their
// Groups omit it only with the sealed Chat input-omission permission.
const UNSIGNED_REASONING_REPLAY_DOMAINS: ReadonlySet<string> = new Set(['xai.responses.conversation']);

// These identities are code-owned registration points. The sealed registry
// selects one of them, but cannot add an executable mapping or reinterpret a
// dialect/protocol tuple. Gateway/Worker ingress may later attach the concrete
// projection behavior at these same identities.
const GATEWAY_PROJECTIONS = {
  'projection.gateway.anthropic-messages.v4': {
    projectionContractId: 'gateway.anthropic-messages.v4', clientDialectId: 'anthropic.messages',
    nativeProtocolId: 'anthropic.messages', nativeOperationId: 'anthropic.messages.create', version: '4.0.0',
  },
  'projection.gateway.google-generate-content.v3': {
    projectionContractId: 'gateway.google-generate-content.v3', clientDialectId: 'google.generate-content',
    nativeProtocolId: 'google.generate-content', nativeOperationId: 'google.generate-content.create', version: '3.0.0',
  },
  'projection.gateway.openai-chat.v5': {
    projectionContractId: 'gateway.openai-chat.v5', clientDialectId: 'openai.chat-completions',
    nativeProtocolId: 'openai.chat-completions', nativeOperationId: 'openai.chat-completions.create', version: '5.0.0',
  },
  'projection.gateway.openai-chat.strict.v5': {
    projectionContractId: 'gateway.openai-chat.strict.v5', clientDialectId: 'openai.chat-completions',
    nativeProtocolId: 'openai.chat-completions', nativeOperationId: 'openai.chat-completions.create', version: '5.0.0',
  },
  'projection.gateway.openai-chat.custom.v5': {
    projectionContractId: 'gateway.openai-chat.custom.v5', clientDialectId: 'openai.chat-completions',
    nativeProtocolId: 'openai.chat-completions', nativeOperationId: 'openai.chat-completions.create', version: '5.0.0',
  },
  'projection.gateway.openai-responses.v2': {
    projectionContractId: 'gateway.openai-responses.v2', clientDialectId: 'openai.responses',
    nativeProtocolId: 'openai.responses', nativeOperationId: 'openai.responses.create', version: '2.0.0',
  },
} as const;

export function buildDirectAdapterRegistry(snapshot: AdapterRegistrySnapshot, admit: AdmitDigest, endpoints: readonly CompiledDeployment[]): TrustedAdapterRegistry {
  const reviewed = AdapterRegistrySnapshotSchema.parse(snapshot);
  assertArtifactDigest('adapter-registry-snapshot.v1', reviewed);
  admit(reviewed.contentDigest);
  return installTrustedAdapters(reviewed, endpoints);
}

function projectionImplementation(contract: ProjectionContract): TrustedProjectionImplementation | undefined {
  const expected = GATEWAY_PROJECTIONS[contract.trustedImplementationId as keyof typeof GATEWAY_PROJECTIONS];
  if (expected === undefined || contract.trustedImplementationVersion !== expected.version) return undefined;
  return {
    implementationId: contract.trustedImplementationId,
    implementationVersion: contract.trustedImplementationVersion,
    assertProjection: ({ tenantId, projection }) => {
      if (
        tenantId !== 'production'
        || JSON.stringify(projection) !== JSON.stringify(contract)
        || projection.projectionContractVersion !== expected.version
        || projection.projectionContractId !== expected.projectionContractId
        || projection.clientDialectId !== expected.clientDialectId
        || projection.nativeProtocolId !== expected.nativeProtocolId
        || projection.nativeOperationId !== expected.nativeOperationId
        || projection.trustedImplementationId !== contract.trustedImplementationId
        || projection.trustedImplementationVersion !== contract.trustedImplementationVersion
      ) throw new CompiledGroupError('compiled projection is outside this trusted gateway projection registration');
    },
    // Messages owns the reviewed source canonicalizer. Its evidence-bearing
    // codec has parsed the whole public body and bounded headers before it
    // drops the native envelope; Group membership remains the only target
    // selection authority.
    prepareCanonicalRequest: ({ group, request }) => {
      const { ['tokedex.chat-public']: _chatIngress, ...extensions } = request.extensions ?? {};
      const withoutChatIngress = _chatIngress === undefined ? request : (() => {
        const { extensions: _ignored, ...withoutExtensions } = request;
        return Object.keys(extensions).length > 0
          ? { ...withoutExtensions, extensions }
          : withoutExtensions;
      })();
      // Responses is already decoded to canonical IR at this boundary. Its
      // Group-selected target and sealed behavior intersection remain the
      // authority; retain every canonical item for replay rather than
      // reconstructing or discarding source state here. The strict custom
      // subset must run before the generic same-native no-op return.
      if (contract.trustedImplementationId === 'projection.gateway.openai-responses.v2') {
        const sameNative = group.operation.providerDialectId === group.projectionContract.clientDialectId;
        const customToolApproximated = group.operation.fidelityAdmission.degradationDecisions
          .some((decision) => decision.when.semanticFeatureId === 'operational.custom-tool');
        assertCompiledOpenAiResponsesCustomTools(withoutChatIngress, sameNative || customToolApproximated, group.operation.providerDialectId === 'openai.responses');
        assertCompiledOpenAiResponsesNamespacedCustomTools(withoutChatIngress, sameNative);
        return withoutChatIngress;
      }
      const hostedMessages = expected.clientDialectId === 'anthropic.messages' && request.fidelity === 'best_effort'
        && (request.tools?.some((tool) => tool.type === 'web_search')
          || (Array.isArray(request.input) && request.input.some((item) => item.type === 'web_search_call')));
      if (!hostedMessages && group.operation.providerDialectId === group.projectionContract.clientDialectId) return withoutChatIngress;
      if (contract.trustedImplementationId === 'projection.gateway.anthropic-messages.v4') {
        return canonicalizeCompiledAnthropicRequest(request, {
          nativeSearch: hostedMessages && group.operation.providerDialectId === 'anthropic.messages',
          policy: request.fidelity ?? group.operation.fidelityAdmission.defaultMode,
          degradationDecisions: group.operation.fidelityAdmission.degradationDecisions,
        });
      }
      if (expected.clientDialectId === 'openai.chat-completions') {
        const omit = contract.requestInputOmissions?.includes('chat.unsigned-reasoning-echo') === true;
        // Only a reasoning_content echo can be replayed; any other echo falls back to the reviewed omission.
        const replay = UNSIGNED_REASONING_REPLAY_DOMAINS.has(group.operation.continuationDomainId)
          && (_chatIngress?.['replayable'] === true || !omit);
        const prepared = canonicalizeCompiledOpenAiChatRequest(request, {
          reasoningEcho: replay ? 'replay' : omit ? 'omit' : 'refuse',
        });
        if (replay || !omit || _chatIngress?.['unsignedReasoningEcho'] !== true) return prepared;
        return {
          request: prepared,
          degradations: [],
          projectionOmissions: [{
            code: 'provider.degradation.chat.reasoning_echo_omitted',
            path: '$.messages',
            feature: 'unsigned assistant reasoning echo',
            action: 'omit',
            source: 'chat.unsigned-reasoning-echo',
            reason: 'The Chat history carries plain reasoning text without the state needed to replay it on this target; the assistant answer is retained and its unsigned reasoning echo is omitted.',
          }],
        };
      }
      throw new CompiledGroupError('compiled projection has no reviewed cross-dialect canonicalization');
    },
    admitFidelity: ({ group, decision }) => {
      if (!group.operation.fidelityAdmission.requestModes.includes(decision.policy)) {
        throw new CompiledGroupError('gateway projection received a fidelity policy outside its compiled admission');
      }
      if (decision.policy === 'strict' && decision.degradations.length !== 0) {
        throw new CompiledGroupError('gateway projection cannot report a strict degradation');
      }
    },
    createStreamProjection: ({ group, responseProjectionReport, encryptedReasoningRequested }) => {
      if (expected.clientDialectId === 'openai.chat-completions') {
        return createOpenAiChatPublicEventProjector({
          id: `chatcmpl_${crypto.randomUUID()}`,
          model: group.publicModelId,
          created: Math.floor(Date.now() / 1000),
          ...(responseProjectionReport === undefined ? {} : { responseProjectionReport }),
        });
      }
      if (contract.trustedImplementationId === 'projection.gateway.anthropic-messages.v4') {
        return createAnthropicPublicEventProjector({ model: group.publicModelId,
          ...(responseProjectionReport === undefined ? {} : { responseProjectionReport }) });
      }
      if (contract.trustedImplementationId === 'projection.gateway.openai-responses.v2') {
        const ingress = {
          dialect: 'openai.responses' as const,
          clientProfile: 'generic', endpoint: '/v1/responses', transport: 'sse' as const,
          fidelityPolicy: 'strict' as const,
        };
        return Object.freeze({
          project: (event: ModelStreamEvent) => Object.freeze(encodeCanonicalResponsesEvent(event, ingress, {
            encryptedReasoningRequested: encryptedReasoningRequested === true, providerDialectId: group.operation.providerDialectId,
          }).map((wire) => {
            const record = wire as Record<string, unknown>;
            const response = record.response;
            const publicWire = response !== null && typeof response === 'object' && !Array.isArray(response)
              ? { ...record, response: { ...(response as Record<string, unknown>), model: group.publicModelId } }
              : record;
            return publicStreamRecord(publicWire, String(record.type));
          })),
        });
      }
      if (contract.trustedImplementationId === 'projection.gateway.google-generate-content.v3') {
        return createGoogleGenerateContentPublicEventProjector();
      }
      throw new CompiledGroupError('compiled projection has no installed stream projector');
    },
  };
}

// The routing strategies the Engine implements for sealed Groups.
const TRUSTED_ROUTING_STRATEGIES: ReadonlySet<string> = new Set([
  'routing.single.v1@1.0.0',
  // The catalogue default order, which an operator's order rewrites: the first member serves, the next takes a
  // failure, and a follow-up turn retries the deployment it is on before it moves on (followUpRetry).
  'routing.ordered.v1@2.0.0',
]);

export function buildRoutingStrategyRegistry(
  snapshot: RoutingStrategyRegistrySnapshot,
  admit: AdmitDigest,
): TrustedRoutingStrategyRegistry {
  const reviewed = RoutingStrategyRegistrySnapshotSchema.parse(snapshot);
  assertArtifactDigest('routing-strategy-registry-snapshot.v1', reviewed);
  admit(reviewed.contentDigest);
  const strategies = new Map(
    reviewed.strategies
      .filter((strategy) => TRUSTED_ROUTING_STRATEGIES.has(`${strategy.routingStrategyId}@${strategy.routingStrategyVersion}`))
      .map((strategy) => [`${strategy.routingStrategyId}\0${strategy.routingStrategyVersion}`, Object.freeze(structuredClone(strategy))] as const),
  );
  return {
    routingStrategyRegistryContentDigest: reviewed.contentDigest,
    get: (routingStrategyId, routingStrategyVersion) => strategies.get(`${routingStrategyId}\0${routingStrategyVersion}`),
  };
}

export function buildModelGroupStrategyRegistry(
  snapshot: ModelGroupStrategyRegistrySnapshot,
  admit: AdmitDigest,
): TrustedModelGroupStrategyRegistry {
  const reviewed = ModelGroupStrategyRegistrySnapshotSchema.parse(snapshot);
  assertArtifactDigest('model-group-strategy-registry-snapshot.v1', reviewed);
  admit(reviewed.contentDigest);
  const strategies = new Map(reviewed.strategies.map((strategy) => [
    `${strategy.id}\0${strategy.version}`,
    deepFreeze({ ...structuredClone(strategy), strategyDigest: compileReviewedModelGroupStrategy(strategy).strategyDigest }),
  ] as const));
  return {
    modelGroupStrategyRegistryContentDigest: reviewed.contentDigest,
    strategies: deepFreeze(structuredClone(reviewed.strategies)),
    get: (modelGroupStrategyId, modelGroupStrategyVersion) => strategies.get(`${modelGroupStrategyId}\0${modelGroupStrategyVersion}`),
  };
}

export function buildBehaviorRegistry(
  snapshot: BehaviorContractRegistrySnapshot,
  admit: AdmitDigest,
  adapterRegistry: AdapterRegistrySnapshot,
): TrustedBehaviorRegistry {
  const authority = createUpstreamCapabilityAuthority(snapshot, { adapterRegistry });
  admit(authority.behaviorRegistryContentDigest);
  return authority;
}

export function buildProjectionRegistry(
  snapshot: ProjectionContractRegistrySnapshot,
  admit: AdmitDigest,
): TrustedProjectionRegistry {
  const reviewed = ProjectionContractRegistrySnapshotSchema.parse(snapshot);
  assertArtifactDigest('projection-contract-registry-snapshot.v1', reviewed);
  admit(reviewed.contentDigest);
  return installBuildValidatedProjections(reviewed);
}

/** Private shipped-data path: the package and release builds already checked this snapshot. */
export function installBuildValidatedProjections(reviewed: ProjectionContractRegistrySnapshot): TrustedProjectionRegistry {
  const implementations = new Map<string, TrustedProjectionImplementation>();
  for (const contract of reviewed.contracts) {
    const implementation = projectionImplementation(contract);
    if (implementation !== undefined) {
      implementations.set(`${implementation.implementationId}\0${implementation.implementationVersion}`, implementation);
    }
  }
  return {
    projectionRegistryContentDigest: reviewed.contentDigest,
    get: (implementationId, implementationVersion) => implementations.get(`${implementationId}\0${implementationVersion}`),
  };
}
