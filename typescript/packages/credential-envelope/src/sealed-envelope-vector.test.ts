// The committed cross-language envelopes, reopened by the package that sealed
// them. conformance/vectors/credential-envelope/sealed-envelope.json was written
// by this package's sealEnvelope/rewrapEnvelope under the vector's public dev
// seed; the Python and Rust ports prove they can open it. This file holds the
// TypeScript side to the same cases, so every vector in that directory has a
// consumer in every language and a change to sealing that would strand stored
// envelopes fails here before it reaches a port.

import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { validateAad, type EnvelopeAad } from './aad.js';
import { base64ToBytes, bytesToBase64 } from './base64.js';
import { deserializeEnvelope, openEnvelope, type StoredEnvelope } from './envelope.js';
import { DataKeyNotAuthenticError, EnvelopeDecryptionError } from './errors.js';
import { InMemoryKeyWrapper } from './in-memory-key-wrapper.js';

const VECTOR_PATH = fileURLToPath(new URL('../../../../conformance/vectors/credential-envelope/sealed-envelope.json', import.meta.url));

type Parts = ReadonlyArray<string | number>;
interface SealedCase {
  readonly name: string;
  readonly description: string;
  readonly kekVersion: number;
  readonly stored: StoredEnvelope;
}
interface RejectCase {
  readonly name: string;
  readonly description: string;
  readonly expect: 'EnvelopeDecryptionError' | 'DataKeyNotAuthenticError';
  readonly mutate:
    | { readonly field: 'ciphertext'; readonly from: string; readonly flipByteAtIndex: number }
    | { readonly field: 'kekVersion'; readonly from: string; readonly setTo: number }
    | { readonly field: `aad.${string}`; readonly from: string; readonly setTo: { readonly string: Parts } };
}
interface Vector {
  readonly wrapper: { readonly kekId: string; readonly devSeedHex: string };
  readonly aad: Record<string, { readonly string?: Parts; readonly uint?: number }>;
  readonly expectedPlaintext: { readonly string: Parts };
  readonly cases: ReadonlyArray<SealedCase>;
  readonly mustReject: ReadonlyArray<RejectCase>;
}

const vector = JSON.parse(readFileSync(VECTOR_PATH, 'utf8')) as Vector;

/** The vector's string shape: printable-ASCII chunks and integer codepoints. */
function buildString(parts: Parts): string {
  return parts.map((part) => (typeof part === 'number' ? String.fromCodePoint(part) : part)).join('');
}

const AAD = validateAad(
  Object.fromEntries(Object.entries(vector.aad).map(([name, tagged]) => [name, tagged.string !== undefined ? buildString(tagged.string) : tagged.uint])) as unknown as EnvelopeAad,
);
const EXPECTED_PLAINTEXT = buildString(vector.expectedPlaintext.string);

function hexBytes(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../gu) ?? [], (pair) => Number.parseInt(pair, 16));
}

/** The wrapper the vector was sealed under, rebuilt from its own fields; its seed is public by design. */
function wrapper(devSeed = hexBytes(vector.wrapper.devSeedHex)): InMemoryKeyWrapper {
  return new InMemoryKeyWrapper({ kekId: vector.wrapper.kekId, devSeed });
}

function sealedCase(name: string): SealedCase {
  const found = vector.cases.find((candidate) => candidate.name === name);
  assert.ok(found, `the vector lost the case ${name}`);
  return found;
}

/** A mustReject case's stored envelope and the AAD its caller expects. */
function mutated(mutation: RejectCase['mutate']): { stored: StoredEnvelope; expected: EnvelopeAad } {
  const stored = structuredClone(sealedCase(mutation.from).stored) as StoredEnvelope & Record<string, unknown>;
  if (mutation.field === 'ciphertext') {
    const raw = base64ToBytes(stored.ciphertext);
    raw[mutation.flipByteAtIndex]! ^= 0x01;
    return { stored: { ...stored, ciphertext: bytesToBase64(raw) }, expected: AAD };
  }
  if (mutation.field === 'kekVersion') return { stored: { ...stored, kekVersion: mutation.setTo }, expected: AAD };
  // Rewritten in the stored block AND the caller's expectation, so only the
  // wrap's encryption context can catch it.
  const name = mutation.field.slice('aad.'.length);
  const aad = { ...stored.aad, [name]: buildString(mutation.setTo.string) } as EnvelopeAad;
  return { stored: { ...stored, aad }, expected: validateAad(aad) };
}

describe('cross-language sealed envelope vector', () => {
  for (const testCase of vector.cases) {
    it(`${testCase.name} opens under the vector AAD`, async () => {
      const keys = wrapper();
      // The rewrapped case names generation 2; seeded mode derives it once the wrapper has rotated.
      while (keys.kekVersion < testCase.kekVersion) keys.rotateKek();
      const envelope = deserializeEnvelope(testCase.stored);
      assert.equal(envelope.kekVersion, testCase.kekVersion);
      assert.deepEqual(envelope.aad, AAD, 'the stored aad block round-trips through the wire names');
      assert.equal(new TextDecoder().decode(await openEnvelope(envelope, AAD, keys)), EXPECTED_PLAINTEXT, testCase.description);
    });
  }

  for (const testCase of vector.mustReject) {
    it(`${testCase.name} is rejected with ${testCase.expect}`, async () => {
      const expected = testCase.expect === 'EnvelopeDecryptionError' ? EnvelopeDecryptionError : DataKeyNotAuthenticError;
      const other = expected === EnvelopeDecryptionError ? DataKeyNotAuthenticError : EnvelopeDecryptionError;
      const keys = wrapper();
      keys.rotateKek(); // generation 2 exists, so a forged version is a plausible lie
      const { stored, expected: expectedAad } = mutated(testCase.mutate);
      await assert.rejects(openEnvelope(deserializeEnvelope(stored), expectedAad, keys), (error: unknown) => {
        assert.ok(error instanceof expected, testCase.description);
        assert.ok(!(error instanceof other), testCase.description);
        return true;
      });
    });
  }

  it('the rewrap left the ciphertext byte-identical', () => {
    const first = sealedCase('sealed_v1').stored;
    const second = sealedCase('rewrapped_v2').stored;
    assert.equal(second.ciphertext, first.ciphertext);
    assert.equal(second.nonce, first.nonce);
    assert.notEqual(second.wrappedDek, first.wrappedDek);
    assert.equal(second.createdAt, first.createdAt);
    assert.ok(first.rewrappedAt === null && second.rewrappedAt !== null);
  });

  it('a wrong seed cannot open the committed envelope', async () => {
    const keys = wrapper(new TextEncoder().encode('not-the-seed'));
    await assert.rejects(openEnvelope(deserializeEnvelope(sealedCase('sealed_v1').stored), AAD, keys), DataKeyNotAuthenticError);
  });

  it('still pins the cases it was written to pin', () => {
    assert.deepEqual(vector.cases.map(({ name }) => name), ['sealed_v1', 'rewrapped_v2']);
    assert.deepEqual(vector.mustReject.map(({ name }) => name), ['corrupted_ciphertext', 'forged_kek_version', 'rewritten_aad_tenant']);
    assert.ok([...AAD.tenantId].some((character) => character.codePointAt(0)! > 0x7f));
    assert.ok([...AAD.credentialBindingId].some((character) => character.codePointAt(0)! > 0xffff));
  });
});
