import type { CompiledDeployment, Deployment, Endpoint, Model } from './schemas.js';

export function resolveDeploymentLimits(
  model: Pick<Model, 'maxOutputTokens' | 'contextWindowTokens'>,
  endpoint: Pick<Endpoint, 'maxOutputTokens' | 'contextWindowTokens'>,
  limits: Deployment['limits'],
): CompiledDeployment['limits'] {
  const maxOutputTokens = limits.maxOutputTokens ?? endpoint.maxOutputTokens ?? model.maxOutputTokens;
  const contextWindowTokens = limits.contextWindowTokens ?? endpoint.contextWindowTokens ?? model.contextWindowTokens;
  return {
    maxNativeAttempts: limits.maxNativeAttempts,
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
  };
}
