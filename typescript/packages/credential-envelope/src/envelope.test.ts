// The Phase 1 negative suite ("Tests to plan for" in the delivery plan),
// run entirely locally against the in-memory wrapper. Every test here is a
// property the AWS KMS implementation must reproduce; none of them needs AWS.

import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import { encryptionContextFromAad, withKekIdentity, type EnvelopeAad } from './aad.js';
import { bytesToBase64 } from './base64.js';
import {
  deserializeEnvelope,
  openEnvelope,
  rewrapEnvelope,
  sealEnvelope,
  serializeEnvelope,
  DEK_BYTES,
  NONCE_BYTES,
  type Envelope,
} from './envelope.js';
import {
  DataKeyNotAuthenticError,
  isDataKeyNotAuthenticError,
  EnvelopeAadMismatchError,
  EnvelopeDecryptionError,
  KeyWrapperError,
  RewrapUnsupportedError,
} from './errors.js';
import { InMemoryKeyWrapper } from './in-memory-key-wrapper.js';
import type { GeneratedDataKey, KeyWrapper, RewrappedDataKey } from './key-wrapper.js';

const ACME: EnvelopeAad = {
  tenantId: 'acme',
  credentialBindingId: 'b-123',
  providerSlot: 'openai/api-key',
  credentialVersion: 7,
  schemaVersion: 1,
};

const GLOBEX: EnvelopeAad = {
  tenantId: 'globex',
  credentialBindingId: 'b-987',
  providerSlot: 'anthropic/api-key',
  credentialVersion: 2,
  schemaVersion: 1,
};

const SECRET = utf8('sk-live-sentinel-0123456789-provider-key');

