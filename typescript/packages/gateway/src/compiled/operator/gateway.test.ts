import assert from 'node:assert/strict';
import type { Sink } from '@tokedex/core';
import type { LookupAddress } from 'node:dns';
import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'vitest';
import { getAdapterRegistrySnapshot, getBehaviorContractRegistrySnapshot, getProjectionContractRegistrySnapshot, getRoutingStrategyRegistrySnapshot } from '@tokedex/provider-runtime-assets/compiled-authority';
const ADAPTER_REGISTRY_SNAPSHOT = getAdapterRegistrySnapshot();
const BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT = getBehaviorContractRegistrySnapshot();
const PROJECTION_CONTRACT_REGISTRY_SNAPSHOT = getProjectionContractRegistrySnapshot();
const ROUTING_STRATEGY_REGISTRY_SNAPSHOT = getRoutingStrategyRegistrySnapshot();

import { computeMasterKeyVerifier } from '../../auth/master-key.js';
import { mintVirtualKey } from '../../auth/virtual-key-verifier.js';
import type { StoreState } from '../../config/store-state.js';
import type { RequestLogEntry } from '../../logging/logger.js';
import { testEnv } from '../../test-env.fixtures.js';
import type { SourceRecord } from '../../observability/request-context.js';
import { createCompiledGatewayApp } from '../app.js';
import { TRUST_HEADER } from '../app/response-headers.js';
import { createCompiledGatewayDepsFromStore } from '../from-store.js';
import { compiledOpenAiChatBinding, compiledResponsesBinding, compiledAnthropicMessagesBinding } from '../standard-bindings.js';
import { narrowOperatorDeclarations } from './declarations.js';
import { createOperatorServing } from './serving.js';
import { NativeQualificationFailure, runNativeQualification } from './qualification-suite.js';
import { testCatalogueInstalledAuthority } from '../installed-authority.fixtures.js';
import { testCatalogue } from '../../../../provider-configuration/src/catalogue-file.fixtures.js';
import { initializeAdminState } from '../admin-lifecycle.js';
import { finishOperatorQualification, operatorDeclarationRevision, startOperatorQualification } from './qualification-state.js';

const ENV = testEnv({ AA_OPERATOR_KEY_VLLM: 'operator-secret', OPENAI_API_KEY: 'reviewed-secret' });
const POLICY = { allowPrivateNetworkOrigins: true };

interface Seen { readonly headers: IncomingHttpHeaders; readonly body: Record<string, unknown> }

async function upstream() {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    let text = '';
    request.on('data', (chunk: Buffer) => { text += chunk.toString('utf8'); });
    request.on('end', () => {
      const body = JSON.parse(text) as Record<string, unknown>;
      seen.push({ headers: request.headers, body });
      const usage = { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 };
      if (body['stream'] !== true) {
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({
          id: 'chatcmpl-operator', object: 'chat.completion', created: 1, model: body['model'],
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Hello from the operator model' } }], usage,
        }));
        return;
      }
      response.setHeader('content-type', 'text/event-stream');
      const chunk = (delta: Record<string, unknown>, finish: string | null, extra: Record<string, unknown> = {}) => `data: ${JSON.stringify({ id: 'chatcmpl-operator', object: 'chat.completion.chunk', created: 1, model: body['model'], choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
      response.end(`${chunk({ role: 'assistant', content: 'Hello' }, null)}${chunk({}, 'stop', { usage })}data: [DONE]\n\n`);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { seen, port: (server.address() as AddressInfo).port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const toLoopback = (_hostname: string, _options: unknown, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => {
  callback(null, [{ address: '127.0.0.1', family: 4 }]);
};

function gateway(port: number, declarations: unknown[] = [
  { publicModelId: 'my-qwen', baseUrl: `http://vllm.test:${port}`, upstreamModelId: 'Qwen/Qwen2.5-7B-Instruct', credential: { environment: 'AA_OPERATOR_KEY_VLLM' } },
], audit?: (record: SourceRecord) => void, disclosedUpstreamModelId?: string, sinks?: readonly Sink[]) {
  const virtual = mintVirtualKey(undefined, ENV);
  const named = mintVirtualKey(undefined, ENV);
  const state: StoreState = {
    config: {

      server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) },
      virtualKeys: [virtual.entry, { ...named.entry, allowedModels: declarations.map((entry) => (entry as { publicModelId: string }).publicModelId) }],
    },
  };
  // Not defaultTestAuthority(): this file also reads testCatalogue() directly, so its authority must be that catalogue's.
  const installed = testCatalogueInstalledAuthority();
  const operator = createOperatorServing({
    models: narrowOperatorDeclarations(declarations.map((declaration) => ({ protocol: 'openai.chat-completions', ...declaration as Record<string, unknown> })), { policy: POLICY, reservedCredentialNames: new Set(), custody: false }),
    reviewedAddresses: testCatalogue().compiled.deploymentGroups.map((group) => group.publicModelId),
    bindings: [compiledOpenAiChatBinding(), compiledResponsesBinding(), compiledAnthropicMessagesBinding()],
    snapshots: {
      adapterRegistry: ADAPTER_REGISTRY_SNAPSHOT,
      projectionContractRegistry: PROJECTION_CONTRACT_REGISTRY_SNAPSHOT,
      routingStrategyRegistry: ROUTING_STRATEGY_REGISTRY_SNAPSHOT,
      behaviorContractRegistry: BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT,
    },
    credentials: { reserved: new Set(), state: undefined, baseEnv: ENV },
    egress: { policy: POLICY, resolve: toLoopback },
  });
  const logs: RequestLogEntry[] = [];
  // Admission refuses an id a header cannot carry, so a test that needs one
  // changes only what the gateway discloses; the engine still sends the admitted id.
  const compiled = operator.authority?.compiled as { readonly deployments: readonly Record<string, unknown>[] } | undefined;
  const disclosed = disclosedUpstreamModelId === undefined || operator.authority === undefined || compiled === undefined ? operator : {
    ...operator,
    authority: { ...operator.authority, compiled: { ...compiled, deployments: compiled.deployments.map((deployment) => ({ ...deployment, upstreamModelId: disclosedUpstreamModelId })) } },
  };
  const { app, runtime } = createCompiledGatewayApp({
    ...createCompiledGatewayDepsFromStore({ state, baseEnv: ENV, authority: installed.authority, installed: installed.authority, logger: (entry) => logs.push(entry) }),
    operator: disclosed,
    ...(audit === undefined ? {} : { audit }),
    ...(sinks === undefined ? {} : { sinks }),
  });
  return { app, runtime, logs, operator, unrestricted: virtual.token, named: named.token };
}

