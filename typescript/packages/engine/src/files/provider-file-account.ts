import { requestAuthorization, type RequestAuthorizer } from '@tokedex/core/provider-utils';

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
 * file store with that account's key. Its `account` is the identity
 * file-reference binding gives the same account, so a request naming a file
 * kept here is bound to the account that can read it.
 */
export interface CompiledProviderFileAccount {
  readonly providerId: string;
  readonly account: string;
  /** The provider API origin the store is reached at, with no path. */
  readonly origin: string;
  send(request: ProviderFileRequest, signal?: AbortSignal): Promise<ProviderFileExchange>;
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
