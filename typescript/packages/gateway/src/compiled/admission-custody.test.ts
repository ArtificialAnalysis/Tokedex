import assert from 'node:assert/strict';
import { describe, test } from 'vitest';
import { testStaticAuthentication } from '../../../engine/src/compiled-authentication.fixtures.js';
import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import { createEngine, createInMemoryResponseContinuationStore } from '@tokedex/engine';
import { sealArtifact } from '@tokedex/provider-configuration';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { mintVirtualKey } from '../auth/virtual-key-verifier.js';
import { testEnv } from '../test-env.fixtures.js';
import { createCompiledGatewayApp } from './app.js';
import type { CompiledGatewayDeps } from './app/gateway-inputs.js';
import { COMPILED_GATEWAY_TEST_INPUT, createCompiledGatewayTestComposition } from './app.fixtures.js';
import { compiledAnthropicMessagesBinding, compiledGoogleGenerateContentBinding, compiledOpenAiChatBinding, compiledResponsesBinding } from './standard-bindings.js';

const ENV = testEnv();

function harness(fetchImpl: typeof fetch = async () => { throw new Error('unexpected provider dispatch'); }) {
  let resolutions = 0;
  let reads = 0;
  let dispatches = 0;
  const deps: CompiledGatewayDeps = {
    tenantId: COMPILED_GATEWAY_TEST_INPUT.tenantId,
    authEnv: ENV,
    auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } },
    bindings: [compiledOpenAiChatBinding(), compiledResponsesBinding(), compiledAnthropicMessagesBinding(), compiledGoogleGenerateContentBinding()],
    compiled: {
      input: COMPILED_GATEWAY_TEST_INPUT,
      composition: createCompiledGatewayTestComposition(),
      ports: {
        continuationStore: createInMemoryContinuationLeaseStore(),
        authentication: testStaticAuthentication(() => { resolutions++; return () => { reads++; return 'test-provider-key'; }; }),
        fetchImpl: async (...args) => { dispatches++; return fetchImpl(...args); },
      },
    },
  };
  return { deps, counters: () => ({ resolutions, reads, dispatches }) };
}

test('native Google refuses a second Authorization carrier, even when both credentials match, before credential resolution', async () => {
  const h = harness();
  const { app } = createCompiledGatewayApp(h.deps);
  const group = COMPILED_GATEWAY_TEST_INPUT.deploymentGroups.find(g => g.clientDialectId === 'google.generate-content');
  assert.ok(group);
  for (const authorization of ['Bearer master', 'Bearer different', '', 'Basic master', 'Bearer']) {
    const response = await app.request(`/v1/models/${group.publicModelId}:generateContent`, {
      method: 'POST', headers: { authorization, 'x-goog-api-key': 'master', 'content-type': 'application/json' },
      body: '{invalid body',
    });
    assert.equal(response.status, 401, authorization);
    assert.deepEqual(h.counters(), { resolutions: 0, reads: 0, dispatches: 0 });
  }
});

