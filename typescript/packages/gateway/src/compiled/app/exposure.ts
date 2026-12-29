import {
  type AccessAuthResult,
  DEFAULT_WORKSPACE_ID,
  type InferenceKeyAuth,
  type ModelLayers,
  type DeniedModels,
  modelDenied,
  modelLayersAdmit,
} from '../../auth/access-types.js';
import type { CompiledGatewaySnapshot } from './snapshot.js';
import { type GatewayGroupInventory, type GatewayModelGroupInventory, requestProviderLayer, type CompiledExposureScope } from '@tokedex/engine';
import { credentialScopeOf, modelAuthorized, namesModel, providersAllDenied } from './principal.js';
import { operatorPublicInventory } from './operator-inventory.js';
import { publicModelIdKey } from '../operator/declarations.js';
import type { CompiledTarget } from './route-target.js';

/** The credential scope and provider policy discovery reads readiness under, for one caller. */
export function discoveryScope(principal: AccessAuthResult): KeyDiscoveryScope {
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
export function providerPriceWire(rates: { readonly input: string; readonly output: string; readonly cachedInput?: string | null; readonly cacheWrite?: string | null } | undefined): Readonly<Record<string, unknown>> | undefined {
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
export function visibleDiscovery(snapshot: CompiledGatewaySnapshot, principal: AccessAuthResult): {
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
export function excludedProvidersOf(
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
export function exposureScopeOf(principal: AccessAuthResult, routed: () => readonly string[]): CompiledExposureScope {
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
export function routedPublicIds(snapshot: CompiledGatewaySnapshot): readonly string[] {
  let ids = ROUTED_PUBLIC_IDS.get(snapshot);
  if (ids === undefined) {
    const routed = (entry: { readonly gatewayStatus: string; readonly listed: boolean }) => entry.gatewayStatus === 'routeable' && entry.listed;
    ids = Object.freeze([...snapshot.plan.inventory(), ...snapshot.plan.modelGroupInventory(), ...operatorPublicInventory(snapshot.operator)].filter(routed).map((entry) => entry.publicModelId));
    ROUTED_PUBLIC_IDS.set(snapshot, ids);
  }
  return ids;
}
