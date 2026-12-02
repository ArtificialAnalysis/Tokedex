// The stub is only useful if it is as STRICT as the KMS it stands in for — a
// permissive stub would make the envelope tests prove nothing. These tests pin
// the two behaviours everything else leans on: context binding and generation
// retention.

import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import { encryptionContextFromAad, withKekIdentity, type EnvelopeAad } from './aad.js';
import { DEK_BYTES } from './envelope.js';
import { InMemoryKeyWrapper } from './in-memory-key-wrapper.js';

const AAD: EnvelopeAad = {
  tenantId: 'acme',
  credentialBindingId: 'b-123',
  providerSlot: 'openai/api-key',
  credentialVersion: 7,
  schemaVersion: 1,
};

const contextFor = (aad: EnvelopeAad, kekId: string, version: number): Record<string, string> =>
  withKekIdentity(encryptionContextFromAad(aad), kekId, version);

describe('InMemoryKeyWrapper', () => {
  it('mints a 256-bit DEK, wraps it, and reports the key identity it used', async () => {
    const wrapper = new InMemoryKeyWrapper({ kekId: 'urn:test:kek' });
    const generated = await wrapper.generateDataKey(encryptionContextFromAad(AAD));

    assert.equal(generated.kekId, 'urn:test:kek');
    assert.equal(generated.kekVersion, 1);
    assert.equal((generated.plaintextKey as Uint8Array).length, DEK_BYTES);
    assert.equal(generated.wrappedKey.length > DEK_BYTES, true); // nonce + tag overhead

    const unwrapped = await wrapper.unwrapDataKey(generated.wrappedKey, contextFor(AAD, 'urn:test:kek', 1));
    assert.deepEqual(unwrapped, generated.plaintextKey);
  });

  it('refuses to unwrap under a different encryption context', async () => {
    const wrapper = new InMemoryKeyWrapper({ kekId: 'urn:test:kek' });
    const generated = await wrapper.generateDataKey(encryptionContextFromAad(AAD));

    const others: ReadonlyArray<EnvelopeAad> = [
      { ...AAD, tenantId: 'globex' },
      { ...AAD, credentialBindingId: 'b-124' },
      { ...AAD, providerSlot: 'anthropic/api-key' },
      { ...AAD, credentialVersion: 8 },
    ];
    for (const other of others) {
      await assert.rejects(wrapper.unwrapDataKey(generated.wrappedKey, contextFor(other, 'urn:test:kek', 1)));
    }
    // Missing the KEK identity entirely is also a mismatch, not a shortcut.
    await assert.rejects(wrapper.unwrapDataKey(generated.wrappedKey, encryptionContextFromAad(AAD)));
  });

  it('refuses a foreign kekId and an unknown kekVersion', async () => {
    const wrapper = new InMemoryKeyWrapper({ kekId: 'urn:test:kek' });
    const generated = await wrapper.generateDataKey(encryptionContextFromAad(AAD));

    await assert.rejects(wrapper.unwrapDataKey(generated.wrappedKey, contextFor(AAD, 'urn:test:other-kek', 1)), /does not hold/);
    await assert.rejects(wrapper.unwrapDataKey(generated.wrappedKey, contextFor(AAD, 'urn:test:kek', 9)), /Unknown KEK version/);
  });

  it('rejects a truncated or corrupted wrapped key', async () => {
    const wrapper = new InMemoryKeyWrapper({ kekId: 'urn:test:kek' });
    const generated = await wrapper.generateDataKey(encryptionContextFromAad(AAD));
    const context = contextFor(AAD, 'urn:test:kek', 1);

    await assert.rejects(wrapper.unwrapDataKey(generated.wrappedKey.subarray(0, 8), context), /truncated/);
    const corrupted = Uint8Array.from(generated.wrappedKey);
    const last = corrupted.length - 1;
    corrupted[last] = (corrupted[last] ?? 0) ^ 0x01;
    await assert.rejects(wrapper.unwrapDataKey(corrupted, context));
  });

  it('retains every previous generation for unwrap after rotation', async () => {
    const wrapper = new InMemoryKeyWrapper({ kekId: 'urn:test:kek' });
    const v1 = await wrapper.generateDataKey(encryptionContextFromAad(AAD));
    assert.equal(wrapper.rotateKek(), 2);
    const v2 = await wrapper.generateDataKey(encryptionContextFromAad(AAD));
    assert.equal(wrapper.rotateKek(), 3);

    assert.equal(v2.kekVersion, 2);
    assert.equal(wrapper.kekVersion, 3);
    assert.deepEqual(await wrapper.unwrapDataKey(v1.wrappedKey, contextFor(AAD, 'urn:test:kek', 1)), v1.plaintextKey);
    assert.deepEqual(await wrapper.unwrapDataKey(v2.wrappedKey, contextFor(AAD, 'urn:test:kek', 2)), v2.plaintextKey);
    // A v1 blob claiming to be v2 selects the wrong generation → hard fail.
    await assert.rejects(wrapper.unwrapDataKey(v1.wrappedKey, contextFor(AAD, 'urn:test:kek', 2)));
  });

  it('re-wraps onto the current generation without changing the DEK', async () => {
    const wrapper = new InMemoryKeyWrapper({ kekId: 'urn:test:kek' });
    const generated = await wrapper.generateDataKey(encryptionContextFromAad(AAD));
    wrapper.rotateKek();

    const rewrapped = await wrapper.rewrapDataKey(
      generated.wrappedKey,
      contextFor(AAD, 'urn:test:kek', 1),
      encryptionContextFromAad(AAD)
    );
    assert.equal(rewrapped.kekVersion, 2);
    assert.equal(rewrapped.kekId, 'urn:test:kek');

    const viaNew = await wrapper.unwrapDataKey(rewrapped.wrappedKey, contextFor(AAD, 'urn:test:kek', 2));
    assert.deepEqual(viaNew, generated.plaintextKey); // same DEK, new wrapping
    assert.notDeepEqual(rewrapped.wrappedKey, generated.wrappedKey);
  });

  it('gives distinct wrappers distinct key material', async () => {
    const a = new InMemoryKeyWrapper({ kekId: 'urn:test:kek' });
    const b = new InMemoryKeyWrapper({ kekId: 'urn:test:kek' });
    const generated = await a.generateDataKey(encryptionContextFromAad(AAD));
    await assert.rejects(b.unwrapDataKey(generated.wrappedKey, contextFor(AAD, 'urn:test:kek', 1)));
  });

  it('defaults to a unique kekId per instance', () => {
    assert.notEqual(new InMemoryKeyWrapper().kekId, new InMemoryKeyWrapper().kekId);
  });

  it('reproduces its KEK generations from a dev seed, so a restart can still unwrap', async () => {
    const devSeed = new TextEncoder().encode('local-spike-seed');
    const before = new InMemoryKeyWrapper({ kekId: 'urn:test:kek', devSeed });
    const generated = await before.generateDataKey(encryptionContextFromAad(AAD));
    before.rotateKek();
    const afterRotation = await before.generateDataKey(encryptionContextFromAad(AAD));

    // A fresh instance — the "restart" — rebuilt from the same seed.
    const after = new InMemoryKeyWrapper({ kekId: 'urn:test:kek', devSeed });
    after.rotateKek(); // replay the rotation history to reach the same generation set
    assert.deepEqual(await after.unwrapDataKey(generated.wrappedKey, contextFor(AAD, 'urn:test:kek', 1)), generated.plaintextKey);
    assert.deepEqual(await after.unwrapDataKey(afterRotation.wrappedKey, contextFor(AAD, 'urn:test:kek', 2)), afterRotation.plaintextKey);

    // A different seed is a different KEK, and an unseeded wrapper is unrelated.
    const other = new InMemoryKeyWrapper({ kekId: 'urn:test:kek', devSeed: new TextEncoder().encode('other-seed') });
    await assert.rejects(other.unwrapDataKey(generated.wrappedKey, contextFor(AAD, 'urn:test:kek', 1)));
    await assert.rejects(
      new InMemoryKeyWrapper({ kekId: 'urn:test:kek' }).unwrapDataKey(generated.wrappedKey, contextFor(AAD, 'urn:test:kek', 1))
    );
  });

  it('still refuses a generation that was never minted, seeded or not', async () => {
    const devSeed = new TextEncoder().encode('local-spike-seed');
    const wrapper = new InMemoryKeyWrapper({ kekId: 'urn:test:kek', devSeed });
    const generated = await wrapper.generateDataKey(encryptionContextFromAad(AAD));
    // Seeding makes generations DERIVABLE, not automatically valid: v5 was never
    // rotated into existence, so claiming it is still a hard failure.
    await assert.rejects(wrapper.unwrapDataKey(generated.wrappedKey, contextFor(AAD, 'urn:test:kek', 5)), /Unknown KEK version/);
  });
});
