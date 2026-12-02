import { extractRouterErrorData, materializeRouterError, redactSecrets, redactSecretsInValue } from '@tokedex/core';
import { createInvocationSecretRegistry, type CanonicalResponseRequest, type InvocationSecretRegistry } from '@tokedex/core/ir';
import type { CompiledRouteIngress, DialectBinding } from './dialect-bindings.js';

/** Invocation-owned wire decoding. Secret strings never enter the canonical request. */
export interface DecodedCompiledRequest {
  readonly request: CanonicalResponseRequest;
  readonly secrets: InvocationSecretRegistry;
  /** Safe request capture, detached from caller-owned input when it contains credentials. */
  readonly redactedBody: unknown;
  /** Scrub a native capture while the invocation is active. */
  redact(value: unknown): unknown;
  /** Preserve typed errors while removing any provider-echoed credentials. */
  sanitizeError(error: unknown): unknown;
  /** Release the invocation after failure, completion or cancellation. */
  dispose(): void;
}

/**
 * Decode one public request with secret custody lasting exactly one served
 * invocation. A count route's body is decoded by the codec's count grammar
 * when it has one of its own.
 */
export function decodeCompiledRequest(
  binding: DialectBinding,
  body: unknown,
  ingress?: CompiledRouteIngress,
  headers?: Headers,
  options: { readonly countTokens?: boolean } = {},
): DecodedCompiledRequest {
  const secrets = createInvocationSecretRegistry();
  const values: string[] = [];
  const store = secrets.store;
  secrets.store = (value) => {
    const reference = store(value);
    values.push(value);
    return reference;
  };
  secrets.reference = secrets.store;
  const redact = (value: unknown): unknown => values.length === 0 ? value : redactSecretsInValue(value, values);
  const sanitizeError = (error: unknown): unknown => {
    if (values.length === 0) return error;
    const data = extractRouterErrorData(error);
    if (data !== undefined) {
      const safe = redact(data);
      return safe === data ? error : materializeRouterError(safe as typeof data);
    }
    if (error instanceof Error) {
      const message = redactSecrets(error.message, values);
      if (message !== error.message) return new Error(message);
    }
    return error;
  };
  const dispose = (): void => {
    secrets.dispose();
    values.length = 0;
  };
  try {
    const count = options.countTokens === true ? binding.codec.count : undefined;
    const request = count?.decode === undefined
      ? binding.codec.decode(body, ingress, headers, secrets)
      : count.decode(body, ingress, headers, secrets);
    return { request, secrets, redactedBody: redact(body), redact, sanitizeError, dispose };
  } catch (error) {
    const safe = sanitizeError(error);
    dispose();
    throw safe;
  }
}