test('Messages and model discovery refuse conflicting or malformed dual carriers before credential resolution', async () => {
  const h = harness();
  const { app } = createCompiledGatewayApp(h.deps);
  for (const path of ['/v1/messages', '/v1/models']) {
    for (const headers of [
      { authorization: 'Bearer master', 'x-api-key': 'different' },
      { authorization: 'Basic master', 'x-api-key': 'master' },
      { authorization: '', 'x-api-key': 'master' },
      { authorization: 'Bearer master', 'x-api-key': '' },
      { authorization: 'Bearer master', 'x-api-key': 'master,master' },
    ]) {
      const response = await app.request(path, path === '/v1/models' ? { headers } : { method: 'POST', headers, body: '{invalid body' });
      assert.equal(response.status, 401, `${path}: ${JSON.stringify(headers)}`);
      assert.deepEqual(h.counters(), { resolutions: 0, reads: 0, dispatches: 0 });
    }
    // Unlike Google, these routes expressly allow matching carriers. A malformed
    // Messages body distinguishes successful authentication from provider work.
    const headers = { authorization: 'Bearer master', 'x-api-key': 'master', 'content-type': 'application/json' };
    const accepted = await app.request(path, path === '/v1/models' ? { headers } : { method: 'POST', headers, body: '{invalid body' });
    assert.equal(accepted.status, path === '/v1/models' ? 200 : 400);
    assert.deepEqual(h.counters(), { resolutions: 0, reads: 0, dispatches: 0 });
  }
  // Bearer-only dialects do not treat native keys as an alternative authority.
  for (const path of ['/v1/chat/completions', '/v1/responses']) {
    for (const authorization of ['Basic master', 'Bearer wrong']) {
      const response = await app.request(path, { method: 'POST', headers: { authorization, 'x-api-key': 'master', 'x-goog-api-key': 'master' }, body: '{invalid body' });
      assert.equal(response.status, 401, path);
      assert.deepEqual(h.counters(), { resolutions: 0, reads: 0, dispatches: 0 });
    }
  }
  const group = COMPILED_GATEWAY_TEST_INPUT.deploymentGroups.find(g => g.clientDialectId === 'anthropic.messages'
    && g.deploymentIds.every(id => COMPILED_GATEWAY_TEST_INPUT.deployments.some(d => d.deploymentId === id && d.providerId === 'anthropic')));
  assert.ok(group);
  const acceptedHarness = harness(async () => Response.json({
    id: 'native-message', type: 'message', role: 'assistant', model: group.publicModelId,
    content: [{ type: 'text', text: 'Hello' }], stop_reason: 'end_turn', stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  }));
  const accepted = await createCompiledGatewayApp(acceptedHarness.deps).app.request('/v1/messages', {
    method: 'POST', headers: { authorization: 'Bearer master', 'x-api-key': 'master', 'content-type': 'application/json' },
    body: JSON.stringify({ model: group.publicModelId, max_tokens: 32, messages: [{ role: 'user', content: 'Hi' }] }),
  });
  assert.equal(accepted.status, 200, await accepted.clone().text());
  assert.equal(acceptedHarness.counters().dispatches, 1, 'matching Messages carriers permit provider execution');
});

test('keyed Chat tool custody replays before the configured TTL and refuses the same real handle after it', async () => {
  const group = COMPILED_GATEWAY_TEST_INPUT.deploymentGroups.find(g => g.clientDialectId === 'openai.chat-completions'
    && g.deploymentIds.some(id => COMPILED_GATEWAY_TEST_INPUT.deployments.some(d => d.deploymentId === id && d.providerId === 'google')));
  assert.ok(group, 'catalogue supplies a Google-backed Chat group');
  const deployment = COMPILED_GATEWAY_TEST_INPUT.deployments.find(d => group.deploymentIds.includes(d.deploymentId) && d.providerId === 'google');
  assert.ok(deployment);
  let now = 10_000;
  const nativeBodies: unknown[] = [];
  const h = harness(async (_input, init) => {
    nativeBodies.push(JSON.parse(String(init?.body)));
    return Response.json({
      responseId: `native-${nativeBodies.length}`, modelVersion: deployment.upstreamModelId,
      candidates: [{ index: 0, content: { role: 'model', parts: [
        { functionCall: { id: 'native-call', name: 'lookup', args: { turn: 1 } }, thoughtSignature: 'private-tool-signature' },
      ] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    });
  });
  const virtual = mintVirtualKey(0, ENV);
  // Give the public operator-engine seam its own longer retention. The normal
  // reviewed engine is capped by the gateway TTL independently of replay storage,
  // which would mask a missing TTL on the gateway's public-tool custody wiring.
  const { revision: _revision, contentDigest: _digest, ...body } = structuredClone(COMPILED_GATEWAY_TEST_INPUT);
  const operatorModel = 'custody-retention-probe';
  const operatorInput = sealArtifact('compiled-provider-configuration.v1', {
    ...body, tenantId: 'operator',
    deploymentGroups: body.deploymentGroups.map(g => g.groupId === group.groupId
      ? { ...g, publicModelId: operatorModel } : g),
  });
  const composition = createCompiledGatewayTestComposition();
  const adapters = composition.adapters;
  const projections = composition.projections;
  const engine = createEngine({ mode: 'compiled', compiled: {
    ...h.deps.compiled, input: operatorInput,
    composition: { ...composition, adapters: { ...adapters, get(id) {
      const implementation = adapters.get(id);
      // Reuse the real provider factories and every deployment-binding check;
      // only this fixture's tenant has moved to the public operator namespace.
      return implementation === undefined ? undefined : { ...implementation, assertBinding(identity) {
        assert.equal(identity.tenantId, 'operator');
        implementation.assertBinding({ ...identity, tenantId: COMPILED_GATEWAY_TEST_INPUT.tenantId });
      } };
    } }, projections: { ...projections, get(id, version) {
      const implementation = projections.get(id, version);
      return implementation === undefined ? undefined : { ...implementation, assertProjection(identity) {
        assert.equal(identity.tenantId, 'operator');
        implementation.assertProjection({ ...identity, tenantId: COMPILED_GATEWAY_TEST_INPUT.tenantId });
      } };
    } } },
    ports: { ...h.deps.compiled.ports, continuationStorageTtlMs: 10_000,
      continuationStore: createInMemoryContinuationLeaseStore({ now: () => 10_000 }),
    },
  } });
  const { app } = createCompiledGatewayApp({ ...h.deps, now: () => now, continuationTtlMs: 100,
    operator: { engine, authority: { compiled: operatorInput }, models: [] },
    // Retain expired records so the gateway's custody clock, not eager store
    // eviction or a previous_response_id, must enforce the configured TTL.
    responseContinuationStore: createInMemoryResponseContinuationStore({ now: () => 10_000 }),
    auth: { ...h.deps.auth, virtualKeys: [{ ...virtual.entry, allowedModels: [operatorModel] }] },
  });
  const headers = { authorization: `Bearer ${virtual.token}`, 'content-type': 'application/json' };
  const user = { role: 'user', content: 'Use lookup' };
  const post = (messages: readonly unknown[]) => app.request('/v1/chat/completions', {
    method: 'POST', headers, body: JSON.stringify({ model: operatorModel, messages,
      tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { turn: { type: 'number' } } } } }],
    }),
  });
  const first = await post([user]);
  assert.equal(first.status, 200, await first.clone().text());
  const assistant = (await first.json() as { choices: { message: { tool_calls: { id: string }[] } }[] }).choices[0]!.message;
  const handle = assistant.tool_calls[0]!.id;
  assert.match(handle, /^tokedex_public_tool_/u);
  const replay = [user, assistant, { role: 'tool', tool_call_id: handle, content: 'lookup result' }];
  now += 99;
  const before = await post(replay);
  assert.equal(before.status, 200, await before.clone().text());
  assert.equal(nativeBodies.length, 2);
  assert.match(JSON.stringify(nativeBodies[1]), /private-tool-signature/u, 'real custody restores private provider state');
  now += 2;
  const after = await post(replay);
  assert.equal(after.status, 404, await after.clone().text());
  assert.deepEqual(await after.json(), { error: { code: 'previous_response_not_found', message: 'previous_response_id is missing, expired, or outside this continuation authority', type: 'invalid_request_error' } });
  assert.equal(nativeBodies.length, 2, 'expired custody cannot reach the provider');
});

