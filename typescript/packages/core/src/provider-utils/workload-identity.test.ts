import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import { ConfigurationError, RouterError } from '@tokedex/core';
import { createRequestAuthorizerRegistry, createWorkloadIdentityMinter, requestAuthorization, type CredentialCandidate, type WorkloadIdentityProfile } from '@tokedex/core/provider-utils';

const PROFILE: WorkloadIdentityProfile = { exchange: 'openai-token-exchange', tokenEndpoint: 'https://auth.fixture.invalid/oauth/token', reference: 'OPENAI_WORKLOAD_IDENTITY' };
const principalOf = (serviceAccountId = 'sa-fixture') => JSON.stringify({ identityProviderId: 'idp-fixture', serviceAccountId, source: 'pod' });
const PRINCIPAL = principalOf();
const SCOPE = { tenantId: 'tenant', providerTenantId: 'openai-default', reference: 'OPENAI_API_KEY' };
const UPSTREAM = 'https://api.fixture.invalid';

// Synthetic JWT-shaped identity tokens; the minter never parses them.
const jwt = (n: number) => `eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJwb2QtJHtufSJ9.sig-${n}`;
// A one-hour token, with OpenAI's absolute `expires_at` in seconds.
const hour = (n: number, now: number) => Response.json({ access_token: `minted-${n}`, token_type: 'Bearer', expires_in: 3600, expires_at: Math.floor(now / 1000) + 3600 });

afterEach(() => { vi.useRealTimers(); });

interface Harness {
  readonly exchanges: { readonly url: string; readonly headers: Record<string, string>; readonly body: Record<string, unknown> }[];
  readonly clock: { now: number };
  readonly reports: string[];
  assertion: string;
  principal: string;
  respond: (n: number) => Response | Promise<Response>;
  read: () => Promise<string>;
  headers: (candidate?: Partial<CredentialCandidate>) => Promise<Readonly<Record<string, string>>>;
  secrets: () => readonly string[];
  settled: () => Promise<void>;
}

