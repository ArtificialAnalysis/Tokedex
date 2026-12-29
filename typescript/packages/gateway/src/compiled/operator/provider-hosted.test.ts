import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'vitest';
import { staticRequestAuthorizer } from '@tokedex/core/provider-utils';
import type { CompiledAuthenticationResolver } from '@tokedex/engine';
import { installedProviderHostedTemplate, providerHostedDegradations, providerHostedProtocols, providerHostedTemplate } from '@tokedex/custom-models';
import { getAdapterRegistrySnapshot, getBehaviorContractRegistrySnapshot, getProjectionContractRegistrySnapshot, getRoutingStrategyRegistrySnapshot } from '@tokedex/provider-runtime-assets/compiled-authority';
import { resolveAuthProfile } from '@tokedex/provider-runtime-assets/trusted-composition';
import { getInstalledRuntime } from '@tokedex/provider-runtime-assets/installed-runtime';
import { computeMasterKeyVerifier } from '../../auth/master-key.js';
import { mintVirtualKey } from '../../auth/virtual-key-verifier.js';
import type { StoreState } from '../../config/store-state.js';
import { testEnv } from '../../test-env.fixtures.js';
import { createCompiledGatewayApp } from '../app.js';
import { TRUST_HEADER } from '../app/response-headers.js';
import { createCompiledGatewayController } from '../controller.js';
import { createCompiledGatewayDepsFromStore } from '../from-store.js';
import { testCatalogueInstalledAuthority } from '../installed-authority.fixtures.js';
import { compiledAnthropicMessagesBinding, compiledGoogleGenerateContentBinding, compiledOpenAiChatBinding, compiledResponsesBinding } from '../standard-bindings.js';
import { narrowOperatorDeclaration, narrowOperatorDeclarations, storedOperatorDeclaration } from './declarations.js';
import { customModelProviderChoices } from './provider-credentials.js';
import { createOperatorServing } from './serving.js';
import { operatorPublicRouteId } from './route-id.js';
import { createInstalledCompiledGatewayAuthority } from '../installed-authority.js';
import { createAdminCustomModelManager } from '../admin-custom-models.js';
import { initializeAdminState, assertCustomMembersDeclared } from '../admin-lifecycle.js';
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

