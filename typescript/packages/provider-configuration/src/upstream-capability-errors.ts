import type { CompiledDeployment } from './schemas.js';

export class UpstreamCapabilityError extends Error {
  constructor(deployment: Pick<CompiledDeployment, 'deploymentId' | 'providerApiId' | 'upstreamModelId'>, field: string) {
    super(`Deployment ${deployment.deploymentId} upstream (${deployment.providerApiId}, ${deployment.upstreamModelId}) does not own ${field}; install a package that declares it`);
    this.name = 'UpstreamCapabilityError';
  }
}

/** Preserve an ownership diagnostic through host admission wrappers without exposing candidate values. */
export function upstreamCapabilityFailure(error: unknown): Error | undefined {
  const seen = new Set<Error>();
  while (error instanceof Error && !seen.has(error)) {
    if (error.name === 'UpstreamCapabilityError') return error;
    seen.add(error);
    error = error.cause;
  }
  return undefined;
}
