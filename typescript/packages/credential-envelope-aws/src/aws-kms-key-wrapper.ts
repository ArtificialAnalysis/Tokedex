// AWS KMS behind the KeyWrapper port.
//
// The whole adapter is three KMS calls — GenerateDataKey, Decrypt, ReEncrypt —
// plus the thing that actually matters: deciding which failures mean "the KMS is
// having a bad day" and which mean "this stored row is not what it claims to
// be". Getting that wrong in either direction is the bug class envelope custody exists to
// remove, so the classification is explicit and tested rather than incidental.
//
// Runs in a Worker: fetch + WebCrypto only, no SDK, no dependencies.

import {
  DataKeyNotAuthenticError,
  isDataKeyNotAuthenticError,
  KeyWrapperError,
  KEK_ID_CONTEXT_KEY,
  KEK_VERSION_CONTEXT_KEY,
  withKekIdentity,
  type GeneratedDataKey,
  type KeyWrapper,
  type RewrappedDataKey,
} from '@tokedex/credential-envelope';
import { signRequest, type AwsCredentials } from './sigv4.js';

const DEK_BYTES = 32;
const TARGET_PREFIX = 'TrentService'; // KMS's historical internal service name
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BASE_BACKOFF_MS = 50;

export interface AwsKmsKeyWrapperOptions {
  readonly region: string;
  /**
   * The KEK. Use a full key ARN, NOT an alias: this exact string is written into
   * every envelope AND into the encryption context, so it has to keep meaning
   * the same key forever. An alias can be repointed, which would silently
   * invalidate every envelope that named it.
   */
  readonly kekId: string;
  /**
   * OUR rotation generation, not AWS's. KMS's automatic key rotation is internal
   * and invisible to Decrypt (old backing keys keep working), so this number is
   * the one the re-wrap walk uses to find rows that predate a deliberate
   * rotation. Bump it when you rotate on purpose; never edit it retroactively.
   */
  readonly kekVersion: number;
  readonly credentials: AwsCredentials | (() => Promise<AwsCredentials>);
  /** Override for local-kms / LocalStack; defaults to the public regional endpoint. */
  readonly endpoint?: string;
  /** Injectable for tests and for Workers that wrap fetch. */
  readonly fetchImpl?: typeof fetch;
  readonly maxAttempts?: number;
  readonly baseBackoffMs?: number;
  /**
   * How to classify `AccessDeniedException`.
   *
   * UNRESOLVED, DELIBERATELY: when the IAM policy carries a
   * `kms:EncryptionContext:*` condition, a transplanted row produces a DENIAL
   * rather than an InvalidCiphertextException — that is a tamper alarm. But an
   * expired credential or a revoked policy produces the SAME error code, and
   * that is an outage. The API does not distinguish them reliably.
   *
   * Default `false` (treat as a wrapper failure) because the failure modes are
   * asymmetric in an operational sense: during a real IAM breakage every request
   * denies, and turning that into a fleet-wide "your credentials were tampered
   * with" alarm destroys the signal exactly when responders need it. A denial is
   * never retried either way, so nothing loops.
   *
   * Set `true` when the deployment's IAM policy is known to gate on encryption
   * context and you would rather over-alarm. Either way: alarm on the DENIAL
   * RATE PER BINDING — one binding denying while others succeed is a transplant;
   * everything denying at once is IAM.
   */
  readonly accessDeniedMeansNotAuthentic?: boolean;
}

interface KmsErrorShape {
  readonly type: string;
  readonly message: string;
  readonly status: number;
}

export class AwsKmsKeyWrapper implements KeyWrapper {
  readonly #options: AwsKmsKeyWrapperOptions;
  readonly #fetch: typeof fetch;

  constructor(options: AwsKmsKeyWrapperOptions) {
    if (options.kekId.trim() === '') throw new TypeError('AwsKmsKeyWrapper requires a kekId (prefer a full key ARN).');
    if (!Number.isSafeInteger(options.kekVersion) || options.kekVersion < 0) {
      throw new TypeError('AwsKmsKeyWrapper requires a non-negative integer kekVersion.');
    }
    this.#options = options;
    this.#fetch = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  get kekId(): string {
    return this.#options.kekId;
  }

