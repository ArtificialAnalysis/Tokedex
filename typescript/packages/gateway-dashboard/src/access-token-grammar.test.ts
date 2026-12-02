import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it } from 'vitest';
import { crc32 as zlibCrc32 } from 'node:zlib';

import {
  ACCESS_TOKEN_LENGTH,
  ACCESS_TOKEN_TYPES,
  BASE62_ALPHABET,
  BEARER_TOKEN_TYPES,
  accessTokenChecksum,
  accessTokenPreview,
  classifyAccessToken,
  crc32,
  formatAccessToken,
  isWellFormedAccessToken,
  parseAccessToken,
  type AccessTokenType,
  type ParsedAccessToken,
} from './access-token-grammar.js';

const VECTOR = new URL('../../../../conformance/vectors/access-token/token-v2.json', import.meta.url);
const KEY_ID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function draw(alphabet: string, length: number): string {
  let out = '';
  for (let index = 0; index < length; index += 1) out += alphabet.charAt(randomInt(alphabet.length));
  return out;
}

function randomToken(type: AccessTokenType = ACCESS_TOKEN_TYPES[randomInt(ACCESS_TOKEN_TYPES.length)]!): { token: string; keyId: string; secret: string } {
  const keyId = draw(KEY_ID_ALPHABET, 26);
  const secret = draw(BASE62_ALPHABET, 43);
  return { token: formatAccessToken(type, keyId, secret), keyId, secret };
}

