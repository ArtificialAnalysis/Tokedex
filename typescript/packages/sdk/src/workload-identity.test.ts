import assert from 'node:assert/strict';
import { test } from 'vitest';
import { Router, RouterError } from './index.js';

// Every upstream and token-endpoint call is answered here; nothing leaves the process.
const TOKEN_ENDPOINT = 'https://auth.openai.com/oauth/token';
const IDENTITY_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJjaSJ9.synthetic-signature';
const PRINCIPAL = JSON.stringify({ identityProviderId: 'idp-fixture', serviceAccountId: 'sa-fixture', source: 'ci' });

function provider(exchangeStatus: number | ((n: number) => number) = 200, expiresIn = 3600) {
  const exchanges: unknown[] = [];
  const upstream: (string | null)[] = [];
  const hosts: string[] = [];
  const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    if (request.url === TOKEN_ENDPOINT) {
      exchanges.push(await request.json());
      const status = typeof exchangeStatus === 'number' ? exchangeStatus : exchangeStatus(exchanges.length);
      if (status !== 200) return new Response('{}', { status });
      return Response.json({ access_token: 'minted-sdk', token_type: 'Bearer', expires_in: expiresIn });
    }
    upstream.push(request.headers.get('authorization'));
    hosts.push(new URL(request.url).host);
    // A provider may serve an unlisted model on its Responses API, so answer in the shape the request asked for.
    if (new URL(request.url).pathname.endsWith('/responses')) {
      return Response.json({ id: 'resp_fixture', object: 'response', created_at: 1, status: 'completed', model: 'fixture-upstream',
        output: [{ type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'hosted', annotations: [] }] }],
        usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } });
    }
    return Response.json({ id: 'chatcmpl_fixture', object: 'chat.completion', created: 1, model: 'fixture-upstream',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'hosted' } }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } });
  }) as typeof fetch;
  return { fetch: fetchStub, exchanges, upstream, hosts };
}

test('a Router with an identity source exchanges the principal and sends the minted bearer; without one it never does', async () => {
  const request = { model: 'fixture-unlisted', messages: [{ role: 'user' as const, content: 'hi' }] };
  const minting = provider();
  const router = new Router({ fetch: minting.fetch, providers: ['openai'], credentials: { OPENAI_WORKLOAD_IDENTITY: PRINCIPAL },
    identitySources: { ci: { binding: 'OPENAI_WORKLOAD_IDENTITY', read: () => IDENTITY_TOKEN } } });
  assert.equal((await router.chat.completions.create(request)).choices[0]?.message.content, 'hosted');
  assert.deepEqual(minting.exchanges, [{
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', subject_token: IDENTITY_TOKEN,
    subject_token_type: 'urn:ietf:params:oauth:token-type:jwt', identity_provider_id: 'idp-fixture', service_account_id: 'sa-fixture',
  }]);
  assert.deepEqual(minting.upstream, ['Bearer minted-sdk']);

  const plain = provider();
  const without = new Router({ fetch: plain.fetch, providers: ['openai'], credentials: { OPENAI_WORKLOAD_IDENTITY: PRINCIPAL } });
  await assert.rejects(without.chat.completions.create(request));
  assert.deepEqual([plain.exchanges.length, plain.upstream.length], [0, 0]);
});

test('a key beside a principal is ignored and never sent, even when the principal fails', async () => {
  const request = { model: 'fixture-unlisted', messages: [{ role: 'user' as const, content: 'hi' }] };
  for (const [exchangeStatus, sent] of [[200, ['Bearer minted-sdk']], [401, []]] as const) {
    const stub = provider(exchangeStatus);
    // The key's store is down: it is never consulted beside a principal, so it cannot take the principal offline.
    const keyReads: string[] = [];
    const credentials = (name: string) => {
      if (name === 'OPENAI_WORKLOAD_IDENTITY') return PRINCIPAL;
      if (name !== 'OPENAI_API_KEY') return undefined;
      keyReads.push(name);
      throw new Error('key store unavailable');
    };
    const router = new Router({ fetch: stub.fetch, providers: ['openai'], credentials,
      identitySources: { ci: { binding: 'OPENAI_WORKLOAD_IDENTITY', read: () => IDENTITY_TOKEN } } });
    const call = router.chat.completions.create(request);
    if (sent.length > 0) assert.equal((await call).choices[0]?.message.content, 'hosted');
    else await assert.rejects(call, (error) => error instanceof RouterError && error.data.kind === 'Provider' && error.data.subkind === 'Authentication');
    assert.deepEqual([stub.exchanges.length, stub.upstream, keyReads], [1, sent, []]);
  }
});