  get kekVersion(): number {
    return this.#options.kekVersion;
  }

  /**
   * `GenerateDataKey` mints and wraps in one call, so the plaintext DEK crosses
   * the wire exactly once, over TLS, and the KEK never leaves the HSM.
   *
   * The encryption context we bind is the caller's context PLUS this wrapper's
   * own key identity — the port's contract from the core package, and what makes
   * a later envelope unable to lie about which key wrapped it.
   */
  async generateDataKey(encryptionContext: Record<string, string>): Promise<GeneratedDataKey> {
    const context = withKekIdentity(encryptionContext, this.kekId, this.kekVersion);
    const response = await this.#call<{ CiphertextBlob: string; Plaintext: string; KeyId: string }>('GenerateDataKey', {
      KeyId: this.kekId,
      NumberOfBytes: DEK_BYTES,
      EncryptionContext: context,
    });
    const plaintextKey = base64ToBytes(response.Plaintext);
    if (plaintextKey.length !== DEK_BYTES) {
      throw new KeyWrapperError(`mint a ${DEK_BYTES}-byte data key (KMS returned ${plaintextKey.length} bytes)`);
    }
    return {
      plaintextKey,
      wrappedKey: base64ToBytes(response.CiphertextBlob),
      kekId: this.kekId,
      kekVersion: this.kekVersion,
    };
  }

  /**
   * `Decrypt`, with the context used VERBATIM (the port's contract — the core
   * builds it from what the envelope CLAIMS) and with `KeyId` PINNED to the
   * claimed KEK.
   *
   * Pinning matters: without it KMS infers the key from the blob and happily
   * decrypts a ciphertext produced by some other key we also have access to, so
   * a row could lie about `kekId` and still open. With it, a blob from a
   * different key is `IncorrectKeyException` — the kekId half of the identity
   * binding, exactly as the kekVersion half rides in the context.
   */
  async unwrapDataKey(wrapped: Uint8Array, encryptionContext: Record<string, string>): Promise<Uint8Array> {
    const claimedKekId = encryptionContext[KEK_ID_CONTEXT_KEY];
    if (claimedKekId === undefined) {
      throw new DataKeyNotAuthenticError('Encryption context carries no KEK identity; refusing to unwrap.');
    }
    const response = await this.#call<{ Plaintext: string; KeyId: string }>('Decrypt', {
      CiphertextBlob: bytesToBase64(wrapped),
      EncryptionContext: encryptionContext,
      KeyId: claimedKekId,
    });
    const dek = base64ToBytes(response.Plaintext);
    if (dek.length !== DEK_BYTES) {
      dek.fill(0);
      throw new DataKeyNotAuthenticError(`Unwrapped data key has the wrong length (${dek.length}).`);
    }
    return dek;
  }

  /**
   * `ReEncrypt` — source-decrypt and destination-encrypt happen INSIDE the HSM,
   * so a KEK rotation never brings the plaintext DEK back into our process. The
   * source context is what the row claims; the destination context is stamped
   * with this wrapper's current identity.
   */
  async rewrapDataKey(
    wrapped: Uint8Array,
    sourceContext: Record<string, string>,
    baseContext: Record<string, string>
  ): Promise<RewrappedDataKey> {
    const sourceKekId = sourceContext[KEK_ID_CONTEXT_KEY];
    if (sourceKekId === undefined) {
      throw new DataKeyNotAuthenticError('Source encryption context carries no KEK identity; refusing to re-wrap.');
    }
    const destinationContext = withKekIdentity(baseContext, this.kekId, this.kekVersion);
    const response = await this.#call<{ CiphertextBlob: string }>('ReEncrypt', {
      CiphertextBlob: bytesToBase64(wrapped),
      SourceKeyId: sourceKekId,
      SourceEncryptionContext: sourceContext,
      DestinationKeyId: this.kekId,
      DestinationEncryptionContext: destinationContext,
    });
    return { wrappedKey: base64ToBytes(response.CiphertextBlob), kekId: this.kekId, kekVersion: this.kekVersion };
  }

  // --- transport ------------------------------------------------------------

  async #call<T>(operation: string, payload: unknown): Promise<T> {
    const maxAttempts = this.#options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    const baseBackoffMs = this.#options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await this.#callOnce<T>(operation, payload);
      } catch (error) {
        // NEVER retry an authenticity failure: the answer will not change, and
        // hammering KMS with a request that is already an alarm is how a tamper
        // event turns into a throttling incident.
        if (isDataKeyNotAuthenticError(error)) throw error;
        if (!isRetryable(error) || attempt === maxAttempts) throw error;
        lastError = error;
        await sleep(jitteredBackoff(baseBackoffMs, attempt));
      }
    }
    throw lastError instanceof Error ? lastError : new KeyWrapperError(`complete ${operation}`);
  }

  async #callOnce<T>(operation: string, payload: unknown): Promise<T> {
    let credentials: AwsCredentials;
    try {
      credentials = typeof this.#options.credentials === 'function' ? await this.#options.credentials() : this.#options.credentials;
    } catch (cause) {
      // A credentials provider that throws is almost always a TRANSIENT
      // credential-service problem (STS unreachable, an expiring cache
      // refreshing mid-flight). Classified as retryable transport because leases
      // expire in five minutes: a hard failure here would turn a brief STS
      // wobble into a renewal that never happens and traffic that gets dropped,
      // when one retry a few milliseconds later would have succeeded.
      //
      // Same guard as every other layer — a provider that surfaces an
      // authenticity failure is never downgraded into an outage.
      if (isDataKeyNotAuthenticError(cause)) throw cause;
      throw retryableWrapperError(`obtain AWS credentials for ${operation}`, cause);
    }
    const endpoint = this.#options.endpoint ?? `https://kms.${this.#options.region}.amazonaws.com/`;
    const body = JSON.stringify(payload);
    const headers = await signRequest({
      credentials,
      region: this.#options.region,
      service: 'kms',
      method: 'POST',
      url: endpoint,
      headers: {
        'content-type': 'application/x-amz-json-1.1',
        'x-amz-target': `${TARGET_PREFIX}.${operation}`,
      },
      body,
    });

    let response: Response;
    try {
      response = await this.#fetch(endpoint, { method: 'POST', headers, body, redirect: 'manual' });
    } catch (cause) {
      // `fetchImpl` is a SUPPORTED injection point (tests, and Workers that wrap
      // fetch — a signed cache, an own envelope check, a proxy through another
      // lease service). Such a wrapper can legitimately raise an AUTHENTICITY
      // failure, and blanket-converting everything thrown here into a retryable
      // outage would swallow that alarm and then retry it — the precise failure
      // the DataKeyNotAuthenticError split exists to prevent. So the invariant
      // holds at EVERY layer, not just on the response path: authenticity
      // failures pass through untouched, everything else is transport.
      if (isDataKeyNotAuthenticError(cause)) throw cause;
      // Network-level: unreachable, DNS, TLS, aborted. Always the outage story.
      throw retryableWrapperError(`reach KMS for ${operation}`, cause);
    }

    if (response.status >= 300 && response.status < 400) {
      // A redirect's body and headers are not evidence of a KMS error class.
      void response.body?.cancel().catch(() => undefined);
      throw new KeyWrapperError(`${operation} (HTTP ${response.status})`);
    }

    let text: string;
    try {
      text = await response.text();
    } catch (cause) {
      // A body that dies mid-read is the same outage story as a failed connect
      // — and, like the connect above, must not swallow an injected wrapper's
      // authenticity failure.
      if (isDataKeyNotAuthenticError(cause)) throw cause;
      throw retryableWrapperError(`read the KMS response for ${operation}`, cause);
    }
    if (response.ok) {
      try {
        return JSON.parse(text) as T;
      } catch (cause) {
        throw new KeyWrapperError(`parse the KMS response for ${operation}`, { cause });
      }
    }
    throw this.#classify(operation, { ...parseKmsError(text, response), status: response.status });
  }

  /**
   * The heart of the adapter: which failures are alarms and which are retries.
   */
  #classify(operation: string, error: KmsErrorShape): Error {
    switch (error.type) {
      // The blob does not decrypt under this key WITH this encryption context.
      // A transplanted row, a swapped wrapped_dek, or a forged kekVersion all
      // land here — KMS cannot tell us which, and it does not matter: none of
      // them is retryable and all of them mean a stored row was rewritten.
      case 'InvalidCiphertextException':
      // KeyId pinning caught a blob minted by a different KEK.
      case 'IncorrectKeyException':
      // The named key does not exist (or is not visible): a row naming a key we
      // do not have is not a row we can trust.
      case 'NotFoundException':
        return new DataKeyNotAuthenticError(`KMS refused ${operation}: ${error.type}.`, { cause: error.message });

      case 'AccessDeniedException':
        return this.#options.accessDeniedMeansNotAuthentic === true
          ? new DataKeyNotAuthenticError(`KMS denied ${operation} (treating denial as an encryption-context mismatch).`, {
              cause: error.message,
            })
          : nonRetryableWrapperError(`${operation} (access denied — check IAM, and the denial RATE PER BINDING for tampering)`, error.message);

      // Key material or key state problems: real, but operational.
      case 'DisabledException':
      case 'KMSInvalidStateException':
      case 'KeyUnavailableException':
        return nonRetryableWrapperError(`${operation} (${error.type})`, error.message);

      // Transient. These are the only ones worth trying again.
      case 'ThrottlingException':
      case 'TooManyRequestsException':
      case 'LimitExceededException':
      case 'KMSInternalException':
      case 'DependencyTimeoutException':
        return retryableWrapperError(`${operation} (${error.type})`, error.message);

      default:
        // Unknown 5xx is transient by convention; unknown 4xx is not.
        return error.status >= 500
          ? retryableWrapperError(`${operation} (${error.type || `HTTP ${error.status}`})`, error.message)
          : nonRetryableWrapperError(`${operation} (${error.type || `HTTP ${error.status}`})`, error.message);
    }
  }
}

