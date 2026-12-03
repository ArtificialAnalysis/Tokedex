import { requestAuthorization, type RequestAuthorizer } from '@tokedex/core/provider-utils';
import { FidelityError } from '@tokedex/core/ir';

/** One request to a provider's file store, at a URL on the account's own origin. */
export interface ProviderFileRequest {
  readonly method: 'GET' | 'POST' | 'DELETE';
  /** An absolute URL on the account's origin; anything else is refused before signing. */
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array<ArrayBuffer>;
}

export interface ProviderFileExchange {
  readonly response: Response;
  /** The credential values signing used, which nothing returned to a caller may contain. */
  readonly secrets: readonly string[];
}

/**
 * The one provider account a caller keeps files in, and a way to reach its
 * file store with that account's key. Google does not identify the project
 * in a file resource, so the current signed API key and origin identify it.
 */
export interface CompiledProviderFileAccount {
  readonly providerId: string;
  readonly account: string;
  /** The provider API origin the store is reached at, with no path. */
  readonly origin: string;
  send(request: ProviderFileRequest, signal?: AbortSignal): Promise<ProviderFileExchange>;
}

/** Opaque identity of a Google Files credential, derived from the signed request. */
export async function providerFileIdentity(url: string, headers: Readonly<Record<string, string>>): Promise<string | undefined> {
  const key = new Headers(headers).get('x-goog-api-key');
  if (!key) return undefined;
  const value = JSON.stringify(['tokedex-gemini-files', new URL(url).origin, key]);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `gemini-key-v1:${hex}`;
}

/** Check the credential that will actually go on the wire before any attempt can send file IDs. */
export function requireProviderFileAccount(authorize: RequestAuthorizer, account: string): RequestAuthorizer {
  return async (request, context) => {
    const headers = await authorize(request, context);
    if (await providerFileIdentity(request.url, headers) !== account) {
      throw new FidelityError([{
        code: 'router.file_reference.affinity_conflict', path: '$', feature: 'provider file reference',
        fidelity: 'unsupported', reason: 'The selected provider credential cannot read this file.',
      }], 'request');
    }
    return headers;
  };
}

/**
 * Signs each request with the account's own authorizer, as a provider call
 * is, and sends it without following redirects. A body of bytes is signed as
 * an empty body: the stores this serves authenticate with a key header, not
 * a body signature.
 */
export function providerFileSender(
  origin: string,
  headers: Readonly<Record<string, string>>,
  authorize: RequestAuthorizer,
  fetchImpl: typeof fetch,
): CompiledProviderFileAccount['send'] {
  return async (request, signal = new AbortController().signal) => {
    signal.throwIfAborted();
    const authorization = requestAuthorization(authorize, origin);
    const unsigned = { ...headers, ...request.headers };
    const authorized = await authorization.headers({
      method: request.method, url: request.url, headers: unsigned, body: typeof request.body === 'string' ? request.body : '',
    }, signal);
    const response = await fetchImpl(request.url, {
      method: request.method, headers: authorized, redirect: 'manual', signal,
      ...(request.body === undefined ? {} : { body: request.body }),
    });
    return { response, secrets: authorization.secrets };
  };
}
