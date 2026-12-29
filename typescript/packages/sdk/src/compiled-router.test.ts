import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { createInMemoryContinuationLeaseStore, type FidelityDecision } from '@tokedex/core/ir';
import { admitCompiledGroups, createEngine, createInMemoryResponseContinuationStore } from '@tokedex/engine';
import { admitInstalledRouters, type InstalledRouterAuthority } from '@tokedex/engine/internal/build-validated-groups';
import { createRequestAuthorizerRegistry } from '@tokedex/core/provider-utils';
import { getInstalledComposition, resolveAuthProfile } from '@tokedex/provider-runtime-assets/trusted-composition';
import { compileProviderConfiguration, contentDigest, sealArtifact, type CompiledProviderConfiguration, type JsonValue } from '@tokedex/provider-configuration';
import { getInstalledAuthoring } from '@tokedex/provider-runtime-assets/installed-authoring';
import { placeholderSlotResolver } from '@tokedex/provider-configuration/tenant-slots';
import { getInstalledRouterPlan } from '@tokedex/provider-runtime-assets/trusted-composition';
import { readFileSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { getCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
import { testCatalogue } from '../../provider-configuration/src/catalogue-file.fixtures.js';
import { passthroughModels } from './router.js';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import * as z from 'zod';
import { LIFECYCLE_SCENARIOS, lifecycleCredentials, lifecycleFixtures, type LifecycleFixtures, type LifecycleHost, type LifecycleModel, type LifecycleScenarioName, type LifecycleStores } from '../../engine/src/serving/stream-lifecycle.fixtures.js';
import { SDK_SCENARIOS, sdkLifecycleHost, sdkProjectionLifecycleHost, type ScenarioRuntime, type SdkScenarioName } from './compiled-router-scenarios.fixtures.js';
import { ConfigurationError, GatewayError, ProviderNotServedError, Router, runTools, streamTools, tool, type ResponseObject } from './index.js';
import { isOperatorProtocol, providerHostedDegradations, providerHostedProtocols, providerHostedTemplate, type ProviderHostedProtocol } from '@tokedex/custom-models';
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();

// The Router serves the compiled catalogue and declared custom models. These
// tests answer every upstream call from a fetch stub; nothing leaves the process.

interface Sent {
  readonly url: string;
  readonly authorization: string | null;
  readonly headers: Headers;
  readonly body: Record<string, unknown>;
}

function completion(text: string, model = 'fixture-upstream') {
  return {
    id: 'chatcmpl_fixture', object: 'chat.completion', created: 1, model,
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: text } }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  };
}

function chunks(texts: readonly string[], model = 'fixture-upstream', usage: unknown = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }): string {
  const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
  return [
    ...texts.map((text, index) => frame({
      id: 'chatcmpl_fixture', object: 'chat.completion.chunk', created: 1, model,
      choices: [{ index: 0, delta: index === 0 ? { role: 'assistant', content: text } : { content: text }, finish_reason: index === texts.length - 1 ? 'stop' : null }],
    })),
    frame({ id: 'chatcmpl_fixture', object: 'chat.completion.chunk', created: 1, model, choices: [], usage }),
    'data: [DONE]\n\n',
  ].join('');
}

/** A Chat Completions upstream: each call takes the next reply. */
function upstream(replies: readonly ((body: Record<string, unknown>) => Response)[]): { readonly fetch: typeof fetch; readonly sent: Sent[] } {
  const sent: Sent[] = [];
  let next = 0;
  const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const body = JSON.parse(await request.text()) as Record<string, unknown>;
    sent.push({ url: request.url, authorization: request.headers.get('authorization'), headers: request.headers, body });
    const reply = replies[Math.min(next++, replies.length - 1)];
    assert.ok(reply, 'unexpected upstream call');
    return reply(body);
  }) as typeof fetch;
  return { fetch: fetchStub, sent };
}

const json = (text: string) => () => Response.json(completion(text));

const LOCAL = { model: 'local-chat', baseUrl: 'http://127.0.0.1:9', upstreamModel: 'fixture-upstream', protocol: 'openai.chat-completions' } as const;

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of source) values.push(value);
  return values;
}

// A provider whose reviewed Chat API can host a model the catalogue does not list, and the key name it reads.
function chatHostingProvider(exclude: readonly string[] = []): { readonly provider: string; readonly key: string; readonly origin: string } {
  const deployments = COMPILED_PROVIDER_CONFIGURATION.deployments;
  const provider = [...new Set(deployments.map((deployment) => deployment.providerId))].sort()
    .find((providerId) => !exclude.includes(providerId) && providerHostedProtocols(deployments, providerId).includes('openai.chat-completions')
      && providerHostedTemplate(deployments, providerId, 'openai.chat-completions').deployment.slots === undefined);
  assert.ok(provider !== undefined);
  const template = providerHostedTemplate(deployments, provider, 'openai.chat-completions');
  return { provider, key: template.deployment.credentialResolverRef.reference, origin: template.deployment.providerApiOrigin };
}

