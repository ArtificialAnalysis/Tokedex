import { getCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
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

const BEDROCK_PRINCIPAL = JSON.stringify({ source: 'ci', roleArn: 'arn:aws:iam::000000000000:role/fixture', roleSessionName: 'sdk+test' });
const BEDROCK_KEYS = {
  AWS_BEDROCK_ACCESS_KEY_ID: 'FIXTURESTATIC', AWS_BEDROCK_SECRET_ACCESS_KEY: 'fixture-static',
  AWS_BEDROCK_SESSION_TOKEN: 'fixture-static-session', AWS_BEDROCK_API_KEY: 'fixture-key',
};
const BEDROCK_CHAT = { model: 'team/mantle', provider: 'amazon-bedrock', protocol: 'openai.chat-completions', upstreamModel: 'fixture-model' } as const;
const bedrockPrompt = { model: BEDROCK_CHAT.model, messages: [{ role: 'user' as const, content: 'hi' }] };
const chatAnswer = () => Response.json({ id: 'fixture', object: 'chat.completion', created: 1, model: 'fixture-model',
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'hosted' } }], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } });

test('Bedrock signs each native route with one regional STS session and never reads a static key, even at expiry', async () => {
  const now = Date.UTC(2025, 0, 1);
  const clock = { now };
  const reads: string[] = [];
  const sent: Request[] = [];
  const exchanges: Request[] = [];
  const fetchStub: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    if (request.url === 'https://sts.us-west-2.amazonaws.com/') {
      exchanges.push(request);
      if (exchanges.length > 1) return new Response('<ErrorResponse><Error><Code>AccessDenied</Code></Error></ErrorResponse>', { status: 403 });
      return new Response('<AssumeRoleWithWebIdentityResponse><AssumeRoleWithWebIdentityResult><Credentials><AccessKeyId>FIXTURETEMP</AccessKeyId>'
        + '<SecretAccessKey>fixture-secret</SecretAccessKey><SessionToken>fixture-session</SessionToken><Expiration>2025-01-01T01:00:00Z</Expiration>'
        + '</Credentials></AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>');
    }
    sent.push(request);
    if (request.url.endsWith('/converse')) return Response.json({ output: { message: { role: 'assistant', content: [{ text: 'hosted' }] } },
      stopReason: 'end_turn', usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 }, metrics: { latencyMs: 1 } });
    if (request.url.endsWith('/invoke')) return Response.json({ id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture-model',
      content: [{ type: 'text', text: 'hosted' }], stop_reason: 'end_turn', usage: { input_tokens: 2, output_tokens: 1 } });
    if (request.url.endsWith('/responses')) return Response.json({ id: 'resp_fixture', object: 'response', created_at: 1, model: 'fixture-model', status: 'completed',
      output: [{ type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'hosted', annotations: [] }] }],
      usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } });
    return chatAnswer();
  };
  const values: Record<string, string> = { ...BEDROCK_KEYS, AWS_BEDROCK_REGION: 'us-west-2', AWS_BEDROCK_WORKLOAD_IDENTITY: BEDROCK_PRINCIPAL };
  const router = new Router({ fetch: fetchStub, now: () => clock.now, providers: ['amazon-bedrock'],
    credentials: (name) => { if (Object.hasOwn(BEDROCK_KEYS, name)) reads.push(name); return values[name]; },
    identitySources: { ci: { binding: 'AWS_BEDROCK_WORKLOAD_IDENTITY', read: () => IDENTITY_TOKEN } },
    customModels: [
      BEDROCK_CHAT,
      { ...BEDROCK_CHAT, model: 'team/converse', protocol: 'bedrock.converse' },
      { ...BEDROCK_CHAT, model: 'team/invoke', protocol: 'anthropic.messages', messages: { maxOutputTokens: 1024 } },
    ] });
  await router.chat.completions.create(bedrockPrompt);
  await router.messages.create({ model: 'team/invoke', max_tokens: 16, messages: bedrockPrompt.messages });
  // Runtime Responses has a shipped deployment but is not a custom-model template.
  const { deployments, deploymentGroups } = getCompiledProviderConfiguration();
  const runtime = deployments.find((row) => row.enabled && row.trustedImplementationId === 'amazon-bedrock-runtime.responses')!;
  const group = deploymentGroups.find((row) => row.enabled && row.clientDialectId === 'openai.responses' && row.deploymentIds.includes(runtime.deploymentId))!;
  for (const model of ['team/converse', group.publicModelId]) await router.responses.create({ model, input: 'hi' } as Parameters<typeof router.responses.create>[0]);
  assert.equal(exchanges.length, 1);
  const sts = exchanges[0]!;
  assert.equal(sts.method, 'POST');
  assert.equal(sts.headers.has('authorization'), false);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(await sts.text())), { Action: 'AssumeRoleWithWebIdentity', Version: '2011-06-15',
    RoleArn: 'arn:aws:iam::000000000000:role/fixture', RoleSessionName: 'sdk+test', WebIdentityToken: IDENTITY_TOKEN });
  assert.deepEqual(sent.map(({ url }) => new URL(url).pathname), ['/v1/chat/completions', '/model/fixture-model/invoke', '/model/fixture-model/converse', '/openai/v1/responses']);
  for (const { headers, url } of sent) {
    const service = url.includes('mantle') ? 'bedrock-mantle' : 'bedrock';
    assert.ok(headers.get('authorization')?.includes('Credential=FIXTURETEMP/20250101/us-west-2/' + service + '/aws4_request'));
    assert.equal(headers.get('x-amz-security-token'), 'fixture-session');
  }
  clock.now += 3_570_000;
  for (const stream of [false, true]) {
    const denied = (call: Promise<unknown>) => assert.rejects(async () => {
      const result = await call;
      if (stream) for await (const _ of result as AsyncIterable<unknown>) { /* drain */ }
    }, (error) => error instanceof RouterError && error.data.kind === 'Provider'
      && error.data.subkind === 'Authentication' && error.data.credentialFault === true);
    await denied(router.chat.completions.create({ ...bedrockPrompt, stream }));
    await denied(router.messages.create({ model: 'team/invoke', max_tokens: 16, messages: bedrockPrompt.messages, stream }));
    for (const model of [group.publicModelId, 'team/converse']) {
      await denied(router.responses.create({ model, input: 'hi', stream } as Parameters<typeof router.responses.create>[0]));
    }
  }
  assert.deepEqual([exchanges.length, sent.length, reads], [2, 4, []]);
});

