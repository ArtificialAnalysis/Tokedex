# @tokedex/credential-envelope-aws

AWS KMS behind the `KeyWrapper` port from `@tokedex/credential-envelope`.
No SDK, no dependencies beyond the core package: `fetch` + WebCrypto, so the
same build runs in a Cloudflare Worker and in Node.js.

```ts
const wrapper = new AwsKmsKeyWrapper({
  region: 'us-east-1',
  kekId: 'arn:aws:kms:us-east-1:123456789012:key/…', // ARN, never an alias
  kekVersion: 1,
  credentials: { accessKeyId, secretAccessKey },
});
const envelope = await sealEnvelope(secret, aad, wrapper);
```

## Two things that are easy to get wrong

**`kekId` must be a key ARN, not an alias.** The string is written into every
envelope *and* into the KMS encryption context, so it has to keep meaning the
same key forever. Repointing an alias would invalidate every envelope naming it.

**`kekVersion` is ours, not AWS's.** KMS's automatic rotation is internal and
invisible to `Decrypt` — old backing keys keep working, which is why AWS cannot
answer "is this row on the current key". `kekVersion` is the number the re-wrap
walk uses, bumped when you deliberately rotate. It rides in the encryption
context, so an envelope cannot lie about it.

## SigV4

Hand-rolled (`sigv4.ts`, ~120 lines), verified against AWS's published
`aws-sig-v4-test-suite` `get-vanilla` vector. `aws4fetch` would have been a
reasonable alternative; the deciding factor was that this code path unwraps
customer credentials, and a zero-dependency signer keeps the supply-chain
surface there at zero. Query signing, presigned URLs, and S3 payload quirks are
deliberately absent — take a dependency rather than growing the file.

## Failure classification

| KMS response | Mapped to | Retry? |
| --- | --- | --- |
| `InvalidCiphertextException` | `DataKeyNotAuthenticError` | never |
| `IncorrectKeyException` (KeyId pinning caught a foreign blob) | `DataKeyNotAuthenticError` | never |
| `NotFoundException` | `DataKeyNotAuthenticError` | never |
| `AccessDeniedException` | `KeyWrapperError` (configurable — see below) | never |
| `Throttling` / `LimitExceeded` / `KMSInternal` / `DependencyTimeout` / 5xx | `KeyWrapperError` | yes, full-jitter backoff |
| network / DNS / TLS failure | `KeyWrapperError` | yes |

`Decrypt` pins `KeyId` to the identity the envelope claims. Without pinning, KMS
infers the key from the blob and will happily decrypt a ciphertext produced by
some *other* key the caller can access — so a row could lie about `kekId` and
still open.

### The unresolved one: `AccessDeniedException`

When the IAM policy carries a `kms:EncryptionContext:*` condition, a
transplanted row produces a **denial**, not `InvalidCiphertextException`. But an
expired credential produces the same error code, and that is an outage. The API
does not reliably distinguish them.

Default: treat it as `KeyWrapperError`. During a real IAM breakage *every*
request denies, and turning that into a fleet-wide "your credentials were
tampered with" alarm destroys the signal exactly when responders need it. Set
`accessDeniedMeansNotAuthentic: true` to flip it.

Either way, the operational answer is the same: **alarm on denial rate per
binding.** One binding denying while others succeed is a transplant; everything
denying at once is IAM.

## Testing

`src/aws-kms-key-wrapper.test.ts` runs against an in-process stand-in that
speaks the KMS wire protocol and enforces encryption context for real. That
proves the adapter sends the right request and classifies the right response.

It cannot prove what AWS actually does. Two questions need a real endpoint:

1. Does KMS reject `Decrypt` on an encryption-context mismatch? (The whole
   transplant defence assumes yes.)
2. What does an IAM `kms:EncryptionContext` **condition** denial look like on
   the wire? That answer decides the default above.

`src/kms-contract.cloud.test.ts` asks exactly those questions and **skips**
unless an endpoint is configured — a green run with no endpoint is not evidence:

```
TOKEDEX_KMS_ENDPOINT=http://127.0.0.1:8087 \
TOKEDEX_KMS_KEY_ID='<kms-arn>' \
TOKEDEX_KMS_REGION=us-east-1 \
AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… \
node --import tsx --test src/kms-contract.cloud.test.ts
```

Point it at `local-kms` (`docker run -p 8087:8080 nsmithuk/local-kms`),
LocalStack, or a nonprod AWS key. Question 2 additionally needs the scoped IAM
role from delivery-plan Phase 1 item 1, so it is marked `todo` until that exists.