describe('sealEnvelope / openEnvelope', () => {
  it('round-trips a credential and produces a §9-shaped envelope', async () => {
    const wrapper = new InMemoryKeyWrapper();
    const envelope = await sealEnvelope(SECRET, ACME, wrapper);

    assert.equal(envelope.schemaVersion, 1);
    assert.equal(envelope.algorithm, 'AES-256-GCM');
    assert.equal(envelope.nonce.length, NONCE_BYTES);
    assert.deepEqual(envelope.aad, ACME);
    assert.equal(envelope.kekId, wrapper.kekId);
    assert.equal(envelope.kekVersion, 1);
    assert.equal(envelope.rewrappedAt, null);
    assert.match(envelope.createdAt, /^\d{4}-\d{2}-\d{2}T/);

    const opened = await openEnvelope(envelope, ACME, wrapper);
    assert.deepEqual(opened, SECRET);
  });

  it('never leaves the plaintext credential anywhere in the stored form', async () => {
    const wrapper = new InMemoryKeyWrapper();
    const envelope = await sealEnvelope(SECRET, ACME, wrapper);
    const stored = serializeEnvelope(envelope);

    // Leak scan, the local half of the delivery plan's sentinel sweep.
    const sentinel = new TextDecoder().decode(SECRET);
    const surfaces = [JSON.stringify(stored), JSON.stringify(envelope), bytesToBase64(envelope.ciphertext)];
    for (const surface of surfaces) {
      assert.equal(surface.includes(sentinel), false);
      assert.equal(surface.includes(bytesToBase64(SECRET)), false);
    }

    // …and the storage round-trip is lossless.
    const reopened = await openEnvelope(deserializeEnvelope(JSON.parse(JSON.stringify(stored))), ACME, wrapper);
    assert.deepEqual(reopened, SECRET);
  });

  it('rejects a transplanted ciphertext in both directions', async () => {
    const wrapper = new InMemoryKeyWrapper();
    const acme = await sealEnvelope(SECRET, ACME, wrapper);
    const globex = await sealEnvelope(utf8('sk-globex-key'), GLOBEX, wrapper);

    // Tenant B's ciphertext dropped into tenant A's row (and vice versa): the
    // DEK unwraps — it is A's own row — but the ciphertext is not authentic
    // under A's DEK and AAD.
    await assert.rejects(openEnvelope({ ...acme, ciphertext: globex.ciphertext }, ACME, wrapper), EnvelopeDecryptionError);
    await assert.rejects(openEnvelope({ ...globex, ciphertext: acme.ciphertext }, GLOBEX, wrapper), EnvelopeDecryptionError);
  });

  it('rejects a transplanted wrapped DEK (KMS encryption context)', async () => {
    const wrapper = new InMemoryKeyWrapper();
    const acme = await sealEnvelope(SECRET, ACME, wrapper);
    const globex = await sealEnvelope(utf8('sk-globex-key'), GLOBEX, wrapper);

    // The wrap layer is welded to the same identity, so B's DEK cannot be
    // unwrapped while claiming to be A.
    await assert.rejects(openEnvelope({ ...acme, wrappedDek: globex.wrappedDek }, ACME, wrapper), DataKeyNotAuthenticError);
    await assert.rejects(openEnvelope({ ...globex, wrappedDek: acme.wrappedDek }, GLOBEX, wrapper), DataKeyNotAuthenticError);
  });

  it('rejects an expectation that differs from the envelope in ANY single AAD field', async () => {
    const wrapper = new InMemoryKeyWrapper();
    const envelope = await sealEnvelope(SECRET, ACME, wrapper);

    const mutations: ReadonlyArray<EnvelopeAad> = [
      { ...ACME, tenantId: 'acme-eu' },
      { ...ACME, credentialBindingId: 'b-124' },
      { ...ACME, providerSlot: 'openai/admin-key' },
      { ...ACME, credentialVersion: 8 },
      { ...ACME, schemaVersion: 2 },
    ];
    for (const expected of mutations) {
      await assert.rejects(openEnvelope(envelope, expected, wrapper), EnvelopeAadMismatchError);
    }
  });

  it('rejects an envelope whose aad block was rewritten to match the expectation', async () => {
    const wrapper = new InMemoryKeyWrapper();
    const acme = await sealEnvelope(SECRET, ACME, wrapper);

    // Attacker edits the row's identity columns so the equality check passes.
    // The DEK was wrapped under ACME's encryption context, so the unwrap fails.
    await assert.rejects(openEnvelope({ ...acme, aad: GLOBEX }, GLOBEX, wrapper), DataKeyNotAuthenticError);
  });

  it('rejects a rewritten aad block on the AES-GCM layer alone, with no help from the wrapper', async () => {
    // A context-blind wrapper (hands back the same DEK for any context) strips
    // away the KMS half of the binding, leaving only the ciphertext's own AAD.
    // It still fails — the two layers are independently protective.
    const wrapper = new ContextBlindWrapper();
    const acme = await sealEnvelope(SECRET, ACME, wrapper);

    assert.deepEqual(await openEnvelope(acme, ACME, wrapper), SECRET);
    await assert.rejects(openEnvelope({ ...acme, aad: GLOBEX }, GLOBEX, wrapper), EnvelopeDecryptionError);
  });

  it('rejects an envelope that lies about its kekVersion or kekId', async () => {
    const wrapper = new InMemoryKeyWrapper();
    const envelope = await sealEnvelope(SECRET, ACME, wrapper);
    wrapper.rotateKek(); // so version 2 exists and is a plausible lie

    await assert.rejects(openEnvelope({ ...envelope, kekVersion: 2 }, ACME, wrapper), DataKeyNotAuthenticError);
    await assert.rejects(openEnvelope({ ...envelope, kekVersion: 99 }, ACME, wrapper), DataKeyNotAuthenticError);
    await assert.rejects(
      openEnvelope({ ...envelope, kekId: 'urn:tokedex:in-memory-kek:someone-elses' }, ACME, wrapper),
      DataKeyNotAuthenticError
    );
    // …and the untouched envelope still opens, so the lie is what failed.
    assert.deepEqual(await openEnvelope(envelope, ACME, wrapper), SECRET);
  });

  it('rejects a flipped byte anywhere in the ciphertext', async () => {
    const wrapper = new InMemoryKeyWrapper();
    const envelope = await sealEnvelope(SECRET, ACME, wrapper);
    for (const index of [0, Math.floor(envelope.ciphertext.length / 2), envelope.ciphertext.length - 1]) {
      const ciphertext = Uint8Array.from(envelope.ciphertext);
      ciphertext[index] = (ciphertext[index] ?? 0) ^ 0x01;
      await assert.rejects(openEnvelope({ ...envelope, ciphertext }, ACME, wrapper), EnvelopeDecryptionError);
    }
  });

  it('mints a unique nonce and a unique DEK for every seal (N=500)', async () => {
    const wrapper = new InMemoryKeyWrapper();
    const nonces = new Set<string>();
    const deks = new Set<string>();
    const runs = 500;

    for (let index = 0; index < runs; index += 1) {
      const aad: EnvelopeAad = { ...ACME, credentialBindingId: `b-${index}` };
      const envelope = await sealEnvelope(SECRET, aad, wrapper);
      nonces.add(bytesToBase64(envelope.nonce));
      // Recover the DEK through the port to prove uniqueness — the core never
      // exposes it, and the wrapper keeps no plaintext copy to inspect.
      const context = withKekIdentity(encryptionContextFromAad(aad), envelope.kekId, envelope.kekVersion);
      const dek = await wrapper.unwrapDataKey(envelope.wrappedDek, context);
      assert.equal(dek.length, DEK_BYTES);
      deks.add(bytesToBase64(dek));
    }

    assert.equal(nonces.size, runs, 'nonce reuse detected');
    assert.equal(deks.size, runs, 'DEK reuse detected');
  });
});

