import { computeMasterKeyVerifier } from './master-key.js';
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import type { GatewayConfig } from '../config/types.js';
import { GatewayError } from '@tokedex/engine';
import { authenticate } from './authenticate.js';
import { mintToken, parseToken } from './virtual-key-token.js';
import { computeVerifier } from './credential-verifier.js';
import { VERIFIER_ROOT_ENV } from './verifier-root.js';

const ROOT_ENV = { [VERIFIER_ROOT_ENV]: 'c'.repeat(64) };

function configWith(virtualKeys: GatewayConfig['virtualKeys']): GatewayConfig {
  return {

    server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master-secret', ROOT_ENV)},
    ...(virtualKeys === undefined ? {} : { virtualKeys }),
  };
}

function mintV2(allowedModels?: ReadonlyArray<string>) {
  const { keyId, token } = mintToken();
  const entry = {
    keyId,
    verifier: computeVerifier(token, ROOT_ENV),
    ...(allowedModels === undefined ? {} : { allowedModels }),
  };
  return { keyId, token, entry };
}

describe('authenticate: verifier-backed virtual keys', () => {

  it('reports the keyId on success, so callers can log WHICH key without the secret', () => {
    const { keyId, token, entry } = mintV2();
    const result = authenticate(`Bearer ${token}`, configWith([entry]), ROOT_ENV);
    assert.deepEqual(result, { kind: 'virtual', keyId });
  });

  it('gives the SAME rejection for unknown keyId, wrong secret, and malformed token', () => {
    const { keyId, entry } = mintV2();
    const messages = new Set<string>();
    for (const bad of [
      mintV2().token, // valid shape, unknown keyId
      `tokedex_vk_${keyId}_${'A'.repeat(43)}`, // known keyId, wrong secret
      'not-a-token-at-all',
      'tokedex_vk_malformed',
    ]) {
      try {
        authenticate(`Bearer ${bad}`, configWith([entry]), ROOT_ENV);
        assert.fail(`${bad} must not authenticate`);
      } catch (error) {
        assert.ok(error instanceof GatewayError);
        messages.add(error.message);
      }
    }
    // One message for every failure mode: anything else is a probing oracle
    // that tells an attacker which half of their guess was right.
    assert.equal(messages.size, 1, `expected one rejection message, got ${[...messages].join(' | ')}`);
    assert.equal([...messages][0], 'invalid API key');
  });

  it('never echoes the presented token in the rejection', () => {
    const { entry } = mintV2();
    const secretish = 'tokedex_vk_0123456789ABCDEFGHJKMNPQRS_super-secret-value';
    try {
      authenticate(`Bearer ${secretish}`, configWith([entry]), ROOT_ENV);
      assert.fail('must not authenticate');
    } catch (error) {
      assert.equal((error as Error).message.includes('super-secret-value'), false);
    }
  });
});

describe('authenticate: the legacy plaintext path is GONE', () => {
  it('never accepts a raw VERIFIER as a bearer token', () => {
    // The obvious catastrophic bug: someone compares the presented token against
    // the stored field without checking which field it is, and the contents of a
    // stolen store become usable credentials.
    const { entry } = mintV2();
    assert.throws(() => authenticate(`Bearer ${entry.verifier}`, configWith([entry]), ROOT_ENV), GatewayError);
  });

  it('never accepts a keyId alone', () => {
    const { keyId, entry } = mintV2();
    assert.throws(() => authenticate(`Bearer ${keyId}`, configWith([entry]), ROOT_ENV), GatewayError);
    assert.throws(() => authenticate(`Bearer tokedex_vk_${keyId}_`, configWith([entry]), ROOT_ENV), GatewayError);
  });
});

describe('authenticate: master key and header handling', () => {

  it('rejects a missing or malformed Authorization header', () => {
    assert.throws(() => authenticate(undefined, configWith([]), ROOT_ENV), GatewayError);
    assert.throws(() => authenticate('Basic abc', configWith([]), ROOT_ENV), GatewayError);
    assert.throws(() => authenticate('Bearer', configWith([]), ROOT_ENV), GatewayError);
    assert.throws(() => authenticate('Bearer ', configWith([]), ROOT_ENV), GatewayError);
  });

  it('rejects any token when no virtual keys are configured', () => {
    assert.throws(() => authenticate(`Bearer ${mintV2().token}`, configWith(undefined), ROOT_ENV), GatewayError);
  });
});

describe('no path reads a minted token back (D1 "shown exactly once")', () => {
  // Claimed by ENUMERATION, not by assertion: every surface that handles a
  // virtual key is listed here and checked against a live minted token. If a
  // new surface appears, it belongs in this list — an unlisted surface is how
  // "shown once" quietly becomes "shown once, and also in the admin listing".
  it('is absent from the stored record and auth errors', () => {
    const { keyId, token, entry } = mintV2(['fast']);
    const config = configWith([entry]);

    // 1. The stored record itself (what the store file would contain).
    const stored = JSON.stringify(config.virtualKeys);
    assert.equal(stored.includes(token), false, 'store record');

    // 2. A rejection carrying the presented token would be a readback via the
    //    error channel — the shape that made the wave's P1 a P1.
    try {
      authenticate(`Bearer ${token}x`, config, ROOT_ENV);
      assert.fail('must not authenticate');
    } catch (error) {
      const rendered = `${(error as Error).message} ${JSON.stringify(error)}`;
      assert.equal(rendered.includes(token), false, 'auth error');
      // SPLIT WITH THE PRODUCTION SPLITTER, never by hand. The secret half is
      // base64url, whose alphabet INCLUDES `_` — which is why `parseToken` takes
      // the remainder after the first two separators rather than splitting on the
      // last one (`virtual-key-token.ts` says so at the mint site). Splitting on
      // the last one here would check only the tail of about half of all secrets,
      // and a one-character tail can appear in the error message by chance.
      const { secret } = parseToken(token) ?? { secret: '' };
      assert.notEqual(secret, '', 'the minted token must parse — otherwise the next assertion is vacuous');
      assert.equal(rendered.includes(secret), false, 'auth error (secret half)');
    }

    // 5. A SUCCESSFUL authentication returns scope and the public id — never the
    //    credential it just verified.
    const ok = JSON.stringify(authenticate(`Bearer ${token}`, config, ROOT_ENV));
    assert.equal(ok.includes(token), false, 'auth result');
    assert.equal(ok.includes(keyId), true);
  });
});
