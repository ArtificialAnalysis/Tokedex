import type { PrecomputedCompiledGroups } from '@tokedex/engine/internal/build-validated-groups';
import type { JsonValue } from '@tokedex/provider-configuration';
import { contentDigest } from '@tokedex/provider-configuration/artifact-digests';

const SCHEMA_VERSION = 'build-validated-authority.v1';

/**
 * What a full package build proved of the installed bytes, which it names by
 * the content digests it verified:
 * - the compiled document passed complete validation against the registries
 *   it names;
 * - the installed authoring, with that model metadata, compiles to exactly
 *   that document;
 * - `groups` is the engine's Group index, admitted from that document.
 *
 * Each proof is a function of those bytes and of the validator, compiler and
 * engine code the build ran, so a build writes the record only for proofs it
 * has just made in full, and otherwise leaves the placeholder. The Node entry
 * takes a proof for installed bytes that carry the same digests and repeats
 * it for any others.
 */
export interface BuildValidatedAuthority {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly compiledContentDigest: string;
  readonly modelMetadataContentDigest?: string;
  readonly groups: PrecomputedCompiledGroups;
  readonly contentDigest: string;
}

const seal = ({ contentDigest: _digest, ...body }: BuildValidatedAuthority): string =>
  contentDigest(SCHEMA_VERSION, body as unknown as JsonValue);

export function sealBuildValidatedAuthority(body: Omit<BuildValidatedAuthority, 'schemaVersion' | 'contentDigest'>): BuildValidatedAuthority {
  const record = { schemaVersion: SCHEMA_VERSION, ...body, contentDigest: '' } as const;
  return { ...record, contentDigest: seal(record) };
}

/**
 * Read the record the package build wrote. A build that did not validate in
 * full leaves an empty placeholder, which reads as no proof at all; anything
 * else must be a record whose seal matches its content.
 */
export function readBuildValidatedAuthority(input: unknown): BuildValidatedAuthority | undefined {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('installed build-validated authority is not a record');
  if (Object.keys(input).length === 0) return undefined;
  const record = input as Partial<BuildValidatedAuthority>;
  if (
    record.schemaVersion !== SCHEMA_VERSION || typeof record.compiledContentDigest !== 'string' || typeof record.contentDigest !== 'string'
    || (record.modelMetadataContentDigest !== undefined && typeof record.modelMetadataContentDigest !== 'string')
    || record.groups === null || typeof record.groups !== 'object'
  ) throw new Error('installed build-validated authority is not a build-validated-authority.v1 record');
  if (seal(record as BuildValidatedAuthority) !== record.contentDigest) {
    throw new Error('installed build-validated authority content digest does not match its content');
  }
  return record as BuildValidatedAuthority;
}
