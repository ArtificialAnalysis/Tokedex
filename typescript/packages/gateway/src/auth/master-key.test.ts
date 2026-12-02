import { createStoreDocumentCodec } from '../config/store-document.js';
// The master key is stored as a verifier, never as a token.
//
// The suite is deliberately shaped around what an OSS reader would want to
// falsify: (1) the credential still works, (2) a wrong one does not, (3) the
// stored form is not the credential, and (4) obsolete stores remain unchanged
// until explicit authentication recreation. Anything less and "no readable secret at rest" is a claim about the
// prose rather than about the program.

import { afterAll, beforeAll, describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { authenticate } from './authenticate.js';
import { GatewayError } from '@tokedex/engine';
import { MASTER_KEY_MIN_LENGTH, assertMasterKeyLength, assertMasterKeyShapeAllowed, computeMasterKeyVerifier, isMasterKeyVerifier, verifyMasterKey } from './master-key.js';
import { ACCESS_TOKEN_TYPES, mintAccessToken } from './access-token.js';
import { mintToken } from './virtual-key-token.js';
import { VERIFIER_ROOT_ENV } from './verifier-root.js';
import { validateConfig } from '../config/validate-config.js';
import { narrowConfigShape } from '../config/parse.js';
import { requireMasterKey } from '../control-plane/router.js';
import type { GatewayConfig } from '../config/types.js';
import { testEnv } from '../test-env.fixtures.js';

const MASTER = 'master-key-under-test-9f3a';
// ONE env for the whole suite, carrying the pinned verifier root. Every
// verifier computed below and every check against it resolves this map — the
// `process.env` appendages this file used to carry were the same root by luck of
// the preload, not by construction.
const ENV = testEnv();
const MODELS = [{ name: 'fast', provider: 'openai' as const, model: 'gpt-4o-mini', apiKey: 'OPENAI_API_KEY' }];

function configWith(verifier: string): GatewayConfig {
  return {  server: { port: 0, masterKeyVerifier: verifier } };
}

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aa-gw-master-key-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('master key: stored as a verifier', () => {
  it('the stored form is NOT the credential', () => {
    const stored = computeMasterKeyVerifier(MASTER, ENV);
    assert.ok(isMasterKeyVerifier(stored));
    assert.ok(stored.startsWith('hmac1:v1:'));
    // The one thing that matters: the token is not recoverable from, or even
    // present in, what gets persisted.
    assert.ok(!stored.includes(MASTER));
  });

  it('authenticates the master key through the verifier, and rejects a wrong one', () => {
    const config = configWith(computeMasterKeyVerifier(MASTER, ENV));
    assert.deepEqual(authenticate(`Bearer ${MASTER}`, config, ENV), { kind: 'master' });

    // Wrong value, right length; wrong length; near-miss; empty.
    for (const wrong of [`${MASTER}x`, MASTER.slice(0, -1), `${MASTER.slice(0, -1)}Z`, 'x']) {
      assert.throws(() => authenticate(`Bearer ${wrong}`, config, ENV), /invalid API key/, `accepted "${wrong}"`);
    }
  });

  it('the SAME 401 whatever went wrong — no oracle for "is there a master key at all"', () => {
    const configured = configWith(computeMasterKeyVerifier(MASTER, ENV));
    // A store whose verifier is structurally unusable must behave exactly like
    // one whose verifier simply did not match. Distinguishable errors here would
    // tell an attacker which install to keep guessing at.
    const unusable = configWith('hmac1:v1:not-hex');
    const unknownScheme = configWith('scrypt1:v1:deadbeef');

    const message = (fn: () => unknown): string => {
      try {
        fn();
      } catch (err) {
        return (err as Error).message;
      }
      throw new Error('expected a rejection');
    };
    const baseline = message(() => authenticate('Bearer nope', configured, ENV));
    assert.equal(message(() => authenticate('Bearer nope', unusable, ENV)), baseline);
    assert.equal(message(() => authenticate(`Bearer ${MASTER}`, unusable, ENV)), baseline);
    assert.equal(message(() => authenticate(`Bearer ${MASTER}`, unknownScheme, ENV)), baseline);
  });

  it('verifyMasterKey answers only yes/no, and never throws on a broken record', () => {
    const stored = computeMasterKeyVerifier(MASTER, ENV);
    assert.equal(verifyMasterKey(MASTER, stored, ENV), true);
    assert.equal(verifyMasterKey(MASTER, undefined, ENV), false);
    assert.equal(verifyMasterKey(MASTER, '', ENV), false);
    assert.equal(verifyMasterKey(MASTER, MASTER, ENV), false, 'a plaintext record must never verify');
    assert.equal(verifyMasterKey(MASTER, 'hmac1:v1:', ENV), false);
    assert.equal(verifyMasterKey(MASTER, 'garbage', ENV), false);
  });

  it('is namespaced by the verifier root: the same key under another root does not verify', () => {
    const other = { [VERIFIER_ROOT_ENV]: 'b'.repeat(64) };
    const mine = computeMasterKeyVerifier(MASTER, ENV);
    const theirs = computeMasterKeyVerifier(MASTER, other);
    assert.notEqual(mine, theirs);
    // A store copied to a host with a different root fails CLOSED — it does not
    // fall back to some rootless comparison.
    assert.equal(verifyMasterKey(MASTER, theirs, ENV), false);
    assert.equal(verifyMasterKey(MASTER, mine, other), false);
  });

  it('gates the control plane on the verifier too, constant-time', () => {
    const stored = computeMasterKeyVerifier(MASTER, ENV);
    assert.doesNotThrow(() => requireMasterKey(`Bearer ${MASTER}`, stored, ENV));
    assert.throws(() => requireMasterKey(`Bearer ${MASTER}x`, stored, ENV), /requires the master key/);
    // The control plane must never accept the STORED value as a credential —
    // it is in a file an operator may well have read.
    assert.throws(() => requireMasterKey(`Bearer ${stored}`, stored, ENV), /requires the master key/);
  });

  it('the config schema refuses a plaintext master key in either spelling', () => {
    assert.throws(
      () => validateConfig(narrowConfigShape({  server: { port: 0, masterKey: MASTER } }, 't')),
      /server\.masterKeyVerifier is required/
    );
    // …and refuses a plaintext value smuggled in under the NEW name, which is
    // the mistake a hurried migration actually makes.
    assert.throws(
      () => validateConfig(narrowConfigShape({  server: { port: 0, masterKeyVerifier: MASTER } }, 't')),
      /must be a stored verifier/
    );
  });

  // `validateConfig` direct — the embed path, which never passes through the
  // narrower.
  it('the refusals name how to mint a verifier, without inviting the key into the config', () => {
    for (const server of [{ port: 0 }, { port: 0, masterKeyVerifier: MASTER }]) {
      assert.throws(
        () => validateConfig({  server } as unknown as GatewayConfig),
        /computeMasterKeyVerifier/
      );
    }
  });

  it('a store with only a plaintext master key is refused for its missing verifier, without rewriting it', async () => {
    const path = join(dir, 'legacy', 'config.json');
    await mkdir(dirname(path), { recursive: true });
    const original = JSON.stringify({ config: { server: { port: 0, masterKey: MASTER } }, keys: {} }, null, 2);
    await writeFile(path, original);
    const store = { read: async () => createStoreDocumentCodec().parse(await readFile(path, 'utf8'), path).state };
    for (let read = 0; read < 2; read++) {
      await assert.rejects(() => store.read(), /server\.masterKeyVerifier is required/);
      assert.equal(await readFile(path, 'utf8'), original);
    }
  });

  it('a plaintext master key beside the verifier is an unknown field, ignored and never kept', async () => {
    const path = join(dir, 'both', 'config.json');
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      JSON.stringify({
        config: {

          server: { port: 0, masterKey: MASTER, masterKeyVerifier: computeMasterKeyVerifier('something-else', ENV) },
        },
        keys: {},
      })
    );
    const { server } = createStoreDocumentCodec().parse(await readFile(path, 'utf8'), path).state.config;
    assert.deepEqual(server, { port: 0, masterKeyVerifier: computeMasterKeyVerifier('something-else', ENV) });
  });
});