test('a legacy Bedrock region still signs with a key pair and refuses workload identity before reading an assertion', async () => {
  const sent: Request[] = [];
  const reads: string[] = [];
  const router = (principal?: string) => new Router({
    fetch: async (input, init) => { sent.push(new Request(input, init)); return chatAnswer(); },
    providers: ['amazon-bedrock'], customModels: [BEDROCK_CHAT],
    credentials: (name) => {
      if (name === 'AWS_BEDROCK_REGION') return 'us-gov-west-1';
      if (name === 'AWS_BEDROCK_WORKLOAD_IDENTITY') return principal;
      if (Object.hasOwn(BEDROCK_KEYS, name)) reads.push(name);
      return BEDROCK_KEYS[name as keyof typeof BEDROCK_KEYS];
    },
    identitySources: { ci: { binding: 'AWS_BEDROCK_WORKLOAD_IDENTITY', read: () => { reads.push('source'); return IDENTITY_TOKEN; } } },
  });
  await router().chat.completions.create(bedrockPrompt);
  assert.match(sent[0]!.headers.get('authorization')!, /Credential=FIXTURESTATIC\/\d+\/us-gov-west-1\/bedrock-mantle\//u);
  reads.length = 0;
  await assert.rejects(async () => router(BEDROCK_PRINCIPAL).chat.completions.create(bedrockPrompt));
  assert.deepEqual([sent.length, reads], [1, []]);
});

for (const denied of [false, true]) {
  test(`Vertex impersonation ${denied ? 'denied sends nothing' : 'sends only the IAM bearer'} and never opens the key`, async () => {
    const urls: string[] = [];
    const reads: string[] = [];
    const fetchStub: typeof fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      urls.push(request.url);
      if (request.url === 'https://sts.googleapis.com/v1/token') {
        assert.equal(request.headers.has('authorization'), false);
        return Response.json({ access_token: 'fixture-intermediate', token_type: 'Bearer', expires_in: 3600 });
      }
      if (request.url.startsWith('https://iamcredentials.googleapis.com/')) {
        assert.equal(request.headers.get('authorization'), 'Bearer fixture-intermediate');
        return denied ? Response.json({ error: 'fixture-intermediate' }, { status: 403 })
          : Response.json({ accessToken: 'fixture-final', expireTime: '2026-01-01T01:00:00Z' });
      }
      assert.equal(request.headers.get('authorization'), 'Bearer fixture-final');
      return Response.json({ candidates: [{ content: { role: 'model', parts: [{ text: 'ready' }] }, finishReason: 'STOP', index: 0 }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } });
    };
    const router = new Router({
      fetch: fetchStub, now: () => Date.UTC(2026, 0, 1), providers: ['vertex'],
      credentials: (name) => {
        reads.push(name);
        if (name === 'VERTEX_PROJECT') return 'fixture-project';
        if (name === 'VERTEX_WORKLOAD_IDENTITY') return JSON.stringify({
          projectNumber: '12345', poolId: 'pool', providerId: 'issuer', source: 'ci', serviceAccountEmail: 'fixture-project@appspot.gserviceaccount.com',
        });
        if (name === 'VERTEX_SERVICE_ACCOUNT_JSON') throw new Error('key store unavailable');
        return undefined;
      },
      customModels: [{ model: 'team/vertex', provider: 'vertex', upstreamModel: 'fixture-gemini', protocol: 'google.generate-content' }],
      identitySources: { ci: { binding: 'VERTEX_WORKLOAD_IDENTITY', read: () => IDENTITY_TOKEN } },
    });
    const result = router.chat.completions.create({ model: 'team/vertex', messages: [{ role: 'user', content: 'hi' }] });
    if (denied) await assert.rejects(result, (error) => error instanceof RouterError && error.data.kind === 'Provider' && error.data.subkind === 'Authentication'
      && !JSON.stringify(error).includes('fixture-intermediate'));
    else assert.equal((await result).choices[0]?.message.content, 'ready');
    assert.equal(reads.includes('VERTEX_SERVICE_ACCOUNT_JSON'), false);
    assert.deepEqual(urls, ['https://sts.googleapis.com/v1/token',
      'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/fixture-project%40appspot.gserviceaccount.com:generateAccessToken',
      ...(denied ? [] : ['https://aiplatform.googleapis.com/v1/projects/fixture-project/locations/global/publishers/google/models/fixture-gemini:generateContent'])]);
  });
}
