// Checked against AWS's published SigV4 test suite. A hand-rolled signer is
// only defensible if it reproduces the official vectors exactly — otherwise the
// first sign of trouble is a 403 from production KMS.

import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import { signRequest } from './sigv4.js';

// aws-sig-v4-test-suite, `get-vanilla`: the canonical smoke test for the whole
// derivation chain (kSecret → kDate → kRegion → kService → kSigning).
const SUITE_CREDENTIALS = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' };
const SUITE_DATE = new Date('2015-08-30T12:36:00Z');

describe('signRequest', () => {
  it('reproduces the published get-vanilla vector', async () => {
    const headers = await signRequest({
      credentials: SUITE_CREDENTIALS,
      region: 'us-east-1',
      service: 'service',
      method: 'GET',
      url: 'https://example.amazonaws.com/',
      headers: {},
      body: '',
      now: SUITE_DATE,
    });

    assert.equal(
      headers['authorization'],
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, ' +
        'SignedHeaders=host;x-amz-date, ' +
        'Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31'
    );
    assert.equal(headers['x-amz-date'], '20150830T123600Z');
    assert.equal(headers['host'], 'example.amazonaws.com');
  });

  it('signs the payload, so a tampered body invalidates the signature', async () => {
    const sign = (body: string) =>
      signRequest({
        credentials: SUITE_CREDENTIALS,
        region: 'us-east-1',
        service: 'kms',
        method: 'POST',
        url: 'https://kms.us-east-1.amazonaws.com/',
        headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': 'TrentService.Decrypt' },
        body,
        now: SUITE_DATE,
      });

    const original = await sign('{"CiphertextBlob":"AAA="}');
    const tampered = await sign('{"CiphertextBlob":"BBB="}');
    assert.notEqual(original['authorization'], tampered['authorization']);
  });

  it('signs every header it sends, including the KMS target and any session token', async () => {
    const headers = await signRequest({
      credentials: { ...SUITE_CREDENTIALS, sessionToken: 'session-token-value' },
      region: 'eu-west-1',
      service: 'kms',
      method: 'POST',
      url: 'https://kms.eu-west-1.amazonaws.com/',
      headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': 'TrentService.GenerateDataKey' },
      body: '{}',
      now: SUITE_DATE,
    });

    const signed = /SignedHeaders=([^,]+)/.exec(headers['authorization'] ?? '')?.[1]?.split(';') ?? [];
    assert.deepEqual(signed, ['content-type', 'host', 'x-amz-date', 'x-amz-security-token', 'x-amz-target']);
    assert.equal(headers['x-amz-security-token'], 'session-token-value');
    // Every signed header must actually be present in what we send, or the
    // service recomputes a different canonical request and rejects us.
    for (const name of signed) assert.ok(name in headers, `signed header ${name} is missing from the request`);
  });

  it('scopes the signature to date, region, and service', async () => {
    const base = {
      credentials: SUITE_CREDENTIALS,
      method: 'POST',
      url: 'https://kms.us-east-1.amazonaws.com/',
      headers: {},
      body: '{}',
      now: SUITE_DATE,
    } as const;
    const one = await signRequest({ ...base, region: 'us-east-1', service: 'kms' });
    const otherRegion = await signRequest({ ...base, region: 'eu-west-1', service: 'kms' });
    const otherService = await signRequest({ ...base, region: 'us-east-1', service: 'lambda' });
    const otherDay = await signRequest({ ...base, region: 'us-east-1', service: 'kms', now: new Date('2015-08-31T12:36:00Z') });

    const signatures = new Set([one, otherRegion, otherService, otherDay].map((headers) => headers['authorization']));
    assert.equal(signatures.size, 4, 'signature must change with region, service, and date');
  });
});