const chat = (token: string, body: Record<string, unknown>, headers: Record<string, string> = {}) => new Request('http://gateway.test/v1/chat/completions', {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

test('a declared text-only operator endpoint refuses public image requests without dispatch', async () => {
  const host = await upstream();
  const { app, operator } = gateway(host.port);
  try {
    for (const stream of [false, true]) {
      const response = await app.request(chat('master', {
        model: 'my-qwen', stream,
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.invalid/pixel.png' } }] }],
      }));
      assert.equal(response.status, 422, await response.clone().text());
      assert.deepEqual(await response.json(), { error: { code: 'unsupported', message: 'my-qwen does not accept image input', type: 'invalid_request_error' } });
      assert.equal(host.seen.length, 0);
    }
  } finally {
    await operator.close();
    await host.close();
  }
});


test('a server that needs a session is sent the gateway\'s own ID for it, and other servers are sent none', async () => {
  const host = await upstream();
  const server = { baseUrl: `http://vllm.test:${host.port}`, upstreamModelId: 'invented-upstream' };
  const { app, operator, named } = gateway(host.port, [{ ...server, publicModelId: 'sessioned', sessionHeader: 'x-opencode-session' }, { ...server, publicModelId: 'plain' }]);
  const sent = async (content: string, headers: Record<string, string> = {}, model = 'sessioned', token = 'master') => {
    const response = await app.request(chat(token, { model, messages: [{ role: 'user', content }] }, headers));
    assert.equal(response.status, 200, await response.text());
    return host.seen.at(-1)!.headers;
  };
  try {
    for (const name of ['x-opencode-session', 'x-claude-code-session-id', 'x-session-id']) {
      const first = await sent('first turn', { [name]: 'client-session' });
      assert.match(String(first['x-opencode-session']), /^ses_[0-9a-f]{32}$/, name);
      assert.doesNotMatch(JSON.stringify(first), /client-session/, 'the client\'s own ID stays in the gateway');
      assert.equal((await sent('a later turn', { [name]: 'client-session' }))['x-opencode-session'], first['x-opencode-session'], name);
      assert.notEqual((await sent('first turn', { [name]: 'another-session' }))['x-opencode-session'], first['x-opencode-session'], name);
      assert.notEqual((await sent('first turn', { [name]: 'client-session' }, 'sessioned', named))['x-opencode-session'], first['x-opencode-session'], 'two keys never share a session');
    }
    const unnamed = (await sent('hello'))['x-opencode-session'];
    assert.match(String(unnamed), /^ses_[0-9a-f]{32}$/);
    assert.equal((await sent('hello'))['x-opencode-session'], unnamed);
    assert.notEqual((await sent('goodbye'))['x-opencode-session'], unnamed);
    assert.equal((await sent('hello', { 'x-opencode-session': 'client-session' }, 'plain'))['x-opencode-session'], undefined);
  } finally {
    await operator.close();
    await host.close();
  }
});

test('an operator model is never reachable across dialects or by a key that does not name it', async () => {
  const host = await upstream();
  const { app, operator, unrestricted, named } = gateway(host.port);
  try {
    const messages = await app.request(new Request('http://gateway.test/v1/messages', {
      method: 'POST', headers: { authorization: 'Bearer master', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'my-qwen', max_tokens: 16, messages: [{ role: 'user', content: 'Hi' }] }),
    }));
    assert.equal(messages.status, 404, await messages.clone().text());
    const responses = await app.request(new Request('http://gateway.test/v1/responses', {
      method: 'POST', headers: { authorization: 'Bearer master', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'my-qwen', input: 'Hi' }),
    }));
    assert.equal(responses.status, 404, await responses.clone().text());
    assert.equal((await app.request(chat(unrestricted, { model: 'my-qwen', messages: [{ role: 'user', content: 'Hi' }] }))).status, 403, 'an implicit all-models grant does not reach unreviewed models');
    assert.equal((await app.request(chat(named, { model: 'my-qwen', messages: [{ role: 'user', content: 'Hi' }] }))).status, 200);
    assert.equal(host.seen.length, 1);
  } finally {
    await operator.close();
    await host.close();
  }
});


