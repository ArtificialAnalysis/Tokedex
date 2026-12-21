import assert from 'node:assert/strict';
import { test } from 'vitest';
import { staticRequestAuthorizer } from '@tokedex/core/provider-utils';
import type { CompiledAuthenticationResolver } from '@tokedex/engine';
import { installedProviderHostedTemplate, providerHostedDegradations, providerHostedProtocols, providerHostedTemplate } from '@tokedex/custom-models';
import { getAdapterRegistrySnapshot, getBehaviorContractRegistrySnapshot, getProjectionContractRegistrySnapshot, getRoutingStrategyRegistrySnapshot } from '@tokedex/provider-runtime-assets/compiled-authority';
import { getInstalledRuntime } from '@tokedex/provider-runtime-assets/installed-runtime';
import { computeMasterKeyVerifier } from '../../auth/master-key.js';
import { mintVirtualKey } from '../../auth/virtual-key-verifier.js';
import type { StoreState } from '../../config/store-state.js';
import { testEnv } from '../../test-env.fixtures.js';
import { createCompiledGatewayApp, TRUST_HEADER } from '../app.js';
import { createCompiledGatewayController } from '../controller.js';
import { createCompiledGatewayDepsFromStore } from '../from-store.js';
import { testCatalogueInstalledAuthority } from '../installed-authority.fixtures.js';
import { compiledAnthropicMessagesBinding, compiledGoogleGenerateContentBinding, compiledOpenAiChatBinding, compiledResponsesBinding } from '../standard-bindings.js';
import { narrowOperatorDeclaration, narrowOperatorDeclarations, storedOperatorDeclaration } from './declarations.js';
import { createOperatorServing } from './serving.js';
import { operatorPublicRouteId } from './route-id.js';
import { assertCustomMembersDeclared } from '../admin-lifecycle.js';
import type { AdminConfiguration } from '../admin-configuration.js';

const ENV = testEnv({});
const POLICY = { allowPrivateNetworkOrigins: false };
const HOSTED = 'team/hosted-model';
const UPSTREAM = 'unlisted-upstream-model';

// A provider whose reviewed Chat Completions API can host a custom model, read from the installed catalogue.
function chatHost(): string {
  const deployments = getInstalledRuntime().compiled.deployments;
  const provider = [...new Set(deployments.map((deployment) => deployment.providerId))].sort()
    .find((providerId) => providerHostedProtocols(deployments, providerId).includes('openai.chat-completions')
      && providerHostedTemplate(deployments, providerId, 'openai.chat-completions').deployment.slots === undefined);
  assert.ok(provider !== undefined);
  return provider;
}

type Protocol = 'openai.chat-completions' | 'openai.responses' | 'anthropic.messages' | 'google.generate-content';

// A provider whose reviewed API on this protocol shares every loss named, read from the installed catalogue.
function hostSharing(protocol: Protocol, losses: readonly string[], acceptsEfforts?: (values: readonly unknown[]) => boolean): string {
  const deployments = getInstalledRuntime().compiled.deployments;
  const provider = [...new Set(deployments.map((deployment) => deployment.providerId))].sort()
    .find((providerId) => {
      if (!providerHostedProtocols(deployments, providerId).includes(protocol)) return false;
      const template = providerHostedTemplate(deployments, providerId, protocol);
      if (template.deployment.slots !== undefined) return false;
      const shared = providerHostedDegradations(deployments, template)
        .map((decision) => `${decision.clientDialectId} ${decision.degradationId}`);
      if (!losses.every((loss) => shared.includes(loss))) return false;
      if (acceptsEfforts === undefined) return true;
      const ref = template.deployment.adapterManifestRef;
      const adapter = getAdapterRegistrySnapshot().manifests.find((entry) => entry.adapterId === ref.adapterId && entry.adapterVersion === ref.adapterVersion);
      const operation = adapter?.operations.find((entry) => entry.operationId === template.operation.operationId);
      const domains = getBehaviorContractRegistrySnapshot().parameterDomains;
      const values = (operation?.behaviorCeiling ?? []).flatMap((binding) => binding.parameterBindings)
        .filter((parameter) => parameter.parameterId === 'reasoning.effort')
        .flatMap((parameter) => {
          const domain = domains.find((entry) => entry.parameterDomainId === parameter.parameterDomainId)?.domain;
          return domain?.kind === 'enum' ? domain.values : [];
        });
      return acceptsEfforts(values);
    });
  assert.ok(provider !== undefined, `no installed ${protocol} provider shares ${losses.join(', ')}`);
  return provider;
}

