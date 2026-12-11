import type { ReleaseDto, UpdateDto } from '../access/contract/index.js';
import { authoringDigest } from '../compiled/admin-configuration.js';
import type { CompiledGatewayAuthoring } from '../compiled/authoring.js';
import type { ReleaseIdentity } from './routes.js';

// The catalogue's identity is the digest its stored document carries, which
// startup compares and each release's supported-predecessors file names: no
// second scheme. Digesting a whole catalogue is not free, so each is digested once.
const digests = new WeakMap<CompiledGatewayAuthoring, string>();
function digestOf(authoring: CompiledGatewayAuthoring): string {
  let digest = digests.get(authoring);
  if (digest === undefined) digests.set(authoring, digest = authoringDigest(authoring));
  return digest;
}

/** `served` is the catalogue this replica serves; `installed`, the one this release ships. */
/** The catalogue digest of a release's own catalogue, as the update check compares it. */
export function catalogueDigest(authoring: CompiledGatewayAuthoring): string {
  return digestOf(authoring);
}

export function releaseRead(version: string, identity: ReleaseIdentity, served: CompiledGatewayAuthoring | undefined, installed: CompiledGatewayAuthoring | undefined, update: UpdateDto): ReleaseDto {
  const releaseRevision = installed === undefined ? undefined : digestOf(installed);
  const revision = served === undefined ? releaseRevision : digestOf(served);
  return {
    object: 'release',
    version,
    environment: identity.environment,
    commit: identity.commit_sha ?? null,
    catalogue: revision === undefined || releaseRevision === undefined ? null
      : { revision, releaseRevision, isReleaseCatalogue: revision === releaseRevision },
    update,
  };
}