test('discovery lists an operator model as unreviewed, only to the master key and keys that name it', async () => {
  const host = await upstream();
  const { app, operator, unrestricted, named } = gateway(host.port);
  const models = async (token: string) => ((await (await app.request(new Request('http://gateway.test/v1/models', { headers: { authorization: `Bearer ${token}` } }))).json()) as { data: { id: string; trust?: string }[] }).data;
  try {
    assert.deepEqual((await models('master')).filter((entry) => entry.id === 'my-qwen'), [{ id: 'my-qwen', object: 'model', client_dialect_id: 'openai.chat-completions', trust: 'unreviewed' }]);
    assert.equal((await models(unrestricted)).some((entry) => entry.id === 'my-qwen'), false);
    assert.deepEqual((await models(named)).map((entry) => entry.id), ['my-qwen']);
    assert.ok((await models('master')).filter((entry) => entry.trust === undefined).length > 0, 'reviewed rows are unchanged');
    const inventory = (await (await app.request(new Request('http://gateway.test/v1/compiled/groups', { headers: { authorization: 'Bearer master' } }))).json()) as { data: { tenantId: string }[]; unreviewed: { tenantId: string; trust: string }[] };
    assert.ok(inventory.data.every((entry) => entry.tenantId === 'production'));
    assert.deepEqual(inventory.unreviewed.map((entry) => [entry.tenantId, entry.trust]), [['operator', 'unreviewed']]);
    assert.ok(inventory.unreviewed.every((entry) => !('addedAt' in entry)), 'a custom model has no catalogue day');
    assert.doesNotMatch(JSON.stringify(inventory), /vllm\.test/u, 'the inventory never carries the base URL');
  } finally {
    await operator.close();
    await host.close();
  }
});


test('a custom model ignores x-tokedex-provider-order but refuses a malformed one', async () => {
  const host = await upstream();
  const { app, operator } = gateway(host.port);
  try {
    const body = { model: 'my-qwen', messages: [{ role: 'user', content: 'Hi' }] };
    // An order is a preference with no reviewed provider to put first here, so even an id no provider has is dropped.
    for (const order of ['fireworks', 'fixture-nowhere, deepinfra']) {
      const response = await app.request(chat('master', body, { 'x-tokedex-provider-order': order }));
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal(response.headers.get('x-tokedex-provider'), 'operator');
    }
    const malformed = await app.request(chat('master', body, { 'x-tokedex-provider-order': 'Not An Id' }));
    assert.equal(malformed.status, 400);
    assert.equal(((await malformed.json()) as { error: { param?: string } }).error.param, 'x-tokedex-provider-order');
    assert.equal(host.seen.length, 2, 'the malformed order reached no endpoint');
  } finally {
    await operator.close();
    await host.close();
  }
});