const REPLIES: Readonly<Record<Protocol, (model: unknown) => unknown>> = {
  'openai.chat-completions': (model) => ({ id: 'chatcmpl-hosted', object: 'chat.completion', created: 1, model,
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'hosted reply' } }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }),
  'openai.responses': (model) => ({ id: 'resp_hosted', object: 'response', created_at: 1, model, status: 'completed',
    output: [{ id: 'msg_hosted', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'hosted reply', annotations: [] }] }],
    usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } }),
  'anthropic.messages': (model) => ({ id: 'msg_hosted', type: 'message', role: 'assistant', model,
    content: [{ type: 'text', text: 'hosted reply' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 2 } }),
  'google.generate-content': () => ({ responseId: 'google-hosted',
    candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'hosted reply' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 } }),
};

function gateway(provider: string, protocol: Protocol = 'openai.chat-completions', secondary?: { readonly provider: string; readonly protocol: Protocol }, pool = false, messagesLimit?: number,
  ready: (providerId: string) => boolean = () => true) {
  const sent: { readonly url: string; readonly body: Record<string, unknown>; readonly authorization: string | null; readonly headers: Headers }[] = [];
  const unavailable = new Set<string>();
  const reviewedFetch = (async (request: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const headers = new Headers(init?.headers);
    const url = String(request instanceof Request ? request.url : request);
    sent.push({ url, body, authorization: headers.get('authorization'), headers });
    const model = body['model'];
    if (typeof model === 'string' && unavailable.has(model)) return Response.json({ error: { message: 'rate limited' } }, { status: 429 });
    if (url.endsWith('/messages/count_tokens')) return Response.json({ input_tokens: 3 });
    const reply = REPLIES[secondary !== undefined && model === 'unlisted-backup' ? secondary.protocol : protocol](model);
    return url.endsWith(':streamGenerateContent?alt=sse')
      ? new Response(`data: ${JSON.stringify(reply)}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
      : Response.json(reply);
  }) as typeof fetch;
  const authorize = (id: string, key: string) => {
    const native = id === secondary?.provider ? secondary.protocol : protocol;
    return staticRequestAuthorizer(native === 'anthropic.messages' ? { type: 'api-key', header: 'x-api-key' }
      : native === 'google.generate-content' ? { type: 'api-key', header: 'x-goog-api-key' }
        : { type: 'bearer', header: 'authorization' }, () => key);
  };
  const providerKeys: CompiledAuthenticationResolver = {
    resolve: ({ deployment }) => authorize(deployment.providerId, 'provider-key'),
    isReady: ({ deployment }) => ready(deployment.providerId),
    ...(pool ? { candidates: ({ deployment }) => ({
      strategy: 'fill-first' as const, pooled: deployment.providerId === provider,
      candidates: (deployment.providerId === provider ? ['primary-key', 'backup-key'] : ['provider-key']).map((key) => ({
        candidateId: key, origin: 'global' as const, enabled: true as const, healthGeneration: 0,
        authorizer: () => authorize(deployment.providerId, key),
      })),
    }) } : {}),
  };
  const operator = createOperatorServing({
    models: narrowOperatorDeclarations([{ publicModelId: HOSTED, provider, upstreamModelId: UPSTREAM, protocol,
      ...(messagesLimit === undefined ? {} : { messages: { maxOutputTokens: messagesLimit } }),
      ...(secondary === undefined ? {} : { price: { free: true } }),
    }, ...(secondary === undefined ? [] : [{ publicModelId: HOSTED, ...secondary, upstreamModelId: 'unlisted-backup' }])],
      { policy: POLICY, reservedCredentialNames: new Set(), custody: false, providerCredential: () => undefined }),
    reviewedAddresses: [],
    bindings: [compiledOpenAiChatBinding(), compiledResponsesBinding(), compiledAnthropicMessagesBinding(), compiledGoogleGenerateContentBinding()],
    snapshots: {
      adapterRegistry: getAdapterRegistrySnapshot(),
      projectionContractRegistry: getProjectionContractRegistrySnapshot(),
      routingStrategyRegistry: getRoutingStrategyRegistrySnapshot(),
      behaviorContractRegistry: getBehaviorContractRegistrySnapshot(),
    },
    credentials: { reserved: new Set(), state: undefined, baseEnv: ENV },
    providerAuthentication: () => providerKeys,
    ...(pool ? { pooledCredentials: new Set([installedProviderHostedTemplate(provider, protocol).deployment.credentialResolverRef.reference]) } : {}),
    egress: { policy: POLICY, reviewedFetch },
  });
  const unrestricted = mintVirtualKey(undefined, ENV);
  const other = mintVirtualKey(undefined, ENV);
  const state: StoreState = { config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) },
    virtualKeys: [unrestricted.entry, { ...other.entry, allowedModels: ['some-other-model'] }] } };
  const installed = testCatalogueInstalledAuthority();
  const deps = {
    ...createCompiledGatewayDepsFromStore({ state, baseEnv: ENV, authority: installed.authority, installed: installed.authority }),
    operator: { ...operator, ...(secondary === undefined ? {} : { providerOrders: new Map([[operatorPublicRouteId(HOSTED, 'openai.chat-completions'), [secondary.provider]]]) }) },
  };
  const { app, runtime } = createCompiledGatewayApp(deps);
  return { app, runtime, deps, state, operator, sent, unavailable, unrestricted: unrestricted.token, other: other.token };
}

const chat = (token: string, headers: Record<string, string> = {}, body: Record<string, unknown> = {}) => new Request('http://gateway.test/v1/chat/completions', {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
  body: JSON.stringify({ model: HOSTED, messages: [{ role: 'user', content: 'Hi' }], ...body }),
});

test('a provider-hosted custom model takes its base URL, protocol and key from its provider, and is stored without them', () => {
  const provider = chatHost();
  const narrowed = narrowOperatorDeclaration({ publicModelId: HOSTED, provider, upstreamModelId: UPSTREAM, protocol: 'openai.chat-completions' });
  assert.ok(typeof narrowed !== 'string', String(narrowed));
  assert.equal(narrowed.provider, provider);
  assert.deepEqual(narrowed.credential, { provider });
  assert.match(narrowed.baseUrl, /^https:\/\//u);
  assert.deepEqual(Object.keys(storedOperatorDeclaration(narrowed)).sort(), ['listed', 'protocol', 'provider', 'publicModelId', 'upstreamModelId']);
  assert.match(String(narrowOperatorDeclaration({ publicModelId: HOSTED, provider, upstreamModelId: UPSTREAM, baseUrl: narrowed.baseUrl })), /omit baseUrl and credential/u);
  assert.match(String(narrowOperatorDeclaration({ publicModelId: HOSTED, provider: 'no-such-provider', upstreamModelId: UPSTREAM })), /no API that can serve a custom model/u);
  assert.match(String(narrowOperatorDeclaration({ publicModelId: HOSTED, provider, upstreamModelId: UPSTREAM, inputs: ['audio'] })), /inputs must list/u);
  // A model the catalogue already serves on that provider is refused at save time, naming the catalogue model.
  const served = installedProviderHostedTemplate(provider, 'openai.chat-completions').deployment.upstreamModelId;
  assert.match(String(narrowOperatorDeclaration({ publicModelId: HOSTED, provider, upstreamModelId: served })), /already serves .* as catalogue model/u);
});

test('the gateway serves a provider-hosted custom model at once, under its provider, to any key its model scope admits', async () => {
  const provider = chatHost();
  const { app, operator, sent, unrestricted, other } = gateway(provider);
  try {
    assert.deepEqual(operator.models.map(({ status }) => status), ['serving']);
    const served = await app.request(chat(unrestricted));
    assert.equal(served.status, 200, await served.clone().text());
    assert.equal(served.headers.get('x-tokedex-provider'), provider);
    assert.equal(served.headers.get('x-tokedex-model'), UPSTREAM);
    assert.equal(served.headers.get(TRUST_HEADER), 'unreviewed');
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.body['model'], UPSTREAM);
    assert.equal(sent[0]!.authorization, 'Bearer provider-key');
    // A key whose model list leaves it out is refused, as for any model.
    assert.equal((await app.request(chat(other))).status, 403);
    assert.equal(sent.length, 1);
  } finally {
    await operator.close();
  }
});

test('the gateway serves native Gemini generation and streaming for a provider-hosted custom model', async () => {
  const provider = hostSharing('google.generate-content', []);
  const { app, operator, sent, unrestricted, other } = gateway(provider, 'google.generate-content');
  const contents = [{ role: 'user', parts: [{ text: 'Hi' }] }];
  const generationConfig = { thinkingConfig: { thinkingBudget: 1024, includeThoughts: false } };
  const modelPath = `/v1/models/${encodeURIComponent(HOSTED)}`;
  const request = (suffix: string, token = unrestricted) => app.request(`${modelPath}${suffix}`, {
    method: 'POST', headers: { 'x-goog-api-key': token, 'content-type': 'application/json', 'x-tokedex-fidelity-policy': 'strict' },
    body: JSON.stringify({ contents, generationConfig }),
  });
  try {
    assert.deepEqual(operator.models.map(({ status }) => status), ['serving']);
    for (const suffix of [':generateContent', ':streamGenerateContent?alt=sse']) {
      const served = await request(suffix);
      assert.equal(served.status, 200, await served.clone().text());
      assert.equal(served.headers.get('x-tokedex-provider'), provider);
      assert.equal(served.headers.get('x-tokedex-model'), UPSTREAM);
      assert.equal(served.headers.get(TRUST_HEADER), 'unreviewed');
      assert.match(await served.text(), /hosted reply/u);
      const upstream = sent.at(-1)!;
      assert.ok(upstream.url.endsWith(`/models/${encodeURIComponent(UPSTREAM)}${suffix}`), upstream.url);
      assert.deepEqual(upstream.body, { contents, generationConfig });
      assert.equal(upstream.headers.get('x-goog-api-key'), 'provider-key');
    }
    assert.equal((await request(':generateContent', other)).status, 403);
    const discovered = await app.request(modelPath, { headers: { 'x-goog-api-key': unrestricted } });
    assert.equal(discovered.status, 200, await discovered.clone().text());
    const model = await discovered.json() as { baseModelId: string; description: string; supportedGenerationMethods: string[] };
    assert.equal(model.baseModelId, HOSTED);
    assert.match(model.description, /unreviewed/u);
    assert.ok(model.supportedGenerationMethods.includes('generateContent'));
    assert.ok(model.supportedGenerationMethods.includes('streamGenerateContent'));
    assert.equal(sent.length, 2);
  } finally {
    await operator.close();
  }
});

test('a pin on a provider-hosted custom model is served when it names the provider and refused when it does not', async () => {
  const provider = chatHost();
  const { app, operator, sent } = gateway(provider);
  try {
    const pinned = await app.request(chat('master', { 'x-tokedex-provider': provider }));
    assert.equal(pinned.status, 200, await pinned.clone().text());
    assert.equal(pinned.headers.get('x-tokedex-provider'), provider);
    // A provider this gateway knows, which does not host the model.
    const known = (testCatalogueInstalledAuthority().authority.input as { readonly deployments: readonly { readonly providerId: string }[] }).deployments;
    const elsewhere = known.map(({ providerId }) => providerId).find((id) => id !== provider)!;
    const refused = await app.request(chat('master', { 'x-tokedex-provider': elsewhere }));
    assert.equal(refused.status, 422, await refused.clone().text());
    assert.equal(sent.length, 1);
  } finally {
    await operator.close();
  }
});

test('a pinned token count recommends a Messages provider that counts without an output limit, which only execution needs', async () => {
  const deployments = getInstalledRuntime().compiled.deployments;
  const primary = chatHost();
  // The backup answers on Messages and declares no output maximum, so only execution needs a limit on the request.
  const backup = [...new Set(deployments.map((deployment) => deployment.providerId))].sort()
    .find((providerId) => {
      if (providerId === primary || !providerHostedProtocols(deployments, providerId).includes('anthropic.messages')) return false;
      const template = providerHostedTemplate(deployments, providerId, 'anthropic.messages').deployment;
      return template.slots === undefined && template.nativeTransport === undefined;
    });
  assert.ok(backup !== undefined);
  // The pinned provider hosts the model but has no key here.
  const { app, operator, sent, unrestricted: token } = gateway(primary, 'openai.chat-completions', { provider: backup, protocol: 'anthropic.messages' }, false, undefined,
    (providerId) => providerId !== primary);
  try {
    const countRequest = messages(token, { max_tokens: undefined }, { 'x-tokedex-provider': primary });
    const counted = await app.request('/v1/messages/count_tokens', { method: 'POST', headers: countRequest.headers, body: await countRequest.text() });
    assert.equal(counted.status, 422, await counted.clone().text());
    const countRefusal = await counted.text();
    assert.ok(countRefusal.includes(`Providers that can serve it here: ${backup}.`), countRefusal);
    assert.doesNotMatch(countRefusal, /output limit/u);
    // Execution does need the limit, so the same pin on a create recommends nothing and says why.
    const created = await app.request(messages(token, { max_tokens: undefined }, { 'x-tokedex-provider': primary }));
    assert.equal(created.status, 422, await created.clone().text());
    const createRefusal = await created.text();
    assert.ok(createRefusal.includes('Providers that can serve it here: none.'), createRefusal);
    assert.match(createRefusal, /output limit/u);
    assert.equal(sent.length, 0);
  } finally {
    await operator.close();
  }
});

const messages = (token: string, body: Record<string, unknown> = {}, headers: Record<string, string> = {}) => new Request('http://gateway.test/v1/messages', {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...headers },
  body: JSON.stringify({ model: HOSTED, max_tokens: 64, messages: [{ role: 'user', content: 'Hi' }], ...body }),
});

const responses = (token: string, body: Record<string, unknown> = {}, headers: Record<string, string> = {}) => new Request('http://gateway.test/v1/responses', {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
  body: JSON.stringify({ model: HOSTED, input: 'Hi', ...body }),
});

const lossesOf = (response: Response): readonly string[] => {
  const report = JSON.parse(response.headers.get('x-tokedex-fidelity-v1') ?? 'null') as { degradations?: { code: string }[] } | null;
  return report?.degradations?.map(({ code }) => code) ?? [];
};

test('one hosted model routes mixed native APIs by client, then reports the provider that actually served', async () => {
  const first = hostSharing('openai.chat-completions', ['anthropic.messages drop-request-metadata'], (values) => values.length === 0);
  const second = hostSharing('anthropic.messages', [], (values) => values.includes('low'));
  assert.notEqual(first, second);
  const { app, runtime, operator, unavailable, sent } = gateway(first, 'openai.chat-completions', { provider: second, protocol: 'anthropic.messages' });
  try {
    assert.deepEqual(operator.models.map(({ status }) => status), ['serving', 'serving']);
    const rows = runtime.inventoryView().unreviewed_routes.filter((route) => route.publicModelId === HOSTED);
    assert.deepEqual(rows.map((route) => route.clientDialectId).sort(), ['anthropic.messages', 'openai.chat-completions', 'openai.responses']);
    const chatRoute = rows.find(({ clientDialectId }) => clientDialectId === 'openai.chat-completions');
    assert.deepEqual(chatRoute?.defaultProviderOrder, [first, second]);
    assert.deepEqual(chatRoute?.providerOrder, [second, first]);
    const messagesRoute = runtime.unreviewedDiscovery().find(({ publicModelId, clientDialectId }) => publicModelId === HOSTED && clientDialectId === 'anthropic.messages');
    assert.deepEqual(messagesRoute?.clientProfile?.providerDialectIds.slice().sort(), ['anthropic.messages', 'openai.chat-completions']);
    assert.deepEqual(messagesRoute?.clientProfile?.reasoningEfforts, []);
    const ordered = await app.request(chat('master', { 'x-tokedex-provider-order': first }));
    assert.equal(ordered.status, 200, await ordered.clone().text());
    assert.equal(ordered.headers.get('x-tokedex-provider'), first);

    const beforeOmission = sent.length;
    const omitted = await app.request(chat('master'));
    assert.equal(omitted.status, 200, await omitted.clone().text());
    assert.equal(omitted.headers.get('x-tokedex-provider'), first);
    assert.deepEqual(sent.slice(beforeOmission).map(({ body }) => body['model']), [UPSTREAM]);

    unavailable.add(UPSTREAM);
    const fallback = await app.request(messages('master', { metadata: { user_id: 'request-owner' } }, { 'x-tokedex-fidelity-policy': 'best_effort' }));
    assert.equal(fallback.status, 200, await fallback.clone().text());
    assert.equal(fallback.headers.get('x-tokedex-provider'), second);
    assert.deepEqual(lossesOf(fallback), []);
    assert.deepEqual(sent.slice(-2).map(({ body }) => body['model']), [UPSTREAM, 'unlisted-backup']);
    assert.deepEqual(sent.at(-1)?.body['metadata'], { user_id: 'request-owner' });

    const prior = sent.length;
    const pinned = await app.request(messages('master', {}, { 'x-tokedex-provider': first }));
    assert.notEqual(pinned.status, 200);
    assert.deepEqual(sent.slice(prior).map(({ body }) => body['model']), [UPSTREAM]);
  } finally {
    await operator.close();
  }
});

test('eligible keys on the first provider can exhaust a hosted model’s shared attempt budget', async () => {
  const first = chatHost();
  const second = hostSharing('anthropic.messages', []);
  const { app, operator, unavailable, sent } = gateway(first, 'openai.chat-completions', { provider: second, protocol: 'anthropic.messages' }, true);
  try {
    assert.deepEqual(operator.models.map(({ status }) => status), ['serving', 'serving']);
    unavailable.add(UPSTREAM);
    const response = await app.request(chat('master', { 'x-tokedex-provider-order': first }));
    assert.equal(response.status, 429, await response.clone().text());
    assert.deepEqual(sent.map(({ body, authorization }) => [body['model'], authorization]), [[UPSTREAM, 'Bearer primary-key'], [UPSTREAM, 'Bearer backup-key']]);
  } finally {
    await operator.close();
  }
});

test('a provider-hosted custom model answers Messages and Responses clients through its own Chat API, reporting each loss it takes', async () => {
  const provider = hostSharing('openai.chat-completions', ['anthropic.messages drop-request-metadata', 'openai.responses drop-unbound-reasoning-effort'], (values) => values.length === 0);
  const { app, operator, sent, unrestricted } = gateway(provider);
  try {
    // Claude Code's shape: a beta header, request metadata and a cache hint on the system prompt.
    const fromMessages = await app.request(messages(unrestricted, {
      system: [{ type: 'text', text: 'Be brief.', cache_control: { type: 'ephemeral' } }], metadata: { user_id: 'someone' },
    }, { 'anthropic-beta': 'fine-grained-tool-streaming-2025-05-14' }));
    assert.equal(fromMessages.status, 200, await fromMessages.clone().text());
    assert.equal(((await fromMessages.json()) as { content: { text: string }[] }).content[0]!.text, 'hosted reply');
    assert.equal(fromMessages.headers.get('x-tokedex-provider'), provider);
    assert.equal(fromMessages.headers.get(TRUST_HEADER), 'unreviewed');
    assert.ok(lossesOf(fromMessages).some((code) => /metadata/u.test(code)), JSON.stringify(lossesOf(fromMessages)));
    assert.equal(sent.length, 1);
    assert.match(sent[0]!.url, /chat\/completions$/u);
    assert.equal(sent[0]!.body['model'], UPSTREAM);
    assert.doesNotMatch(JSON.stringify(sent[0]!.body), /cache_control|metadata|someone/u);

    const fromResponses = await app.request(responses(unrestricted, { reasoning: { effort: 'low' } }));
    assert.equal(fromResponses.status, 200, await fromResponses.clone().text());
    assert.equal(((await fromResponses.json()) as { output_text?: string; output: { content: { text: string }[] }[] }).output[0]!.content[0]!.text, 'hosted reply');
    assert.ok(lossesOf(fromResponses).some((code) => /reasoning/u.test(code)), JSON.stringify(lossesOf(fromResponses)));
    assert.equal(sent.length, 2);
    assert.match(sent[1]!.url, /chat\/completions$/u);
    assert.doesNotMatch(JSON.stringify(sent[1]!.body), /reasoning_effort/u);

    // Strict fidelity refuses a loss before the provider is called.
    const strict = await app.request(messages(unrestricted, { metadata: { user_id: 'someone' } }, { 'x-tokedex-fidelity-policy': 'strict' }));
    assert.ok(strict.status >= 400 && strict.status < 500, await strict.clone().text());
    assert.equal(sent.length, 2);
  } finally {
    await operator.close();
  }
});

test('a hosted model forwards explicit effort and lists the available levels for an unsupported request', async () => {
  const provider = hostSharing('openai.chat-completions', [], (values) => values.includes('low') && values.includes('high') && !values.includes('none') && !values.includes('max'));
  const { app, deps, state, sent, unrestricted } = gateway(provider);
  const controller = createCompiledGatewayController(state, { createDeps: () => deps });
  try {
    assert.ok(controller.catalogue !== undefined);
    const model = controller.catalogue().models.find(({ id }) => id === HOSTED);
    assert.ok(model?.kind === 'custom');
    const levels = model.clientProfiles?.['openai.responses']?.reasoningEfforts;
    assert.ok(levels !== undefined && levels.includes('low') && levels.includes('high'));

    const result = await app.request(responses(unrestricted, { store: false, reasoning: { effort: 'high' } }));
    assert.equal(result.status, 200, await result.clone().text());
    assert.equal(result.headers.get('x-tokedex-provider'), provider);
    assert.equal(result.headers.get(TRUST_HEADER), 'unreviewed');
    assert.equal(sent[0]?.body['reasoning_effort'], 'high');
    assert.ok(!lossesOf(result).some((code) => code.includes('reasoning_effort_omitted')));

    const unset = await app.request(responses(unrestricted, { store: false }));
    assert.equal(unset.status, 200, await unset.clone().text());
    assert.ok(sent[1] !== undefined && !Object.hasOwn(sent[1].body, 'reasoning_effort'));

    for (const policy of ['best_effort', 'strict']) for (const effort of ['max', 'none']) {
      const error = await app.request(responses(unrestricted, { store: false, reasoning: { effort } }, { 'x-tokedex-fidelity-policy': policy }));
      assert.equal(error.status, 422, await error.clone().text());
      const { error: { message } } = await error.json() as { error: { message: string } };
      for (const level of levels) assert.ok(message.includes(`"${level}"`), message);
    }
    assert.equal(sent.length, 2);
  } finally {
    await controller.close();
  }
});

test('a hosted model advertises only the reasoning efforts its client API can express', async () => {
  const provider = hostSharing('openai.chat-completions', [], (values) => ['none', 'minimal', 'low'].every((value) => values.includes(value)));
  const { deps, state } = gateway(provider);
  const controller = createCompiledGatewayController(state, { createDeps: () => deps });
  try {
    assert.ok(controller.catalogue !== undefined);
    const profiles = controller.catalogue().models.find(({ id }) => id === HOSTED)?.clientProfiles;
    assert.ok(profiles?.['openai.chat-completions']?.reasoningEfforts.includes('minimal'));
    assert.ok(profiles?.['openai.responses']?.reasoningEfforts.includes('minimal'));
    const messagesEfforts = profiles?.['anthropic.messages']?.reasoningEfforts;
    assert.ok(messagesEfforts !== undefined);
    assert.ok(messagesEfforts.includes('low'));
    assert.ok(messagesEfforts.includes('none'));
    assert.ok(!messagesEfforts.includes('minimal'), JSON.stringify(messagesEfforts));
  } finally {
    await controller.close();
  }
});

test('a provider-hosted Messages model answers Chat and Responses clients on Messages, with its declared output maximum', async () => {
  const deployments = getInstalledRuntime().compiled.deployments;
  const provider = [...new Set(deployments.map((deployment) => deployment.providerId))].sort()
    .find((providerId) => {
      if (!providerHostedProtocols(deployments, providerId).includes('anthropic.messages')) return false;
      const template = providerHostedTemplate(deployments, providerId, 'anthropic.messages').deployment;
      return template.slots === undefined && template.nativeTransport === undefined;
    });
  assert.ok(provider !== undefined);
  const { app, operator, sent, unrestricted } = gateway(provider, 'anthropic.messages', undefined, false, 77);
  try {
    const fromChat = await app.request(chat(unrestricted));
    assert.equal(fromChat.status, 200, await fromChat.clone().text());
    assert.equal(((await fromChat.json()) as { choices: { message: { content: string } }[] }).choices[0]!.message.content, 'hosted reply');
    const fromResponses = await app.request(responses(unrestricted));
    assert.equal(fromResponses.status, 200, await fromResponses.clone().text());
    assert.equal(sent.length, 2);
    for (const request of sent) {
      assert.match(request.url, /\/messages$/u);
      assert.equal(request.body['model'], UPSTREAM);
      assert.equal(request.body['max_tokens'], 77);
      assert.equal(request.headers.get('x-api-key'), 'provider-key');
    }
  } finally {
    await operator.close();
  }

  const declaration = narrowOperatorDeclaration({ publicModelId: HOSTED, provider, upstreamModelId: UPSTREAM, protocol: 'anthropic.messages' });
  assert.ok(typeof declaration !== 'string', String(declaration));
  assert.equal(storedOperatorDeclaration(declaration).messages, undefined);
  const { app: callerLimitApp, operator: callerLimitOperator, sent: callerLimitSent, unrestricted: token } = gateway(provider, 'anthropic.messages');
  try {
    const requests = [
      chat(token, {}, { max_completion_tokens: 89 }),
      responses(token, { max_output_tokens: 97 }),
      messages(token, { max_tokens: 103 }),
    ];
    for (const request of requests) {
      const result = await callerLimitApp.request(request);
      assert.equal(result.status, 200, await result.clone().text());
    }
    assert.deepEqual(callerLimitSent.map(({ body }) => body['max_tokens']), [89, 97, 103]);
    for (const request of [chat(token), responses(token), messages(token, { max_tokens: undefined })]) {
      const omitted = await callerLimitApp.request(request);
      assert.equal(omitted.status, 422, await omitted.clone().text());
      assert.match(await omitted.text(), /needs an output limit on the request/u);
    }
    assert.equal(callerLimitSent.length, 3);

    const countRequest = messages(token, { max_tokens: undefined });
    const counted = await callerLimitApp.request('/v1/messages/count_tokens', {
      method: 'POST', headers: countRequest.headers, body: await countRequest.text(),
    });
    assert.equal(counted.status, 200, await counted.clone().text());
    assert.deepEqual(await counted.json(), { input_tokens: 3 });
    assert.equal(callerLimitSent.length, 4);
    assert.equal(Object.hasOwn(callerLimitSent[3]!.body, 'max_tokens'), false);

    for (const thinking of [{ type: 'enabled', budget_tokens: 1024 }, { type: 'adaptive' }]) {
      const result = await callerLimitApp.request(messages(token, { max_tokens: 2048, thinking }, { 'x-tokedex-fidelity-policy': 'strict' }));
      assert.equal(result.status, 200, await result.clone().text());
      assert.deepEqual(callerLimitSent.at(-1)!.body['thinking'], thinking);
      assert.equal(Object.hasOwn(callerLimitSent.at(-1)!.body, 'output_config'), false);
    }
    const outOfRange = await callerLimitApp.request(messages(token, { max_tokens: 2048, thinking: { type: 'enabled', budget_tokens: 1 } }));
    assert.equal(outOfRange.status, 422, await outOfRange.clone().text());
    assert.equal(callerLimitSent.length, 6);
  } finally {
    await callerLimitOperator.close();
  }
});

test('a router with a provider-hosted member may be addressed on any API, and one with a server-URL member only on its own', () => {
  const provider = chatHost();
  const routerOn = (clientDialectId: string, customModel: string) => ({
    addresses: { [clientDialectId]: { 'team/router': { target: { modelGroupId: 'team-router' }, replaces: null } } },
    modelGroups: { 'team-router': { members: [{ sourceGroupIds: {} }, { customModel }] } },
  }) as unknown as AdminConfiguration['aliases'];
  const stored = [
    { publicModelId: HOSTED, provider, upstreamModelId: UPSTREAM, protocol: 'openai.chat-completions', listed: true },
    { publicModelId: 'team/server-model', protocol: 'openai.chat-completions', baseUrl: 'https://server.example/v1', upstreamModelId: UPSTREAM, listed: true, price: { input: '1', output: '2' } },
  ];
  for (const api of ['openai.chat-completions', 'openai.responses', 'anthropic.messages']) {
    assert.doesNotThrow(() => assertCustomMembersDeclared(routerOn(api, HOSTED), stored), api);
  }
  assert.doesNotThrow(() => assertCustomMembersDeclared(routerOn('openai.chat-completions', 'team/server-model'), stored));
  assert.throws(() => assertCustomMembersDeclared(routerOn('anthropic.messages', 'team/server-model'), stored), /serves only on openai\.chat-completions/u);
});

test('the model list names a provider-hosted model on every API, with the provider that serves it', async () => {
  const provider = chatHost();
  const { app, operator, unrestricted } = gateway(provider);
  try {
    const list = await app.request(new Request('http://gateway.test/v1/models', { headers: { authorization: `Bearer ${unrestricted}` } }));
    const rows = ((await list.json()) as { data: { id: string; client_dialect_id: string; provider_ids?: string[]; trust?: string }[] }).data.filter((row) => row.id === HOSTED);
    assert.deepEqual(rows.map((row) => row.client_dialect_id).sort(), ['anthropic.messages', 'openai.chat-completions', 'openai.responses']);
    for (const row of rows) {
      assert.deepEqual(row.provider_ids, [provider]);
      assert.equal(row.trust, 'unreviewed');
    }
    const one = await app.request(new Request(`http://gateway.test/v1/models/${HOSTED}`, { headers: { authorization: `Bearer ${unrestricted}` } }));
    assert.deepEqual(((await one.json()) as { provider_ids?: string[] }).provider_ids, [provider]);
  } finally {
    await operator.close();
  }
});
