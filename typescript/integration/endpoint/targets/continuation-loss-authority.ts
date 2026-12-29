import type { createInstalledCompiledGatewayAuthority } from "../../../packages/gateway/src/compiled/installed-authority.ts";

type InstalledAuthority = ReturnType<
  typeof createInstalledCompiledGatewayAuthority
>;
type StoreState = Parameters<InstalledAuthority["resolve"]>[0];

/**
 * The tenant configuration of `authoring` resealed under `revisionMarker`:
 * the one source document a continuation revision change replaces.
 */
export async function revisedContinuationTenantConfiguration(
  authoring: InstalledAuthority["authoring"],
  revisionMarker: string,
) {
  const { sealArtifact } =
    await import("@tokedex/provider-configuration/artifact-digests");
  const tenant = authoring.tenantConfiguration as {
    revision: string;
    contentDigest: string;
    revisionInputs: Record<string, string>;
  };
  const { revision: _revision, contentDigest: _digest, ...document } = tenant;
  return sealArtifact("tenant-configuration.v1", {
    ...document,
    revisionInputs: {
      ...document.revisionInputs,
      authorityRevision: revisionMarker,
    },
  });
}

export async function revisedContinuationAuthority(
  installed: InstalledAuthority,
  state: StoreState,
  revisionMarker: string,
) {
  const source = structuredClone(installed.authoring);
  const tenantConfiguration = await revisedContinuationTenantConfiguration(
    source,
    revisionMarker,
  );
  return installed.resolve({
    ...state,
    compiledAuthoring: { ...source, tenantConfiguration },
  });
}
