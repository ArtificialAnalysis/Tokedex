// The OpenID Connect relying party, over oauth4webapi.
//
// Authorization code with PKCE (S256), a nonce and state, the RFC 9207 `iss`
// response parameter, and an ID token whose claims oauth4webapi checks (exact
// issuer, audience, `azp`, expiry and issue time with 120 s of tolerance,
// nonce) and whose signature is ALWAYS verified against the provider's key
// set (`validateApplicationLevelSignature`): oauth4webapi skips it for a token
// that came straight from a TLS token endpoint, but the local Dex demo is
// plain http, and a gateway that trusted the channel there would trust
// anything that could answer on the port. The accepted algorithms are
// RS256, PS256, ES256 and EdDSA, intersected with what discovery advertises,
// so `none` and HMAC tokens never verify.
//
// Discovery is lazy and cached for an hour: nothing is fetched at boot, so
// Dex may start after the gateway, and a failure is retried with backoff
// from 1 s to 60 s rather than on every sign-in. Every request goes through
// the SSRF-guarded fetch; the discovered endpoints are checked before use.

import * as oauth from 'oauth4webapi';
import { AccessApiError, describeError } from '../../contract/index.js';
import type { OidcProvider } from './config.js';
import { endpointProblem, guardedFetch, OidcNetworkError, type Fetcher } from './network.js';

export const DISCOVERY_TTL_MS = 60 * 60_000;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
export const ID_TOKEN_CLOCK_TOLERANCE_S = 120;

export type DiscoveryStatus =
  | { readonly state: 'unchecked' }
  | { readonly state: 'ok'; readonly checkedAt: number }
  | { readonly state: 'failing'; readonly checkedAt: number; readonly retryAt: number; readonly reason: string };

export interface ExchangedTokens {
  readonly idToken: oauth.IDToken;
}

export interface OidcClient {
  readonly provider: OidcProvider;
  readonly redirectUri: string;
  status(): DiscoveryStatus;
  /** Discover now (the provider check), ignoring the backoff. */
  check(): Promise<DiscoveryStatus>;
  authorizeUrl(params: { readonly state: string; readonly nonce: string; readonly codeChallenge: string; readonly fresh: boolean }): Promise<string>;
  /** Validate the callback and redeem its code; throws `OidcCallbackError`. */
  exchange(callback: URL, expected: { readonly state: string; readonly nonce: string; readonly codeVerifier: string }): Promise<ExchangedTokens>;
}

/** Why a callback failed, for the operator log; the browser only ever sees `sso_failed`. */
export class OidcCallbackError extends Error {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message);
    this.name = 'OidcCallbackError';
    if (options?.cause !== undefined) (this as { cause?: unknown }).cause = options.cause;
  }
}

export interface OidcClientOptions {
  readonly provider: OidcProvider;
  /** `${publicUrl}/auth/v1/oidc/<id>/callback` */
  readonly redirectUri: string;
  readonly fetch?: Fetcher;
  readonly now?: () => number;
}

