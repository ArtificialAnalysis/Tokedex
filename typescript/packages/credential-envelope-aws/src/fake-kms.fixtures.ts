// An in-process stand-in for the KMS wire protocol.
//
// It exists so the adapter's REAL code path — SigV4 signing, JSON framing,
// error classification, retries — can be exercised without Docker, and so the
// same assertions can then be re-run against local-kms and (later) real AWS.
// The crypto underneath is the core package's InMemoryKeyWrapper, so encryption
// context is genuinely enforced rather than pretended.
//
// This is a FIXTURE, not a product: it trusts any signature that is present.

import { InMemoryKeyWrapper, withKekIdentity } from '@tokedex/credential-envelope';

export interface FakeKmsOptions {
  readonly kekId: string;
  /** Queue of failures to serve before any successful response. */
  readonly failures?: FakeKmsFailure[];
}

export interface FakeKmsFailure {
  readonly status: number;
  readonly type: string;
  readonly message?: string;
  /** When set, throw a network-level error instead of returning a response. */
  readonly network?: boolean;
}

export interface FakeKms {
  readonly fetch: typeof fetch;
  /** Every request the adapter made: target operation + parsed body. */
  readonly calls: Array<{ operation: string; body: any; headers: Record<string, string> }>;
  queueFailure(failure: FakeKmsFailure): void;
  rotate(): number;
}

export function createFakeKms(options: FakeKmsOptions): FakeKms {
  const wrapper = new InMemoryKeyWrapper({ kekId: options.kekId });
  const calls: Array<{ operation: string; body: any; headers: Record<string, string> }> = [];
  const failures: FakeKmsFailure[] = [...(options.failures ?? [])];
  // Blob → the context it was wrapped under, so Decrypt can enforce an exact
  // match the way KMS does (the InMemoryKeyWrapper already enforces it
  // cryptographically; this just lets the fixture answer with the right error).
  const wrapped = new Map<string, Record<string, string>>();

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const headers = normalizeHeaders(init?.headers);
    const operation = (headers['x-amz-target'] ?? '').split('.').pop() ?? '';
    const body = JSON.parse(String(init?.body ?? '{}'));
    calls.push({ operation, body, headers });

    if (!('authorization' in headers)) return errorResponse(400, 'MissingAuthenticationTokenException', 'unsigned request');
    const failure = failures.shift();
    if (failure !== undefined) {
      if (failure.network === true) throw new TypeError('fetch failed (fake network error)');
      return errorResponse(failure.status, failure.type, failure.message ?? 'injected failure');
    }

    try {
      switch (operation) {
        case 'GenerateDataKey': {
          if (body.KeyId !== options.kekId) return errorResponse(400, 'NotFoundException', 'unknown key');
          const context: Record<string, string> = body.EncryptionContext ?? {};
          const generated = await wrapper.generateDataKey(innerContextFor(context));
          const blob = bytesToBase64(generated.wrappedKey);
          wrapped.set(blob, context);
          return jsonResponse({
            KeyId: options.kekId,
            Plaintext: bytesToBase64(generated.plaintextKey as Uint8Array),
            CiphertextBlob: blob,
          });
        }
        case 'Decrypt': {
          const blob = String(body.CiphertextBlob ?? '');
          const context: Record<string, string> = body.EncryptionContext ?? {};
          // KeyId pinning: KMS fails when the blob was made by another key.
          if (body.KeyId !== undefined && body.KeyId !== options.kekId) {
            return errorResponse(400, 'IncorrectKeyException', 'ciphertext was encrypted under a different key');
          }
          const expected = wrapped.get(blob);
          if (expected === undefined) return errorResponse(400, 'InvalidCiphertextException', 'unknown ciphertext');
          if (!sameContext(expected, context)) {
            return errorResponse(400, 'InvalidCiphertextException', 'encryption context mismatch');
          }
          const plaintext = await wrapper.unwrapDataKey(
            base64ToBytes(blob),
            withKekIdentity(innerContextFor(context), wrapper.kekId, wrapper.kekVersion)
          );
          return jsonResponse({ KeyId: options.kekId, Plaintext: bytesToBase64(plaintext) });
        }
        case 'ReEncrypt': {
          const blob = String(body.CiphertextBlob ?? '');
          const expected = wrapped.get(blob);
          if (expected === undefined) return errorResponse(400, 'InvalidCiphertextException', 'unknown ciphertext');
          if (!sameContext(expected, body.SourceEncryptionContext ?? {})) {
            return errorResponse(400, 'InvalidCiphertextException', 'source encryption context mismatch');
          }
          const destinationContext: Record<string, string> = body.DestinationEncryptionContext ?? {};
          const rewrapped = await wrapper.rewrapDataKey(
            base64ToBytes(blob),
            withKekIdentity(innerContextFor(body.SourceEncryptionContext ?? {}), wrapper.kekId, wrapper.kekVersion),
            innerContextFor(destinationContext)
          );
          const next = bytesToBase64(rewrapped.wrappedKey);
          wrapped.set(next, destinationContext);
          return jsonResponse({ KeyId: options.kekId, CiphertextBlob: next, SourceKeyId: options.kekId });
        }
        default:
          return errorResponse(400, 'UnknownOperationException', operation);
      }
    } catch (error) {
      // The underlying wrapper refusing is exactly KMS's InvalidCiphertext case.
      return errorResponse(400, 'InvalidCiphertextException', (error as Error).message);
    }
  }) as unknown as typeof fetch;

  return {
    fetch: fetchImpl,
    calls,
    queueFailure: (failure) => failures.push(failure),
    rotate: () => wrapper.rotateKek(),
  };
}

/**
 * Translate the context the ADAPTER sent into the context this fixture's inner
 * wrapper should use.
 *
 * Both layers want to stamp the reserved `kekId`/`kekVersion` keys, so the
 * adapter's identity is folded into an ordinary context entry instead. Nothing
 * is discarded: the adapter's kekId and kekVersion remain cryptographically
 * bound, which is what makes "lie about kekVersion" still fail here.
 */
function innerContextFor(context: Record<string, string>): Record<string, string> {
  const { kekId, kekVersion, ...rest } = context;
  return { ...rest, 'tokedex-outer-kek': `${kekId ?? ''}/${kekVersion ?? ''}` };
}

function sameContext(left: Record<string, string>, right: Record<string, string>): boolean {
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key, index) => key === rightKeys[index] && left[key] === right[key]);
}

function normalizeHeaders(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (headers === undefined) return out;
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key.toLowerCase()] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) out[String(key).toLowerCase()] = String(value);
    return out;
  }
  for (const [key, value] of Object.entries(headers)) out[key.toLowerCase()] = String(value);
  return out;
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/x-amz-json-1.1' } });
}

function errorResponse(status: number, type: string, message: string): Response {
  return new Response(JSON.stringify({ __type: type, message }), {
    status,
    headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amzn-errortype': type },
  });
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
