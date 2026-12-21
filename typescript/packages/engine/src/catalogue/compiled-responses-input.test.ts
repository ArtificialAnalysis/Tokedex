import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { } from '@tokedex/core';
import type { CanonicalResponseRequest } from '@tokedex/core/ir';
import { FidelityError, createInvocationSecretRegistry, type FidelityDecision, type FidelityPolicy } from '@tokedex/core/ir';
import { BACKGROUND_EXECUTION_REFUSAL, CompiledGroupError, GatewayError } from '@tokedex/engine';
import { openai } from '@tokedex/openai';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { getCompiledProviderConfiguration } from '../../../provider-runtime-assets/src/compiled-runtime-authority.js';
import { emptyAuthority } from '../../../sdk/src/empty-authority.fixtures.js';
import { createEngineClient, type EngineCallOptions, type EngineClient } from '../serving/client.fixtures.js';
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();

// What the in-process EngineClient admits before it dispatches a Responses call:
// the caller's fidelity policy, from the request or the call, and background
// execution, which it cannot poll or cancel. Every upstream is a fetch stub.

function completion(text: string) {
  return {
    id: 'chatcmpl_fixture', object: 'chat.completion', created: 1, model: 'fixture-upstream',
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: text } }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  };
}

function completionStream(text: string): string {
  const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
  return [
    frame({ id: 'chatcmpl_fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture-upstream', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }] }),
    frame({ id: 'chatcmpl_fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture-upstream', choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }),
    'data: [DONE]\n\n',
  ].join('');
}

/** A Chat Completions upstream that answers every call and records its body. */
function upstream(): { readonly fetch: typeof fetch; readonly sent: Record<string, unknown>[] } {
  const sent: Record<string, unknown>[] = [];
  const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const body = JSON.parse(await request.text()) as Record<string, unknown>;
    sent.push(body);
    return body['stream'] === true
      ? new Response(completionStream('answer'), { headers: { 'content-type': 'text/event-stream' } })
      : Response.json(completion('answer'));
  }) as typeof fetch;
  return { fetch: fetchStub, sent };
}

async function drain(source: AsyncIterable<unknown>): Promise<void> {
  for await (const _event of source) { /* drain */ }
}

