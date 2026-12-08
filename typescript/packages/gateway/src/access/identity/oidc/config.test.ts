// The providers file, its domain rules and the SSRF policy, without a network:
// what refuses the boot, whom a provider admits, and which endpoints the
// gateway will never fetch for SSO.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import type { IDToken } from 'oauth4webapi';
import { GatewayError } from '@tokedex/engine';
import { emailDomainAllowed, normalizeClaims } from './claims.js';
import { loadProviders, parseProviders, providerSchema, type ProviderParseContext } from './config.js';
import { endpointProblem, guardedFetch, OidcNetworkError } from './network.js';
import { safeReturnTo } from './hop-page.js';

const CONTEXT: ProviderParseContext = {
  env: { TOKEDEX_OIDC_OKTA_SECRET: 'shh', TOKEDEX_OIDC_GOOGLE_SECRET: 'shh' },
};

const OKTA = {
  id: 'okta',
  displayName: 'Okta',
  issuer: 'https://acme.okta.com',
  clientId: '0oa123',
  clientSecretEnv: 'TOKEDEX_OIDC_OKTA_SECRET',
};

const GOOGLE = {
  id: 'google',
  displayName: 'Google',
  issuer: 'https://accounts.google.com',
  clientId: '123.apps.googleusercontent.com',
  clientSecretEnv: 'TOKEDEX_OIDC_GOOGLE_SECRET',
};

function refusal(providers: unknown[], context: ProviderParseContext = CONTEXT): string {
  try {
    parseProviders({ providers }, 'providers.yaml', context);
  } catch (error) {
    assert.ok(error instanceof GatewayError, String(error));
    return error.message;
  }
  throw new Error('expected the providers file to be refused');
}