test('an operator response discloses its provider, upstream model and deployment, and its audit record keeps the upstream body', async () => {
  const host = await upstream();
  const audited: SourceRecord[] = [];
  const { app, operator } = gateway(host.port, undefined, (record) => { audited.push(record); });
  try {
    const [deploymentId] = [...operator.authority!.deployments.keys()];
    assert.match(deploymentId ?? '', /^operator-[0-9a-f]{16}$/u);
    const buffered = await app.request(chat('master', { model: 'my-qwen', messages: [{ role: 'user', content: 'Hi' }] }));
    assert.equal(buffered.status, 200, await buffered.clone().text());
    const streamed = await app.request(chat('master', { model: 'my-qwen', stream: true, messages: [{ role: 'user', content: 'Hi' }] }));
    assert.equal(streamed.status, 200);
    await streamed.text();
    for (const response of [buffered, streamed]) {
      assert.equal(response.headers.get('x-tokedex-provider'), 'operator');
      assert.equal(response.headers.get('x-tokedex-model'), 'Qwen/Qwen2.5-7B-Instruct');
      assert.equal(response.headers.get('x-tokedex-deployment'), deploymentId);
      const headers = JSON.stringify([...response.headers.entries()]);
      assert.equal(headers.includes('vllm.test') || headers.includes('operator-secret') || headers.includes('AA_OPERATOR_KEY_VLLM'), false, headers);
    }
    assert.deepEqual(audited.map((record) => record.provider), ['operator', 'operator']);
    assert.equal((audited[0]?.originalResponse as { id?: string } | undefined)?.id, 'chatcmpl-operator');
    assert.ok(Array.isArray(audited[1]?.originalResponse) && audited[1].originalResponse.length === 2, 'the streamed record keeps both native chunks');
  } finally {
    await operator.close();
    await host.close();
  }
});



test('stored same-id malformed neighbors preserve every positional disabled status', async () => {
  const installed = testCatalogueInstalledAuthority();
  const reviewed = testCatalogue().compiled.deploymentGroups.find((group) => !group.publicModelId.startsWith('aa/'))!.publicModelId;
  for (const id of ['same-invented-id', reviewed]) {
    const pending = { publicModelId: id, protocol: 'openai.chat-completions' as const, baseUrl: 'https://synthetic.invalid', upstreamModelId: 'invented', listed: true, price: { free: true as const } };
    const claim = startOperatorQualification(pending, { revision: operatorDeclarationRevision(pending), credentialBinding: 'none', runId: '00000000-0000-0000-0000-000000000001', capNanoUsd: 1_000_000 });
    const enabled = finishOperatorQualification(claim, { runId: claim.qualification!.runId!, credentialBinding: 'none', completedAt: 1 });
    for (const valid of [pending, finishOperatorQualification(claim, { runId: claim.qualification!.runId!, credentialBinding: 'none', completedAt: 1, failure: 'interrupted' }), { ...enabled, upstreamModelId: 'stale-upstream' }]) {
      for (const entries of [[{ publicModelId: id }, valid], [valid, { publicModelId: id }]]) {
        const state = initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } } }, installed, undefined, entries);
        const deps = createCompiledGatewayDepsFromStore({ state, baseEnv: ENV, authority: installed.authority, operatorModels: { policy: POLICY } });
        try {
          const statuses = deps.operator!.models;
          assert.equal(statuses.length, 2);
          assert.ok(statuses.every((entry) => entry !== undefined && entry !== null && entry.status === 'disabled'), JSON.stringify(statuses));
          assert.deepEqual(statuses.map((entry) => entry.problem?.code), entries.map((entry) => 'protocol' in entry
            ? id === reviewed ? 'reviewed_address_collision' : 'qualification' in valid && valid.qualification?.status === 'enabled' ? 'stale_qualification' : 'qualification_required' : 'invalid_declaration'));
        } finally { await deps.operator?.close?.(); }
      }
    }
  }
});