describe('access-token grammar: purity', () => {
  it('imports nothing, so the dashboard can bundle it and the gateway re-export it as is', () => {
    const source = readFileSync(new URL('./access-token-grammar.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /^\s*import\b/m);
    assert.doesNotMatch(source, /\bimport\s*\(|\brequire\s*\(|\bfrom\s+['"]/);
    assert.doesNotMatch(source, /\b(?:window|document|globalThis|process|Buffer)\b/);
  });
});

describe('access-token grammar: checksum', () => {
  it('is CRC-32/ISO-HDLC: the check value, and zlib crc32 on 10k random ASCII inputs', () => {
    assert.equal(crc32('123456789'), 0xcbf43926);
    assert.equal(crc32(''), 0);
    for (let run = 0; run < 10_000; run += 1) {
      let input = '';
      const length = randomInt(160);
      for (let index = 0; index < length; index += 1) input += String.fromCharCode(randomInt(128));
      assert.equal(crc32(input), zlibCrc32(Buffer.from(input, 'latin1')), JSON.stringify(input));
    }
  });

  it('encodes six base62 digits, big-endian and zero-padded, across the whole CRC range', () => {
    assert.equal(accessTokenChecksum(''), '000000');
    const controlCharacters = Array.from({ length: 64 }, (_, index) => String.fromCharCode(index)).join('');
    for (const text of ['123456789', controlCharacters, 'tokedex_ik_']) {
      const checksum = accessTokenChecksum(text);
      assert.match(checksum, /^[0-9A-Za-z]{6}$/);
      let value = 0;
      for (const digit of checksum) value = value * 62 + BASE62_ALPHABET.indexOf(digit);
      assert.equal(value, crc32(text));
    }
  });

  it('catches every single-character substitution and every adjacent transposition', () => {
    const substitutes = `${BASE62_ALPHABET}_-`;
    for (const type of ACCESS_TOKEN_TYPES) {
      const { token } = randomToken(type);
      for (let index = 0; index < token.length; index += 1) {
        for (const replacement of substitutes) {
          if (replacement === token[index]) continue;
          const mutated = token.slice(0, index) + replacement + token.slice(index + 1);
          assert.equal(parseAccessToken(mutated, ACCESS_TOKEN_TYPES), null, `substitution at ${index}`);
        }
        if (index + 1 < token.length && token[index] !== token[index + 1]) {
          const swapped = token.slice(0, index) + token[index + 1] + token[index] + token.slice(index + 2);
          assert.equal(parseAccessToken(swapped, ACCESS_TOKEN_TYPES), null, `transposition at ${index}`);
        }
      }
    }
  });
});

describe('access-token grammar: parse', () => {
  it('round-trips every registered type under its own accept list', () => {
    for (let run = 0; run < 500; run += 1) {
      const type = ACCESS_TOKEN_TYPES[run % ACCESS_TOKEN_TYPES.length]!;
      const { token, keyId, secret } = randomToken(type);
      assert.equal(token.length, ACCESS_TOKEN_LENGTH);
      assert.deepEqual(parseAccessToken(token, [type]), { type, keyId, secret });
      assert.equal(isWellFormedAccessToken(token), true);
    }
  });

  it('parses session, invite and reset secrets only where the caller accepts that type, never as bearers', () => {
    for (const type of ['ss', 'iv', 'rs'] as const) {
      const { token } = randomToken(type);
      assert.equal(parseAccessToken(token, BEARER_TOKEN_TYPES), null);
      assert.equal(parseAccessToken(token, ['ik']), null);
      assert.equal(parseAccessToken(token, ['mk']), null);
      assert.notEqual(parseAccessToken(token, [type]), null);
    }
    assert.equal(parseAccessToken(randomToken('mk').token, ['ik']), null);
    assert.equal(parseAccessToken(randomToken('ik').token, ['mk']), null);
    assert.equal(parseAccessToken(randomToken('ik').token, []), null);
  });

  it('answers null for every length but 87', () => {
    const { token } = randomToken('ik');
    for (let length = 0; length <= 100; length += 1) {
      if (length === ACCESS_TOKEN_LENGTH) continue;
      const candidate = length <= token.length ? token.slice(0, length) : token + 'A'.repeat(length - token.length);
      assert.equal(parseAccessToken(candidate, ACCESS_TOKEN_TYPES), null, `length ${length}`);
    }
  });

  it('never throws, whatever it is handed', () => {
    const inputs: unknown[] = [undefined, null, 87, {}, [], Symbol.iterator.toString(), 'tokedex_ik_', '\u0000'.repeat(87), '€'.repeat(87)];
    for (let run = 0; run < 2_000; run += 1) {
      const { token } = randomToken();
      const index = randomInt(token.length);
      inputs.push(token.slice(0, index) + String.fromCharCode(randomInt(0x10000)) + token.slice(index + 1));
    }
    for (const input of inputs) {
      assert.doesNotThrow(() => parseAccessToken(input as string, ACCESS_TOKEN_TYPES));
      assert.doesNotThrow(() => classifyAccessToken(input as string));
      assert.doesNotThrow(() => isWellFormedAccessToken(input as string));
    }
  });

  it('refuses to format parts outside the grammar', () => {
    const { keyId, secret } = randomToken('ik');
    assert.throws(() => formatAccessToken('vk' as AccessTokenType, keyId, secret), RangeError);
    assert.throws(() => formatAccessToken('ik', keyId.toLowerCase(), secret), RangeError);
    assert.throws(() => formatAccessToken('ik', keyId, `${secret.slice(1)}-`), RangeError);
    assert.throws(() => formatAccessToken('ik', keyId, secret.slice(1)), RangeError);
  });
});

describe('access-token grammar: classify and preview', () => {
  it('routes by prefix alone', () => {
    for (const type of ACCESS_TOKEN_TYPES) {
      assert.equal(classifyAccessToken(`tokedex_${type}_`), type);
      assert.equal(classifyAccessToken(`tokedex_${type}_not-a-token`), type);
    }
    assert.equal(classifyAccessToken('tokedex_vk_01J9ZX0000000000000000ABCD_secret'), 'vk');
    for (const other of ['', 'aa_ik', 'TOKEDEX_IK_x', 'tokedex-ik_x', 'tokedex_zz_x', 'master-secret', 'tokedex__ik_x', ' tokedex_ik_x']) {
      assert.equal(classifyAccessToken(other), 'other', other);
    }
  });

  it('rejects credentials bearing the old product prefix', () => {
    for (const type of ACCESS_TOKEN_TYPES) {
      const { keyId, secret } = randomToken(type);
      const body = `aa_${type}_${keyId}_${secret}`;
      const token = body + accessTokenChecksum(body);
      assert.equal(classifyAccessToken(token), 'other');
      assert.equal(parseAccessToken(token, [type]), null);
    }
    assert.equal(classifyAccessToken(`aa_vk_${'0'.repeat(26)}_secret`), 'other');
  });

  it('previews the key without a single secret character', () => {
    const { token, keyId } = randomToken('ik');
    const preview = accessTokenPreview('ik', keyId);
    assert.equal(preview, `tokedex_ik_${keyId}_…`);
    assert.ok(token.startsWith(preview.slice(0, -1)));
    assert.equal(preview.length, 'tokedex_ik_'.length + 26 + 2);
  });
});

// The TypeScript side of the cross-language golden. It is emitted through this
// module, so the parse results agree by construction; what this pins is that the
// committed file is the one the module produces, and that the cases which state
// a decision are still there.
describe('conformance/vectors/access-token/token-v2.json', () => {
  interface Vector {
    readonly length: number;
    readonly types: readonly string[];
    readonly bearerTypes: readonly string[];
    readonly base62Alphabet: string;
    readonly checksumCheck: { readonly input: string; readonly crc32: number; readonly checksum: string };
    readonly valid: ReadonlyArray<{
      readonly type: AccessTokenType; readonly keyId: string; readonly secret: string;
      readonly crc32: number; readonly checksum: string; readonly token: string; readonly preview: string;
    }>;
    readonly cases: ReadonlyArray<{
      readonly name: string; readonly token: string; readonly accept: readonly AccessTokenType[];
      readonly expected: ParsedAccessToken | null; readonly wellFormed: boolean; readonly family: string;
    }>;
  }
  const vector = JSON.parse(readFileSync(VECTOR, 'utf8')) as Vector;

  it('states the grammar this module implements', () => {
    assert.equal(vector.length, ACCESS_TOKEN_LENGTH);
    assert.deepEqual(vector.types, ACCESS_TOKEN_TYPES);
    assert.deepEqual(vector.bearerTypes, BEARER_TOKEN_TYPES);
    assert.equal(vector.base62Alphabet, BASE62_ALPHABET);
    assert.equal(crc32(vector.checksumCheck.input), vector.checksumCheck.crc32);
    assert.equal(accessTokenChecksum(vector.checksumCheck.input), vector.checksumCheck.checksum);
  });

  it('valid tokens: checksum, CRC, assembly and preview', () => {
    assert.deepEqual(vector.valid.map((entry) => entry.type), ACCESS_TOKEN_TYPES);
    for (const entry of vector.valid) {
      const body = `tokedex_${entry.type}_${entry.keyId}_${entry.secret}`;
      assert.equal(crc32(body), entry.crc32);
      assert.equal(accessTokenChecksum(body), entry.checksum);
      assert.equal(formatAccessToken(entry.type, entry.keyId, entry.secret), entry.token);
      assert.equal(accessTokenPreview(entry.type, entry.keyId), entry.preview);
      assert.ok(entry.keyId.startsWith('0000000000'), 'vector tokens are time-0 test tokens');
    }
  });

  it('every case parses, validates and classifies as recorded', () => {
    for (const { name, token, accept, expected, wellFormed, family } of vector.cases) {
      assert.deepEqual(parseAccessToken(token, accept), expected, name);
      assert.equal(isWellFormedAccessToken(token), wellFormed, name);
      assert.equal(classifyAccessToken(token), family, name);
    }
  });

  it('keeps the cases that pin a decision', () => {
    const names = new Set(vector.cases.map((entry) => entry.name));
    for (const required of [
      'session-secret-as-bearer',
      'invite-secret-as-bearer',
      'reset-secret-as-bearer',
      'management-key-on-the-inference-plane',
      'inference-key-on-the-control-plane',
      'bad-checksum',
      'lowercase-key-id',
      '86-characters',
      '88-characters',
      'wrong-type-separator',
      'wrong-key-id-separator',
      'non-base62-secret',
      'unregistered-type',
    ]) {
      assert.ok(names.has(required), required);
    }
  });
});
