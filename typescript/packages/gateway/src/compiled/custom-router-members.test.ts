import assert from 'node:assert/strict';
import type { LookupAddress } from 'node:dns';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'vitest';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { mintVirtualKey } from '../auth/virtual-key-verifier.js';
import type { StoreState } from '../config/store-state.js';
import { createInMemoryContinuationLeaseStore, type ContinuationLeaseStore } from '@tokedex/core/ir';
import { staticRequestAuthorizer } from '@tokedex/core/provider-utils';
import { installedProviderHostedTemplate, providerHostedProtocols, providerHostedTemplate } from '@tokedex/custom-models';
import { getAdapterRegistrySnapshot, getBehaviorContractRegistrySnapshot, getProjectionContractRegistrySnapshot, getRoutingStrategyRegistrySnapshot } from '@tokedex/provider-runtime-assets/compiled-authority';
import { getInstalledRuntime } from '@tokedex/provider-runtime-assets/installed-runtime';
import { resolveAuthProfile } from '@tokedex/provider-runtime-assets/trusted-composition';
import { testEnv } from '../test-env.fixtures.js';
import { createAdminAddressManager, type AdminAddressChange } from './admin-addresses.js';
import { compactAdminAuthority } from './admin-authoring.fixtures.js';
import { narrowAdminModelGroup } from './admin-configuration.js';
import { createAdminCustomModelManager } from './admin-custom-models.js';
import { initializeAdminState, resolveAdminState } from './admin-lifecycle.js';
import { createCompiledGatewayApp } from './app.js';
import { TRUST_HEADER } from './app/response-headers.js';
import { compileStoredAuthoring } from './authoring.js';
import { createCompiledGatewayDepsFromStore } from './from-store.js';
import { narrowOperatorDeclarations } from './operator/declarations.js';
import { finishOperatorQualification, operatorDeclarationRevision, startOperatorQualification } from './operator/qualification-state.js';
import { createOperatorServing } from './operator/serving.js';
import { compiledOpenAiChatBinding, compiledResponsesBinding } from './standard-bindings.js';

const ENV = testEnv({ OPENAI_API_KEY: 'router-openai-placeholder', ANTHROPIC_API_KEY: 'router-anthropic-placeholder', TOKEDEX_OBSERVABILITY: '0' });
const MASTER = 'router-master';
const CHAT = 'openai.chat-completions';
const RESPONSES = 'openai.responses';
const CATALOGUE_CHAT = 'openai-fixture-openai-chat-none-tools-chat';
const CATALOGUE_RESPONSES = 'openai-fixture-openai-chat-none-tools-responses';
const CUSTOM = 'team-custom';
const CUSTOM_UPSTREAM = 'invented-custom-upstream';
const ROUTER = 'team-router';
const ORDERED = { modelGroupStrategyId: 'model-group.ordered.v1', modelGroupStrategyVersion: '2.0.0' };
const PRICE = { modelGroupStrategyId: 'model-group.cost.v1', modelGroupStrategyVersion: '2.0.0' };
const POLICY = { allowPrivateNetworkOrigins: true };
const installed = compactAdminAuthority([CATALOGUE_CHAT, CATALOGUE_RESPONSES], ['aa-fast']);
const addresses = createAdminAddressManager(installed);
const customModels = createAdminCustomModelManager(installed, { policy: POLICY, reservedCredentialNames: new Set() });