// --- error plumbing ----------------------------------------------------------

const RETRYABLE = Symbol('tokedex.kms.retryable');

export function isRetryable(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as Record<symbol, unknown>)[RETRYABLE] === true;
}

function retryableWrapperError(operation: string, cause: unknown): KeyWrapperError {
  const error = new KeyWrapperError(operation, { cause });
  Object.defineProperty(error, RETRYABLE, { value: true, enumerable: false });
  return error;
}

function nonRetryableWrapperError(operation: string, cause: unknown): KeyWrapperError {
  return new KeyWrapperError(operation, { cause });
}

/** KMS reports the error type in the body's `__type` or the `x-amzn-ErrorType` header. */
function parseKmsError(text: string, response: Response): { type: string; message: string } {
  let type = response.headers.get('x-amzn-errortype') ?? '';
  let message = '';
  try {
    const parsed = JSON.parse(text) as { __type?: string; message?: string; Message?: string };
    if (typeof parsed.__type === 'string') type = parsed.__type;
    message = parsed.message ?? parsed.Message ?? '';
  } catch {
    message = text.slice(0, 200);
  }
  // Both forms appear in the wild: "InvalidCiphertextException" and
  // "com.amazonaws.kms#InvalidCiphertextException:http://internal.amazon...".
  const hash = type.indexOf('#');
  if (hash >= 0) type = type.slice(hash + 1);
  const colon = type.indexOf(':');
  if (colon >= 0) type = type.slice(0, colon);
  return { type, message };
}

function jitteredBackoff(baseMs: number, attempt: number): number {
  // Full jitter: pick uniformly from [0, base * 2^(attempt-1)]. Without jitter a
  // fleet that throttles together retries together and throttles again.
  const ceiling = baseMs * 2 ** (attempt - 1);
  return Math.random() * ceiling;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// --- base64 (no Buffer: this runs in a Worker) -------------------------------

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export { KEK_ID_CONTEXT_KEY, KEK_VERSION_CONTEXT_KEY };