function harness(options: { readonly bound?: boolean; readonly mints?: boolean } = {}): Harness {
  const exchanges: Harness['exchanges'][number][] = [];
  const clock = { now: 1_000_000_000_000 };
  const reports: string[] = [];
  const h: Harness = {
    exchanges, clock, reports,
    assertion: jwt(1),
    principal: PRINCIPAL,
    respond: (n) => hour(n, clock.now),
    read: async () => h.assertion,
    headers: async () => ({}),
    secrets: () => [],
    settled: async () => undefined,
  };
  const fetchImpl: typeof fetch = async (url, init) => {
    exchanges.push({ url: String(url), headers: Object.fromEntries(new Headers(init?.headers)), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return h.respond(exchanges.length);
  };
  const minter = createWorkloadIdentityMinter({ fetch: fetchImpl, now: () => clock.now, report: (message) => reports.push(message), sources: {
    bound: (source, binding) => (options.bound ?? true) && source === 'pod' && binding === PROFILE.reference,
    read: () => h.read(),
  } });
  const registry = createRequestAuthorizerRegistry({ kinds: ['static-header'], fetch: fetchImpl, now: () => clock.now, ...(options.mints === false ? {} : { workloadIdentity: minter }) });
  let last: readonly string[] = [];
  h.headers = async (candidate = {}) => {
    const authorize = registry.authorizer({ type: 'bearer', header: 'authorization' }, SCOPE, {
      candidateId: 'OPENAI_API_KEY', read: () => { throw new Error('unset'); }, readIfSet: () => undefined,
      readCompanion: (name) => name === PROFILE.reference ? h.principal : undefined, ...candidate,
    }, PROFILE);
    const scope = requestAuthorization(authorize, UPSTREAM);
    try {
      return await scope.headers({ method: 'POST', url: `${UPSTREAM}/v1/responses`, headers: { authorization: 'caller', 'content-type': 'application/json' }, body: '{}' }, new AbortController().signal);
    } finally { last = scope.secrets; }
  };
  h.secrets = () => last;
  h.settled = () => minter.settled();
  return h;
}

const routerError = (kind: string, subkind: string, credentialFault?: true) => (error: unknown) => error instanceof RouterError
  && error.data.kind === kind && (error.data as { readonly subkind?: string }).subkind === subkind
  && (credentialFault === undefined || (error.data as { readonly credentialFault?: boolean }).credentialFault === true)
  && !error.message.includes('minted') && !error.message.includes('eyJ') && !error.message.includes('idp-fixture');

test('a principal is exchanged once with the reviewed request and sent as the only bearer', async () => {
  const h = harness();
  const headers = await h.headers();
  assert.deepEqual(h.exchanges, [{
    url: PROFILE.tokenEndpoint,
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: {
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', subject_token: jwt(1),
      subject_token_type: 'urn:ietf:params:oauth:token-type:jwt', identity_provider_id: 'idp-fixture', service_account_id: 'sa-fixture',
    },
  }]);
  assert.deepEqual(headers, { 'content-type': 'application/json', authorization: 'Bearer minted-1' });
  for (const secret of ['minted-1', PRINCIPAL, jwt(1)]) assert.ok(h.secrets().includes(secret));
  await h.headers();
  assert.equal(h.exchanges.length, 1);
});

test('past the soft deadline concurrent requests share one exchange of the unchanged identity token, and a transient failure keeps the held token', async () => {
  const h = harness();
  await h.headers();
  h.respond = (n) => n === 2 ? new Response('{}', { status: 503 }) : hour(n, h.clock.now);
  // Past the soft deadline (2370 s): three requests at once, one exchange behind them, and it fails.
  h.clock.now += 2_500_000;
  const answers = await Promise.all([h.headers(), h.headers(), h.headers()]);
  assert.deepEqual(answers.map((headers) => headers['authorization']), ['Bearer minted-1', 'Bearer minted-1', 'Bearer minted-1']);
  await h.settled();
  assert.deepEqual(h.exchanges.map((exchange) => exchange.body['subject_token']), [jwt(1), jwt(1)]);
  // The held token still answers; ten seconds after the failure the same identity token is exchanged again, and recovers.
  h.clock.now += 10_000;
  assert.equal((await h.headers())['authorization'], 'Bearer minted-1');
  await h.settled();
  assert.equal(h.exchanges.length, 3);
  assert.equal((await h.headers())['authorization'], 'Bearer minted-3');
});

const GOOGLE: WorkloadIdentityProfile = {
  exchange: 'google-sts', tokenEndpoint: 'https://sts.googleapis.com/v1/token',
  reference: 'VERTEX_WORKLOAD_IDENTITY', scope: 'https://www.googleapis.com/auth/cloud-platform',
};
function vertexPrincipal(serviceAccountEmail?: string) {
  return JSON.stringify({ source: 'pod', projectNumber: '12345', poolId: 'pool', providerId: 'issuer', serviceAccountEmail });
}

test('Vertex partitions direct and impersonated tokens by principal and fails closed on invalid IAM expiry', async () => {
  const sensitive: string[] = [];
  const context = { signal: new AbortController().signal, registerSensitiveValues: (...values: readonly string[]) => { sensitive.push(...values); } };
  let exchanges = 0;
  const minter = createWorkloadIdentityMinter({
    now: () => Date.parse('2026-01-01T00:00:00Z'),
    sources: { bound: () => true, read: async () => jwt(1) },
    fetch: async (url) => {
      if (url === GOOGLE.tokenEndpoint) return Response.json({ access_token: `sts-${++exchanges}`, token_type: 'Bearer', expires_in: 3600 });
      const expiry = ['2026-01-01T01:00:00Z', '2026-01-01T00:00:30Z', '2026-02-30T12:00:00Z'][exchanges - 2];
      return Response.json({ accessToken: 'impersonated', expireTime: expiry });
    },
  });
  const token = (email?: string) => minter.token(GOOGLE, SCOPE, 'vertex', vertexPrincipal(email), context);
  assert.equal(await token(), 'sts-1');
  assert.equal(await token('fixture-project@appspot.gserviceaccount.com'), 'impersonated');
  await assert.rejects(token('expired-project@appspot.gserviceaccount.com'), /malformed response/u);
  await assert.rejects(token('invalid-project@appspot.gserviceaccount.com'), /malformed response/u);
  assert.equal(await token(), 'sts-1');
  assert.equal(exchanges, 4);
  assert.ok(sensitive.includes('sts-2') && sensitive.includes('sts-3') && sensitive.includes('sts-4'));
});

test('Vertex file read, STS and IAM share one deadline, including late answers', async () => {
  for (const stsMs of [18_000, 17_000]) {
    let now = Date.parse('2026-01-01T00:00:00Z');
    let posts = 0;
    const minter = createWorkloadIdentityMinter({
      now: () => now,
      sources: { bound: () => true, read: async () => { now += 12_000; return jwt(1); } },
      fetch: async () => {
        if (++posts === 1) {
          now += stsMs;
          return Response.json({ access_token: 'intermediate', token_type: 'Bearer', expires_in: 3600 });
        }
        now += 1_000;
        return Response.json({ accessToken: 'late', expireTime: '2026-01-01T01:00:00Z' });
      },
    });
    const context = { signal: new AbortController().signal, registerSensitiveValues: () => undefined };
    await assert.rejects(minter.token(GOOGLE, SCOPE, 'vertex', vertexPrincipal('fixture-project@appspot.gserviceaccount.com'), context), /timeout/u);
    assert.equal(posts, stsMs === 18_000 ? 1 : 2);
  }
});

test('Entra deployments share a token only when they ask for the same scope', async () => {
  const exchanges: string[] = [];
  const minter = createWorkloadIdentityMinter({
    fetch: async (url, init) => {
      exchanges.push(`${String(url)} ${new URLSearchParams(String(init?.body)).get('scope')}`);
      return Response.json({ access_token: `entra-${exchanges.length}`, token_type: 'Bearer', expires_in: 3600 });
    },
    sources: { bound: () => true, read: async () => jwt(1) },
  });
  const entra = (scope: string): WorkloadIdentityProfile => ({ exchange: 'entra-client-assertion', tokenEndpoint: 'https://login.fixture.invalid/{tenantId}/oauth2/v2.0/token', scope, reference: 'AZURE_WORKLOAD_IDENTITY' });
  const principal = JSON.stringify({ tenantId: '00000000-0000-4000-8000-00000000aaaa', clientId: '00000000-0000-4000-8000-00000000cccc', source: 'pod' });
  const context = { signal: new AbortController().signal, registerSensitiveValues: () => undefined };
  const scope = { tenantId: 'tenant', providerTenantId: 'azure-default', reference: 'AZURE_API_KEY' };
  const tokens = [
    await minter.token(entra('https://ai.azure.com/.default'), scope, 'AZURE_API_KEY', principal, context),
    await minter.token(entra('https://ai.azure.com/.default'), scope, 'AZURE_API_KEY', principal, context),
    await minter.token(entra('https://cognitiveservices.azure.com/.default'), scope, 'AZURE_API_KEY', principal, context),
  ];
  assert.deepEqual(tokens, ['entra-1', 'entra-1', 'entra-2']);
  assert.deepEqual(exchanges, [
    'https://login.fixture.invalid/00000000-0000-4000-8000-00000000aaaa/oauth2/v2.0/token https://ai.azure.com/.default',
    'https://login.fixture.invalid/00000000-0000-4000-8000-00000000aaaa/oauth2/v2.0/token https://cognitiveservices.azure.com/.default',
  ]);
});

test('a failed exchange is retried no sooner than ten seconds after it was sent, however long the source took', async () => {
  const h = harness();
  h.read = async () => { h.clock.now += 12_000; return h.assertion; };
  h.respond = (n) => n === 1 ? new Response('{}', { status: 503 }) : hour(n, h.clock.now);
  await assert.rejects(h.headers(), routerError('Provider', 'ServiceUnavailable'));
  await assert.rejects(h.headers(), routerError('Provider', 'ServiceUnavailable'));
  assert.equal(h.exchanges.length, 1);
  h.clock.now += 10_000;
  assert.equal((await h.headers())['authorization'], 'Bearer minted-2');
});

test('a refresh runs behind the request while the token is valid, and never serves it past its hard deadline', async () => {
  const h = harness();
  await h.headers();
  let answer: (response: Response) => void = () => undefined;
  let sent: () => void = () => undefined;
  const stalled = new Promise<void>((resolve) => { sent = resolve; });
  // The refresh behind the request stalls at the token endpoint; any later exchange is refused.
  h.respond = (n) => n === 2 ? new Promise((resolve) => { answer = resolve; sent(); }) : new Response('{}', { status: 503 });
  h.assertion = jwt(2);
  h.clock.now += 2_500_000;
  // The request that started the refresh does not wait for it.
  assert.equal((await h.headers())['authorization'], 'Bearer minted-1');
  await stalled;
  // Past the hard deadline the expired token is never served: the request gets the refresh's failure, whether it joins it or starts its own.
  h.clock.now += 1_200_000;
  const late = h.headers();
  answer(new Response('{}', { status: 503 }));
  await assert.rejects(late, routerError('Provider', 'ServiceUnavailable'));
});

test('OpenAI: a transient token endpoint failure answers with its own class until the next attempt, which recovers', async () => {
  const h = harness();
  h.respond = (n) => n === 1 ? new Response('{"detail":"secret-detail"}', { status: 503 }) : hour(n, h.clock.now);
  await assert.rejects(h.headers(), routerError('Provider', 'ServiceUnavailable'));
  // Within the retry interval nothing is sent, and the failure keeps its class, so a Group fails over as it did.
  h.clock.now += 1_000;
  await assert.rejects(h.headers(), routerError('Provider', 'ServiceUnavailable'));
  assert.equal(h.exchanges.length, 1);
  // The same identity token is exchanged again: OpenAI does not limit a token to one exchange.
  h.clock.now += 10_000;
  assert.equal((await h.headers())['authorization'], 'Bearer minted-2');
  assert.deepEqual(h.exchanges.map(({ body }) => body['subject_token']), [jwt(1), jwt(1)]);
  assert.deepEqual(h.reports, [
    'workload identity for OPENAI_WORKLOAD_IDENTITY: source pod: credential exchange failed: http status 503',
    'workload identity for OPENAI_WORKLOAD_IDENTITY: minted',
  ]);
});

test('OpenAI: a principal refused by the token endpoint recovers once it is corrected, with the same identity token', async () => {
  const h = harness();
  h.principal = principalOf('sa-mistyped');
  h.respond = (n) => n === 1 ? new Response('{}', { status: 401 }) : hour(n, h.clock.now);
  await assert.rejects(h.headers(), routerError('Provider', 'Authentication', true));
  h.principal = principalOf('sa-fixture');
  assert.equal((await h.headers())['authorization'], 'Bearer minted-2');
  assert.deepEqual(h.exchanges.map(({ body }) => [body['subject_token'], body['service_account_id']]), [[jwt(1), 'sa-mistyped'], [jwt(1), 'sa-fixture']]);
});

test('an identity source that yields no token is a credential fault, so a Group moves to its next deployment', async () => {
  const h = harness();
  h.read = async () => { throw new Error('ENOENT: /var/run/secrets/token'); };
  await assert.rejects(h.headers(), (error) => routerError('Provider', 'Authentication', true)(error) && !(error as Error).message.includes('/var/run'));
  assert.equal(h.exchanges.length, 0);
  assert.deepEqual(h.reports, ['workload identity for OPENAI_WORKLOAD_IDENTITY: source pod: credential exchange failed: identity source unavailable']);
});

test('one deadline bounds the source read and the exchange, and a source that answers late is never exchanged', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const h = harness();
  let release: ((token: string) => void) | undefined;
  h.read = () => new Promise((resolve) => { release = resolve; });
  const refused = assert.rejects(h.headers(), routerError('Network', 'Timeout'));
  while (release === undefined) await new Promise((resolve) => setImmediate(resolve));
  await vi.advanceTimersByTimeAsync(30_000);
  await refused;
  release(jwt(1));
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(h.exchanges.length, 0);
});

test('a token lives no longer than the earlier of its two expiries, and an OpenAI token at most an hour', async () => {
  const h = harness();
  h.respond = (n) => Response.json({ access_token: `minted-${n}`, token_type: 'Bearer', expires_in: 7200, expires_at: Math.floor(h.clock.now / 1000) + 36_000 });
  await h.headers();
  // Past an hour, less the 30 s margin, the token is not served and a new one is exchanged.
  h.clock.now += 3_571_000;
  assert.equal((await h.headers())['authorization'], 'Bearer minted-2');
});

test('concurrent requests share one exchange', async () => {
  const h = harness();
  const all = await Promise.all([h.headers(), h.headers(), h.headers()]);
  assert.equal(h.exchanges.length, 1);
  assert.deepEqual(all.map((headers) => headers['authorization']), ['Bearer minted-1', 'Bearer minted-1', 'Bearer minted-1']);
});

test('the key is used without a principal; beside a principal it is ignored and never read, even when the principal cannot mint', async () => {
  const keyReads: string[] = [];
  const key = { read: () => { keyReads.push('read'); return 'sk-fixture'; }, readIfSet: () => { keyReads.push('readIfSet'); return 'sk-fixture'; } };
  const plain = harness();
  assert.equal((await plain.headers({ ...key, readCompanion: () => undefined }))['authorization'], 'Bearer sk-fixture');
  assert.equal(plain.exchanges.length, 0);
  keyReads.length = 0;
  const both = harness();
  assert.equal((await both.headers(key))['authorization'], 'Bearer minted-1');
  assert.equal(both.exchanges.length, 1);
  for (const [h, candidate] of [
    [harness({ bound: false }), key],
    [harness({ mints: false }), key],
  ] as const) {
    await assert.rejects(h.headers(candidate), ConfigurationError);
    assert.equal(h.exchanges.length, 0);
  }
  assert.deepEqual(keyReads, []);
});

test('readiness admits a principal only when it parses and names a source bound to its binding', () => {
  const minter = createWorkloadIdentityMinter({ fetch: async () => new Response(), sources: { bound: (source, binding) => source === 'pod' && binding === PROFILE.reference, read: async () => jwt(1) } });
  assert.equal(minter.admits(PROFILE, PRINCIPAL), true);
  assert.equal(minter.admits(PROFILE, JSON.stringify({ identityProviderId: 'idp-fixture', serviceAccountId: 'sa-fixture', source: 'other' })), false);
  assert.equal(minter.admits(PROFILE, '{"source":"pod"}'), false);
  assert.equal(minter.admits({ ...PROFILE, reference: 'ANOTHER_BINDING' }, PRINCIPAL), false);
});

test('a principal\'s client id, where its identity provider requires one, is sent as client_id', async () => {
  const h = harness();
  h.principal = JSON.stringify({ identityProviderId: 'idp-fixture', serviceAccountId: 'sa-fixture', clientId: 'client-fixture', source: 'pod' });
  await h.headers();
  assert.equal(h.exchanges[0]?.body['client_id'], 'client-fixture');
});

// Like Anthropic with check_jti on: an identity token it accepted is refused after, with an opaque 401.
function anthropic(options: { readonly status?: (n: number) => number | 'network' } = {}) {
  const profile: WorkloadIdentityProfile = { exchange: 'anthropic-jwt-bearer', tokenEndpoint: 'https://auth.fixture.invalid/v1/oauth/token', reference: 'ANTHROPIC_WORKLOAD_IDENTITY', anthropicBeta: 'oauth-2025-04-20' };
  const state = {
    clock: { now: 1_000_000_000_000 },
    file: jwt(1),
    principal: JSON.stringify({ organizationId: 'org-fixture', federationRuleId: 'fdrl_fixture', serviceAccountId: 'svac_fixture', workspaceId: 'wrkspc_fixture', source: 'pod' }),
    status: options.status ?? (() => 200),
    accepted: new Set<string>(),
    exchanges: [] as { readonly headers: Record<string, string>; readonly body: Record<string, unknown> }[],
    secrets: [] as readonly string[],
    settled: async () => undefined as void,
  };
  const issuer: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    state.exchanges.push({ headers: Object.fromEntries(new Headers(init?.headers)), body });
    const status = state.status(state.exchanges.length);
    if (status === 'network') throw new TypeError('connection reset');
    if (status !== 200 || state.accepted.has(String(body['assertion']))) return Response.json({ type: 'error', error: { type: 'authentication_error', message: 'Authentication failed' } }, { status: status === 200 ? 401 : status });
    state.accepted.add(String(body['assertion']));
    return Response.json({ access_token: `sk-ant-oat01-minted-${state.exchanges.length}`, token_type: 'Bearer', expires_in: 1200 });
  };
  // One gateway process: its own minter, over the same token file.
  const start = () => {
    const minter = createWorkloadIdentityMinter({ fetch: issuer, now: () => state.clock.now, sources: { bound: () => true, read: async () => state.file } });
    state.settled = () => minter.settled();
    const registry = createRequestAuthorizerRegistry({ kinds: ['static-header'], fetch: issuer, now: () => state.clock.now, workloadIdentity: minter });
    return (betas = 'files-api-2025-04-14') => {
      const authorization = requestAuthorization(registry.authorizer({ type: 'api-key', header: 'x-api-key' }, { ...SCOPE, reference: 'ANTHROPIC_API_KEY' }, {
        candidateId: 'ANTHROPIC_API_KEY', read: () => { throw new Error('unset'); }, readIfSet: () => undefined, readCompanion: () => state.principal,
      }, profile), UPSTREAM);
      state.secrets = authorization.secrets;
      return authorization.headers({ method: 'POST', url: `${UPSTREAM}/v1/messages`, body: '{}',
        headers: { 'x-api-key': 'caller', 'anthropic-version': '2023-06-01', 'anthropic-beta': betas } }, new AbortController().signal);
    };
  };
  return { state, start };
}

