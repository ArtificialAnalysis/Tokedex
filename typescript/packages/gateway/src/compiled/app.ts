import { inspectCodexSearch } from './codex-search.js';
import { encodePublicStreamRecord } from '@tokedex/codecs/internal/public-wire';
import {
  decodeCompiledRequest,
  decodePublicModelPath,
  encodeCompiledTokenCount,
  GOOGLE_V1BETA_REFUSAL,
  MAX_BUFFERED_STREAM_BYTES,
  nativeProviderFileUris,
  PublicError,
  requestedProviderFileUris,
  type ProviderFileUri,
  type DecodedCompiledRequest,
} from '@tokedex/engine';
import { createInMemoryProviderFileStore, type ProviderFileStore } from '@tokedex/ports';
import { createHash } from 'node:crypto';
import { Hono, type Context } from 'hono';
import {
  createEngine,
  DEFAULT_CONTINUATION_TTL_MS,
  compiledDiscoveryRows,
  compiledModelDetail,
  compiledModelRouting,
  compiledGoogleModels,
  createHealthTracker,
  admitDefaultCompiledRouterMetadata,
  admittedFidelityPolicy,
  CompiledPublicGroup,
  CompiledProviderConfinementError,
  CompiledProviderNotServedError,
  PROVIDER_ORDER_HEADER,
  PROVIDER_PIN_HEADER,
  providerOrderFromHeader,
  providerPinFromHeader,
  requestProviderLayer,
  providerAllowed,
  CompiledRouterMetadataError,
  createInMemoryResponseContinuationStore,
  fidelityReportHeader,
  fidelityReportWarranted,
  strictFidelityPolicyFromHeader,
  FIDELITY_POLICY_ECHO_HEADER,
  FIDELITY_POLICY_HEADER,
  FIDELITY_REPORT_HEADER,
  GatewayError,
  parseBatchJson,
  ResponseContinuationStoreUnavailableError,
  compiledServingRefusalError,
  type CompiledClientProfile,
  type CompiledEngine,
  type CompiledBatchDispatch,
  type CompiledDeploymentProfile,
  type CompiledExposureScope,
  type CompiledEngineOptions,
  type CompiledForeignMembers,
  type CompiledGroupInventory,
  type CompiledModelGroupAdmission,
  type CompiledProjectedStreamEvent,
  type CompiledServingReceipt,
  type CompiledServingKey,
  type HealthTracker,
  type ReservableResponseContinuationStore,
  type ResponseContinuationWriteReservation,
  type StoredResponseContinuation,
  type PublicToolReplayStore,
} from '@tokedex/engine';
import { assertOwnedProviderFiles, GEMINI_UPLOAD_PATH, matchGeminiFilesRoute, matchHttpBatchRoute, serveGeminiFiles, serveHttpBatch } from '@tokedex/gateway-http';
import type { EnvSource, ModelGroupReadiness, ModelGroupReadinessInput } from '@tokedex/engine';
import { isGatewayCredentialToken, parseGatewayBearerAuthorization } from '@tokedex/ports/gateway-credentials';
import type { RouterLifecycleEvent, Sink } from '@tokedex/core';
import { CanonicalValidationError, FidelityError, streamFidelityReport, type CanonicalResponse, type FidelityDecision, type FidelityPolicy } from '@tokedex/core/ir';
import { WireParseError } from '@tokedex/codecs/openai-chat';
import { contentDigest, type CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import type { ServerConfig, VirtualKey } from '../config/types.js';
import { validateAuthConfiguration } from '../config/validate-auth.js';
import { DEFAULT_MAX_REQUEST_BYTES, RequestBodyTooLargeError } from '../config/request-body-limit.js';
import { authenticate } from '../auth/index.js';
import {
  DEFAULT_WORKSPACE_ID,
  modelDenied,
  modelLayersAdmit,
  providerDenied,
  OPERATOR_INVENTORY_REFUSAL,
  type AccessAuthority,
  type AccessAuthResult,
  type InferenceKeyAuth,
  type AccessSnapshot,
  type DeniedModels,
  type InferenceAuthContext,
  type KeyUsageRecorder,
  type ModelLayers,
} from '../auth/access-types.js';
import { verifierRoot, VERIFIER_ROOT_DIR_ENV, VERIFIER_ROOT_ENV } from '../auth/verifier-root.js';
import {
  DialectRoutePlan, disclosureIndex, routeTarget, servedDisclosure, serveCompiled, withRequestedFidelity,
  type CompiledRouteTarget, type CompiledServingSession, type DisclosureIndex, type GatewayGroupInventory, type GatewayModelGroupInventory, type DialectBinding,
} from '@tokedex/engine';
import { compiledAnthropicErrorBody, compiledGoogleErrorBody, dialectErrorEncodings, type DialectErrorEncoding, type GatewayDialectBinding } from './standard-bindings.js';
import { CompiledInputError, compiledErrorCause, compiledFailureMetadata, compiledOpenAiErrorBody, compiledPublicError, compiledUpstreamErrorBody, type CompiledFailureMetadata, type CompiledPublicError } from './errors.js';
import { observabilityContextForRequest, type AuditSink, type ObservabilityBase, type SourceRecord } from '../observability/request-context.js';
import { sessionFields, type GatewayObservability } from '../observability/observability-recorder.js';
import { attributedKeyOf, attributedOutcome, refusalOutcomeCode, refusedKeyOf } from '../observability/attribution.js';
import { defaultLogger, type GatewayLogger, type ProviderKeyAttemptRecord, type RequestLogEntry, type RequestLogError } from '../logging/logger.js';
import { createCompiledRequestObservation } from './observability.js';
import { createProviderUsageChannel, createStreamClock, hostedToolsEveryCall, limitsReader, requestEstimate, withUpstreamUsage, type Admission, type CandidatePrice, type LimitsGate, type GatewayUserManagement, type ProviderFallbackTarget, type StreamCutPolicy } from '../limits/port.js';
import type { CatalogueDeployment, PriceKey } from '../pricing/types.js';
import { registerStatusRoutes, releaseIdentity, type ReleaseIdentity, type StatusRouteDeps } from '../status/routes.js';
import { readJsonBody } from '../bounded-body.js';
import { legacyOperatorDeploymentId, OPERATOR_CLIENT_DIALECTS, OPERATOR_PROVIDER_ID, OPERATOR_TENANT_ID } from '@tokedex/custom-models';
import { admitsOperatorHop, inboundHops, withInboundHops } from './operator/hops.js';
import type { OperatorModelStatus } from './operator/serving.js';
import { publicModelIdKey } from './operator/declarations.js';
import { operatorPublicRouteId } from './operator/route-id.js';
import type { OperatorRoutedGroup, RouterCustomMembers } from './admin-configuration.js';
import { providerFallbackServedModel, providerBilledAttempts } from './billed-attempts.js';
import { responseHostedCalls } from '../pricing/hosted-calls.js';
import { requestedCacheTtlSeconds } from '../pricing/cache-ttl.js';
import { cataloguePrices, type CataloguePrices } from '../pricing/catalogue-prices.js';
import { createSettlementClock, isSettlementEvent } from '../pricing/price-usage.js';
import { createPricer, installedDeploymentPrices, takePriceSnapshot, type DeploymentPriceIndex, type DeploymentPriceInputs } from '../pricing/pricer.js';
import type { ModelMetadataIndex } from '@tokedex/provider-configuration/model-metadata';
import { groupAddedAt, type ModelAddedAtIndex } from './model-added-at.js';
import { groupReleaseSlugs } from './model-releases.js';
import type { ProviderNameIndex } from './provider-names.js';

/** Authentication is deliberately a small gateway concern, separate from legacy routing configuration. */
export interface CompiledGatewayAuthConfiguration {
  readonly server: ServerConfig;
  readonly virtualKeys?: readonly VirtualKey[];
}

/** Operator-declared (unreviewed) models, served by their own Engine beside the reviewed one. */
export interface CompiledOperatorServing {
  /** Absent when no operator model is serving. */
  readonly engine?: CompiledEngine;
  /**
   * The operator Engine's compiled plan, which its responses disclose from as
   * reviewed ones do, and each deployment's admitted base URL, which says
   * the provider access judges it by (`customModelProviders`).
   */
  readonly authority?: {
    readonly compiled: unknown;
    readonly deployments?: ReadonlyMap<string, {
      readonly model: {
        readonly origin?: { readonly origin: string };
        readonly declaration?: { readonly publicModelId: string; readonly messages?: { readonly apiVersion: string }; readonly credential?: { readonly provider: string } | { readonly pool: string } | { readonly custody: string } | { readonly environment: string } };
      };
      /** Present for a provider-hosted model: the catalogue provider it is served under. */
      readonly providerId?: string;
      readonly template?: unknown;
    }>;
  };
  readonly models: readonly OperatorModelStatus[];
  readonly providerOrders?: ReadonlyMap<string, readonly string[]>;
  /** Closes the operator egress pools; in-flight requests finish first. */
  readonly close?: () => Promise<void>;
}

export interface CompiledGatewaySnapshotInput {
  /** Optional declaration for replacement callers; it must match sealed authority. */
  readonly tenantId?: string;
  /** Raw compiled authority is admitted into a private Engine by this gateway. */
  readonly compiled: CompiledEngineOptions['compiled'];
  readonly bindings: readonly GatewayDialectBinding[];
  readonly operator?: CompiledOperatorServing;
  /** Addresses retained by operator configuration, including released or unavailable targets. */
  readonly claimedModelIds?: readonly string[];
  /** Public addresses edited on any API, including aliases and repointed IDs. */
  readonly editedAddresses?: ReadonlySet<string>;
  /** The catalogue's route prices; without them a compiled call is priced only by an operator override. */
  readonly modelMetadata?: ModelMetadataIndex;
  /** Each deployment's own price, by deployment id: priced ahead of an operator override and the catalogue. None by default. */
  readonly deploymentPrices?: DeploymentPriceInputs;
  /** The day each catalogue Model was added; `inventoryView` dates each reviewed Group by its canonical Model. */
  readonly modelAddedAt?: ModelAddedAtIndex;
  /** Each catalogue provider's name; `inventoryView` names each deployment's provider by it. */
  readonly providerNames?: ProviderNameIndex;
  /**
   * The largest output ceiling the installed authority declares. The output an
   * undeclared attempt, reviewed or custom-model, is charged never falls below
   * it, so an admin edit that removes declared deployments cannot lower that charge.
   */
  readonly installedOutputCeiling?: number;
  /** Operator routers' custom members, served through `operator` when it serves them. */
  readonly routerCustomMembers?: readonly RouterCustomMembers[];
  /**
   * The compiled Groups whose provider order an operator set, each with the
   * catalogue's default order where known; their model details and inventory
   * say so. None by default.
   */
  readonly operatorRouted?: readonly OperatorRoutedGroup[];
}

interface CompiledOperatorSnapshot {
  readonly engine: CompiledEngine;
  readonly plan: DialectRoutePlan;
  readonly disclosure: ServingDisclosure;
  readonly messagesVersions: ReadonlyMap<string, string>;
  /** Each provider-hosted custom model's deployment id, with the catalogue provider it is served under. */
  readonly hostedProviders: ReadonlyMap<string, string>;
  /** The public ids of provider-hosted custom models, as `publicModelIdKey` spells them. */
  readonly hostedModels: ReadonlySet<string>;
  readonly legacyDeploymentIds: ReadonlyMap<string, string>;
  readonly providerOrders: ReadonlyMap<string, readonly string[]>;
}

interface CompiledGatewaySnapshot {
  readonly pickerAliases: ReadonlyMap<string, ReadonlyMap<string, string | null>>;
  readonly engine: CompiledEngine;
  readonly plan: DialectRoutePlan;
  /** Each installed dialect's error encoding, including the operator tier's native protocols. */
  readonly errors: ReadonlyMap<string, DialectErrorEncoding>;
  /** The stable identity of the installed route and projection set. */
  readonly bindingsDigest: string;
  readonly disclosure: ServingDisclosure;
  readonly operator?: CompiledOperatorSnapshot;
  /** Reviewed and operator deployments together, for a router whose custom members `operator` serves. */
  readonly routerDisclosure?: ServingDisclosure;
  readonly customModels: readonly OperatorModelStatus[];
  readonly closeOperator: () => Promise<void>;
  readonly prices: CataloguePrices | undefined;
  readonly deploymentPrices?: DeploymentPriceIndex;
  readonly modelMetadataContentDigest?: string;
  /** Each reviewed Group's catalogue `addedAt`, by Group id; undated Groups are absent. */
  readonly addedAt: ReadonlyMap<string, string>;
  readonly releaseSlugs: ReadonlyMap<string, string>;
  readonly providerNames?: ProviderNameIndex;
  /** The compiled Groups whose provider order an operator set, by id, to the catalogue's default order where known. */
  readonly operatorRouted: ReadonlyMap<string, readonly string[] | undefined>;
}

/** Client pickers can send the maker's model ID instead of the gateway address. */
function modelPickerAliases(
  plan: DialectRoutePlan, deployments: ServingDisclosure['deployments'], claimed: readonly string[],
): CompiledGatewaySnapshot['pickerAliases'] {
  const reserved = new Set([
    ...claimed, ...plan.admittedGroups.filter((group) => group.addressable).map((group) => group.publicModelId),
    ...plan.admittedModelGroups.map((group) => group.publicModelId),
  ].map(publicModelIdKey));
  const aliases = new Map<string, Map<string, string | null>>();
  for (const group of plan.admittedGroups) {
    if (!group.addressable || group.gatewayStatus !== 'routeable') continue;
    const [maker, slug, extra] = group.publicModelId.split('/');
    if (!maker || !slug || extra !== undefined) continue;
    const names = new Set<string>();
    // A native API's own picker knows its maker's slugs even on a different host.
    if (maker === group.clientDialectId.split('.')[0]) names.add(slug);
    // Accept the maker's actual spelling, including hyphens for dots. A deployment-specific
    // suffix can be a retired public ID and never becomes an alternate way to name this model.
    const hyphenated = slug.replaceAll('.', '-');
    for (const id of group.deploymentIds) {
      const deployment = deployments.get(id);
      if (deployment?.provider === maker && (deployment.model === slug || deployment.model === hyphenated)) names.add(deployment.model);
    }
    for (const name of names) {
      if (name.includes('/') || reserved.has(publicModelIdKey(name)) || plan.unavailableRouter({ ...group, publicModelId: name }) !== undefined) continue;
      const dialect = aliases.get(group.clientDialectId) ?? new Map<string, string | null>();
      const previous = dialect.get(name);
      // Ambiguity stays unresolved whatever order the catalogue lists the Groups in.
      dialect.set(name, previous === undefined || previous === group.publicModelId ? group.publicModelId : null);
      aliases.set(group.clientDialectId, dialect);
    }
  }
  return aliases;
}

interface ServingDisclosure {
  readonly deployments: ReadonlyMap<string, PriceKey & { readonly providerApiId: string; readonly endpointId: string }>;
  readonly streamCutPolicies: ReadonlyMap<string, { readonly wireModelId: string; readonly operations: ReadonlyMap<string, StreamCutPolicy> }>;
  /** The most output each deployment that declares a ceiling produces (`limits.maxOutputTokens`), by id. */
  readonly outputCeilings: ReadonlyMap<string, number>;
  /** The largest of `outputCeilings` and the installed floor; undefined when neither declares one. */
  readonly largestOutputCeiling: number | undefined;
  /** Whether each deployment that declares variants may reason (any variant's `reasoning` is `enabled`), by id. */
  readonly reasoning: ReadonlyMap<string, boolean>;
  /** Each Group's deployments and the Groups it may fall back or route to, for pricing every candidate a request may reach. */
  readonly groups: ReadonlyMap<string, { readonly deploymentIds: readonly string[]; readonly onwardGroupIds: readonly string[] }>;
  /** Who served a response, as its disclosure headers name it. */
  readonly served: DisclosureIndex;
  /**
   * The provider access judges each custom model's deployment by
   * (`customModelProviders`); absent for reviewed serving, whose deployments
   * it judges by their own `provider`.
   */
  readonly accessProviders?: ReadonlyMap<string, string>;
}

/** The provider a deployment is turned off with in a workspace. */
function accessProviderOf(disclosure: ServingDisclosure, deploymentId: string): string | undefined {
  return disclosure.accessProviders?.get(deploymentId) ?? disclosure.deployments.get(deploymentId)?.provider;
}

/** An http(s) URL's origin; undefined for anything else, such as a templated host. */
function urlOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The provider each custom model counts as for provider access, by its
 * deployment id. Every custom model compiles under the one synthetic
 * `operator` provider, so it is said here instead: the reviewed provider
 * whose API its base URL calls (the origin of one of that provider's
 * deployments), so a workspace with the provider off cannot reach it through
 * a custom model either; else `operator`, every other custom endpoint, which
 * a workspace can turn off as one provider. An origin two reviewed providers
 * share names neither.
 */
export function customModelProviders(reviewed: unknown, operator: CompiledOperatorServing['authority']): ReadonlyMap<string, string> {
  const owners = new Map<string, string | null>();
  const deployments = (reviewed as { readonly deployments?: unknown } | null)?.deployments;
  for (const deployment of Array.isArray(deployments) ? deployments as unknown[] : []) {
    const { providerId, providerApiOrigin } = (deployment ?? {}) as { readonly providerId?: unknown; readonly providerApiOrigin?: unknown };
    if (typeof providerId !== 'string' || typeof providerApiOrigin !== 'string') continue;
    const origin = urlOrigin(providerApiOrigin);
    if (origin === undefined) continue;
    const held = owners.get(origin);
    owners.set(origin, held === undefined || held === providerId ? providerId : null);
  }
  return new Map([...(operator?.deployments ?? [])].map(([deploymentId, { model }]) => {
    const origin = model.origin === undefined ? undefined : urlOrigin(model.origin.origin);
    const credential = model.declaration?.credential;
    return [deploymentId, credential !== undefined && 'provider' in credential ? credential.provider
      : (origin === undefined ? undefined : owners.get(origin)) ?? OPERATOR_PROVIDER_ID];
  }));
}

const NO_ACCESS_PROVIDERS: ReadonlyMap<string, string> = new Map();

/** Operator inventory exposes the public route, while the Engine binds every candidate Group. */
function operatorPublicInventory(operator: CompiledOperatorSnapshot | undefined, scope?: Parameters<DialectRoutePlan['inventory']>[0], discovery = false): readonly GatewayGroupInventory[] {
  if (operator === undefined) return [];
  const { plan } = operator;
  const inventory = plan.inventory(scope);
  const byId = new Map(inventory.map((group) => [group.groupId, group]));
  const modelGroups = discovery ? plan.modelGroupDiscovery(scope) : plan.modelGroupInventory(scope);
  const grouped = modelGroups.flatMap((route): GatewayGroupInventory[] => {
    const candidates = route.candidateGroupIds.flatMap((id) => byId.get(id) ?? []);
    const [first] = candidates;
    if (first === undefined) return [];
    const { clientProfile: _candidateProfile, ...details } = first;
    return [{
      ...details, addressable: true, groupId: operatorPublicRouteId(route.publicModelId, route.clientDialectId),
      ...(route.clientProfile === undefined ? {} : { clientProfile: route.clientProfile }),
      enabled: route.enabled, listed: route.listed, available: route.available, gatewayStatus: route.gatewayStatus,
      readyProviderIds: route.readyProviderIds ?? [], providerIds: [...new Set(candidates.flatMap((candidate) => candidate.providerIds ?? []))],
      deploymentIds: candidates.flatMap((candidate) => candidate.deploymentIds), nativeBatch: [],
    }];
  });
  return [...(discovery ? plan.discovery(scope) : inventory.filter((group) => group.addressable)), ...grouped];
}

// The serving receipt names no provider or model. Like the managed Worker,
// read them from the exact configuration the Engine has just admitted.
/** The largest `limits.maxOutputTokens` any deployment of a compiled configuration declares; undefined when none does. */
export function largestDeclaredOutputCeiling(input: unknown): number | undefined {
  const deployments = (input as { readonly deployments?: unknown } | null)?.deployments;
  const ceilings = (Array.isArray(deployments) ? deployments : []).flatMap((deployment) => {
    const ceiling: unknown = (deployment as { readonly limits?: { readonly maxOutputTokens?: unknown } } | null)?.limits?.maxOutputTokens;
    return typeof ceiling === 'number' && Number.isSafeInteger(ceiling) && ceiling > 0 ? [ceiling] : [];
  });
  return ceilings.length === 0 ? undefined : Math.max(...ceilings);
}

function servingDisclosure(input: unknown, outputCeilingFloor?: number, effective?: Parameters<typeof disclosureIndex>[1]): ServingDisclosure {
  const configuration = input as Partial<Pick<CompiledProviderConfiguration, 'deployments' | 'deploymentGroups'>> | null;
  const deployments: CompiledProviderConfiguration['deployments'] | undefined = configuration?.deployments;
  const groups = configuration?.deploymentGroups;
  if (!Array.isArray(deployments) || !Array.isArray(groups)) {
    throw new GatewayError('Configuration', 'compiled gateway configuration has no deployments or groups to disclose');
  }
  const text = (value: unknown): string => {
    if (typeof value !== 'string' || value.length === 0) throw new GatewayError('Configuration', 'compiled gateway configuration has an unnamed disclosure field');
    return value;
  };
  const outputCeilings = new Map(deployments.flatMap((deployment) => {
    const ceiling: unknown = deployment.limits?.maxOutputTokens;
    return typeof ceiling === 'number' && Number.isSafeInteger(ceiling) && ceiling > 0 ? [[text(deployment.deploymentId), ceiling] as const] : [];
  }));
  const reasoning = new Map(deployments.flatMap((deployment) => {
    const variants: unknown = (deployment as { readonly variants?: unknown }).variants;
    if (!Array.isArray(variants) || variants.length === 0) return [];
    return [[text(deployment.deploymentId), variants.some((variant) => (variant as { readonly reasoning?: unknown } | null)?.reasoning === 'enabled')] as const];
  }));
  const streamCutPolicies: ServingDisclosure['streamCutPolicies'] = new Map(deployments.flatMap((deployment: CompiledProviderConfiguration['deployments'][number]) => {
    const medianAnswerOutputTokensPerSecond = deployment.medianAnswerOutputTokensPerSecond;
    if (medianAnswerOutputTokensPerSecond === undefined) return [];
    const operations = new Map(deployment.operations.flatMap((operation) => operation.streamCancellation === undefined ? [] : [[
      operation.operationId, { ...operation.streamCancellation, medianAnswerOutputTokensPerSecond },
    ] as const]));
    return operations.size === 0 ? [] : [[deployment.deploymentId, { wireModelId: deployment.wireModelId ?? deployment.upstreamModelId, operations }] as const];
  }));
  return {
    reasoning,
    streamCutPolicies,
    deployments: new Map(deployments.map((deployment) => [
      text(deployment.deploymentId), Object.freeze({
        provider: text(deployment.providerId), model: text(deployment.upstreamModelId),
        providerApiId: text(deployment.providerApiId), endpointId: text(deployment.endpointId),
      }),
    ])),
    outputCeilings,
    largestOutputCeiling: outputCeilings.size === 0 && outputCeilingFloor === undefined ? undefined : Math.max(...outputCeilings.values(), outputCeilingFloor ?? 0),
    groups: new Map(groups.map((group) => [text(group.groupId), Object.freeze({
      deploymentIds: Object.freeze([...(group.deploymentIds ?? [])]),
      onwardGroupIds: Object.freeze([
        ...(group.routing?.fallbackRules ?? []).flatMap((rule) => rule.fallbackGroupIds ?? []),
        ...(group.routing?.capabilityRoutes ?? []).map((route) => route.groupId),
        ...(group.routing?.whenUnavailableGroupId === undefined ? [] : [group.routing.whenUnavailableGroupId]),
      ]),
    })])),
    served: disclosureIndex(input, effective),
  };
}

/** Reviewed disclosure with the operator tier's deployments and Groups added; ModelGroups stay the reviewed ones. */
function combinedDisclosure(reviewed: ServingDisclosure, operator: ServingDisclosure): ServingDisclosure {
  const outputCeilings = new Map([...reviewed.outputCeilings, ...operator.outputCeilings]);
  const largest = [reviewed.largestOutputCeiling, operator.largestOutputCeiling].filter((ceiling) => ceiling !== undefined);
  return Object.freeze({
    deployments: new Map([...reviewed.deployments, ...operator.deployments]),
    streamCutPolicies: new Map([...reviewed.streamCutPolicies].filter(([id]) => !operator.deployments.has(id))),
    outputCeilings,
    largestOutputCeiling: largest.length === 0 ? undefined : Math.max(...largest),
    reasoning: new Map([...reviewed.reasoning, ...operator.reasoning]),
    groups: new Map([...reviewed.groups, ...operator.groups]),
    served: Object.freeze({
      deployments: new Map([...reviewed.served.deployments, ...operator.served.deployments]),
      strategies: new Map([...reviewed.served.strategies, ...operator.served.strategies]),
      modelGroupStrategies: reviewed.served.modelGroupStrategies,
    }),
    accessProviders: new Map([...reviewed.deployments].map(([id, deployment]) => [id, deployment.provider] as const).concat([...operator.accessProviders ?? []])),
  });
}

const CANDIDATE_PRICES = new WeakMap<ServingDisclosure, Map<string, readonly CandidatePrice[]>>();

/**
 * Every deployment a request to `target` may be served by, its fallback and
 * capability-routed Groups' included (every candidate Group's, for a ModelGroup), as the price
 * keys the limits gate checks before dispatch. A snapshot's disclosure never
 * changes, so each target's walk is done once per snapshot and a swap starts
 * afresh.
 */
function candidatePrices(disclosure: ServingDisclosure, target: CompiledRouteTarget): readonly CandidatePrice[] {
  let byTarget = CANDIDATE_PRICES.get(disclosure);
  if (byTarget === undefined) {
    byTarget = new Map();
    CANDIDATE_PRICES.set(disclosure, byTarget);
  }
  // Group and ModelGroup ids are separate namespaces.
  const key = target.kind === 'group' ? `group\u0000${target.group.groupId}` : `model-group\u0000${target.modelGroup.modelGroupId}`;
  let candidates = byTarget.get(key);
  if (candidates === undefined) {
    const groupIds = target.kind === 'group' ? [target.group.groupId] : target.candidates.map((candidate) => candidate.groupId);
    candidates = Object.freeze(walkCandidatePrices(disclosure, groupIds));
    byTarget.set(key, candidates);
  }
  return candidates;
}

/** The price key of a model the provider chooses itself, which no book prices. */
const PROVIDER_CHOSEN_MODEL = 'provider-chosen fallback';

/**
 * The attempts a provider-managed fallback may bill beyond the dispatched
 * one, in the order Anthropic tries them: each named target, or, for its
 * default policy, one it chooses itself (model undefined). Each carries the
 * max_tokens its upstream is sent when the request states one: its own, or
 * else the request's; with neither it inherits the maximum resolved for the
 * dispatched model.
 */
function providerFallbackTargets(body: unknown): readonly ProviderFallbackTarget[] {
  if (typeof body !== 'object' || body === null) return [];
  const record = body as Record<string, unknown>;
  // A maximum of 0, which the codec admits and sends, holds its target to 0.
  const stated = (value: unknown): number | undefined => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined);
  const inherited = stated(record['max_tokens']);
  const fallbacks = record['fallbacks'];
  if (fallbacks === 'default') return [{ model: undefined, maxTokens: inherited }];
  if (!Array.isArray(fallbacks)) return [];
  return fallbacks.flatMap((target: unknown) => {
    const entry = typeof target === 'object' && target !== null ? (target as Record<string, unknown>) : {};
    return typeof entry['model'] === 'string' ? [{ model: entry['model'], maxTokens: stated(entry['max_tokens']) ?? inherited }] : [];
  });
}

