import type { ContinuationNativeWitness, ContinuationNativeWitnessBlock, ProviderContinuationLease, ProviderContinuationTarget } from './continuation-types.js';
import { continuationKeyId } from '../internal/continuation-key.js';

const DIGEST = /^sha256:[0-9a-f]{64}$/u;
const HANDLE = /^native-witness:sha256:[0-9a-f]{64}$/u;
const utf8 = new TextEncoder();

function record(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)
    || Object.keys(value).some((key) => !fields.includes(key))) {
    throw new TypeError('Continuation native witness contains malformed fields.');
  }
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0 || utf8.encode(value).byteLength > 8 * 1024) {
    throw new TypeError('Continuation native witness identity is malformed.');
  }
  return value;
}

function digest(value: unknown): string {
  if (typeof value !== 'string' || !DIGEST.test(value)) throw new TypeError('Continuation native witness digest is malformed.');
  return value;
}

function target(value: unknown): ProviderContinuationTarget {
  const parsed = record(value, ['originDeploymentId', 'providerProfileId', 'provider', 'continuationDomain', 'model']);
  return {
    originDeploymentId: text(parsed['originDeploymentId']),
    providerProfileId: text(parsed['providerProfileId']),
    provider: text(parsed['provider']),
    continuationDomain: text(parsed['continuationDomain']),
    model: text(parsed['model']),
  };
}

/** Shape-only parsing also works before a SQL backend attaches its live keys. */
export function parseContinuationNativeWitness(value: unknown): ContinuationNativeWitness {
  const parsed = record(value, ['version', 'dispatchTarget', 'authorityDigest', 'accountDigest', 'blocks']);
  if (parsed['version'] !== 1 || !Array.isArray(parsed['blocks']) || parsed['blocks'].length > 64) {
    throw new TypeError('Continuation native witness version or blocks are malformed.');
  }
  const handles = new Set<string>();
  const blocks = parsed['blocks'].map((value: unknown): ContinuationNativeWitnessBlock => {
    const block = record(value, ['lookupHandle', 'segmentTarget', 'blockDigest', 'echoPrefixDigest']);
    const handle = block['lookupHandle'];
    if (typeof handle !== 'string' || !HANDLE.test(handle) || handles.has(handle)) {
      throw new TypeError('Continuation native witness lookup handles are malformed.');
    }
    handles.add(handle);
    return {
      lookupHandle: handle, segmentTarget: target(block['segmentTarget']),
      blockDigest: digest(block['blockDigest']), echoPrefixDigest: digest(block['echoPrefixDigest']),
    };
  });
  return {
    version: 1, dispatchTarget: target(parsed['dispatchTarget']),
    authorityDigest: digest(parsed['authorityDigest']), accountDigest: digest(parsed['accountDigest']), blocks,
  };
}

/** Put validates correspondence; it must never silently prune a dangling proof. */
export function assertContinuationNativeWitnessLease(lease: ProviderContinuationLease): void {
  if (lease.nativeWitness === undefined) return;
  const witness = parseContinuationNativeWitness(lease.nativeWitness);
  const keys = new Set(lease.keys.map(continuationKeyId));
  for (const block of witness.blocks) {
    if (!keys.has(continuationKeyId({ type: 'provider_handle', provider: block.segmentTarget.provider, handle: block.lookupHandle }))) {
      throw new TypeError('Continuation native witness has no matching lookup key.');
    }
  }
  // The process-local store has no backend byte guard; apply the shared
  // storage budget to new witness records without changing ordinary SDK leases.
  if (lease.keys.length === 0 || lease.keys.length > 64) throw new TypeError('Continuation native witness lookup-key count is invalid.');
  const encodedKeys = lease.keys.map((key) => ({ id: continuationKeyId(key), json: JSON.stringify(key) }));
  if (encodedKeys.some((key) => utf8.encode(key.id).byteLength > 8 * 1024 || utf8.encode(key.json).byteLength > 8 * 1024)) {
    throw new TypeError('Continuation native witness lookup key is too large.');
  }
  const size = utf8.encode(JSON.stringify({ ...lease, nativeWitness: witness, keys: [] })).byteLength
    + utf8.encode(lease.leaseId).byteLength
    + encodedKeys.reduce((total, key) => total + utf8.encode(key.id).byteLength + utf8.encode(key.json).byteLength, 0);
  if (size > 64 * 1024) throw new TypeError('Continuation native witness lease is too large.');
}

/** SQL key tables are authoritative after consume; keep only still-owned proofs. */
export function pruneContinuationNativeWitness(lease: ProviderContinuationLease): ProviderContinuationLease {
  if (lease.nativeWitness === undefined) return lease;
  const witness = parseContinuationNativeWitness(lease.nativeWitness);
  const keys = new Set(lease.keys.map(continuationKeyId));
  return {
    ...lease,
    nativeWitness: { ...witness, blocks: witness.blocks.filter((block) => keys.has(continuationKeyId({ type: 'provider_handle', provider: block.segmentTarget.provider, handle: block.lookupHandle }))) },
  };
}

/** Returned mutable copies cannot rewrite a store's owned observation. */
export function cloneProviderContinuationLease(lease: ProviderContinuationLease): ProviderContinuationLease {
  return { ...structuredClone(lease), ...(lease.nativeWitness === undefined ? {} : { nativeWitness: parseContinuationNativeWitness(lease.nativeWitness) }) };
}
