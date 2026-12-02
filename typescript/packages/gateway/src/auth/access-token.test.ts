import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'vitest';
import {
  MAX_BEARER_AUTHORIZATION_LENGTH,
  isGatewayCredentialToken,
  parseGatewayBearerAuthorization,
} from '@tokedex/ports/gateway-credentials';
import * as grammar from '@tokedex/gateway-dashboard/access-token-grammar';
import {
  ACCESS_TOKEN_LENGTH,
  ACCESS_TOKEN_TYPES,
  BEARER_TOKEN_TYPES,
  LEGACY_VIRTUAL_KEY_PREFIX,
  classifyAccessToken,
  formatAccessToken,
  matchKeySecret,
  matchVerifiers,
  mintAccessToken,
  parseAccessToken,
  type AccessTokenType,
} from './access-token.js';
import type { SnapshotKey, SnapshotSecret } from './access-types.js';
import { VERIFIER_ROOT_ENV, VerifierRootUnavailableError } from './verifier-root.js';
import { generateKeyId } from './key-id.js';
import { TOKEN_PREFIX, parseToken } from './virtual-key-token.js';
import { computeVerifier } from './credential-verifier.js';
import { mintVirtualKey } from './virtual-key-verifier.js';
import { isKeyId } from '../access/contract/ids.js';
import { testEnv } from '../test-env.fixtures.js';

const ENV = testEnv();
const VECTOR = new URL('../../../../../conformance/vectors/access-token/token-v2.json', import.meta.url);

describe('access-token: one grammar for gateway and dashboard', () => {
  it('re-exports the dashboard module rather than restating it', () => {
    assert.equal(parseAccessToken, grammar.parseAccessToken);
    assert.equal(classifyAccessToken, grammar.classifyAccessToken);
    assert.equal(LEGACY_VIRTUAL_KEY_PREFIX, TOKEN_PREFIX);
    assert.equal(classifyAccessToken(mintVirtualKey(undefined, ENV).token), 'vk');
  });

  // The grammar must stay import-free, so it restates the Crockford keyId
  // pattern that `generateKeyId` and the legacy `parseToken` spell out, and the
  // access contract reads from them. Drift would mint keys the grammar cannot
  // parse, or let the contract hold keyIds no token can carry.
  it('agrees with generateKeyId, the legacy parser and the contract on what a keyId is', () => {
    const secret = 'a'.repeat(43);
    const grammarAccepts = (keyId: string): boolean => {
      try {
        formatAccessToken('ik', keyId, secret);
        return true;
      } catch {
        return false;
      }
    };
    for (let run = 0; run < 1000; run += 1) {
      const keyId = generateKeyId(run % 2 === 0 ? undefined : run * 7_919_000);
      assert.ok(grammarAccepts(keyId), keyId);
    }
    const valid = ['0'.repeat(26), 'Z'.repeat(26), generateKeyId(0), generateKeyId(2 ** 48 - 1), `${'0'.repeat(10)}ABCDEFGHJKMNPQRS`, `${'0'.repeat(10)}TVWXYZ0123456789`];
    const invalid = [
      '',
      '0'.repeat(25),
      '0'.repeat(27),
      ...['I', 'L', 'O', 'U', 'a', 'z', '-', '_', 'é'].map((character) => `${'0'.repeat(25)}${character}`),
    ];
    for (const [keyId, expected] of [...valid.map((id) => [id, true] as const), ...invalid.map((id) => [id, false] as const)]) {
      assert.equal(grammarAccepts(keyId), expected, `grammar: ${JSON.stringify(keyId)}`);
      assert.equal(isKeyId(keyId), expected, `contract: ${JSON.stringify(keyId)}`);
      assert.equal(parseToken(`${TOKEN_PREFIX}${keyId}_secret`) !== null, expected, `legacy parser: ${JSON.stringify(keyId)}`);
    }
  });
});

describe('access-token: mint', () => {
  it('mints well-formed, distinct tokens of every type', () => {
    const seen = new Set<string>();
    for (let run = 0; run < 250; run += 1) {
      const type = ACCESS_TOKEN_TYPES[run % ACCESS_TOKEN_TYPES.length]!;
      const minted = mintAccessToken(type);
      assert.equal(minted.token.length, ACCESS_TOKEN_LENGTH);
      assert.equal(minted.type, type);
      const parsed = parseAccessToken(minted.token, [type]);
      assert.ok(parsed !== null);
      assert.equal(parsed.keyId, minted.keyId);
      assert.ok(!minted.keyId.startsWith('0000000000'), 'a real mint never looks like a test token');
      assert.ok(!seen.has(minted.token));
      seen.add(minted.token);
    }
  });


  it('draws secret digits across the whole base62 alphabet', () => {
    const digits = new Set<string>();
    for (let run = 0; run < 200; run += 1) {
      const { token } = mintAccessToken('ik');
      for (const digit of token.slice(38, 81)) digits.add(digit);
    }
    assert.equal(digits.size, 62);
  });

});

describe('access-token: carriers', () => {
  it('1000 minted tokens pass Bearer, x-api-key and x-goog-api-key unchanged', () => {
    for (let run = 0; run < 1000; run += 1) {
      const type: AccessTokenType = BEARER_TOKEN_TYPES[run % BEARER_TOKEN_TYPES.length]!;
      const { token } = mintAccessToken(type);
      const header = `Bearer ${token}`;
      assert.ok(header.length <= MAX_BEARER_AUTHORIZATION_LENGTH);
      const bearer = parseGatewayBearerAuthorization(header);
      assert.equal(bearer, token);
      // x-api-key and x-goog-api-key carry the bare token through the same check.
      assert.equal(isGatewayCredentialToken(token), true);
      assert.notEqual(parseAccessToken(bearer!, [type]), null);
    }
  });
});