export function createOidcClient(options: OidcClientOptions): OidcClient {
  const { provider, redirectUri } = options;
  const clock = options.now ?? Date.now;
  const fetcher = guardedFetch(provider, options.fetch);
  // Every request oauth4webapi makes goes through the guarded fetch.
  const viaGuard = (url: string, init: oauth.CustomFetchOptions<string, unknown>): Promise<Response> =>
    fetcher(url, { method: init.method, headers: init.headers, ...(init.body === undefined ? {} : { body: init.body as BodyInit }), redirect: 'manual' });
  const requestOptions: { [oauth.customFetch]: typeof viaGuard; [oauth.allowInsecureRequests]?: true } = {
    [oauth.customFetch]: viaGuard,
    ...(provider.allowInsecureHttp ? { [oauth.allowInsecureRequests]: true as const } : {}),
  };
  const client: oauth.Client = {
    client_id: provider.clientId,
    [oauth.clockTolerance]: ID_TOKEN_CLOCK_TOLERANCE_S,
  };
  const clientAuth = provider.tokenEndpointAuth === 'none'
    ? oauth.None()
    : provider.tokenEndpointAuth === 'client_secret_post'
      ? oauth.ClientSecretPost(provider.clientSecret ?? '')
      : oauth.ClientSecretBasic(provider.clientSecret ?? '');

  let server: { readonly as: oauth.AuthorizationServer; readonly at: number } | undefined;
  let status: DiscoveryStatus = { state: 'unchecked' };
  let backoff = BACKOFF_MIN_MS;
  let pending: Promise<oauth.AuthorizationServer> | undefined;

  async function discoverNow(): Promise<oauth.AuthorizationServer> {
    const issuer = new URL(provider.issuer);
    const response = await oauth.discoveryRequest(issuer, { ...requestOptions, algorithm: 'oidc' });
    const as = await oauth.processDiscoveryResponse(issuer, response);
    for (const field of ['authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) {
      const value = as[field];
      if (typeof value !== 'string') throw new OidcNetworkError(`discovery names no ${field}`);
      const problem = endpointProblem(value, provider);
      if (problem !== undefined) throw new OidcNetworkError(`the discovered ${field} is refused: ${problem}`);
    }
    // Only algorithms both sides accept; a provider advertising none of ours
    // cannot sign a token this gateway will take.
    const advertised = as.id_token_signing_alg_values_supported ?? ['RS256'];
    const algorithms = provider.idTokenAlgorithms.filter((alg) => advertised.includes(alg));
    if (algorithms.length === 0) throw new OidcNetworkError(`the provider signs ID tokens with none of ${provider.idTokenAlgorithms.join(', ')}`);
    return { ...as, id_token_signing_alg_values_supported: algorithms };
  }

  async function discovered(force: boolean): Promise<oauth.AuthorizationServer> {
    const now = clock();
    if (!force && server !== undefined && now - server.at < DISCOVERY_TTL_MS) return server.as;
    if (!force && status.state === 'failing' && now < status.retryAt) {
      throw new AccessApiError('sso_unavailable', `${provider.displayName} cannot be reached; try again shortly`);
    }
    pending ??= discoverNow().finally(() => {
      pending = undefined;
    });
    try {
      const as = await pending;
      server = { as, at: clock() };
      status = { state: 'ok', checkedAt: clock() };
      backoff = BACKOFF_MIN_MS;
      return as;
    } catch (error) {
      const at = clock();
      status = { state: 'failing', checkedAt: at, retryAt: at + backoff, reason: describeError(error) };
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
      throw new AccessApiError('sso_unavailable', `${provider.displayName} cannot be reached; try again shortly`);
    }
  }

  return {
    provider,
    redirectUri,
    status: () => status,
    async check() {
      try {
        await discovered(true);
      } catch {
        // The status says why.
      }
      return status;
    },
    async authorizeUrl({ state, nonce, codeChallenge, fresh }) {
      const as = await discovered(false);
      const url = new URL(as.authorization_endpoint as string);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('client_id', provider.clientId);
      url.searchParams.set('redirect_uri', redirectUri);
      url.searchParams.set('scope', provider.scopes.join(' '));
      url.searchParams.set('state', state);
      url.searchParams.set('nonce', nonce);
      url.searchParams.set('code_challenge', codeChallenge);
      url.searchParams.set('code_challenge_method', 'S256');
      if (fresh) {
        // Re-authentication and the test sign-in must prove a person is there now.
        url.searchParams.set('prompt', 'login');
        url.searchParams.set('max_age', '0');
        // OpenID Connect Core §5.5: some providers send `auth_time` only when
        // asked like this. A provider that ignores the request sends none, and
        // `stepUp: require_auth_time` refuses the re-authentication as before.
        url.searchParams.set('claims', JSON.stringify({ id_token: { auth_time: { essential: true } } }));
      }
      return url.href;
    },
    async exchange(callback, expected) {
      const as = await discovered(false);
      let params: URLSearchParams;
      try {
        // State (compared exactly), the RFC 9207 `iss` parameter, and any
        // error the provider returned; its description is never echoed.
        params = oauth.validateAuthResponse(as, client, callback.searchParams, expected.state);
      } catch (error) {
        throw new OidcCallbackError(`the authorization response was refused: ${describeError(error)}`, { cause: error });
      }
      try {
        const response = await oauth.authorizationCodeGrantRequest(as, client, clientAuth, params, redirectUri, expected.codeVerifier, requestOptions);
        const result = await oauth.processAuthorizationCodeResponse(as, client, response, {
          expectedNonce: expected.nonce,
          maxAge: oauth.skipAuthTimeCheck,
          requireIdToken: true,
        });
        await oauth.validateApplicationLevelSignature(as, response, requestOptions);
        const idToken = oauth.getValidatedIdTokenClaims(result);
        if (idToken === undefined) throw new OidcCallbackError('the token response carried no ID token');
        return { idToken };
      } catch (error) {
        if (error instanceof OidcCallbackError) throw error;
        throw new OidcCallbackError(`the code exchange or ID token was refused: ${describeError(error)}`, { cause: error });
      }
    },
  };
}

export function oidcRedirectUri(origin: string, providerId: string): string {
  return `${origin}/auth/v1/oidc/${providerId}/callback`;
}
