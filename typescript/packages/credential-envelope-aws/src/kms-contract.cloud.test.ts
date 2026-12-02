// [cloud-validation] The same contract, against a REAL KMS endpoint.
//
// WHY THIS FILE EXISTS SEPARATELY. The adapter's unit tests run against an
// in-process stand-in, which proves the adapter sends the right request and
// classifies the right response — but a stand-in cannot prove what AWS actually
// DOES. Two questions in particular are unanswerable without a real endpoint:
//
//   Q1. Does KMS reject `Decrypt` when the EncryptionContext differs from the
//       one used at `GenerateDataKey`? (Everything in the envelope's transplant
//       defence rests on "yes".)
//   Q2. What does a `kms:EncryptionContext` IAM CONDITION denial look like —
//       `AccessDeniedException` or something distinguishable? The adapter's
//       `accessDeniedMeansNotAuthentic` default hangs on this answer.
//
// Run it by pointing at local-kms, LocalStack, or a nonprod AWS key:
//
//   TOKEDEX_KMS_ENDPOINT=http://127.0.0.1:8087 \
//   TOKEDEX_KMS_KEY_ID=<key arn or id> \
//   TOKEDEX_KMS_REGION=us-east-1 \
//   AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… \
//   pnpm exec vitest run --project @tokedex/credential-envelope-aws kms-contract.cloud
//
// Without those variables every test below SKIPS rather than passing silently —
// a green run with no endpoint configured must never be mistaken for evidence.

import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import {
  DataKeyNotAuthenticError,
  openEnvelope,
  rewrapEnvelope,
  sealEnvelope,
  withKekIdentity,
  type EnvelopeAad,
} from '@tokedex/credential-envelope';
import { AwsKmsKeyWrapper } from './aws-kms-key-wrapper.js';

const endpoint = process.env.TOKEDEX_KMS_ENDPOINT;
const keyId = process.env.TOKEDEX_KMS_KEY_ID;
const region = process.env.TOKEDEX_KMS_REGION ?? 'us-east-1';
const accessKeyId = process.env.AWS_ACCESS_KEY_ID ?? 'AKIDLOCALKMS';
const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY ?? 'local-kms-secret';
const configured = endpoint !== undefined && keyId !== undefined;
const skip = configured ? false : 'set TOKEDEX_KMS_ENDPOINT + TOKEDEX_KMS_KEY_ID to run [cloud-validation]';

const AAD: EnvelopeAad = {
  tenantId: 'acme',
  credentialBindingId: 'b-cloud-1',
  providerSlot: 'openai/api-key',
  credentialVersion: 1,
  schemaVersion: 1,
};

function wrapper(kekVersion = 1): AwsKmsKeyWrapper {
  return new AwsKmsKeyWrapper({
    region,
    kekId: keyId ?? 'unset',
    kekVersion,
    credentials: { accessKeyId, secretAccessKey },
    ...(endpoint === undefined ? {} : { endpoint }),
  });
}

describe.skipIf(skip)('[cloud-validation] AWS KMS contract', () => {
  it('round-trips a data key through GenerateDataKey and Decrypt', async () => {
    const secret = new TextEncoder().encode('sk-cloud-validation-round-trip');
    const envelope = await sealEnvelope(secret, AAD, wrapper());
    assert.deepEqual(await openEnvelope(envelope, AAD, wrapper()), secret);
  });

  it('Q1: REJECTS Decrypt when the encryption context does not match', async () => {
    const generated = await wrapper().generateDataKey({ tenantId: 'acme', credentialBindingId: 'b-cloud-1' });
    const wrongContext = withKekIdentity({ tenantId: 'globex', credentialBindingId: 'b-cloud-1' }, keyId ?? 'unset', 1);
    await assert.rejects(wrapper().unwrapDataKey(generated.wrappedKey, wrongContext), DataKeyNotAuthenticError);
  });

  it('Q1b: REJECTS Decrypt when a kekVersion is forged in the context', async () => {
    const secret = new TextEncoder().encode('sk-cloud-validation-kek-lie');
    const envelope = await sealEnvelope(secret, AAD, wrapper(1));
    await assert.rejects(openEnvelope({ ...envelope, kekVersion: 2 }, AAD, wrapper(1)), DataKeyNotAuthenticError);
  });

  it('rejects a transplanted wrapped DEK', async () => {
    const acme = await sealEnvelope(new TextEncoder().encode('sk-acme'), AAD, wrapper());
    const globex = await sealEnvelope(new TextEncoder().encode('sk-globex'), { ...AAD, tenantId: 'globex' }, wrapper());
    await assert.rejects(openEnvelope({ ...acme, wrappedDek: globex.wrappedDek }, AAD, wrapper()), DataKeyNotAuthenticError);
  });

  it('re-wraps through ReEncrypt without touching the ciphertext', async () => {
    const secret = new TextEncoder().encode('sk-cloud-validation-rotation');
    const envelope = await sealEnvelope(secret, AAD, wrapper(1));
    const rotated = await rewrapEnvelope(envelope, wrapper(2));
    assert.equal(rotated.kekVersion, 2);
    assert.deepEqual(rotated.ciphertext, envelope.ciphertext);
    assert.deepEqual(await openEnvelope(rotated, AAD, wrapper(2)), secret);
  });

  // Q2 cannot be asserted from here: it needs an IAM principal whose policy
  // carries a kms:EncryptionContext condition, which is a Terraform concern
  // (docs/credential-custody.md, security acceptance gates), not something the adapter can arrange. When
  // that role exists, run this file with its credentials and record whether a
  // context mismatch surfaces as AccessDeniedException or InvalidCiphertext —
  // that answer decides `accessDeniedMeansNotAuthentic`'s default.
  it.todo('Q2: classify a kms:EncryptionContext IAM condition denial (needs the scoped IAM role)');
});
