// A custom model served on a provider the reviewed catalogue already knows.
// The provider's reviewed API supplies everything but the model: origin,
// adapter, auth profile and credential come from one installed deployment on
// that API (the template), so a declaration names only the provider, the
// provider's model id and, where the provider has several, the API.

import {
  canonicalJson,
  isOpaqueGoogleToolContinuation,
  ModelPathSegmentsSchema,
  NativeTransportSchema,
  customReasoningBindings,
  type AdapterManifest,
  type BehaviorContractBinding,
  type BehaviorContractRegistrySnapshot,
  type CompiledDegradationDecision,
  type CompiledDeployment,
  type CompiledOperationContract,
  type JsonValue,
} from '@tokedex/provider-configuration';
import { openAiCompatibleHost } from '@tokedex/openai-compatible';
import { isParameterDomainSubset } from '@tokedex/provider-configuration/behavior-coverage';
import { assertTenantEndpointTemplate, assertTenantSlotReferences } from '@tokedex/provider-configuration/tenant-slots';
import { getInstalledRuntime } from '@tokedex/provider-runtime-assets/installed-runtime';
import { resolveAuthProfile } from '@tokedex/provider-runtime-assets/trusted-composition';
import { isOperatorProtocol, OPERATOR_PROTOCOLS } from './capability-profile.js';

export const OPERATOR_CLIENT_DIALECTS = Object.freeze([...OPERATOR_PROTOCOLS, 'google.generate-content'] as const);
export type OperatorClientDialect = typeof OPERATOR_CLIENT_DIALECTS[number];
export const PROVIDER_HOSTED_PROTOCOLS = Object.freeze([...OPERATOR_CLIENT_DIALECTS, 'bedrock.converse'] as const);
export type ProviderHostedProtocol = typeof PROVIDER_HOSTED_PROTOCOLS[number];
export type ProviderHostedScope = 'declared' | 'passthrough';

export function isProviderHostedProtocol(value: unknown): value is ProviderHostedProtocol {
  return (PROVIDER_HOSTED_PROTOCOLS as readonly unknown[]).includes(value);
}

/** Converse has a reviewed public projection for its signed state only on Responses. */
export function providerHostedClientDialects(protocol: ProviderHostedProtocol): readonly OperatorClientDialect[] {
  if (protocol === 'bedrock.converse') return ['openai.responses'];
  return [protocol, ...OPERATOR_PROTOCOLS.filter((dialect) => dialect !== protocol)];
}

/** Inputs beyond text a provider-hosted model may opt into. */
export const OPERATOR_INPUTS = Object.freeze(['image', 'file'] as const);
export type OperatorInput = typeof OPERATOR_INPUTS[number];

/** Why a provider cannot host a custom model on the API asked for. */
export class ProviderHostedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderHostedError';
  }
}

/** The installed deployment whose API a provider-hosted model is served through. */
export interface ProviderHostedTemplate {
  readonly deployment: CompiledDeployment;
  readonly operation: CompiledOperationContract;
  readonly protocol: ProviderHostedProtocol;
}

// What an unreviewed model is trusted to do on its provider's API: hold a
// conversation, stream, and round-trip tools. Inputs beyond text are opted in.
const BASE_CAPABILITIES = new Set(['conversation.history', 'streaming.lifecycle', 'tools.function-roundtrip', 'tools.custom-roundtrip']);
const INPUT_CAPABILITIES: Readonly<Record<OperatorInput, string>> = { image: 'input.image', file: 'input.file' };

function supportedAuth(operation: CompiledOperationContract, scope: ProviderHostedScope = 'declared'): boolean {
  try {
    const auth = resolveAuthProfile(operation);
    if (auth.type === 'aws-sigv4' || auth.type === 'oauth2-jwt-bearer') return scope === 'declared';
    switch (operation.providerDialectId) {
      case 'anthropic.messages':
        // Only a declaration confirms that this upstream model speaks the host's Messages API.
        return (auth.type === 'api-key' && auth.header === 'x-api-key')
          || (scope === 'declared' && auth.type === 'bearer' && auth.header === 'authorization');
      case 'google.generate-content': return auth.type === 'api-key' && auth.header === 'x-goog-api-key';
      case 'openai.chat-completions':
      case 'openai.responses': return auth.type === 'bearer' && auth.header === 'authorization';
      default: return false;
    }
  } catch { return false; }
}

