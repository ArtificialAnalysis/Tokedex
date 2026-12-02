import type { AdminInstalledAuthority } from './admin-lifecycle.js';
import type { CompiledGatewayAuthoring } from './authoring.js';
import type { InstalledCompiledGatewayAuthority } from './installed-authority.js';
import { testAuthorityOver, testCatalogueInstalledSources } from './installed-authority.fixtures.js';
import { compactAuthoringGroups, compactAuthoringRegistries } from './authoring-subset.fixtures.js';

export { compactAuthoringRegistries } from './authoring-subset.fixtures.js';

/** A named fixture always selects from the complete test catalogue, independently of the smaller default. */
export function compactAdminAuthoring(groupIds: readonly string[], modelGroupIds: readonly string[] = []): CompiledGatewayAuthoring {
  return compactAuthoringGroups(testCatalogueInstalledSources().authoring, groupIds, modelGroupIds);
}

/** Keep real installed admission and executable composition while shrinking only the test's source data. */
export function compactAdminAuthority(groupIds: readonly string[], modelGroupIds: readonly string[] = []): AdminInstalledAuthority {
  return compactInstalledAuthority(groupIds, modelGroupIds);
}

/** The real compact admission, including the complete standalone boot contract. */
export function compactInstalledAuthority(groupIds: readonly string[], modelGroupIds: readonly string[] = []): InstalledCompiledGatewayAuthority {
  const authoring = compactAuthoringRegistries(compactAdminAuthoring(groupIds, modelGroupIds));
  return testAuthorityOver(authoring);
}