/**
 * What a provider-managed fallback may be served by, beside the route's own
 * deployments: each named target on the route's provider, or, for the
 * provider's default policy or a credit token, a model nobody can price
 * beforehand. Under a budget that blocks unknown prices that refuses the
 * request, as asking for an unpriced model directly would.
 */
function providerFallbackPrices(body: unknown, routePrices: readonly CandidatePrice[]): readonly CandidatePrice[] {
  if (typeof body !== 'object' || body === null) return [];
  const record = body as Record<string, unknown>;
  const providers = [...new Set(routePrices.map((candidate) => candidate.key.provider))];
  const credit = (record['fallbacks'] === undefined || record['fallbacks'] === null) && record['fallback_credit_token'] != null;
  const models = credit ? [undefined] : providerFallbackTargets(body).map((target) => target.model);
  const apis = new Map(routePrices.map((candidate) => [candidate.key.provider, candidate.key.providerApiId] as const));
  return providers.flatMap((provider) => models.map((model) => {
    const providerApiId = apis.get(provider);
    return { key: { provider, model: model ?? PROVIDER_CHOSEN_MODEL, ...(providerApiId === undefined ? {} : { providerApiId }) } };
  }));
}

/**
 * One candidate for each deployment the Groups reach, since a deployment may
 * have a price of its own. They are listed route by route, in the order each
 * route is first reached: deployments of one route without their own price
 * share its price, so the gate judges them as it would one candidate a route.
 */
export function walkCandidatePrices(disclosure: Pick<ServingDisclosure, 'deployments' | 'groups'>, groupIds: readonly string[]): CandidatePrice[] {
  const seenGroups = new Set<string>();
  const seenDeployments = new Set<string>();
  const byRoute = new Map<string, CandidatePrice[]>();
  const pending = [...groupIds];
  while (pending.length > 0) {
    const next = pending.pop()!;
    if (seenGroups.has(next)) continue;
    seenGroups.add(next);
    const group = disclosure.groups.get(next);
    if (group === undefined) continue;
    for (const deploymentId of group.deploymentIds) {
      const served = disclosure.deployments.get(deploymentId);
      if (served === undefined || seenDeployments.has(deploymentId)) continue;
      seenDeployments.add(deploymentId);
      // Prices are booked per ProviderApi, so a capability route to another API of the same model is its own route.
      const route = `${served.provider}\u0000${served.providerApiId}\u0000${served.model}`;
      const candidate: CandidatePrice = { key: { provider: served.provider, model: served.model, providerApiId: served.providerApiId, deploymentId } };
      const onRoute = byRoute.get(route);
      if (onRoute === undefined) byRoute.set(route, [candidate]);
      else onRoute.push(candidate);
    }
    pending.push(...group.onwardGroupIds);
  }
  return [...byRoute.values()].flat();
}

/** Marks a response served by an operator-declared model. */
export const TRUST_HEADER = 'x-tokedex-trust';
/**
 * Every response carries the request's id under the gateway's own name and
 * the two names the OpenAI and Anthropic SDKs read as their `request_id`.
 */
export const REQUEST_ID_HEADERS = ['x-tokedex-request-id', 'x-request-id', 'request-id'] as const;

/** The request-id headers, for a response the handler builds itself. */
function requestIdHeaders(requestId: string): Record<string, string> {
  return Object.fromEntries(REQUEST_ID_HEADERS.map((name) => [name, requestId]));
}

/**
 * A request's observability context with nothing its caller chose: no trace it
 * named, and the gateway's default for whether it is recorded, since a caller
 * that has not authenticated may not opt its refusal out of the record.
 */
function withoutCallerChoices({ trajectoryId: _trajectoryId, traceId: _traceId, session: _session, ...context }: ObservabilityBase, traceByDefault: boolean): ObservabilityBase {
  return { ...context, traceEnabled: traceByDefault };
}

interface GatewayInputsSnapshot {
  readonly tenantId: string;
  readonly auth: CompiledGatewayAuthConfiguration;
  readonly authEnv: EnvSource;
  readonly maxRequestBytes: number;
  readonly responseContinuations: ReservableResponseContinuationStore;
  readonly publicToolReplayStore?: PublicToolReplayStore;
  readonly now: () => number;
  readonly continuationTtlMs: number;
  readonly observability?: GatewayObservability;
  readonly observabilityEnabled: boolean;
  readonly traceByDefault: boolean;
  readonly sinks: readonly Sink[];
  readonly audit?: AuditSink;
  readonly basePath?: string;
  readonly logger: GatewayLogger;
  readonly upstreamErrorMessages: boolean;
  readonly modelGroupAdmissionLog: boolean;
  readonly release: ReleaseIdentity;
  readonly readiness?: StatusRouteDeps['readiness'];
  readonly userManagement?: GatewayUserManagement;
}

const SNAPSHOTS = new WeakMap<CompiledGatewayRuntime, CompiledGatewaySnapshot>();
const TENANTS = new WeakMap<CompiledGatewayRuntime, string>();
const HEALTH = new WeakMap<CompiledGatewayRuntime, HealthTracker>();
const KEEP_RAW = new WeakMap<CompiledGatewayRuntime, boolean>();
const CLOSING = new WeakMap<CompiledGatewayRuntime, Set<Promise<void>>>();
const COMPILED_CONTINUATION_RESERVATION_TTL_MS = 5 * 60_000;

/**
 * Atomically swappable gateway and Engine authority.  A replacement candidate is
 * fully validated before it becomes visible to any request.
 */
export class CompiledGatewayRuntime {
  readonly #continuationTtlMs: number;
  /**
   * `health` observes every Engine this runtime admits whose ports compose no
   * tracker of their own. `keepRaw` decides whether its Engines' providers keep
   * the native payload, whatever the gateway's ports say.
   */
  constructor(input: CompiledGatewaySnapshotInput, tenantId: string, health?: HealthTracker, keepRaw = false, continuationTtlMs = DEFAULT_CONTINUATION_TTL_MS) {
    this.#continuationTtlMs = continuationTtlMs;
    const snapshot = CompiledGatewayRuntime.build(input, health, keepRaw, continuationTtlMs);
    CompiledGatewayRuntime.assertTenant(snapshot, tenantId);
    SNAPSHOTS.set(this, snapshot);
    TENANTS.set(this, tenantId);
    KEEP_RAW.set(this, keepRaw);
    CLOSING.set(this, new Set());
    if (health !== undefined) HEALTH.set(this, health);
  }

  /** Operator-safe state only; executable Engine and codec handles stay private. */
  inventory() { return snapshotFor(this).plan.inventory(); }
  /** Public discovery, under one caller's scope when given (`keyDiscoveryScope`). */
  codexSearch(model: string, profile: CompiledClientProfile, scope: KeyDiscoveryScope) {
    return inspectCodexSearch(snapshotFor(this).engine, TENANTS.get(this)!, model, profile, scope);
  }

  discovery(scope?: KeyDiscoveryScope) { return snapshotFor(this).plan.discovery(scope); }
  /** Every admitted deployment's sealed provider, ProviderApi and upstream model, as prices are keyed. */
  deployments(): readonly CatalogueDeployment[] {
    const snapshot = snapshotFor(this);
    return [...snapshot.disclosure.deployments, ...(snapshot.operator?.disclosure.deployments ?? [])]
      .map(([deploymentId, served]) => {
        const legacyDeploymentId = snapshot.operator?.legacyDeploymentIds.get(deploymentId);
        return { deploymentId, provider: served.provider, providerApiId: served.providerApiId, model: served.model,
          ...(legacyDeploymentId === undefined ? {} : { legacyDeploymentId }) };
      });
  }
  /** The installed catalogue's route prices, if it carries any. */
  cataloguePrices(): CataloguePrices | undefined { return snapshotFor(this).prices; }
  /** Each deployment's own price in the installed snapshot, if any has one. */
  deploymentPrices(): DeploymentPriceIndex | undefined { return snapshotFor(this).deploymentPrices; }
  /** The deployments, reviewed and operator-declared, whose credentials and endpoint are ready now, for one workspace's keys when given. */
  readyDeploymentIds(workspaceId?: string): readonly string[] {
    const snapshot = snapshotFor(this);
    return [...snapshot.engine.readyDeploymentIds(workspaceId), ...(snapshot.operator?.engine.readyDeploymentIds(workspaceId) ?? [])];
  }
  /** Operator-declared models' Groups; never merged into the reviewed inventory. */
  unreviewedInventory() { return operatorPublicInventory(snapshotFor(this).operator); }
  unreviewedDiscovery() { return operatorPublicInventory(snapshotFor(this).operator, undefined, true); }
  /** Custom deployments that borrow a reviewed provider API. */
  unreviewedHostedProviders(): ReadonlyMap<string, string> { return snapshotFor(this).operator?.hostedProviders ?? NO_ACCESS_PROVIDERS; }
  /** Each custom model's deployment, by id, with the provider access judges it by (`customModelProviders`). */
  unreviewedProviders(): ReadonlyMap<string, string> { return snapshotFor(this).operator?.disclosure.accessProviders ?? NO_ACCESS_PROVIDERS; }
  customModels() { return snapshotFor(this).customModels; }
  /** Readiness names only: `custom_models` while any declared custom model is disabled. */
  degraded(): readonly string[] { return this.customModels().some((model) => model.status === 'disabled') ? ['custom_models'] : []; }
  /** ModelGroups per client dialect, each unavailable with its reason while it cannot serve. */
  modelGroups() { return snapshotFor(this).engine.modelGroups(); }
  /** Draft inspection uses admitted bindings and engine readiness, narrowed by this host's dialect admission. */
  inspectModelGroup(input: ModelGroupReadinessInput): ModelGroupReadiness {
    const snapshot = snapshotFor(this);
    const allowed = input.members.filter((member) => snapshot.plan.admittedGroup(member.groupId)?.gatewayStatus === 'routeable');
    const inspected = snapshot.engine.inspectModelGroup({ ...input, members: allowed });
    return { ...inspected, candidates: input.members.map((member) => inspected.candidates.find((candidate) => candidate.groupId === member.groupId && candidate.modelId === member.modelId)
      ?? { modelId: member.modelId, groupId: member.groupId, available: false, reason: 'unsupported-or-missing-group' }) };
  }
  /** The installed reviewed metadata that cost and quality ModelGroups rank by, if any. */
  modelMetadataContentDigest(): string | undefined {
    return snapshotFor(this).modelMetadataContentDigest;
  }
  modelGroupInventory() { return snapshotFor(this).plan.modelGroupInventory(); }
  /** Each router dialect's custom members with whether each serves, and the Engine's reason one does not. */
  routerCustomMemberStatuses() {
    const snapshot = snapshotFor(this);
    return [...snapshot.plan.modelGroupInventory(), ...snapshot.engine.unplacedForeignMembers()].flatMap((row) => (row.foreignMembers ?? []).map(({ publicModelId, available, reason }) => ({
      modelGroupId: row.modelGroupId, clientDialectId: row.clientDialectId, customModel: publicModelId, available, ...(reason === undefined ? {} : { reason }),
    })));
  }
  modelGroupDiscovery(scope?: KeyDiscoveryScope) { return snapshotFor(this).plan.modelGroupDiscovery(scope); }
  /** The operator's inventory from one snapshot: reviewed Groups, ModelGroups by id, and operator-declared Groups. */
  inventoryView() {
    const snapshot = snapshotFor(this);
    const { operator } = snapshot;
    const unreviewed = operatorPublicInventory(operator);
    const deploymentView = (profile: CompiledDeploymentProfile, rates: Parameters<typeof providerPriceWire>[0]) => {
      const price = providerPriceWire(rates);
      const providerName = snapshot.providerNames?.[profile.providerId];
      return { ...profile, ...(providerName === undefined ? {} : { providerName }), ...(price === undefined ? {} : { price }) };
    };
    const reviewedDeployments = snapshot.engine.deploymentProfiles().map((profile) =>
      deploymentView(profile, snapshot.prices?.route({ provider: profile.providerId, providerApiId: profile.providerApiId, model: profile.upstreamModelId, deploymentId: profile.deploymentId })?.prices));
    const hostedDeployments = operator?.engine.deploymentProfiles()
      .filter(({ deploymentId }) => operator.hostedProviders.has(deploymentId))
      .map((profile) => deploymentView(profile, snapshot.deploymentPrices?.get(profile.deploymentId)?.input)) ?? [];
    return {
      dialect_bindings_digest: snapshot.bindingsDigest,
      data: snapshot.plan.inventory().map((entry) => {
        const addedAt = snapshot.addedAt.get(entry.groupId);
        const releaseSlug = snapshot.releaseSlugs.get(entry.groupId);
        // An operator's provider order, which the catalogue's routing otherwise sets, beside the
        // catalogue's own order, which a reset restores.
        const defaultProviderOrder = snapshot.operatorRouted.get(entry.groupId);
        const setBy = snapshot.operatorRouted.has(entry.groupId)
          ? { routingSetBy: 'operator' as const, ...(defaultProviderOrder === undefined ? {} : { defaultProviderOrder }) } : undefined;
        return { ...entry, ...setBy, ...(addedAt === undefined ? {} : { addedAt }), ...(releaseSlug === undefined ? {} : { releaseSlug }) };
      }),
      model_groups: modelGroupInventoryView(snapshot.plan),
      unreviewed: unreviewed.map((entry) => ({ ...entry, trust: 'unreviewed' as const })),
      unreviewed_routes: unreviewed.flatMap((entry) => {
        const defaultProviderOrder = [...new Set(entry.deploymentIds.flatMap((id) => snapshot.operator?.hostedProviders.get(id) ?? []))];
        if (defaultProviderOrder.length === 0) return [];
        const groupId = operatorPublicRouteId(entry.publicModelId, entry.clientDialectId);
        const saved = snapshot.operator?.providerOrders.get(groupId);
        const providerOrder = [...new Set([...(saved?.filter((id) => defaultProviderOrder.includes(id)) ?? []), ...defaultProviderOrder])];
        return [{ groupId, publicModelId: entry.publicModelId, clientDialectId: entry.clientDialectId,
          listed: entry.listed, available: entry.available, defaultProviderOrder, providerOrder, readyProviderIds: entry.readyProviderIds ?? [],
          ...(saved === undefined ? {} : { routingSetBy: 'operator' as const }) }];
      }),
      // The catalogue list prices of reviewed deployments and the declared prices of provider-hosted deployments.
      deployments: [...reviewedDeployments, ...hostedDeployments],
    };
  }