function settingsAreValid(deployment: CompiledDeployment): boolean {
  try {
    assertTenantEndpointTemplate(deployment.providerApiOrigin, deployment.slots);
    assertTenantSlotReferences(deployment.slots, deployment.slotResolverRefs);
    return true;
  } catch { return false; }
}

function eligible(deployment: CompiledDeployment): boolean {
  return deployment.enabled && deploymentUnavailableReason(deployment) === undefined;
}

// A provider with an OpenAI-compatible host row hosts any model on its OpenAI
// wires there, at that row's origin. Its other reviewed OpenAI APIs (Bedrock
// Runtime beside Mantle) serve the models reviewed on them, not custom ones.
function onCompatibleHostOrigin(deployment: CompiledDeployment, protocol: ProviderHostedProtocol): boolean {
  if (protocol !== 'openai.chat-completions' && protocol !== 'openai.responses') return true;
  const host = openAiCompatibleHost(deployment.providerId);
  return host === undefined || host.origin === deployment.providerApiOrigin;
}

/** Every reviewed API of a provider that can host a custom model, by protocol. */
function candidates(deployments: readonly CompiledDeployment[], providerId: string, scope: ProviderHostedScope = 'declared'): ReadonlyMap<ProviderHostedProtocol, readonly ProviderHostedTemplate[]> {
  const byProtocol = new Map<ProviderHostedProtocol, ProviderHostedTemplate[]>();
  for (const deployment of deployments) {
    if (deployment.providerId !== providerId || !eligible(deployment)) continue;
    if (scope === 'passthrough' && (deployment.slots !== undefined || deployment.slotResolverRefs !== undefined
      || deployment.nativeTransport !== undefined || deployment.modelPathSegments !== undefined)) continue;
    for (const operation of deployment.operations) {
      const protocol = operation.providerDialectId;
      if (!isProviderHostedProtocol(protocol) || (scope === 'passthrough' && !isOperatorProtocol(protocol)) || !supportedAuth(operation, scope)) continue;
      if (!onCompatibleHostOrigin(deployment, protocol)) continue;
      const list = byProtocol.get(protocol) ?? [];
      list.push({ deployment, operation, protocol });
      byProtocol.set(protocol, list);
    }
  }
  return byProtocol;
}

// One API per protocol, with one credential binding: anything else would let
// the declaration's provider name stand for more than one key or origin.
export function providerHostedTemplateIdentity({ deployment, operation }: ProviderHostedTemplate): string {
  return canonicalJson([
    deployment.providerId, deployment.providerApiId, deployment.providerApiOrigin, deployment.trustedImplementationId,
    deployment.adapterManifestRef, deployment.providerTenantId, deployment.credentialResolverRef,
    deployment.slots ?? null, deployment.slotResolverRefs ?? null, deployment.nativeTransport ?? null,
    operation.operationId, operation.nativeOperationId, operation.authProfileId, operation.authProfile ?? null,
  ] as JsonValue);
}

function unambiguous(templates: readonly ProviderHostedTemplate[]): boolean {
  return new Set(templates.map(providerHostedTemplateIdentity)).size === 1;
}

/** The protocols a provider can host a custom model on, in the installed protocol order. */
export function providerHostedProtocols(deployments: readonly CompiledDeployment[], providerId: string, scope?: ProviderHostedScope): readonly ProviderHostedProtocol[] {
  return eligibleProtocols(candidates(deployments, providerId, scope));
}

function eligibleProtocols(byProtocol: ReturnType<typeof candidates>): readonly ProviderHostedProtocol[] {
  return PROVIDER_HOSTED_PROTOCOLS.filter((protocol) => {
    const templates = byProtocol.get(protocol);
    return templates !== undefined && unambiguous(templates);
  });
}

// The first rule one deployment breaks for hosting a custom model, or undefined when it breaks none.
function deploymentUnavailableReason(deployment: CompiledDeployment): string | undefined {
  const reference = deployment.credentialResolverRef;
  if (!settingsAreValid(deployment)) return 'its reviewed per-account settings are invalid';
  if (deployment.nativeTransport !== undefined && !NativeTransportSchema.safeParse(deployment.nativeTransport).success) return 'its reviewed request format is invalid';
  if (reference.kind !== 'environment' || reference.reference.startsWith('TOKEDEX_') || reference.reference.startsWith('AA_ROUTER_')) return 'its key is managed by the gateway';
  if (deployment.operations.every((operation) => !isProviderHostedProtocol(operation.providerDialectId) || !supportedAuth(operation))) {
    return 'its reviewed API uses an unsupported credential profile';
  }
  return undefined;
}

