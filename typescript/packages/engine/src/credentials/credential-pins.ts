import type { CompiledDeployment } from '@tokedex/provider-configuration';
import type { CompiledCredentialCandidate } from '../bindings/compiled-bindings.js';
import type { ProviderContinuationLease } from '@tokedex/core/ir';
import { canonicalJson, type JsonValue } from '@tokedex/provider-configuration/strategy';

export interface ContinuationCredentialPin {
  readonly deploymentId: string;
  readonly credentialAffinity?: string;
  /** The locally resolved candidate for the opaque persisted pin. */
  readonly candidateId?: string;
}

export function sameCredentialPin(left: ContinuationCredentialPin | undefined, right: ContinuationCredentialPin | undefined): boolean {
  return left?.deploymentId === right?.deploymentId && left?.credentialAffinity === right?.credentialAffinity;
}

export async function keyAffinity(deployment: CompiledDeployment, key: CompiledCredentialCandidate): Promise<string> {
  const { kind, reference } = deployment.credentialResolverRef;
  const payload = JSON.stringify([
    'provider-continuation-credential.v1',
    deployment.deploymentId, kind, reference, key.origin, key.candidateId, key.healthGeneration, key.credentialVersion ?? null,
  ]);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload)));
  return `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

export function leaseCredentialPin(lease: ProviderContinuationLease): ContinuationCredentialPin {
  return {
    deploymentId: (lease.nativeWitness?.dispatchTarget ?? lease.target).originDeploymentId,
    ...(lease.credentialAffinity === undefined ? {} : { credentialAffinity: lease.credentialAffinity }),
  };
}

export function credentialKey(deployment: CompiledDeployment, candidateId?: string): string {
  return JSON.stringify([
    deployment.providerApiId, deployment.providerApiOrigin, deployment.providerTenantId,
    deployment.credentialResolverRef.kind, deployment.credentialResolverRef.reference,
    ...(deployment.slots === undefined ? [] : [canonicalJson(deployment.slots as JsonValue), canonicalJson(deployment.slotResolverRefs ?? null)]),
    ...(candidateId === undefined ? [] : [{ candidateId }]),
  ]);
}
