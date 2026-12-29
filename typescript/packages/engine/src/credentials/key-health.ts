import type { CompiledDeployment } from '@tokedex/provider-configuration';
import { canonicalJson, type JsonValue } from '@tokedex/provider-configuration/strategy';
import type { CompiledCredentialCandidate } from '../bindings/compiled-bindings.js';
import type { HealthSnapshot } from './health/index.js';

// The deployment part of a provider key's health id on one deployment: the
// upstream a member reaches, not the configuration revision it was published
// in, so an unrelated publication keeps its keys' health, and replicas on
// different revisions of the same deployment share it.
function healthKey(tenantId: string, deployment: CompiledDeployment): string {
  return JSON.stringify([
    tenantId, deployment.deploymentId, deployment.endpointId, deployment.providerTenantId,
    deployment.providerApiOrigin, deployment.upstreamModelId,
    deployment.credentialResolverRef.kind, deployment.credentialResolverRef.reference,
    ...(deployment.wireModelId === undefined ? [] : [deployment.wireModelId]),
    ...(deployment.nativeTransport === undefined ? [] : [canonicalJson(deployment.nativeTransport as JsonValue)]),
    ...(deployment.modelPathSegments === undefined ? [] : [deployment.modelPathSegments]),
    ...(deployment.slots === undefined ? [] : [canonicalJson(deployment.slots as JsonValue), canonicalJson(deployment.slotResolverRefs ?? null)]),
  ]);
}

/**
 * The ids one provider key's health is kept under for a deployment: the key
 * across every deployment of its credential slot, and the key on this
 * deployment. Each ends in the key's health generation, so a replaced or
 * re-enabled key starts with no state.
 */
export function keyHealthIds(tenantId: string, deployment: CompiledDeployment, key: Pick<CompiledCredentialCandidate, 'candidateId' | 'healthGeneration'>) {
  const deploymentId = healthKey(tenantId, deployment);
  const { kind, reference } = deployment.credentialResolverRef;
  return {
    slot: JSON.stringify(['key', tenantId, kind, reference, key.candidateId, key.healthGeneration]),
    route: JSON.stringify(['key', deploymentId, key.candidateId, key.healthGeneration]),
  };
}

/**
 * What holds a provider key back on one deployment, read without claiming
 * anything: `until`, the later end of its running cooldowns; `held`, another
 * attempt is its recovery trial.
 */
export function keyRouteHealth(snapshot: HealthSnapshot, ids: ReturnType<typeof keyHealthIds>): { readonly until: number | undefined; readonly held: boolean } {
  const scopes = [snapshot.get(ids.slot), snapshot.get(ids.route)];
  const running = scopes.flatMap((scope) => scope?.cooledDown === true && scope.trialHeld !== true && scope.cooledDownUntil !== undefined ? [scope.cooledDownUntil] : []);
  return {
    until: running.length === 0 ? undefined : Math.max(...running),
    held: scopes.some((scope) => scope?.trialHeld === true),
  };
}
