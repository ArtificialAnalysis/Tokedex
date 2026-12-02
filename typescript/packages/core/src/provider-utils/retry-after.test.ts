import assert from 'node:assert/strict';
import { test } from 'vitest';
import { parseRetryAfterMilliseconds, parseRetryAfterMs } from '@tokedex/core/provider-utils';
import { RETRY_AFTER_DELAY_CASES, RETRY_AFTER_MS_CASES, RETRY_AFTER_NOW, RETRY_AFTER_REFUSED_CASES } from './retry-after.fixtures.js';

const NOW = RETRY_AFTER_NOW;

test('reads a Retry-After delay as whole or decimal seconds, zero included', () => {
  for (const { value, expectedMs } of RETRY_AFTER_DELAY_CASES) {
    assert.equal(parseRetryAfterMs(value, NOW), expectedMs, JSON.stringify(value));
  }
});


test('reads no Retry-After from a blank, signed, non-decimal or malformed value', () => {
  for (const { value } of [...RETRY_AFTER_REFUSED_CASES, { value: undefined }]) {
    assert.equal(parseRetryAfterMs(value, NOW), undefined, JSON.stringify(value));
  }
});

test('reads Anthropic\'s retry-after-ms as unsigned decimal milliseconds, and nothing else', () => {
  for (const { value, expectedMs } of [...RETRY_AFTER_MS_CASES, { value: undefined, expectedMs: null }]) {
    assert.equal(parseRetryAfterMilliseconds(value), expectedMs ?? undefined, JSON.stringify(value));
  }
});