describe('rewrapEnvelope', () => {
  it('moves the DEK to the current KEK, leaves the ciphertext byte-identical, and keeps both generations openable', async () => {
    const wrapper = new InMemoryKeyWrapper();
    const original = await sealEnvelope(SECRET, ACME, wrapper);
    assert.equal(original.kekVersion, 1);

    const rotatedTo = wrapper.rotateKek();
    assert.equal(rotatedTo, 2);

    // Before the walk reaches it, a v1 envelope still opens — old generations
    // are retained, exactly as a KMS retains backing keys for decrypt.
    assert.deepEqual(await openEnvelope(original, ACME, wrapper), SECRET);

    const rewrapped = await rewrapEnvelope(original, wrapper);
    assert.equal(rewrapped.kekVersion, 2);
    assert.equal(rewrapped.kekId, original.kekId); // rotation bumps the version, not the identity
    assert.notEqual(rewrapped.rewrappedAt, null);
    assert.deepEqual(rewrapped.ciphertext, original.ciphertext); // customer data untouched
    assert.deepEqual(rewrapped.nonce, original.nonce);
    assert.notDeepEqual(rewrapped.wrappedDek, original.wrappedDek); // …but the wrap moved
    assert.deepEqual(rewrapped.aad, original.aad);
    assert.equal(rewrapped.createdAt, original.createdAt);

    assert.deepEqual(await openEnvelope(rewrapped, ACME, wrapper), SECRET);
    // The pre-rewrap row is still valid too — a rotation walk is not atomic, and
    // a mid-walk reader must not break.
    assert.deepEqual(await openEnvelope(original, ACME, wrapper), SECRET);
  });

  it('still refuses a transplant after a re-wrap', async () => {
    const wrapper = new InMemoryKeyWrapper();
    const acme = await rewrapEnvelope(await sealEnvelope(SECRET, ACME, wrapper), rotated(wrapper));
    const globex = await sealEnvelope(utf8('sk-globex-key'), GLOBEX, wrapper);

    await assert.rejects(openEnvelope({ ...acme, ciphertext: globex.ciphertext }, ACME, wrapper), EnvelopeDecryptionError);
    await assert.rejects(openEnvelope({ ...acme, wrappedDek: globex.wrappedDek }, ACME, wrapper), DataKeyNotAuthenticError);
  });

  it('refuses to re-wrap through a wrapper that cannot rotate', async () => {
    const wrapper = new ContextBlindWrapper(); // no rewrapDataKey
    const envelope = await sealEnvelope(SECRET, ACME, wrapper);
    await assert.rejects(rewrapEnvelope(envelope, wrapper), RewrapUnsupportedError);
  });
});

