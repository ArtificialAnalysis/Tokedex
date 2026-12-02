// @tokedex/credential-envelope-aws — AWS KMS behind the KeyWrapper port.
//
//   const wrapper = new AwsKmsKeyWrapper({
//     region: 'us-east-1',
//     kekId: 'arn:aws:kms:us-east-1:123456789012:key/…',  // ARN, never an alias
//     kekVersion: 1,
//     credentials: { accessKeyId, secretAccessKey },
//   });
//   const envelope = await sealEnvelope(secret, aad, wrapper);
//
// Zero dependencies beyond the core package: fetch + WebCrypto, so the same
// build runs in a Cloudflare Worker and in Node 20+.

export { AwsKmsKeyWrapper, isRetryable, type AwsKmsKeyWrapperOptions } from './aws-kms-key-wrapper.js';
export { signRequest, type AwsCredentials, type SignRequestOptions } from './sigv4.js';