test('an identity source that yields no token, or a failing token endpoint, moves the request to the next provider', async () => {
  const request = { model: 'fixture-unlisted', messages: [{ role: 'user' as const, content: 'hi' }] };
  for (const [failure, exchangeStatus, read] of [
    ['an unreadable source', 200, () => { throw new Error('ENOENT'); }],
    ['a token endpoint answering 503', 503, () => IDENTITY_TOKEN],
  ] as const) {
    const stub = provider(exchangeStatus);
    const router = new Router({ fetch: stub.fetch, providers: ['openai', 'groq'], credentials: { OPENAI_WORKLOAD_IDENTITY: PRINCIPAL, GROQ_API_KEY: 'gsk-fixture' },
      identitySources: { ci: { binding: 'OPENAI_WORKLOAD_IDENTITY', read } } });
    assert.equal((await router.chat.completions.create(request)).choices[0]?.message.content, 'hosted', failure);
    assert.deepEqual([stub.hosts, stub.upstream], [['api.groq.com'], ['Bearer gsk-fixture']], failure);
  }
});

test('past the soft deadline an unchanged identity token is exchanged again, and a failure at the hard deadline moves to the next provider', async () => {
  const request = { model: 'fixture-unlisted', messages: [{ role: 'user' as const, content: 'hi' }] };
  // A 60-second token is served until 30 s; the third exchange fails.
  const stub = provider((n) => n === 3 ? 503 : 200, 60);
  const clock = { now: 1_000_000 };
  const router = new Router({ fetch: stub.fetch, now: () => clock.now, providers: ['openai', 'groq'], credentials: { OPENAI_WORKLOAD_IDENTITY: PRINCIPAL, GROQ_API_KEY: 'gsk-fixture' },
    identitySources: { ci: { binding: 'OPENAI_WORKLOAD_IDENTITY', read: () => IDENTITY_TOKEN } } });
  await router.chat.completions.create(request);
  // Past the soft deadline (15 s): the held token answers, and the unchanged identity token is exchanged behind it.
  clock.now += 29_000;
  await router.chat.completions.create(request);
  clock.now += 2_000;
  await router.chat.completions.create(request);
  assert.deepEqual([stub.exchanges.length, stub.hosts], [2, ['api.openai.com', 'api.openai.com', 'api.openai.com']]);
  clock.now += 31_000;
  await router.chat.completions.create(request);
  assert.deepEqual([stub.exchanges.length, stub.hosts.at(-1)], [3, 'api.groq.com']);
});

test('a refused exchange on Responses is the credential\'s failure, as on Chat', async () => {
  const stub = provider(401);
  const router = new Router({ fetch: stub.fetch, providers: ['openai'], credentials: { OPENAI_WORKLOAD_IDENTITY: PRINCIPAL },
    identitySources: { ci: { binding: 'OPENAI_WORKLOAD_IDENTITY', read: () => IDENTITY_TOKEN } } });
  for (const stream of [false, true]) {
    const refused = router.responses.create({ model: 'fixture-unlisted', input: 'hi', stream } as Parameters<typeof router.responses.create>[0]);
    await assert.rejects(async () => { const result = await refused; if (stream) for await (const _ of result as AsyncIterable<unknown>) { /* drain */ } },
      (error) => error instanceof RouterError && error.data.kind === 'Provider' && error.data.subkind === 'Authentication' && error.data.credentialFault === true);
  }
  assert.equal(stub.upstream.length, 0);
});