  replace(input: CompiledGatewaySnapshotInput): void {
    if (input.tenantId !== undefined && input.tenantId !== TENANTS.get(this)) {
      throw new GatewayError('Configuration', 'compiled gateway replacement cannot change tenantId');
    }
    const candidate = CompiledGatewayRuntime.build(input, HEALTH.get(this), KEEP_RAW.get(this) === true, this.#continuationTtlMs);
    CompiledGatewayRuntime.assertTenant(candidate, TENANTS.get(this));
    const previous = snapshotFor(this);
    SNAPSHOTS.set(this, candidate);
    trackClose(CLOSING.get(this)!, previous.closeOperator());
  }

  /** Close this runtime's operator egress, and wait for the egress of every snapshot it replaced. */
  async close(): Promise<void> {
    await Promise.all([snapshotFor(this).closeOperator(), ...CLOSING.get(this)!]);
  }

  private static build(input: CompiledGatewaySnapshotInput, health: HealthTracker | undefined, keepRaw: boolean, continuationTtlMs: number): CompiledGatewaySnapshot {
    // Checked before anything is assembled, and held as the gateway's own frozen
    // copy: nothing done later to the caller's map or its entries changes it.
    const deploymentPrices = input.deploymentPrices === undefined ? undefined : installedDeploymentPrices(input.deploymentPrices);
    const snapshot = CompiledGatewayRuntime.assemble(input, health, keepRaw, continuationTtlMs);
    return deploymentPrices === undefined ? snapshot : Object.freeze({ ...snapshot, deploymentPrices });
  }

  private static assemble(input: CompiledGatewaySnapshotInput, health: HealthTracker | undefined, keepRaw: boolean, continuationTtlMs: number): CompiledGatewaySnapshot {
    const retentionMs = Math.min(continuationTtlMs, input.compiled.ports.continuationStorageTtlMs ?? continuationTtlMs);
    const ports = {
      ...input.compiled.ports,
      leaseTtlMs: retentionMs,
      continuationStorageTtlMs: retentionMs,
      ...(health === undefined || input.compiled.ports.health !== undefined ? {} : { health }),
      keepRaw,
    };
    const customModels = input.operator?.models ?? [];
    const closeOperator = input.operator?.close ?? (async () => undefined);
    const operatorBindings = input.bindings.filter((binding) => OPERATOR_CLIENT_DIALECTS.some((dialect) => dialect === binding.clientDialectId));
    let operator: CompiledOperatorSnapshot | undefined;
    if (input.operator?.engine !== undefined && operatorBindings.length > 0) {
      try {
        operator = Object.freeze({
          engine: input.operator.engine,
          plan: new DialectRoutePlan(input.operator.engine, operatorBindings),
          messagesVersions: new Map([...(input.operator.authority?.deployments?.values() ?? [])].flatMap(({ model }) => model.declaration?.messages === undefined ? [] : [[model.declaration.publicModelId, model.declaration.messages.apiVersion] as const])),
          hostedProviders: new Map([...(input.operator.authority?.deployments ?? [])].flatMap(([deploymentId, entry]) => entry.template === undefined || entry.providerId === undefined ? [] : [[deploymentId, entry.providerId] as const])),
          hostedModels: new Set([...(input.operator.authority?.deployments?.values() ?? [])].flatMap((entry) => entry.template === undefined || entry.model.declaration === undefined ? [] : [publicModelIdKey(entry.model.declaration.publicModelId)])),
          legacyDeploymentIds: new Map([...(input.operator.authority?.deployments ?? [])].flatMap(([id, entry]) =>
            entry.template === undefined || entry.model.declaration === undefined ? [] : [[id, legacyOperatorDeploymentId(entry.model.declaration.publicModelId)] as const])),
          providerOrders: new Map(input.operator.providerOrders ?? []),
          // An operator model without a plan to disclose is not served.
          disclosure: {
            ...servingDisclosure(input.operator.authority?.compiled, input.installedOutputCeiling),
            accessProviders: customModelProviders(input.compiled.input, input.operator.authority),
          },
        });
      } catch {
        // Reviewed serving never waits on the operator tier.
        operator = undefined;
      }
    }
    const statuses = operator === undefined ? disabledIfUnserved(customModels, input.operator?.engine !== undefined) : customModels;
    const foreignMembers = routerForeignMembers(input.routerCustomMembers, statuses, operator?.engine);
    // The Engine leaves out, with its reason, any custom member a router cannot take.
    const engine = createEngine({ mode: 'compiled', compiled: { ...input.compiled, ports, ...(foreignMembers === undefined ? {} : { foreignMembers }) } });
    const plan = new DialectRoutePlan(engine, input.bindings);
    const errors = dialectErrorEncodings(input.bindings);
    const bindingsDigest = contentDigest('compiled-gateway-host-surface.v3', { version: 3, authority: plan.routeAuthority as string[][] });
    const disclosure = servingDisclosure(input.compiled.input, input.installedOutputCeiling, input.compiled.composition.admittedPlan?.modelGroups);
    const prices = cataloguePrices(input.modelMetadata, [...disclosure.deployments.values()].map((served) => ({ endpointId: served.endpointId, providerApiId: served.providerApiId, upstreamModelId: served.model })));
    const metadata = input.compiled.composition.modelMetadata === undefined
      ? {}
      : { modelMetadataContentDigest: input.compiled.composition.modelMetadata.modelMetadataContentDigest };
    const addedAt = groupAddedAt(input.compiled.input, input.modelAddedAt);
    const routerDisclosure = operator === undefined || foreignMembers === undefined ? undefined : combinedDisclosure(disclosure, operator.disclosure);
    const operatorRouted: ReadonlyMap<string, readonly string[] | undefined> = new Map((input.operatorRouted ?? []).map((group) => [
      group.groupId, group.defaultProviderOrder === undefined ? undefined : Object.freeze([...group.defaultProviderOrder]),
    ]));
    const pickerAliases = modelPickerAliases(plan, disclosure.deployments, [
      ...input.claimedModelIds ?? [], ...statuses.map((status) => status.publicModelId),
      ...(input.compiled.composition.admittedPlan?.installedRouters ?? []).map((router) => router.publicModelId),
    ]);
    return Object.freeze({ engine, plan, pickerAliases, errors, bindingsDigest, disclosure, prices, addedAt, releaseSlugs: groupReleaseSlugs(input.compiled.input, input.editedAddresses),
      operatorRouted, ...(input.providerNames === undefined ? {} : { providerNames: input.providerNames }), ...metadata,
      ...(operator === undefined ? {} : { operator }), ...(routerDisclosure === undefined ? {} : { routerDisclosure }), closeOperator, customModels: statuses });
  }

  private static assertTenant(snapshot: CompiledGatewaySnapshot, tenantId: string | undefined): void {
    if (tenantId === undefined || snapshot.engine.configurationIdentity().tenantId !== tenantId) {
      throw new GatewayError('Configuration', 'compiled gateway tenantId must exactly match the admitted compiled configuration');
    }
  }

}

/**
 * Each router's custom members as the reviewed engine takes them: a custom
 * model that is not serving carries its status code as the reason it is skipped.
 */
function routerForeignMembers(routers: CompiledGatewaySnapshotInput['routerCustomMembers'], statuses: readonly OperatorModelStatus[], owner: CompiledEngine | undefined): CompiledForeignMembers | undefined {
  if (routers === undefined || routers.length === 0) return undefined;
  const byKey = new Map<string, OperatorModelStatus>();
  for (const status of statuses) {
    const key = publicModelIdKey(status.publicModelId);
    if (byKey.get(key)?.status !== 'serving') byKey.set(key, status);
  }
  return {
    ...(owner === undefined ? {} : { owner }),
    routers: routers.map((router) => ({
      modelGroupId: router.modelGroupId,
      clientDialectId: router.clientDialectId,
      maxRequestNativeAttempts: router.maxRequestNativeAttempts,
      members: router.members.map(({ position, customModel }) => {
        const status = byKey.get(publicModelIdKey(customModel));
        const reason = status === undefined ? 'not_declared' : status.status === 'disabled' ? status.problem?.code ?? 'disabled' : undefined;
        return { position, publicModelId: status?.publicModelId ?? customModel, ...(reason === undefined ? {} : { unavailableReason: reason }) };
      }),
    })),
  };
}

function disabledIfUnserved(models: readonly OperatorModelStatus[], failed: boolean): readonly OperatorModelStatus[] {
  if (!failed) return models;
  return models.map((model) => model.status === 'disabled' ? model : {
    ...model,
    status: 'disabled' as const,
    problem: { code: 'operator_compile_failed' as const, message: 'the operator models could not be served on this gateway; reviewed serving is unaffected' },
  });
}

/** Keep a close that runs in the background until it settles, so a later close can wait for it. */
export function trackClose(closing: Set<Promise<void>>, close: Promise<void>): void {
  const settled: Promise<void> = close.catch(() => undefined).finally(() => closing.delete(settled));
  closing.add(settled);
}

function snapshotFor(runtime: CompiledGatewayRuntime): CompiledGatewaySnapshot {
  const snapshot = SNAPSHOTS.get(runtime);
  if (snapshot === undefined) throw new GatewayError('Configuration', 'compiled gateway runtime is unavailable');
  return snapshot;
}

export interface CompiledGatewayDeps extends CompiledGatewaySnapshotInput {
  /** Private qualification seam; receives only closed, metadata-only failure facts. */
  readonly onQualificationFailure?: (metadata: CompiledFailureMetadata) => void;
  readonly tenantId: string;
  readonly auth: CompiledGatewayAuthConfiguration;
  /** The environment used only for bearer-verifier checks, never provider credentials. */
  readonly authEnv: EnvSource;
  /** Maximum decoded request-body bytes; `0` disables this gateway-side cap. */
  readonly maxRequestBytes?: number;
  /** Owner-scoped native Responses handle records; defaults to process-local storage. */
  readonly responseContinuationStore?: ReservableResponseContinuationStore;
  /** Who owns each Gemini file uploaded through this gateway; defaults to process-local storage. */
  readonly providerFileStore?: ProviderFileStore;
  /**
   * The origin callers reach this gateway at (`TOKEDEX_PUBLIC_URL`), for the
   * upload URLs it hands out; absent means the request's own origin, which
   * behind a TLS-terminating proxy names the inner hop.
   */
  readonly publicOrigin?: string;
  readonly continuationTtlMs?: number;
  readonly now?: () => number;
  readonly observability?: GatewayObservability;
  readonly observabilityEnabled?: boolean;
  readonly traceByDefault?: boolean;
  /** Structured, metadata-only terminal request records. */
  readonly logger?: GatewayLogger;
  /** Core sinks fed metadata for every canonical call, whatever the observability switch says. */
  readonly sinks?: ReadonlyArray<Sink>;
  /**
   * The verbatim public request and the serving provider's native response
   * of every call a provider served, keyed by the gateway's response id: the
   * buffered body, or a stream's native events, recorded once the stream is
   * complete. Configuring it is what turns native capture on; the payload
   * reaches nothing else.
   */
  readonly audit?: AuditSink;
  /** Invoked once with the health tracker every admitted Engine reports to. */
  readonly onTracker?: (tracker: HealthTracker) => void;
  /** Mount prefix for embedding, e.g. `/api/ai` under a Next.js catch-all route. */
  readonly basePath?: string;
  /** See `GatewayConfig.upstreamErrorMessages`; absent means on, as there. */
  readonly upstreamErrorMessages?: boolean;
  /**
   * Diagnostic, off unless a composition turns it on: each ModelGroup
   * request's log line also carries `requestDigest` and every candidate's
   * admission (`modelGroupAdmissions`). The endpoint harness turns it on to
   * tie admissions to the requests its cells sent.
   */
  readonly modelGroupAdmissionLog?: boolean;
  /** Served on `/readyz` and `/version`; absent reports a local, unversioned build. */
  readonly release?: ReleaseIdentity;
  /** Required state-backend probes supplied by the host composition. */
  readonly readiness?: StatusRouteDeps['readiness'];
  /**
   * User Management's access snapshot and budget and rate gate, which a
   * store-mode gateway always hands in. A gateway input like the continuation
   * stores: the same pair across every candidate, so a key mutation swaps what
   * the next request reads without a rebuild, and buckets and in-flight counts
   * survive every candidate. Absent means off, and no response changes.
   */
  readonly userManagement?: GatewayUserManagement;
}

export interface CompiledGatewayApp {
  readonly app: Hono;
  readonly runtime: CompiledGatewayRuntime;
}

function authConfig(config: CompiledGatewayAuthConfiguration) {
  // Authentication receives only gateway authentication settings.
  return {
    server: config.server,
    ...(config.virtualKeys === undefined ? {} : { virtualKeys: config.virtualKeys }),
  } as const;
}

// An inference key owns its continuations as `virtual:<keyId>`, like a
// virtual key, so they survive a rotation.
function ownerKey(auth: AccessAuthResult): string {
  return auth.kind === 'master' ? 'master' : `virtual:${auth.keyId}`;
}

function credentialScopeOf(principal: AccessAuthResult): string | undefined {
  return principal.kind === 'inference' ? principal.limitSubject.workspaceId : DEFAULT_WORKSPACE_ID;
}

/**
 * Whether the principal may use a public model id. Compiled public ids are
 * their own comparison key, so every check is literal: a virtual key's list,
 * or every one of an inference key's model layers, and none of the models
 * the organisation keeps from its workspace.
 */
function modelAuthorized(principal: AccessAuthResult, publicModelId: string): boolean {
  switch (principal.kind) {
    case 'master':
      return true;
    case 'virtual':
      return principal.allowedModels === undefined || principal.allowedModels.includes(publicModelId);
    case 'inference':
      return keyAdmitsModel(principal, publicModelId);
  }
}

/** Whether an inference key may call a public model id: every one of its model layers admits it, and its workspace does not keep it. */
export function keyAdmitsModel(key: Pick<InferenceKeyAuth, 'modelLayers' | 'deniedModels'>, publicModelId: string): boolean {
  return modelLayersAdmit(key.modelLayers, publicModelId) && !modelDenied(key.deniedModels, publicModelId);
}

/**
 * Whether the principal names a public model id itself, as an unreviewed
 * custom model requires: the master key, or a key whose scope lists the id.
 * A key allowed every model reaches reviewed models only.
 */
function namesModel(principal: AccessAuthResult, publicModelId: string): boolean {
  switch (principal.kind) {
    case 'master':
      return true;
    case 'virtual':
      return principal.allowedModels?.includes(publicModelId) === true;
    case 'inference':
      return principal.modelLayers.length > 0 && modelLayersAdmit(principal.modelLayers, publicModelId) && !modelDenied(principal.deniedModels, publicModelId);
  }
}

/**
 * The deployments an address routes to: its Group's, or its ModelGroup's
 * enabled candidates'. Fallback and capability-routed Groups are left out:
 * whether one may serve is the Engine's to judge per request.
 */
function routeDeploymentIds(route: CompiledRouteTarget): readonly string[] {
  return route.kind === 'group' ? [...route.group.deploymentIds, ...(route.alternate?.deploymentIds ?? [])] : route.candidates.filter((candidate) => candidate.enabled).flatMap((candidate) => candidate.deploymentIds);
}

/**
 * Whether every provider of the deployments given is turned off in an inference key's workspace: the
 * model is then refused there like a model its workspace is kept from. One
 * whose providers are not all off routes around the ones that are, in the
 * Engine. A custom model's provider is the one `customModelProviders` says.
 */
function providersAllDenied(principal: AccessAuthResult, disclosure: ServingDisclosure, deploymentIds: readonly string[]): boolean {
  if (principal.kind !== 'inference' || principal.deniedProviders.length === 0 || deploymentIds.length === 0) return false;
  return deploymentIds.every((deploymentId) => {
    const provider = accessProviderOf(disclosure, deploymentId);
    return provider !== undefined && providerDenied(principal.deniedProviders, provider);
  });
}

/** The credential scope and provider policy discovery reads readiness under, for one caller. */
function discoveryScope(principal: AccessAuthResult): KeyDiscoveryScope {
  return principal.kind === 'inference' ? keyDiscoveryScope(principal) : { credentialScope: DEFAULT_WORKSPACE_ID };
}

export interface KeyDiscoveryScope {
  readonly credentialScope?: string;
  readonly excludedProviders?: readonly string[];
  readonly providerConfinement?: readonly { readonly source: string; readonly providers: readonly string[] }[];
}

/**
 * What an inference key's discovery reads readiness under: its workspace's
 * credentials, the providers its workspace denies, and every provider limit
 * on it, its own included. Its calls are confined the same way (`excludedProvidersOf`).
 */
export function keyDiscoveryScope(key: Pick<InferenceKeyAuth, 'limitSubject' | 'deniedProviders' | 'providerConfinement'>): KeyDiscoveryScope {
  const credentialScope = key.limitSubject.workspaceId;
  const layers = key.providerConfinement ?? [];
  return {
    ...(credentialScope === undefined ? {} : { credentialScope }),
    ...(key.deniedProviders.length > 0 ? { excludedProviders: key.deniedProviders } : {}),
    ...(layers.length > 0 ? { providerConfinement: layers } : {}),
  };
}

/** Token rates as model details state them: USD per million tokens, decimal strings. */
function providerPriceWire(rates: { readonly input: string; readonly output: string; readonly cachedInput?: string | null; readonly cacheWrite?: string | null } | undefined): Readonly<Record<string, unknown>> | undefined {
  if (rates === undefined) return undefined;
  const { input, output, cachedInput, cacheWrite } = rates;
  return {
    currency: 'USD', per: '1M tokens', input, output,
    ...(cachedInput == null ? {} : { cached_input: cachedInput }),
    ...(cacheWrite == null ? {} : { cache_write: cacheWrite }),
  };
}

/**
 * Public model discovery checks the caller's credential scope and provider policy.
 * A scoped key sees an unreviewed model only if it names the model and admits its provider.
 */
function visibleDiscovery(snapshot: CompiledGatewaySnapshot, principal: AccessAuthResult): {
  readonly entries: readonly (GatewayGroupInventory | GatewayModelGroupInventory)[];
  readonly unreviewed: readonly GatewayGroupInventory[];
} {
  const confined = principal.kind === 'inference' && (principal.providerConfinement?.length ?? 0) > 0;
  const credentialScope = credentialScopeOf(principal);
  const scope = discoveryScope(principal);
  const entries = [...snapshot.plan.discovery(scope), ...snapshot.plan.modelGroupDiscovery(scope)]
    .filter((entry) => modelAuthorized(principal, entry.publicModelId));
  const operator = snapshot.operator;
  // The operator tier is judged by the caller's own keys too, so a key never sees a custom model it cannot call.
  // Always a context, as above: none would fall back to global readiness, which a key in no workspace must not get.
  const unreviewed = operator === undefined ? [] : [
    ...operatorPublicInventory(operator, scope, true).filter((entry) => operator.hostedModels.has(publicModelIdKey(entry.publicModelId))
      && modelAuthorized(principal, entry.publicModelId)),
    ...(confined ? [] : operator.plan.discovery(credentialScope === undefined ? {} : { credentialScope }).filter((entry) =>
      !operator.hostedModels.has(publicModelIdKey(entry.publicModelId)) && namesModel(principal, entry.publicModelId)
      && !providersAllDenied(principal, operator.disclosure, entry.deploymentIds))),
  ];
  return { entries, unreviewed };
}

/**
 * The providers the Engine is to treat as not ready for an inference key's
 * call: those off in its workspace. A custom model's provider is not the
 * `operator` its Engine knows it by, so its target was judged before
 * dispatch (`providersAllDenied`) and its Engine excludes nothing.
 */
function excludedProvidersOf(
  principal: AccessAuthResult,
  target: Pick<CompiledTarget, 'unreviewed' | 'hostedProviders'> & { readonly excludedCustomMembers?: readonly string[] },
  pin?: readonly string[],
): {
  readonly excludedProviders?: readonly string[];
  readonly excludedDeployments?: readonly string[];
  readonly providerConfinement?: readonly { readonly source: string; readonly providers: readonly string[] }[];
} {
  // A router's custom members, left out by deployment: a provider-hosted one shares its provider with reviewed members.
  const custom = target.excludedCustomMembers ?? [];
  const excludedDeployments = custom.length === 0 ? {} : { excludedDeployments: custom };
  // The request's own pin narrows after every authority's limit, never widening one.
  const requested = pin === undefined ? [] : [requestProviderLayer(pin)];
  if (principal.kind !== 'inference') {
    return {
      ...excludedDeployments,
      ...(requested.length === 0 ? {} : { providerConfinement: requested }),
    };
  }
  const denied = target.unreviewed && target.hostedProviders === undefined ? [] : principal.deniedProviders;
  const layers = [...(principal.providerConfinement ?? []), ...requested];
  return {
    ...(denied.length > 0 ? { excludedProviders: denied } : {}),
    ...excludedDeployments,
    ...(layers.length > 0 ? { providerConfinement: layers } : {}),
  };
}

const UNRESTRICTED_EXPOSURE: CompiledExposureScope = Object.freeze({ kind: 'unrestricted' });

/**
 * An inference key's exposure scope, by its layers array. A key's layers are
 * immutable snapshot data, so the scope is computed on the first request
 * that needs it and every later request with that key reuses it; a new
 * snapshot carries new layer arrays, so nothing here can go stale.
 */
const LAYERED_EXPOSURE = new WeakMap<ModelLayers, CompiledExposureScope>();

/**
 * The exposure of a key whose workspace is kept from some models, by that
 * workspace's denied list (one frozen array a workspace, shared by its keys
 * and replaced with the access snapshot), then by the key's layers array or,
 * for a key with no layers, by the routed ids of the compiled snapshot it is
 * served from, so neither a policy change nor a catalogue replacement can
 * reuse a list built before it.
 */
const DENIED_EXPOSURE = new WeakMap<DeniedModels, WeakMap<object, CompiledExposureScope>>();

/**
 * The public model ids a principal may reach, which the Engine holds
 * provider-managed fallback targets to: everything for the master key and an
 * unscoped key, otherwise the ids a virtual key lists or that every layer of
 * an inference key's scope admits. A key whose workspace is kept from some
 * models reaches every id the snapshot routes (`routed`) but those, so no
 * named fallback leads to one; like any listed scope, that also refuses a
 * fallback the provider chooses.
 */
function exposureScopeOf(principal: AccessAuthResult, routed: () => readonly string[]): CompiledExposureScope {
  if (principal.kind !== 'inference' || principal.deniedModels.length === 0) return exposureScopeWithoutDenials(principal);
  const reachable = principal.modelLayers.length === 0 ? routed() : listedExposure(principal.modelLayers);
  let byReachable = DENIED_EXPOSURE.get(principal.deniedModels);
  if (byReachable === undefined) {
    byReachable = new WeakMap();
    DENIED_EXPOSURE.set(principal.deniedModels, byReachable);
  }
  let scope = byReachable.get(reachable);
  if (scope === undefined) {
    scope = Object.freeze({ kind: 'models', publicModelIds: Object.freeze([...new Set(reachable)].filter((id) => !modelDenied(principal.deniedModels, id))) });
    byReachable.set(reachable, scope);
  }
  return scope;
}

/** The exposure scope the Engine holds a principal's fallback targets to, against the runtime's current snapshot. */
export function exposureScopeFor(runtime: CompiledGatewayRuntime, principal: AccessAuthResult): CompiledExposureScope {
  return exposureScopeOf(principal, () => routedPublicIds(snapshotFor(runtime)));
}

/** The ids every layer admits, computed once per layers array. */
function listedExposure(layers: ModelLayers): readonly string[] {
  const scope = layeredExposure(layers);
  return scope.kind === 'models' ? scope.publicModelIds : [];
}

function layeredExposure(layers: ModelLayers): CompiledExposureScope {
  let scope = LAYERED_EXPOSURE.get(layers);
  if (scope === undefined) {
    const [first = [], ...rest] = layers;
    // `modelLayersAdmit` reads each layer through its cached Set.
    const admitted = [...new Set(first)].filter((id) => modelLayersAdmit(rest, id));
    scope = Object.freeze({ kind: 'models', publicModelIds: Object.freeze(admitted) });
    LAYERED_EXPOSURE.set(layers, scope);
  }
  return scope;
}

function exposureScopeWithoutDenials(principal: AccessAuthResult): CompiledExposureScope {
  switch (principal.kind) {
    case 'master':
      return UNRESTRICTED_EXPOSURE;
    case 'virtual':
      return principal.allowedModels === undefined
        ? UNRESTRICTED_EXPOSURE
        : Object.freeze({ kind: 'models', publicModelIds: Object.freeze([...principal.allowedModels]) });
    case 'inference':
      return principal.modelLayers.length === 0 ? UNRESTRICTED_EXPOSURE : layeredExposure(principal.modelLayers);
  }
}

const ROUTED_PUBLIC_IDS = new WeakMap<CompiledGatewaySnapshot, readonly string[]>();

/**
 * Every listed public model id a snapshot routes, reviewed and custom alike,
 * once per snapshot. Whether a provider key is ready for one is left out: it
 * moves without a new snapshot (a sealed key is primed later), and the
 * Engine passes over a target that is not ready itself.
 */
function routedPublicIds(snapshot: CompiledGatewaySnapshot): readonly string[] {
  let ids = ROUTED_PUBLIC_IDS.get(snapshot);
  if (ids === undefined) {
    const routed = (entry: { readonly gatewayStatus: string; readonly listed: boolean }) => entry.gatewayStatus === 'routeable' && entry.listed;
    ids = Object.freeze([...snapshot.plan.inventory(), ...snapshot.plan.modelGroupInventory(), ...operatorPublicInventory(snapshot.operator)].filter(routed).map((entry) => entry.publicModelId));
    ROUTED_PUBLIC_IDS.set(snapshot, ids);
  }
  return ids;
}

const OPERATOR_INVENTORY_REFUSED = Object.freeze({ status: 403 as const, code: 'permission_denied', message: OPERATOR_INVENTORY_REFUSAL } satisfies CompiledPublicError);

function openAiError(error: CompiledPublicError): unknown {
  return compiledOpenAiErrorBody(error);
}

function compiledStreamAuthenticationError(event: { readonly event?: { readonly type?: unknown; readonly error?: { readonly code?: unknown }; readonly response?: { readonly error?: { readonly code?: unknown } | null } } }): CompiledPublicError | undefined {
  const code = event.event?.type === 'error' ? event.event.error?.code : event.event?.type === 'response.failed' ? event.event.response?.error?.code : undefined;
  if (code !== 'authentication_error' && code !== 'permission_error' && code !== 'invalid_api_key' && code !== 'insufficient_permissions' && code !== 'Authentication' && code !== 'PermissionDenied') return undefined;
  return { status: 502, code: 'provider_configuration_error', message: 'upstream provider credentials are not accepted' };
}

function enforceBodyLimit(header: string | undefined, maximum: number): void {
  if (maximum <= 0 || header === undefined) return;
  const declared = Number(header);
  if (Number.isFinite(declared) && declared > maximum) throw new RequestBodyTooLargeError(maximum);
}

function addressFor(tenantId: string, binding: DialectBinding, model: string) {
  return {
    tenantId,
    clientDialectId: binding.clientDialectId,
    publicModelId: model,
  } as const;
}

interface CompiledTarget {
  readonly engine: CompiledEngine;
  readonly address: ReturnType<typeof addressFor>;
  readonly route: CompiledRouteTarget;
  readonly unreviewed: boolean;
  /**
   * The catalogue provider a provider-hosted custom model is served under.
   * Its Engine knows that provider, so a pin or a key's provider limit is
   * judged there, as for a reviewed model.
   */
  readonly hostedProviders?: readonly string[];
  readonly disclosure: ServingDisclosure;
  /** A router's custom members that may serve, by their custom model public ids. */
  readonly customMembers: readonly string[];
}

/**
 * The Engine serving an address. Reviewed serving answers first; a native
 * address it does not serve may be an operator-declared model, which a
 * key reaches only by naming it and a looping request never reaches.
 */
function targetFor(
  snapshot: CompiledGatewaySnapshot,
  address: ReturnType<typeof addressFor>,
  ingress: { readonly semanticOperationId: string; readonly nativeOperationId: string } | undefined,
  principal: AccessAuthResult,
  headers: Headers,
): CompiledTarget {
  const route = routeTarget(snapshot.plan, address, ingress);
  if (route !== undefined) {
    const routerDisclosure = route.kind === 'model-group' ? snapshot.routerDisclosure : undefined;
    const customMembers = route.kind === 'model-group' && routerDisclosure !== undefined
      ? (route.modelGroup.foreignMembers ?? []).filter((member) => member.available).map((member) => member.publicModelId) : [];
    return { engine: snapshot.engine, address, route, unreviewed: false, disclosure: routerDisclosure === undefined || customMembers.length === 0 ? snapshot.disclosure : routerDisclosure, customMembers };
  }
  const operatorAddress = { ...address, tenantId: OPERATOR_TENANT_ID };
  const operator = snapshot.operator;
  const operatorRoute = operator === undefined ? undefined : routeTarget(operator.plan, operatorAddress, ingress);
  if (operator === undefined || operatorRoute === undefined) throw new CompiledInputError('ModelNotAvailable');
  const hostedProviders = [...new Set(routeDeploymentIds(operatorRoute).flatMap((id) => operator.hostedProviders.get(id) ?? []))];
  // A model on a server URL is reached only by a key that names it; one on a
  // catalogue provider by any key its model scope admits, as a reviewed model is.
  if (!(hostedProviders.length === 0 ? namesModel : modelAuthorized)(principal, address.publicModelId)) {
    throw new GatewayError('Forbidden', 'API key is not authorized for this model');
  }
  if (!admitsOperatorHop(inboundHops(headers))) {
    throw new GatewayError('BadRequest', 'request has crossed too many gateways to reach a custom model');
  }
  return { engine: operator.engine, address: operatorAddress, route: operatorRoute, unreviewed: true,
    ...(hostedProviders.length === 0 ? {} : { hostedProviders }), disclosure: operator.disclosure, customMembers: [] };
}

/**
 * Whether a router's custom members may serve this request: by the rules
 * that reach a custom model directly. Where one fails the members are
 * skipped, with the reason in the router's explanation, and the router still
 * serves its catalogue members.
 */
function customMembersAdmitted(
  snapshot: CompiledGatewaySnapshot,
  routed: CompiledTarget,
  principal: AccessAuthResult,
  headers: Headers,
  request: { readonly conversation?: unknown },
): boolean {
  const operator = snapshot.operator;
  if (operator === undefined || routed.customMembers.length === 0) return false;
  // As when called directly: a provider-hosted member by the key's model scope, a server-URL one only by name.
  if (!routed.customMembers.every((publicModelId) => (operator.hostedModels.has(publicModelIdKey(publicModelId)) ? modelAuthorized : namesModel)(principal, publicModelId))) return false;
  if (!admitsOperatorHop(inboundHops(headers))) return false;
  const clientDialectId = routed.address.clientDialectId;
  if (clientDialectId === 'openai.responses' && request.conversation !== undefined) return false;
  const serverMembers = routed.customMembers.filter((publicModelId) => !operator.hostedModels.has(publicModelIdKey(publicModelId)));
  if (clientDialectId === 'anthropic.messages' && serverMembers.length > 0) {
    if (headers.has('anthropic-beta')) return false;
    const version = headers.get('anthropic-version');
    if (version !== null && serverMembers.some((publicModelId) => operator.messagesVersions.get(publicModelId) !== version)) return false;
  }
  return routed.customMembers.every((publicModelId) => {
    const route = routeTarget(operator.plan, { tenantId: OPERATOR_TENANT_ID, clientDialectId, publicModelId });
    return route !== undefined && !providersAllDenied(principal, operator.disclosure, routeDeploymentIds(route));
  });
}

const DISCLOSURE_HEADER = {
  provider: 'x-tokedex-provider',
  model: 'x-tokedex-model',
  deployment: 'x-tokedex-deployment',
  strategy: 'x-tokedex-strategy',
  evidence: 'x-tokedex-strategy-evidence',
} as const;

function disclosureHeaders(disclosure: ServingDisclosure, receipt: CompiledServingReceipt | undefined, metadataDigest: string | undefined): Record<string, string> {
  const served = servedDisclosure(disclosure.served, receipt, metadataDigest);
  if (served === undefined) return {};
  return {
    ...(served.strategyEvidence === undefined ? {} : { [DISCLOSURE_HEADER.evidence]: served.strategyEvidence }),
    [DISCLOSURE_HEADER.provider]: served.provider,
    [DISCLOSURE_HEADER.model]: served.model,
    ...(served.deployment === undefined ? {} : { [DISCLOSURE_HEADER.deployment]: served.deployment }),
    ...(served.strategy === undefined ? {} : { [DISCLOSURE_HEADER.strategy]: served.strategy }),
  };
}

const AUDIT_ENDPOINTS: ReadonlyMap<string, SourceRecord['endpoint']> = new Map([
  ['openai.chat-completions', 'chat_completions'],
  ['openai.responses', 'responses'],
  ['anthropic.messages', 'messages'],
  ['google.generate-content', 'generate_content'],
]);

const GOOGLE_DIALECT = 'google.generate-content';
const ANTHROPIC_DIALECT = 'anthropic.messages';

/**
 * Whether a path has the shape of a Gemini model method, `/v1/models/{model}:{method}`,
 * such as `:embedContent`; an unserved one is refused in Google's envelope, as
 * is any unserved path a Gemini client calls.
 */
function geminiMethodPath(path: string): boolean {
  const prefix = '/v1/models/';
  const colon = path.lastIndexOf(':');
  return path.startsWith(prefix) && colon > prefix.length
    && /^[A-Za-z]+$/u.test(path.slice(colon + 1))
    && decodePublicModelPath(path.slice(prefix.length, colon)) !== undefined;
}

/** The Gemini SDK sends its key only in `x-goog-api-key`; no other client does. */
function geminiClient(request: Request): boolean {
  return request.headers.get('x-goog-api-key') !== null;
}

function modelLookupId(path: string): string | undefined {
  // Shared discovery includes operator IDs beyond Gemini's URL-model grammar.
  // Decode once and match the exact ID returned in the list.
  try { return decodeURIComponent(path); } catch { return undefined; }
}

function auditEndpointFor(binding: DialectBinding): SourceRecord['endpoint'] {
  const endpoint = AUDIT_ENDPOINTS.get(binding.clientDialectId);
  if (endpoint === undefined) throw new GatewayError('Configuration', `compiled audit has no endpoint for public protocol ${binding.clientDialectId}`);
  return endpoint;
}

/** One operator row per ModelGroup, with each dialect's gateway status and candidates. */
function modelGroupInventoryView(plan: DialectRoutePlan) {
  const byId = new Map<string, GatewayModelGroupInventory[]>();
  for (const row of plan.modelGroupInventory()) byId.set(row.modelGroupId, [...(byId.get(row.modelGroupId) ?? []), row]);
  return [...byId.values()].map((dialects) => {
    const first = dialects[0]!;
    return {
      modelGroupId: first.modelGroupId,
      publicModelId: first.publicModelId,
      enabled: first.enabled,
      listed: first.listed,
      strategy: { id: first.modelGroupStrategyId, version: first.modelGroupStrategyVersion },
      maxRequestNativeAttempts: first.maxRequestNativeAttempts,
      fallbackEligibleFailureClasses: first.fallbackEligibleFailureClasses,
      clientDialects: dialects.map((row) => ({
        clientDialectId: row.clientDialectId,
        gatewayStatus: row.gatewayStatus,
        unboundCandidateGroupIds: row.unboundCandidateGroupIds,
        available: row.available,
        nativeBatch: row.nativeBatch ?? [],
        ...(row.strategyExplanation === undefined ? {} : { strategyExplanation: row.strategyExplanation }),
        readiness: row.gatewayStatus === 'routeable' ? row.readiness : { candidates: row.readiness.candidates.map((candidate) => ({ ...candidate, available: false, reason: row.gatewayStatus })) },
        ...(row.unavailableReason === undefined ? {} : { unavailableReason: row.unavailableReason }),
        ...(row.contextWindowTokens === undefined ? {} : { contextWindowTokens: row.contextWindowTokens }),
        candidates: row.candidates.map((candidate) => ({ ...candidate, available: row.readiness.candidates.find((entry) => entry.modelId === candidate.modelId && entry.groupId === candidate.groupId)?.available ?? false })),
        // Custom model members, each with why it is skipped when it is.
        ...(row.foreignMembers === undefined ? {} : { customMembers: row.foreignMembers.map(({ publicModelId, available, reason }) => ({ customModel: publicModelId, available, ...(reason === undefined ? {} : { reason }) })) }),
      })),
    };
  });
}

/** Set on a count_tokens response when the count is a local estimate, not the provider's. */
export const TOKEN_COUNT_HEADER = 'x-tokedex-token-count';

/** The bearer, or Anthropic's native x-api-key carrier, as one bearer authorization. */
function bearerOrApiKeyAuthorization(request: Request): string {
  const bearer = request.headers.get('authorization');
  const nativeKey = request.headers.get('x-api-key');
  // Headers normalizes outer HTTP whitespace. Reject empty, combined or
  // malformed supplied carriers even when the other carrier is valid.
  const bearerKey = bearer === null ? undefined : parseGatewayBearerAuthorization(bearer);
  if ((bearer !== null && bearerKey === undefined)
    || (nativeKey !== null && !isGatewayCredentialToken(nativeKey))
    || (bearerKey !== undefined && nativeKey !== null && bearerKey !== nativeKey)
    || (bearerKey === undefined && nativeKey === null)) {
    throw new GatewayError('Unauthorized', 'API key is missing or ambiguous');
  }
  return `Bearer ${nativeKey ?? bearerKey}`;
}

function authorizationFor(binding: DialectBinding, request: Request): string | undefined {
  if (binding.authentication === 'authorization-bearer-or-x-api-key') return bearerOrApiKeyAuthorization(request);
  const bearer = request.headers.get('authorization');
  const googleKey = request.headers.get('x-goog-api-key');
  if ((binding.authentication ?? 'authorization-bearer') === 'authorization-bearer') return bearer ?? undefined;
  // The native Google SDK sends exactly x-goog-api-key. A second carrier is
  // ambiguous authority, and this gateway never forwards either public key.
  if (bearer !== null || googleKey === null || !isGatewayCredentialToken(googleKey)) {
    throw new GatewayError('Unauthorized', 'Google API key is missing or ambiguous');
  }
  return `Bearer ${googleKey}`;
}

function observabilityEndpoint(binding: DialectBinding): ObservabilityBase['endpoint'] {
  if (binding.clientDialectId === 'openai.chat-completions') return 'chat_completions';
  if (binding.clientDialectId === 'openai.responses') return 'responses';
  if (binding.clientDialectId === 'anthropic.messages') return 'messages';
  return 'direct';
}


function streamFrames(values: readonly unknown[]): readonly string[] {
  const frames = values.map((value) => {
    try { return encodePublicStreamRecord(value); } catch {
      throw new GatewayError('Configuration', 'trusted compiled stream projection emitted an invalid record');
    }
  });
  return Object.freeze(frames);
}

function streamResponse(
  binding: DialectBinding,
  errors: DialectErrorEncoding | undefined,
  createStream: (signal: AbortSignal) => AsyncGenerator<CompiledProjectedStreamEvent, void, void>,
  requestSignal: AbortSignal,
  // Read at commitment: the first public frame follows route selection and
  // fidelity admission, so both are final by then.
  commitHeaders: () => Record<string, string>,
  onEvent?: (event: CompiledProjectedStreamEvent) => void | Promise<void>,
  onFailure?: (error: unknown, committed: boolean) => void,
  onCancelled?: (committed: boolean) => void,
  onCleanup?: () => void,
  onComplete?: () => void,
  requestId?: string,
  responseProjectionReport?: () => FidelityDecision | undefined,
): Promise<Response> {
  const contentType = binding.codec.stream?.contentType;
  const encodeStreamError = errors?.stream;
  if (contentType === undefined || encodeStreamError === undefined) throw new GatewayError('BadRequest', 'streaming is not installed on this gateway');
  const abort = new AbortController();
  let failed = false;
  let committed = false;
  let cleanup: () => void = () => undefined;
  const fail = (error: unknown): void => {
    if (failed) return;
    failed = true;
    onFailure?.(error, committed);
  };
  const abortFromRequest = () => {
    onCancelled?.(committed);
    abort.abort(requestSignal.reason);
  };
  if (requestSignal.aborted) abortFromRequest();
  else requestSignal.addEventListener('abort', abortFromRequest, { once: true });
  const release = (): void => requestSignal.removeEventListener('abort', abortFromRequest);
  const stream = createStream(abort.signal);
  const iterator = stream[Symbol.asyncIterator]();
  let cleaned = false;
  cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    release();
    abort.abort();
    onCleanup?.();
    // Do not await iterator cleanup: an upstream `next()` may be stalled, but
    // consumer cancellation must promptly abort the request transport.
    void iterator.return?.().catch(() => undefined);
  };
  if (requestSignal.aborted) cleanup();
  let pendingSequence = -1;
  let lastEmittedSequence = -1;
  // A provider's in-band error, once projected, is the stream's public
  // terminal. Core still throws that failure afterwards so it is accounted,
  // but framing it again would send the client a second terminal error.
  let publicErrorTerminal = false;
  const prefetch = async (): Promise<readonly string[]> => {
    try {
      for (;;) {
        const next = await iterator.next();
        if (abort.signal.aborted) throw abort.signal.reason;
        if (next.done) throw new GatewayError('ProviderInvalidResponse', 'compiled stream ended before a public frame');
        const upstreamAuthentication = compiledStreamAuthenticationError(next.value.event);
        if (upstreamAuthentication !== undefined)
          throw new GatewayError('ProviderConfiguration', upstreamAuthentication.message);
        const frames = streamFrames(next.value.publicEvents);
        await onEvent?.(next.value);
        // The session persists the turn inside `next()`, and `onEvent` may
        // await. A client abort during either is still pre-commit: never
        // manufacture a 200 response or leave the request without its
        // non-200 terminal record.
        if (abort.signal.aborted) throw abort.signal.reason;
        if (frames.length > 0) {
          if (next.value.event.event.type !== 'invocation.completed') pendingSequence = next.value.event.event.sequenceNumber;
          if (next.value.event.event.type === 'error') publicErrorTerminal = true;
          return frames;
        }
      }
    } catch (error) {
      fail(error);
      cleanup();
      throw error;
    }
  };
  return prefetch().then((first) => {
    const encoder = new TextEncoder();
    let pending = [...first];
    let terminal = false;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (cancelled) return;
        try {
          while (pending.length === 0 && !terminal) {
            const next = await iterator.next();
            if (cancelled || abort.signal.aborted) return;
            if (next.done) {
              terminal = true;
              break;
            }
            const upstreamAuthentication = compiledStreamAuthenticationError(next.value.event);
            if (upstreamAuthentication !== undefined)
              throw new GatewayError('ProviderConfiguration', upstreamAuthentication.message);
            pending = [...streamFrames(next.value.publicEvents)];
            await onEvent?.(next.value);
            if (next.value.event.event.type !== 'invocation.completed') pendingSequence = next.value.event.event.sequenceNumber;
            if (pending.length > 0 && next.value.event.event.type === 'error') publicErrorTerminal = true;
          }
          const frame = pending.shift();
          if (frame !== undefined) {
            controller.enqueue(encoder.encode(frame));
            lastEmittedSequence = pendingSequence;
            return;
          }
        } catch (error) {
          // A public frame already fixed the HTTP status. The matching native
          // binding owns its safe in-band terminal error shape.
          if (cancelled || abort.signal.aborted) return;
          fail(error);
          if (!publicErrorTerminal) {
            try {
              const report = responseProjectionReport?.();
              pending = [...encodeStreamError(compiledPublicError(error, requestId === undefined ? {} : { requestId }), { sequenceNumber: lastEmittedSequence + 1, ...(report === undefined ? {} : { responseProjectionReport: report }) })];
              if (pending.some((frame) => typeof frame !== 'string')) throw new GatewayError('Configuration', 'trusted dialect error encoder emitted a non-string frame');
              terminal = true;
              const frame = pending.shift();
              if (frame !== undefined && !cancelled) {
                controller.enqueue(encoder.encode(frame));
                return;
              }
            } catch (framingError) {
              cleanup();
              controller.error(framingError);
              return;
            }
          }
        }
        if (!cancelled) {
          cleanup();
          controller.close();
          if (!failed) onComplete?.();
        }
      },
      cancel() {
        cancelled = true;
        onCancelled?.(committed);
        cleanup();
      },
    });
    try {
      const response = new Response(body, {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Cache-Control': 'no-store',
          Connection: 'keep-alive',
          ...commitHeaders(),
        },
      });
      committed = true;
      return response;
    } catch (error) {
      cleanup();
      throw error;
    }
  });
}