describe('access-token: matchVerifiers', () => {
  it('finds the matching generation, and -1 for a miss', () => {
    const current = mintAccessToken('ik');
    const previous = mintAccessToken('ik');
    const verifiers = [computeVerifier(current.token, ENV), computeVerifier(previous.token, ENV)];
    assert.equal(matchVerifiers(current.token, verifiers, ENV), 0);
    assert.equal(matchVerifiers(previous.token, verifiers, ENV), 1);
    assert.equal(matchVerifiers(mintAccessToken('ik').token, verifiers, ENV), -1);
    assert.equal(matchVerifiers(current.token, [], ENV), -1);
  });


  it('still throws on a misconfigured verifier root, as computeVerifier does', () => {
    const { token } = mintAccessToken('ik');
    assert.throws(() => matchVerifiers(token, ['hmac1:v1:00'], { [VERIFIER_ROOT_ENV]: 'not-hex' }), VerifierRootUnavailableError);
  });

  it('reports the first match when a verifier repeats', () => {
    const { token } = mintAccessToken('mk');
    const verifier = computeVerifier(token, ENV);
    assert.equal(matchVerifiers(token, [verifier, verifier], ENV), 0);
  });

  it('never matches a verifier of another scheme, root or token', () => {
    const { token } = mintAccessToken('ik');
    const digest = computeVerifier(token, ENV).slice('hmac1:v1:'.length);
    const otherRoot = { [VERIFIER_ROOT_ENV]: 'b'.repeat(64) };
    assert.equal(matchVerifiers(token, [digest, `hmac2:v1:${digest}`, computeVerifier(token, otherRoot), ''], ENV), -1);
  });

  it('answers -1 for a token outside the carrier grammar without reading the root', () => {
    const unreadable = new Proxy({}, { get: () => { throw new Error('verifier root read'); } });
    for (const token of ['', 'has space', 'a,b', 'é', 'x'.repeat(513)]) {
      assert.equal(matchVerifiers(token, ['hmac1:v1:00'], unreadable), -1);
    }
  });

  it('checks the vector verifiers under the recorded root', () => {
    const vector = JSON.parse(readFileSync(VECTOR, 'utf8')) as {
      readonly root: string;
      readonly valid: ReadonlyArray<{ readonly token: string; readonly verifier: string }>;
    };
    const rootEnv = { [VERIFIER_ROOT_ENV]: vector.root };
    for (const { token, verifier } of vector.valid) {
      assert.equal(computeVerifier(token, rootEnv), verifier);
      assert.equal(matchVerifiers(token, ['hmac1:v1:00', verifier], rootEnv), 1);
    }
  });
});

describe('access-token: matchKeySecret', () => {
  const NOW = 1_800_000_000_000;

  function snapshotKey(keyId: string, overrides: Partial<SnapshotKey>, ...secrets: SnapshotSecret[]): SnapshotKey {
    return {
      keyId,
      type: 'inference',
      status: 'active',
      expiresAtMs: null,
      notAfterMs: null,
      suspended: null,
      secrets,
      modelLayers: [],
      deniedModels: [],
      deniedProviders: [],
      rateLimits: [],
      limitSubject: { keyId },
      attribution: { userId: null, workspaceId: null, principalKind: 'none' },
      owner: { kind: 'none', userId: null, workspaceId: null },
      grants: null,
      ...overrides,
    };
  }

  function secretOf(token: string, generation: number, notAfterMs: number | null = null): SnapshotSecret {
    return { generation, verifier: computeVerifier(token, ENV), notAfterMs };
  }

  it('finds the key and the live generation a token is a secret of', () => {
    const current = mintAccessToken('ik');
    const previous = mintAccessToken('ik');
    const key = snapshotKey(current.keyId, {}, secretOf(current.token, 2), secretOf(previous.token, 1, NOW + 1));
    const keys = new Map([[key.keyId, key]]);
    assert.deepEqual(matchKeySecret(current.token, keys, ['ik'], ENV, NOW), { family: 'ik', key, secret: key.secrets[0] });
    assert.equal(matchKeySecret(mintAccessToken('ik').token, keys, ['ik'], ENV, NOW), undefined, 'an unknown key');
  });

  it('misses a superseded secret once its grace has ended', () => {
    const current = mintAccessToken('ik');
    const graceEnded = snapshotKey(current.keyId, {}, secretOf(current.token, 1, NOW));
    assert.equal(matchKeySecret(current.token, new Map([[current.keyId, graceEnded]]), ['ik'], ENV, NOW), undefined);
  });

  it("misses a key of a type the token's family does not name", () => {
    const inference = mintAccessToken('ik');
    const management = mintAccessToken('mk');
    const keys = new Map([
      [inference.keyId, snapshotKey(inference.keyId, { type: 'management' }, secretOf(inference.token, 1))],
      [management.keyId, snapshotKey(management.keyId, { type: 'management' }, secretOf(management.token, 1))],
    ]);
    assert.equal(matchKeySecret(inference.token, keys, ['ik', 'mk'], ENV, NOW), undefined);
    assert.equal(matchKeySecret(management.token, keys, ['ik'], ENV, NOW), undefined, 'a family not asked for');
    assert.equal(matchKeySecret(management.token, keys, ['ik', 'mk'], ENV, NOW)?.family, 'mk');
  });



  it("does not judge the key's state", () => {
    const { keyId, token } = mintAccessToken('mk');
    const key = snapshotKey(keyId, { type: 'management', status: 'disabled', suspended: 'holder_inactive', notAfterMs: NOW }, secretOf(token, 1));
    assert.equal(matchKeySecret(token, new Map([[keyId, key]]), ['mk'], ENV, NOW)?.key, key);
  });
});