test('Anthropic: the exact exchange, a refresh at half the token\'s life, and an accepted identity token never sent again', async () => {
  const { state, start } = anthropic();
  const send = start();
  // A request that already carries the oauth beta does not get it twice.
  assert.deepEqual(await send('files-api-2025-04-14,oauth-2025-04-20'), { 'anthropic-version': '2023-06-01', authorization: 'Bearer sk-ant-oat01-minted-1', 'anthropic-beta': 'files-api-2025-04-14,oauth-2025-04-20' });
  assert.deepEqual(state.exchanges[0], {
    headers: { 'content-type': 'application/json', accept: 'application/json', 'anthropic-beta': 'oauth-2025-04-20,oidc-federation-2026-04-01' },
    body: { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt(1), organization_id: 'org-fixture', federation_rule_id: 'fdrl_fixture', service_account_id: 'svac_fixture', workspace_id: 'wrkspc_fixture' },
  });
  // The soft deadline is half of the 1170 s the token is served: nothing before 585 s, and a refresh after it.
  state.clock.now += 580_000;
  await send();
  await state.settled();
  assert.equal(state.exchanges.length, 1);
  state.file = jwt(2);
  state.clock.now += 10_000;
  await send();
  await state.settled();
  assert.equal(state.exchanges.length, 2);
  assert.deepEqual(await send(), { 'anthropic-version': '2023-06-01', authorization: 'Bearer sk-ant-oat01-minted-2', 'anthropic-beta': 'files-api-2025-04-14,oauth-2025-04-20' });
  // The minted token is redacted from errors; the beta names stay readable.
  assert.ok(state.secrets.includes('sk-ant-oat01-minted-2'));
  assert.ok(!state.secrets.some((secret) => secret.includes('oauth-2025-04-20')));
  // Past the hard deadline with the file unchanged: the accepted token is not sent again, and the request is a credential fault.
  state.clock.now += 1_200_000;
  await assert.rejects(send(), routerError('Provider', 'Authentication', true));
  assert.equal(state.exchanges.length, 2);
  // A restarted process does not know what was spent: the issuer refuses, and the process recovers when the file rotates.
  const restarted = start();
  await assert.rejects(restarted(), routerError('Provider', 'Authentication', true));
  state.file = jwt(3);
  state.clock.now += 10_000;
  assert.equal((await restarted())['authorization'], 'Bearer sk-ant-oat01-minted-4');
});