/**
 * Why a provider can host no custom model, said for a person choosing one:
 * the first rule its first reviewed API breaks, or, when each API could host
 * one alone, that they disagree. Undefined when it can host one.
 */
export function providerHostedUnavailableReason(deployments: readonly CompiledDeployment[], providerId: string): string | undefined {
  if (providerHostedProtocols(deployments, providerId).length > 0) return undefined;
  const native = deployments.filter((deployment) => deployment.providerId === providerId && deployment.enabled
    && deployment.operations.some((operation) => isProviderHostedProtocol(operation.providerDialectId)));
  if (native.length === 0) return 'it has no supported reviewed inference API';
  return native.map(deploymentUnavailableReason).find((reason) => reason !== undefined) ?? 'it serves each API from more than one address or key';
}

/** Prefer the richest eligible API for a declaration. Passthrough chooses by caller API. */
export function defaultHostedProtocol(protocols: readonly ProviderHostedProtocol[]): ProviderHostedProtocol | undefined {
  return (['anthropic.messages', 'openai.responses', 'openai.chat-completions'] as const)
    .find((protocol) => protocols.includes(protocol)) ?? (protocols.length === 1 ? protocols[0] : undefined);
}

/** Choose before admission. A provider refusal never triggers a second API attempt. */
export function withoutMessagesLimit(declaration: {
  readonly implicitProtocol?: boolean;
  readonly provider?: string;
  readonly protocol: ProviderHostedProtocol;
  readonly messages?: unknown;
}): ProviderHostedTemplate | undefined {
  if (!declaration.implicitProtocol || declaration.provider === undefined || declaration.protocol !== 'anthropic.messages' || declaration.messages !== undefined) return undefined;
  const eligible = providerHostedProtocols(getInstalledRuntime().compiled.deployments, declaration.provider);
  const api = (['openai.responses', 'openai.chat-completions'] as const).find((value) => eligible.includes(value));
  return api === undefined ? undefined : installedProviderHostedTemplate(declaration.provider, api);
}

export function apiSelectionReason(protocol: ProviderHostedProtocol): string {
  return `${protocol} because Messages requires an output limit`;
}

export function providerHostedTemplate(deployments: readonly CompiledDeployment[], providerId: string, protocol?: ProviderHostedProtocol, scope?: ProviderHostedScope): ProviderHostedTemplate {
  const byProtocol = candidates(deployments, providerId, scope);
  const protocols = eligibleProtocols(byProtocol);
  if (protocol !== undefined) {
    const entries = byProtocol.get(protocol);
    if (!entries) {
      const alternatives = protocols.length === 0 ? '' : `; it can on ${protocols.join(', ')}`;
      throw new ProviderHostedError(`provider ${providerId} cannot serve a custom model on ${protocol}${alternatives}`);
    }
    if (!protocols.includes(protocol)) throw new ProviderHostedError(`provider ${providerId} has ambiguous API or credential bindings for ${protocol}`);
    return entries[0]!;
  }
  if (protocols.length === 0) {
    const reason = scope === 'passthrough' ? 'it needs an eligible API with one static key' : providerHostedUnavailableReason(deployments, providerId);
    throw new ProviderHostedError(`provider ${providerId} has no API that can serve a custom model: ${reason}`);
  }
  const chosen = scope === 'passthrough' && protocols.length > 1 ? undefined : defaultHostedProtocol(protocols);
  if (chosen === undefined) throw new ProviderHostedError(`provider ${providerId} serves ${protocols.join(', ')}; choose the protocol`);
  return byProtocol.get(chosen)![0]!;
}

/**
 * The losses a provider-hosted model may take, as when a client calls it on
 * another API: those every reviewed model on its provider's API is approved
 * for. The catalogue approves losses model by model, so one approved only for
 * some of the provider's models (a reasoning control one of them honours, say)
 * is never taken for a model nobody reviewed.
 */