describe('key wrapper failures', () => {
  it('fails closed when the wrapper cannot mint a DEK — no envelope is produced', async () => {
    const wrapper = new UnavailableWrapper();
    await assert.rejects(sealEnvelope(SECRET, ACME, wrapper), (error: unknown) => {
      assert.equal(error instanceof KeyWrapperError, true);
      assert.match((error as Error).message, /mint a data key/);
      assert.match(String((error as { cause?: Error }).cause?.message), /KMS unreachable/);
      return true;
    });
  });

  it('fails closed when the wrapper cannot unwrap a DEK — no plaintext is produced', async () => {
    const good = new InMemoryKeyWrapper();
    const envelope = await sealEnvelope(SECRET, ACME, good);
    const wrapper = new UnavailableWrapper();

    await assert.rejects(openEnvelope(envelope, ACME, wrapper), (error: unknown) => {
      assert.equal(error instanceof KeyWrapperError, true);
      assert.match((error as Error).message, /unwrap the data key/);
      return true;
    });
    // The envelope is unharmed: a KMS outage is not data loss.
    assert.deepEqual(await openEnvelope(envelope, ACME, good), SECRET);
  });

  it('tells an unavailable KMS apart from an inauthentic wrapped DEK', async () => {
    // Same fail-closed outcome, deliberately different types: one is retryable
    // and one is an alarm. A caller that cannot distinguish them either retries
    // a tampered row forever or pages someone for a transient outage.
    const good = new InMemoryKeyWrapper();
    const envelope = await sealEnvelope(SECRET, ACME, good);

    await assert.rejects(openEnvelope(envelope, ACME, new UnavailableWrapper()), (error: unknown) => {
      assert.equal(error instanceof KeyWrapperError, true);
      assert.equal(error instanceof DataKeyNotAuthenticError, false);
      return true;
    });
    await assert.rejects(openEnvelope({ ...envelope, kekVersion: 42 }, ACME, good), (error: unknown) => {
      assert.equal(error instanceof DataKeyNotAuthenticError, true);
      assert.equal(error instanceof KeyWrapperError, false);
      return true;
    });
  });

  it('still recognises an authenticity failure thrown by a DIFFERENT COPY of this package', async () => {
    // The regression: a bundler or npm tree with two copies of this package
    // gives two distinct error classes, `instanceof` returns false, and a
    // transplant gets reclassified as a retryable outage. Simulated here with a
    // structurally identical error from "another copy".
    class ForeignDataKeyNotAuthenticError extends Error {
      constructor() {
        super('wrapped DEK is not authentic (thrown by another copy of the package)');
        this.name = 'DataKeyNotAuthenticError';
      }
    }
    assert.equal(isDataKeyNotAuthenticError(new ForeignDataKeyNotAuthenticError()), true);
    assert.equal(isDataKeyNotAuthenticError(new Error('something else')), false);
    assert.equal(isDataKeyNotAuthenticError(null), false);

    const foreignWrapper: KeyWrapper = {
      generateDataKey: () => Promise.reject(new ForeignDataKeyNotAuthenticError()),
      unwrapDataKey: () => Promise.reject(new ForeignDataKeyNotAuthenticError()),
    };
    const good = new InMemoryKeyWrapper();
    const envelope = await sealEnvelope(SECRET, ACME, good);

    // Surfaced as-is, NOT re-wrapped into a KeyWrapperError.
    await assert.rejects(openEnvelope(envelope, ACME, foreignWrapper), (error: unknown) => {
      assert.equal(isDataKeyNotAuthenticError(error), true);
      assert.equal(error instanceof KeyWrapperError, false);
      return true;
    });
  });

  it('fails closed when the wrapper cannot re-wrap during rotation', async () => {
    const good = new InMemoryKeyWrapper();
    const envelope = await sealEnvelope(SECRET, ACME, good);
    await assert.rejects(rewrapEnvelope(envelope, new UnavailableWrapper()), KeyWrapperError);
    assert.deepEqual(await openEnvelope(envelope, ACME, good), SECRET);
  });
});

// --- test doubles ------------------------------------------------------------

/** Every call fails, the way a throttled or unreachable KMS behaves. */
class UnavailableWrapper implements KeyWrapper {
  generateDataKey(): Promise<GeneratedDataKey> {
    return Promise.reject(new Error('KMS unreachable'));
  }
  unwrapDataKey(): Promise<Uint8Array> {
    return Promise.reject(new Error('KMS unreachable'));
  }
  rewrapDataKey(): Promise<RewrappedDataKey> {
    return Promise.reject(new Error('KMS unreachable'));
  }
}

/**
 * Ignores the encryption context entirely — a deliberately WEAKER wrapper than
 * any real KMS, used to isolate the AES-GCM AAD layer in one test. Never a model
 * for a real implementation.
 */
class ContextBlindWrapper implements KeyWrapper {
  readonly #dek = new Uint8Array(DEK_BYTES).fill(7);

  generateDataKey(): Promise<GeneratedDataKey> {
    return Promise.resolve({
      plaintextKey: Uint8Array.from(this.#dek),
      wrappedKey: Uint8Array.from(this.#dek),
      kekId: 'urn:tokedex:context-blind-kek',
      kekVersion: 1,
    });
  }

  unwrapDataKey(): Promise<Uint8Array> {
    return Promise.resolve(Uint8Array.from(this.#dek));
  }
}

function rotated(wrapper: InMemoryKeyWrapper): InMemoryKeyWrapper {
  wrapper.rotateKek();
  return wrapper;
}

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}
