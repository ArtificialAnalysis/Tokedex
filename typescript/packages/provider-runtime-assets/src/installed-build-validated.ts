import shipped from '../generated/build-validated.v1.json' with { type: 'json' };
import type { CatalogueRuntime } from '@tokedex/provider-configuration/catalogue-file';
import { readBuildValidatedAuthority, type BuildValidatedAuthority } from './build-validated-authority.js';

let record: { readonly value: BuildValidatedAuthority | undefined } | undefined;

/** The record a full package build left beside the installed bytes, or undefined when the build proved nothing. */
export function shippedBuildValidatedAuthority(): BuildValidatedAuthority | undefined {
  return (record ??= { value: readBuildValidatedAuthority(shipped) }).value;
}

/**
 * The build's record when `runtime`, whose seals the caller has verified,
 * carries exactly the bytes it names; undefined for any other bytes, for
 * which the host then makes the proofs the record would have stood for.
 */
export function buildValidatedFor(runtime: Pick<CatalogueRuntime, 'compiled' | 'modelMetadata'>): BuildValidatedAuthority | undefined {
  const proved = shippedBuildValidatedAuthority();
  return proved !== undefined && proved.compiledContentDigest === runtime.compiled.contentDigest
    && proved.modelMetadataContentDigest === runtime.modelMetadata?.contentDigest ? proved : undefined;
}
