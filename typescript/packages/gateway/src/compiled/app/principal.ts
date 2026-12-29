import type { CompiledGatewayAuthConfiguration } from './snapshot.js';
import { type AccessAuthResult, DEFAULT_WORKSPACE_ID, type InferenceKeyAuth, modelLayersAdmit, modelDenied, providerDenied } from '../../auth/access-types.js';
import { type CompiledRouteTarget, GatewayError, type DialectBinding } from '@tokedex/engine';
import { type ServingDisclosure, accessProviderOf } from './serving-disclosure.js';
import { parseGatewayBearerAuthorization, isGatewayCredentialToken } from '@tokedex/ports/gateway-credentials';

export function authConfig(config: CompiledGatewayAuthConfiguration) {
  // Authentication receives only gateway authentication settings.
  return {
    server: config.server,
    ...(config.virtualKeys === undefined ? {} : { virtualKeys: config.virtualKeys }),
  } as const;
}

// An inference key owns its continuations as `virtual:<keyId>`, like a
// virtual key, so they survive a rotation.
export function ownerKey(auth: AccessAuthResult): string {
  return auth.kind === 'master' ? 'master' : `virtual:${auth.keyId}`;
}

export function credentialScopeOf(principal: AccessAuthResult): string | undefined {
  return principal.kind === 'inference' ? principal.limitSubject.workspaceId : DEFAULT_WORKSPACE_ID;
}

/**
 * Whether the principal may use a public model id. Compiled public ids are
 * their own comparison key, so every check is literal: a virtual key's list,
 * or every one of an inference key's model layers, and none of the models
 * the organisation keeps from its workspace.
 */
export function modelAuthorized(principal: AccessAuthResult, publicModelId: string): boolean {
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
export function namesModel(principal: AccessAuthResult, publicModelId: string): boolean {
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
export function routeDeploymentIds(route: CompiledRouteTarget): readonly string[] {
  return route.kind === 'group' ? [...route.group.deploymentIds, ...(route.alternate?.deploymentIds ?? [])] : route.candidates.filter((candidate) => candidate.enabled).flatMap((candidate) => candidate.deploymentIds);
}

/**
 * Whether every provider of the deployments given is turned off in an inference key's workspace: the
 * model is then refused there like a model its workspace is kept from. One
 * whose providers are not all off routes around the ones that are, in the
 * Engine. A custom model's provider is the one `customModelProviders` says.
 */
export function providersAllDenied(principal: AccessAuthResult, disclosure: ServingDisclosure, deploymentIds: readonly string[]): boolean {
  if (principal.kind !== 'inference' || principal.deniedProviders.length === 0 || deploymentIds.length === 0) return false;
  return deploymentIds.every((deploymentId) => {
    const provider = accessProviderOf(disclosure, deploymentId);
    return provider !== undefined && providerDenied(principal.deniedProviders, provider);
  });
}

/** The bearer, or Anthropic's native x-api-key carrier, as one bearer authorization. */
export function bearerOrApiKeyAuthorization(request: Request): string {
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

export function authorizationFor(binding: DialectBinding, request: Request): string | undefined {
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