/**
 * The access authority as the gateway holds it: its methods captured now, so a
 * caller-owned object cannot swap them later, and last-use noting that can
 * never fail a request.
 */
function capturedAccessAuthority(supplied: unknown): AccessAuthority {
  const current = typeof supplied === 'object' && supplied !== null ? (supplied as Partial<AccessAuthority>).current : undefined;
  if (typeof current !== 'function') throw new GatewayError('Configuration', 'compiled gateway access must implement current()');
  const usage: unknown = (supplied as Partial<AccessAuthority>).usage;
  if (usage !== undefined && (typeof usage !== 'object' || usage === null || typeof (usage as Partial<KeyUsageRecorder>).record !== 'function')) {
    throw new GatewayError('Configuration', 'compiled gateway access usage must implement record()');
  }
  const record = usage === undefined ? undefined : (usage as KeyUsageRecorder).record;
  // Captured once, like the gateway's other inputs; `authenticate` swallows a
  // recorder that throws, so a noted use never changes how a request is served.
  return Object.freeze({
    current: () => Reflect.apply(current, supplied, []) as AccessSnapshot,
    ...(record === undefined ? {} : {
      usage: Object.freeze({
        record: (keyId: string, generation: number, nowMs: number): void => {
          Reflect.apply(record, usage, [keyId, generation, nowMs]);
        },
      }),
    }),
  });
}

