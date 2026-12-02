// The CANON behaviour. Python and Rust match what
// is asserted here, observably, or they are wrong (phase guardrail: "TS behavior
// is canon — ports match observable behavior exactly").
//
// Every case below is a statement about what a port must reproduce, not about
// how this implementation happens to be written.

import { afterAll, beforeAll, describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { generateKeyId } from './key-id.js';
import { mintToken, parseToken, tokenPreview, SECRET_BYTES, TOKEN_PREFIX } from './virtual-key-token.js';
import {
  computeVerifier,
  isVerifier,
  verifyStored,
  VERIFIER_SCHEME,
} from './credential-verifier.js';
import { mintVirtualKey, verifyAgainstRecords } from './virtual-key-verifier.js';
import {
  ensureVerifierRootIn,
  resetVerifierRootForTests,
  VerifierRootUnavailableError,
  VERIFIER_ROOT_ENV,
  VERIFIER_ROOT_FILE,
} from './verifier-root.js';
import { testEnv } from '../test-env.fixtures.js';

// ONE env for the ordinary cases, carrying the pinned suite root. The
// root a digest is keyed under is an ARGUMENT now, so a case that wants a
// DIFFERENT root passes a different map rather than mutating the process the
// whole suite shares. `process.env` is still pinned below because the custody
// cases exercise the file path this file is the owner of.
const ENV = testEnv();

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'aa-verifier-'));
  // Pin the root so the suite never touches a real state directory, and so
  // every digest below is reproducible.
  process.env[VERIFIER_ROOT_ENV] = 'a'.repeat(64);
  resetVerifierRootForTests();
});
afterAll(() => {
  delete process.env[VERIFIER_ROOT_ENV];
  resetVerifierRootForTests();
  rmSync(root, { recursive: true, force: true });
});

/**
 * The secret half, via the PRODUCTION splitter.
 *
 * Never `token.slice(token.lastIndexOf('_') + 1)`. The secret is base64url and
 * that alphabet INCLUDES `_`, which is exactly why `parseToken` takes everything
 * after the first two separators. The hand-rolled rule disagrees with the real
 * one for ~48% of minted tokens — yielding a short TAIL rather than the
 * 43-character secret, which both weakens every "must not appear" assertion and
 * makes ~1% of runs fail outright when the tail is one or two characters.
 */
function secretHalf(token: string): string {
  const parsed = parseToken(token);
  assert.ok(parsed !== null, 'the minted token must parse — otherwise every assertion using it is vacuous');
  return parsed.secret;
}

describe('virtual-key token format (D1)', () => {
  it('mints tokedex_vk_<keyId>_<secret> with a public ULID and ≥256 bits of secret', () => {
    const { keyId, token } = mintToken();
    assert.ok(token.startsWith(`${TOKEN_PREFIX}${keyId}_`));
    assert.equal(keyId.length, 26, 'ULID');
    assert.match(keyId, /^[0-9A-HJKMNP-TV-Z]{26}$/, 'Crockford base32 — no I, L, O or U');

    const secret = token.slice(`${TOKEN_PREFIX}${keyId}_`.length);
    // base64url of 32 bytes: 43 chars, no padding. The floor is the BYTE count,
    // so a port encoding differently must still carry ≥256 bits.
    assert.ok(Buffer.from(secret, 'base64url').length >= SECRET_BYTES, 'secret carries at least 256 bits');
  });

  it('mints a distinct secret and keyId every time', () => {
    const tokens = new Set<string>();
    const ids = new Set<string>();
    for (let index = 0; index < 200; index += 1) {
      const minted = mintToken();
      tokens.add(minted.token);
      ids.add(minted.keyId);
    }
    assert.equal(tokens.size, 200);
    assert.equal(ids.size, 200);
  });

  it('sorts by mint time, so a listing is chronological without a timestamp column', () => {
    const earlier = generateKeyId(1_700_000_000_000);
    const later = generateKeyId(1_700_000_001_000);
    assert.ok(earlier < later, `${earlier} should sort before ${later}`);
  });

  it('round-trips through parseToken, including a secret containing the separator', () => {
    const { keyId, token } = mintToken();
    const parsed = parseToken(token);
    assert.equal(parsed?.keyId, keyId);
    assert.equal(`${TOKEN_PREFIX}${parsed?.keyId}_${parsed?.secret}`, token);

    // base64url itself uses `_`, so only the FIRST separator after the keyId is
    // structural. A port that splits on every `_` truncates real secrets.
    const withUnderscores = `${TOKEN_PREFIX}${keyId}_abc_def_ghi`;
    assert.equal(parseToken(withUnderscores)?.secret, 'abc_def_ghi');
  });


  it('previews a key by its public id only, with no leading secret characters', () => {
    const { keyId, token } = mintToken();
    const preview = tokenPreview(keyId);
    assert.equal(preview, `${TOKEN_PREFIX}${keyId}_…`);
    const secret = token.slice(preview.length - 1);
    assert.equal(preview.includes(secret), false, 'no part of the secret appears in a preview');
  });
});

