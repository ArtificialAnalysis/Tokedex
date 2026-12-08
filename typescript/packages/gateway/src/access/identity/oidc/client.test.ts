// The relying party's client authentication against a provider that, like
// Okta, does not form-decode the Basic header, and what a refused client
// leaves in the operator log.

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { afterAll as after, beforeAll as before, describe, it } from 'vitest';
import { clientSecretBasic, createOidcClient, OidcCallbackError, type OidcClient } from './client.js';
import { parseProviders } from './config.js';
import { startMockIdp, type GrantForgery, type MockIdp } from './mock-idp.fixtures.js';

// Okta secrets are drawn from [A-Za-z0-9_-], so most carry a `-` or `_`.
const SECRET = 'okta-like_client-secret';

function clientFor(idp: MockIdp, secret: string): OidcClient {
  const [provider] = parseProviders({
    providers: [{ id: 'okta', displayName: 'Okta', issuer: idp.issuer, clientId: idp.clientId, clientSecretEnv: 'TOKEDEX_OIDC_OKTA_SECRET', allowInsecureHttp: true, allowedEmailDomains: ['northwind.test'] }],
  }, 'providers.json', { env: { TOKEDEX_OIDC_OKTA_SECRET: secret }, warn: () => undefined });
  return createOidcClient({ provider: provider!, redirectUri: 'http://127.0.0.1:1/auth/v1/oidc/okta/callback' });
}

async function refusal(attempt: Promise<unknown>): Promise<string> {
  const refused = await attempt.then(() => undefined, (error: unknown) => error);
  assert.ok(refused instanceof OidcCallbackError);
  return refused.message;
}

async function signInThrough(idp: MockIdp, client: OidcClient, forgery: GrantForgery = {}, expectedState?: string) {
  const state = randomBytes(8).toString('base64url');
  const nonce = randomBytes(8).toString('base64url');
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  const callback = idp.authorize(await client.authorizeUrl({ state, nonce, codeChallenge, fresh: false }), { sub: 'okta-1', email: 'one@northwind.test' }, forgery);
  return client.exchange(new URL(callback), { state: expectedState ?? state, nonce, codeVerifier });
}

describe('client_secret_basic', () => {
  let idp: MockIdp;

  before(async () => {
    idp = await startMockIdp({ clientId: 'tokedex-okta', clientSecret: SECRET, undecodedBasic: true });
  });

  after(async () => {
    await idp.close();
  });

  it('leaves the unreserved -._~ of the id and secret as they are, and form-encodes the rest', () => {
    const headers = new Headers();
    void clientSecretBasic("a-b_c.d~e f!'()*:+")(undefined as never, { client_id: 'id-with_dash' }, new URLSearchParams(), headers);
    assert.equal(headers.get('authorization'), `Basic ${btoa("id-with_dash:a-b_c.d~e+f%21%27%28%29%2A%3A%2B")}`);
  });

  it('signs in through a provider that compares the Basic header without decoding it', async () => {
    const { idToken } = await signInThrough(idp, clientFor(idp, SECRET));
    assert.equal(idToken.sub, 'okta-1');
  });

  it('logs the error code of a refused client, not the parsed challenge object', async () => {
    assert.equal(await refusal(signInThrough(idp, clientFor(idp, 'not-the-secret'))), 'the code exchange or ID token was refused: the provider answered 401 with a basic challenge: invalid_client');
  });
});

describe('what a refused sign-in logs', () => {
  let decoding: MockIdp;
  let prose: MockIdp;

  before(async () => {
    decoding = await startMockIdp({ clientId: 'tokedex-decoding', clientSecret: SECRET });
    prose = await startMockIdp({ clientId: 'tokedex-prose', clientSecret: SECRET, undecodedBasic: true, challenge: 'Basic realm="mock", error="The client secret supplied is invalid, see https://example.test/help"' });
  });

  after(async () => {
    await decoding.close();
    await prose.close();
  });

  it('logs the body\'s error code of a refusal without a challenge', async () => {
    assert.equal(await refusal(signInThrough(decoding, clientFor(decoding, 'not-the-secret'))), 'the code exchange or ID token was refused: the provider answered 401: invalid_client');
  });

  it('logs no prose a provider puts in a challenge\'s error parameter, and falls back to the body\'s code', async () => {
    assert.equal(await refusal(signInThrough(prose, clientFor(prose, 'not-the-secret'))), 'the code exchange or ID token was refused: the provider answered 401 with a basic challenge: invalid_client');
  });

  it('logs what was wrong with a malformed or encrypted ID token, never the token', async () => {
    for (const [rawIdToken, said] of [['IDTOKEN-RAW-VALUE.only-two', 'Invalid JWT'], ['IDTOKEN.RAW.VALUE.five.parts', 'JWE decryption is not configured']] as const) {
      const message = await refusal(signInThrough(decoding, clientFor(decoding, SECRET), { rawIdToken }));
      assert.match(message, new RegExp(`^the code exchange or ID token was refused: ${said}( \\([\\w.-]+\\))?$`, 'u'), message);
    }
  });

  it('quotes no text from a token response or an ID token that is not JSON', async () => {
    const b64u = (text: string) => Buffer.from(text).toString('base64url');
    for (const forgery of [
      { rawTokenBody: 'ACCESS-CANARY-tok' },
      { rawTokenBody: '{"token_type":"Bearer","id_token":eyJ-CANARY-unquoted}' },
      { rawIdToken: `${b64u('{"alg":"RS256"}')}.${b64u('claim-canary@nw.test')}.c2ln` },
      { rawIdToken: `${b64u('HEADER-CANARY-short')}.${b64u('{}')}.c2ln` },
    ]) {
      const message = await refusal(signInThrough(decoding, clientFor(decoding, SECRET), forgery));
      assert.match(message, /^the code exchange or ID token was refused: failed to parse [^:]+ \([\w.-]+\)$/u, message);
      assert.doesNotMatch(message, /canary/iu);
    }
  });

  it('logs a mismatched state by its message and code, with no parsed value', async () => {
    const message = await refusal(signInThrough(decoding, clientFor(decoding, SECRET), {}, 'another-state'));
    assert.match(message, /^the authorization response was refused: unexpected "state" response parameter value \([\w.-]+\)$/u, message);
  });

  it('logs only the error code of an error response, never its description or the callback query', async () => {
    const client = clientFor(decoding, SECRET);
    await client.authorizeUrl({ state: 'state-1', nonce: 'nonce-1', codeChallenge: 'challenge-1', fresh: false });
    const callback = new URL(client.redirectUri);
    for (const [name, value] of [['error', 'access_denied'], ['error_description', 'person@example.test was denied'], ['state', 'state-1'], ['iss', decoding.issuer]]) callback.searchParams.set(name!, value!);
    assert.equal(await refusal(client.exchange(callback, { state: 'state-1', nonce: 'nonce-1', codeVerifier: 'verifier-1' })), 'the authorization response was refused: the provider returned an error: access_denied');
  });
});