/** User Management as the gateway holds it: the authority, then the gate, each captured now. */
function capturedUserManagement(supplied: unknown): GatewayUserManagement | undefined {
  if (supplied === undefined) return undefined;
  if (typeof supplied !== 'object' || supplied === null) throw new GatewayError('Configuration', 'compiled gateway userManagement must carry access and limits');
  const { access, limits } = supplied as Partial<GatewayUserManagement>;
  return Object.freeze({ access: capturedAccessAuthority(access), limits: capturedLimitsGate(limits) });
}

/** The limits gate as the gateway holds it: its methods captured now, like the access authority's. */
function capturedLimitsGate(supplied: unknown): LimitsGate {
  const gate = supplied as Partial<LimitsGate> | null;
  if (typeof gate !== 'object' || gate === null || typeof gate.admit !== 'function' || typeof gate.selfView !== 'function' || typeof gate.estimateInputTokens !== 'function' || typeof gate.priceSnapshot !== 'function' || typeof gate.pricerFor !== 'function') {
    throw new GatewayError('Configuration', 'compiled gateway limits must implement admit, selfView, estimateInputTokens, priceSnapshot and pricerFor');
  }
  const { admit, selfView, estimateInputTokens, priceSnapshot, pricerFor } = gate as LimitsGate;
  return Object.freeze({
    admit: (auth: Parameters<LimitsGate['admit']>[0], options: Parameters<LimitsGate['admit']>[1]) => Reflect.apply(admit, supplied, [auth, options]) as Admission,
    selfView: (auth: Parameters<LimitsGate['selfView']>[0]) => Reflect.apply(selfView, supplied, [auth]) as ReturnType<LimitsGate['selfView']>,
    estimateInputTokens: (bodyBytes: number) => Reflect.apply(estimateInputTokens, supplied, [bodyBytes]) as number,
    priceSnapshot: (sources: Parameters<LimitsGate['priceSnapshot']>[0]) => Reflect.apply(priceSnapshot, supplied, [sources]) as ReturnType<LimitsGate['priceSnapshot']>,
    pricerFor: (prices: Parameters<LimitsGate['pricerFor']>[0]) => Reflect.apply(pricerFor, supplied, [prices]) as ReturnType<LimitsGate['pricerFor']>,
  });
}