describe('verifier storage (D2)', () => {
  it('stores scheme:version:digest and never the token', () => {
    const { token } = mintToken();
    const stored = computeVerifier(token, ENV);
    assert.match(stored, /^hmac1:v1:[0-9a-f]{64}$/);
    assert.equal(stored.includes(token), false);
    // Split with the PRODUCTION splitter (`parseToken`), never `lastIndexOf('_')`:
    // the secret is base64url and its alphabet INCLUDES `_`, so the hand-rolled
    // rule disagrees with the real one for ~48% of minted tokens (see the note in
    // `authenticate.test.ts`).
    const secret = secretHalf(token);
    assert.equal(stored.includes(secret), false, 'the secret must not survive anywhere in the record');
  });

  it('carries a SCHEME discriminator, not merely a version number', () => {
    // D2's rationale: a record must say which construction produced it, so a
    // later scheme is additive rather than a rewrite of every stored value.
    const stored = computeVerifier(mintToken().token, ENV);
    assert.equal(stored.split(':')[0], VERIFIER_SCHEME);
    assert.equal(stored.split(':')[1], 'v1');
    assert.equal(isVerifier(stored), true);
    assert.equal(isVerifier('tokedex_vk_0123_secret'), false, 'a legacy plaintext key is not a verifier');
  });

  it('accepts the right token and rejects everything else', () => {
    const { token } = mintToken();
    const stored = computeVerifier(token, ENV);
    assert.equal(verifyStored(token, stored, ENV), true);
    assert.equal(verifyStored(`${token}x`, stored, ENV), false);
    assert.equal(verifyStored(token.slice(0, -1), stored, ENV), false);
    assert.equal(verifyStored(mintToken().token, stored, ENV), false);
  });

  it('rejects an unknown scheme rather than falling back to a plaintext compare', () => {
    const { token } = mintToken();
    // The dangerous version of "support the old format too": if an unknown
    // discriminator degraded to `stored === token`, a store holding plaintext
    // would authenticate it. It must not.
    assert.equal(verifyStored(token, token, ENV), false);
    assert.equal(verifyStored(token, `plain:v1:${token}`, ENV), false);
    assert.equal(verifyStored(token, `hmac2:v1:${'0'.repeat(64)}`, ENV), false);
    assert.equal(verifyStored(token, '', ENV), false);
    assert.equal(verifyStored(token, 'garbage', ENV), false);
  });

  it('is keyed: the same token under a different root produces a different verifier', () => {
    const { token } = mintToken();
    // Two ROOTS, two env maps — this used to swap `process.env` and reset the
    // memo around the second half. Passing the root makes the swap unnecessary
    // and the case no longer depends on suite-wide mutable state.
    const other = { [VERIFIER_ROOT_ENV]: 'b'.repeat(64) };
    const underFirstRoot = computeVerifier(token, ENV);
    const underSecondRoot = computeVerifier(token, other);
    assert.notEqual(underFirstRoot, underSecondRoot);
    // …and a verifier from the other install does not validate here. This is
    // the property an unsalted digest fails: a stolen store is not checkable
    // without the root.
    assert.equal(verifyStored(token, underFirstRoot, other), false);
  });
});

