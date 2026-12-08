import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { TYPESCRIPT_ROOT } from "../config/paths.ts";
import type { createInstalledCompiledGatewayAuthority } from "../../../packages/gateway/dist/compiled/installed-authority.js";
import type * as artifactDigests from "../../../packages/provider-configuration/dist/artifact-digests.js";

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
  const { sealArtifact } = (await import(
    pathToFileURL(
      join(
        TYPESCRIPT_ROOT,
        "packages/provider-configuration/dist/artifact-digests.js",
      ),
    ).href
  )) as typeof artifactDigests;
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