export function providerHostedDegradations(deployments: readonly CompiledDeployment[], template: ProviderHostedTemplate, scope?: ProviderHostedScope): readonly CompiledDegradationDecision[] {
  const key = (decision: CompiledDegradationDecision) => `${decision.degradationId}\u0000${decision.clientDialectId}\u0000${decision.reportCarrierId}`;
  const siblings = candidates(deployments, template.deployment.providerId, scope).get(template.protocol) ?? [template];
  const decisionsOf = siblings.map(({ operation }) => operation.fidelityAdmission.degradationDecisions);
  const offered = [...new Map([...template.operation.fidelityAdmission.degradationDecisions, ...decisionsOf.flat().filter(explicitCustomTool)]
    // Custom models receive adaptive thinking and manual budgets unchanged.
    // A sibling's need for conversion or failure to honour a budget applies only to that model.
    .filter(({ degradationId }) => degradationId !== 'approximate-adaptive-thinking-manual-budget'
      && degradationId !== 'forward-unhonoured-thinking-budget')
    .map((decision) => [key(decision), decision])).values()];
  const shared = offered.filter((decision) => decisionsOf.every((approved) => approved.some((candidate) => key(candidate) === key(decision)
    || (explicitCustomTool(decision) && candidate.defaultEligible !== false && sameLoss(candidate, decision)))));
  return Object.freeze(shared.filter((decision) => !explicitCustomTool(decision)
    || !shared.some((other) => other.defaultEligible !== false && sameLoss(other, decision))));
}

/** A reviewed model approving a custom tool's string function by default also approves it on explicit request. */
function explicitCustomTool(decision: CompiledDegradationDecision): boolean {
  return decision.defaultEligible === false && decision.when.semanticFeatureId === 'operational.custom-tool';
}

function sameLoss(left: CompiledDegradationDecision, right: CompiledDegradationDecision): boolean {
  return left.clientDialectId === right.clientDialectId && left.reportCarrierId === right.reportCarrierId && left.action === right.action
    && left.when.semanticFeatureId === right.when.semanticFeatureId && left.when.canonicalPath === right.when.canonicalPath;
}

/** A model may return the same opaque proof that every reviewed model on the API can replay. */
export function providerHostedToolProof(deployments: readonly CompiledDeployment[], template: ProviderHostedTemplate): boolean {
  if (template.protocol !== 'google.generate-content') return false;
  const siblings = candidates(deployments, template.deployment.providerId).get(template.protocol) ?? [template];
  return siblings.every(({ operation }) => operation.effectiveBehaviorBindings.some(isOpaqueGoogleToolContinuation));
}

/** `providerHostedTemplate` over the installed catalogue, which custom models compile against. */
export function installedProviderHostedTemplate(providerId: string, protocol?: ProviderHostedProtocol): ProviderHostedTemplate {
  return providerHostedTemplate(getInstalledRuntime().compiled.deployments, providerId, protocol);
}

/** A path-addressed model is one encoded segment of the approved request path. */
export function assertProviderHostedModelId(template: ProviderHostedTemplate, modelId: string): void {
  const address = template.deployment.nativeTransport;
  if ([address?.requestPath, address?.streamPath].some((path) => path?.includes('{model}')) && !ModelPathSegmentsSchema.safeParse([modelId]).success) {
    throw new ProviderHostedError('the upstream model id is not a valid model path segment');
  }
}

/** `providerHostedShadow` over the installed catalogue. */
export function installedProviderHostedShadow(providerId: string, upstreamModelId: string): string | undefined {
  return providerHostedShadow(getInstalledRuntime().compiled.deployments, providerId, upstreamModelId);
}

/** The catalogue model a provider already serves under this model id, if any: a custom model never shadows one. */
export function providerHostedShadow(deployments: readonly CompiledDeployment[], providerId: string, upstreamModelId: string): string | undefined {
  return deployments.find((deployment) => deployment.providerId === providerId
    && (deployment.upstreamModelId === upstreamModelId || deployment.wireModelId === upstreamModelId))?.modelId;
}

/**
 * The behaviors an unreviewed model gets on its provider's API: the adapter's
 * own ceiling, kept to conversation, streaming, tools, the declared inputs,
 * and, for declared models, explicit reasoning controls the adapter can encode.
 * The provider decides whether the model accepts each control.
 */
