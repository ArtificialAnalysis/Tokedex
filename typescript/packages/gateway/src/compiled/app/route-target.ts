import { type DialectBinding, type DialectRoutePlan, type CompiledRouteTarget, type CompiledEngine, routeTarget, GatewayError } from '@tokedex/engine';
import type { ServingDisclosure } from './serving-disclosure.js';
import type { CompiledGatewaySnapshot } from './snapshot.js';
import type { AccessAuthResult } from '../../auth/access-types.js';
import { OPERATOR_TENANT_ID } from '@tokedex/custom-models';
import { CompiledInputError } from '../errors.js';
import { routeDeploymentIds, namesModel, modelAuthorized, providersAllDenied } from './principal.js';
import { admitsOperatorHop, inboundHops } from '../operator/hops.js';
import { publicModelIdKey } from '../operator/declarations.js';

export function addressFor(tenantId: string, binding: DialectBinding, model: string) {
  return {
    tenantId,
    clientDialectId: binding.clientDialectId,
    publicModelId: model,
  } as const;
}

export interface CompiledTarget {
  readonly operatorPlan?: DialectRoutePlan;
  readonly pairedTarget?: CompiledRouteTarget | undefined;
  readonly apiSelections?: ReadonlyMap<string, string>;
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
export function targetFor(
  snapshot: CompiledGatewaySnapshot,
  address: ReturnType<typeof addressFor>,
  ingress: { readonly semanticOperationId: string; readonly nativeOperationId: string } | undefined,
  principal: AccessAuthResult,
  headers: Headers,
  noLimit: boolean,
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
  const alternate = noLimit ? operator?.withoutLimit : undefined;
  const selected = alternate ?? operator;
  const operatorRoute = selected === undefined ? undefined : routeTarget(selected.plan, operatorAddress, ingress);
  if (operator === undefined || selected === undefined || operatorRoute === undefined) throw new CompiledInputError('ModelNotAvailable');
  const hostedProviders = [...new Set(routeDeploymentIds(operatorRoute).flatMap((id) => operator.hostedProviders.get(id) ?? []))];
  // A model on a server URL is reached only by a key that names it; one on a
  // catalogue provider by any key its model scope admits, as a reviewed model is.
  if (!(hostedProviders.length === 0 ? namesModel : modelAuthorized)(principal, address.publicModelId)) {
    throw new GatewayError('Forbidden', 'API key is not authorized for this model');
  }
  if (!admitsOperatorHop(inboundHops(headers))) {
    throw new GatewayError('BadRequest', 'request has crossed too many gateways to reach a custom model');
  }
  const paired = alternate ? operator : operator.withoutLimit;
  return { engine: selected.engine, operatorPlan: selected.plan,
    pairedTarget: paired && routeTarget(paired.plan, operatorAddress, ingress),
    ...(alternate === undefined ? {} : { apiSelections: alternate.reasons }), address: operatorAddress, route: operatorRoute, unreviewed: true,
    ...(hostedProviders.length === 0 ? {} : { hostedProviders }), disclosure: selected.disclosure, customMembers: [] };
}

/**
 * Whether a router's custom members may serve this request: by the rules
 * that reach a custom model directly. Where one fails the members are
 * skipped, with the reason in the router's explanation, and the router still
 * serves its catalogue members.
 */
export function customMembersAdmitted(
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