describe.each([false, true])('text around a signed Gemini tool call on Chat, stream=%s', (stream) => {
  test('reaches the caller, and the next turn sends Gemini its own parts back', async () => {
    const group = COMPILED_GATEWAY_TEST_INPUT.deploymentGroups.find(({ clientDialectId, operations }) => clientDialectId === 'openai.chat-completions'
      && operations.every(({ providerDialectId }) => providerDialectId === 'google.generate-content'));
    assert.ok(group, 'the catalogue has a Chat Group served by Gemini');
    const parts = [
      { text: 'Looking it up. ' },
      { functionCall: { id: 'native-call', name: 'lookup', args: {} }, thoughtSignature: 'cHJpdmF0ZQ==' },
      { text: 'One moment.' },
    ];
    const answer = {
      responseId: 'native', modelVersion: 'fixture', candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    };
    const sent: { readonly contents: readonly { readonly role: string; readonly parts: unknown }[] }[] = [];
    const h = harness(async (_input, init) => {
      sent.push(JSON.parse(String(init?.body)) as (typeof sent)[number]);
      return stream ? new Response(`data: ${JSON.stringify(answer)}\n\n`, { headers: { 'content-type': 'text/event-stream' } }) : Response.json(answer);
    });
    const virtual = mintVirtualKey(0, ENV);
    const { app } = createCompiledGatewayApp({ ...h.deps, auth: { ...h.deps.auth, virtualKeys: [{ ...virtual.entry, allowedModels: [group.publicModelId] }] } });
    const post = async (messages: readonly unknown[]): Promise<string> => {
      const response = await app.request('/v1/chat/completions', {
        method: 'POST', headers: { authorization: `Bearer ${virtual.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: group.publicModelId, messages, stream, tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }] }),
      });
      const body = await response.text();
      assert.equal(response.status, 200, body);
      return body;
    };
    const user = { role: 'user', content: 'Use lookup' };
    const body = await post([user]);
    interface Message { readonly content?: string | null; readonly tool_calls?: readonly { readonly id: string }[] }
    const messages: readonly Message[] = stream
      ? body.split('\n\n').filter((frame) => frame.startsWith('data: {')).flatMap((frame) => (JSON.parse(frame.slice(6)) as { choices: { delta: Message }[] }).choices.map(({ delta }) => delta))
      : (JSON.parse(body) as { choices: { message: Message }[] }).choices.map(({ message }) => message);
    const content = messages.map((message) => message.content ?? '').join('');
    const id = messages.flatMap((message) => message.tool_calls ?? [])[0]!.id;
    assert.equal(content, 'Looking it up. One moment.');
    await post([user, { role: 'assistant', content, tool_calls: [{ id, type: 'function', function: { name: 'lookup', arguments: '{}' } }] }, { role: 'tool', tool_call_id: id, content: 'found' }]);
    assert.deepEqual(sent[1]!.contents.find(({ role }) => role === 'model')?.parts, parts);
  });
});

test('a Chat caller that moves its cache marks and names its turns and tool results keeps a signed Gemini turn, and hears what was left out', async () => {
  const group = COMPILED_GATEWAY_TEST_INPUT.deploymentGroups.find(({ clientDialectId, operations }) => clientDialectId === 'openai.chat-completions'
    && operations.every(({ providerDialectId }) => providerDialectId === 'google.generate-content'));
  assert.ok(group, 'the catalogue has a Chat Group served by Gemini');
  const sent: string[] = [];
  const h = harness(async (_input, init) => {
    sent.push(String(init?.body));
    return Response.json({
      responseId: 'native', modelVersion: 'fixture', usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [...(sent.length === 2 ? [] : [{ text: 'Looking.' }]), { functionCall: { id: `native-${sent.length}`, name: 'lookup', args: {} }, thoughtSignature: 'cHJpdmF0ZQ==' }, { functionCall: { id: `native-${sent.length}-parallel`, name: 'lookup', args: {} } }] } }],
    });
  });
  const virtual = mintVirtualKey(0, ENV);
  const { app } = createCompiledGatewayApp({ ...h.deps, auth: { ...h.deps.auth, virtualKeys: [{ ...virtual.entry, allowedModels: [group.publicModelId] }] } });
  const cached = { cache_control: { type: 'ephemeral' } };
  const history: Record<string, unknown>[] = [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: [{ type: 'text', text: 'Use lookup' }] }];
  const ask = (messages: readonly Record<string, unknown>[], policy = 'best_effort') => app.request('/v1/chat/completions', {
    method: 'POST', headers: { authorization: `Bearer ${virtual.token}`, 'content-type': 'application/json', 'x-tokedex-fidelity-policy': policy },
    body: JSON.stringify({ model: group.publicModelId, messages, tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }] }),
  });
  for (let turn = 1; turn <= 3; turn += 1) {
    // Each turn marks the newest two messages, as a caching client does, and no older one.
    const response = await ask(history.map((message, index) => index >= history.length - 2 ? { ...message, ...cached } : message));
    const body = await response.text();
    assert.equal(response.status, 200, body);
    const told = response.headers.get('x-tokedex-fidelity-v1') ?? '';
    assert.match(told, /cache_control_omitted/u, `turn ${turn} reports the mark`);
    assert.equal(told.includes('message_name_omitted'), turn > 1, `turn ${turn} reports the name it was given`);
    assert.equal(sent[turn - 1]!.split('cHJpdmF0ZQ==').length - 1, turn - 1, `turn ${turn} sends every earlier signature back`);
    const { message } = (JSON.parse(body) as { choices: { message: { tool_calls: { id: string }[] } }[] }).choices[0]!;
    history.push({ ...message, name: 'helper' }, ...message.tool_calls.map(({ id }) => ({ role: 'tool', tool_call_id: id, content: 'found', name: 'lookup' })));
  }
  const refused = await ask(history, 'strict');
  assert.equal(refused.status, 422);
  assert.match(await refused.text(), /cannot be represented/u);
  assert.equal(sent.length, 3, 'strict refuses the name before dispatch');
  const unnamed = await ask(history.map(({ name, ...message }) => message['role'] === 'assistant' ? message : { ...message, name }), 'strict');
  assert.equal(unnamed.status, 200, await unnamed.text());
  assert.equal(sent[3]!.split('cHJpdmF0ZQ==').length - 1, 3, 'strict restores the same history without the name');
  assert.equal((await ask(history)).status, 200);
  assert.deepEqual(JSON.parse(sent[4]!), JSON.parse(sent[3]!), 'the name changes nothing Gemini is sent');
});
