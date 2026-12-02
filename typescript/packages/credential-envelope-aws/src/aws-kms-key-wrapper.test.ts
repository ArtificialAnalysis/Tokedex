// Contract tests for the KMS adapter.
//
// These run against an in-process stand-in that speaks the KMS wire protocol and
// enforces encryption context for real (see fake-kms.fixtures.ts). They cover
// the two things the adapter is actually responsible for: sending the right
// request, and classifying the response correctly.
//
// The identical behaviours are re-asserted against a REAL KMS endpoint in
// kms-contract.cloud.test.ts, which runs only when one is configured. See that
// file for what could not be verified here.

import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import {
  DataKeyNotAuthenticError,
  KeyWrapperError,
  openEnvelope,
  sealEnvelope,
  rewrapEnvelope,
  withKekIdentity,
  type EnvelopeAad,
} from '@tokedex/credential-envelope';

import { AwsKmsKeyWrapper, isRetryable } from './aws-kms-key-wrapper.js';
import { createFakeKms } from './fake-kms.fixtures.js';

const KEK_ARN = 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555';
const CREDENTIALS = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' };

const AAD: EnvelopeAad = {
  tenantId: 'acme',
  credentialBindingId: 'b-123',
  providerSlot: 'openai/api-key',
  credentialVersion: 7,
  schemaVersion: 1,
};

function wrapperFor(kms: ReturnType<typeof createFakeKms>, overrides: Record<string, unknown> = {}) {
  return new AwsKmsKeyWrapper({
    region: 'us-east-1',
    kekId: KEK_ARN,
    kekVersion: 1,
    credentials: CREDENTIALS,
    fetchImpl: kms.fetch,
    baseBackoffMs: 1, // keep retry tests fast
    ...overrides,
  });
}