describe('the providers file', () => {

  it('refuses an oversized list on its length, without checking each element', () => {
    const parsed = providerSchema.safeParse({ ...OKTA, scopes: Array<number>(100_000).fill(0) });
    assert.ok(!parsed.success);
    assert.deepEqual(parsed.error.issues.map((issue) => `${issue.code} ${issue.path.join('.')}`), ['too_big scopes']);
  });


  it('refuses unknown fields, so a misspelt restriction never silently disappears', () => {
    assert.match(refusal([{ ...OKTA, allowedEmailDomain: ['acme.com'] }]), /allowedEmailDomain/);
  });

  it('refuses a client secret variable outside TOKEDEX_OIDC_*, and an unset one', () => {
    assert.match(refusal([{ ...OKTA, clientSecretEnv: 'TOKEDEX_MASTER_KEY' }]), /TOKEDEX_OIDC_/);
    assert.match(refusal([{ ...OKTA, clientSecretEnv: 'TOKEDEX_OIDC_MISSING' }]), /TOKEDEX_OIDC_MISSING is not set/);
  });

  it('refuses a SCIM token that could be guessed, mistyped or reused', () => {
    const token = (fill: string) => `scim-${fill}`.padEnd(44, fill);
    const env = { ...CONTEXT.env, TOKEDEX_OIDC_OKTA_SCIM: token('a'), TOKEDEX_OIDC_OKTA_NEXT: token('b'), TOKEDEX_OIDC_SHORT: 'scim-short', TOKEDEX_OIDC_GOOGLE_SCIM: token('a') };
    const okta = (scim: Record<string, unknown>) => ({ ...OKTA, scim: { tokenEnv: 'TOKEDEX_OIDC_OKTA_SCIM', linkClaim: 'sub', ...scim } });
    for (const [label, providers, context, refused] of [
      ['outside TOKEDEX_OIDC_*', [okta({ tokenEnv: 'TOKEDEX_MASTER_KEY' })], CONTEXT, /TOKEDEX_OIDC_/],
      ['unset', [okta({})], CONTEXT, /TOKEDEX_OIDC_OKTA_SCIM is not set/],
      ['too short', [okta({ tokenEnv: 'TOKEDEX_OIDC_SHORT' })], { env }, /shorter than 43/],
      ['the next token is the current one', [okta({ nextTokenEnv: 'TOKEDEX_OIDC_OKTA_SCIM' })], { env }, /the same token/],
      ['the client secret', [okta({})], { env: { ...env, TOKEDEX_OIDC_OKTA_SECRET: token('a') } }, /client secret/],
      ['another provider\'s client secret', [okta({}), GOOGLE], { env: { ...env, TOKEDEX_OIDC_GOOGLE_SECRET: token('a') } }, /google's client secret/],
      ['another provider\'s', [okta({}), { ...GOOGLE, scim: { tokenEnv: 'TOKEDEX_OIDC_GOOGLE_SCIM', linkClaim: 'sub' } }], { env }, /also okta's/],
      ['oid without the profile scope', [{ ...okta({ linkClaim: 'oid' }), scopes: ['openid', 'email'] }], { env }, /needs the profile scope/],
      ['a link claim that is not sub or oid', [okta({ linkClaim: 'email' })], { env }, /linkClaim/],
      ['pushed groups with an initial-only mapping', [{ ...okta({ groups: { key: 'displayName' } }), roleMapping: { sync: 'initial' } }], { env }, /sync initial/],
    ] as const) {
      assert.match(refusal([...providers], context), refused, label);
    }
    const [parsed] = parseProviders({ providers: [okta({ nextTokenEnv: 'TOKEDEX_OIDC_OKTA_NEXT' })] }, 'providers.yaml', { env });
    assert.equal(parsed?.scim?.tokenDigests.length, 2);
    assert.ok(!JSON.stringify(parsed).includes(token('a')), 'only digests are kept');
  });

  it('refuses multi-tenant Entra issuers', () => {
    for (const tenant of ['common', 'organizations', 'consumers']) {
      assert.match(refusal([{ ...OKTA, issuer: `https://login.microsoftonline.com/${tenant}/v2.0` }]), /multi-tenant/);
    }
  });

  it('refuses JIT without a domain allow-list or a hosted domain', () => {
    assert.match(refusal([{ ...OKTA, jit: true }]), /jit: true needs allowedEmailDomains or hostedDomain/);
    const [hosted] = parseProviders({ providers: [{ ...GOOGLE, jit: true, hostedDomain: ' Acme.COM ' }] }, 'providers.yaml', CONTEXT);
    assert.equal(hosted?.hostedDomain, 'acme.com');
    assert.match(refusal([{ ...GOOGLE, hostedDomain: '   ' }]), /hostedDomain/);
    // hd names the organisation; it does not vouch for an address the provider never marked verified.
    assert.match(refusal([{ ...GOOGLE, emailVerification: 'provider', hostedDomain: 'acme.com' }]), /emailVerification: provider needs allowedEmailDomains/);
  });

  it('warns, and still boots, when a hosted domain is set on an issuer other than Google, which never sends hd', () => {
    const warnings: string[] = [];
    const context: ProviderParseContext = { ...CONTEXT, warn: (message) => warnings.push(message) };
    const [okta] = parseProviders({ providers: [{ ...OKTA, hostedDomain: 'acme.com' }] }, 'providers.yaml', context);
    assert.equal(okta?.hostedDomain, 'acme.com');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /^\[tokedex\] TOKEDEX_OIDC_PROVIDERS_FILE providers\.yaml providers\[0\]: hostedDomain is matched against the ID token's hd claim, which only Google \(https:\/\/accounts\.google\.com\) sends; unless okta sends a matching hd, nobody new gets in through it/);
    parseProviders({ providers: [{ ...GOOGLE, hostedDomain: 'acme.com' }, { ...OKTA, allowedEmailDomains: ['acme.com'] }] }, 'providers.yaml', context);
    assert.equal(warnings.length, 1, 'Google, or no hosted domain, says nothing');
  });

  it('maps groups to org roles only, each a bounded list, and refuses anything else there', () => {
    const [none] = parseProviders({ providers: [OKTA] }, 'providers.yaml', CONTEXT);
    assert.deepEqual(none?.roleMapping.orgRoles, {});
    const [explicitNone] = parseProviders({ providers: [{ ...OKTA, roleMapping: { orgRoles: null } }] }, 'providers.yaml', CONTEXT);
    assert.deepEqual(explicitNone?.roleMapping.orgRoles, {});
    assert.match(refusal([{ ...OKTA, roleMapping: { orgRoles: { root: ['x'] } } }]), /roleMapping\.orgRoles\.root is not an org role/);
    assert.match(refusal([{ ...OKTA, roleMapping: { orgRoles: { workspace_admin: ['x'] } } }]), /workspace roles are bound on each workspace/);
    assert.match(refusal([{ ...OKTA, roleMapping: { orgRoles: ['admins'] } }]), /roleMapping\.orgRoles is \{ owner\?, admin\?, viewer\?, member\?/);
    assert.match(refusal([{ ...OKTA, roleMapping: { orgRoles: { admin: 'admins' } } }]), /roleMapping\.orgRoles\.admin is a list of at most 100/);
    assert.match(refusal([{ ...OKTA, roleMapping: { orgRoles: { admin: [''] } } }]), /roleMapping\.orgRoles\.admin is a list/);
    assert.match(refusal([{ ...OKTA, roleMapping: { orgRoles: { admin: Array.from({ length: 101 }, (_, index) => `g${index}`) } } }]), /at most 100/);
  });

  it('refuses a mapping that could never take effect, and trusts no claim but groups', () => {
    assert.match(refusal([{ ...OKTA, roleMapping: { orgRoles: { owner: ['admins'] } } }]), /orgRoles\.owner can only be granted with roleMapping\.allowSuperRole: true/);
    assert.match(refusal([{ ...OKTA, roleMapping: { allowSuperRole: false, orgRoles: { owner: ['admins'] } } }]), /allowSuperRole: true/);
    const [owners] = parseProviders({ providers: [{ ...OKTA, roleMapping: { allowSuperRole: true, orgRoles: { owner: ['admins'] } } }] }, 'providers.yaml', CONTEXT);
    assert.deepEqual(owners?.roleMapping.orgRoles, { owner: ['admins'] });
    // Without the groups claim trusted, no group is ever read.
    assert.match(refusal([{ ...OKTA, trustedClaims: [], roleMapping: { orgRoles: { member: ['eng'] } } }]), /orgRoles maps groups, so trustedClaims must include groups/);
    assert.match(refusal([{ ...OKTA, trustedClaims: [], jit: true, allowedEmailDomains: ['acme.com'] }]), /jit: true .*trustedClaims must include groups/);
    const [untrusting] = parseProviders({ providers: [{ ...OKTA, trustedClaims: [] }] }, 'providers.yaml', CONTEXT);
    assert.deepEqual(untrusting?.trustedClaims, []);
    // Attribute sync is gone: groups is the only claim there is to trust.
    assert.match(refusal([{ ...OKTA, trustedClaims: ['groups', 'department'] }]), /trustedClaims/);
    assert.match(refusal([{ ...OKTA, trustedClaims: ['department'] }]), /the only trusted claim is groups/);
  });

  it('refuses an issuer the gateway would never fetch', () => {
    assert.match(refusal([{ ...OKTA, issuer: 'http://idp.example.com' }]), /plain http/);
    assert.match(refusal([{ ...OKTA, issuer: 'http://127.0.0.1:5556/dex' }]), /allowInsecureHttp/);
    assert.match(refusal([{ ...OKTA, issuer: 'https://169.254.169.254' }]), /metadata/);
    assert.match(refusal([{ ...OKTA, issuer: 'https://10.0.0.5/dex' }]), /private/);
    const [dex] = parseProviders({ providers: [{ ...OKTA, issuer: 'http://127.0.0.1:5556/dex', allowInsecureHttp: true }] }, 'providers.yaml', CONTEXT);
    assert.equal(dex?.issuer, 'http://127.0.0.1:5556/dex');
  });

  it('reads the file the env names, YAML or JSON, and refuses one it cannot read', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aa-providers-'));
    try {
      const path = join(dir, 'providers.yaml');
      writeFileSync(path, 'providers:\n  - id: okta\n    displayName: Okta\n    issuer: https://acme.okta.com\n    clientId: 0oa123\n    clientSecretEnv: TOKEDEX_OIDC_OKTA_SECRET\n');
      assert.equal(loadProviders({ ...CONTEXT, env: { ...CONTEXT.env, TOKEDEX_OIDC_PROVIDERS_FILE: path } }).length, 1);
      assert.deepEqual(loadProviders(CONTEXT), []);
      assert.throws(() => loadProviders({ ...CONTEXT, env: { TOKEDEX_OIDC_PROVIDERS_FILE: join(dir, 'missing.yaml') } }), /cannot be read/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the domain rules', () => {
  it('hostedDomain alone admits a proven address whose hd matches whatever its domain; allowedEmailDomains alone its listed domains; both need both; neither admits nobody', () => {
    const providers = parseProviders({
      providers: [
        OKTA,
        { ...GOOGLE, id: 'hosted-only', hostedDomain: 'northwind.example' },
        { ...OKTA, id: 'domains-only', allowedEmailDomains: ['northwind.test'] },
        { ...GOOGLE, id: 'both', hostedDomain: 'northwind.example', allowedEmailDomains: ['northwind.test'] },
      ],
    }, 'providers.yaml', CONTEXT);
    const token = (email: string, hd: unknown, verified = true): IDToken => ({ iss: GOOGLE.issuer, sub: email, aud: GOOGLE.clientId, iat: 0, exp: 0, email, email_verified: verified, ...(hd === undefined ? {} : { hd }) }) as IDToken;
    // Whether each provider admits the token: neither rule, hostedDomain alone, allowedEmailDomains alone, both.
    const table: readonly (readonly [string, IDToken, readonly boolean[]])[] = [
      ['the organisation\'s hd, an address off the list', token('ann@subsidiary.test', 'Northwind.Example'), [false, true, false, false]],
      ['the organisation\'s hd, a listed address', token('bo@northwind.test', 'northwind.example'), [false, true, true, true]],
      ['another organisation\'s hd', token('cy@northwind.test', 'elsewhere.example'), [false, false, true, false]],
      ['no hd', token('di@northwind.test', undefined), [false, false, true, false]],
      ['an hd that is not a string', token('ed@northwind.test', 42), [false, false, true, false]],
      ['the organisation\'s hd, an unverified address', token('fi@northwind.test', 'northwind.example', false), [false, false, false, false]],
    ];
    for (const [label, idToken, expected] of table) {
      assert.deepEqual(providers.map((provider) => emailDomainAllowed(provider, normalizeClaims(provider, idToken))), expected, label);
    }
    const hostedOnly = providers[1]!;
    assert.equal(normalizeClaims(hostedOnly, token('ann@subsidiary.test', 'Northwind.Example')).hostedDomain, 'northwind.example');
    assert.equal(normalizeClaims(hostedOnly, token('ed@northwind.test', 42)).hostedDomain, null);
  });


  it('sets aside an email claim the gateway does not accept, with why and never the address', () => {
    const [okta] = parseProviders({ providers: [OKTA] }, 'providers.yaml', CONTEXT);
    const token = (email: unknown): IDToken => ({ iss: OKTA.issuer, sub: 'odd-1', aud: OKTA.clientId, iat: 0, exp: 0, email_verified: true, ...(email === undefined ? {} : { email }) }) as IDToken;
    for (const [email, why] of [['dev@localhost', /not an email address/], [`${'x'.repeat(250)}@northwind.test`, /at most 254/], [42, /must be a string/]] as const) {
      const view = normalizeClaims(okta!, token(email));
      assert.equal(view.claims.email, null, String(email));
      assert.equal(view.emailVerified, false);
      assert.match(view.emailProblem ?? '', why, String(email));
      assert.equal(view.emailProblem!.includes(String(email)), false, 'the reason never carries the address');
    }
    assert.equal(normalizeClaims(okta!, token(undefined)).emailProblem, null, 'a token with no address has nothing to explain');
    assert.equal(normalizeClaims(okta!, token('Eli@Northwind.test')).emailProblem, null);
  });
});

describe('the SSO network policy', () => {
  const strict = { allowInsecureHttp: false, allowPrivateNetwork: false };
  it('refuses metadata, link-local, private and credentialed endpoints', () => {
    for (const url of [
      'https://169.254.169.254/latest/meta-data',
      'https://[fd00:ec2::254]/',
      'https://metadata.google.internal/computeMetadata',
      'https://100.100.100.200/',
      'https://192.168.1.10/token',
      'https://user:pass@idp.example.com/token',
      'ftp://idp.example.com/',
      'http://idp.example.com/token',
    ]) {
      assert.notEqual(endpointProblem(url, strict), undefined, url);
    }
    assert.equal(endpointProblem('https://idp.example.com/token', strict), undefined);
    // Opting in to a private network never lets metadata through.
    assert.notEqual(endpointProblem('https://169.254.169.254/', { allowInsecureHttp: true, allowPrivateNetwork: true }), undefined);
    assert.equal(endpointProblem('https://10.1.2.3/token', { allowInsecureHttp: false, allowPrivateNetwork: true }), undefined);
  });

  it('judges an address by what it reaches, whatever its spelling', () => {
    const open = { allowInsecureHttp: true, allowPrivateNetwork: true };
    // Unspecified addresses reach this machine; they are refused even opted in.
    for (const url of ['https://0.0.0.0/', 'https://0/', 'https://0.1.2.3/', 'https://[::]/']) {
      assert.match(endpointProblem(url, strict) ?? '', /unspecified/, url);
      assert.notEqual(endpointProblem(url, open), undefined, url);
    }
    // IPv4-mapped, IPv4-compatible and NAT64 spellings of the metadata service.
    for (const url of ['https://[::ffff:169.254.169.254]/', 'https://[::ffff:a9fe:a9fe]/', 'https://[::a9fe:a9fe]/', 'https://[64:ff9b::a9fe:a9fe]/', 'https://[64:ff9b::169.254.169.254]/']) {
      assert.match(endpointProblem(url, strict) ?? '', /metadata/, url);
      assert.match(endpointProblem(url, open) ?? '', /metadata/, url);
    }
    // Link-local stays refused opted in, in either family and any spelling.
    for (const url of ['https://169.254.1.1/', 'https://[::ffff:169.254.1.1]/', 'https://[fe80::1]/', 'https://[febf::1]/']) {
      assert.match(endpointProblem(url, open) ?? '', /link-local/, url);
    }
    // A mapped private address is private, and a mapped loopback one is this machine.
    assert.match(endpointProblem('https://[::ffff:10.0.0.1]/', strict) ?? '', /private/);
    assert.equal(endpointProblem('https://[::ffff:10.0.0.1]/', { allowInsecureHttp: false, allowPrivateNetwork: true }), undefined);
    assert.match(endpointProblem('https://[::ffff:127.0.0.1]/', strict) ?? '', /loopback/);
    assert.match(endpointProblem('https://localhost:8443/token', strict) ?? '', /this machine/);
    assert.equal(endpointProblem('https://localhost:8443/token', { allowInsecureHttp: true, allowPrivateNetwork: false }), undefined);
    // A public address in a mapped spelling is still a public address.
    assert.equal(endpointProblem('https://[::ffff:203.0.113.10]/', strict), undefined);
  });

  it('checks every request the relying party makes, follows no redirect and caps the body', async () => {
    const calls: string[] = [];
    const fetcher = guardedFetch(strict, async (url) => {
      calls.push(url);
      if (url.endsWith('/redirect')) return new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/' } });
      if (url.endsWith('/huge')) return new Response('x'.repeat(300 * 1024));
      return Response.json({ ok: true });
    });
    await assert.rejects(fetcher('https://10.0.0.1/jwks', { method: 'GET' }), OidcNetworkError);
    assert.deepEqual(calls, [], 'a refused endpoint is never contacted');
    await assert.rejects(fetcher('https://idp.example.com/redirect', { method: 'GET' }), /redirect/);
    await assert.rejects(fetcher('https://idp.example.com/huge', { method: 'GET' }), /larger than/);
    assert.deepEqual(await (await fetcher('https://idp.example.com/ok', { method: 'GET' })).json(), { ok: true });
  });
});

describe('the SSO callback\'s return path', () => {
  it('stays on this gateway\'s dashboard, whatever it is given', () => {
    for (const hostile of ['//evil.test', '/\\evil.test', '/%2F%2Fevil.test', 'javascript:alert(1)', 'https://evil.test/', '/control/v1/me', '/auth/v1/logout', '/v1/models', '/"><script>', 42, undefined]) {
      assert.equal(safeReturnTo(hostile), '/', String(hostile));
    }
    // Judged as the path the browser loads: dot segments, plain or encoded, resolve first.
    for (const hostile of ['/x/../auth/v1/oidc/mock/callback?code=a&state=b', '/%2e%2e/control/v1/me', '/%2E%2E/control/v1/me', '/./control/v1/me', '/users/.%2e/.%2e/v1/models', '/x/..%2f..%2fcontrol/v1/me', '/..', '/users/..']) {
      assert.equal(safeReturnTo(hostile), '/', hostile);
    }
    assert.equal(safeReturnTo('/account/?tab=sessions'), '/account/?tab=sessions');
    assert.equal(safeReturnTo('/users/'), '/users/');
  });
});