function snapshotGatewayInputs(deps: CompiledGatewayDeps): GatewayInputsSnapshot {
  validateAuthConfiguration(deps.auth);
  const server = Object.freeze({
    port: deps.auth.server.port,
    masterKeyVerifier: deps.auth.server.masterKeyVerifier,
    ...(deps.auth.server.observability === undefined ? {} : { observability: Object.freeze({ ...deps.auth.server.observability }) }),
  });
  const virtualKeys = deps.auth.virtualKeys?.map((key) => Object.freeze({
    ...(key.keyId === undefined ? {} : { keyId: key.keyId }),
    ...(key.verifier === undefined ? {} : { verifier: key.verifier }),
    ...(key.allowedModels === undefined ? {} : { allowedModels: Object.freeze([...key.allowedModels]) }),
  }));
  // Authentication uses only these verifier-root controls. Do not enumerate a
  // gateway's broader environment: it may expose provider credentials through
  // getters, and compiled admission must precede any provider secret access.
  const verifierRoot = deps.authEnv[VERIFIER_ROOT_ENV];
  const verifierRootDir = deps.authEnv[VERIFIER_ROOT_DIR_ENV];
  const authEnv = Object.freeze({
    ...(verifierRoot === undefined ? {} : { [VERIFIER_ROOT_ENV]: verifierRoot }),
    ...(verifierRootDir === undefined ? {} : { [VERIFIER_ROOT_DIR_ENV]: verifierRootDir }),
  });
  const suppliedMaxRequestBytes: unknown = deps.maxRequestBytes;
  const maxRequestBytes = suppliedMaxRequestBytes === undefined ? DEFAULT_MAX_REQUEST_BYTES : suppliedMaxRequestBytes;
  if (typeof maxRequestBytes !== 'number' || !Number.isSafeInteger(maxRequestBytes) || maxRequestBytes < 0) {
    throw new GatewayError('Configuration', 'compiled gateway maxRequestBytes must be a nonnegative safe integer');
  }
  const suppliedNow: unknown = deps.now ?? Date.now;
  if (typeof suppliedNow !== 'function') throw new GatewayError('Configuration', 'compiled gateway clock must be a function');
  const now = (): number => {
    const value = Reflect.apply(suppliedNow, undefined, []) as unknown;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new GatewayError('Configuration', 'compiled gateway clock must return a nonnegative safe integer');
    }
    return value;
  };
  const suppliedContinuationTtlMs: unknown = deps.continuationTtlMs ?? DEFAULT_CONTINUATION_TTL_MS;
  if (typeof suppliedContinuationTtlMs !== 'number' || !Number.isSafeInteger(suppliedContinuationTtlMs) || suppliedContinuationTtlMs <= 0) {
    throw new GatewayError('Configuration', 'compiled gateway continuationTtlMs must be a positive safe integer');
  }
  const observabilityEnabled = deps.observabilityEnabled !== false;
  const sinks: unknown = deps.sinks ?? [];
  if (!Array.isArray(sinks)) throw new GatewayError('Configuration', 'compiled gateway sinks must be an array');
  const audit: unknown = deps.audit;
  if (audit !== undefined && typeof audit !== 'function') throw new GatewayError('Configuration', 'compiled gateway audit must be a function');
  const basePath: unknown = deps.basePath;
  if (basePath !== undefined && (typeof basePath !== 'string' || !/^(\/[^/?#]+)+$/u.test(basePath))) {
    throw new GatewayError('Configuration', 'compiled gateway basePath must be an absolute path with no trailing slash, such as /api/ai');
  }
  const logger = deps.logger ?? defaultLogger;
  if (typeof logger !== 'function') throw new GatewayError('Configuration', 'compiled gateway logger must be a function');
  const userManagement = capturedUserManagement(deps.userManagement);
  now();
  const responseContinuations: unknown = deps.responseContinuationStore ?? createInMemoryResponseContinuationStore({ now });
  if (typeof responseContinuations !== 'object' || responseContinuations === null) {
    throw new GatewayError('Configuration', 'compiled gateway responseContinuationStore must implement get and put');
  }
  const get = (responseContinuations as ReservableResponseContinuationStore).get;
  const put = (responseContinuations as ReservableResponseContinuationStore).put;
  const reserveWrite = (responseContinuations as ReservableResponseContinuationStore).reserveWrite;
  if (typeof get !== 'function' || typeof put !== 'function' || typeof reserveWrite !== 'function') {
    throw new GatewayError('Configuration', 'compiled gateway responseContinuationStore must implement get, put, and reserveWrite');
  }
  const toolGet = (responseContinuations as Partial<PublicToolReplayStore>).getPublicToolTurn;
  const toolReserve = (responseContinuations as Partial<PublicToolReplayStore>).reservePublicToolTurn;
  const publicToolReplayStore: PublicToolReplayStore | undefined = typeof toolGet === 'function' && typeof toolReserve === 'function' ? Object.freeze({
    getPublicToolTurn: (id: string, owner: string) => Reflect.apply(toolGet, responseContinuations, [id, owner]) as ReturnType<PublicToolReplayStore['getPublicToolTurn']>,
    reservePublicToolTurn: async (request: Parameters<PublicToolReplayStore['reservePublicToolTurn']>[0]) => {
      const candidate = await Reflect.apply(toolReserve, responseContinuations, [request]) as Awaited<ReturnType<PublicToolReplayStore['reservePublicToolTurn']>>;
      if (typeof candidate !== 'object' || candidate === null || typeof candidate.commit !== 'function' || typeof candidate.release !== 'function') {
        throw new ResponseContinuationStoreUnavailableError(new TypeError('Public tool continuation reservation is invalid.'));
      }
      const commit = candidate.commit;
      const release = candidate.release;
      return Object.freeze({
        commit: (record: Parameters<typeof commit>[0]) => Reflect.apply(commit, candidate, [record]) as Promise<void>,
        release: () => Reflect.apply(release, candidate, []) as Promise<void>,
      });
    },
  }) : undefined;
  return Object.freeze({
    tenantId: deps.tenantId,
    auth: Object.freeze({ server, ...(virtualKeys === undefined ? {} : { virtualKeys: Object.freeze(virtualKeys) }) }),
    authEnv,
    maxRequestBytes,
    ...(publicToolReplayStore === undefined ? {} : { publicToolReplayStore }),
    responseContinuations: Object.freeze({
      get: (responseId: string, owner: string) => Reflect.apply(get, responseContinuations, [responseId, owner]) as Promise<StoredResponseContinuation | undefined>,
      put: (record: StoredResponseContinuation) => Reflect.apply(put, responseContinuations, [record]) as Promise<void>,
      reserveWrite: async (request: Parameters<ReservableResponseContinuationStore['reserveWrite']>[0]) => {
        const candidate = await Reflect.apply(reserveWrite, responseContinuations, [request]) as unknown;
        if (typeof candidate !== 'object' || candidate === null) throw new ResponseContinuationStoreUnavailableError(new TypeError('Response continuation reservation is invalid.'));
        const commit = (candidate as ResponseContinuationWriteReservation).commit;
        const release = (candidate as ResponseContinuationWriteReservation).release;
        if (typeof commit !== 'function' || typeof release !== 'function') throw new ResponseContinuationStoreUnavailableError(new TypeError('Response continuation reservation is invalid.'));
        // Capture adapter methods now. A caller-owned reservation object cannot
        // swap its commit/release behavior after pre-egress admission.
        return Object.freeze({
          commit: (record: StoredResponseContinuation) => Reflect.apply(commit, candidate, [record]) as Promise<void>,
          release: () => Reflect.apply(release, candidate, []) as Promise<void>,
        });
      },
    }),
    now,
    continuationTtlMs: suppliedContinuationTtlMs,
    ...(deps.observability === undefined ? {} : { observability: deps.observability }),
    observabilityEnabled,
    traceByDefault: observabilityEnabled && (deps.traceByDefault ?? true),
    sinks: Object.freeze([...sinks as readonly Sink[]]),
    ...(audit === undefined ? {} : { audit: audit as AuditSink }),
    ...(basePath === undefined ? {} : { basePath }),
    logger,
    upstreamErrorMessages: deps.upstreamErrorMessages !== false,
    modelGroupAdmissionLog: deps.modelGroupAdmissionLog === true,
    release: Object.freeze({ ...(deps.release ?? releaseIdentity({})) }),
    ...(deps.readiness === undefined ? {} : { readiness: deps.readiness }),
    ...(userManagement === undefined ? {} : { userManagement }),
  });
}

/**
 * What ModelGroup admission reads of a request, hashed: its method, path,
 * the fidelity policy its header named and the body bytes parsed, each part
 * ended by a newline. The endpoint harness's proxy hashes the same parts.
 */
function admissionRequestDigest(method: string, path: string, policy: string | undefined, body: Uint8Array): string {
  return createHash('sha256').update(`${method}\n${path}\n${policy ?? ''}\n`).update(body).digest('hex');
}

function safeLog(logger: GatewayLogger, entry: RequestLogEntry): void {
  try { logger(entry); } catch { /* logging never changes gateway execution */ }
}

function compiledRouteLabel(binding: DialectBinding): string {
  // A route template can contain a caller-selected native model segment, so
  // structured logs use only the installed binding identity, never req.path.
  return `compiled:${binding.clientDialectId}`;
}

// `cause` is the failure behind `error`: its upstream provider body, if any,
// reaches the operator log while the public vocabulary stays closed.
// Gemini is served only at /v1. A /v1beta request is answered in Google's
// envelope with the setting to change, when this gateway serves Gemini at all.
function geminiV1betaRefusal(errors: ReadonlyMap<string, DialectErrorEncoding>, path: string): { readonly error: CompiledPublicError; readonly body: unknown } | undefined {
  const google = path.startsWith('/v1beta/') ? errors.get('google.generate-content') : undefined;
  if (google?.encode === undefined) return undefined;
  const error = compiledPublicError(new PublicError('not_found', GOOGLE_V1BETA_REFUSAL));
  return { error, body: google.encode(error) };
}

function compiledLogError(error: CompiledPublicError, cause?: unknown): RequestLogError {
  const upstream = compiledUpstreamErrorBody(cause);
  return {
    kind: 'CompiledGateway',
    subkind: String(error.status),
    code: error.code,
    message: error.message,
    ...(upstream === undefined ? {} : { upstream }),
    ...(error.status === 500 && cause !== undefined ? compiledErrorCause(cause) : {}),
  };
}

const cancelledLogError: RequestLogError = Object.freeze({
  kind: 'Network',
  subkind: 'Abort',
  code: 'client_cancelled',
  message: 'client cancelled request',
});

/**
 * Compiled HTTP gateway. Routes are named by trusted DialectBindings.
 *
 * Supplying `sinks` leaves the default request
 * logger on; pass a no-op `logger` to silence it.
 */
export function createCompiledGatewayApp(deps: CompiledGatewayDeps): CompiledGatewayApp {
  const inputs = snapshotGatewayInputs(deps);
  const qualificationFailure = (error: unknown, status: number, requestId: string) => {
    try { deps.onQualificationFailure?.(compiledFailureMetadata(error, status, requestId)); } catch { /* diagnostics never change execution */ }
  };
  if (inputs.audit !== undefined) for (const binding of deps.bindings) auditEndpointFor(binding);
  // Routing reads health in every composition, as the SDK's Router does: a
  // provider key pool passes over a key that just failed, earlier in the same
  // request included.
  const { health: supplied, now } = deps.compiled.ports;
  const health = supplied ?? createHealthTracker(now === undefined ? {} : { now });
  const runtime = new CompiledGatewayRuntime(deps, inputs.tenantId, health, inputs.audit !== undefined, inputs.continuationTtlMs);
  deps.onTracker?.(health);
  const app = inputs.basePath === undefined ? new Hono() : new Hono().basePath(inputs.basePath);
  const auth = authConfig(inputs.auth);
  // While user management is on, `/v1` authenticates inference keys against
  // the access snapshot rather than the master key and `auth.virtualKeys`.
  // Budgets and rate limits are judged through the gate beside it.
  const access: InferenceAuthContext | undefined = inputs.userManagement === undefined ? undefined : Object.freeze({ authority: inputs.userManagement.access, now: inputs.now });
  const limits = inputs.userManagement?.limits;
  const providerFiles = deps.providerFileStore ?? createInMemoryProviderFileStore({ now: inputs.now });
  const publicOrigin = deps.publicOrigin === undefined ? undefined : new URL(deps.publicOrigin).origin;

  // One id per request, minted here and never taken from the caller: a
  // client-chosen id would collide in the spend ledger. The log line, the
  // refusal row, the Engine's lifecycle events and every spend settlement
  // carry it, and every response returns it.
  const requestIds = new WeakMap<Context, string>();
  const requestIdOf = (context: Context): string => {
    let requestId = requestIds.get(context);
    if (requestId === undefined) requestIds.set(context, requestId = crypto.randomUUID());
    return requestId;
  };
  // The ids go into the headers a response is built from, never onto the
  // finished response: the Node server's own Response keeps an in-place edit
  // only until something rebuilds it, as a parent app's middleware or Hono's
  // answer to HEAD does. Responses Hono builds start from these prepared
  // headers; the two the handler builds itself carry them in `routeHeaders`.
  app.use('*', async (context, next) => {
    for (const name of REQUEST_ID_HEADERS) context.header(name, requestIdOf(context));
    await next();
  });
  // A path outside `basePath` reaches no middleware, only this.
  app.notFound((context) => {
    for (const name of REQUEST_ID_HEADERS) context.header(name, requestIdOf(context));
    return context.text('404 Not Found', 404);
  });

  // Google's Files API, for the Gemini SDK's `files.upload`, `list`, `get` and
  // `delete`, under this gateway's own Google key. `/v1/files` is OpenAI's
  // path too, so only a request carrying `x-goog-api-key` is Google's. Each
  // key sees only the files it uploaded, within its own ceilings; the bytes
  // pass straight through to Google. The SDK starts an upload at
  // `/upload/v1beta/files` whatever version it is set to, the one `v1beta`
  // path this gateway serves.
  app.on(['GET', 'POST', 'DELETE'], [GEMINI_UPLOAD_PATH, '/v1/files', '/v1/files/*'], async (context, next) => {
    if (!geminiClient(context.req.raw)) return next();
    const url = new URL(context.req.url);
    const path = inputs.basePath === undefined ? url.pathname : url.pathname.slice(inputs.basePath.length);
    const requestId = requestIdOf(context);
    const startedAt = inputs.now();
    const snapshot = snapshotFor(runtime);
    let routeLabel = 'compiled:gemini-files';
    let loggedError: RequestLogError | undefined;
    let admission: Admission | undefined;
    let response: Response;
    try {
      const route = matchGeminiFilesRoute(context.req.method, url, path);
      if (route === undefined) return next();
      routeLabel = `compiled:gemini-files:${route.kind}`;
      const binding = snapshot.plan.bindings().find((installed) => installed.clientDialectId === GOOGLE_DIALECT);
      if (binding === undefined) throw new GatewayError('NotFound', 'route is not installed on this gateway');
      const principal = authenticate(authorizationFor(binding, context.req.raw), auth, inputs.authEnv, access);
      if (limits !== undefined && principal.kind === 'inference') {
        admission = limits.admit(principal, { requestId, spendsNothing: true, prices: limits.priceSnapshot({ deploymentPrices: snapshot.deploymentPrices, catalogue: snapshot.prices }) });
      }
      const credentialScope = credentialScopeOf(principal);
      response = await serveGeminiFiles(route, context.req.raw, {
        store: providerFiles,
        ownerKey: ownerKey(principal),
        account: () => snapshot.engine.providerFileAccount({
          exposureScope: exposureScopeOf(principal, () => routedPublicIds(snapshot)),
          ...excludedProvidersOf(principal, { unreviewed: false }),
          ...(credentialScope === undefined ? {} : { credentialScope }),
          signal: context.req.raw.signal,
        }),
        uploadUrl: (uploadId) => {
          const upload = new URL(url.pathname, publicOrigin ?? url.origin);
          upload.searchParams.set('upload_id', uploadId);
          return upload.href;
        },
        maxChunkBytes: inputs.maxRequestBytes === 0 ? MAX_BUFFERED_STREAM_BYTES : inputs.maxRequestBytes,
        now: inputs.now,
        signal: context.req.raw.signal,
      });
    } catch (error) {
      const publicError = compiledPublicError(error, { requestId });
      loggedError = compiledLogError(publicError, error);
      response = context.json(snapshot.errors.get(GOOGLE_DIALECT)?.encode?.(publicError) ?? compiledGoogleErrorBody(publicError), publicError.status as never);
    } finally {
      admission?.finish();
    }
    response.headers.set('cache-control', 'no-store');
    for (const name of REQUEST_ID_HEADERS) response.headers.set(name, requestId);
    safeLog(inputs.logger, {
      id: requestId, route: routeLabel, model: '', stream: false,
      status: response.status, latencyMs: Math.max(inputs.now() - startedAt, 0),
      ...(loggedError === undefined ? {} : { error: loggedError }),
    });
    return response;
  });

  app.on(['GET', 'POST'], ['/v1/batches', '/v1/batches/:id', '/v1/batches/:id/cancel', '/v1/batches/:id/results'], async (context, next) => {
    const url = new URL(context.req.url);
    const path = inputs.basePath === undefined ? url.pathname : url.pathname.slice(inputs.basePath.length);
    const route = matchHttpBatchRoute(context.req.method, path);
    if (route === undefined) return next();
    const requestId = requestIdOf(context);
    const startedAt = inputs.now();
    let response: Response;
    let loggedError: RequestLogError | undefined;
    let principal: AccessAuthResult | undefined;
    let identity: CompiledBatchDispatch | undefined;
    let refusal: unknown;
    try {
      principal = authenticate(context.req.header('authorization'), auth, inputs.authEnv, access);
      // Async jobs cannot settle into the synchronous inference budget gate.
      if (principal.kind === 'inference') throw new GatewayError('Forbidden', 'Batch is unavailable for managed inference keys');
      let body: unknown;
      let providerFileAccount: string | undefined;
      const snapshot = snapshotFor(runtime);
      const exposureScope = exposureScopeOf(principal, () => routedPublicIds(snapshot));
      // Only creation routes: reopening a job follows its receipt.
      const batchPin = route.kind === 'create' ? providerPinFromHeader(context.req.header(PROVIDER_PIN_HEADER)) : undefined;
      const batchOrder = route.kind === 'create' ? providerOrderFromHeader(context.req.header(PROVIDER_ORDER_HEADER)) : undefined;
      if (route.kind === 'create') {
        let read: Awaited<ReturnType<typeof readJsonBody>>;
        try {
          read = await readJsonBody(context.req.raw, inputs.maxRequestBytes, parseBatchJson);
        } catch (error) {
          throw new CompiledInputError(error instanceof SyntaxError ? 'InvalidJson' : 'InvalidBody');
        }
        if (read === undefined) throw new RequestBodyTooLargeError(inputs.maxRequestBytes);
        body = read.value;
        // A Gemini item may name only a file this key uploaded here, as a prompt may.
        providerFileAccount = await assertOwnedProviderFiles(nativeProviderFileUris(body), () => providerFiles, ownerKey(principal),
          () => snapshot.engine.providerFileAccount({ exposureScope, credentialScope: DEFAULT_WORKSPACE_ID, signal: context.req.raw.signal }));
      }
      response = await serveHttpBatch({
        route, body, file: url.searchParams.get('file'), engine: snapshot.engine,
        tenantId: inputs.tenantId, ownerKey: ownerKey(principal), exposureScope,
        ...(providerFileAccount === undefined ? {} : { providerFileAccount }),
        credentialScope: DEFAULT_WORKSPACE_ID,
        ...(batchPin === undefined ? {} : { providerConfinement: [requestProviderLayer(batchPin)] }),
        ...(batchOrder === undefined ? {} : { providerOrder: batchOrder }),
        receiptSecret: verifierRoot(inputs.authEnv), signal: context.req.raw.signal, now: inputs.now,
        onBatchDispatch: (selected) => { identity = selected; },
        onFailure: (failure) => {
          const message = failure.stage === 'provider_http'
            ? `Native Batch provider returned HTTP ${failure.providerStatus}`
            : failure.stage === 'transport'
              ? 'Native Batch transport failed'
              : 'Native Batch request failed';
          loggedError = { kind: 'CompiledBatch', subkind: failure.stage, code: 'batch_provider_error', message,
            ...(failure.stage === 'provider_http' ? { batchDiagnostic: failure.diagnostic } : {}),
          };
        },
      });
    } catch (error) {
      refusal = error;
      const publicError = compiledPublicError(error, { requestId });
      loggedError = compiledLogError(publicError, error);
      response = context.json(openAiError(publicError), publicError.status as never);
    }
    response.headers.set('cache-control', 'no-store');
    for (const name of REQUEST_ID_HEADERS) response.headers.set(name, requestId);
    safeLog(inputs.logger, {
      id: requestId, route: `compiled:batch:${route.kind}`, model: identity?.publicModelId ?? '', stream: false,
      ...(identity === undefined ? {} : { provider: identity.providerId, deploymentId: identity.deploymentId }),
      status: response.status, latencyMs: Math.max(inputs.now() - startedAt, 0),
      ...(loggedError === undefined ? {} : { error: loggedError }),
    });
    if (inputs.observability !== undefined && inputs.observabilityEnabled) {
      try {
        const callerContext = await observabilityContextForRequest(
          context.req, inputs.auth, inputs.authEnv, 'direct', inputs.traceByDefault, inputs.observabilityEnabled,
          principal === undefined ? '' : context.req.header('authorization'),
          access === undefined ? undefined : { kind: 'access', key: attributedKeyOf(principal) ?? refusedKeyOf(refusal) },
        );
        const observationContext = principal === undefined ? withoutCallerChoices(callerContext, inputs.traceByDefault) : callerContext;
        if (observationContext.traceEnabled !== false) {
          const pending = inputs.observability.recordBatchRequestOutcome?.({ ...observationContext, captureText: false }, {
            kind: 'batch_request_outcome', requestId, trajectoryId: observationContext.trajectoryId ?? requestId,
            ...sessionFields(observationContext.session), ...observationContext.attribution,
            operation: route.kind, startedAt: new Date(startedAt).toISOString(), responseStartedAt: new Date(inputs.now()).toISOString(),
            status: response.status, cancelled: context.req.raw.signal.aborted,
            ...(observationContext.keyHash === undefined ? {} : { keyHash: observationContext.keyHash }),
            ...(observationContext.keyLabel === undefined ? {} : { keyLabel: observationContext.keyLabel }),
            ...(identity === undefined ? {} : { model: identity.publicModelId, provider: identity.providerId, deploymentId: identity.deploymentId }),
          });
          if (pending !== undefined) void Promise.resolve(pending).catch(() => undefined);
        }
      } catch { /* observation never changes the response or consumes result bytes */ }
    }
    return response;
  });

  // The inbound hop count stays in scope for any operator egress the request causes.
  app.on('POST', '*', (context) => withInboundHops(inboundHops(context.req.raw.headers), async () => {
      const startedAt = inputs.now();
      const requestId = requestIdOf(context);
      let logged = false;
      let unleasedToolCallsServed = false;
      let providerKey: CompiledServingKey | undefined;
      let signedCredentialOrigin: CompiledServingKey['origin'] | undefined;
      let providerKeyObserved = false;
      let providerAttemptOpen = false;
      let providerSettlementTime: (() => number) | undefined;
      const providerKeyAttempts: ProviderKeyAttemptRecord[] = [];
      const finishProviderAttempt = (outcome: ProviderKeyAttemptRecord['outcome']): void => {
        if (!providerAttemptOpen) return;
        providerAttemptOpen = false;
        providerKeyAttempts.push(Object.freeze({ attempt: providerKeyAttempts.length + 1, outcome,
          ...(providerKey === undefined ? {} : { providerKey }) }));
      };
      const attemptSnapshot = () => Object.freeze([...providerKeyAttempts]);
      let failedAttemptAudit: (() => void) | undefined;
      let auditEmitted = false;
      let logContext: Pick<RequestLogEntry, 'id' | 'route' | 'model' | 'provider' | 'stream' | 'groupId' | 'modelGroupId' | 'modelGroupRefusals' | 'modelGroupAdmissions' | 'requestDigest' | 'deploymentId' | 'fidelityDegradations' | 'fidelityIssues' | 'auditFailed' | 'trust'> = {
        id: requestId, route: 'compiled:unmatched', model: '', stream: false,
      };
      const logTerminal = (status: number, error?: RequestLogError): void => {
        if (logged) return;
        logged = true;
        finishProviderAttempt(error === undefined && status < 400 ? 'completed' : 'failed');
        safeLog(inputs.logger, {
          ...logContext,
          ...(!providerKeyObserved ? {} : { providerKeyAttempts: attemptSnapshot() }),
          status,
          latencyMs: Math.max(inputs.now() - startedAt, 0),
          ...(error === undefined ? {} : { error }),
          ...(status < 400 && error === undefined && logContext.auditFailed !== true && unleasedToolCallsServed ? { tags: ['continuation.unleased_served'] as const } : {}),
        });
      };
      let outcomeRecorded = false;
      // The key that authenticated before the request was refused. With user
      // management on it names and attributes the outcome; a key refused for
      // its own state is named by its refusal instead.
      let principal: AccessAuthResult | undefined;
      let authenticatedAuthorization: string | undefined;
      let clientRequestedModel: string | undefined;
      // The body as read, once there is one: a refusal joins the session it names too.
      let originalRequest: unknown;
      const recordGatewayOutcome = async (endpoint: ObservabilityBase['endpoint'], error: CompiledPublicError, cause?: unknown): Promise<void> => {
        if (outcomeRecorded || inputs.observability === undefined || !inputs.observabilityEnabled) return;
        outcomeRecorded = true;
        try {
          const callerContext = await observabilityContextForRequest(
            context.req,
            inputs.auth,
            inputs.authEnv,
            endpoint,
            inputs.traceByDefault,
            inputs.observabilityEnabled,
            authenticatedAuthorization,
            access === undefined ? undefined : { kind: 'access', key: attributedKeyOf(principal) ?? refusedKeyOf(cause) },
            originalRequest,
          );
          // Only a caller that authenticated names the trace its refusal joins,
          // or opts it out. A request sent without a trajectory is filed under
          // its own request id, which its response returns, so a refusal before
          // authentication must not be able to join a returned id's trace; nor
          // may a credential-guessing caller hide its refusals.
          const observationContext = principal === undefined ? withoutCallerChoices(callerContext, inputs.traceByDefault) : callerContext;
          const pending = inputs.observability.recordGatewayRequestOutcome?.(
            { ...observationContext, captureText: false },
            attributedOutcome({
              kind: 'gateway_request_outcome', requestId, trajectoryId: observationContext.trajectoryId ?? requestId, ...sessionFields(observationContext.session), endpoint,
              startedAt: new Date(startedAt).toISOString(), endedAt: new Date(inputs.now()).toISOString(),
              status: error.status, code: refusalOutcomeCode(error.code), type: 'compiled_gateway',
              ...(error.status === 500 && cause !== undefined ? compiledErrorCause(cause) : {}),
            }, observationContext.attribution),
            error.status === 404 && error.code === 'model_not_found' ? clientRequestedModel : undefined,
          );
          if (pending !== undefined) void Promise.resolve(pending).catch(() => undefined);
        } catch {
          // Observability is best-effort and must never rewrite public errors.
        }
      };
      // This one snapshot includes the exact route/codec/Engine authority;
      // replacements cannot combine a new engine with an old codec closure.
      const snapshot = snapshotFor(runtime);
      const requestUrl = new URL(context.req.url);
      // Hono matched the mount prefix; installed routes lie below it.
      if (inputs.basePath !== undefined) requestUrl.pathname = requestUrl.pathname.slice(inputs.basePath.length);
      const reviewedMatch = snapshot.plan.matchRoute('POST', requestUrl);
      const operatorMatch = reviewedMatch?.unresolvedModel?.reason === 'not_served' ? snapshot.operator?.plan.matchRoute('POST', requestUrl) : undefined;
      const matched = operatorMatch?.ingress === undefined ? reviewedMatch : operatorMatch;
      const counted = matched?.countTokens === true ? matched : undefined;
      if (matched === undefined) {
        const v1beta = geminiV1betaRefusal(snapshot.errors, requestUrl.pathname);
        const error = v1beta?.error ?? compiledPublicError(new GatewayError('NotFound', 'route is not installed on this gateway'));
        await recordGatewayOutcome('direct', error);
        logTerminal(error.status, compiledLogError(error));
        const google = v1beta === undefined && (geminiMethodPath(requestUrl.pathname) || geminiClient(context.req.raw)) ? snapshot.errors.get(GOOGLE_DIALECT) : undefined;
        return context.json(v1beta?.body ?? google?.encode?.(error) ?? openAiError(error), error.status as never);
      }
      const { binding, ingress, unresolvedModel } = matched;
      logContext = { ...logContext, route: compiledRouteLabel(binding) };
      let observation: ReturnType<typeof createCompiledRequestObservation> | undefined;
      const settlementClock = createSettlementClock(() => Math.max(inputs.now(), startedAt));
      // Times a cut stream's unseen output; cut where the settlement instant is held, before cleanup.
      const streamClock = createStreamClock();
      let admission: Admission | undefined;
      let session: CompiledServingSession | undefined;
      let decoded: DecodedCompiledRequest | undefined;
      try {
        // The prices this request is priced by, taken before anything is
        // awaited: admission, every attempt's charge and the span costs read
        // this one object, whatever is edited while the request is in flight.
        const priceSources = { deploymentPrices: snapshot.deploymentPrices, catalogue: snapshot.prices };
        const prices = limits === undefined ? takePriceSnapshot(priceSources) : limits.priceSnapshot(priceSources);
        // Authenticate before accepting a potentially expensive body. Exact
        // compiled admission remains before the Engine can resolve any
        // credential, factory, or fetch port.
        const authorization = authorizationFor(binding, context.req.raw);
        const authenticated = authenticate(authorization, auth, inputs.authEnv, access);
        principal = authenticated;
        authenticatedAuthorization = authorization;
        const credentialScope = credentialScopeOf(authenticated);
        // Budgets and rate limits, before the body is read. A count route
        // (`count_tokens`, `:countTokens`) counts toward the rate limit but
        // spends nothing, so no budget binds it.
        if (limits !== undefined && authenticated.kind === 'inference') {
          admission = limits.admit(authenticated, { requestId, ...(counted === undefined ? {} : { spendsNothing: true }), prices });
        }
        const exposureScope = exposureScopeOf(authenticated, () => routedPublicIds(snapshot));
        // A model named in the URL that no routeable Group serves is answered
        // like an unknown body model on the other dialects, after authentication.
        if (unresolvedModel !== undefined) {
          clientRequestedModel = unresolvedModel.publicModelId;
          if (!modelAuthorized(authenticated, unresolvedModel.publicModelId)) {
            throw new GatewayError('Forbidden', 'API key is not authorized for this model');
          }
          if (unresolvedModel.reason === 'ambiguous') throw new GatewayError('Configuration', 'gateway route has no unique sealed request contract');
          throw new CompiledInputError('ModelNotAvailable');
        }
        const auditEndpoint = inputs.audit === undefined ? undefined : auditEndpointFor(binding);
        enforceBodyLimit(context.req.header('content-length'), inputs.maxRequestBytes);
        let requestBytes: Uint8Array | undefined;
        const requestedFidelity = strictFidelityPolicyFromHeader(context.req.header(FIDELITY_POLICY_HEADER));
        const requestedProviders = providerPinFromHeader(context.req.header(PROVIDER_PIN_HEADER));
        const requestedOrder = providerOrderFromHeader(context.req.header(PROVIDER_ORDER_HEADER));
        let body: unknown;
        let bodyBytes = 0;
        let request;
        try {
          const read = await readJsonBody(context.req.raw, inputs.maxRequestBytes).catch((error: unknown) => {
            throw error instanceof SyntaxError ? new CompiledInputError('InvalidJson') : error;
          });
          if (read === undefined) throw new RequestBodyTooLargeError(inputs.maxRequestBytes);
          originalRequest = read.value;
          requestBytes = read.bytes;
          bodyBytes = read.bytes.byteLength;
          body = admitDefaultCompiledRouterMetadata(originalRequest);
          // Some codecs retain the native body for lossless forwarding. Decode the same model we authorize.
          if (ingress === undefined && typeof body === 'object' && body !== null && 'model' in body && typeof body.model === 'string') {
            clientRequestedModel = body.model;
            const alias = snapshot.pickerAliases.get(binding.clientDialectId)?.get(body.model);
            if (alias != null) body = { ...body, model: alias };
          }
          // A metered stream always asks its upstream for usage; the audit keeps what the caller sent.
          if (admission !== undefined && counted === undefined) body = withUpstreamUsage(body);
          decoded = decodeCompiledRequest(binding, body, ingress, context.req.raw.headers, { countTokens: counted !== undefined });
          request = decoded.request;
          originalRequest = body === originalRequest ? decoded.redactedBody : decoded.redact(originalRequest);
        } catch (error) {
          if (error instanceof GatewayError || error instanceof CompiledInputError) throw error;
          if (error instanceof CompiledRouterMetadataError) throw new CompiledInputError(error.code);
          // Strict-fidelity refusals map to a 422 naming the refused fields.
          // Decoders throw without a phase, which would read as the response's.
          if (error instanceof FidelityError) throw error.phase === 'request' ? error : new FidelityError(error.issues, 'request', { cause: error });
          // Decoder refusals are ours and name a request path, never a value
          // beyond what the caller sent; any other throw stays generic.
          if (error instanceof WireParseError || error instanceof CanonicalValidationError) throw new CompiledInputError('InvalidBody', error.message);
          throw new CompiledInputError('InvalidBody');
        }
        request = withRequestedFidelity(request, requestedFidelity);
        // A Gemini Files URI must belong to this caller and the same upstream credential.
        let fileAccount: ReturnType<CompiledEngine['providerFileAccount']> | undefined;
        const authorizeProviderFiles = (uris: readonly ProviderFileUri[]) => assertOwnedProviderFiles(uris, () => providerFiles, ownerKey(authenticated),
          () => fileAccount ??= snapshot.engine.providerFileAccount({ exposureScope, ...discoveryScope(authenticated), signal: context.req.raw.signal }));
        await authorizeProviderFiles(requestedProviderFileUris(request));
        if (request.background === true) throw new CompiledInputError('BackgroundExecution');
        if (typeof request.model !== 'string' || request.model === '') {
          throw new CompiledInputError('MissingModel');
        }
        const model = request.model;
        clientRequestedModel ??= model;
        if (!modelAuthorized(authenticated, model)) {
          throw new GatewayError('Forbidden', 'API key is not authorized for this model');
        }
        const addressed = targetFor(snapshot, addressFor(inputs.tenantId, binding, model), ingress, authenticated, context.req.raw.headers);
        const excludesCustomMembers = addressed.customMembers.length > 0 && !customMembersAdmitted(snapshot, addressed, authenticated, context.req.raw.headers, request);
        const routed = { ...addressed, excludesCustomMembers,
          ...(excludesCustomMembers ? { excludedCustomMembers: [...snapshot.operator?.disclosure.deployments.keys() ?? []] } : {}) };
        const { address, engine, route: target } = routed;
        // A model on a server URL has no reviewed upstream provider identity. Even
        // an origin that resembles a reviewed provider cannot prove confinement.
        // A provider-hosted model has one, and its Engine judges both.
        const serverUrl = routed.unreviewed && routed.hostedProviders === undefined;
        if (serverUrl && authenticated.kind === 'inference' && authenticated.providerConfinement?.[0] !== undefined) {
          throw new CompiledProviderConfinementError(authenticated.providerConfinement[0].source);
        }
        // A hosted pin can select any of the deployments on this client API.
        if (serverUrl && requestedProviders !== undefined) throw new CompiledProviderNotServedError(requestedProviders, [], 'not-serving');
        if (routed.hostedProviders !== undefined && requestedProviders !== undefined && !routed.hostedProviders.some((id) => requestedProviders.includes(id))) {
          throw new CompiledProviderNotServedError(requestedProviders, routed.hostedProviders, 'not-serving');
        }
        const savedOrder = routed.hostedProviders === undefined ? undefined
          : snapshot.operator?.providerOrders.get(operatorPublicRouteId(address.publicModelId, address.clientDialectId));
        const order = [...new Set([...(requestedOrder ?? []), ...(savedOrder ?? [])])];
        const providerOrder = serverUrl || order.length === 0 ? {} : { providerOrder: order };
        if (routed.unreviewed && binding.clientDialectId === 'openai.responses') {
          if (request.conversation !== undefined) {
            throw new CompiledInputError('InvalidBody', 'custom Responses endpoints do not support provider conversation selectors');
          }
          // serveCompiled owns local history and previous public response IDs.
          // The operator adapter still disables native upstream storage.
        }
        // A provider-hosted model answers Messages through the reviewed Messages projection, as a catalogue model does.
        if (serverUrl && binding.clientDialectId === 'anthropic.messages') {
          if (context.req.raw.headers.has('anthropic-beta')) throw new CompiledInputError('InvalidBody', 'custom Messages endpoints do not accept beta controls');
          const version = context.req.raw.headers.get('anthropic-version');
          if (version !== null && version !== snapshot.operator?.messagesVersions.get(address.publicModelId)) throw new CompiledInputError('InvalidBody', 'custom Messages endpoints require their configured API version');
        }
        // Judged on what this dialect's address routes to: another dialect of the model may be on other providers.
        // Custom members left out of this request neither serve nor are priced.
        const excludedCustom = (deploymentId: string | undefined) => routed.excludesCustomMembers && deploymentId !== undefined && snapshot.operator?.disclosure.deployments.has(deploymentId) === true;
        if (providersAllDenied(authenticated, routed.disclosure, routeDeploymentIds(target).filter((deploymentId) => !excludedCustom(deploymentId)))) {
          throw new GatewayError('Forbidden', 'API key is not authorized for this model');
        }
        // A router's custom member is unreviewed serving too, once it serves.
        const servedCustom = (receipt: CompiledServingReceipt | undefined) => routed.customMembers.length > 0 && receipt !== undefined && receipt.kind !== 'provider-managed'
          && snapshot.operator?.disclosure.deployments.has(receipt.serving.deploymentId) === true;
        const trustHeaders = (): Readonly<Record<string, string>> => routed.unreviewed || servedCustom(servingReceipt) ? { [TRUST_HEADER]: 'unreviewed' } : {};
        const readsStaticFacts = target.kind === 'model-group' && routed.disclosure.served.modelGroupStrategies.get(target.modelGroup.modelGroupId)?.staticFacts === true;
        let providerAccess = excludedProvidersOf(authenticated, routed, requestedProviders);
        if (admission !== undefined && limits !== undefined && counted === undefined) {
          // The budgets on the model the request names, now that it routes.
          admission.model(address.publicModelId);
          // A deployment on a provider off in the key's workspace is never dispatched, so it is not priced; a custom model's was judged above.
          let routePrices = candidatePrices(routed.disclosure, target)
            .filter((candidate) => !excludedCustom(candidate.key.deploymentId))
            .filter((candidate) => serverUrl || authenticated.kind !== 'inference' || (!providerDenied(authenticated.deniedProviders, candidate.key.provider) && providerAllowed(authenticated.providerConfinement, candidate.key.provider)))
            // A pinned request is priced on the providers it allows.
            .filter((candidate) => requestedProviders === undefined || requestedProviders.includes(candidate.key.provider));
          const estimate = requestEstimate(limits, originalRequest, bodyBytes);
          // A named model's entire primary Group may lack search or credentials, so the
          // engine selects an alternate transport. Keep every onward route in the check
          // and exclude any primary member we omit from execution too.
          if (admission.blocksUnknownPrice && estimate.hostedTools?.includes('web_search')
            && target.kind === 'group' && routePrices.length > 1) {
            const scope = { ...(credentialScope === undefined ? {} : { credentialScope }), ...providerAccess };
            const eligible = new Set(engine.admittingDeploymentIds(address, request, scope));
            const excluded = target.group.deploymentIds.filter((id) => !eligible.has(id));
            if (excluded.length > 0 && routePrices.some(({ key }) => key.deploymentId !== undefined && eligible.has(key.deploymentId))) {
              routePrices = routePrices.filter(({ key }) => key.deploymentId === undefined || !excluded.includes(key.deploymentId));
              providerAccess = { ...providerAccess, excludedDeployments: [...(providerAccess.excludedDeployments ?? []), ...excluded] };
            }
          }
          const fallbackPrices = binding.clientDialectId === 'anthropic.messages' ? providerFallbackPrices(originalRequest, routePrices) : [];
          admission.checkCandidates([...routePrices, ...fallbackPrices], estimate);
        }
        logContext = {
          ...logContext,
          model,
          ...(target.kind === 'group' ? { groupId: target.group.groupId } : { modelGroupId: target.modelGroup.modelGroupId }),
          ...(readsStaticFacts && snapshot.modelMetadataContentDigest !== undefined
            ? { modelMetadataRevision: snapshot.modelMetadataContentDigest }
            : {}),
          stream: request.stream === true,
          ...(routed.unreviewed ? { trust: 'unreviewed' as const } : {}),
        };
        // Disabled and stale admission reject before provider credentials.
        // The Group that serves this request, which a capability route may
        // make another than the address's.
        const resolved = engine.resolve(address, request, { ...(credentialScope === undefined ? {} : { credentialScope }), ...providerAccess });
        // A ModelGroup admits fidelity per candidate, in the Engine, so its
        // echo is the policy of the member that counted or served.
        const fidelityPolicy = resolved instanceof CompiledPublicGroup ? admittedFidelityPolicy(resolved, request.fidelity) : undefined;
        const fidelityEcho = (policy: FidelityPolicy | undefined): Readonly<Record<string, string>> => (
          policy === undefined ? {} : { [FIDELITY_POLICY_ECHO_HEADER]: policy }
        );
        // Core selects a deployment once, for the route that served: at
        // completion when buffered, at the first public event when streamed.
        // Its receipt names the deployment whose usage the call is priced by.
        let servingReceipt: CompiledServingReceipt | undefined;
        let terminalResponse: CanonicalResponse | undefined;
        const recorder = inputs.observabilityEnabled ? inputs.observability : undefined;
        if (recorder !== undefined || inputs.sinks.length > 0) {
          // A span costs what the ledger charges, limits on or off: the
          // deployment that served, priced from the request's one price
          // snapshot, and each attempt a provider fallback billed
          // at its own model on the dispatched ProviderApi.
          const dispatchedOf = (receipt: CompiledServingReceipt) => routed.disclosure.deployments.get(receipt.kind === 'provider-managed' ? receipt.dispatch.deploymentId : receipt.serving.deploymentId);
          // The deployment the attempt that served was dispatched on, as the
          // ledger reads it from the route selection: a named fallback's
          // receipt names its target's deployment instead.
          const dispatchedKey = (): PriceKey | undefined => {
            const deploymentId = servingReceipt === undefined ? undefined : observation?.dispatchedDeploymentId();
            if (deploymentId === undefined) return undefined;
            const dispatched = routed.disclosure.deployments.get(deploymentId);
            return dispatched === undefined ? undefined : { provider: dispatched.provider, providerApiId: dispatched.providerApiId, model: dispatched.model, deploymentId };
          };
          const recorded = recorder === undefined ? undefined : {
            ...await observabilityContextForRequest(context.req, inputs.auth, inputs.authEnv, observabilityEndpoint(binding), inputs.traceByDefault, inputs.observabilityEnabled, authorization, access === undefined ? undefined : { kind: 'access', key: attributedKeyOf(authenticated) }, originalRequest),
            agentName: address.publicModelId,
            providerKeyAttempts: () => providerKeyObserved ? attemptSnapshot() : [],
            pricing: {
              pricer: limits?.pricerFor(prices) ?? createPricer(prices),
              settledAt: () => providerSettlementTime?.() ?? observation?.settledAt(),
              key: (): PriceKey | undefined => {
                const dispatched = servingReceipt === undefined ? undefined : dispatchedOf(servingReceipt);
                if (servingReceipt?.kind !== 'provider-managed' || dispatched === undefined) return dispatched;
                return { provider: dispatched.provider, providerApiId: dispatched.providerApiId, model: servingReceipt.serving.model };
              },
              dispatchedKey,
              billedAttempts: () => {
                // An attempt the provider left unnamed is the dispatched model's, as the ledger reads it.
                const dispatched = dispatchedKey() ?? (servingReceipt === undefined ? undefined : dispatchedOf(servingReceipt));
                return dispatched === undefined ? undefined : providerBilledAttempts(terminalResponse, dispatched.model);
              },
              hostedCalls: () => responseHostedCalls(terminalResponse, hostedToolsEveryCall(observation?.dispatchedRequest())),
              cacheTtlSeconds: () => {
                const dispatched = observation?.dispatchedRequest();
                return dispatched === undefined ? undefined : requestedCacheTtlSeconds(dispatched);
              },
            },
          };
          const recorderSink = recorded === undefined ? undefined : recorder?.sinkFor(recorded);
          observation = createCompiledRequestObservation(
            recorderSink === undefined ? inputs.sinks : [...inputs.sinks, recorderSink],
            recorded === undefined ? undefined : recorder?.observerFor?.(recorded),
            settlementClock,
          );
        }
        const owner = ownerKey(authenticated);
        let admittedFidelity: FidelityDecision | undefined;
        let responseProjectionReport: FidelityDecision | undefined;
        const observeDecision = (decision: FidelityDecision) => {
          admittedFidelity = decision;
          responseProjectionReport = undefined;
          const { fidelityDegradations: _previous, fidelityIssues: _issues, ...rest } = logContext;
          const codes = (decision.issues ?? []).flatMap((issue) => issue.code === undefined ? [] : [issue.code]);
          logContext = {
            ...rest,
            ...(decision.degradations.length ? { fidelityDegradations: decision.degradations.map((entry) => entry.code) } : {}),
            ...(codes.length ? { fidelityIssues: codes } : {}),
          };
        };
        const observeProjection = (decision: FidelityDecision) => {
          responseProjectionReport = decision;
          logContext = { ...logContext, fidelityDegradations: decision.degradations.map((entry) => entry.code) };
        };
        // Use the caller's policy for visibility and the winning route's decision for content.
        const reportHeaders = (decision: FidelityDecision | undefined) => (
          fidelityReportWarranted(decision, request.fidelity) ? { [FIDELITY_REPORT_HEADER]: fidelityReportHeader(decision) } : {}
        );
        if (counted !== undefined) {
          const count = await engine.countTokens(address, request, {
            onFidelityDecision: observeDecision,
            onResponseProjectionReport: observeProjection,
            secrets: decoded.secrets,
            authorizeProviderFiles,
            ownerKey: owner,
            ...(credentialScope === undefined ? {} : { credentialScope }),
            exposureScope,
            ...providerAccess,
            ...providerOrder,
            signal: context.req.raw.signal,
          });
          const answer = encodeCompiledTokenCount(binding, count);
          const reports = reportHeaders(responseProjectionReport ?? admittedFidelity);
          logTerminal(200);
          admission?.finish();
          decoded.dispose();
          return context.json(answer, 200, {
            ...admission?.headers,
            ...fidelityEcho(fidelityPolicy ?? count.policy),
            ...reports,
            ...(count.estimated ? { [TOKEN_COUNT_HEADER]: 'estimated' } : {}),
          });
        }
        // The meter prices each attempt by the deployment it selected: its
        // sealed provider and upstream model, whatever the lifecycle calls it,
        // and charges one that reports no usage, when the request names no
        // maximum, the output that deployment declares it produces. A
        // provider fallback's billed attempts are each priced at their own
        // model on that provider, and one cut off before Anthropic reports
        // them is charged for every target it may have tried.
        const fallbackTargets = binding.clientDialectId === 'anthropic.messages' ? providerFallbackTargets(originalRequest) : [];
        const providerUsage = admission !== undefined && request.stream === true ? createProviderUsageChannel() : undefined;
        const rawControls = typeof originalRequest === 'object' && originalRequest !== null ? originalRequest as Record<string, unknown> : {};
        const defaultTier = request.serviceTier == null && rawControls['service_tier'] == null && rawControls['serviceTier'] == null
          && rawControls['speed'] == null && rawControls['inference_geo'] == null;
        const canUseStreamCutPolicy = admission !== undefined && request.stream === true && !routed.unreviewed && defaultTier
          && (request.candidateCount ?? 1) === 1 && routed.disclosure.streamCutPolicies.size > 0;
        const meter = admission?.observer({
          providerKey: () => providerKey,
          signedCredentialOrigin: () => signedCredentialOrigin,
          settlementClock,
          keyFor: (event) => {
            const deploymentId = event.stage === 'route-select' ? event.route.deploymentId : undefined;
            return deploymentId === undefined ? undefined : routed.disclosure.deployments.get(deploymentId);
          },
          billedAttempts: (response, dispatched) => providerBilledAttempts(response, dispatched.model),
          servedModel: (response, dispatched) => providerFallbackServedModel(response, dispatched.model, fallbackTargets),
          ...(fallbackTargets.length === 0 ? {} : { providerFallbacks: fallbackTargets }),
          outputCeiling: (deploymentId) => routed.disclosure.outputCeilings.get(deploymentId),
          ...(routed.disclosure.largestOutputCeiling === undefined ? {} : { largestOutputCeiling: routed.disclosure.largestOutputCeiling }),
          streamed: request.stream === true,
          streamClock,
          streamCutPolicyFor: (route) => {
            if (!canUseStreamCutPolicy || route.deploymentId === undefined || route.operationId === undefined) return undefined;
            const policy = routed.disclosure.streamCutPolicies.get(route.deploymentId);
            return policy?.wireModelId === route.model ? policy.operations.get(route.operationId) : undefined;
          },
          ...(providerUsage === undefined ? {} : { providerUsage }),
          reasoningEnabled: (deploymentId) => routed.disclosure.reasoning.get(deploymentId),
        });
        const traceObserver = observation?.observer;
        const meteredObserver = meter === undefined
          ? undefined
          : traceObserver === undefined
            ? meter
            : (event: Parameters<typeof meter>[0]) => {
                meter(event);
                traceObserver(event);
              };
        const observed = meteredObserver ?? traceObserver;
        let selectedEvent: Extract<RouterLifecycleEvent, { stage: 'route-select' }> | undefined;
        let submitEvent: Extract<RouterLifecycleEvent, { stage: 'pre-submit' }> | undefined;
        const observer = (event: RouterLifecycleEvent): void => {
          if (event.stage === 'route-select') selectedEvent = event;
          if (event.stage === 'pre-submit') {
            finishProviderAttempt('cancelled');
            providerKey = undefined;
            signedCredentialOrigin = undefined;
            providerAttemptOpen = true;
            submitEvent = event;
            providerSettlementTime = settlementClock(event);
          }
          if (isSettlementEvent(event)) settlementClock.settle();
          if (event.stage === 'completion') finishProviderAttempt('result' in event
            && event.result.responses.some((response) => response.status === 'failed') ? 'failed' : 'completed');
          if (event.stage === 'error') finishProviderAttempt(context.req.raw.signal.aborted ? 'cancelled' : 'failed');
          observed?.(event);
        };
        // Raw capture follows audit: without an audit sink nothing native is kept.
        let nativeBody: unknown;
        const nativeEvents: unknown[] = [];
        // The Engine bounds what it hands over; past the bound the record is marked incomplete.
        let nativeEventsTruncated = false;
        failedAttemptAudit = () => {
          if (auditEmitted || inputs.audit === undefined || auditEndpoint === undefined || !providerKeyObserved) return;
          auditEmitted = true;
          try {
            inputs.audit({ id: requestId, provider: logContext.provider ?? '', endpoint: auditEndpoint, originalRequest,
              providerKeyAttempts: attemptSnapshot(), originalResponseIncomplete: true });
          } catch (error) {
            logContext = { ...logContext, auditFailed: true };
            throw error;
          }
        };
        session = await serveCompiled({
          signal: context.req.raw.signal,
          dispose: decoded.dispose,
          sanitizeError: decoded.sanitizeError, redact: decoded.redact,
          engine,
          plan: routed.unreviewed ? snapshot.operator!.plan : snapshot.plan,
          binding,
          address,
          target,
          request,
          ownerKey: owner,
          searchReplaySecret: () => verifierRoot(inputs.authEnv),
          exposureScope,
          ...providerAccess,
          ...providerOrder,
          // Tool custody needs a keyed owner: a virtual or inference key, never
          // the shared master namespace.
          ...(authenticated.kind !== 'master' && authenticated.keyId !== undefined && inputs.publicToolReplayStore !== undefined ? {
            toolCustody: { ownerKey: owner, store: inputs.publicToolReplayStore, now: inputs.now, ttlMs: inputs.continuationTtlMs },
          } : {}),
          continuation: {
            store: inputs.responseContinuations,
            now: inputs.now,
            ttlMs: inputs.continuationTtlMs,
            reservationTtlMs: Math.min(inputs.continuationTtlMs, COMPILED_CONTINUATION_RESERVATION_TTL_MS),
          },
          context: {
            secrets: decoded.secrets,
            authorizeProviderFiles,
            ...(credentialScope === undefined ? {} : { credentialScope }),
            onProviderKeyAttempt: () => { providerKeyObserved = true; },
            onProviderKeySigned: (key: CompiledServingKey) => {
              providerKeyObserved = true;
              providerKey = Object.freeze({ id: key.id, slot: key.slot, origin: key.origin });
              signedCredentialOrigin = key.origin;
            },
            ...(canUseStreamCutPolicy ? { onCredentialSigned: (origin: CompiledServingKey['origin']) => { signedCredentialOrigin = origin; } } : {}),
            onProviderKeyRetry: (error) => {
              if (submitEvent === undefined || selectedEvent === undefined) return;
              // Core sees one provider invocation. Only the meter gets the inner
              // failed attempt and replacement; health retains its existing key reports.
              settlementClock.settle();
              meter?.({ ...submitEvent, stage: 'error', error, durationMs: 0 });
              finishProviderAttempt('failed');
              providerKey = undefined;
              signedCredentialOrigin = undefined;
              providerAttemptOpen = true;
              meter?.(selectedEvent);
              submitEvent = { ...submitEvent, at: new Date(inputs.now()).toISOString() };
              providerSettlementTime = settlementClock(submitEvent);
              meter?.(submitEvent);
            },
            onUnleasedToolCallsServed: () => { unleasedToolCallsServed = true; },
            ...(providerUsage === undefined ? {} : { observeUsage: providerUsage.report }),
            ...(inputs.audit === undefined ? {} : {
              captureRaw: (raw: unknown) => { nativeBody = decoded!.redact(raw); },
              captureRawEvent: (raw: unknown) => { nativeEvents.push(decoded!.redact(raw)); },
              onRawEventsTruncated: () => { nativeEventsTruncated = true; },
            }),
            onServingReceipt: (receipt: CompiledServingReceipt) => {
              servingReceipt = receipt;
              logContext = {
                ...logContext,
                ...(servedCustom(receipt) ? { trust: 'unreviewed' as const } : {}),
                ...(receipt.kind === 'provider-managed' ? { deploymentId: receipt.dispatch.deploymentId } : { deploymentId: receipt.serving.deploymentId, ...(receipt.serving.modelGroupId === undefined ? {} : { groupId: receipt.serving.groupId }) }),
              };
            },
            onModelGroupAdmission: (outcomes: readonly CompiledModelGroupAdmission[]) => {
              if (!outcomes.some((outcome) => outcome.admitted)) {
                logContext = { ...logContext, modelGroupRefusals: outcomes.map((outcome) => ({ groupId: outcome.groupId, code: outcome.code ?? 'refused' })) };
              }
              if (!inputs.modelGroupAdmissionLog || requestBytes === undefined) return;
              logContext = {
                ...logContext,
                requestDigest: admissionRequestDigest(context.req.method, new URL(context.req.raw.url).pathname, requestedFidelity, requestBytes),
                modelGroupAdmissions: outcomes.map((outcome) => ({
                  groupId: outcome.groupId,
                  admitted: outcome.admitted,
                  ...(outcome.admitted ? {} : { code: outcome.code ?? 'refused' }),
                })),
              };
            },
            onFidelityDecision: observeDecision,
            onResponseProjectionReport: observeProjection,
            requestIdOverride: requestId,
            ...(observer === undefined ? {} : { observer }),
          },
          refusal: compiledServingRefusalError,
        });
        const served = session;
        // The report is keyed off the requested policy, so an absent header
        // discloses only what changed upstream.
        const routeHeaders = (): Record<string, string> => {
          return {
            ...disclosureHeaders(routed.disclosure, servingReceipt, snapshot.modelMetadataContentDigest),
            // Each tried candidate reports its decision; the last is the serving member's.
            ...fidelityEcho(fidelityPolicy ?? admittedFidelity?.policy),
            ...reportHeaders(served.fidelityDecision()),
            ...(admission === undefined ? {} : admission.headers),
            ...trustHeaders(),
            ...requestIdHeaders(requestId),
          };
        };
        const audit = (responseId: string | undefined, originalResponse: unknown, incomplete = false, receipt: CompiledServingReceipt | undefined = servingReceipt): void => {
          if (inputs.audit === undefined || auditEndpoint === undefined) return;
          auditEmitted = true;
          const served = receipt === undefined || receipt.kind === 'provider-managed' ? undefined : routed.disclosure.deployments.get(receipt.serving.deploymentId);
          try {
            inputs.audit({
              id: responseId ?? logContext.id, provider: receipt?.kind === 'provider-managed' ? receipt.serving.provider : served?.provider ?? '', endpoint: auditEndpoint, originalRequest,
              ...(!providerKeyObserved ? {} : { providerKeyAttempts: attemptSnapshot() }),
              ...(originalResponse === undefined ? {} : { originalResponse }),
              ...(incomplete ? { originalResponseIncomplete: true as const } : {}),
            });
          } catch (error) {
            logContext = { ...logContext, auditFailed: true };
            throw error;
          }
        };
        if (request.stream === true) {
          let streamResponseId: string | undefined;
          // Audited once, when the native stream is complete: at its terminal
          // event, before that event's frames are sent, so a throwing sink
          // ends the stream with the dialect's in-band error. A stream that
          // ends early after commitment is audited with what arrived, and a
          // throwing sink can then only be logged.
          let streamAudited = false;
          const auditStream = (incomplete: boolean, receipt?: CompiledServingReceipt): void => {
            if (streamAudited) return;
            streamAudited = true;
            audit(streamResponseId, [...nativeEvents], incomplete || nativeEventsTruncated, receipt);
          };
          const auditAfterCommit = (incomplete: boolean): void => {
            try { auditStream(incomplete); } catch { /* `audit` flagged the log entry */ }
          };
          return await streamResponse(
            binding,
            snapshot.errors.get(binding.clientDialectId),
            (signal) => served.stream(signal, {
              beforeNativeContinuationCommit: (response, receipt) => {
                streamResponseId = response.id;
                auditStream(false, receipt);
              },
            }),
            context.req.raw.signal,
            routeHeaders,
            (packet) => {
              const lifecycle = packet.event.event;
              if (lifecycle.type === 'response.created') streamResponseId = lifecycle.response.id;
              const completed = lifecycle.type === 'response.completed' || lifecycle.type === 'response.incomplete';
              if (completed || lifecycle.type === 'response.failed' || lifecycle.type === 'invocation.completed') {
                settlementClock.settle();
                finishProviderAttempt(lifecycle.type === 'response.failed' ? 'failed' : 'completed');
                auditStream(false);
              }
              if (completed) {
                terminalResponse = lifecycle.response;
                observation?.completeResponse(lifecycle.response);
              }
              // The client receives the failure in the stream; the record says so too.
              if (lifecycle.type === 'response.failed') observation?.completeResponse(lifecycle.response);
            },
            (error, committed) => {
              settlementClock.settle();
              finishProviderAttempt('failed');
              observation?.fail(error);
              if (!committed) return;
              auditAfterCommit(true);
              qualificationFailure(error, 200, requestId);
              logTerminal(200, compiledLogError(compiledPublicError(error), error));
            },
            (committed) => {
              streamClock.cut();
              settlementClock.settle();
              finishProviderAttempt('cancelled');
              observation?.cancel();
              if (!committed) return;
              auditAfterCommit(true);
              logTerminal(200, cancelledLogError);
            },
            () => { void served.close(); admission?.finish(); },
            () => {
              auditAfterCommit(false);
              logTerminal(200);
            },
            requestId,
            () => streamFidelityReport(responseProjectionReport),
          );
        }
        const { json, publicResult, nativeResult, finalized } = await served.respond(context.req.raw.signal, {
          beforeNativeContinuationCommit: (response, receipt) => {
            if (receipt.kind === 'provider-managed') {
              try {
                const headers = new Headers({ 'x-tokedex-model': receipt.serving.model });
                if (headers.get('x-tokedex-model') !== receipt.serving.model) throw new TypeError('serving identity was normalized');
              } catch {
                throw new FidelityError([{ path: '$.model', feature: 'observed serving identity cannot be disclosed exactly', fidelity: 'unsupported' }], 'response');
              }
            }
            audit(response.id, nativeBody, false, receipt);
          },
        });
        const headers = { 'Content-Type': 'application/json; charset=UTF-8', ...routeHeaders() };
        if (!finalized) audit(publicResult.responses[0]?.id, nativeBody);
        terminalResponse = nativeResult.responses[0];
        // Built before the sinks and the log hear of success: a header value the runtime refuses is not a served response.
        const response = new Response(json, { headers });
        observation?.complete(nativeResult);
        admission?.finish();
        logTerminal(200);
        return response;
      } catch (error) {
        const cancelled = context.req.raw.signal.aborted;
        if (cancelled) streamClock.cut();
        settlementClock.settle();
        error = decoded?.sanitizeError(error) ?? error;
        await session?.close();
        decoded?.dispose();
        finishProviderAttempt(cancelled ? 'cancelled' : 'failed');
        if (cancelled) observation?.cancel();
        else observation?.fail(error);
        admission?.finish();
        try { failedAttemptAudit?.(); } catch { /* audit failure is recorded without replacing the original failure */ }
        if (cancelled) {
          // The client disconnected before an HTTP status was committed.
          const response = new Response(null, { status: 499, headers: requestIdHeaders(requestId) });
          logTerminal(response.status, cancelledLogError);
          return response;
        }
        const publicError = compiledPublicError(error, { providerReason: inputs.upstreamErrorMessages, requestId });
        qualificationFailure(error, publicError.status, requestId);
        // Provider/attempt records begin at Engine pre-submit. Until then this
        // is one truthful gateway request outcome, not a fabricated LLM span.
        if (!observation?.hasProviderIdentity()) await recordGatewayOutcome(observabilityEndpoint(binding), publicError, error);
        logTerminal(publicError.status, compiledLogError(publicError, error));
        const body = snapshot.errors.get(binding.clientDialectId)?.encode?.(publicError) ?? openAiError(publicError);
        const headers = {
          ...publicError.headers,
          ...(publicError.retryAfter === undefined ? {} : { 'Retry-After': publicError.retryAfter }),
        };
        return Object.keys(headers).length === 0 ? context.json(body, publicError.status as never) : context.json(body, publicError.status as never, headers);
      }
  }));

  // Claude Code probes this before its first turn and reports connection
  // trouble on a 404. It needs no credential and discloses nothing.
  app.get('/api/hello', (context) => context.body(null, 200));

  registerStatusRoutes(app, { release: inputs.release, ...(inputs.readiness === undefined ? {} : { readiness: inputs.readiness }), degraded: () => runtime.degraded() });

  // Google's SDK also lists and reads models, files and caches under the
  // version it is set to; tell it the same thing a refused POST hears.
  app.on(['GET', 'DELETE', 'PATCH', 'PUT'], '/v1beta/*', (context, next) => {
    const v1beta = geminiV1betaRefusal(snapshotFor(runtime).errors, new URL(context.req.url).pathname.slice(inputs.basePath?.length ?? 0));
    return v1beta === undefined ? next() : context.json(v1beta.body, v1beta.error.status as never);
  });

  // Google's model discovery, for the Gemini SDK's `models.list` and
  // `models.get`, which share `/v1/models` with OpenAI's list: a request that
  // carries `x-goog-api-key` is Google's. It answers the google-dialect models
  // `/v1/models` would show the same key, as Gemini API `Model`s, behind the
  // Gemini binding's own credential carrier. Every visible model fits one
  // page, so `pageSize`, `pageToken` and `filter` are ignored and no
  // `nextPageToken` is returned. A model that is absent and one the key may
  // not see answer the same 404.
  const googleModels = (context: Context, model: string | undefined): Response => {
    const snapshot = snapshotFor(runtime);
    const binding = snapshot.plan.bindings().find((installed) => installed.clientDialectId === GOOGLE_DIALECT);
    if (binding === undefined) {
      const error = compiledPublicError(new GatewayError('NotFound', 'route is not installed on this gateway'));
      return context.json(compiledGoogleErrorBody(error), error.status as never);
    }
    try {
      const principal = authenticate(authorizationFor(binding, context.req.raw), auth, inputs.authEnv, access);
      const { entries, unreviewed } = visibleDiscovery(snapshot, principal);
      const google = (entry: { readonly clientDialectId: string }) => entry.clientDialectId === GOOGLE_DIALECT;
      const models = [
        ...compiledGoogleModels(entries.filter(google), (entry) => snapshot.plan.servedTemplateRoutes(GOOGLE_DIALECT, entry.publicModelId)),
        ...compiledGoogleModels(unreviewed.filter(google), (entry) => snapshot.operator?.plan.servedTemplateRoutes(GOOGLE_DIALECT, entry.publicModelId) ?? [], 'Tokedex custom model (unreviewed)'),
      ];
      if (model === undefined) return context.json({ models });
      const publicModelId = decodePublicModelPath(model);
      const found = models.find((entry) => entry.baseModelId === publicModelId);
      if (found === undefined) throw new CompiledInputError('ModelNotAvailable');
      return context.json(found);
    } catch (error) {
      const publicError = compiledPublicError(error, { requestId: requestIdOf(context) });
      const body = snapshot.errors.get(GOOGLE_DIALECT)?.encode?.(publicError) ?? compiledGoogleErrorBody(publicError);
      return context.json(body, publicError.status as never);
    }
  };
  // Discovery is deliberately public-route filtered while the inventory below
  // remains an authenticated operator view of unsupported/disabled Groups.
  const publicModels = (context: Context, model: string | undefined): Response => {
    const request = context.req.raw;
    const anthropic = model !== undefined && (request.headers.has('anthropic-version') || request.headers.has('x-api-key'));
    const snapshot = snapshotFor(runtime);
    try {
      const principal = authenticate(bearerOrApiKeyAuthorization(request), auth, inputs.authEnv, access);
      const { entries, unreviewed } = visibleDiscovery(snapshot, principal);
      const batchCapabilities = (entry: typeof entries[number]) => (entry.nativeBatch ?? []).map((capability) => principal.kind === 'inference'
        ? { ...capability, available: false, unavailableReason: 'managed-key-unavailable' }
        : capability);
      if (model !== undefined) {
        const publicModelId = modelLookupId(model);
        const matches = [...entries, ...unreviewed].filter((entry) => entry.publicModelId === publicModelId);
        // The shared list can contain one row per dialect. Prefer the client's
        // dialect, then keep every model ID the shared list advertises retrievable.
        const inDialect = (dialect: string) => matches.find((row) => row.clientDialectId === dialect);
        const dialect = context.req.query('client_dialect_id');
        const preferred = anthropic ? inDialect(ANTHROPIC_DIALECT) : inDialect('openai.chat-completions') ?? inDialect('openai.responses');
        const entry = dialect === undefined ? preferred ?? matches[0] : inDialect(dialect);
        if (entry === undefined) throw new CompiledInputError('ModelNotAvailable');

        const reviewed = entries.includes(entry);
        const row = compiledDiscoveryRows([entry], batchCapabilities).data[0]!;
        const trust = reviewed ? {} : { trust: 'unreviewed' };
        // A model's providers and routing; a router's members list their own at their own ids.
        const routingStrategyId = 'routingStrategyId' in entry ? entry.routingStrategyId : undefined;
        const profiles = !reviewed || 'modelGroupId' in entry ? [] : snapshot.engine.deploymentProfiles(discoveryScope(principal));
        const detail = !reviewed || 'modelGroupId' in entry ? {} : compiledModelDetail(
          entry.publicModelId,
          profiles,
          routingStrategyId === undefined ? undefined : compiledModelRouting(routingStrategyId, entry.deploymentIds, profiles, snapshot.operatorRouted.has(entry.groupId) ? 'operator' : 'catalogue'),
          (profile) => providerPriceWire(snapshot.prices?.route({ provider: profile.providerId, providerApiId: profile.providerApiId, model: profile.upstreamModelId, deploymentId: profile.deploymentId })?.prices),
        );
        if (!anthropic) return context.json({ ...row, ...trust, ...detail });
        return context.json({
          id: row.id, type: 'model', display_name: row.id, created_at: new Date(row.created * 1_000).toISOString(),
          capabilities: null, max_input_tokens: row.max_input_tokens ?? null, max_tokens: entry.clientProfile?.maxOutputTokens ?? null,
          client_dialect_id: row.client_dialect_id, native_batch: row.native_batch,
          ...(row.context_window === undefined ? {} : { context_window: row.context_window }),
          ...(row.provider_ids === undefined ? {} : { provider_ids: row.provider_ids }),
          ...trust,
          ...detail,
        });
      }
      const listing = compiledDiscoveryRows(entries, batchCapabilities);
      // A provider-hosted model names its provider, as a catalogue model does; a server-URL one has none to name.
      const unreviewedRows = unreviewed.map((entry) => ({
        id: entry.publicModelId, object: 'model', client_dialect_id: entry.clientDialectId,
        ...(snapshot.operator?.hostedModels.has(publicModelIdKey(entry.publicModelId)) === true && entry.readyProviderIds !== undefined ? { provider_ids: entry.readyProviderIds } : {}),
        trust: 'unreviewed',
      }));
      return context.json({ ...listing, data: [...listing.data, ...unreviewedRows] });
    } catch (error) {
      const publicError = compiledPublicError(error, { requestId: requestIdOf(context) });
      const body = anthropic
        ? snapshot.errors.get(ANTHROPIC_DIALECT)?.encode?.(publicError) ?? compiledAnthropicErrorBody(publicError)
        : openAiError(publicError);
      return context.json(body, publicError.status as never);
    }
  };
  app.get('/v1/models/*', (context, next) => {
    const path = new URL(context.req.url).pathname.slice(inputs.basePath?.length ?? 0);
    if (path === '/v1/models') return next();
    const model = path.slice('/v1/models/'.length);
    return geminiClient(context.req.raw) ? googleModels(context, model) : publicModels(context, model);
  });
  app.get('/v1/models', (context) => geminiClient(context.req.raw) ? googleModels(context, undefined) : publicModels(context, undefined));

  // What the calling key's budgets and rate limits look like now, with only
  // its own and its user's amounts. Served only while user management is on,
  // to a key in either carrier `/v1/models` takes.
  if (limits !== undefined) {
    app.get('/v1/limits', (context) => {
      try {
        const key = limitsReader(authenticate(bearerOrApiKeyAuthorization(context.req.raw), auth, inputs.authEnv, access));
        return context.json(limits.selfView(key), 200, { 'Cache-Control': 'no-store' });
      } catch (error) {
        const publicError = compiledPublicError(error, { requestId: requestIdOf(context) });
        return context.json(openAiError(publicError), publicError.status as never);
      }
    });
  }

  app.get('/v1/compiled/groups', (context) => {
    try {
      const principal = authenticate(context.req.header('authorization'), auth, inputs.authEnv, access);
      // With user management on only an inference key gets this far, and the
      // inventory is the control plane's to serve.
      if (principal.kind === 'inference') return context.json(openAiError(OPERATOR_INVENTORY_REFUSED), OPERATOR_INVENTORY_REFUSED.status);
      if (principal.kind !== 'master') throw new GatewayError('Forbidden', 'master key required for compiled group inventory');
      return context.json(runtime.inventoryView());
    } catch (error) {
      const publicError = compiledPublicError(error, { requestId: requestIdOf(context) });
      return context.json(openAiError(publicError), publicError.status as never);
    }
  });
  app.get('/v1/compiled/custom-models', (context) => {
    try {
      const principal = authenticate(context.req.header('authorization'), auth, inputs.authEnv, access);
      // As for the inventory: with user management on, the control plane serves it.
      if (principal.kind === 'inference') return context.json(openAiError(OPERATOR_INVENTORY_REFUSED), OPERATOR_INVENTORY_REFUSED.status);
      if (principal.kind !== 'master') throw new GatewayError('Forbidden', 'master key required for custom model status');
      return context.json({ customModels: runtime.customModels() });
    } catch (error) {
      const publicError = compiledPublicError(error, { requestId: requestIdOf(context) });
      return context.json(openAiError(publicError), publicError.status as never);
    }
  });

  return { app, runtime };
}