const toLoopback = (_hostname: string, _options: unknown, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => {
  callback(null, [{ address: '127.0.0.1', family: 4 }]);
};

/** The custom model's upstream, on loopback; it answers 503 while `failing` is set. */
async function customUpstream() {
  const seen: string[] = [];
  const efforts: (string | undefined)[] = [];
  // `toolCall` answers the next turn with a tool call instead of text.
  const control = { failing: false, toolCall: false };
  const server = createServer((request, response) => {
    let text = '';
    request.on('data', (chunk: Buffer) => { text += chunk.toString('utf8'); });
    request.on('end', () => {
      const body = JSON.parse(text) as { model: string; stream?: boolean; reasoning_effort?: string };
      seen.push(body.model);
      efforts.push(body.reasoning_effort);
      response.setHeader('content-type', 'application/json');
      if (control.failing) {
        response.statusCode = 503;
        response.end(JSON.stringify({ error: { message: 'unavailable', type: 'server_error' } }));
        return;
      }
      if (body.stream === true) {
        response.setHeader('content-type', 'text/event-stream');
        const chunk = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({ id: 'chatcmpl-custom', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        response.end(`${chunk({ role: 'assistant', content: 'from custom' }, null)}${chunk({}, 'stop')}data: ${JSON.stringify({ id: 'chatcmpl-custom', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })}\n\ndata: [DONE]\n\n`);
        return;
      }
      if (control.toolCall) {
        control.toolCall = false;
        response.end(JSON.stringify({
          id: 'chatcmpl-custom-tool', object: 'chat.completion', created: 1, model: body.model,
          choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_custom', type: 'function', function: { name: 'lookup', arguments: '{"city":"Paris"}' } }] } }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        }));
        return;
      }
      response.end(JSON.stringify({
        id: 'chatcmpl-custom', object: 'chat.completion', created: 1, model: body.model,
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'from custom' } }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { seen, efforts, control, port: (server.address() as AddressInfo).port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** The catalogue member's upstream; it answers 503 while `failing` is set. */
function catalogueUpstream() {
  const seen: string[] = [];
  const control = { failing: false };
  const fetchImpl: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    seen.push(body.model);
    if (control.failing) return Response.json({ error: { message: 'unavailable', type: 'server_error' } }, { status: 503 });
    return Response.json({
      id: 'chatcmpl-catalogue', object: 'chat.completion', created: 1, model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'from catalogue' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    });
  };
  return { seen, control, fetchImpl };
}

function declaration(port: number, qualified = true) {
  const pending = { publicModelId: CUSTOM, protocol: CHAT, baseUrl: `http://custom.test:${port}`, upstreamModelId: CUSTOM_UPSTREAM, listed: true, price: { input: '1', output: '2' } } as const;
  if (!qualified) return { ...pending, qualification: { status: 'pending' as const } };
  const claim = startOperatorQualification(pending, { revision: operatorDeclarationRevision(pending), credentialBinding: 'none', runId: '00000000-0000-0000-0000-000000000001', capNanoUsd: 1_000_000 });
  return finishOperatorQualification(claim, { runId: claim.qualification!.runId!, credentialBinding: 'none', completedAt: 1 });
}

function router(members: readonly unknown[], strategy: unknown = ORDERED, extra: Record<string, unknown> = {}) {
  return { strategy: { reviewed: strategy }, members, maxRequestNativeAttempts: 2, fallbackEligibleFailureClasses: ['provider-unavailable'], enabled: true, listed: true, ...extra };
}
const catalogueMember = { sourceGroupIds: { [CHAT]: CATALOGUE_CHAT } };
const customMember = { customModel: CUSTOM };
const pointAt = (address: string, clientDialectId = CHAT): AdminAddressChange => ({ clientDialectId, address, entry: { target: { modelGroupId: ROUTER }, replaces: null } });

const named = mintVirtualKey(undefined, ENV);
const routerOnly = mintVirtualKey(undefined, ENV);

/** A store with the custom model declared and the router saved at its address, through the admin write paths. */
function seeded(port: number, members: readonly unknown[], options: { readonly qualified?: boolean; readonly strategy?: unknown; readonly namedModels?: readonly string[] } = {}): StoreState {
  const base = initializeAdminState({ config: {
    server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV) },
    virtualKeys: [{ ...named.entry, allowedModels: options.namedModels ?? [ROUTER, CUSTOM] }, { ...routerOnly.entry, allowedModels: [ROUTER] }],
  } }, installed, undefined, [declaration(port, options.qualified)]);
  const saved = addresses.putModelGroup(base, ROUTER, router(members, options.strategy));
  return addresses.editAddresses(saved, [pointAt(ROUTER)]);
}

type Deps = ReturnType<typeof createCompiledGatewayDepsFromStore>;
function gateway(state: StoreState, fetchImpl: typeof fetch, operator?: (deps: Deps) => NonNullable<Deps['operator']>, continuationStore?: ContinuationLeaseStore, edit: (deps: Deps) => Deps = (deps) => deps) {
  const stored = createCompiledGatewayDepsFromStore({
    state, baseEnv: ENV, authority: resolveAdminState(state, installed), installed: { input: compileStoredAuthoring(installed.authoring) },
    fetchImpl, operatorModels: { policy: POLICY, resolve: toLoopback }, ...(continuationStore === undefined ? {} : { continuationStore }),
  });
  const deps = edit(stored);
  const { app, runtime } = createCompiledGatewayApp(operator === undefined ? deps : { ...deps, operator: operator(deps) });
  const chat = async (token = MASTER, model = ROUTER, extra: Record<string, unknown> = {}) => {
    const response = await app.request(new Request('http://gateway.test/v1/chat/completions', {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], ...extra }),
    }));
    return { status: response.status, headers: response.headers, text: await response.text() };
  };
  const customStatus = () => runtime.inventoryView().model_groups.find((row) => row.publicModelId === ROUTER)?.clientDialects[0]?.customMembers;
  return { app, chat, runtime, customStatus, close: () => runtime.close() };
}

const errorOf = (run: () => unknown): string => {
  try { run(); } catch (error) { return error instanceof Error ? error.message : String(error); }
  return assert.fail('expected a refusal');
};

describe('custom models as router members', () => {
  it('refuses custom members a router cannot serve, at write', async () => {
    const custom = await customUpstream();
    try {
      const base = initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV) } } }, installed, undefined, [declaration(custom.port)]);
      assert.match(errorOf(() => narrowAdminModelGroup(router([customMember]))), /at least one catalogue member/);
      assert.match(errorOf(() => narrowAdminModelGroup(router([catalogueMember, customMember, customMember]))), /same custom model twice/);
      assert.match(errorOf(() => addresses.putModelGroup(base, ROUTER, router([catalogueMember, { customModel: 'never-declared' }]))), /never-declared.*not declared/);
      assert.match(errorOf(() => addresses.putModelGroup(base, ROUTER, router([catalogueMember, customMember], ORDERED, { providers: ['invented-provider'] }))), /cannot limit providers/);
      // The custom model serves Chat only, so the router may not be addressed on Responses.
      const both = { sourceGroupIds: { [CHAT]: CATALOGUE_CHAT, [RESPONSES]: CATALOGUE_RESPONSES } };
      const saved = addresses.putModelGroup(base, ROUTER, router([both, customMember]));
      assert.match(errorOf(() => addresses.editAddresses(saved, [pointAt(ROUTER, RESPONSES)])), /serves only on openai\.chat-completions/);
      const addressed = addresses.editAddresses(saved, [pointAt(ROUTER)]);
      // A shipped router's address is reserved for the catalogue.
      assert.match(errorOf(() => addresses.editAddresses(addressed, [pointAt('aa/invented-router')])), /aa\//);
      // A custom model a router names cannot be removed until the router lets it go.
      assert.match(errorOf(() => customModels.remove(addressed, CUSTOM)), new RegExp(`team-custom.*member of router "${ROUTER}"`));
      const released = addresses.putModelGroup(addressed, ROUTER, router([both], ORDERED, { maxRequestNativeAttempts: 1 }));
      assert.equal(customModels.remove(released, CUSTOM).adminConfiguration?.customModels, undefined);
    } finally {
      await custom.close();
    }
  });

  it('falls back from a failing catalogue member to the custom member and discloses it', async () => {
    const custom = await customUpstream();
    const catalogue = catalogueUpstream();
    const host = gateway(seeded(custom.port, [catalogueMember, customMember]), catalogue.fetchImpl);
    try {
      const healthy = await host.chat();
      assert.equal(healthy.status, 200, healthy.text);
      assert.match(healthy.text, /from catalogue/);
      assert.equal(healthy.headers.get(TRUST_HEADER), null);
      assert.equal(custom.seen.length, 0);
      catalogue.control.failing = true;
      const fallback = await host.chat();
      assert.equal(fallback.status, 200, fallback.text);
      assert.match(fallback.text, /from custom/);
      assert.deepEqual(custom.seen, [CUSTOM_UPSTREAM]);
      assert.equal(fallback.headers.get('x-tokedex-model'), CUSTOM_UPSTREAM);
      assert.equal(fallback.headers.get('x-tokedex-provider'), 'operator');
      assert.match(fallback.headers.get('x-tokedex-deployment') ?? '', /^operator-/);
      assert.equal(fallback.headers.get(TRUST_HEADER), 'unreviewed');
      assert.deepEqual(host.customStatus(), [{ customModel: CUSTOM, available: true }]);
    } finally {
      await host.close();
      await custom.close();
    }
  });

  it('streams from the custom member when the catalogue member fails', async () => {
    const custom = await customUpstream();
    const catalogue = catalogueUpstream();
    catalogue.control.failing = true;
    const host = gateway(seeded(custom.port, [catalogueMember, customMember]), catalogue.fetchImpl);
    try {
      const streamed = await host.chat(MASTER, ROUTER, { stream: true });
      assert.equal(streamed.status, 200, streamed.text);
      assert.match(streamed.headers.get('content-type') ?? '', /text\/event-stream/);
      assert.match(streamed.text, /from custom/);
      assert.match(streamed.text, /\[DONE\]/);
      assert.equal(catalogue.seen.length, 1);
      assert.deepEqual(custom.seen, [CUSTOM_UPSTREAM]);
      assert.equal(streamed.headers.get('x-tokedex-model'), CUSTOM_UPSTREAM);
      assert.equal(streamed.headers.get(TRUST_HEADER), 'unreviewed');

      const direct = await host.chat(named.token, CUSTOM, { reasoning_effort: 'high', stream: true });
      assert.equal(direct.status, 200, direct.text);
      assert.match(direct.text, /from custom/);
      assert.deepEqual(custom.efforts, [undefined, 'high']);
    } finally {
      await host.close();
      await custom.close();
    }
  });

  it('refuses a tool result pinned to the custom member once the key no longer names it', async () => {
    const custom = await customUpstream();
    const catalogue = catalogueUpstream();
    const store = createInMemoryContinuationLeaseStore();
    const members = [customMember, catalogueMember];
    const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }];
    const followUp = { tools, messages: [
      { role: 'user', content: 'Weather?' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_custom', type: 'function', function: { name: 'lookup', arguments: '{"city":"Paris"}' } }] },
      { role: 'tool', tool_call_id: 'call_custom', content: 'sunny' },
    ] };
    const before = gateway(seeded(custom.port, members), catalogue.fetchImpl, undefined, store);
    // The same key, edited to name only the router; the lease store outlives the reload.
    const after = gateway(seeded(custom.port, members, { namedModels: [ROUTER] }), catalogue.fetchImpl, undefined, store);
    try {
      custom.control.toolCall = true;
      const first = await before.chat(named.token, ROUTER, { tools });
      assert.equal(first.status, 200, first.text);
      assert.match(first.text, /call_custom/);
      const refused = await after.chat(named.token, ROUTER, followUp);
      assert.equal(refused.status, 403, refused.text);
      assert.equal((JSON.parse(refused.text) as { error: { message: string } }).error.message, 'API key is not authorized for this model');
      assert.deepEqual([custom.seen.length, catalogue.seen.length], [1, 0], 'the tool result goes to neither member');
      const allowed = await before.chat(named.token, ROUTER, followUp);
      assert.equal(allowed.status, 200, allowed.text);
      assert.match(allowed.text, /from custom/);
    } finally {
      await before.close();
      await after.close();
      await custom.close();
    }
  });


  describe('a custom member hosted on a catalogue provider', () => {
    const GEMINI = 'google.generate-content';
    const MESSAGES = 'anthropic.messages';
    type Protocol = typeof CHAT | typeof RESPONSES | typeof MESSAGES | typeof GEMINI;
    const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }];

    const gemini = (parts: readonly unknown[]) => ({ responseId: 'gemini-hosted', usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
      candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts } }] });
    const REPLIES: Readonly<Record<Protocol, (text: string) => unknown>> = {
      [CHAT]: (text) => ({ id: 'chatcmpl-hosted', object: 'chat.completion', created: 1, model: CUSTOM_UPSTREAM,
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: text } }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }),
      [RESPONSES]: (text) => ({ id: 'resp_hosted', object: 'response', created_at: 1, model: CUSTOM_UPSTREAM, status: 'completed',
        output: [{ id: 'msg_hosted', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }],
        usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } }),
      [MESSAGES]: (text) => ({ id: 'msg_hosted', type: 'message', role: 'assistant', model: CUSTOM_UPSTREAM,
        content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 2 } }),
      [GEMINI]: (text) => gemini([{ text }]),
    };
    const sse = (...events: readonly unknown[]) => new Response(events.map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    const chatStream = (text: string) => {
      const chunk = (choices: readonly unknown[], extra = {}) => ({ id: 'chatcmpl-hosted', object: 'chat.completion.chunk', created: 1, model: CUSTOM_UPSTREAM, choices, ...extra });
      return sse(chunk([{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }]), chunk([{ index: 0, delta: {}, finish_reason: 'stop' }]),
        chunk([], { usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }), '[DONE]');
    };

    /** A gateway whose router tries the hosted custom model first; `reply` answers its calls by index. */
    function hostedGateway(protocol: Protocol, reply: (index: number) => Response, keys: readonly string[] = ['provider-placeholder']) {
      const deployments = getInstalledRuntime().compiled.deployments;
      const provider = [...new Set(deployments.map((deployment) => deployment.providerId))].sort().find((providerId) => (
        providerHostedProtocols(deployments, providerId).includes(protocol) && providerHostedTemplate(deployments, providerId, protocol).deployment.slots === undefined));
      assert.ok(provider !== undefined);
      const sent: string[] = [];
      const reviewedFetch: typeof fetch = async (_input, init) => {
        sent.push(String(init?.body));
        return reply(sent.length - 1);
      };
      const declared = { publicModelId: CUSTOM, provider, upstreamModelId: CUSTOM_UPSTREAM, protocol };
      const authorizer = (key: string) => {
        const profile = resolveAuthProfile(installedProviderHostedTemplate(provider, protocol).operation);
        assert.ok(profile.type === 'api-key' || profile.type === 'bearer');
        return staticRequestAuthorizer(profile, () => key);
      };
      const operator = createOperatorServing({
        models: narrowOperatorDeclarations([declared], { policy: POLICY, reservedCredentialNames: new Set(), custody: false, providerCredential: () => undefined }),
        reviewedAddresses: [],
        bindings: [compiledOpenAiChatBinding(), compiledResponsesBinding()],
        snapshots: {
          adapterRegistry: getAdapterRegistrySnapshot(), projectionContractRegistry: getProjectionContractRegistrySnapshot(),
          routingStrategyRegistry: getRoutingStrategyRegistrySnapshot(), behaviorContractRegistry: getBehaviorContractRegistrySnapshot(),
        },
        credentials: { reserved: new Set(), state: undefined, baseEnv: ENV },
        providerAuthentication: () => ({
          isReady: () => true,
          resolve: () => authorizer(keys[0]!),
          ...(keys.length === 1 ? {} : { candidates: () => ({ strategy: 'fill-first' as const, pooled: true, candidates: keys.map((key) => ({
            candidateId: key, origin: 'global' as const, enabled: true as const, healthGeneration: 0, authorizer: () => authorizer(key),
          })) }) }),
        }),
        ...(keys.length === 1 ? {} : { pooledCredentials: new Set([installedProviderHostedTemplate(provider, protocol).deployment.credentialResolverRef.reference]) }),
        egress: { policy: POLICY, reviewedFetch },
      });
      const base = initializeAdminState({ config: {
        server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV) },
        virtualKeys: [{ ...named.entry, allowedModels: [ROUTER, CUSTOM] }],
      } }, installed, undefined, [declared]);
      const saved = addresses.putModelGroup(base, ROUTER, router([customMember, { sourceGroupIds: { [CHAT]: CATALOGUE_CHAT, [RESPONSES]: CATALOGUE_RESPONSES } }]));
      const catalogue = catalogueUpstream();
      const host = gateway(addresses.editAddresses(saved, [pointAt(ROUTER), pointAt(ROUTER, RESPONSES)]), catalogue.fetchImpl, () => operator);
      return { host, sent, catalogue };
    }

    for (const stream of [false, true]) {
      it(`hands a Gemini model its signed tool call back when the caller answers it, stream=${stream}`, async () => {
        const call = gemini([{ functionCall: { name: 'lookup', args: { city: 'Paris' } }, thoughtSignature: 'SIG_GEMINI==' }]);
        const { host, sent, catalogue } = hostedGateway(GEMINI, (index) => {
          const body = index === 0 ? call : REPLIES[GEMINI]('second answer');
          return stream ? sse(body) : Response.json(body);
        });
        try {
          const first = await host.chat(named.token, ROUTER, { tools, stream });
          assert.equal(first.status, 200, first.text);
          const id = /tokedex_public_tool_[0-9a-f-]{36}_0/u.exec(first.text)?.[0];
          assert.ok(id !== undefined, first.text);
          const second = await host.chat(named.token, ROUTER, { tools, stream, messages: [
            { role: 'user', content: 'ping' },
            { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'lookup', arguments: '{"city":"Paris"}' } }] },
            { role: 'tool', tool_call_id: id, content: 'sunny' },
          ] });
          assert.equal(second.status, 200, second.text);
          assert.match(second.text, /second answer/);
          assert.equal(sent.length, 2);
          assert.match(sent[1]!, /SIG_GEMINI==/);
          assert.deepEqual(catalogue.seen, []);
        } finally {
          await host.close();
        }
      });

    }

    for (const { protocol, stream = false, model = ROUTER, keys } of [
      { protocol: CHAT }, { protocol: MESSAGES }, { protocol: GEMINI }, { protocol: CHAT, stream: true }, { protocol: GEMINI, stream: true },
      // A provider key pool: the stored turn names the key that served it.
      ...[ROUTER, CUSTOM].flatMap((name) => [false, true].map((streamed) => ({ protocol: GEMINI, stream: streamed, model: name, keys: ['key-one', 'key-two'] } as const))),
    ] satisfies readonly { readonly protocol: Protocol; readonly stream?: boolean; readonly model?: string; readonly keys?: readonly string[] }[]) {
      it(`continues a stored Responses turn by previous_response_id, ${protocol}, model=${model}, stream=${stream}, keys=${keys?.length ?? 1}`, async () => {
        const { host, sent, catalogue } = hostedGateway(protocol, (index) => {
          const text = index === 0 ? 'first answer' : 'second answer';
          return !stream ? Response.json(REPLIES[protocol](text)) : protocol === CHAT ? chatStream(text) : sse(REPLIES[protocol](text));
        }, keys);
        const respond = async (body: Record<string, unknown>) => {
          const response = await host.app.request(new Request('http://gateway.test/v1/responses', {
            method: 'POST', headers: { authorization: `Bearer ${named.token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ model, max_output_tokens: 256, stream, ...body }),
          }));
          return { status: response.status, text: await response.text() };
        };
        try {
          const first = await respond({ input: 'ping' });
          assert.equal(first.status, 200, first.text);
          const id = /"id":"(resp_[^"]+)"/u.exec(first.text)?.[1];
          assert.ok(id !== undefined, first.text);
          const second = await respond({ input: 'again', previous_response_id: id });
          assert.equal(second.status, 200, second.text);
          assert.match(second.text, /second answer/);
          assert.equal(sent.length, 2);
          assert.match(sent[1]!, /first answer/);
          assert.deepEqual(catalogue.seen, []);
        } finally {
          await host.close();
        }
      });
    }
  });

  it('reaches the custom member only for a key that names it', async () => {
    const custom = await customUpstream();
    const catalogue = catalogueUpstream();
    catalogue.control.failing = true;
    const host = gateway(seeded(custom.port, [catalogueMember, customMember]), catalogue.fetchImpl);
    try {
      const refused = await host.chat(routerOnly.token);
      assert.notEqual(refused.status, 200, refused.text);
      assert.equal(custom.seen.length, 0);
      const served = await host.chat(named.token);
      assert.equal(served.status, 200, served.text);
      assert.match(served.text, /from custom/);
    } finally {
      await host.close();
      await custom.close();
    }
  });



  it('leaves the custom member out of a price router, with the missing fact as its reason', async () => {
    const custom = await customUpstream();
    const catalogue = catalogueUpstream();
    const host = gateway(seeded(custom.port, [customMember, catalogueMember], { strategy: PRICE }), catalogue.fetchImpl);
    try {
      assert.deepEqual(host.customStatus(), [{ customModel: CUSTOM, available: false, reason: 'strategy-missing-fact' }]);
      const served = await host.chat();
      assert.equal(served.status, 200, served.text);
      assert.match(served.text, /from catalogue/);
      assert.equal(custom.seen.length, 0);
    } finally {
      await host.close();
      await custom.close();
    }
  });

  it('previews a fact strategy leaving the custom member out, and an ordered one ranking it', async () => {
    const custom = await customUpstream();
    try {
      const state = seeded(custom.port, [catalogueMember, customMember]);
      for (const [strategy, outcome] of [[PRICE, 'excluded'], [ORDERED, 'ranked']] as const) {
        const { preview } = addresses.previewModelGroup(state, router([catalogueMember, customMember], strategy));
        assert.deepEqual(preview.customMembers.map(({ position, customModel }) => ({ position, customModel })), [{ position: 1, customModel: CUSTOM }]);
        const explained = preview.explanation.members.find((member) => member.model === preview.customMembers[0]!.modelId);
        assert.equal(explained?.outcome, outcome, JSON.stringify(preview.explanation));
        if (outcome === 'excluded') assert.equal(explained !== undefined && 'reason' in explained ? explained.reason : undefined, 'missing-fact');
      }
    } finally {
      await custom.close();
    }
  });


  it('serves catalogue traffic when a router\'s custom members name a dialect it does not compile, and says why', async () => {
    const custom = await customUpstream();
    const catalogue = catalogueUpstream();
    // Saved settings the compiled router no longer matches: its custom members offered on Responses, which it is not addressed on.
    const onResponses = (deps: Deps): Deps => ({ ...deps, routerCustomMembers: (deps.routerCustomMembers ?? []).map((entry) => ({ ...entry, clientDialectId: RESPONSES })) });
    const host = gateway(seeded(custom.port, [catalogueMember, customMember]), catalogue.fetchImpl, undefined, undefined, onResponses);
    try {
      const served = await host.chat();
      assert.equal(served.status, 200, served.text);
      assert.match(served.text, /from catalogue/);
      assert.equal(host.customStatus(), undefined);
      assert.deepEqual(host.runtime.routerCustomMemberStatuses().map(({ clientDialectId, customModel, available, reason }) => ({ clientDialectId, customModel, available, reason })),
        [{ clientDialectId: RESPONSES, customModel: CUSTOM, available: false, reason: 'router-unavailable' }]);
      assert.equal(custom.seen.length, 0);
    } finally {
      await host.close();
      await custom.close();
    }
  });

});