describe('lookup by keyId, then compare', () => {

  it('refuses a token whose secret belongs to a DIFFERENT record', () => {
    const alpha = mintToken();
    const beta = mintToken();
    const records = [
      { keyId: alpha.keyId, verifier: computeVerifier(alpha.token, ENV) },
      { keyId: beta.keyId, verifier: computeVerifier(beta.token, ENV) },
    ];
    // Rejects because the SECRET differs — alpha's record was computed over
    // alpha's secret and this presents beta's. That is all this construction can
    // observe: `verifyAgainstRecords` looks the record up by keyId FIRST, so a
    // token carrying a foreign secret fails whether or not the keyId is bound
    // into the digest. The keyId-binding property is covered separately, and
    // discriminatingly, in 'the digest binds the keyId, not just the secret'.
    const forged = `${TOKEN_PREFIX}${alpha.keyId}_${secretHalf(beta.token)}`;
    assert.equal(verifyAgainstRecords(forged, records, ENV), undefined);
  });

  // THE keyId-BINDING PROPERTY, isolated so it actually discriminates.
  //
  // The test above uses two independently minted keys, so their SECRETS differ —
  // which means it rejects for the boring reason and passes even if the digest
  // covered only the secret half. Verified by mutation: swapping `digest` to
  // hash `parseToken(token).secret` instead of the whole token left it green.
  //
  // The property is only observable with two tokens sharing ONE secret and
  // differing in keyId. Under a whole-token digest a record for one cannot
  // verify the other; under a secret-only digest it can, which is the forgery
  // this decision exists to prevent.
  it('the digest binds the keyId, not just the secret', () => {
    const sharedSecret = 'A'.repeat(43); // base64url of 32 bytes — a well-formed secret half
    const idA = generateKeyId(1_700_000_000_000);
    const idB = generateKeyId(1_700_000_009_000);
    assert.notEqual(idA, idB);

    const tokenA = `${TOKEN_PREFIX}${idA}_${sharedSecret}`;
    const tokenB = `${TOKEN_PREFIX}${idB}_${sharedSecret}`;
    const recordA = { keyId: idA, verifier: computeVerifier(tokenA, ENV) };

    // Same secret, different id — must NOT verify.
    assert.equal(
      verifyStored(tokenB, recordA.verifier, ENV),
      false,
      'the digest must cover the WHOLE token: a token sharing A’s secret but claiming a different id verified against A’s record'
    );
    // And a record relabelled with B's id must not accept B's token either —
    // this is the form that reaches the property THROUGH the keyId-first lookup.
    const relabelled = { keyId: idB, verifier: recordA.verifier };
    assert.equal(
      verifyAgainstRecords(tokenB, [relabelled], ENV),
      undefined,
      'relabelling a record with a different keyId must not make it match'
    );
    // Sanity: A's own token still verifies, so this is not vacuous.
    assert.equal(verifyStored(tokenA, recordA.verifier, ENV), true);
  });

  it('returns undefined for an unknown keyId, a malformed token, and an empty store', () => {
    const alpha = mintToken();
    const records = [{ keyId: alpha.keyId, verifier: computeVerifier(alpha.token, ENV) }];
    assert.equal(verifyAgainstRecords(mintToken().token, records, ENV), undefined);
    assert.equal(verifyAgainstRecords('not-a-token', records, ENV), undefined);
    assert.equal(verifyAgainstRecords(alpha.token, [], ENV), undefined);
  });
});

