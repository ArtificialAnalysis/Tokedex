import assert from 'node:assert/strict';
import { test } from 'vitest';

import { validateOperatorBaseUrl } from './address-policy.js';


test('a base URL is refused unless it is a canonical https origin, or private http under the opt-in', () => {
  const off = { allowPrivateNetworkOrigins: false };
  const on = { allowPrivateNetworkOrigins: true };
  for (const [value, policy, reason] of [
    ['not a url', off, /absolute URL/u],
    ['ftp://models.example.com', off, /must use https/u],
    ['http://models.example.com', off, /plain http needs private-network origins/u],
    ['https://user:pass@models.example.com', off, /credentials/u],
    ['https://models.example.com?key=1', off, /query or fragment/u],
    ['https://models.example.com#x', off, /query or fragment/u],
    ['https://models.example.com/', off, /canonical form/u],
    ['https://Models.Example.com', off, /canonical form/u],
    ['https://models.example.com:443', off, /canonical form/u],
    ['https://models.example.com//api', off, /canonical form/u],
    ['https://models.example.com/v1', off, /must not end in \/v1/u],
    ['https://169.254.169.254', on, /blocked/u],
    ['http://169.254.169.254', on, /blocked/u],
    ['http://[::ffff:a9fe:a9fe]', on, /blocked/u],
    ['https://100.100.100.200', on, /blocked/u],
    ['https://127.0.0.1:8000', off, /private-network origins are not enabled/u],
    ['https://10.0.0.8', off, /private-network origins are not enabled/u],
    ['http://8.8.8.8', on, /plain http is allowed only to private-network origins/u],
    ['https://metadata.google.internal', on, /metadata service/u],
    ['https://metadata.google.internal.', on, /must not end with a dot/u],
    ['https://localhost.', off, /must not end with a dot/u],
    ['https://localhost:8000', off, /loopback/u],
    ['https://vllm.localhost', off, /loopback/u],
  ] as const) {
    assert.throws(() => validateOperatorBaseUrl(value, policy), reason, value);
  }
  assert.deepEqual(validateOperatorBaseUrl('https://models.example.com/serving', off), {
    baseUrl: 'https://models.example.com/serving', origin: 'https://models.example.com', scheme: 'https:', hostname: 'models.example.com', port: 443,
  });
  assert.equal(validateOperatorBaseUrl('http://127.0.0.1:8000', on).port, 8000);
  assert.equal(validateOperatorBaseUrl('http://vllm:8000', on).hostname, 'vllm');
  assert.equal(validateOperatorBaseUrl('http://[::1]:11434', on).hostname, '::1');
});
