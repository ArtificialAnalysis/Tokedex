import type { ContinuationLookupKey, ContinuationToolCallReplay, ProviderContinuationLease } from '@tokedex/core/ir';
import { assertContinuationNativeWitnessLease, assertCredentialAffinity, cloneProviderContinuationLease, continuationKeyId, parseContinuationNativeWitness, pruneContinuationNativeWitness } from '@tokedex/core/ir';
import { ContinuationLeaseBoundsError } from './request-store.js';

// The bounds every shared lease store enforces, in one place, so a lease
// accepted by one backend is accepted by all of them. The managed worker's
// D1 store enforces the same numbers.

export const MAX_LEASE_BYTES = 64 * 1024;
export const MAX_LOOKUP_KEY_BYTES = 8 * 1024;
export const MAX_LOOKUP_KEYS = 64;

const utf8 = new TextEncoder();

export function leaseByteLength(value: string): number {
  return utf8.encode(value).byteLength;
}

export interface EncodedLookupKey {
  /** The storage id, from `continuationKeyId`. Postgres re-encodes it at its own
 * boundary because the canonical form joins parts with NUL, which `text`
 * cannot hold; a stored id is only ever compared against another stored id. */
  readonly id: string;
  readonly json: string;
}

/** Bound and encode a lease's lookup keys. */
export function encodedLeaseKeys(keys: readonly ContinuationLookupKey[]): EncodedLookupKey[] {
  if (keys.length === 0 || keys.length > MAX_LOOKUP_KEYS) {
    throw new ContinuationLeaseBoundsError('Continuation lease lookup-key count is invalid.');
  }
  return keys.map((key) => {
    const id = continuationKeyId(key);
    const json = JSON.stringify(key);
    if (leaseByteLength(id) > MAX_LOOKUP_KEY_BYTES || leaseByteLength(json) > MAX_LOOKUP_KEY_BYTES) {
      throw new ContinuationLeaseBoundsError('Continuation lease lookup key is too large.');
    }
    return { id, json };
  });
}

/**
 * Encode the keys of a lookup. A lookup is not a lease: a long history names
 * the calls of many leases, so it has no key-count bound, and a key over the
 * per-key bound names nothing, since no lease could hold it.
 */
export function encodedLookupKeys(keys: readonly ContinuationLookupKey[]): EncodedLookupKey[] {
  return keys.flatMap((key) => {
    const id = continuationKeyId(key);
    const json = JSON.stringify(key);
    return leaseByteLength(id) > MAX_LOOKUP_KEY_BYTES || leaseByteLength(json) > MAX_LOOKUP_KEY_BYTES ? [] : [{ id, json }];
  });
}

/**
 * Bound a lease as stored: the lease without its keys, plus the id and the
 * encoded keys. Returns the keyless lease JSON the store persists.
 */
export function assertLeaseBounds(lease: ProviderContinuationLease, keys: readonly EncodedLookupKey[]): string {
  assertCredentialAffinity(lease.credentialAffinity);
  const encoded = JSON.stringify({ ...lease, keys: [] });
  const storedBytes = leaseByteLength(encoded) + leaseByteLength(lease.leaseId) + keys.reduce((total, key) => total + leaseByteLength(key.id) + leaseByteLength(key.json), 0);
  if (storedBytes > MAX_LEASE_BYTES) throw new ContinuationLeaseBoundsError('Continuation lease is too large.');
  assertContinuationNativeWitnessLease(lease);
  return encoded;
}

/** A stored lookup key, validated the way every backend must validate it. */
export function parseContinuationLookupKey(value: unknown): ContinuationLookupKey {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError('Continuation lookup key is malformed.');
  const record = value as Record<string, unknown>;
  if (record['type'] === 'tool_call' && typeof record['callId'] === 'string' && record['callId'].length > 0) {
    return { type: 'tool_call', callId: record['callId'] };
  }
  if (
    record['type'] === 'provider_handle' &&
    typeof record['provider'] === 'string' &&
    record['provider'].length > 0 &&
    typeof record['handle'] === 'string' &&
    record['handle'].length > 0
  ) {
    return { type: 'provider_handle', provider: record['provider'], handle: record['handle'] };
  }
  throw new TypeError('Continuation lookup key is malformed.');
}

const LEASE_REASONS = new Set(['client_tool_calls', 'provider_pause', 'provider_continuation_handle']);

/**
 * A stored lease, validated field by field so a corrupt or older row fails
 * at the read boundary on every backend rather than somewhere downstream.
 * `keys` are validated when present; a backend that stores them apart from
 * the lease passes the keyless JSON and attaches them afterwards.
 */
export function parseContinuationLease(value: string): ProviderContinuationLease {
  const parsed = JSON.parse(value) as unknown;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new TypeError('Continuation lease is malformed.');
  const lease = parsed as Record<string, unknown>;
  assertCredentialAffinity(lease['credentialAffinity']);
  const target = lease['target'];
  if (
    lease['schemaVersion'] !== 1 ||
    typeof lease['leaseId'] !== 'string' ||
    typeof lease['ownerKey'] !== 'string' ||
    typeof lease['publicModelGroup'] !== 'string' ||
    (lease['routerAuthority'] !== undefined && (typeof lease['routerAuthority'] !== 'string' || lease['routerAuthority'].length === 0)) ||
    !LEASE_REASONS.has(String(lease['reason'])) ||
    typeof lease['createdAt'] !== 'number' ||
    typeof lease['expiresAt'] !== 'number' ||
    typeof target !== 'object' ||
    target === null ||
    Array.isArray(target)
  ) {
    throw new TypeError('Continuation lease is malformed.');
  }
  const targetRecord = target as Record<string, unknown>;
  if (
    typeof targetRecord['originDeploymentId'] !== 'string' ||
    typeof targetRecord['providerProfileId'] !== 'string' ||
    typeof targetRecord['provider'] !== 'string' ||
    typeof targetRecord['continuationDomain'] !== 'string' ||
    typeof targetRecord['model'] !== 'string'
  ) {
    throw new TypeError('Continuation lease target is malformed.');
  }
  const keys = Array.isArray(lease['keys']) ? lease['keys'].map(parseContinuationLookupKey) : [];
  const replayItems = lease['replayItems'];
  if (replayItems !== undefined && !Array.isArray(replayItems)) throw new TypeError('Continuation lease replay items are malformed.');
  return { ...(parsed as ProviderContinuationLease), keys, ...(replayItems === undefined ? {} : { replayItems: replayItems as ContinuationToolCallReplay[] }), ...(lease['nativeWitness'] === undefined ? {} : { nativeWitness: parseContinuationNativeWitness(lease['nativeWitness']) }) };
}

/** Drop replay state whose owning lookup key no longer exists, then detach it. */
export function pruneReplayItems(lease: ProviderContinuationLease): ProviderContinuationLease {
  const active = new Set(lease.keys.flatMap((key) => (key.type === 'tool_call' ? [key.callId] : [])));
  const pruned = pruneContinuationNativeWitness({ ...lease, ...(lease.replayItems === undefined ? {} : { replayItems: lease.replayItems.filter((item) => active.has(item.callId)) }) });
  assertContinuationNativeWitnessLease(pruned);
  return cloneProviderContinuationLease(pruned);
}