test('Anthropic: a transient token endpoint failure leaves the identity token unspent, and the next attempt recovers', async () => {
  const { state, start } = anthropic({ status: (n) => n === 1 ? 503 : 200 });
  const send = start();
  await assert.rejects(send(), routerError('Provider', 'ServiceUnavailable'));
  state.clock.now += 10_000;
  assert.equal((await send())['authorization'], 'Bearer sk-ant-oat01-minted-2');
  assert.deepEqual(state.exchanges.map(({ body }) => body['assertion']), [jwt(1), jwt(1)]);
});

test('Anthropic: a principal refused by the token endpoint recovers once it is corrected, with the same identity token', async () => {
  const { state, start } = anthropic({ status: (n) => n === 1 ? 401 : 200 });
  const send = start();
  state.principal = JSON.stringify({ organizationId: 'org-fixture', federationRuleId: 'fdrl_mistyped', source: 'pod' });
  await assert.rejects(send(), routerError('Provider', 'Authentication', true));
  state.principal = JSON.stringify({ organizationId: 'org-fixture', federationRuleId: 'fdrl_fixture', source: 'pod' });
  assert.equal((await send())['authorization'], 'Bearer sk-ant-oat01-minted-2');
  assert.deepEqual(state.exchanges.map(({ body }) => [body['assertion'], body['federation_rule_id']]), [[jwt(1), 'fdrl_mistyped'], [jwt(1), 'fdrl_fixture']]);
});