describe('master key shape', () => {
  it('accepts a key that no prefix router would claim, and has nothing to check without the plaintext', () => {
    for (const key of [undefined, MASTER, randomUUID(), 'TOKEDEX_IK_upper-case-is-not-a-prefix', 'aa_ik', 'tokedex_zz_unregistered', 'x_tokedex_ik_suffix']) {
      assert.doesNotThrow(() => assertMasterKeyShapeAllowed(key), String(key));
    }
  });

  it('refuses every access-token and legacy virtual-key prefix without echoing the key', () => {
    const refused = [
      ...ACCESS_TOKEN_TYPES.map((type) => mintAccessToken(type).token),
      ...ACCESS_TOKEN_TYPES.map((type) => `tokedex_${type}_chosen-by-hand`),
      mintToken().token,
    ];
    for (const key of refused) {
      assert.throws(
        () => assertMasterKeyShapeAllowed(key),
        (error: unknown) =>
          error instanceof GatewayError &&
          error.kind === 'Configuration' &&
          !error.message.includes(key) &&
          error.message.includes('tokedex_ik_, tokedex_mk_, tokedex_ss_, tokedex_iv_, tokedex_rs_, tokedex_vk_') &&
          error.message.includes('access-key verification'),
        key.slice(0, 6),
      );
    }
  });
});

describe('master key length', () => {

  it('refuses anything shorter, naming the fix, without echoing the key', () => {
    for (const key of ['short-key', 'x'.repeat(MASTER_KEY_MIN_LENGTH - 1)]) {
      assert.throws(
        () => assertMasterKeyLength(key),
        (error: unknown) =>
          error instanceof GatewayError &&
          error.kind === 'Configuration' &&
          !error.message.includes(key) &&
          error.message.includes('at least 32 characters') &&
          error.message.includes('openssl rand -hex 32'),
        key,
      );
    }
  });
});