describe('AwsKmsKeyWrapper — requests', () => {
  it('binds its own KEK identity into the encryption context on GenerateDataKey', async () => {
    const kms = createFakeKms({ kekId: KEK_ARN });
    const generated = await wrapperFor(kms).generateDataKey({ tenantId: 'acme' });

    const call = kms.calls[0]!;
    assert.equal(call.operation, 'GenerateDataKey');
    assert.equal(call.body.KeyId, KEK_ARN);
    assert.equal(call.body.NumberOfBytes, 32);
    // The port's contract: the wrapper stamps its identity so an envelope cannot
    // later lie about which key wrapped it.
    assert.deepEqual(call.body.EncryptionContext, { tenantId: 'acme', kekId: KEK_ARN, kekVersion: '1' });
    assert.equal(generated.kekId, KEK_ARN);
    assert.equal(generated.kekVersion, 1);
    assert.equal((generated.plaintextKey as Uint8Array).length, 32);
    assert.ok(generated.wrappedKey.length > 0);
    // Signed, as every KMS call must be.
    assert.match(call.headers['authorization'] ?? '', /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\//);
    assert.equal(call.headers['x-amz-target'], 'TrentService.GenerateDataKey');
  });

  it('pins KeyId on Decrypt to the identity the envelope claims', async () => {
    const kms = createFakeKms({ kekId: KEK_ARN });
    const wrapper = wrapperFor(kms);
    const generated = await wrapper.generateDataKey({ tenantId: 'acme' });
    const context = withKekIdentity({ tenantId: 'acme' }, KEK_ARN, 1);

    const unwrapped = await wrapper.unwrapDataKey(generated.wrappedKey, context);
    assert.deepEqual(unwrapped, generated.plaintextKey);

    const decrypt = kms.calls.find((call) => call.operation === 'Decrypt')!;
    // Without KeyId pinning, KMS infers the key from the blob and a row that
    // lies about kekId still opens. With it, a foreign blob is IncorrectKey.
    assert.equal(decrypt.body.KeyId, KEK_ARN);
    assert.deepEqual(decrypt.body.EncryptionContext, context);
  });

  it('refuses to unwrap when the context carries no KEK identity', async () => {
    const kms = createFakeKms({ kekId: KEK_ARN });
    await assert.rejects(wrapperFor(kms).unwrapDataKey(new Uint8Array([1, 2, 3]), { tenantId: 'acme' }), DataKeyNotAuthenticError);
    assert.equal(kms.calls.length, 0, 'must not call KMS with an identity-free context');
  });

  it('re-wraps through ReEncrypt so the plaintext DEK never returns to us', async () => {
    const kms = createFakeKms({ kekId: KEK_ARN });
    const wrapper = wrapperFor(kms);
    const generated = await wrapper.generateDataKey({ tenantId: 'acme' });
    const source = withKekIdentity({ tenantId: 'acme' }, KEK_ARN, 1);

    const rewrapped = await new AwsKmsKeyWrapper({
      region: 'us-east-1',
      kekId: KEK_ARN,
      kekVersion: 2, // a deliberate rotation generation
      credentials: CREDENTIALS,
      fetchImpl: kms.fetch,
    }).rewrapDataKey(generated.wrappedKey, source, { tenantId: 'acme' });

    const call = kms.calls.find((entry) => entry.operation === 'ReEncrypt')!;
    assert.equal(call.body.SourceKeyId, KEK_ARN);
    assert.deepEqual(call.body.SourceEncryptionContext, source);
    assert.deepEqual(call.body.DestinationEncryptionContext, { tenantId: 'acme', kekId: KEK_ARN, kekVersion: '2' });
    assert.equal(rewrapped.kekVersion, 2);
    // No Plaintext anywhere in the ReEncrypt exchange.
    assert.equal(JSON.stringify(call.body).includes('Plaintext'), false);
  });
});

describe('AwsKmsKeyWrapper — error classification', () => {
  const notAuthentic = ['InvalidCiphertextException', 'IncorrectKeyException', 'NotFoundException'];
  for (const type of notAuthentic) {
    it(`maps ${type} to DataKeyNotAuthenticError and never retries it`, async () => {
      const kms = createFakeKms({ kekId: KEK_ARN, failures: [{ status: 400, type }] });
      const wrapper = wrapperFor(kms);
      await assert.rejects(
        wrapper.unwrapDataKey(new Uint8Array([1]), withKekIdentity({ tenantId: 'acme' }, KEK_ARN, 1)),
        DataKeyNotAuthenticError
      );
      // Exactly one attempt: retrying a tamper alarm is how it becomes a
      // throttling incident instead of a page.
      assert.equal(kms.calls.length, 1);
    });
  }

  it('treats AccessDenied as a wrapper failure by default, and never retries it', async () => {
    const kms = createFakeKms({ kekId: KEK_ARN, failures: [{ status: 400, type: 'AccessDeniedException' }] });
    await assert.rejects(
      wrapperFor(kms).unwrapDataKey(new Uint8Array([1]), withKekIdentity({ tenantId: 'acme' }, KEK_ARN, 1)),
      (error: unknown) => {
        assert.equal(error instanceof KeyWrapperError, true);
        assert.equal(error instanceof DataKeyNotAuthenticError, false);
        assert.equal(isRetryable(error), false);
        return true;
      }
    );
    assert.equal(kms.calls.length, 1);
  });

  it('can be configured to treat AccessDenied as an encryption-context mismatch', async () => {
    const kms = createFakeKms({ kekId: KEK_ARN, failures: [{ status: 400, type: 'AccessDeniedException' }] });
    await assert.rejects(
      wrapperFor(kms, { accessDeniedMeansNotAuthentic: true }).unwrapDataKey(
        new Uint8Array([1]),
        withKekIdentity({ tenantId: 'acme' }, KEK_ARN, 1)
      ),
      DataKeyNotAuthenticError
    );
  });

  it('retries throttling and 5xx, then gives up with a retryable KeyWrapperError', async () => {
    const kms = createFakeKms({
      kekId: KEK_ARN,
      failures: [
        { status: 400, type: 'ThrottlingException' },
        { status: 500, type: 'KMSInternalException' },
      ],
    });
    // Two failures then success, with maxAttempts 3.
    const generated = await wrapperFor(kms).generateDataKey({ tenantId: 'acme' });
    assert.equal(generated.kekVersion, 1);
    assert.equal(kms.calls.length, 3);

    const exhausted = createFakeKms({
      kekId: KEK_ARN,
      failures: [
        { status: 400, type: 'ThrottlingException' },
        { status: 400, type: 'ThrottlingException' },
        { status: 400, type: 'ThrottlingException' },
      ],
    });
    await assert.rejects(wrapperFor(exhausted).generateDataKey({ tenantId: 'acme' }), (error: unknown) => {
      assert.equal(error instanceof KeyWrapperError, true);
      assert.equal(isRetryable(error), true);
      return true;
    });
    assert.equal(exhausted.calls.length, 3);
  });

  it('retries a network failure', async () => {
    const kms = createFakeKms({ kekId: KEK_ARN, failures: [{ status: 0, type: '', network: true }] });
    const generated = await wrapperFor(kms).generateDataKey({ tenantId: 'acme' });
    assert.equal((generated.plaintextKey as Uint8Array).length, 32);
    assert.equal(kms.calls.length, 2);
  });

  it('never downgrades an authenticity failure raised by an injected fetch', async () => {
    // `fetchImpl` is a documented injection point — tests, and Workers that wrap
    // fetch (a signed cache, an own envelope check, a proxy through another lease
    // service). Such a wrapper can legitimately raise an authenticity failure,
    // and the transport catch used to convert EVERYTHING thrown there into a
    // retryable outage, then retry it three times: a forgery alarm silently
    // reclassified as a KMS blip.
    //
    // The error is deliberately a CROSS-COPY one (structurally identical, not
    // `instanceof` ours) because that is the realistic shape — a wrapper built
    // against its own copy of the package. That is also what makes the
    // name-based predicate load-bearing here rather than decorative.
    class ForeignDataKeyNotAuthenticError extends Error {
      constructor() {
        super('wrapper-side authenticity check failed');
        this.name = 'DataKeyNotAuthenticError';
      }
    }
    let attempts = 0;
    const failing = (() => {
      attempts += 1;
      throw new ForeignDataKeyNotAuthenticError();
    }) as unknown as typeof fetch;

    await assert.rejects(
      wrapperFor(createFakeKms({ kekId: KEK_ARN }), { fetchImpl: failing }).unwrapDataKey(
        new Uint8Array([1]),
        withKekIdentity({ tenantId: 'acme' }, KEK_ARN, 1)
      ),
      (error: unknown) => {
        assert.equal((error as Error).name, 'DataKeyNotAuthenticError', 'must surface as an authenticity failure');
        assert.equal(error instanceof KeyWrapperError, false, 'must not be downgraded to an outage');
        return true;
      }
    );
    assert.equal(attempts, 1, 'an authenticity failure must never be retried');
  });

  it('treats a body that dies mid-read as a retryable outage', async () => {
    let attempts = 0;
    const truncating = (async () => {
      attempts += 1;
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () => Promise.reject(new TypeError('terminated')),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    await assert.rejects(
      wrapperFor(createFakeKms({ kekId: KEK_ARN }), { fetchImpl: truncating }).generateDataKey({ tenantId: 'acme' }),
      (error: unknown) => {
        assert.equal(error instanceof KeyWrapperError, true);
        assert.equal(isRetryable(error), true);
        return true;
      }
    );
    assert.equal(attempts, 3, 'a truncated body is transport, so it retries to the attempt limit');
  });

  it('treats a throwing credentials provider as retryable transport', async () => {
    // Leases expire in five minutes, so a hard failure on a transient STS wobble
    // means a renewal that never happens and traffic that gets dropped — when a
    // retry milliseconds later would have worked.
    const kms = createFakeKms({ kekId: KEK_ARN });
    let attempts = 0;
    const flaky = async () => {
      attempts += 1;
      if (attempts < 3) throw new Error('STS unavailable');
      return CREDENTIALS;
    };
    const generated = await wrapperFor(kms, { credentials: flaky }).generateDataKey({ tenantId: 'acme' });
    assert.equal((generated.plaintextKey as Uint8Array).length, 32, 'the call succeeds once credentials resolve');
    assert.equal(attempts, 3);
    assert.equal(kms.calls.length, 1, 'a credentials failure never reaches KMS, so no KMS spend is wasted');

    // Exhausted → a RETRYABLE wrapper failure, so callers can distinguish a
    // credential-service outage from a hard configuration error.
    const alwaysFailing = createFakeKms({ kekId: KEK_ARN });
    await assert.rejects(
      wrapperFor(alwaysFailing, {
        credentials: () => Promise.reject(new Error('STS unavailable')),
      }).generateDataKey({ tenantId: 'acme' }),
      (error: unknown) => {
        assert.equal(error instanceof KeyWrapperError, true);
        assert.equal(isRetryable(error), true);
        assert.match((error as Error).message, /obtain AWS credentials/);
        return true;
      }
    );
    assert.equal(alwaysFailing.calls.length, 0);
  });

  it('does not downgrade an authenticity failure raised by the credentials provider', async () => {
    class ForeignDataKeyNotAuthenticError extends Error {
      constructor() {
        super('credential provider refused: not authentic');
        this.name = 'DataKeyNotAuthenticError';
      }
    }
    const kms = createFakeKms({ kekId: KEK_ARN });
    let attempts = 0;
    await assert.rejects(
      wrapperFor(kms, {
        credentials: () => {
          attempts += 1;
          return Promise.reject(new ForeignDataKeyNotAuthenticError());
        },
      }).generateDataKey({ tenantId: 'acme' }),
      (error: unknown) => {
        assert.equal((error as Error).name, 'DataKeyNotAuthenticError');
        assert.equal(error instanceof KeyWrapperError, false);
        return true;
      }
    );
    assert.equal(attempts, 1);
  });

  it('does not retry a plain 4xx', async () => {
    const kms = createFakeKms({ kekId: KEK_ARN, failures: [{ status: 400, type: 'ValidationException' }] });
    await assert.rejects(wrapperFor(kms).generateDataKey({ tenantId: 'acme' }), (error: unknown) => {
      assert.equal(error instanceof KeyWrapperError, true);
      assert.equal(isRetryable(error), false);
      return true;
    });
    assert.equal(kms.calls.length, 1);
  });
});

describe('AwsKmsKeyWrapper — end to end through the envelope core', () => {
  it('seals and opens an envelope', async () => {
    const kms = createFakeKms({ kekId: KEK_ARN });
    const wrapper = wrapperFor(kms);
    const secret = new TextEncoder().encode('sk-aws-adapter-round-trip');

    const envelope = await sealEnvelope(secret, AAD, wrapper);
    assert.equal(envelope.kekId, KEK_ARN);
    assert.equal(envelope.kekVersion, 1);
    assert.deepEqual(await openEnvelope(envelope, AAD, wrapper), secret);
  });

  it('fails a transplant at the KMS layer, as an alarm rather than an outage', async () => {
    const kms = createFakeKms({ kekId: KEK_ARN });
    const wrapper = wrapperFor(kms);
    const acme = await sealEnvelope(new TextEncoder().encode('sk-acme'), AAD, wrapper);
    const globex = await sealEnvelope(new TextEncoder().encode('sk-globex'), { ...AAD, tenantId: 'globex' }, wrapper);

    // Swapped wrapped DEK: the context no longer matches what it was wrapped
    // under, so KMS refuses — DataKeyNotAuthentic, not KeyWrapperError.
    await assert.rejects(openEnvelope({ ...acme, wrappedDek: globex.wrappedDek }, AAD, wrapper), DataKeyNotAuthenticError);
    // A forged kekVersion is refused the same way.
    await assert.rejects(openEnvelope({ ...acme, kekVersion: 9 }, AAD, wrapper), DataKeyNotAuthenticError);
  });

  it('rotates through ReEncrypt, leaving the ciphertext byte-identical', async () => {
    const kms = createFakeKms({ kekId: KEK_ARN });
    const v1 = wrapperFor(kms);
    const secret = new TextEncoder().encode('sk-rotation');
    const envelope = await sealEnvelope(secret, AAD, v1);

    const v2 = wrapperFor(kms, { kekVersion: 2 });
    const rewrapped = await rewrapEnvelope(envelope, v2);
    assert.equal(rewrapped.kekVersion, 2);
    assert.deepEqual(rewrapped.ciphertext, envelope.ciphertext);
    assert.notDeepEqual(rewrapped.wrappedDek, envelope.wrappedDek);
    assert.deepEqual(await openEnvelope(rewrapped, AAD, v2), secret);
  });

  it('makes ZERO KMS calls when the AAD expectation does not match', async () => {
    // Found by QA and worth pinning: the core refuses an AAD mismatch locally,
    // before any request. So the KMS path cannot be used as a tampering oracle,
    // and probing costs the operator no spend and no rate limit. A future
    // refactor that unwraps first would silently give both away.
    const kms = createFakeKms({ kekId: KEK_ARN });
    const wrapper = wrapperFor(kms);
    const envelope = await sealEnvelope(new TextEncoder().encode('sk-oracle-probe'), AAD, wrapper);
    const callsAfterSeal = kms.calls.length;

    await assert.rejects(openEnvelope(envelope, { ...AAD, tenantId: 'globex' }, wrapper));
    assert.equal(kms.calls.length, callsAfterSeal, 'an AAD mismatch must not reach the KMS at all');
  });

  it('never puts key material or the credential into an error message', async () => {
    const kms = createFakeKms({ kekId: KEK_ARN, failures: [{ status: 400, type: 'InvalidCiphertextException', message: 'nope' }] });
    const wrapper = wrapperFor(kms);
    const error = await wrapper
      .unwrapDataKey(new Uint8Array([1, 2, 3]), withKekIdentity({ tenantId: 'acme' }, KEK_ARN, 1))
      .then(() => null)
      .catch((caught: Error) => caught);
    assert.ok(error instanceof Error);
    assert.equal(/AQIDBA|Plaintext|sk-/.test(`${error.message}${String((error as { cause?: unknown }).cause)}`), false);
  });
});
