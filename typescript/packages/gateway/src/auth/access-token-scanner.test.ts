import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'vitest';
import {
  ACCESS_TOKEN_SCANNER_PATTERN,
  ACCESS_TOKEN_TEST_ALLOWLIST_PATTERN,
  ACCESS_TOKEN_TYPES,
  formatAccessToken,
  mintAccessToken,
  type AccessTokenType,
} from './access-token.js';

/** What gitleaks would report for `text`: every rule match not allowlisted. */
function findings(text: string): string[] {
  const allowlist = new RegExp(ACCESS_TOKEN_TEST_ALLOWLIST_PATTERN);
  return [...text.matchAll(new RegExp(ACCESS_TOKEN_SCANNER_PATTERN, 'g'))]
    .map((match) => match[1] ?? '')
    .filter((secret) => !allowlist.test(secret));
}

/** A token that looks minted now: a real key's keyId never starts with ten zeros. */
function realToken(type: AccessTokenType): string {
  return mintAccessToken(type).token;
}

describe('access-token scanner rule', () => {
  it('finds a minted token of every type in the places tokens leak', () => {
    for (const type of ACCESS_TOKEN_TYPES) {
      for (let run = 0; run < 50; run += 1) {
        const token = realToken(type);
        for (const text of [
          token,
          `${token}\n`,
          `Authorization: Bearer ${token}`,
          `OPENAI_API_KEY=${token}`,
          `export AA_KEY_${token}`, // `\b` would miss this: no boundary between `_` and `a`
          `{"apiKey":"${token}"}`,
          `curl -H 'x-api-key: ${token}' http://127.0.0.1`,
          `https://gateway.example/#invite=${token}`,
        ]) {
          assert.deepEqual(findings(text), [token], text);
        }
      }
    }
  });


  it('does not match inside a word', () => {
    const token = realToken('ik');
    for (const prefix of ['x', 'Z', '9', 'foo']) {
      assert.deepEqual(findings(`${prefix}${token}`), [], prefix);
    }
  });

  it('does not match what is not a v2 token', () => {
    const token = realToken('ik');
    assert.deepEqual(findings(token.replace('tokedex_ik_', 'tokedex_vk_')), []);
    assert.deepEqual(findings(token.replace('tokedex_ik_', 'TOKEDEX_IK_')), []);
    assert.deepEqual(findings(token.slice(0, 86)), []);
    assert.deepEqual(findings(`tokedex_ik_${token.slice(11, 37).toLowerCase()}${token.slice(37)}`), []);
    assert.deepEqual(findings('tokedex_ik_<keyId>_…'), []);
  });

  it('allowlists time-0 test tokens, and only them', () => {
    for (const type of ACCESS_TOKEN_TYPES) {
      const test = mintAccessToken(type, 0).token;
      assert.equal(new RegExp(ACCESS_TOKEN_SCANNER_PATTERN).exec(test)?.[1], test, 'the rule itself still matches');
      assert.deepEqual(findings(`key: ${test}`), []);
    }
    // Nine zeros is a real key minted in early 1970, not a test token.
    const nearMiss = formatAccessToken('ik', `000000000${'1'.repeat(17)}`, 'a'.repeat(43));
    assert.deepEqual(findings(nearMiss), [nearMiss]);
  });

  it('finds nothing in the committed token vector, which carries test tokens only', () => {
    const path = 'conformance/vectors/access-token/token-v2.json';
    const text = readFileSync(new URL(`../../../../../${path}`, import.meta.url), 'utf8');
    assert.ok(new RegExp(ACCESS_TOKEN_SCANNER_PATTERN).test(text), `${path} carries tokens the rule sees`);
    assert.deepEqual(findings(text), [], path);
  });
});
