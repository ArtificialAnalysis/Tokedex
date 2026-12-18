import { ConfigurationError, materializeRouterError, type RouterError, type RouterErrorData } from '../errors.js';
import { whileActive } from '../internal/cancellation.js';
import { FidelityError } from '../ir/errors.js';
import { isCredentialExchangeError, type CredentialExchangeError } from './oauth2-jwt-bearer.js';

/** The request exactly as it will be sent, which an authorizer signs or adds headers to. */
export interface FinalProviderRequest {
  /** HTTP method. */
  readonly method: string;
  /** Full request URL. */
  readonly url: string;
  /** Headers set before authorization. */
  readonly headers: Readonly<Record<string, string>>;
  /** Request body text. */
  readonly body: string;
}

/** What an authorizer can use while authorizing one request. */
export interface RequestAuthorizationContext {
  /** Aborts when the request is cancelled. */
  readonly signal: AbortSignal;
  /** Marks values as secret so they are scrubbed from upstream error text and captured raw payloads. */
  readonly registerSensitiveValues: (...values: readonly string[]) => void;
}

/** Returns the complete headers to send with the unchanged final request. */
export type RequestAuthorizer = (request: FinalProviderRequest, context: RequestAuthorizationContext) => Promise<Readonly<Record<string, string>>>;

/** How a fixed credential is sent: which header carries it and whether it has a bearer prefix. */
export interface StaticAuthProfile {
  /** `bearer` sends `Bearer <value>`; `api-key` sends the value as is. */
  readonly type: 'bearer' | 'api-key';
  /** Name of the header that carries the credential. */
  readonly header: string;
}

function refused(): never {
  throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'Request authorization is unavailable' });
}

/** Never authorize bytes a Request would normalize or send to another origin. */
export function assertFinalProviderRequestUrl(url: string, trustedBaseUrl: string): void {
  try {
    const parsed = new URL(url);
    if (parsed.href !== url || parsed.origin !== new URL(trustedBaseUrl).origin) refused();
  } catch { refused(); }
}

/** Creates an authorizer that reads a credential and sets it on the profile's header, replacing any existing one. */
export function staticRequestAuthorizer(profile: StaticAuthProfile, read: () => string | Promise<string>): RequestAuthorizer {
  return async (request, context) => {
    let value: string;
    try { value = await read(); } catch { refused(); }
    // A JSON document (a workload-identity principal, a service-account key) is never sent as a key.
    if (typeof value !== 'string' || value.trim() === '' || value.trimStart().startsWith('{') || /[\r\n\u0000]/u.test(value)) refused();
    context.registerSensitiveValues(value);
    const headers = { ...request.headers };
    for (const name of Object.keys(headers)) if (name.toLowerCase() === profile.header.toLowerCase()) delete headers[name];
    headers[profile.header] = profile.type === 'bearer' ? `Bearer ${value}` : value;
    return headers;
  };
}

// The token endpoint's status stays off `statusCode`, except a 402: that is
// the existing account-refusal shape, which charges the deployment without
// calling the credential refused. A refused credential also charges the
// deployment; a transient failure is the connection's, and an unusable answer
// charges neither.
function exchangeFailure(error: CredentialExchangeError): RouterError {
  const base = { provider: 'request-authorization', model: '', message: error.message } as const;
  const status = error.reason === 'http-status' ? error.status ?? 0 : 0;
  let data: RouterErrorData;
  if (error.reason === 'timeout' || status === 408) data = { kind: 'Network', subkind: 'Timeout', ...base };
  else if (error.reason === 'network') data = { kind: 'Network', subkind: 'Other', ...base };
  // A refusal whose own documented error says the issuer is briefly unavailable is transient, whatever its status.
  else if (status === 429 || error.code === 'throttled') data = { kind: 'Provider', subkind: 'RateLimit', ...base };
  else if (error.code === 'temporarily-unavailable') data = { kind: 'Provider', subkind: 'ServiceUnavailable', ...base };
  // An identity source that yields no usable token leaves this credential unusable, as a refused one does.
  else if (error.reason === 'source-unavailable' || error.reason === 'identity-token-spent' || status === 400 || status === 401 || status === 403) data = { kind: 'Provider', subkind: 'Authentication', ...base, credentialFault: true };
  else if (status === 402) data = { kind: 'Provider', subkind: 'BadRequest', ...base, statusCode: 402 };
  else if (status >= 500 && status <= 599) data = { kind: 'Provider', subkind: 'ServiceUnavailable', ...base };
  else data = { kind: 'Provider', subkind: 'ServerError', ...base, invalidResponse: true };
  return materializeRouterError(data);
}

/** One request's sensitivity scope; never retained by a client or shared cache. */
export function requestAuthorization(authorize: RequestAuthorizer, trustedBaseUrl: string, sensitiveValues: readonly string[] = []) {
  const secrets = [...sensitiveValues];
  return {
    secrets,
    async headers(request: FinalProviderRequest, signal: AbortSignal): Promise<Readonly<Record<string, string>>> {
      // Compare against the independently captured endpoint, not the final URL.
      // Never sign bytes a subsequent Request construction would normalize.
      assertFinalProviderRequestUrl(request.url, trustedBaseUrl);
      const registerSensitiveValues = (...values: readonly string[]) => { if (!signal.aborted) secrets.push(...values.filter(Boolean)); };
      let headers: Readonly<Record<string, string>>;
      try {
        const originalHeaders = new Headers(request.headers);
        headers = await whileActive(signal, () => authorize(Object.freeze({ ...request, headers: Object.freeze({ ...request.headers }) }), { signal, registerSensitiveValues }));
        headers = Object.freeze({ ...headers });
        const authorizedHeaders = new Headers(headers);
        for (const [name, value] of authorizedHeaders) {
          // A beta name is not a secret, and an operator needs it when the provider refuses it.
          if (name !== 'anthropic-beta' && originalHeaders.get(name) !== value) registerSensitiveValues(value);
        }
      } catch (error) {
        if (signal.aborted) throw new DOMException('Request aborted', 'AbortError');
        // Only a token exchange this package ran is an upstream failure; every
        // other authorizer failure stays a configuration error.
        if (isCredentialExchangeError(error)) throw exchangeFailure(error);
        // A reviewed binding may refuse the final request for what it carries
        // (Vertex refuses signed replay state); that stays the client's refusal.
        if (error instanceof FidelityError && error.phase === 'request') throw error;
        refused();
      }
      return headers;
    },
  };
}

/** The authorization scope created for one request. */
export type RequestAuthorization = ReturnType<typeof requestAuthorization>;