describe('Router passthrough', () => {
  it('preserves custom search dispatch and reports the selected API’s search changes', async () => {
    const matrix = JSON.parse(readFileSync(new URL('../../../../conformance/sdk-runtime/custom-search.v1.json', import.meta.url), 'utf8'));
    const fixture = JSON.parse(readFileSync(new URL('../../../../conformance/sdk-runtime/custom-endpoints.v1.json', import.meta.url), 'utf8'));
    const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    const account = JSON.stringify({ type: 'service_account', private_key_id: 'fixture', client_email: 'robot@fixture.invalid', private_key: privateKey });
    for (const { provider, protocol, scope, cases } of matrix.routes) {
      const sent: { url: string; body: Record<string, unknown> }[] = [];
      const router = new Router({
        credentials: (key) => key === 'VERTEX_SERVICE_ACCOUNT_JSON' ? account : /WORKLOAD|SESSION|ACCESS_KEY/u.test(key) ? undefined : 'fixture-key',
        customModels: scope === 'passthrough' ? [] : [{ model: 'team/hosted', upstreamModel: 'fixture-upstream', provider,
          ...(protocol ? { protocol } : {}), ...(protocol === 'anthropic.messages' ? { messages: { maxOutputTokens: 128 } } : {}) }],
        fetch: async (input, init) => {
          const req = new Request(input, init);
          if (req.url.includes('oauth')) return Response.json({ access_token: 'fixture-token', expires_in: 3600 });
          sent.push({ url: req.url, body: await req.json() });
          if (req.url.endsWith(':generateContent')) return Response.json({ candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] });
          const api = req.url.endsWith('/messages') ? 'anthropic.messages' : req.url.endsWith('/responses') ? 'openai.responses' : 'openai.chat-completions';
          return Response.json(fixture.responses[api].buffered.json);
        },
      });
      for (const row of cases) for (const policy of [undefined, 'best_effort', 'strict'] as const) {
        const label = [provider, scope, row.request, policy].join('/');
        sent.length = 0;
        const reports: string[] = [];
        const options = { providers: [provider], ...(policy ? { fidelity: policy } : {}),
          onFidelityDecision: (decision: FidelityDecision) => {
            if (row.request.startsWith('search2026')) assert.match(decision.degradations[0]!.reason, /dynamic filtering/u);
            reports.push(...decision.degradations.map(({ code }) => code));
          } };
        const request = { model: 'team/hosted', ...matrix.requests[row.request] };
        const invoke = async () => {
          switch (row.request) {
            case 'chat': return router.chat.completions.create(request, options);
            case 'search': case 'search20260209': case 'search20260318': return router.messages.create(request, options);
            case 'gemini': return router.generateContent.create(request, options);
            default: return router.responses.create(request, options);
          }
        };
        const refused = policy === 'strict' || row.endpoint === null;
        if (refused) await assert.rejects(invoke, /cannot preserve the requested web search|can translate through several upstream APIs/u, label);
        else await invoke();
        assert.equal(sent.length, refused ? 0 : 1, label);
        if (!refused) {
          assert.ok(sent[0]!.url.endsWith(row.endpoint), label);
          assert.deepEqual(sent[0]!.body['tools'], row.tools, label);
          assert.equal(sent[0]!.body['web_search_options'], undefined, label);
        }
        assert.deepEqual(reports, refused ? [] : row.reports, label);
      }
    }
  });

  const deployments = COMPILED_PROVIDER_CONFIGURATION.deployments;
  const providers = [...new Set(deployments.map((deployment) => deployment.providerId))].sort();
  const protocolsFor = (provider: string) => providerHostedProtocols(deployments, provider, 'passthrough');
  const templateFor = (provider: string, protocol: ProviderHostedProtocol) => providerHostedTemplate(deployments, provider, protocol, 'passthrough');

  const hostedMessages = JSON.parse(readFileSync(new URL('../../../../conformance/sdk-runtime/hosted-messages.v1.json', import.meta.url), 'utf8'));

  it('prefers Messages with an output limit and discloses the alternative API without one', async () => {
    const provider = providers.find((id) => {
      const protocols = providerHostedProtocols(deployments, id);
      return protocols.includes('anthropic.messages') && protocols.includes('openai.chat-completions')
        && !protocols.includes('openai.responses') && !providerHostedTemplate(deployments, id, 'anthropic.messages').deployment.slots;
    });
    assert.ok(provider);
    const fixture = JSON.parse(readFileSync(new URL('../../../../conformance/sdk-runtime/custom-endpoints.v1.json', import.meta.url), 'utf8'));
    const server = upstream(['anthropic.messages', 'openai.chat-completions', 'anthropic.messages', 'anthropic.messages', 'openai.chat-completions'].map((api) => () => Response.json(fixture.responses[api].buffered.json)));
    const credentials = Object.fromEntries(deployments.filter((d) => d.providerId === provider).map((d) => [d.credentialResolverRef.reference, 'fixture-key']));
    const model = 'team/auto';
    const router = new Router({ fetch: server.fetch, credentials, customModels: [
      { model, provider, upstreamModel: 'fixture-upstream' },
      { model: 'team/ceiling', provider, upstreamModel: 'fixture-other', messages: { maxOutputTokens: 9000 } },
    ] });
    const request = { model, messages: [{ role: 'user' as const, content: 'hi' }] };
    await router.chat.completions.create({ ...request, max_completion_tokens: 8000 });
    const reasons: (string | undefined)[] = [];
    await router.chat.completions.create(request, { onServed: (served) => reasons.push(served.apiSelection) });
    await router.chat.completions.create({ ...request, model: 'team/ceiling' });
    assert.deepEqual(server.sent.map(({ body }) => body['max_tokens']), [8000, undefined, 9000]);
    assert.ok(server.sent[1]?.url.endsWith('/chat/completions'));
    assert.equal(reasons[0], 'openai.chat-completions because Messages requires an output limit');
    const first = await router.responses.create({ model, input: 'remember this', store: true, max_output_tokens: 64 });
    await router.responses.create({ model, input: 'continue', previous_response_id: first.id, max_output_tokens: null },
      { onServed: (served) => reasons.push(served.apiSelection) });
    assert.ok(server.sent[4]?.url.endsWith('/chat/completions'));
    assert.match(JSON.stringify(server.sent[4]?.body['messages']), /remember this/u);
    assert.match(reasons[1] ?? '', /Messages requires an output limit/u);

    const host = (key: string) => deployments.find((d) => d.enabled && d.credentialResolverRef.reference === key)!.providerId;
    const responsesHost = host('AZURE_API_KEY');
    const chatHost = host('DEEPINFRA_API_KEY');
    for (const [pinned, api, endpoint] of [[responsesHost, 'openai.responses', '/responses'], [chatHost, 'openai.chat-completions', '/chat/completions']] as const) {
      const wire = upstream(['anthropic.messages', api].map((dialect) => () => Response.json(fixture.responses[dialect].buffered.json)));
      const shared = new Router({ fetch: wire.fetch,
        credentials: { AZURE_API_KEY: 'fixture-key', AZURE_RESOURCE_NAME: 'fixture-resource', DEEPINFRA_API_KEY: 'fixture-key' },
        customModels: [responsesHost, chatHost].map((id) => ({ model, provider: id, upstreamModel: 'fixture-upstream' })),
      });
      const pin = { providers: [pinned] };
      const saved = await shared.responses.create({ model, input: 'remember this', store: true, max_output_tokens: 64 }, pin);
      await shared.responses.create({ model, input: 'continue', previous_response_id: saved.id }, pin);
      assert.equal(wire.sent.length, 2);
      assert.ok(wire.sent[0]?.url.endsWith('/messages'));
      assert.ok(wire.sent[1]?.url.endsWith(endpoint));
      assert.match(JSON.stringify(wire.sent[1]?.body), /remember this/u);
      assert.equal(wire.sent[1]?.body['previous_response_id'], undefined);
    }
  });

  it('uses bearer Messages for declared tool history and keeps passthrough on Chat, buffered and streamed', async () => {
    const messages = deployments.find((d) => d.enabled && !d.slots && protocolsFor(d.providerId).includes('openai.chat-completions')
      && d.operations.some((op) => op.providerDialectId === 'anthropic.messages' && resolveAuthProfile(op).type === 'bearer'));
    assert.ok(messages);
    const provider = messages.providerId;
    const chat = templateFor(provider, 'openai.chat-completions').deployment;
    const model = 'team/hosted';
    const fixture = JSON.parse(readFileSync(new URL('../../../../conformance/sdk-runtime/custom-endpoints.v1.json', import.meta.url), 'utf8'));
    for (const declared of [true, false]) {
      const target = declared ? messages : chat;
      const reply = fixture.responses[declared ? 'anthropic.messages' : 'openai.chat-completions'];
      const server = upstream([() => Response.json(reply.buffered.json), () => new Response(reply.streamed.text, { headers: { 'content-type': 'text/event-stream' } })]);
      const router = new Router({ fetch: server.fetch, credentials: { [target.credentialResolverRef.reference]: 'fixture-key' },
        customModels: declared ? [{ model, upstreamModel: 'fixture-upstream', provider, protocol: 'anthropic.messages', messages: { maxOutputTokens: 64 } }] : [] });
      const request = { model, ...hostedMessages.followUp };
      await router.messages.create(request, { providers: [provider] });
      const events = [];
      for await (const event of router.messages.stream(request, { providers: [provider] })) events.push(event.type);
      assert.ok(events.includes('message_stop'));
      assert.equal(server.sent.length, 2);
      for (const call of server.sent) {
        assert.ok(call.url.startsWith(target.providerApiOrigin + '/'));
        assert.ok(call.url.endsWith(declared ? '/messages' : '/chat/completions'));
        assert.equal(call.authorization, 'Bearer fixture-key');
        assert.equal(call.headers.has('x-api-key'), false);
        assert.equal(call.body['model'], declared ? 'fixture-upstream' : model);
        assert.match(JSON.stringify(call.body['tools']), /lookup/u);
        assert.match(JSON.stringify(call.body['messages']), /found/u);
      }
    }
  });


  it('keeps adaptive thinking and JSON schema intact when reviewed Messages models need approximations', async () => {
    const schema = hostedMessages.schema;
    const format = { type: 'json_schema' as const, schema };
    const messages = [{ role: 'user' as const, content: 'hi' }];
    const model = 'team/hosted';
    const covered = new Set<string>();
    for (const provider of providers) {
      const siblings = deployments.filter((d) => d.enabled && d.providerId === provider && !d.slots)
        .flatMap((d) => d.operations.filter((op) => op.providerDialectId === 'anthropic.messages'));
      if (siblings.length === 0) continue;
      const shared = (id: string) => siblings.every((op) => op.fidelityAdmission.degradationDecisions.some((rule) => rule.degradationId === id));
      const adaptive = shared('approximate-adaptive-thinking-manual-budget');
      const schemaLoss = shared('forward-unhonoured-json-schema');
      const budget = shared('forward-unhonoured-thinking-budget');
      if (!adaptive && !schemaLoss && !budget) continue;
      const { deployment, operation } = providerHostedTemplate(deployments, provider, 'anthropic.messages');
      const reply = () => Response.json({ id: 'msg_fixture', type: 'message', model: 'fixture-upstream', role: 'assistant',
        content: [{ type: 'text', text: '{"x":"hi"}' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 4 } });
      const server = upstream([reply]);
      const router = new Router({ fetch: server.fetch, credentials: { [deployment.credentialResolverRef.reference]: 'fixture-key' },
        customModels: [{ model, upstreamModel: 'fixture-upstream', provider, protocol: 'anthropic.messages', messages: { maxOutputTokens: 4096 } }] });
      const losses: string[] = [];
      const options = { fidelity: 'best_effort' as const, onFidelityDecision: ({ degradations }: FidelityDecision) => {
        losses.push(...degradations.map(({ code }) => code));
      } };
      if (budget) {
        const thinking = { type: 'enabled' as const, budget_tokens: 1024 };
        for (const fidelity of ['best_effort', 'strict'] as const) {
          await router.messages.create({ model, messages, max_tokens: 4096, thinking }, { ...options, fidelity });
          assert.deepEqual(server.sent.pop()!.body['thinking'], thinking, provider);
          await router.messages.create({ model, messages, max_tokens: 4096 }, { ...options, fidelity });
          assert.equal(server.sent.pop()!.body['thinking'], undefined, provider);
        }
        covered.add('manual');
      }
      if (adaptive) {
        for (const fidelity of ['best_effort', 'strict'] as const) {
          await router.messages.create({ model, messages, max_tokens: 4096, thinking: { type: 'adaptive' } }, { ...options, fidelity });
          assert.deepEqual(server.sent.pop()!.body['thinking'], { type: 'adaptive' }, provider);
        }
        covered.add('adaptive');
      }
      if (schemaLoss) {
        await router.messages.create({ model, messages, max_tokens: 64, output_config: { format } }, options);
        await router.chat.completions.create({ model, messages, response_format: { type: 'json_schema', json_schema: { name: 'result', schema, strict: true } } }, options);
        await router.responses.create({ model, input: 'hi', store: false, text: { format: { ...format, name: 'result', strict: true } } }, options);
        assert.equal(server.sent.length, 3);
        for (const call of server.sent) assert.deepEqual(call.body['output_config'], { format }, provider);
        covered.add(resolveAuthProfile(operation).type);
      }
      assert.deepEqual(losses, [], provider);
    }
    assert.deepEqual(covered, new Set(['adaptive', 'manual', 'bearer', 'api-key']));
  });


  it('selects the single reviewed API, preserving the upstream id and keeping it out of discovery', async () => {
    const protocol = 'openai.chat-completions';
    const provider = providers.find((id) => protocolsFor(id).join() === protocol);
    assert.ok(provider, 'a provider has only a Chat Completions API');
    const { deployment } = templateFor(provider, protocol);
    const upstreamModel = 'Accounts/fixture/Router%2FModel@revision:1';
    const model = upstreamModel;
    const server = upstream([json('hosted')]);
    const observed: unknown[] = [];
    const router = new Router({ fetch: server.fetch, credentials: { [deployment.credentialResolverRef.reference]: 'fixture-provider-key' } });
    const request = { model, messages: [{ role: 'user' as const, content: 'hi' }] };
    const response = await router.chat.completions.create(request, { providers: [provider], onServed: (serving) => observed.push([serving.provider, serving.upstreamModel]) });
    assert.equal(response.choices[0]?.message.content, 'hosted');
    assert.equal(response.model, model);
    assert.equal(new URL(sent(server).url).origin, new URL(deployment.providerApiOrigin).origin);
    assert.equal(sent(server).authorization, 'Bearer fixture-provider-key');
    assert.equal(sent(server).body['model'], upstreamModel);
    assert.deepEqual(observed, [[provider, upstreamModel]]);
    assert.ok(!(await router.models.list()).some(({ id }) => id === model));
    await assert.rejects(router.models.retrieve(model), { kind: 'ModelNotFound' });
    await assert.rejects(router.chat.completions.create(request), { kind: 'NotFound' });
    assert.equal(server.sent.length, 1);
  });

  it('keeps an unlisted fine-tune with its provider on model_not_found', async () => {
    const candidates = providers.filter((id) => protocolsFor(id).join() === 'openai.chat-completions').slice(0, 2);
    assert.equal(candidates.length, 2);
    const model = 'ft:fixture:owner:id';
    const missing = { error: { code: 'model_not_found', message: `Model not found: ${model}` } };
    for (const stream of [false, true]) for (const body of [null, missing]) {
      const server = upstream([() => body === null ? new Response(null, { status: 404 }) : Response.json(body, { status: 404 })]);
      const router = new Router({ fetch: server.fetch, credentials: () => 'fixture-provider-key', providers: candidates });
      const request = { model, messages: [{ role: 'user' as const, content: 'hi' }] };
      await assert.rejects(async () => {
        if (stream) for await (const _ of router.chat.completions.stream(request)) { /* drained */ }
        else await router.chat.completions.create(request);
      });
      assert.deepEqual(server.sent.map((call) => call.body['model']), [model]);
    }
  });

  it('keeps unknown router addresses out of provider passthrough', async () => {
    const protocol = 'openai.chat-completions';
    const provider = providers.find((id) => protocolsFor(id).join() === protocol);
    assert.ok(provider, 'a provider has only a Chat Completions API');
    const { deployment } = templateFor(provider, protocol);
    const server = upstream([json('hosted')]);
    const router = new Router({ providers: [provider], fetch: server.fetch,
      credentials: { [deployment.credentialResolverRef.reference]: 'fixture-provider-key' } });
    const messages = [{ role: 'user' as const, content: 'hi' }];
    await router.chat.completions.create({ model: 'fixture-unlisted', messages });

    const request = { model: 'aa/fixture-unknown-router', messages };
    await assert.rejects(router.chat.completions.create(request), { kind: 'NotFound' });
    await assert.rejects(router.chat.completions.create(request, { providers: [provider] }), { kind: 'NotFound' });
    assert.deepEqual(server.sent.map(({ body }) => body['model']), ['fixture-unlisted']);
  });

  it('uses the client API for a provider with multiple APIs and refuses malformed or catalogue-owned targets', async () => {
    const protocol = 'openai.chat-completions';
    const authority = testCatalogue().compiled;
    const multiApiProvider = authority.deployments.map(({ providerId }) => providerId).find((id) => {
      const protocols = providerHostedProtocols(authority.deployments, id, 'passthrough');
      return protocols.length > 1 && protocols.includes(protocol);
    });
    assert.ok(multiApiProvider, 'the fixture exposes multiple eligible APIs on one provider');
    for (const clientApi of providerHostedProtocols(authority.deployments, multiApiProvider, 'passthrough').filter(isOperatorProtocol)) {
      const selection = passthroughModels('fixture-unlisted', [multiApiProvider], undefined, clientApi, authority);
      assert.equal(selection.models.find(({ declaration }) => declaration.provider === multiApiProvider)?.declaration.protocol, clientApi);
    }

    const { provider } = chatHostingProvider();
    const { deployment } = templateFor(provider, protocol);
    const server = upstream([json('hosted')]);
    const router = new Router({ providers: [provider], fetch: server.fetch, credentials: { [deployment.credentialResolverRef.reference]: 'fixture-provider-key' } });
    const call = (model: string) => router.chat.completions.create({ model, messages: [{ role: 'user', content: 'hi' }] });
    await assert.rejects(router.chat.completions.create({ model: 'fixture-unlisted', messages: [{ role: 'user', content: 'hi' }] },
      { providers: null as never }), /providers must be a list/u);
    assert.equal(server.sent.length, 0);
    for (const model of ['\ufefffixture', 'fixture\u0085tail', 'fixture\ud800tail', 'a'.repeat(513)]) {
      await assert.rejects(call(model), { kind: 'BadRequest' });
    }
    for (const upstreamModel of [deployment.upstreamModelId, deployment.wireModelId]) {
      if (upstreamModel === undefined) continue;
      if (COMPILED_PROVIDER_CONFIGURATION.deploymentGroups.some(({ publicModelId }) => publicModelId === upstreamModel)) continue;
      await assert.rejects(call(upstreamModel), { kind: 'NotFound', message: /already serves.*catalogue model/u });
    }
    assert.equal((await call('fixture-unlisted')).choices[0]?.message.content, 'hosted');
    assert.equal(server.sent.length, 1);
    assert.match(sent(server).url, /\/chat\/completions$/u);
  });

  it('refuses a passthrough API that needs reviewed account settings or signed authentication', async () => {
    const candidate = providers.flatMap((provider) => providerHostedProtocols(deployments, provider).filter(isOperatorProtocol)
      .map((protocol) => providerHostedTemplate(deployments, provider, protocol)))
      .find(({ deployment, operation }) => {
        const { type } = resolveAuthProfile(operation);
        return deployment.slots !== undefined || deployment.slotResolverRefs !== undefined || deployment.nativeTransport !== undefined
          || deployment.modelPathSegments !== undefined || type === 'aws-sigv4' || type === 'oauth2-jwt-bearer';
      });
    assert.ok(candidate, 'the reviewed catalogue supplies an API that requires explicit declaration');
    const server = upstream([]);
    const credentialReads: string[] = [];
    const router = new Router({ fetch: server.fetch, credentials: (name) => { credentialReads.push(name); return 'fixture-provider-key'; } });
    const { providerId } = candidate.deployment;
    assert.equal(protocolsFor(providerId).length, 0);
    await assert.rejects(router.chat.completions.create({ model: 'fixture-unlisted',
      messages: [{ role: 'user', content: 'hi' }],
    }, { providers: [providerId] }), { kind: 'NotFound' });
    assert.deepEqual(credentialReads, []);
    assert.deepEqual(server.sent, []);
  });

  it('uses a supplied authority without restoring the installed provider inventory', async () => {
    const { revision: _revision, contentDigest: _digest, modelGroups: _groups, modelGroupStrategies: _strategies, ...body } = COMPILED_PROVIDER_CONFIGURATION;
    const authority = sealArtifact(body.schemaVersion, {
      ...body, deployments: [], deploymentGroups: [], projectionContracts: [], routingStrategies: [], behaviorContractDefinitions: [], parameterDomainDefinitions: [],
    });
    const { provider, key } = chatHostingProvider();
    const server = upstream([]);
    const router = new Router({ authority, providers: [provider], fetch: server.fetch, credentials: { [key]: 'fixture-provider-key' } });
    await assert.rejects(router.chat.completions.create({
      model: 'fixture', messages: [{ role: 'user', content: 'hi' }],
    }), { kind: 'BadRequest' });
    assert.deepEqual(server.sent, []);
  });

  it('uses the API remaining in a supplied authority and still refuses bundled upstream ids', async () => {
    const protocol = 'openai.chat-completions';
    const provider = providers.find((id) => {
      return protocolsFor(id).includes(protocol) && new Set(deployments.filter(({ providerId }) => providerId === id)
        .map(({ upstreamModelId }) => upstreamModelId)).size > 1;
    });
    assert.ok(provider, 'a Chat Completions provider has multiple bundled models');
    const { deployment } = templateFor(provider, protocol);
    const other = deployments.find((candidate) => candidate.providerId === provider && candidate.upstreamModelId !== deployment.upstreamModelId);
    assert.ok(other, 'the bundled provider has another model');
    const authoring = getInstalledAuthoring();
    const { revision: _revision, contentDigest: _digest, modelGroups: _groups, modelGroupStrategies: _strategies, ...tenant } = authoring.tenantConfiguration;
    const authority = compileProviderConfiguration({ ...authoring, tenantConfiguration: sealArtifact(tenant.schemaVersion, {
      ...tenant, deployments: tenant.deployments.filter(({ deploymentId }) => deploymentId === deployment.deploymentId), deploymentGroups: [],
    }) });
    const server = upstream([json('hosted')]);
    const router = new Router({ authority, providers: [provider], fetch: server.fetch, credentials: { [deployment.credentialResolverRef.reference]: 'fixture-provider-key' } });
    const call = (model: string) => router.chat.completions.create({ model, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal((await call('fixture-unlisted')).choices[0]?.message.content, 'hosted');
    await assert.rejects(call(other.wireModelId ?? other.upstreamModelId), { kind: 'NotFound' });
    assert.equal(server.sent.length, 1);
  });

  it('supplies a Messages wire default without capping a larger explicit request', async () => {
    const protocol = 'anthropic.messages';
    const provider = providers.find((id) => protocolsFor(id).join() === protocol);
    assert.ok(provider, 'a provider has an eligible Messages API');
    const { deployment } = templateFor(provider, protocol);
    const upstreamModel = 'fixture-messages-unlisted';
    const model = upstreamModel;
    const server = upstream([(body) => Response.json({
      id: 'msg_fixture', type: 'message', model: body['model'], role: 'assistant', content: [{ type: 'text', text: 'hosted' }],
      stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 2 },
    })]);
    const router = new Router({ providers: [provider], fetch: server.fetch, credentials: { [deployment.credentialResolverRef.reference]: 'fixture-provider-key' } });
    const messages = [{ role: 'user' as const, content: 'hi' }];
    assert.equal((await router.chat.completions.create({ model, messages })).choices[0]?.message.content, 'hosted');
    assert.deepEqual((await router.messages.create({ model, messages })).content, [{ type: 'text', text: 'hosted' }]);
    assert.deepEqual((await router.messages.create({ model, messages, max_tokens: 8192 })).content, [{ type: 'text', text: 'hosted' }]);
    assert.deepEqual(server.sent.map(({ body }) => body['max_tokens']), [4096, 4096, 8192]);
    for (const request of server.sent) {
      assert.match(request.url, /\/v1\/messages$/u);
      assert.equal(request.headers.get('x-api-key'), 'fixture-provider-key');
      assert.equal(request.body['model'], upstreamModel);
    }
  });

  it('reports a reviewed cross-API omission and enforces strict fidelity before dispatch', async () => {
    const protocol = 'openai.chat-completions';
    const provider = providers.find((id) => protocolsFor(id).join() === protocol
      && providerHostedDegradations(deployments, templateFor(id, protocol), 'passthrough')
        .some((loss) => loss.clientDialectId === 'anthropic.messages' && loss.degradationId === 'drop-request-metadata'));
    assert.ok(provider, 'a Chat Completions API approves the Messages metadata omission');
    const { deployment } = templateFor(provider, protocol);
    const server = upstream([json('hosted')]);
    const router = new Router({ providers: [provider], fetch: server.fetch, credentials: { [deployment.credentialResolverRef.reference]: 'fixture-provider-key' } });
    const request = { model: 'fixture-messages-projection',
      max_tokens: 64, messages: [{ role: 'user' as const, content: 'hi' }], metadata: { user_id: 'fixture-user' } };
    const losses: string[] = [];
    await router.messages.create(request, { onFidelityDecision: ({ degradations }) => { losses.push(...degradations.map(({ code }) => code)); } });
    assert.equal(sent(server).body['metadata'], undefined);
    assert.ok(losses.some((code) => code.includes('metadata')));
    await assert.rejects(router.messages.create(request, { fidelity: 'strict' }));
    assert.equal(server.sent.length, 1);
  });

  it('continues a stored Responses turn through the same translated provider route', async () => {
    const { provider, key } = chatHostingProvider();
    const model = 'fixture-responses-unlisted';
    const server = upstream([json('first answer'), json('second answer')]);
    const router = new Router({ providers: [provider], fetch: server.fetch, credentials: { [key]: 'fixture-provider-key' } });
    const first = await router.responses.create({ model, input: 'first question', store: true });
    const second = await router.responses.create({ model, input: 'second question', previous_response_id: first.id });
    assert.equal(second.status, 'completed');
    assert.equal(server.sent.length, 2);
    const replayed = JSON.stringify(server.sent[1]!.body['messages']);
    assert.ok(replayed.includes('first question') && replayed.includes('first answer') && replayed.includes('second question'));
  });
});

describe('Router custom models', () => {

  it('pins a stored shared custom turn to the provider that served it after failover', async () => {
    const first = chatHostingProvider();
    const second = chatHostingProvider([first.provider]);
    const other = chatHostingProvider([first.provider, second.provider]);
    const server = upstream([() => Response.json({ error: { message: 'fixture rate limit' } }, { status: 429 }), json('backup')]);
    const model = 'team/shared-hosted';
    const chat = 'openai.chat-completions';
    const primary = { model, provider: first.provider, upstreamModel: 'fixture-primary', protocol: chat, price: { free: true } } as const;
    const backup = { model, provider: second.provider, upstreamModel: 'fixture-backup', protocol: chat } as const;
    const options = { fetch: server.fetch, credentials: { [first.key]: 'fixture-first', [second.key]: 'fixture-second' } };
    const router = new Router({ ...options, providers: [second.provider, first.provider], customModels: [primary, backup] });
    assert.deepEqual((await router.models.list()).filter(({ id }) => id === model).map(({ client_dialect_id }) => client_dialect_id).sort(),
      ['anthropic.messages', 'openai.chat-completions', 'openai.responses']);
    await assert.rejects(router.responses.create({ model, input: 'not on this provider' }, { providers: [other.provider] }),
      (error) => error instanceof ProviderNotServedError && error.providers.includes(first.provider) && error.providers.includes(second.provider));
    assert.equal(server.sent.length, 0);
    const opened = await router.responses.create({ model, input: 'first turn', store: true });
    assert.deepEqual(server.sent.map(({ body }) => body['model']), ['fixture-primary', 'fixture-backup']);
    await router.responses.create({ model, input: 'second turn', previous_response_id: opened.id },
      { providers: [other.provider, second.provider], providerOrder: [first.provider] });
    assert.deepEqual(server.sent.map(({ body }) => body['model']), ['fixture-primary', 'fixture-backup', 'fixture-backup']);

    const missing = upstream([() => Response.json({ error: { code: 'model_not_found', message: 'unknown model' } }, { status: 404 }), json('backup')]);
    const fallback = new Router({ ...options, fetch: missing.fetch, customModels: [primary, backup] });
    await fallback.responses.create({ model, input: 'retry on the other provider' });
    assert.deepEqual(missing.sent.map(({ body }) => body['model']), ['fixture-primary', 'fixture-backup']);

    const hidden = new Router({ ...options, customModels: [{ ...primary, listed: false }, { ...backup, listed: false }] });
    assert.ok(!(await hidden.models.list()).some(({ id }) => id === model));
    assert.throws(() => new Router({ ...options, customModels: [primary, { ...backup, listed: false }] }), ConfigurationError);
    assert.throws(() => new Router({ ...options, customModels: [primary, { ...backup, provider: first.provider }] }), ConfigurationError);
    assert.throws(() => new Router({ ...options, customModels: [primary, { ...LOCAL, model }] }), ConfigurationError);
    assert.throws(() => new Router({ ...options, customModels: [{ ...primary, price: { input: '0', output: '0' } }, backup] }), ConfigurationError);
  });

  it('answers Messages and Responses calls to a model from a Chat provider through that provider\'s Chat API', async () => {
    const { provider, key } = chatHostingProvider();
    const server = upstream([json('from messages'), json('from responses')]);
    const router = new Router({ fetch: server.fetch, credentials: { [key]: 'provider-key' },
      customModels: [{ model: 'team/hosted', provider, upstreamModel: 'unlisted-upstream-model', protocol: 'openai.chat-completions' }] });
    const message = await router.messages.create({ model: 'team/hosted', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] });
    assert.deepEqual(message.content, [{ type: 'text', text: 'from messages' }]);
    const response = await router.responses.create({ model: 'team/hosted', input: 'hi' });
    assert.match(JSON.stringify(response.output), /from responses/u);
    assert.equal(server.sent.length, 2);
    for (const request of server.sent) {
      assert.match(new URL(request.url).pathname, /chat\/completions$/u);
      assert.equal(request.body['model'], 'unlisted-upstream-model');
      assert.equal(request.authorization, 'Bearer provider-key');
    }
    // A server-URL model still answers only on its own API.
    const local = new Router({ fetch: server.fetch, credentials: {}, customModels: [LOCAL] });
    await assert.rejects(local.messages.create({ model: 'local-chat', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }));
    assert.equal(server.sent.length, 2);
  });

  it('refuses a provider-hosted custom model with a server address, a key, or a provider that cannot host one', () => {
    const { provider } = chatHostingProvider();
    const hosted = { model: 'team/hosted', provider, upstreamModel: 'unlisted-upstream-model', protocol: 'openai.chat-completions' } as const;
    assert.throws(() => new Router({ credentials: {}, customModels: [{ ...hosted, baseUrl: 'http://127.0.0.1:9' } as never] }), /omit baseUrl and apiKey/u);
    assert.throws(() => new Router({ credentials: {}, customModels: [{ ...hosted, apiKey: 'inline' } as never] }), /omit baseUrl and apiKey/u);
    assert.throws(() => new Router({ credentials: {}, customModels: [{ ...hosted, provider: 'no-such-provider' }] }), ConfigurationError);
  });

  it('uses reviewed account settings and authentication for a custom model on a signed or exchanged provider API', async () => {
    const deployments = COMPILED_PROVIDER_CONFIGURATION.deployments;
    const templates = [...new Set(deployments.map(({ providerId }) => providerId))].flatMap((providerId) =>
      providerHostedProtocols(deployments, providerId).map((protocol) => providerHostedTemplate(deployments, providerId, protocol)));
    const model = 'team/provider-account';
    const upstreamModel = 'unlisted/model:id';
    const settings = (deployment: (typeof deployments)[number]) => {
      const resolve = placeholderSlotResolver(deployment.slots, deployment.slotResolverRefs);
      return Object.fromEntries(Object.values(deployment.slotResolverRefs ?? {}).map((reference) => [reference.reference, resolve(reference)]));
    };
    const signing = templates.find(({ operation, protocol }) => protocol === 'openai.chat-completions' && resolveAuthProfile(operation).type === 'aws-sigv4');
    assert.ok(signing);
    const signer = resolveAuthProfile(signing.operation);
    assert.equal(signer.type, 'aws-sigv4');
    if (signer.type !== 'aws-sigv4') throw new Error('fixture requires a signing profile');
    const { providerId: signingProvider, credentialResolverRef: signingKey } = signing.deployment;
    const signed = upstream([json('signed')]);
    const signingRouter = new Router({ fetch: signed.fetch, credentials: { ...settings(signing.deployment),
      [signingKey.reference]: 'fixture-secret', [signer.accessKeyIdReference]: 'FIXTUREACCESS' },
    customModels: [{ model, provider: signingProvider, upstreamModel, protocol: signing.protocol }] });
    const prompt = { model, messages: [{ role: 'user' as const, content: 'hi' }] };
    assert.equal((await signingRouter.chat.completions.create(prompt)).choices[0]?.message.content, 'signed');
    assert.match(sent(signed).authorization ?? '', /^AWS4-HMAC-SHA256 Credential=FIXTUREACCESS\//u);
    assert.ok(sent(signed).authorization?.includes(`/${signer.service}/aws4_request`));
    assert.equal(sent(signed).body['model'], upstreamModel);

    const exchanges = templates.find(({ operation, protocol }) => protocol === 'google.generate-content' && resolveAuthProfile(operation).type === 'oauth2-jwt-bearer');
    assert.ok(exchanges);
    const profile = resolveAuthProfile(exchanges.operation);
    if (profile.type !== 'oauth2-jwt-bearer') throw new Error('fixture requires a token exchange profile');
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKey = String(pair.privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const { providerId: exchangeProvider, credentialResolverRef: exchangeKey } = exchanges.deployment;
    const exchangeURLs: string[] = [];
    const signature = 'c2lnbmVk';
    const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      exchangeURLs.push(request.url);
      if (request.url === profile.tokenEndpoint) {
        assert.ok(new URLSearchParams(await request.text()).has('assertion'));
        return Response.json({ access_token: 'fixture-exchanged-token', expires_in: 3600, token_type: 'Bearer' });
      }
      assert.equal(request.headers.get('authorization'), 'Bearer fixture-exchanged-token');
      assert.equal(request.headers.get('x-goog-api-key'), null);
      const body = await request.json() as Record<string, unknown>;
      assert.equal(body['model'], undefined);
      const followUp = exchangeURLs.length === 4;
      if (followUp) assert.ok(JSON.stringify(body).includes(`"thoughtSignature":"${signature}"`));
      const parts = exchangeURLs.length === 3
        ? [{ functionCall: { id: 'call_fixture', name: 'lookup', args: {} }, thoughtSignature: signature }]
        : [{ text: 'exchanged' }];
      return Response.json({ candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 } });
    }) as typeof fetch;
    const exchangingRouter = new Router({ fetch: fetchStub, credentials: { ...settings(exchanges.deployment),
      [exchangeKey.reference]: JSON.stringify({ type: 'service_account', private_key_id: 'fixture-key-id', private_key: privateKey, client_email: 'fixture-robot@fixture-project.iam.gserviceaccount.example' }) },
    customModels: [{ model, provider: exchangeProvider, upstreamModel, protocol: exchanges.protocol }] });
    let servedProvider: string | undefined;
    const native = await exchangingRouter.generateContent.create({ model, contents: [{ role: 'user', parts: [{ text: 'Hello.' }] }] },
      { onServed: (served) => { servedProvider = served.provider; } });
    assert.equal(servedProvider, exchangeProvider);
    const nativeReply = native.candidates?.[0]?.content?.parts?.[0];
    assert.ok(nativeReply !== undefined && 'text' in nativeReply);
    assert.equal(nativeReply.text, 'exchanged');

    const user = { role: 'user', content: 'Look it up.' } as const;
    const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }] as const;
    const called = await exchangingRouter.chat.completions.create({ model, messages: [user], tools });
    const call = called.choices[0]?.message.tool_calls?.[0];
    assert.ok(call);
    const generated = await exchangingRouter.chat.completions.create({ model, tools, messages: [user,
      { role: 'assistant', content: null, tool_calls: [call] }, { role: 'tool', tool_call_id: call.id, content: 'found' }] });
    assert.equal(generated.choices[0]?.message.content, 'exchanged');
    assert.equal(exchangeURLs[0], profile.tokenEndpoint);
    assert.match(exchangeURLs[1] ?? '', /\/projects\/[^/]+\/locations\/[^/]+\/publishers\/google\/models\/unlisted%2Fmodel%3Aid:generateContent$/u);
    assert.deepEqual(exchangeURLs.slice(2), [exchangeURLs[1], exchangeURLs[1]]);
  });




  it('names the invalid part of a provider response without its provider-controlled detail', async () => {
    // A synthetic secret in the provider's body, in an unknown field and in the content.
    const sentinel = 'sk-tokedex-sentinel-000000000000';
    const body = { ...completion(`answer ${sentinel}`), [sentinel]: sentinel,
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 9 } };
    const server = upstream([() => Response.json(body)]);
    const router = new Router({ fetch: server.fetch, credentials: {}, customModels: [LOCAL] });
    const error = await router.chat.completions.create({ model: 'local-chat', messages: [{ role: 'user', content: 'hi' }] })
      .then(() => undefined, (caught: unknown) => caught);
    assert.ok(error instanceof Error);
    assert.match(error.message, /malformed canonical response \(usage\)/u);
    assert.ok(!`${error.message} ${JSON.stringify(error)} ${String(error.stack)}`.includes(sentinel));
  });

  it('removes a short custom-model key wherever a provider error field or header is exactly that key', async () => {
    const key = 'abc123';
    const server = upstream([() => new Response(
      JSON.stringify({ error: { message: 'rejected', code: key, type: key } }),
      { status: 401, headers: { 'content-type': 'application/json', 'x-request-id': key } },
    )]);
    const router = new Router({ fetch: server.fetch, credentials: {}, customModels: [{ ...LOCAL, apiKey: () => key }] });
    const error = await router.chat.completions.create({ model: 'local-chat', messages: [{ role: 'user', content: 'hi' }] })
      .then(() => undefined, (caught: unknown) => caught);
    assert.equal(sent(server).authorization, `Bearer ${key}`);
    assert.ok(error instanceof Error);
    const views = [error.message, JSON.stringify(error), String(error.stack), JSON.stringify((error as { data?: unknown }).data)];
    for (const view of views) assert.equal(view.includes(key), false, view);
  });

  it('sends no Authorization header for a server that takes no key', async () => {
    const server = upstream([json('hello')]);
    const router = new Router({ fetch: server.fetch, credentials: {}, customModels: [LOCAL] });
    await router.chat.completions.create({ model: 'local-chat', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(sent(server).authorization, null);
  });


  it('keeps incomplete provider usage absent through Responses calls', async () => {
    for (const usage of [{}, { prompt_tokens: 3 }, { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }]) {
      for (const streamed of [false, true]) {
        const server = upstream([() => streamed
          ? new Response(chunks(['hello'], 'fixture-upstream', usage), { headers: { 'content-type': 'text/event-stream' } })
          : Response.json({ ...completion('hello'), usage })]);
        const served = canonicalResponsesModel();
        assert.ok(served, 'a Responses route dispatched through Chat');
        const router = new Router({ fetch: server.fetch, credentials: { [served.credential]: 'fixture-key' } });
        let response: ResponseObject;
        if (streamed) {
          const events = await collect(router.responses.stream({ model: served.model, input: 'hi' }));
          const terminal = events.findLast((event) => event.type === 'response.completed');
          assert.ok(terminal !== undefined && 'response' in terminal);
          response = terminal.response as ResponseObject;
        } else response = await router.responses.create({ model: served.model, input: 'hi' });
        assert.equal(response.status, 'completed');
        assert.deepEqual(response.usage, 'completion_tokens' in usage ? { input_tokens: 0, output_tokens: 0, total_tokens: 0, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } : undefined);
      }
    }
  });

  it('drives a run on the model each call names, and refuses structured output it cannot admit', async () => {
    const server = upstream([json('done')]);
    const router = new Router({ fetch: server.fetch, credentials: {}, customModels: [LOCAL] });
    const result = await runTools(router, 'go', { model: 'local-chat', tools: [] });
    assert.equal(result.terminationReason, 'completed');
    assert.equal(sent(server).body['model'], 'fixture-upstream');
    // A Chat-only model cannot serve responses.parse, even though it just served the run.
    await assert.rejects(router.responses.parse({
      input: 'question', model: 'local-chat', textFormat: z.object({ answer: z.string() }),
    }), (error) => error instanceof GatewayError && error.kind === 'NotFound');
    assert.equal(server.sent.length, 1);
  });

  it('runs a helper tool on a provider with no strict mode, though its schema fits one', async () => {
    const lookup = tool({ name: 'lookup', description: 'Look up a key.', parameters: z.object({ key: z.string() }), execute: () => 'found' });
    assert.equal(lookup.strictCompatible, true);
    for (const fidelity of ['strict', 'best_effort'] as const) for (const clientDialectId of ['openai.chat-completions', 'openai.responses', 'google.generate-content'] as const) {
      const server = upstream([() => Response.json({ candidates: [{ content: { role: 'model', parts: [{ text: 'done' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 } })]);
      const router = new Router({ fetch: server.fetch, credentials: () => 'fixture-key', customModels: [{ model: 'team/hosted', upstreamModel: 'fixture-upstream', provider: 'google' }] });
      const { finalResponse } = await runTools(router, 'go', { model: 'team/hosted', tools: [lookup], clientDialectId }, { fidelity });
      assert.equal(finalResponse.text, 'done');
      assert.deepEqual(finalResponse.fidelity?.degradations, []);
      assert.ok(finalResponse.fidelity?.issues?.some((issue) => issue.path === '$.strictTools' && issue.fidelity === 'native'), `${clientDialectId} ${fidelity}`);
      assert.ok(!JSON.stringify(sent(server).body).includes('strict'));
    }
  });

  it('lists catalogue and listed custom models, never unlisted ones', async () => {
    // Every catalogue credential is set, so every listed catalogue model can serve.
    const router = new Router({ credentials: () => 'fixture-key', customModels: [LOCAL, { model: 'hidden-chat', baseUrl: 'http://127.0.0.1:9', protocol: 'openai.chat-completions', listed: false }] });
    const rows = await router.models.list();
    const models = rows.map((row) => row.id);
    assert.equal(rows.find((row) => row.id === LOCAL.model)?.trust, 'unreviewed');
    assert.ok(models.includes('local-chat'));
    assert.ok(!models.includes('hidden-chat'));
    const catalogue = COMPILED_PROVIDER_CONFIGURATION.deploymentGroups.find((group) => group.enabled && group.discovery.listed);
    assert.ok(catalogue === undefined || models.includes(catalogue.publicModelId));
  });

  it('refuses a custom model that would shadow the catalogue or another declaration', () => {
    const catalogued = COMPILED_PROVIDER_CONFIGURATION.deploymentGroups[0]!.publicModelId;
    assert.throws(() => new Router({ customModels: [{ ...LOCAL, model: catalogued }] }), ConfigurationError);
    assert.throws(() => new Router({ customModels: [{ ...LOCAL, model: 'aa/local' }] }), ConfigurationError);
    assert.throws(() => new Router({ customModels: [LOCAL, LOCAL] }), ConfigurationError);
    assert.throws(() => new Router({ customModels: [{ ...LOCAL, baseUrl: 'file:///tmp/model' }] }), ConfigurationError);
  });
});

// A ModelGroup whose Chat candidates each dispatch over Chat Completions to a
// distinct upstream model, on environment credentials. Chosen by those
// properties, not by name.
function chatModelGroup(authority: CompiledProviderConfiguration) {
  const deployments = new Map(authority.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const groups = new Map(authority.deploymentGroups.map((group) => [group.groupId, group]));
  for (const modelGroup of authority.modelGroups ?? []) {
    if (!modelGroup.enabled) continue;
    const chat = modelGroup.clientDialects.find((dialect) => dialect.clientDialectId === 'openai.chat-completions');
    if (chat === undefined || chat.candidates.length < 2) continue;
    const served = chat.candidates.map((candidate) => {
      const group = groups.get(candidate.groupId);
      return group?.enabled === true && group.deploymentIds.length === 1 ? deployments.get(group.deploymentIds[0]!) : undefined;
    });
    if (served.some((deployment) => deployment === undefined || deployment.credentialResolverRef.kind !== 'environment'
      || Object.keys(deployment.slotResolverRefs ?? {}).length > 0
      || !deployment.operations.every((operation) => operation.providerDialectId === 'openai.chat-completions'))) continue;
    const upstreams = served.map((deployment) => deployment!.upstreamModelId);
    if (new Set(upstreams).size !== upstreams.length) continue;
    return {
      authority,
      model: modelGroup.publicModelId,
      credentials: Object.fromEntries(served.map((deployment) => [deployment!.credentialResolverRef.reference, 'fixture-key'])),
    };
  }
  return undefined;
}

// The bundled authoring with one added ordered ModelGroup, whose members are
// the bundled ModelGroup members whose Chat Group dispatches as above.
function withChatModelGroup(): CompiledProviderConfiguration {
  const authoring = getInstalledAuthoring();
  const { revision: _revision, contentDigest: _digest, ...tenant } = authoring.tenantConfiguration;
  const deployments = new Map(COMPILED_PROVIDER_CONFIGURATION.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const groups = new Map(COMPILED_PROVIDER_CONFIGURATION.deploymentGroups.map((group) => [group.groupId, group]));
  const chatDispatch = (groupId: string | undefined) => {
    const group = groupId === undefined ? undefined : groups.get(groupId);
    const deployment = group?.enabled === true && group.deploymentIds.length === 1 ? deployments.get(group.deploymentIds[0]!) : undefined;
    return deployment !== undefined && deployment.credentialResolverRef.kind === 'environment'
      && Object.keys(deployment.slotResolverRefs ?? {}).length === 0
      && deployment.operations.every((operation) => operation.providerDialectId === 'openai.chat-completions');
  };
  const source = getInstalledRouterPlan().modelGroups.find((modelGroup) => modelGroup.models.filter((member) =>
    chatDispatch(member.deploymentGroups.find((entry) => entry.clientDialectId === 'openai.chat-completions')?.groupId)).length >= 2);
  assert.ok(source, 'no bundled ModelGroup has two members that dispatch over Chat Completions');
  const strategy = authoring.modelGroupStrategyRegistry.strategies.find((entry) => entry.id === 'model-group.ordered.v1');
  assert.ok(strategy, 'the reviewed ordered strategy is installed');
  const { modelGroupStrategy: _strategy, strategySource: _source, clientDialects: _dialects, ...authored } = source;
  const models = source.models
    .filter((member) => chatDispatch(member.deploymentGroups.find((entry) => entry.clientDialectId === 'openai.chat-completions')?.groupId))
    .map(({ rankingVariantId: _variant, ...member }) => member);
  return compileProviderConfiguration({
    catalogue: authoring.catalogue,
    tenantConfiguration: sealArtifact('tenant-configuration.v1', {
      ...tenant,
      modelGroups: [...(tenant.modelGroups ?? []), {
        ...authored, modelGroupId: 'fixture-chat-router', publicModelId: 'fixture/chat-router', discovery: { listed: false },
        strategyRef: { modelGroupStrategyId: strategy.id, modelGroupStrategyVersion: strategy.version },
        maxRequestNativeAttempts: models.length, models,
      }],
    }),
    adapterRegistry: authoring.adapterRegistry,
    behaviorContractRegistry: authoring.behaviorContractRegistry,
    projectionContractRegistry: authoring.projectionContractRegistry,
    routingStrategyRegistry: authoring.routingStrategyRegistry,
    modelGroupStrategyRegistry: authoring.modelGroupStrategyRegistry,
    modelMetadata: authoring.modelMetadata,
  });
}

describe('Router', () => {
  it('rejects explicit reserved addresses in both row types and serves a nonreserved ModelGroup', async () => {
    const served = chatModelGroup(COMPILED_PROVIDER_CONFIGURATION) ?? chatModelGroup(withChatModelGroup());
    assert.ok(served, 'a ModelGroup with distinct Chat Completions candidates');
    const { revision: _revision, contentDigest: _digest, ...body } = served.authority;
    const models: string[] = [];
    const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const model = String((JSON.parse(await request.text()) as Record<string, unknown>)['model']);
      models.push(model);
      return Response.json({
        id: 'chatcmpl_fixture', object: 'chat.completion', created: 1, model,
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
      });
    }) as typeof fetch;
    const options = { fetch: fetchStub, credentials: served.credentials };
    for (const field of ['deploymentGroups', 'modelGroups'] as const) {
      const rows = body[field]!;
      const authority = sealArtifact(body.schemaVersion, {
        ...body, [field]: [{ ...rows[0]!, publicModelId: 'aa/explicit-probe' }, ...rows.slice(1)],
      });
      assert.throws(() => new Router({ ...options, authority }), { name: ConfigurationError.name, message: /reserved router address/i });
      const passthroughAddress = sealArtifact(body.schemaVersion, {
        ...body, [field]: [{ ...rows[0]!, publicModelId: 'passthrough/fixture/upstream', discovery: { listed: false } }, ...rows.slice(1)],
      });
      assert.doesNotThrow(() => new Router({ ...options, authority: passthroughAddress }));
    }
    assert.equal(models.length, 0);
    const router = new Router({ ...options, authority: served.authority });
    assert.equal((await router.chat.completions.create({ model: served.model, messages: [{ role: 'user', content: 'hi' }] })).choices[0]?.message.content, 'ok');
    assert.equal(models.length, 1);
  });


  it('requires an owner, and the lease store, with a shared continuation store', () => {
    const store = createInMemoryResponseContinuationStore();
    const leaseStore = createInMemoryContinuationLeaseStore();
    assert.throws(() => new Router({ continuation: { store, leaseStore } }), ConfigurationError);
    assert.throws(() => new Router({ continuation: { store, ownerKey: 'owner' } }), ConfigurationError);
    assert.throws(() => new Router({ continuation: { leaseStore } }), ConfigurationError);
    // The owner cannot be blank.
    assert.throws(() => new Router({ continuation: { store, leaseStore, ownerKey: ' ' } }), ConfigurationError);
  });
});

// A catalogue Responses model whose one deployment speaks Chat Completions and
// keeps canonical history, chosen by those properties rather than by name.
function canonicalResponsesModel(capability?: string) {
  const deployments = new Map(COMPILED_PROVIDER_CONFIGURATION.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  for (const group of COMPILED_PROVIDER_CONFIGURATION.deploymentGroups) {
    const deployment = group.deploymentIds.length === 1 ? deployments.get(group.deploymentIds[0]!) : undefined;
    if (
      group.enabled && group.clientDialectId === 'openai.responses' && group.continuationPolicyId === 'canonical-history'
      && deployment !== undefined && deployment.operations.every((operation) => operation.providerDialectId === 'openai.chat-completions')
      && deployment.credentialResolverRef.kind === 'environment'
      && (capability === undefined || group.capabilities.includes(capability))
    ) return { model: group.publicModelId, credential: deployment.credentialResolverRef.reference };
  }
  return undefined;
}

// A catalogue model whose every Group dispatches over Anthropic Messages, on
// environment credentials, chosen by those properties rather than by name.
function anthropicMessagesModel(): LifecycleModel | undefined {
  const deployments = new Map(COMPILED_PROVIDER_CONFIGURATION.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const enabled = COMPILED_PROVIDER_CONFIGURATION.deploymentGroups.filter((group) => group.enabled);
  for (const model of new Set(enabled.map((group) => group.publicModelId))) {
    const served = enabled.filter((group) => group.publicModelId === model).flatMap((group) => group.deploymentIds.map((id) => deployments.get(id)));
    if (served.every((deployment) => deployment !== undefined && deployment.credentialResolverRef.kind === 'environment'
      && Object.keys(deployment.slotResolverRefs ?? {}).length === 0
      && deployment.operations.every((operation) => operation.providerDialectId === 'anthropic.messages'))) {
      return { model, credentials: [...new Set(served.map((deployment) => deployment!.credentialResolverRef.reference))] };
    }
  }
  return undefined;
}

// The shipped routers admitted as the SDK installs them. Routers rank different
// members, so a test picks its router and member from these rankings.
function installedRouters() {
  const artifact = JSON.parse(readFileSync(new URL('../generated/router-authority.v1.json',
    import.meta.resolve('@tokedex/provider-runtime-assets/installed-runtime')), 'utf8')) as InstalledRouterAuthority & { readonly contentDigest: string };
  const composition = getInstalledComposition();
  Object.values(composition).forEach(Object.freeze);
  const base = admitCompiledGroups(COMPILED_PROVIDER_CONFIGURATION, composition);
  const { plan, resolutions } = admitInstalledRouters(base, artifact.facts.revisionInputs.catalogueRevision, artifact, artifact.contentDigest);
  const ranked = (modelGroupId: string) => resolutions.flatMap((entry) => entry.id === modelGroupId && entry.state === 'resolved' ? entry.rankings : [])
    .find((entry) => entry.id === 'openai.responses')?.ranking.order ?? [];
  return { artifact, base, plan, resolutions, ranked };
}

describe('Router catalogue serving', () => {
  const served = canonicalResponsesModel();
  it('refuses an owned detached tool turn after a definition-only change without dispatch or fallback', async () => {
    const { artifact, base, plan: original, ranked } = installedRouters();
    const router = original.modelGroups.find((row) => row.clientDialects.some((dialect) => dialect.clientDialectId === 'openai.responses'))!;
    const changedAsset = { ...artifact, definitions: artifact.definitions.map((definition) => definition.modelGroupId !== router.modelGroupId ? definition
      : { ...definition, discovery: { ...definition.discovery, listed: !definition.discovery.listed } }) };
    const changed = admitInstalledRouters(base, artifact.facts.revisionInputs.catalogueRevision, changedAsset,
      contentDigest('fixture-router-authority.v1', changedAsset as unknown as JsonValue)).plan;
    assert.equal(changed.input, original.input);
    const address = { tenantId: original.input.tenantId, clientDialectId: 'openai.responses', publicModelId: router.publicModelId } as const;
    const ids = new Set(router.clientDialects.find((entry) => entry.clientDialectId === address.clientDialectId)!.candidates
      .filter((entry) => ranked(router.modelGroupId).includes(entry.modelId)).map((entry) => entry.groupId));
    const deployments = new Map(original.input.deployments.map((entry) => [entry.deploymentId, entry]));
    const group = original.input.deploymentGroups.find((entry) => ids.has(entry.groupId) && entry.capabilities.includes('tools.function-roundtrip') &&
      deployments.get(entry.deploymentIds[0]!)?.operations.some((operation) => operation.nativeOperationId === singleWireOperation(entry).nativeOperationId && operation.providerDialectId === 'openai.chat-completions'));
    assert.ok(group);
    const continuationStore = createInMemoryContinuationLeaseStore();
    const server = upstream([() => Response.json({ ...completion(''), choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
      tool_calls: [{ id: 'call_fixture', type: 'function', function: { name: 'lookup', arguments: '{}' } }] } }] }), json('done')]);
    const authorizers = createRequestAuthorizerRegistry({ kinds: ['static-header'] });
    const build = (plan: typeof original) => createEngine({ mode: 'compiled', compiled: { input: plan.input, composition: plan.createComposition(), ports: {
      fetchImpl: server.fetch, continuationStore, authentication: {
        isReady: ({ deployment }) => deployment.deploymentId === group.deploymentIds[0],
        resolve: ({ tenantId, deployment }, operation) => authorizers.authorizer(resolveAuthProfile(operation), {
          tenantId, providerTenantId: deployment.providerTenantId, reference: 'fixture',
        }, { candidateId: 'fixture', read: () => 'synthetic-provider' }),
      },
    } } });
    const context = { ownerKey: 'fixture-owner' };
    const tools = [{ type: 'function' as const, name: 'lookup', parameters: { type: 'object' } }];
    const first = await build(original).respond(address, { model: router.publicModelId, input: 'Use lookup', tools }, context);
    const output = first.responses[0]!.output;
    const call = output.find((item) => item.type === 'function_call');
    assert.ok(call);
    const request = { model: router.publicModelId, tools, input: [{ type: 'message' as const, role: 'user' as const, content: 'Use lookup' },
      ...output, { type: 'function_call_output' as const, callId: call.callId, output: 'result' }] };
    await assert.rejects(build(changed).respond(address, request, context), /detached router continuation authority changed/);
    assert.equal(server.sent.length, 1);
    await build(original).respond(address, request, context);
    assert.equal(server.sent.length, 2);
  });

  it('refuses a stored installed-router turn from a different configuration revision before dispatch', async () => {
    const store = createInMemoryResponseContinuationStore();
    const server = upstream([json('first answer'), json('same-revision answer')]);
    const leaseStore = createInMemoryContinuationLeaseStore();
    let stale = false;
    const router = new Router({ fetch: server.fetch, credentials: () => 'synthetic-provider', continuation: {
      leaseStore, ownerKey: 'same-owner', store: { ...store, get: async (...args: Parameters<typeof store.get>) => {
        const record = await store.get(...args);
        if (!stale || record === undefined) return record;
        const configurationRevision = `sha256:${'1'.repeat(64)}`;
        return { ...record,
          ...(record.compiledCanonicalHistory === undefined ? {} : { compiledCanonicalHistory: { ...record.compiledCanonicalHistory, configurationRevision } }),
          ...(record.compiledNativeHandle === undefined ? {} : { compiledNativeHandle: { ...record.compiledNativeHandle, configurationRevision } }),
        };
      } },
    } });
    // The fixture upstream answers in OpenAI's wire shape, so pick a router whose leading member dispatches to OpenAI's API.
    const { plan, resolutions, ranked } = installedRouters();
    const deployments = new Map(plan.input.deployments.map((entry) => [entry.deploymentId, entry]));
    const groups = new Map(plan.input.deploymentGroups.map((entry) => [entry.groupId, entry]));
    const model = resolutions.find((entry) => {
      if (entry.state !== 'resolved') return false;
      const lead = entry.row.clientDialects.find((dialect) => dialect.clientDialectId === 'openai.responses')?.candidates
        .find((candidate) => candidate.modelId === ranked(entry.id)[0]);
      return lead !== undefined && groups.get(lead.groupId)?.deploymentIds.every((id) => deployments.get(id)?.operations
        .every((operation) => operation.providerDialectId.startsWith('openai.'))) === true;
    })?.address;
    assert.ok(model && (await router.models.list()).some((entry) => entry.id === model && entry.client_dialect_id === 'openai.responses'));
    const first = await router.responses.create({ model, input: 'first turn', store: true });
    const before = server.sent.length;
    stale = true;
    await assert.rejects(router.responses.create({ model, input: 'follow up', previous_response_id: first.id }),
      (error: unknown) => error instanceof GatewayError && error.kind === 'PreviousResponseNotFound'
        && error.message === 'previousResponseId is missing, expired, or belongs to another owner or model');
    assert.equal(server.sent.length, before);
    stale = false;
    await router.responses.create({ model, input: 'follow up', previous_response_id: first.id });
    assert.equal(server.sent.length, before + 1);
  });


  it('reads credentials only for the addressed route, even when custom models are installed', async () => {
    assert.ok(served, 'a Responses route with one credential');
    const server = upstream([json('hello')]);
    const reads = new Set<string>();
    const router = new Router({
      customModels: [LOCAL],
      credentials: (name) => {
        reads.add(name);
        if (name !== served.credential) throw new Error('unrelated credential requested');
        return 'fixture-key';
      },
      fetch: server.fetch,
    });
    assert.equal(reads.size, 0);
    await router.responses.create({ model: served.model, input: 'hi' });
    assert.deepEqual([...reads], [served.credential]);
    assert.equal(sent(server).authorization, 'Bearer fixture-key');
  });

  // The continuation carries a tool call, so the model must admit the function round trip.

});

// Two overlapping calls carry one sensitive reference, each with its own
// resolver. A Router that looked the reference up across its active calls, or
// kept one call's resolver for another, would send one call's value on the
// other's request.
describe('Router per-call secrets', () => {
  const tags = ['call-a', 'call-b'] as const;
  type Tag = (typeof tags)[number];

  /** The model these cases need; a catalogue without one fails each case by name. */
  function servedModel(): LifecycleModel {
    const model = anthropicMessagesModel();
    assert.ok(model !== undefined, 'no catalogue model whose every Group dispatches over Anthropic Messages on environment credentials, so per-call secret isolation through the Router is untested');
    return model;
  }

  /** Resolves once `parties` callers have arrived. */
  function barrier(parties: number): () => Promise<void> {
    let arrived = 0;
    let open!: () => void;
    const opened = new Promise<void>((resolve) => { open = resolve; });
    return () => {
      arrived += 1;
      if (arrived === parties) open();
      return opened;
    };
  }

  /** An Anthropic Messages upstream that answers neither call until both are dispatched. */
  function overlapping() {
    const bodies = new Map<Tag, Record<string, unknown>>();
    const dispatched = barrier(tags.length);
    const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const body = JSON.parse(await request.text()) as Record<string, unknown>;
      // A request names its call in its messages, never through its secret.
      const tag = tags.find((candidate) => JSON.stringify(body['messages']).includes(candidate));
      assert.ok(tag !== undefined && !bodies.has(tag), 'one request per call');
      bodies.set(tag, body);
      await dispatched();
      const message = { id: `msg_${tag}`, type: 'message', role: 'assistant', model: String(body['model']), content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } };
      if (body['stream'] !== true) return Response.json({ ...message, content: [{ type: 'text', text: tag }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
      return new Response([
        { type: 'message_start', message },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: tag } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;
    return { fetch: fetchStub, bodies };
  }

  const request = (model: LifecycleModel, tag: Tag) => ({
    model: model.model,
    messages: [{ role: 'user' as const, content: tag }],
    max_tokens: 64,
    mcp_servers: [{ type: 'url' as const, name: 'fixture', url: 'https://mcp.example.test/sse', authorization_token: `fixture-secret-${tag}` }],
  });

  async function overlapped(model: LifecycleModel, call: (router: Router, input: ReturnType<typeof request>) => Promise<void>, sent: (server: ReturnType<typeof overlapping>, tag: Tag) => unknown) {
    const server = overlapping();
    const router = new Router({ fetch: server.fetch, credentials: lifecycleCredentials(model) });
    await Promise.all(tags.map((tag) => call(router, request(model, tag))));
    assert.deepEqual(tags.map((tag) => sent(server, tag)), tags.map((tag) => `fixture-secret-${tag}`));
    return server;
  }

  it('isolates credentials in overlapping Messages calls', async () => {
    await overlapped(servedModel(), async (router, input) => {
      assert.equal((await router.messages.create(input)).stop_reason, 'end_turn');
    }, (server, tag) => (server.bodies.get(tag)!['mcp_servers'] as readonly Record<string, unknown>[])[0]!['authorization_token']);
  });


});

// The same scenarios run on the installed SDK tarball in package-artifact.test.ts.
// Each shared lifecycle scenario is registered under its literal name: every
// one builds a Router on the bundled authority, and the shipped-catalogue
// guard names the cases allowed to by their text.
const registeredLifecycle: string[] = [];
function lifecycleCase<Stores extends LifecycleStores>(name: LifecycleScenarioName, host: LifecycleHost<Stores>, fixtures: LifecycleFixtures): void {
  const scenario = LIFECYCLE_SCENARIOS.find((candidate) => candidate.name === name)!;
  const model = fixtures[scenario.fixture];
  registeredLifecycle.push(name);
  it.skipIf(model === undefined ? `no ${scenario.fixture} model in this catalogue` : false)(name, () => scenario.run(host, model!));
}

// The SDK's own scenarios, registered the same way.
const registeredSdk: string[] = [];
function sdkCase(name: SdkScenarioName, runtime: ScenarioRuntime, fixtures: LifecycleFixtures): void {
  const scenario = SDK_SCENARIOS.find((candidate) => candidate.name === name)!;
  const model = fixtures[scenario.fixture];
  registeredSdk.push(name);
  it.skipIf(model === undefined ? `no ${scenario.fixture} model in this catalogue` : false)(name, () => scenario.run(runtime, model!));
}

// The stream lifecycle scenarios every compiled host passes, and the SDK's
// own; package-artifact.test.ts runs both on the installed SDK tarball.
describe('Router stream lifecycle', () => {
  const fixtures = lifecycleFixtures(COMPILED_PROVIDER_CONFIGURATION);
  const runtime: ScenarioRuntime = {
    Router, streamTools,
    createResponseStore: () => createInMemoryResponseContinuationStore(),
    createLeaseStore: () => createInMemoryContinuationLeaseStore(),
  };
  const host = sdkLifecycleHost(runtime);
  lifecycleCase('streams text before late encrypted reasoning reaches its terminal', sdkProjectionLifecycleHost(runtime, 'completed'), fixtures);
  lifecycleCase('ends late encrypted reasoning with one provider failure', sdkProjectionLifecycleHost(runtime, 'failed'), fixtures);
  lifecycleCase('ends late encrypted reasoning with one premature EOF error', sdkProjectionLifecycleHost(runtime, 'eof'), fixtures);
  lifecycleCase('falls back to another deployment before any output is visible', host, fixtures);
  lifecycleCase('keeps the deployment once output is visible, ending with one error', host, fixtures);
  lifecycleCase('ends a committed in-band provider error with exactly one error', host, fixtures);
  lifecycleCase('releases the reservation and the upstream body when the caller stops early', host, fixtures);
  lifecycleCase('releases a cancelled stored stream without publishing completion', host, fixtures);
  lifecycleCase('stores a native turn before its terminal event and resumes it on another instance', host, fixtures);
  lifecycleCase('stores a canonical turn before its terminal event and resumes it on another instance', host, fixtures);

  it('registers every shared lifecycle scenario', () => {
    assert.deepEqual([...registeredLifecycle].sort(), LIFECYCLE_SCENARIOS.map((scenario) => scenario.name).sort());
  });

  sdkCase('returns a public run while its first model chunk is pending', runtime, fixtures);
  sdkCase('a tool run falls back after a role-only frame its helper never sees', runtime, fixtures);
  sdkCase('commits a typed Chat stream on the reasoning its caller sees', runtime, fixtures);
  sdkCase('releases a stored turn reservation as soon as a run stream returns', runtime, fixtures);

  it('registers every SDK scenario', () => {
    assert.deepEqual([...registeredSdk].sort(), SDK_SCENARIOS.map((scenario) => scenario.name).sort());
  });
});

function sent(server: { readonly sent: readonly Sent[] }): Sent {
  assert.equal(server.sent.length, 1);
  return server.sent[0]!;
}