// ── THE CROSS-LANGUAGE KNOWN-ANSWER VECTOR ───────────────────────────────────
//
// These four constants are pinned IDENTICALLY in three places, and they must
// move together:
//
//   typescript/packages/gateway/src/auth/virtual-key-verifier.test.ts  (here — CANON)
//   python/tests/gateway/auth/test_virtual_key_verifier.py
//   rust/crates/tokedex-gateway/tests/virtual_key_conformance_vector.rs
//
// REGENERATE THEM WHENEVER ROOT RESOLUTION OR THE DIGEST CONSTRUCTION CHANGES.
// A known-answer vector pins agreement AT THE MOMENT IT WAS WRITTEN. If the
// derivation moves and the vector is not regenerated from canon, it does not
// fail — each language stays self-consistent with its own recorded answer, so
// the vector silently stops testing parity and starts testing history. That is
// the specific way this check expires, and it already happened once: the Python
// vector was written before a change to how the root resolves, and
// nothing re-established it afterwards. (Re-derived 2026-08-04: the value was
// unchanged, because threading `env` to the root altered WHICH root is resolved, not the digest over
// it. Unchanged-on-inspection is not the same as still-guarded.)
//
// COMPANION VECTOR: `verifier-root-normalization.test.ts` pins how the root
// STRING is normalised before it ever reaches the HMAC, and it
// reuses `VECTOR_ROOT`/`VECTOR_TOKEN`/`VECTOR_STORED` below verbatim — so if you
// change any of the three constants here, that file's digest assertions move
// with them and must be updated in all three languages too.
//
// THIS BLOCK IS THE GENERATOR. To regenerate, change nothing and run this file:
// the failure message prints the digest TypeScript produces today. Paste that
// into all three. Do NOT resolve a failure in a PORT by pasting the port's own
// output — that is the direction of drift this vector exists to catch. TS is
// canon; establish which side moved before changing any constant.
const VECTOR_ROOT = 'a'.repeat(64);
/** A hand-written literal. Reproducible in every language; a minted one is not. */
const VECTOR_TOKEN = 'tokedex_vk_01J8XKQ2M3N4P5R6S7T8V9W0XY_TESTSECRETVALUE0123456789abcdefghijkl';
const VECTOR_STORED = 'hmac1:v1:41bf110636683bbdca27aead2cfb5132b6df58889604bec7a0f439d61d32f98a';
/**
 * MINTED BY THIS IMPLEMENTATION, then frozen — so the ports are checked against
 * a real token canon produced rather than one a human typed. Its secret half
 * contains both `_` and `-`, which makes the vector also pin that a port splits
 * on the FIRST separator only; a port that split on every `_` would digest a
 * truncated token and fail here.
 */
const VECTOR_MINTED_TOKEN = 'tokedex_vk_01HF7YAT00ZJAQM5FJ9YJMGY0Z_BZVHGGqp81i_m3CQ8c-_6lwGOteMderKEr1LbVu1Iis';
const VECTOR_MINTED_STORED = 'hmac1:v1:1b0b81027f34c120772bbc59816e3a950bb92d5a0fc9b1c321257e97dd21a49a';

describe('cross-language known-answer vector', () => {
  const env = { [VERIFIER_ROOT_ENV]: VECTOR_ROOT };

  it('produces the pinned digest for both vectors', () => {
    // Canon's own copy of the vector. Without it, the ONLY pin lived in the
    // Python suite — and `.github/workflows/python.yml` does not list
    // `typescript/packages/gateway/**` in its path filters, so a change to TS
    // derivation would not run the lane holding the only guard against it.
    assert.equal(computeVerifier(VECTOR_TOKEN, env), VECTOR_STORED);
    assert.equal(computeVerifier(VECTOR_MINTED_TOKEN, env), VECTOR_MINTED_STORED);
  });

  it('accepts each token against the PINNED verifier, not a freshly computed one', () => {
    // `verifyStored(token, computeVerifier(token, ENV))` would be self-referential:
    // it passes whenever compute and verify agree with each other, which they
    // do by construction even if both drifted away from canon together. The
    // stored side has to be the frozen literal for this to mean anything.
    assert.equal(verifyStored(VECTOR_TOKEN, VECTOR_STORED, env), true);
    assert.equal(verifyStored(VECTOR_MINTED_TOKEN, VECTOR_MINTED_STORED, env), true);
  });

});

