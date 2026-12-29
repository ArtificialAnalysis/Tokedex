import type { CompiledOperatorServing, CompiledOperatorSnapshot } from './snapshot.js';
import { OPERATOR_PROVIDER_ID } from '@tokedex/custom-models';
import type { DialectRoutePlan, GatewayGroupInventory } from '@tokedex/engine';
import { operatorPublicRouteId } from '../operator/route-id.js';
import { OPERATOR_INVENTORY_REFUSAL } from '../../auth/access-types.js';
import type { CompiledPublicError } from '../errors.js';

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

export const NO_ACCESS_PROVIDERS: ReadonlyMap<string, string> = new Map();

/** Operator inventory exposes the public route, while the Engine binds every candidate Group. */
export function operatorPublicInventory(operator: CompiledOperatorSnapshot | undefined, scope?: Parameters<DialectRoutePlan['inventory']>[0], discovery = false): readonly GatewayGroupInventory[] {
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

export const OPERATOR_INVENTORY_REFUSED = Object.freeze({ status: 403 as const, code: 'permission_denied', message: OPERATOR_INVENTORY_REFUSAL } satisfies CompiledPublicError);
