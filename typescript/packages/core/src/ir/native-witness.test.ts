import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { createInMemoryContinuationLeaseStore, parseContinuationNativeWitness, type ContinuationNativeWitness, type ProviderContinuationLease } from './index.js';

const digest = (value: string) => `sha256:${value.repeat(64)}`;
const handle = (value: string) => `native-witness:${digest(value)}`;
const target = { originDeploymentId: 'target', providerProfileId: 'native:test', provider: 'native', continuationDomain: 'account', model: 'target-model' };
function witness(): ContinuationNativeWitness {
  return {
    version: 1, dispatchTarget: { ...target, originDeploymentId: 'primary', model: 'primary-model' },
    authorityDigest: digest('1'), accountDigest: digest('2'),
    blocks: ['4', '5'].map((value) => ({ lookupHandle: handle(value), segmentTarget: { ...target }, blockDigest: digest(value), echoPrefixDigest: digest('6') })),
  };
}
function lease(): ProviderContinuationLease {
  const nativeWitness = witness();
  return {
    schemaVersion: 1, leaseId: 'native-lease', ownerKey: 'owner', publicModelGroup: 'model', target: { ...target }, reason: 'client_tool_calls',
    keys: [{ type: 'tool_call', callId: 'call' }, ...nativeWitness.blocks.map((block) => ({ type: 'provider_handle' as const, provider: target.provider, handle: block.lookupHandle }))],
    nativeWitness, createdAt: 100, expiresAt: 200,
  };
}

describe('owned native continuation witnesses', () => {
  it('rejects unknown, invalid and duplicate evidence with fixed secret-safe diagnostics', () => {
    const base = witness();
    for (const bad of [
      { ...base, version: 2 }, { ...base, authorityDigest: 'opaque-provider-token' },
      { ...base, 'opaque-provider-token': 'secret' },
      { ...base, dispatchTarget: { ...base.dispatchTarget, credential: 'opaque-provider-token' } },
      { ...base, blocks: [...base.blocks, base.blocks[0]] },
      { ...base, blocks: [{ ...base.blocks[0], segmentIndex: 0 }] },
      { ...base, blocks: [{ ...base.blocks[0], lookupHandle: 'opaque-provider-token' }] },
      { ...base, blocks: [{ ...base.blocks[0], blockDigest: digest('A') }] },
      { ...base, blocks: [{ ...base.blocks[0], prompt: 'opaque-provider-token' }] },
      { ...base, blocks: [{ ...base.blocks[0], segmentTarget: { ...target, model: '' } }] },
    ]) assert.throws(() => parseContinuationNativeWitness(bad), (error: unknown) => error instanceof TypeError && !error.message.includes('opaque-provider-token'));
  });
  it('parses at most sixty-four witness blocks', () => {
    const base = witness();
    const blocks = (count: number) => Array.from({ length: count }, (_, index) => ({ ...base.blocks[0]!, lookupHandle: `native-witness:sha256:${index.toString(16).padStart(64, '0')}` }));
    assert.equal(parseContinuationNativeWitness({ ...base, blocks: blocks(64) }).blocks.length, 64);
    assert.throws(() => parseContinuationNativeWitness({ ...base, blocks: blocks(65) }), /blocks are malformed/);
  });
  it('requires exact provider-handle correspondence at put rather than pruning invalid proofs', async () => {
    const store = createInMemoryContinuationLeaseStore({ now: () => 150 });
    const valid = lease();
    await store.put(valid);
    for (const keys of [valid.keys.slice(0, 1), valid.keys.map((key) => key.type === 'provider_handle' ? { ...key, provider: 'another-provider' } : key)]) {
      await assert.rejects(store.put({ ...valid, keys }), /matching lookup key/);
    }
    assert.deepEqual(await store.resolve({ ownerKey: valid.ownerKey, publicModelGroup: valid.publicModelGroup, keys: valid.keys }), [valid]);
  });
  it('detaches input and each returned record so mutation cannot rewrite custody', async () => {
    const store = createInMemoryContinuationLeaseStore({ now: () => 150 });
    const input = lease();
    const expected = structuredClone(input);
    const lookup = { ownerKey: input.ownerKey, publicModelGroup: input.publicModelGroup, keys: structuredClone(input.keys) };
    await store.put(input);
    (input.target as { model: string }).model = 'changed input';
    (input.nativeWitness!.blocks[0]!.segmentTarget as { model: string }).model = 'changed input';
    const found = (await store.resolve(lookup))[0]!;
    assert.deepEqual(found, expected);
    (found.nativeWitness!.dispatchTarget as { model: string }).model = 'changed output';
    (found.nativeWitness!.blocks[0] as { blockDigest: string }).blockDigest = digest('9');
    (found.keys[0] as { callId: string }).callId = 'changed output';
    assert.deepEqual(await store.resolve(lookup), [expected]);
  });
});