test('Anthropic: an exchange with no answer spends the identity token, since the issuer may have accepted it', async () => {
  const { state, start } = anthropic({ status: (n) => n === 1 ? 'network' : 200 });
  const send = start();
  await assert.rejects(send(), routerError('Network', 'Other'));
  state.clock.now += 10_000;
  await assert.rejects(send(), routerError('Provider', 'Authentication', true));
  assert.equal(state.exchanges.length, 1);
  state.file = jwt(2);
  state.clock.now += 10_000;
  assert.equal((await send())['authorization'], 'Bearer sk-ant-oat01-minted-2');
});

test('Anthropic: spent identity tokens are kept until they expire, and a source with too many unexpired ones fails closed', async () => {
  const { state, start } = anthropic();
  const send = start();
  const expiring = (n: number) => `eyJhbGciOiJSUzI1NiJ9.${btoa(JSON.stringify({ sub: `pod-${n}`, exp: Math.floor(state.clock.now / 1000) + 600 })).replace(/=+$/u, '')}.sig-${n}`;
  // Each principal is its own cache entry, so each exchanges the file's current token.
  for (let n = 1; n <= 64; n += 1) {
    state.file = expiring(n);
    state.principal = JSON.stringify({ organizationId: `org-${n}`, federationRuleId: 'fdrl_fixture', source: 'pod' });
    await send();
  }
  state.file = expiring(65);
  state.principal = JSON.stringify({ organizationId: 'org-65', federationRuleId: 'fdrl_fixture', source: 'pod' });
  await assert.rejects(send(), ConfigurationError);
  assert.equal(state.exchanges.length, 64);
  // Once the spent tokens expire (with five minutes for the issuer's clock), they are forgotten.
  state.clock.now += 900_001;
  state.file = expiring(66);
  await send();
  assert.equal(state.exchanges.length, 65);
});