describe('mintVirtualKey: the show-once contract', () => {
  it('hands back a token and a storable entry, with no secret in the entry', () => {
    const { token, entry } = mintVirtualKey(undefined, ENV);
    assert.equal(verifyStored(token, entry.verifier, ENV), true);
    const serialized = JSON.stringify(entry);
    assert.equal(serialized.includes(token), false);
    assert.equal(serialized.includes(secretHalf(token)), false);
  });

  it('cannot reproduce a token from what it stored', () => {
    // There is no inverse. Anything that "recovers" a token from an entry would
    // mean the entry was never one-way to begin with — so the only test that can
    // be written here is that minting twice never coincides, and that the entry
    // is the sole survivor.
    const first = mintVirtualKey(undefined, ENV);
    const second = mintVirtualKey(undefined, ENV);
    assert.notEqual(first.token, second.token);
    assert.notEqual(first.entry.verifier, second.entry.verifier);
    assert.equal(verifyStored(second.token, first.entry.verifier, ENV), false);
  });
});


describe('verifier root custody (D2)', () => {

  it('is a SEPARATE file from fingerprint.key', () => {
    // Same primitive, different authority: one pseudonymises telemetry, the
    // other decides whether a bearer token is accepted. Sharing them would let
    // a telemetry-key rotation invalidate every credential in the store.
    assert.notEqual(VERIFIER_ROOT_FILE, 'fingerprint.key');
  });

  it('REFUSES to start on a malformed root rather than overwriting it', () => {
    // The existing verifiers were computed under whatever is in that file.
    // Overwriting destroys the only thing that could ever check them, so this
    // must stop and let a human look — the opposite of the fingerprint key's
    // regenerate-and-warn behaviour, and deliberately so.
    const dir = join(root, 'malformed');
    ensureVerifierRootIn(dir);
    writeFileSync(join(dir, VERIFIER_ROOT_FILE), 'not-a-key', { mode: 0o600 });
    assert.throws(() => ensureVerifierRootIn(dir), VerifierRootUnavailableError);
    assert.equal(readFileSync(join(dir, VERIFIER_ROOT_FILE), 'utf8'), 'not-a-key', 'left untouched');
  });

});

describe('the threaded env reaches the ROOT, not only the flag', () => {
  // THE TEST THAT WAS MISSING. Every existing case here sets `process.env` AND
  // passes a dict, so the root resolved correctly whether or not threading
  // worked — a partial fix passed the whole suite. These deliberately do NOT set
  // `process.env`, so the injected value is the ONLY way to get the right root.
  // THE INJECTED ROOT MUST DIFFER FROM THE PROCESS ONE. If they agree, the test
  // cannot distinguish threaded from not-threaded: it enables the flag via the
  // dict, resolves the root from the process, authenticates successfully, and
  // proves nothing. Do not "tidy" these to match the suite's `'a'.repeat(64)`.
  const INJECTED = { [VERIFIER_ROOT_ENV]: 'd'.repeat(64) };

  it('mints and verifies under a root supplied ONLY through the argument', () => {
    delete process.env[VERIFIER_ROOT_ENV];
    resetVerifierRootForTests();
    try {
      const { token } = mintToken();
      const stored = computeVerifier(token, INJECTED);
      assert.equal(verifyStored(token, stored, INJECTED), true);
    } finally {
      process.env[VERIFIER_ROOT_ENV] = 'a'.repeat(64);
      resetVerifierRootForTests();
    }
  });

  it('is not captured by whichever env called first', () => {
    // The memo used to be a single process-wide value checked BEFORE `env` was
    // read, so call one won permanently. Threading `env` without fixing that
    // would leave a seam honest on the first call and stale on every later one.
    const first = { [VERIFIER_ROOT_ENV]: 'e'.repeat(64) };
    const second = { [VERIFIER_ROOT_ENV]: 'f'.repeat(64) };
    const { token } = mintToken();

    const underFirst = computeVerifier(token, first);
    const underSecond = computeVerifier(token, second);

    assert.notEqual(underFirst, underSecond, 'the second env was ignored — the memo captured the first');
    assert.equal(verifyStored(token, underFirst, first), true);
    assert.equal(verifyStored(token, underFirst, second), false, 'a root must not verify another root’s digest');
  });

});
