import shipped from '../generated/router-authority.v1.json' with { type: 'json' };
import type { AdmittedCompiledGroupPlan } from '@tokedex/engine';
import type { ModelGroupStrategy } from '@tokedex/provider-configuration';
import { admitInstalledRouters, restoreBuildValidatedInstalledRouters, type InstalledRouterAuthority, type PrecomputedInstalledRouters } from '@tokedex/engine/internal/build-validated-groups';

const authority = shipped as unknown as InstalledRouterAuthority & { readonly contentDigest: string };

/** Only the packaged asset, never authority supplied in an SDK or HTTP option. */
export function attachInstalledRouters(base: AdmittedCompiledGroupPlan, effective = base, rebind?: (id: string) => string): AdmittedCompiledGroupPlan {
  return admitInstalledRouters(base, authority.facts.revisionInputs.catalogueRevision, authority, authority.contentDigest, effective, rebind).plan;
}

/** The packaged routers' admission, precomputed by the build over the packaged asset. */
export function restoreInstalledRouters(base: AdmittedCompiledGroupPlan, index: PrecomputedInstalledRouters): AdmittedCompiledGroupPlan {
  return restoreBuildValidatedInstalledRouters(base, index, authority.contentDigest);
}

export function installedRouterAddresses(): readonly string[] {
  return authority.definitions.map((definition) => definition.publicModelId);
}

export function installedRouterDefinitions(): InstalledRouterAuthority['definitions'] { return structuredClone(authority.definitions); }

export function installedRouterStrategies(): readonly ModelGroupStrategy[] {
  return structuredClone(authority.strategies.map(({ strategyDigest: _digest, ...program }) => program));
}
