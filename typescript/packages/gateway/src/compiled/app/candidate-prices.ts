import type { ServingDisclosure } from './serving-disclosure.js';
import type { CandidatePrice, ProviderFallbackTarget } from '../../limits/port.js';
import type { CompiledRouteTarget } from '@tokedex/engine';

const CANDIDATE_PRICES = new WeakMap<ServingDisclosure, Map<string, readonly CandidatePrice[]>>();

/**
 * Every deployment a request to `target` may be served by, its fallback and
 * capability-routed Groups' included (every candidate Group's, for a ModelGroup), as the price
 * keys the limits gate checks before dispatch. A snapshot's disclosure never
 * changes, so each target's walk is done once per snapshot and a swap starts
 * afresh.
 */
export function candidatePrices(disclosure: ServingDisclosure, target: CompiledRouteTarget): readonly CandidatePrice[] {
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
export function providerFallbackTargets(body: unknown): readonly ProviderFallbackTarget[] {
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
export function providerFallbackPrices(body: unknown, routePrices: readonly CandidatePrice[]): readonly CandidatePrice[] {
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