test('each native ingress serves history, streaming, tools and local Responses continuation', async () => {
  const seen: { path: string; headers: IncomingHttpHeaders; body: Record<string, unknown> }[] = [];
  const paths = ['/v1/chat/completions', '/v1/responses', '/v1/messages'];
  let qualificationMode: 'normal' | 'old-tool-token' | 'wrong-tool' | 'wrong-history' | 'malformed' | 'auth-fail' | 'truncated' | 'missing-usage' | 'bad-usage' | 'stream-missing-usage' | 'slow' | 'stream-error' = 'normal';
  let cancelSlow: (() => void) | undefined;
  const server = createServer((incoming, outgoing) => {
    let text = '';
    incoming.on('data', (chunk: Buffer) => { text += chunk.toString('utf8'); });
    incoming.on('end', () => {
      const path = incoming.url!;
      const body = JSON.parse(text) as Record<string, unknown>;
      const ordinal = seen.filter((entry) => entry.path === path).length;
      seen.push({ path, headers: incoming.headers, body });
      const token = /(?:code exactly: |no punctuation: |with token )([a-f0-9]{8})/u.exec(text)?.[1];
      // Only the actual tool-result payload may supply the fourth reply.
      const rawItems = body['messages'] ?? body['input'];
      const items = (Array.isArray(rawItems) ? rawItems : []) as Record<string, unknown>[];
      const payload = path === paths[1] ? items.find((item) => item['type'] === 'function_call_output')?.['output']
        : path === paths[0] ? items.find((item) => item['role'] === 'tool')?.['content']
          : items.flatMap((item) => Array.isArray(item['content']) ? item['content'] as Record<string, unknown>[] : []).find((block) => block['type'] === 'tool_result')?.['content'];
      const result = typeof payload === 'string' && payload.startsWith('{') ? (JSON.parse(payload) as { result?: string }).result : undefined;
      const reply = qualificationMode === 'wrong-history' ? 'ignored history' : (qualificationMode === 'old-tool-token' ? token : result ?? token) ?? 'synthetic reply';
      if (qualificationMode === 'malformed' || qualificationMode === 'auth-fail') {
        outgoing.statusCode = qualificationMode === 'auth-fail' ? 401 : 200;
        outgoing.setHeader('content-type', 'application/json');
        outgoing.end(qualificationMode === 'malformed' ? '{invalid' : '{"error":{"message":"provider-secret-sentinel"}}');
        return;
      }
      const tool = token === undefined ? ordinal === 2 : body['tools'] !== undefined && !/"(?:tool_call_id|function_call_output|tool_result)"/u.test(text);
      const toolName = token === undefined ? 'qualify_echo' : qualificationMode === 'wrong-tool' ? 'synthetic_wrong_tool' : 'qualification_echo';
      const args = token === undefined ? { value: 'ok' } : { token };
      const model = body['model'];
      const usageFor = (value: Record<string, number>) => qualificationMode === 'missing-usage' || (qualificationMode === 'stream-missing-usage' && body['stream'] === true)
        ? undefined : qualificationMode === 'bad-usage' ? Object.fromEntries(Object.keys(value).map((key) => [key, -1])) : value;
      const message = { id: 'msg_synthetic', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: reply, annotations: [] }] };
      const responses = { id: 'resp_synthetic', object: 'response', created_at: 1, model, status: 'completed', error: null, incomplete_details: null,
        output: tool ? [{ id: 'fc_synthetic', type: 'function_call', call_id: 'call_synthetic', name: toolName, arguments: JSON.stringify(args), status: 'completed' }] : [message],
        usage: usageFor({ input_tokens: 113, output_tokens: 17, total_tokens: 130 }) };
      const messages = { id: 'msg_synthetic', type: 'message', role: 'assistant', model,
        content: tool ? [{ type: 'tool_use', id: 'call_synthetic', name: toolName, input: args }] : [{ type: 'text', text: reply }],
        stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null, usage: usageFor({ input_tokens: 113, output_tokens: 17 }) };
      const chatMessage = tool ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_synthetic', type: 'function', function: { name: toolName, arguments: JSON.stringify(args) } }] } : { role: 'assistant', content: reply };
      const chatResult = { id: 'chatcmpl_synthetic', object: 'chat.completion', created: 1, model,
        choices: [{ index: 0, finish_reason: tool ? 'tool_calls' : 'stop', message: chatMessage }], usage: usageFor({ prompt_tokens: 113, completion_tokens: 17, total_tokens: 130 }) };
      if (body['stream'] !== true) {
        outgoing.setHeader('content-type', 'application/json');
        outgoing.end(JSON.stringify(path === paths[1] ? responses : path === paths[2] ? messages : chatResult));
        return;
      }
      outgoing.setHeader('content-type', 'text/event-stream');
      if (qualificationMode === 'slow') {
        outgoing.flushHeaders();
        cancelSlow?.();
        return;
      }
      if (qualificationMode === 'stream-error') {
        outgoing.end('event: error\ndata: {"error":{"type":"api_error","message":"provider-secret-sentinel"}}\n\n');
        return;
      }
      if (path === paths[1]) {
        const packets = [
          { type: 'response.created', sequence_number: 0, response: { ...responses, status: 'in_progress', output: [] } },
          { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...message, status: 'in_progress', content: [] } },
          { type: 'response.output_text.delta', sequence_number: 2, output_index: 0, item_id: message.id, content_index: 0, delta: reply, logprobs: [] },
          { type: 'response.output_item.done', sequence_number: 3, output_index: 0, item: message },
          { type: 'response.completed', sequence_number: 4, response: responses },
        ];
        outgoing.end((qualificationMode === 'truncated' ? packets.slice(0, -1) : packets).map((packet) => `event: ${packet.type}\ndata: ${JSON.stringify(packet)}\n\n`).join(''));
      } else if (path === paths[2]) {
        const packets = [
          { type: 'message_start', message: { ...messages, content: [], stop_reason: null, usage: usageFor({ input_tokens: 113, output_tokens: 0 }) } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: usageFor({ output_tokens: 17 }) }, { type: 'message_stop' },
        ];
        outgoing.end((qualificationMode === 'truncated' ? packets.slice(0, -2) : packets).map((packet) => `event: ${packet.type}\ndata: ${JSON.stringify(packet)}\n\n`).join(''));
      } else {
        const chunk = (delta: unknown, finish: string | null, usage?: unknown) => `data: ${JSON.stringify({ id: 'chatcmpl_synthetic', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }], ...(usage === undefined ? {} : { usage }) })}\n\n`;
        outgoing.end(`${chunk({ role: 'assistant', content: reply }, null)}${qualificationMode === 'truncated' ? '' : `${chunk({}, 'stop', chatResult.usage)}data: [DONE]\n\n`}`);
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const protocols = ['openai.chat-completions', 'openai.responses', 'anthropic.messages'] as const;
  const { app, operator, named } = gateway(port, protocols.map((protocol, index) => ({
    publicModelId: `native-${index}`, baseUrl: `http://vllm.test:${port}`, upstreamModelId: 'same-invented-upstream', protocol,
    ...(index === 2 ? { messages: { apiVersion: '2023-06-01', maxOutputTokens: 128 } } : { credential: { environment: 'AA_OPERATOR_KEY_VLLM' } }),
    headers: { 'User-Agent': 'example-gateway/1.0' }, sessionHeader: 'x-upstream-session',
  })));
  const post = (index: number, body: Record<string, unknown>, headers: Record<string, string> = {}, signal?: AbortSignal) => app.request(new Request(`http://gateway.test${paths[index]}`, {
    method: 'POST', headers: { authorization: 'Bearer master', 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    ...(signal === undefined ? {} : { signal }),
  }));
  try {
    for (let index = 0; index < paths.length; index++) {
      for (let wrong = 0; wrong < paths.length; wrong++) {
        if (wrong === index) continue;
        const response = await post(wrong, { model: `native-${index}`, ...(wrong === 1 ? { input: 'wrong dialect' } : { messages: [{ role: 'user', content: 'wrong dialect' }], max_tokens: 128 }) });
        assert.equal(response.status, 404, await response.text());
      }
    }
    assert.equal(seen.length, 0, 'all six wrong-dialect combinations make zero upstream calls');
    for (let index = 0; index < paths.length; index++) {
      const history = [{ role: 'user', content: 'remember alpha' }, { role: 'assistant', content: 'alpha remembered' }, { role: 'user', content: 'repeat alpha' }];
      const base = { model: `native-${index}`, ...(index === 1 ? { input: history, max_output_tokens: 128 } : { messages: history, max_tokens: 128 }) };
      const buffered = await post(index, base);
      assert.equal(buffered.status, 200, await buffered.clone().text());
      assert.equal(buffered.headers.get(TRUST_HEADER), 'unreviewed');
      assert.match(await buffered.text(), /synthetic reply/);
      const stream = await post(index, { ...base, stream: true });
      assert.equal(stream.status, 200, await stream.clone().text());
      const packets = await stream.text();
      assert.match(packets, /synthetic reply/);
      assert.match(packets, index === 1 ? /response.completed/ : index === 2 ? /message_stop/ : /\[DONE\]/);
      const schema = { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false };
      const tools = index === 0 ? [{ type: 'function', function: { name: 'qualify_echo', parameters: schema } }]
        : index === 1 ? [{ type: 'function', name: 'qualify_echo', parameters: schema }] : [{ name: 'qualify_echo', input_schema: schema }];
      const tool = await post(index, { ...base, tools });
      assert.equal(tool.status, 200, await tool.clone().text());
      const result = await tool.json() as { choices?: { message: unknown }[]; output?: unknown[]; content?: unknown[] };
      assert.match(JSON.stringify(result), /call_synthetic.*qualify_echo|qualify_echo.*call_synthetic/);
      const round = index === 0 ? { messages: [...history, result.choices![0]!.message, { role: 'tool', tool_call_id: 'call_synthetic', content: 'bounded tool result' }] }
        : index === 1 ? { input: [...history, ...result.output!, { type: 'function_call_output', call_id: 'call_synthetic', output: 'bounded tool result' }] }
          : { messages: [...history, { role: 'assistant', content: result.content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_synthetic', content: 'bounded tool result' }] }] };
      const completed = await post(index, { ...base, ...round, tools });
      assert.equal(completed.status, 200, await completed.clone().text());
      assert.match(await completed.text(), /synthetic reply/);
      assert.equal(seen.filter((entry) => entry.path === paths[index]).length, 4, 'exactly four upstream attempts, without fallback or retries');
    }
    assert.equal(new Set(seen.map((entry) => entry.headers['x-upstream-session'])).size, 1, 'every turn of one conversation names one session');
    for (const entry of seen) {
      assert.match(String(entry.headers['x-upstream-session']), /^ses_[0-9a-f]{32}$/);
      assert.equal(entry.headers['user-agent'], 'example-gateway/1.0');
      assert.equal(entry.body['model'], 'same-invented-upstream');
      assert.equal(entry.headers['anthropic-beta'], undefined);
      if (entry.path === paths[1]) assert.equal(entry.body['store'], false);
      if (entry.path === paths[2]) {
        assert.equal(entry.headers['x-api-key'], undefined, 'None auth never forwards the client placeholder');
        assert.equal(entry.headers.authorization, undefined);
        assert.equal(entry.headers['anthropic-version'], '2023-06-01');
        assert.doesNotMatch(JSON.stringify(entry.body), /cache_control|thinking|output_config/);
      } else assert.equal(entry.headers.authorization, 'Bearer operator-secret');
    }
    for (const controls of [{ previous_response_id: 'resp_not_stored' }, { background: true }, { conversation: 'conv_not_stored' }]) {
      assert.notEqual((await post(1, { model: 'native-1', input: 'refuse', ...controls })).status, 200);
    }
    assert.notEqual((await post(2, { model: 'native-2', max_tokens: 128, messages: [{ role: 'user', content: 'refuse' }] }, { 'anthropic-beta': 'unknown-beta' })).status, 200);
    assert.notEqual((await post(2, { model: 'native-2', max_tokens: 128, messages: [{ role: 'user', content: 'refuse' }] }, { 'anthropic-version': '2026-01-01' })).status, 200);
    assert.equal(seen.length, 12, 'state/beta/version refusals never dispatch');
    for (const stream of [false, true]) {
      const first = await post(1, { model: 'native-1', input: 'remember locally', store: true, stream });
      assert.equal(first.status, 200, await first.clone().text());
      const text = await first.text();
      const initial = stream
        ? text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)) as { type: string; response?: { id: string } }).find((event) => event.type === 'response.completed')!.response!
        : JSON.parse(text) as { id: string };
      const before: number = seen.length;
      const foreign = await post(1, { model: 'native-1', input: 'another owner', previous_response_id: initial.id }, { authorization: `Bearer ${named}` });
      assert.equal(foreign.status, 404, await foreign.clone().text());
      assert.equal(seen.length, before, 'local history belongs to the authenticated owner');
      const next = await post(1, { model: 'native-1', input: 'continue locally', previous_response_id: initial.id, stream });
      assert.equal(next.status, 200, await next.clone().text());
      await next.text();
      const body = seen.at(-1)!.body;
      assert.equal(body['store'], false);
      assert.equal(Object.hasOwn(body, 'previous_response_id'), false);
      assert.deepEqual((body['input'] as { role: string }[]).map((item) => item.role), ['user', 'assistant', 'user']);
    }
    const messagesBase = { model: 'native-2', max_tokens: 32, messages: [{ role: 'user', content: 'refuse' }] };
    for (const stream of [false, true]) {
      for (const controls of [
        { service_tier: 'priority' },
        { tools: [{ name: 'echo', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral', ttl: '1h' } }] },
        { tools: [{ name: 'echo', input_schema: { type: 'object' }, eager_input_streaming: true }] },
        { messages: [{ role: 'assistant', content: [{ type: 'text', text: 'cached', cache_control: { type: 'ephemeral' } }] }, { role: 'user', content: 'refuse' }] },
        { messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'call_old', name: 'echo', input: {} }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_old', content: 'result', cache_control: { type: 'ephemeral' } }] }] },
      ]) {
        const before: number = seen.length;
        const response = await post(2, { ...messagesBase, ...controls, stream });
        assert.notEqual(response.status, 200, await response.text());
        assert.equal(seen.length, before, 'unsupported retained-native controls never dispatch');
      }
      const application = { cache_control: 'application data', eager_input_streaming: 'application data', service_tier: 'application data' };
      const positive = await post(2, { ...messagesBase, stream,
        tools: [{ name: 'echo', input_schema: { type: 'object', properties: { cache_control: { type: 'string' }, eager_input_streaming: { type: 'string' }, service_tier: { type: 'string' } } } }],
        messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'call_previous', name: 'echo', input: application }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_previous', content: JSON.stringify(application) }] }],
      });
      assert.equal(positive.status, 200, await positive.clone().text());
      await positive.text();
      assert.ok(JSON.stringify(seen.at(-1)!.body).includes('application data'), 'schema and application JSON are not transport controls');
    }
    const emptyForms: { field: string; form: string; stream: boolean; status: number; dispatches: number }[] = [];
    for (const stream of [false, true]) {
      for (const value of [undefined, '', null]) {
        for (const field of ['system', 'tool_result.content']) {
          const before: number = seen.length;
          const body = field === 'system' ? { ...messagesBase, ...(value === undefined ? {} : { system: value }), stream }
            : { ...messagesBase, stream, tools: [{ name: 'echo', input_schema: { type: 'object' } }], messages: [
              { role: 'assistant', content: [{ type: 'tool_use', id: 'call_empty', name: 'echo', input: {} }] },
              { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_empty', ...(value === undefined ? {} : { content: value }) }] },
            ] };
          const response = await post(2, body);
          await response.text();
          emptyForms.push({ field, form: value === undefined ? 'omitted' : value === null ? 'null' : 'empty-string', stream,
            status: response.status, dispatches: seen.length - before });
        }
      }
    }
    assert.ok(emptyForms.every((entry) => entry.status === 200 && entry.dispatches === 1), JSON.stringify(emptyForms));
    for (const [index, protocol] of protocols.entries()) {
      const start: number = seen.length;
      const passed = await runNativeQualification({ publicModelId: `native-${index}`, protocol, signal: new AbortController().signal }, async (body) => {
        const response = await post(index, body);
        assert.equal(response.status, 200, await response.clone().text());
        return response;
      });
      assert.deepEqual(passed, { history: true, streaming: true, functionCall: true, functionResult: true, calls: 4 });
      assert.equal(seen.length - start, 4, 'the real native upstream receives exactly four qualification calls');
      const fourth = seen.at(-1)!.body;
      const resultNonce = /\\"result\\":\\"([a-f0-9]{8})\\"/u.exec(JSON.stringify(fourth))?.[1];
      assert.ok(resultNonce);
      assert.ok(!JSON.stringify(seen.slice(start, start + 3)).includes(resultNonce), 'the result nonce did not exist in any earlier request');
      for (const call of seen.slice(start)) assert.ok(Number(index === 1 ? call.body['max_output_tokens'] : call.body['max_tokens'] ?? call.body['max_completion_tokens']) <= 128);
      for (const mode of ['old-tool-token', 'wrong-tool', 'wrong-history', 'malformed', 'auth-fail', 'truncated', 'missing-usage', 'bad-usage', 'stream-missing-usage', 'stream-error'] as const) {
        qualificationMode = mode;
        const before: number = seen.length;
        const attempted = mode === 'old-tool-token' ? 4 : mode === 'wrong-tool' ? 3 : mode === 'truncated' || mode === 'stream-missing-usage' || mode === 'stream-error' ? 2 : 1;
        await assert.rejects(runNativeQualification({ publicModelId: `native-${index}`, protocol, signal: new AbortController().signal }, async (body) => post(index, body)),
          (error: unknown) => error instanceof NativeQualificationFailure && error.failure === 'protocol_mismatch' && error.failedCheck === ['history', 'streaming', 'function_call', 'function_result'][attempted - 1] && !/provider-secret-sentinel/u.test(error.message));
        assert.equal(seen.length - before, attempted, 'a failure is never retried and never continues the suite');
      }
      qualificationMode = 'normal';
      const abort = new AbortController();
      const before: number = seen.length;
      await assert.rejects(runNativeQualification({ publicModelId: `native-${index}`, protocol, signal: abort.signal }, async (body) => {
        const response = await post(index, body); abort.abort(); return response;
      }), (error: unknown) => error instanceof DOMException && error.name === 'AbortError');
      assert.equal(seen.length - before, 1, 'synthetic cancellation causes no subsequent upstream call');
      const inFlight = new AbortController();
      qualificationMode = 'slow';
      cancelSlow = () => inFlight.abort();
      const slowStart: number = seen.length;
      await assert.rejects(runNativeQualification({ publicModelId: `native-${index}`, protocol, signal: inFlight.signal }, async (body) => post(index, body, {}, inFlight.signal)),
        (error: unknown) => error instanceof DOMException && error.name === 'AbortError');
      assert.equal(seen.length - slowStart, 2, 'cancelling the in-flight native stream prevents the function and completion requests');
      cancelSlow = undefined;
      qualificationMode = 'normal';
    }
    const rawStart: number = seen.length;
    const nullable = await runNativeQualification({ publicModelId: 'native-nullable-response', protocol: 'openai.responses', signal: new AbortController().signal }, async (body) => {
      const response = await fetch(`http://127.0.0.1:${port}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (body['stream'] !== true) assert.equal((await response.clone().json() as { error: null }).error, null);
      return response;
    });
    assert.equal(nullable.calls, 4, 'standard HTTP Responses error:null/incomplete_details:null completes every native check');
    assert.equal(seen.length - rawStart, 4);
  } finally {
    await operator.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
