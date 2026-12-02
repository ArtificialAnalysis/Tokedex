import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { ProviderContinuationLease } from '@tokedex/core/ir';
import { assertLeaseBounds, encodedLeaseKeys, parseContinuationLease, pruneReplayItems } from './lease-bounds.js';

const digest = `sha256:${'1'.repeat(64)}`;
const lookupHandle = `native-witness:${digest}`;
const target = { originDeploymentId: 'serving', providerProfileId: 'native:test', provider: 'native', continuationDomain: 'account', model: 'target' };
function lease(): ProviderContinuationLease {
  return { schemaVersion: 1, leaseId: 'lease', ownerKey: 'owner', publicModelGroup: 'model', target, reason: 'client_tool_calls',
    keys: [{ type: 'tool_call', callId: 'call' }, { type: 'provider_handle', provider: target.provider, handle: lookupHandle }],
    nativeWitness: { version: 1, dispatchTarget: { ...target, model: 'primary' }, authorityDigest: digest, accountDigest: digest, blocks: [{ lookupHandle, segmentTarget: target, blockDigest: digest, echoPrefixDigest: digest }] },
    createdAt: 100, expiresAt: 200 };
}
describe('stored native witness lease parsing', () => {
  it('parses keyless JSON, then attaches and prunes live keys before correspondence validation', () => {
    const input = { ...lease(), credentialAffinity: digest };
    const encoded = assertLeaseBounds(input, encodedLeaseKeys(input.keys));
    const keyless = parseContinuationLease(encoded);
    assert.deepEqual(keyless.keys, []);
    assert.deepEqual(keyless.nativeWitness, input.nativeWitness);
    const restored = pruneReplayItems({ ...keyless, keys: input.keys });
    assert.deepEqual(restored, input);
    const consumed = pruneReplayItems({ ...keyless, keys: input.keys.slice(0, 1) });
    assert.deepEqual(consumed.nativeWitness, { ...input.nativeWitness, blocks: [] });
    (restored.nativeWitness!.blocks[0]!.segmentTarget as { model: string }).model = 'mutated';
    assert.equal(keyless.nativeWitness!.blocks[0]!.segmentTarget.model, 'target');
  });
  it('rejects malformed stored witness fields and dangling put records without echoing values', () => {
    const input = lease();
    assert.throws(() => parseContinuationLease(JSON.stringify({ ...input, credentialAffinity: 'opaque-token' })), {
      message: 'Continuation credential affinity is malformed.',
    });
    assert.throws(() => parseContinuationLease(JSON.stringify({ ...input, nativeWitness: { ...input.nativeWitness, prompt: 'opaque-token' } })), (error: unknown) => error instanceof TypeError && !error.message.includes('opaque-token'));
    assert.throws(() => assertLeaseBounds({ ...input, keys: input.keys.slice(0, 1) }, encodedLeaseKeys(input.keys.slice(0, 1))), /matching lookup key/);
  });
});
