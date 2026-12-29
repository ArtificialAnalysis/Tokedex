import { createHash } from 'node:crypto';

import { canonicalJson, derivedOnce, type JsonPrimitive, type JsonValue } from './canonical-json.js';
import { assertSecretFreeArtifact } from './secret-safety.js';
import { countSecretScan, rememberScannedClean, scannedCleanKey, wasScannedClean } from './proof-cache.js';

export function contentDigest(domain: string, value: JsonValue): `sha256:${string}` {
  return derivedOnce(value, `digest\0${domain}`, () => contentDigestOfCanonicalJson(domain, canonicalJson(value)));
}

/**
 * contentDigest of the value whose canonical JSON is given, for a caller that
 * holds the text already. The caller vouches that it is canonicalJson's output.
 */
export function contentDigestOfCanonicalJson(domain: string, json: string): `sha256:${string}` {
  const digest = createHash('sha256')
    .update('aa-router-provider-configuration\0', 'utf8')
    .update(domain, 'utf8')
    .update('\0', 'utf8')
    .update(json, 'utf8')
    .digest('hex');
  return `sha256:${digest}`;
}

// Optional properties may be absent at any nesting depth. Explicit undefined
// values still fail canonicalJson's runtime validation; they are never omitted.
type RevisionInputValue = JsonPrimitive | readonly RevisionInputValue[] | RevisionInputs;
interface RevisionInputs {
  readonly [key: string]: RevisionInputValue | undefined;
}

export function sealArtifact<T extends { readonly revisionInputs: RevisionInputs }>(
  domain: string,
  artifact: T,
): T & { readonly revision: `sha256:${string}`; readonly contentDigest: `sha256:${string}` } {
  const revision = contentDigest(`${domain}/revision`, artifact.revisionInputs as JsonValue);
  const withRevision = { ...artifact, revision };
  return {
    ...withRevision,
    contentDigest: contentDigest(`${domain}/content`, withRevision as unknown as JsonValue),
  };
}

type SealedArtifact = { readonly contentDigest: string; readonly revision: string; readonly revisionInputs: RevisionInputs };

export function assertArtifactDigest(domain: string, artifact: SealedArtifact): void {
  derivedOnce(artifact, `seal\0${domain}`, () => {
    const failure = artifactDigestFailure(domain, artifact);
    if (failure !== undefined) throw failure;
  });
}

/**
 * Why a sealed document does not match its own digests, or undefined when it
 * does. A document canonical JSON refuses fails with canonical JSON's own error.
 */
function artifactDigestFailure(domain: string, artifact: SealedArtifact): Error | undefined {
  try {
    const expectedRevision = contentDigest(`${domain}/revision`, artifact.revisionInputs as JsonValue);
    if (artifact.revision !== expectedRevision) return new Error(`${domain} revision does not match its declared revision inputs`);
    const { contentDigest: _ignored, ...withoutDigest } = artifact;
    const expectedContentDigest = contentDigest(`${domain}/content`, withoutDigest as unknown as JsonValue);
    if (artifact.contentDigest !== expectedContentDigest) return new Error(`${domain} content digest does not match its canonical content`);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

function scanSealed(artifact: SealedArtifact): void {
  countSecretScan();
  assertSecretFreeArtifact(artifact as unknown as JsonValue);
}

/**
 * Prove sealed documents carry no secret and match their own digests, with the
 * outcome and error precedence of scanning every document and then checking
 * every digest. Each document is canonicalized once for its digests, and its
 * scan is skipped only when that digest verified now and scanned clean before;
 * a document whose digest fails, or cannot be computed, is always scanned
 * first, so a secret is still reported ahead of the digest failure.
 */
export function assertSecretFreeSealedArtifacts(documents: readonly (readonly [domain: string, artifact: SealedArtifact])[]): void {
  const checked = documents.map(([domain, artifact]) => ({
    artifact,
    key: scannedCleanKey(domain, artifact.contentDigest),
    failure: artifactDigestFailure(domain, artifact),
  }));
  for (const { artifact, key, failure } of checked) {
    if (failure !== undefined || !wasScannedClean(key)) scanSealed(artifact);
  }
  for (const { failure } of checked) if (failure !== undefined) throw failure;
  for (const { key } of checked) rememberScannedClean(key);
}

/** As assertArtifactDigest and then assertSecretFreeArtifact on one document, scanning a verified digest once. */
export function assertArtifactDigestThenSecretFree(domain: string, artifact: SealedArtifact): void {
  assertArtifactDigest(domain, artifact);
  const key = scannedCleanKey(domain, artifact.contentDigest);
  if (!wasScannedClean(key)) scanSealed(artifact);
  rememberScannedClean(key);
}
