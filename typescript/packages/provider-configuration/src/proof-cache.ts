import { createHash } from 'node:crypto';

import { canonicalJson, type JsonValue } from './canonical-json.js';
import { isImmutableUpstreamCapabilityAuthority } from './upstream-capability-authority.js';
import type { UpstreamCapabilityAuthority } from './upstream-capabilities.js';

// Compiling or validating a whole catalogue is a pure function of its JSON
// content and the capability authority it runs against, and it costs seconds.
// A gateway store reads, writes, rebuilds and previews the same sealed closure
// many times, so each proof is kept against the SHA-256 of the canonical bytes
// it proved. A lookup re-canonicalizes the caller's value, so a changed byte
// is a miss and is proved afresh; a declared digest is never trusted. The key
// and the proof both read one plain-data snapshot of the caller's value, so an
// accessor or proxy cannot show them different values; a value that cannot be
// snapshotted is proved in full, uncached. Only an immutable authority, held
// by identity, can share a proof, and a failure is never kept: the next call
// throws again from the full proof.

/** Kept proofs per authority scope. */
export const PROOFS_PER_SCOPE = 4;

type Scope = Map<string, unknown>;

/** The proofs made with no caller authority: the compiler derives one from its input. */
const unscoped: Scope = new Map();
const byAuthority = new WeakMap<UpstreamCapabilityAuthority, Scope>();

let proofs = 0;

/** How many proofs ran in full rather than from a kept result; tests read the difference. */
export function provenInFull(): number {
  return proofs;
}

function scopeFor(authority: UpstreamCapabilityAuthority | undefined): Scope | undefined {
  if (authority === undefined) return unscoped;
  if (!isImmutableUpstreamCapabilityAuthority(authority)) return undefined;
  let scope = byAuthority.get(authority);
  if (scope === undefined) byAuthority.set(authority, scope = new Map());
  return scope;
}

function canonicalSnapshot<Content>(content: Content): { readonly snapshot: Content; readonly text: string } | undefined {
  // A value structured clone or canonical JSON refuses goes to the full proof, which reports it.
  try {
    const snapshot = structuredClone(content);
    return { snapshot, text: canonicalJson(snapshot as JsonValue) };
  } catch {
    return undefined;
  }
}

/**
 * Runs `prove` once per distinct (kind, content, authority, extra) and returns
 * a private copy of its result, so no caller can alter another's proof. On the
 * kept path `prove` receives the snapshot the key was taken from; otherwise it
 * receives the caller's value unchanged.
 */
export function provedOnce<Content, Result>(
  kind: string,
  content: Content,
  authority: UpstreamCapabilityAuthority | undefined,
  extra: readonly JsonValue[],
  prove: (content: Content) => Result,
): Result {
  const scope = scopeFor(authority);
  const canonical = scope === undefined ? undefined : canonicalSnapshot(content);
  if (scope === undefined || canonical === undefined) {
    proofs += 1;
    return prove(content);
  }
  const key = createHash('sha256')
    .update(canonicalJson([kind, ...extra]), 'utf8')
    .update('\0', 'utf8')
    .update(canonical.text, 'utf8')
    .digest('hex');
  if (scope.has(key)) {
    const kept = scope.get(key) as Result;
    // Most recently used last, so the oldest proof is evicted first.
    scope.delete(key);
    scope.set(key, kept);
    return structuredClone(kept);
  }
  proofs += 1;
  const result = prove(canonical.snapshot);
  scope.set(key, structuredClone(result));
  if (scope.size > PROOFS_PER_SCOPE) scope.delete(scope.keys().next().value as string);
  return result;
}

/** A member-only root set as stable key material. */
export function rootsKey(roots: ReadonlySet<string> | undefined): JsonValue {
  return roots === undefined ? null : [...roots].sort();
}

// A verified content digest names exactly one document, so a document whose
// digest has just been recomputed from its own bytes, and matches one already
// scanned clean, needs no second scan. Only verified digests are recorded.

/** Remembered clean scans. */
export const SCANNED_CLEAN_LIMIT = 256;

const scannedClean = new Set<string>();
let scans = 0;

/** How many sealed-document secret scans ran rather than being skipped; tests read the difference. */
export function secretScansRun(): number {
  return scans;
}

export function scannedCleanKey(domain: string, verifiedContentDigest: string): string {
  return `${domain}\0${verifiedContentDigest}`;
}

export function wasScannedClean(key: string): boolean {
  return scannedClean.has(key);
}

export function countSecretScan(): void {
  scans += 1;
}

export function rememberScannedClean(key: string): void {
  scannedClean.delete(key);
  scannedClean.add(key);
  if (scannedClean.size > SCANNED_CLEAN_LIMIT) scannedClean.delete(scannedClean.values().next().value as string);
}