describe('operator Responses stateless extension boundary', () => {
  const authority = emptyAuthority();
  it('requires an explicit custom protocol and refuses Messages settings on other protocols', () => {
    let calls = 0;
    const options = { authority, fetch: async () => { calls++; throw new Error('unexpected dispatch'); } };
    const endpoint = { model: 'invented-native-endpoint', baseUrl: 'https://synthetic.invalid' };
    for (const protocol of [undefined, 'unknown.protocol']) {
      assert.throws(() => Reflect.apply(createEngineClient, undefined, [{ ...options, customModels: [{ ...endpoint, protocol }] }]), /binding|protocol/);
    }
    for (const protocol of ['openai.chat-completions', 'openai.responses']) {
      assert.throws(() => Reflect.apply(createEngineClient, undefined, [{ ...options, customModels: [{ ...endpoint, protocol, messages: { apiVersion: '2023-06-01', maxOutputTokens: 128 } }] }]), /Messages profile requires the Messages protocol/);
    }
    assert.equal(calls, 0);
  });

  it('serves each explicit native protocol with only its declared endpoint authority', async () => {
    for (const protocol of ['openai.chat-completions', 'openai.responses', 'anthropic.messages'] as const) {
      const sent: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
      const router = createEngineClient({ authority, customModels: [{ model: 'invented-native-endpoint', protocol, baseUrl: 'https://synthetic.invalid', upstreamModel: 'invented-native-upstream', apiKey: 'obvious-placeholder',
        ...(protocol === 'anthropic.messages' ? { messages: { apiVersion: '2023-06-01', maxOutputTokens: 128 } } : {}) }],
        fetch: async (url, init) => {
          sent.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
          if (protocol === 'openai.chat-completions') return Response.json(completion('ready'));
          if (protocol === 'openai.responses') return Response.json({ id: 'fixture-response', object: 'response', created_at: 1, model: 'invented-native-upstream', status: 'completed',
            output: [{ type: 'message', id: 'fixture-item', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ready', annotations: [] }] }], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } });
          return Response.json({ id: 'fixture-message', type: 'message', role: 'assistant', model: 'invented-native-upstream', content: [{ type: 'text', text: 'ready' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 2 } });
        } });
      const response = await router.respond({ model: 'invented-native-endpoint', input: 'Hello', store: false });
      assert.equal(response.status, 'completed');
      assert.deepEqual(response.output.flatMap((item) => item.type === 'message' && Array.isArray(item.content) ? item.content.flatMap((part) => part.type === 'output_text' ? [part.text] : []) : []), ['ready']);
      assert.equal(sent.length, 1);
      const request = sent[0]!;
      assert.equal(request.url, `https://synthetic.invalid/v1/${protocol === 'openai.chat-completions' ? 'chat/completions' : protocol === 'openai.responses' ? 'responses' : 'messages'}`);
      assert.equal(request.body['model'], 'invented-native-upstream');
      assert.equal(request.headers.get(protocol === 'anthropic.messages' ? 'x-api-key' : 'authorization'), protocol === 'anthropic.messages' ? 'obvious-placeholder' : 'Bearer obvious-placeholder');
      if (protocol === 'anthropic.messages') {
        assert.equal(request.headers.get('anthropic-version'), '2023-06-01');
        assert.equal(request.body['max_tokens'], 128);
        assert.equal(request.body['thinking'], undefined);
        assert.equal(request.headers.get('anthropic-beta'), null);
      }
    }
  });

  it('requires an installed Messages version and an explicit positive output ceiling', () => {
    let calls = 0;
    for (const messages of [undefined, { apiVersion: 'unknown-version', maxOutputTokens: 128 }, { apiVersion: '2023-06-01' }, { apiVersion: '2023-06-01', maxOutputTokens: 0 }, { apiVersion: '2023-06-01', maxOutputTokens: 1_000_001 }]) {
      assert.throws(() => Reflect.apply(createEngineClient, undefined, [{ authority, fetch: async () => { calls++; throw new Error('unexpected dispatch'); },
        customModels: [{ model: 'invented-messages-endpoint', protocol: 'anthropic.messages', baseUrl: 'https://synthetic.invalid', messages }] }]), /Messages requires the installed version and an explicit output maximum/);
    }
    assert.equal(calls, 0);
  });

  it('native Responses disables upstream storage and refuses provider stored-turn controls', async () => {
    let calls = 0;
    let credentials = 0;
    const router = createEngineClient({ authority, customModels: [{ model: 'invented-responses-endpoint', protocol: 'openai.responses', baseUrl: 'https://synthetic.invalid', apiKey: () => { credentials++; return 'obvious-placeholder'; } }],
      fetch: async (_url, init) => {
        calls++;
        assert.equal(JSON.parse(String(init?.body)).store, false, 'SDK-owned history never enables provider storage');
        return Response.json({ id: 'fixture-stateless-response', object: 'response', created_at: 1, model: 'invented-native-upstream', status: 'completed', output: [], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } });
      } });
    assert.equal((await router.respond({ model: 'invented-responses-endpoint', input: 'Hello', store: true })).status, 'completed');
    for (const controls of [{ previousResponseId: 'fixture-previous' }, { conversation: 'fixture-conversation' }, { background: true }, { extensions: { 'openai.responses': { store: true } } }]) {
      for (const streaming of [false, true]) {
        const request = { model: 'invented-responses-endpoint', input: 'Continue', ...controls };
        await assert.rejects(streaming ? drain(router.streamResponse(request)) : router.respond(request));
      }
    }
    assert.equal(calls, 1, 'all provider stored-state requests refuse before dispatch');
    assert.equal(credentials, 1, 'only the stateless call resolves credentials');
  });

  for (const streaming of [false, true]) {
    for (const controls of [{ previous_response_id: 'resp_other_owner' }, { conversation: 'conv_other_owner' }, { store: true }, { background: true }]) {
      it(`refuses ${Object.keys(controls)[0]} before dispatch, streaming=${streaming}`, async () => {
        let calls = 0;
        let credentials = 0;
        const router = createEngineClient({ authority, customModels: [{ model: 'invented-responses-endpoint', protocol: 'openai.responses', baseUrl: 'https://synthetic.invalid', apiKey: () => { credentials++; return 'obvious-placeholder'; } }],
          fetch: async () => { calls++; throw new Error('unexpected dispatch'); } });
        const request = { model: 'invented-responses-endpoint', input: 'Continue.', extensions: { 'openai.responses': controls } };
        await assert.rejects(streaming ? drain(router.streamResponse(request)) : router.respond(request));
        assert.equal(calls, 0);
        assert.equal(credentials, 0);
      });
    }
  }
  it('does not impose operator statelessness on the reviewed Responses provider', async () => {
    for (const streaming of [false, true]) {
      const sent: Record<string, unknown>[] = [];
      const provider = openai({ apiKey: 'obvious-placeholder', baseUrl: 'https://synthetic.invalid', fetch: async (_input, init) => {
        sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json({ error: { message: 'synthetic upstream refusal' } }, { status: 400 });
      } });
      const request = { model: 'invented-reviewed-model', input: 'Continue.', extensions: { 'openai.responses': { previous_response_id: 'resp_reviewed', conversation: 'conv_reviewed' } } };
      const context = { signal: new AbortController().signal, fidelity: { policy: 'strict', providerProfileId: provider.profile!.id, fidelity: 'native', degradations: [] } } as const;
      await assert.rejects(streaming ? drain(provider.streamEvents!(request, context)) : provider.invoke!(request, context));
      assert.equal(sent.length, 1);
      assert.equal(sent[0]!['previous_response_id'], 'resp_reviewed');
      assert.equal(sent[0]!['conversation'], 'conv_reviewed');
    }
  });
});

// A catalogue Responses model, best-effort by default, whose one deployment
// speaks Chat Completions and so cannot carry a reasoning summary: admitting
// one is a reported degradation. Chosen by those properties, not by name.
function lossyResponsesModel(): { readonly model: string; readonly credential: string } | undefined {
  const deployments = new Map(COMPILED_PROVIDER_CONFIGURATION.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const modelGroups = new Set(COMPILED_PROVIDER_CONFIGURATION.modelGroups?.flatMap((modelGroup) => modelGroup.clientDialects.map((dialect) => `${dialect.clientDialectId} ${modelGroup.publicModelId}`)) ?? []);
  for (const group of COMPILED_PROVIDER_CONFIGURATION.deploymentGroups) {
    const admission = singleWireOperation(group).fidelityAdmission;
    const deployment = group.deploymentIds.length === 1 ? deployments.get(group.deploymentIds[0]!) : undefined;
    if (
      group.enabled && group.clientDialectId === 'openai.responses' && !modelGroups.has(`${group.clientDialectId} ${group.publicModelId}`)
      && admission.defaultMode === 'best_effort' && admission.degradationDecisions.some((decision) => decision.degradationId === 'drop-reasoning-summary')
      && deployment !== undefined && deployment.credentialResolverRef.kind === 'environment'
      && Object.keys(deployment.slotResolverRefs ?? {}).length === 0
      && deployment.operations.every((operation) => operation.providerDialectId === 'openai.chat-completions')
    ) return { model: group.publicModelId, credential: deployment.credentialResolverRef.reference };
  }
  return undefined;
}

type Entry = (router: EngineClient, request: CanonicalResponseRequest, options: EngineCallOptions) => Promise<unknown>;

// Every Responses entry point: typed and canonical, buffered and streamed.
const ENTRIES: readonly (readonly [string, Entry])[] = [
  // The typed entries take the same request: it names no tool and no provider options.
  ['create', (router, request, options) => router.respond(request as CanonicalResponseRequest, options)],
  ['stream', (router, request, options) => drain(router.streamResponse(request as CanonicalResponseRequest, options))],
];

async function withSecrets<T>(call: (secrets: ReturnType<typeof createInvocationSecretRegistry>) => Promise<T>): Promise<T> {
  const secrets = createInvocationSecretRegistry();
  try {
    return await call(secrets);
  } finally {
    secrets.dispose();
  }
}

const summaryRequest = (model: string, fidelity?: FidelityPolicy): CanonicalResponseRequest => ({
  model,
  input: 'think it through',
  reasoning: { summary: 'auto' },
  ...(fidelity === undefined ? {} : { fidelity }),
});

describe('EngineClient Responses fidelity', () => {
  const served = lossyResponsesModel();
  const skip = served === undefined ? 'no best-effort Responses model dispatching over Chat Completions in this catalogue' : false;
  const routerFor = (server: ReturnType<typeof upstream>) => createEngineClient({ fetch: server.fetch, credentials: { [served!.credential]: 'catalogue-key' } });

  // [request policy, call policy, admitted]
  const PRECEDENCE: readonly (readonly [FidelityPolicy | undefined, FidelityPolicy | undefined, FidelityPolicy])[] = [
    ['strict', undefined, 'strict'],
    [undefined, 'strict', 'strict'],
    ['strict', 'best_effort', 'strict'],
    ['best_effort', 'strict', 'strict'],
    ['best_effort', undefined, 'best_effort'],
    [undefined, 'best_effort', 'best_effort'],
    // Neither names one: the Group's default.
    [undefined, undefined, 'best_effort'],
  ];

  for (const [name, entry] of ENTRIES) {
    for (const [inRequest, inCall, admitted] of PRECEDENCE) {
      const label = `request ${inRequest ?? 'unset'}, call ${inCall ?? 'unset'}`;
      it.skipIf(skip)(`${name}: ${label} admits ${admitted}`, async () => {
        const server = upstream();
        const decisions: FidelityDecision[] = [];
        const options: EngineCallOptions = { ...(inCall === undefined ? {} : { fidelity: inCall }), onFidelityDecision: (decision) => decisions.push(decision) };
        const call = entry(routerFor(server), summaryRequest(served!.model, inRequest), options);
        if (admitted === 'strict') {
          // Strict admission refuses the unbound reasoning control it would drop.
          await assert.rejects(call, (error: unknown) => (error instanceof CompiledGroupError || error instanceof FidelityError) && /reasoning/u.test(error.message));
          assert.equal(server.sent.length, 0, 'a strict refusal dispatches nothing');
          return;
        }
        await call;
        assert.equal(server.sent.length, 1);
        assert.equal(server.sent[0]!['reasoning'], undefined);
        // The admitted loss is disclosed to the caller, before dispatch.
        const decision = decisions.at(-1);
        assert.ok(decision !== undefined);
        assert.equal(decision.policy, 'best_effort');
        assert.ok(decision.degradations.some((degradation) => degradation.path === '$.reasoning.summary' && degradation.action === 'omit'), JSON.stringify(decision));
      });
    }
  }
});

describe('EngineClient background Responses', () => {
  const LOCAL = { model: 'local-chat', baseUrl: 'http://127.0.0.1:9', upstreamModel: 'fixture-upstream', protocol: 'openai.chat-completions' } as const;

  for (const [name, entry] of ENTRIES) {
    it(`${name} refuses background execution before dispatch`, async () => {
      const server = upstream();
      const router = createEngineClient({ fetch: server.fetch, credentials: {}, customModels: [LOCAL] });
      // Canonically, or through the Responses extension merged onto the body.
      for (const request of [
        { model: LOCAL.model, input: 'hi', background: true },
        { model: LOCAL.model, input: 'hi', extensions: { 'openai.responses': { background: true } } },
      ] satisfies CanonicalResponseRequest[]) {
        await assert.rejects(
          entry(router, request, {}),
          (error: unknown) => error instanceof GatewayError && error.kind === 'BadRequest' && error.message === BACKGROUND_EXECUTION_REFUSAL,
        );
      }
      assert.equal(server.sent.length, 0);
    });

    it(`${name} serves the same request synchronously`, async () => {
      const server = upstream();
      const router = createEngineClient({ fetch: server.fetch, credentials: {}, customModels: [LOCAL] });
      await entry(router, { model: LOCAL.model, input: 'hi' }, {});
      assert.equal(server.sent.length, 1);
    });
  }
});