export function providerHostedBehaviors(
  manifest: AdapterManifest,
  operationId: string,
  registry: BehaviorContractRegistrySnapshot,
  inputs: readonly OperatorInput[],
  toolProof: boolean,
  scope: ProviderHostedScope = 'declared',
): readonly BehaviorContractBinding[] {
  const operation = manifest.operations.find((candidate) => candidate.operationId === operationId);
  if (operation === undefined) throw new ProviderHostedError(`adapter ${manifest.adapterId} does not implement ${operationId}`);
  const allowed = new Set([...BASE_CAPABILITIES, ...inputs.map((input) => INPUT_CAPABILITIES[input])]);
  const contracts = new Map(registry.behaviorContracts.map((contract) => [contract.behaviorContractId, contract]));
  const ordinary = operation.behaviorCeiling.filter((binding) => {
    if (toolProof && isOpaqueGoogleToolContinuation(binding)) return true;
    const contract = contracts.get(binding.behaviorContractId);
    return contract !== undefined && allowed.has(contract.capabilityId) && contract.parameterRequirements.length === 0 && binding.parameterBindings.length === 0;
  });
  if (scope === 'passthrough') return closedBindings(ordinary, registry);
  const domains = new Map(registry.parameterDomains.map((domain) => [domain.parameterDomainId, domain]));
  return closedBindings([...ordinary, ...customReasoningBindings(operation.providerDialectId, operation.behaviorCeiling, {
    getBehaviorContract: (id) => contracts.get(id), getParameterDomain: (id) => domains.get(id),
  })], registry);
}

/** The bindings a public projection can carry: those inside its ceiling whose prerequisites it also carries. */
export function withinProjection(
  bindings: readonly BehaviorContractBinding[],
  ceiling: readonly BehaviorContractBinding[],
  registry: BehaviorContractRegistrySnapshot,
): readonly BehaviorContractBinding[] {
  const domains = new Map(registry.parameterDomains.map((domain) => [domain.parameterDomainId, domain.domain]));
  const contracts = new Map(registry.behaviorContracts.map((contract) => [contract.behaviorContractId, contract]));
  const narrowed = bindings.flatMap((binding) => {
    const projected = ceiling.find(({ behaviorContractId }) => behaviorContractId === binding.behaviorContractId);
    if (projected === undefined) return [];
    if (binding.parameterBindings.length === 0 || isOpaqueGoogleToolContinuation(binding)) return [binding];
    const parameterBindings = binding.parameterBindings.flatMap((parameter) => {
      const target = projected.parameterBindings.find(({ parameterId }) => parameterId === parameter.parameterId);
      const member = domains.get(parameter.parameterDomainId);
      const limit = target === undefined ? undefined : domains.get(target.parameterDomainId);
      if (member === undefined || target === undefined || limit === undefined) return [];
      if (isParameterDomainSubset(member, limit)) return [parameter];
      return isParameterDomainSubset(limit, member) ? [target] : [];
    });
    const contract = contracts.get(binding.behaviorContractId);
    if (parameterBindings.length === 0 || contract === undefined
      || contract.parameterRequirements.some(({ parameterId, required }) => required && !parameterBindings.some((parameter) => parameter.parameterId === parameterId))) return [];
    return [{ behaviorContractId: binding.behaviorContractId, parameterBindings }];
  });
  return closedBindings(narrowed, registry);
}

// Drop, until none is left, any contract whose prerequisite is not kept.
function closedBindings(bindings: readonly BehaviorContractBinding[], registry: BehaviorContractRegistrySnapshot): readonly BehaviorContractBinding[] {
  const contracts = new Map(registry.behaviorContracts.map((contract) => [contract.behaviorContractId, contract]));
  const byId = new Map(bindings.map((binding) => [binding.behaviorContractId, binding]));
  let kept = new Set(byId.keys());
  for (;;) {
    const closed = new Set([...kept].filter((id) => contracts.get(id)?.requiredBehaviorContractIds.every((required) => kept.has(required)) === true));
    if (closed.size === kept.size) break;
    kept = closed;
  }
  return Object.freeze([...kept].sort().map((id) => byId.get(id)!)
    .map(({ behaviorContractId, parameterBindings }) => Object.freeze({
      behaviorContractId, parameterBindings: Object.freeze(parameterBindings.map((parameter) => Object.freeze({ ...parameter }))) as BehaviorContractBinding['parameterBindings'],
    })));
}