test('an Anthropic principal reaches Messages as the only bearer, with the oauth beta', async () => {
  const exchanges: unknown[] = [];
  const sent: Record<string, string>[] = [];
  const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    if (request.url === 'https://api.anthropic.com/v1/oauth/token') {
      exchanges.push(await request.json());
      return Response.json({ access_token: 'sk-ant-oat01-minted-sdk', token_type: 'Bearer', expires_in: 1200 });
    }
    assert.equal(request.url, 'https://api.anthropic.com/v1/messages');
    sent.push(Object.fromEntries(request.headers));
    return Response.json({ id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture-upstream', content: [{ type: 'text', text: 'hosted' }],
      stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 2 } });
  }) as typeof fetch;
  const router = new Router({ fetch: fetchStub, providers: ['anthropic'],
    credentials: { ANTHROPIC_WORKLOAD_IDENTITY: JSON.stringify({ organizationId: 'org-fixture', federationRuleId: 'fdrl_fixture', source: 'ci' }) },
    identitySources: { ci: { binding: 'ANTHROPIC_WORKLOAD_IDENTITY', read: () => IDENTITY_TOKEN } } });
  assert.equal((await router.chat.completions.create({ model: 'fixture-unlisted', messages: [{ role: 'user', content: 'hi' }] })).choices[0]?.message.content, 'hosted');
  assert.equal(exchanges.length, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!['authorization'], 'Bearer sk-ant-oat01-minted-sdk');
  assert.equal(sent[0]!['x-api-key'], undefined);
  assert.ok(sent[0]!['anthropic-beta']?.split(',').includes('oauth-2025-04-20'), sent[0]!['anthropic-beta']);
});

test('an Azure principal mints one Entra token that Responses and Messages on the Foundry resource both send as the only bearer', async () => {
  const exchanges: { url: string; body: Record<string, string> }[] = [];
  const sent: { url: string; headers: Record<string, string> }[] = [];
  const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    if (request.url.startsWith('https://login.microsoftonline.com/')) {
      exchanges.push({ url: request.url, body: Object.fromEntries(new URLSearchParams(await request.text())) });
      return Response.json({ access_token: 'entra-minted-sdk', token_type: 'Bearer', expires_in: 3600 });
    }
    sent.push({ url: request.url, headers: Object.fromEntries(request.headers) });
    if (new URL(request.url).pathname.endsWith('/messages')) {
      return Response.json({ id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture-upstream', content: [{ type: 'text', text: 'hosted' }],
        stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 2 } });
    }
    return Response.json({ id: 'resp_fixture', object: 'response', created_at: 1, status: 'completed', model: 'fixture-upstream',
      output: [{ type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'hosted', annotations: [] }] }],
      usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } });
  }) as typeof fetch;
  const tenantId = '00000000-0000-4000-8000-00000000aaaa';
  const clientId = '00000000-0000-4000-8000-00000000cccc';
  // The key's store is down: beside a principal it is never read.
  const credentials = (name: string) => {
    if (name === 'AZURE_WORKLOAD_IDENTITY') return JSON.stringify({ tenantId, clientId, source: 'ci' });
    if (name === 'AZURE_RESOURCE_NAME') return 'fixture-resource';
    if (name === 'AZURE_API_KEY') throw new Error('key store unavailable');
    return undefined;
  };
  // Two deployments on the Foundry resource: one on its OpenAI route, one on its Anthropic route.
  const router = new Router({ fetch: fetchStub, providers: ['azure'], credentials,
    customModels: [
      { model: 'team/azure-responses', provider: 'azure', upstreamModel: 'fixture-deployment', protocol: 'openai.responses' },
      { model: 'team/azure-messages', provider: 'azure', upstreamModel: 'fixture-claude', protocol: 'anthropic.messages', messages: { maxOutputTokens: 1024 } },
    ],
    identitySources: { ci: { binding: 'AZURE_WORKLOAD_IDENTITY', read: () => IDENTITY_TOKEN } } });
  await router.responses.create({ model: 'team/azure-responses', input: 'hi' } as Parameters<typeof router.responses.create>[0]);
  await router.messages.create({ model: 'team/azure-messages', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] });
  assert.deepEqual(exchanges, [{
    url: `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`,
    body: {
      client_id: clientId, scope: 'https://ai.azure.com/.default', grant_type: 'client_credentials',
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: IDENTITY_TOKEN,
    },
  }]);
  assert.deepEqual(sent.map(({ url }) => new URL(url).host), ['fixture-resource.services.ai.azure.com', 'fixture-resource.services.ai.azure.com']);
  for (const { headers } of sent) {
    assert.equal(headers['authorization'], 'Bearer entra-minted-sdk');
    assert.equal(headers['api-key'], undefined);
    assert.equal(headers['x-api-key'], undefined);
  }
});
