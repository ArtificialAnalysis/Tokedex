// An OpenID provider in the test process, over real HTTP on 127.0.0.1: its
// discovery document, key set and token endpoint are served, so the gateway's
// relying party (oauth4webapi through the SSRF-guarded fetch) talks to it
// exactly as it would to Dex. ID tokens are signed with node:crypto keys; no
// JOSE library is involved on either side of the test.
//
// The browser's half (the authorize endpoint) is driven by `authorize`: it
// reads the authorization URL the gateway built, records the code it grants
// with that request's PKCE challenge and nonce, and returns the callback URL
// the provider would redirect to. Knobs on each grant let a test forge what a
// hostile or broken provider would send.

import { createHash, createHmac, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockIdentity {
  readonly sub: string;
  readonly email?: string | null;
  readonly emailVerified?: boolean;
  readonly name?: string;
  /** Omitted: the token carries no groups claim at all. */
  readonly groups?: readonly string[];
  readonly extra?: Readonly<Record<string, unknown>>;
}

/** What a hostile or broken provider does differently for one grant. */
export interface GrantForgery {
  readonly nonce?: string;
  readonly tokenIssuer?: string;
  readonly audience?: string;
  readonly alg?: 'none' | 'HS256' | 'RS256';
  readonly expiresInSeconds?: number;
  /** Seconds before now the person signed in (`auth_time`); omitted is now, null sends none. */
  readonly authAgeSeconds?: number | null;
  /** When the person signed in (`auth_time`), in epoch seconds; overrides `authAgeSeconds`. */
  readonly authTime?: number;
  /** Sign with a key the JWKS does not publish. */
  readonly foreignKey?: boolean;
  /** The `iss` response parameter on the redirect. */
  readonly responseIssuer?: string | null;
  /** Send this as the token response's `id_token`, as it is: a malformed or encrypted token. */
  readonly rawIdToken?: string;
  /** Send this as the whole token response body, as it is. */
  readonly rawTokenBody?: string;
}

interface Grant {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly nonce: string;
  readonly challenge: string;
  readonly identity: MockIdentity;
  readonly forgery: GrantForgery;
  /** As a real provider may, it sends groups only when the request asked for that scope. */
  readonly sendsGroups: boolean;
  readonly sendsAuthTime: boolean;
  used: boolean;
}

export interface MockIdp {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  /** Token requests served, including refused ones. */
  tokenRequests: number;
  /** The parameters of every authorization request `authorize` was given, in order. */
  readonly authorizations: URLSearchParams[];
  /** The provider's redirect back to the gateway for this authorization request. */
  authorize(authorizeUrl: string, identity: MockIdentity, forgery?: GrantForgery): string;
  /** Publish a new signing key (and drop the old one), as a provider's key rotation does. */
  rotateKey(): void;
  close(): Promise<void>;
}

function b64u(value: Buffer | string): string {
  return Buffer.from(value).toString('base64url');
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

export interface MockIdpOptions {
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly issuerPath?: string;
  /**
   * As some providers do, send `auth_time` only when the authorization request
   * asks for it with the `claims` parameter (OpenID Connect Core §5.5).
   */
  readonly authTimeOnRequest?: boolean;
  /**
   * As Okta does, compare the halves of a Basic header without form-decoding
   * them, and refuse a client with a WWW-Authenticate challenge.
   */
  readonly undecodedBasic?: boolean;
  /** The WWW-Authenticate challenge an `undecodedBasic` provider refuses a client with. */
  readonly challenge?: string;
}

/** Whether a `claims` request parameter asks for `auth_time` in the ID token. */
function asksForAuthTime(raw: string | null): boolean {
  if (raw === null) return false;
  try {
    const idToken = (JSON.parse(raw) as { id_token?: Record<string, unknown> }).id_token;
    return typeof idToken === 'object' && idToken !== null && Object.hasOwn(idToken, 'auth_time');
  } catch {
    return false;
  }
}

export async function startMockIdp(options: MockIdpOptions = {}): Promise<MockIdp> {
  const clientId = options.clientId ?? 'tokedex-test';
  const clientSecret = options.clientSecret ?? 'mock-client-secret';
  let signing = generateKeyPairSync('rsa', { modulusLength: 2048 });
  let kid = randomBytes(6).toString('hex');
  const grants = new Map<string, Grant>();
  let issuer = '';

  function idToken(grant: Grant): string {
    const now = Math.floor(Date.now() / 1000);
    const { forgery, identity } = grant;
    const alg = forgery.alg ?? 'RS256';
    const header = { alg, kid, typ: 'JWT' };
    const payload: Record<string, unknown> = {
      iss: forgery.tokenIssuer ?? issuer,
      sub: identity.sub,
      aud: forgery.audience ?? grant.clientId,
      iat: now,
      exp: now + (forgery.expiresInSeconds ?? 300),
      nonce: forgery.nonce ?? grant.nonce,
      ...(forgery.authAgeSeconds === null || !grant.sendsAuthTime ? {} : { auth_time: forgery.authTime ?? now - (forgery.authAgeSeconds ?? 0) }),
      ...(identity.email === undefined || identity.email === null ? {} : { email: identity.email, email_verified: identity.emailVerified ?? true }),
      ...(identity.name === undefined ? {} : { name: identity.name }),
      ...(identity.groups === undefined || !grant.sendsGroups ? {} : { groups: identity.groups }),
      ...identity.extra,
    };
    const input = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`;
    if (alg === 'none') return `${input}.`;
    if (alg === 'HS256') {
      // The classic confusion: an HMAC keyed with the provider's public key.
      const publicPem = signing.publicKey.export({ format: 'pem', type: 'spki' });
      return `${input}.${createHmac('sha256', publicPem).update(input).digest('base64url')}`;
    }
    const key: KeyObject = forgery.foreignKey === true ? generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey : signing.privateKey;
    return `${input}.${sign('sha256', Buffer.from(input), key).toString('base64url')}`;
  }

  const server: Server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', issuer);
      const path = url.pathname.slice(new URL(issuer).pathname.replace(/\/$/, '').length);
      if (request.method === 'GET' && path === '/.well-known/openid-configuration') {
        json(response, 200, {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
          code_challenge_methods_supported: ['S256'],
          authorization_response_iss_parameter_supported: true,
        });
        return;
      }
      if (request.method === 'GET' && path === '/jwks') {
        json(response, 200, { keys: [{ ...signing.publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }] });
        return;
      }
      if (request.method === 'POST' && path === '/token') {
        mock.tokenRequests += 1;
        const form = new URLSearchParams(await readBody(request));
        // RFC 6749 §2.3.1: both halves are form-urlencoded before base64.
        const authorization = request.headers.authorization ?? '';
        const decoded = authorization.startsWith('Basic ') ? Buffer.from(authorization.slice(6), 'base64').toString('utf8') : '';
        const colon = decoded.indexOf(':');
        const formDecode = options.undecodedBasic === true ? (value: string) => value : (value: string) => decodeURIComponent(value.replace(/\+/g, ' '));
        if (colon < 0 || formDecode(decoded.slice(0, colon)) !== clientId || formDecode(decoded.slice(colon + 1)) !== clientSecret) {
          if (options.undecodedBasic === true) response.setHeader('www-authenticate', options.challenge ?? 'Basic realm="mock"');
          json(response, 401, { error: 'invalid_client', error_description: 'The client secret supplied for a confidential client is invalid.' });
          return;
        }
        const grant = grants.get(form.get('code') ?? '');
        const verifier = form.get('code_verifier') ?? '';
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        if (grant === undefined || grant.used || grant.redirectUri !== form.get('redirect_uri') || challenge !== grant.challenge) {
          json(response, 400, { error: 'invalid_grant' });
          return;
        }
        grant.used = true;
        if (grant.forgery.rawTokenBody !== undefined) {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(grant.forgery.rawTokenBody);
          return;
        }
        json(response, 200, { access_token: randomBytes(16).toString('hex'), token_type: 'Bearer', expires_in: 300, id_token: grant.forgery.rawIdToken ?? idToken(grant) });
        return;
      }
      json(response, 404, { error: 'not_found' });
    })().catch(() => json(response, 500, { error: 'server_error' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  issuer = `http://127.0.0.1:${port}${options.issuerPath ?? ''}`;

  const mock: MockIdp = {
    issuer,
    clientId,
    clientSecret,
    tokenRequests: 0,
    authorizations: [],
    authorize(authorizeUrl, identity, forgery = {}) {
      const request = new URL(authorizeUrl);
      const params = request.searchParams;
      mock.authorizations.push(new URLSearchParams(params));
      if (params.get('client_id') !== clientId || params.get('response_type') !== 'code' || params.get('code_challenge_method') !== 'S256') {
        throw new Error(`the mock provider refuses this authorization request: ${authorizeUrl}`);
      }
      const code = randomBytes(12).toString('base64url');
      const redirectUri = params.get('redirect_uri') ?? '';
      grants.set(code, { clientId, redirectUri, nonce: params.get('nonce') ?? '', challenge: params.get('code_challenge') ?? '', identity, forgery, sendsGroups: (params.get('scope') ?? '').split(' ').includes('groups'), sendsAuthTime: options.authTimeOnRequest !== true || asksForAuthTime(params.get('claims')), used: false });
      const callback = new URL(redirectUri);
      callback.searchParams.set('code', code);
      callback.searchParams.set('state', params.get('state') ?? '');
      if (forgery.responseIssuer !== null) callback.searchParams.set('iss', forgery.responseIssuer ?? issuer);
      return callback.href;
    },
    rotateKey() {
      signing = generateKeyPairSync('rsa', { modulusLength: 2048 });
      kid = randomBytes(6).toString('hex');
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
  return mock;
}