const REPLIES: Readonly<Record<Protocol, (model: unknown) => Record<string, unknown>>> = {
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
  ready: (providerId: string) => boolean = () => true, replyBlocks?: readonly unknown[], implicit = false) {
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
    if (implicit && unavailable.has('missing')) return Response.json({ error: { code: 'model_not_found', message: 'unknown model' } }, { status: 404 });
    const reply = REPLIES[implicit && url.endsWith('/chat/completions') ? 'openai.chat-completions' : implicit && url.endsWith('/responses') ? 'openai.responses' : secondary !== undefined && model === 'unlisted-backup' ? secondary.protocol : protocol](model);
    if (replyBlocks) return Response.json({ ...reply, content: replyBlocks, stop_reason: 'tool_use' });
    return url.endsWith(':streamGenerateContent?alt=sse')
      ? new Response(`data: ${JSON.stringify(reply)}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
      : Response.json(reply);
  }) as typeof fetch;
  const authorize = (id: string, key: string) => {
    const native = id === secondary?.provider ? secondary.protocol : protocol;
    const profile = resolveAuthProfile(installedProviderHostedTemplate(id, native).operation);
    assert.ok(profile.type === 'api-key' || profile.type === 'bearer');
    return staticRequestAuthorizer(profile, () => key);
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
    models: narrowOperatorDeclarations([{ publicModelId: HOSTED, provider, upstreamModelId: UPSTREAM, ...(implicit ? {} : { protocol }),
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
    providerSlots: () => ({ resolve: () => 'fixture-resource' }),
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
  return { app, runtime, deps, state, operator, providerKeys, sent, unavailable, unrestricted: unrestricted.token, other: other.token };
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

const hostedMessages = JSON.parse(readFileSync(new URL('../../../../../../conformance/sdk-runtime/hosted-messages.v1.json', import.meta.url), 'utf8'));

test('Automatic survives a gateway save and edit when a provider adds Messages after Responses and Chat', () => {
  const { deployments } = getInstalledRuntime().compiled;
  const provider = deployments.find((row) => {
    if (!row.enabled || row.slots) return false;
    const offered = providerHostedProtocols(deployments, row.providerId);
    return offered.length === 2 && offered.includes('openai.responses') && offered.includes('openai.chat-completions');
  })!.providerId;
  const baseEnv = testEnv(Object.fromEntries(deployments.filter((d) => d.providerId === provider)
    .map((d) => [d.credentialResolverRef.reference, 'fixture-key'])));
  const installed = createInstalledCompiledGatewayAuthority();
  const state = initializeAdminState({ config: { server: { port: 4567, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } } }, installed);
  const manager = createAdminCustomModelManager(installed, { policy: POLICY, reservedCredentialNames: new Set(), providerCredentials: { baseEnv } });
  const choice = manager.providers(state).find((entry) => entry.providerId === provider)!;
  assert.equal(choice.defaultProtocol, 'openai.responses');
  assert.deepEqual([...choice.protocols].sort(), ['openai.chat-completions', 'openai.responses']);
  const declaration = { publicModelId: HOSTED, upstreamModelId: UPSTREAM, provider, price: { free: true } };
  const saved = manager.add(state, declaration);
  const reopened = manager.list(saved)[0]!;
  assert.equal(reopened.protocol, 'openai.responses');
  assert.equal(reopened.implicitProtocol, true);
  const edited = manager.replace(saved, HOSTED, reopened.revision!, declaration, provider);
  const stored = edited.adminConfiguration!.customModels![0]!;
  assert.ok(typeof stored === 'object' && !('protocol' in stored));
  // Simulate the next installation by adding a reviewed Messages binding to
  // this provider. Resolve the stored declaration against the expanded set.
  const messages = deployments.find((d) => d.enabled && !d.slots && d.operations.some((op) =>
    op.providerDialectId === 'anthropic.messages' && resolveAuthProfile(op).type === 'bearer'))!;
  const upgraded = [...deployments, { ...messages, providerId: provider }];
  const protocol = (stored as { protocol?: Protocol }).protocol;
  assert.equal(providerHostedTemplate(upgraded, provider, protocol).protocol, 'anthropic.messages');
  assert.equal(providerHostedTemplate(upgraded, provider, 'openai.responses').protocol, 'openai.responses');
});

test('custom search reports match the API selected with and without an output limit', async () => {
  const matrix = JSON.parse(readFileSync(new URL('../../../../../../conformance/sdk-runtime/custom-search.v1.json', import.meta.url), 'utf8'));
  for (const { scope, provider, cases } of matrix.routes) {
    if (scope !== 'automatic') continue;
    const { app, operator, sent, unrestricted } = gateway(provider, 'anthropic.messages', undefined, false, undefined, undefined, undefined, true);
    try {
      for (const row of cases) for (const policy of [undefined, 'best_effort', 'strict']) {
        const label = [provider, row.request, policy].join('/');
        sent.length = 0;
        const reply = await app.request(responses(unrestricted, matrix.requests[row.request],
          policy ? { 'x-tokedex-fidelity-policy': policy } : {}));
        const refused = policy === 'strict' || row.endpoint === null;
        assert.equal(reply.status, refused ? 422 : 200, label + await reply.clone().text());
        assert.equal(sent.length, refused ? 0 : 1, label);
        if (!refused) {
          assert.ok(sent[0]!.url.endsWith(row.endpoint), label);
          assert.deepEqual(sent[0]!.body['tools'], row.tools, label);
        }
        assert.deepEqual(lossesOf(reply), refused ? [] : row.reports, label);
      }
    } finally {
      await operator.close();
    }
  }
});

test('automatic API selection uses the request limit or declaration ceiling and explains an uncapped route', async () => {
  const { deployments } = getInstalledRuntime().compiled;
  const provider = deployments.find((d) => d.enabled && !d.slots && d.operations.some((op) =>
    op.providerDialectId === 'anthropic.messages' && resolveAuthProfile(op).type === 'bearer')
    && providerHostedProtocols(deployments, d.providerId).includes('openai.chat-completions'))!.providerId;
  const parsed = narrowOperatorDeclaration({ publicModelId: HOSTED, provider, upstreamModelId: UPSTREAM });
  assert.ok(typeof parsed !== 'string');
  assert.equal('protocol' in storedOperatorDeclaration(parsed), false);
  for (const ceiling of [undefined, 9000]) {
    const { app, operator, sent, unrestricted, unavailable } = gateway(provider, 'anthropic.messages', undefined, false, ceiling, undefined, undefined, true);
    try {
      const limited = await app.request(chat(unrestricted, {}, { max_completion_tokens: 8000 }));
      assert.equal(limited.status, 200, await limited.clone().text());
      assert.equal(sent[0]?.body['max_tokens'], 8000);
      const omitted = await app.request(chat(unrestricted));
      assert.equal(omitted.status, 200, await omitted.clone().text());
      if (ceiling === undefined) {
        const hasResponses = providerHostedProtocols(deployments, provider).includes('openai.responses');
        assert.ok(sent[1]?.url.endsWith(hasResponses ? '/responses' : '/chat/completions'));
        assert.equal(sent[1]?.body['max_tokens'], undefined);
        assert.match(omitted.headers.get('x-tokedex-api-selection') ?? '', /Messages requires an output limit/u);
        const first = await app.request(responses(unrestricted, { store: true, input: 'remember this', max_output_tokens: 64 }));
        assert.equal(first.status, 200, await first.clone().text());
        const continued = await app.request(responses(unrestricted, {
          input: 'continue', previous_response_id: (await first.json()).id, max_output_tokens: null,
        }));
        assert.equal(continued.status, 200, await continued.clone().text());
        assert.match(continued.headers.get('x-tokedex-api-selection') ?? '', /Messages requires an output limit/u);
        assert.match(JSON.stringify(sent.at(-1)?.body), /remember this/u);
      } else {
        assert.equal(sent[1]?.body['max_tokens'], ceiling);
      }
      const count = messages(unrestricted, { max_tokens: undefined });
      const counted = await app.request('/v1/messages/count_tokens', { method: 'POST', headers: count.headers, body: await count.text() });
      assert.equal(counted.status, 200, await counted.clone().text());
      assert.ok(sent.at(-1)?.url.endsWith('/messages/count_tokens'));
      sent.length = 0;
      unavailable.add('missing');
      const refused = await app.request(chat(unrestricted, {}, { max_completion_tokens: 8000 }));
      assert.match(await refused.text(), /anthropic.messages.*--api/u);
      assert.deepEqual(sent.map(({ url }) => new URL(url).pathname.split('/').at(-1)), ['messages']);
    } finally {
      await operator.close();
    }
  }

  const host = (key: string) => deployments.find((d) => d.enabled && d.credentialResolverRef.reference === key)!.providerId;
  const responsesHost = host('AZURE_API_KEY');
  const chatHost = host('DEEPINFRA_API_KEY');
  for (const [pinned, endpoint] of [[responsesHost, '/responses'], [chatHost, '/chat/completions']] as const) {
    const backup = pinned === chatHost ? { provider: responsesHost, protocol: 'openai.responses' as const } : undefined;
    const { app, operator, sent, unrestricted } = gateway(pinned, 'anthropic.messages', backup, false, undefined, undefined, undefined, true);
    try {
      const pin = { 'x-tokedex-provider': pinned };
      const saved = await app.request(responses(unrestricted, { store: true, input: 'remember this', max_output_tokens: 64 }, pin));
      assert.equal(saved.status, 200, await saved.clone().text());
      const resumed = await app.request(responses(unrestricted, { input: 'continue', previous_response_id: (await saved.json()).id }, pin));
      assert.equal(resumed.status, 200, await resumed.clone().text());
      assert.equal(resumed.headers.get('x-tokedex-provider'), pinned);
      assert.equal(sent.length, 2);
      assert.ok(sent[0]?.url.endsWith('/messages'));
      assert.ok(sent[1]?.url.endsWith(endpoint));
      assert.match(JSON.stringify(sent[1]?.body), /remember this/u);
      assert.equal(sent[1]?.body['previous_response_id'], undefined);
    } finally {
      await operator.close();
    }
  }
});

test('a declared bearer Messages model uses the reviewed key and origin for tool history', async () => {
  const { deployments } = getInstalledRuntime().compiled;
  const target = deployments.find((d) => d.enabled && !d.slots && d.operations.some((op) =>
    op.providerDialectId === 'anthropic.messages' && resolveAuthProfile(op).type === 'bearer'));
  assert.ok(target);
  const { app, operator, providerKeys, sent, unrestricted } = gateway(target.providerId, 'anthropic.messages', undefined, false, 64);
  try {
    const choice = customModelProviderChoices({ deployments }, 'tenant', providerKeys, new Map()).find(({ providerId }) => providerId === target.providerId);
    assert.ok(choice?.protocols.includes('anthropic.messages'));
    assert.equal(choice?.defaultProtocol, 'anthropic.messages');
    const result = await app.request(messages(unrestricted, hostedMessages.followUp));
    assert.equal(result.status, 200, await result.clone().text());
    const [request] = sent;
    assert.ok(request);
    assert.deepEqual(sent, [request]);
    assert.ok(request.url.startsWith(target.providerApiOrigin + '/'));
    assert.ok(request.url.endsWith('/messages'));
    assert.equal(request.authorization, 'Bearer provider-key');
    assert.equal(request.headers.has('x-api-key'), false);
    assert.equal(request.body['model'], UPSTREAM);
    assert.match(JSON.stringify(request.body['messages']), /found/u);
    const refused = await app.request(messages(unrestricted, hostedMessages.signed, { 'x-tokedex-fidelity-policy': 'strict' }));
    assert.equal(refused.status, 422, await refused.clone().text());
    assert.match(await refused.text(), /reasoning state from another provider or model/u);
    assert.deepEqual(sent, [request]);
  } finally {
    await operator.close();
  }
});

test('a provider-hosted Messages model answers Chat and Responses clients on Messages, with its declared output maximum', async () => {
  const deployments = getInstalledRuntime().compiled.deployments;
  const provider = [...new Set(deployments.map((deployment) => deployment.providerId))].sort()
    .find((providerId) => {
      if (!providerHostedProtocols(deployments, providerId).includes('anthropic.messages')) return false;
      const { deployment, operation } = providerHostedTemplate(deployments, providerId, 'anthropic.messages');
      return deployment.slots === undefined && deployment.nativeTransport === undefined && resolveAuthProfile(operation).type === 'api-key';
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

test('a declared Messages model can resume its own signed tool call', async () => {
  const provider = hostSharing('anthropic.messages', ['anthropic.messages drop-foreign-reasoning-replay']);
  const blocks = [{ type: 'thinking', thinking: 'private', signature: 'issuer-bytes' },
    { type: 'tool_use', id: 'lookup-id', name: 'lookup', input: {} }];
  const { app, operator, sent, unrestricted } = gateway(provider, 'anthropic.messages', undefined, false, 4096, undefined, blocks);
  try {
    const first = await app.request(messages(unrestricted));
    assert.equal(first.status, 200, await first.clone().text());
    const { content } = await first.json() as { content: { signature?: string }[] };
    assert.match(content[0]!.signature!, /^tokedex\.messages-thinking\.v1:/u);
    const history = (assistant: unknown) => [{ role: 'user', content: 'lookup' }, { role: 'assistant', content: assistant },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'lookup-id', content: 'found' }] }];
    const own = await app.request(messages(unrestricted, { messages: history(content) }));
    assert.equal(own.status, 200, await own.text());
    assert.deepEqual(sent.at(-1)?.body.messages, history(blocks));
    const legacy = await app.request(messages(unrestricted, { messages: history(blocks) }));
    assert.equal(legacy.status, 200, await legacy.text());
    assert.match(legacy.headers.get('x-tokedex-fidelity-v1') ?? '', /foreign_reasoning_state_dropped/u);
    assert.deepEqual(sent.at(-1)?.body.messages, history(blocks.slice(1)));
    const strict = await app.request(messages(unrestricted, { messages: history(blocks) }, { 'x-tokedex-fidelity-policy': 'strict' }));
    assert.equal(strict.status, 422);
    assert.equal(sent.length, 3);
  } finally {
    await operator.close();
  }
});
