// A tool call the model returns writes a provider continuation lease. On the
// Postgres continuation backend that write once failed on the NUL bytes that
// join a compiled public group's namespace, so every tool-call reply ended in
// an internal error after its tool call had streamed.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { onTestFinished, test } from 'vitest';
import {
  createPostgresContinuationLeaseStore,
  createPostgresDatabase,
  createPostgresResponseContinuationStore,
  runMigrations,
} from '@tokedex/adapter-postgres';
import { createRedisClient, createRedisContinuationLeaseStore } from '@tokedex/adapter-redis';
import { createInMemoryContinuationLeaseStore, type ContinuationLeaseStore } from '@tokedex/core/ir';
import { testStaticAuthentication } from '../../../engine/src/catalogue/compiled-authentication.fixtures.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { mintVirtualKey } from '../auth/virtual-key-verifier.js';
import type { RequestLogEntry } from '../logging/logger.js';
import { createCompiledGatewayApp } from './app.js';
import { COMPILED_GATEWAY_TEST_INPUT, compiledGatewayTestValidator, createCompiledGatewayTestComposition } from './app.fixtures.js';
import { compiledAnthropicMessagesBinding, compiledOpenAiChatBinding, compiledResponsesBinding } from './standard-bindings.js';

const url = process.env.TOKEDEX_TEST_DATABASE_URL;
const ENV = { TOKEDEX_VERIFIER_ROOT: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' };
const MODEL = 'fixture/fixture-openai-chat-none-tools';
const CALL = { id: 'call_lookup', type: 'function', function: { name: 'lookup', arguments: '{"city":"Paris"}' } } as const;
const USAGE = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };

function chunk(choices: unknown[], extra: Record<string, unknown> = {}): string {
  return `data: ${JSON.stringify({ id: 'chatcmpl-tool', object: 'chat.completion.chunk', created: 1, model: MODEL, choices, ...extra })}\n\n`;
}

const upstream: typeof fetch = async (_input, init) => {
  const body = JSON.parse(String(init?.body)) as { readonly stream?: boolean };
  if (body.stream !== true) {
    return Response.json({
      id: 'chatcmpl-tool', object: 'chat.completion', created: 1, model: MODEL,
      choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [CALL] } }],
      usage: USAGE,
    });
  }
  const sse = [
    chunk([{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: CALL.id, type: 'function', function: { name: CALL.function.name, arguments: '' } }] }, finish_reason: null }]),
    chunk([{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: CALL.function.arguments } }] }, finish_reason: null }]),
    chunk([{ index: 0, delta: {}, finish_reason: 'tool_calls' }]),
    chunk([], { usage: USAGE }),
    'data: [DONE]\n\n',
  ].join('');
  return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
};

for (const key of ['master', 'virtual'] as const) {
  for (const stream of [false, true]) {
    test(`a ${stream ? 'streamed' : 'buffered'} Chat tool call reply on Postgres continuation stores succeeds (${key} key)`,
      async (t) => {
        const schema = `tool_lease_${randomBytes(6).toString('hex')}`;
        const database = createPostgresDatabase({ url: url!, schema, poolMax: 2 });
        onTestFinished(async () => {
          await database.db.schema.dropSchema(schema).ifExists().cascade().execute();
          await database.close();
        });
        await runMigrations(database.db, schema, 'auto');
        const validated = compiledGatewayTestValidator.validate(COMPILED_GATEWAY_TEST_INPUT);
        const virtual = mintVirtualKey(0, ENV);
        const logs: RequestLogEntry[] = [];
        const { app } = createCompiledGatewayApp({
          compiled: {
            input: COMPILED_GATEWAY_TEST_INPUT,
            composition: createCompiledGatewayTestComposition(),
            ports: {
              authentication: testStaticAuthentication(),
              continuationStore: createPostgresContinuationLeaseStore(database.db),
              fetchImpl: upstream,
            },
          },
          bindings: [compiledOpenAiChatBinding(), compiledResponsesBinding(), compiledAnthropicMessagesBinding()],
          tenantId: validated.tenantId,
          authEnv: ENV,
          auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) }, virtualKeys: [virtual.entry] },
          responseContinuationStore: createPostgresResponseContinuationStore(database.db),
          logger: (entry) => { logs.push(entry); },
        });
        const token = key === 'master' ? 'master' : virtual.token;
        const response = await app.request('/v1/chat/completions', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            model: MODEL, stream, messages: [{ role: 'user', content: 'Weather in Paris?' }],
            tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }],
          }),
        });
        const wire = await response.text();
        assert.equal(response.status, 200, wire);
        assert.doesNotMatch(wire, /internal_error|"error"/u);
        assert.match(wire, /"name":"lookup"/u);
        assert.match(wire, stream ? /"finish_reason":"tool_calls"[\s\S]*data: \[DONE\]/u : /"finish_reason":"tool_calls"/u);
        assert.deepEqual(logs.map((entry) => entry.error), [undefined], 'the request log records no error');
      });
  }
}

// A request whose last user message carries no tool result restores the
// signed state of every earlier tool call from the ledger in one lookup. A
// long agent conversation names more calls than one lease's 64 keys, which
// the shared stores once refused as an internal error before dispatch.
const redisUrl = process.env.TOKEDEX_TEST_REDIS_URL;
const BACKENDS = [
  { name: 'in-memory', skip: false as const },
  { name: 'postgres', skip: false as const },
  { name: 'redis', skip: false as const },
] as const;

for (const backend of BACKENDS) {
  for (const stream of [true, false]) {
    test(`a ${stream ? 'streamed' : 'buffered'} Messages turn after 71 history tool calls looks them all up without failing on ${backend.name} continuation stores`,
      async (t) => {
        let continuationStore: ContinuationLeaseStore;
        if (backend.name === 'postgres') {
          const schema = `tool_lease_${randomBytes(6).toString('hex')}`;
          const database = createPostgresDatabase({ url: url!, schema, poolMax: 2 });
          onTestFinished(async () => {
            await database.db.schema.dropSchema(schema).ifExists().cascade().execute();
            await database.close();
          });
          await runMigrations(database.db, schema, 'auto');
          continuationStore = createPostgresContinuationLeaseStore(database.db);
        } else if (backend.name === 'redis') {
          const keyPrefix = `aa-test:${randomBytes(4).toString('hex')}:`;
          const client = createRedisClient({ url: redisUrl!, keyPrefix });
          onTestFinished(async () => {
            const keys = await client.redis.keys(`${keyPrefix}*`);
            if (keys.length > 0) await client.redis.del(...keys.map((key) => key.slice(keyPrefix.length)));
            await client.close();
          });
          continuationStore = createRedisContinuationLeaseStore(client);
        } else {
          continuationStore = createInMemoryContinuationLeaseStore();
        }
        const lookups: number[] = [];
        const counted: ContinuationLeaseStore = {
          put: (lease) => continuationStore.put(lease),
          resolve: (lookup) => { lookups.push(lookup.keys.length); return continuationStore.resolve(lookup); },
          consume: (lookup) => continuationStore.consume(lookup),
        };
        const validated = compiledGatewayTestValidator.validate(COMPILED_GATEWAY_TEST_INPUT);
        const logs: RequestLogEntry[] = [];
        const { app } = createCompiledGatewayApp({
          compiled: {
            input: COMPILED_GATEWAY_TEST_INPUT,
            composition: createCompiledGatewayTestComposition(),
            ports: { authentication: testStaticAuthentication(), continuationStore: counted, fetchImpl: upstream },
          },
          bindings: [compiledOpenAiChatBinding(), compiledResponsesBinding(), compiledAnthropicMessagesBinding()],
          tenantId: validated.tenantId,
          authEnv: ENV,
          auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } },
          logger: (entry) => { logs.push(entry); },
        });
        // The shape of a long coding-agent session: each assistant turn opens
        // with an unsigned thinking block, its tool ids are short and not
        // Anthropic's, and the newest user message is plain text.
        const tools = ['Bash', 'Read', 'Edit', 'Grep'];
        const messages: unknown[] = [{ role: 'user', content: 'Start' }];
        let call = 0;
        for (let turn = 0; turn < 42; turn += 1) {
          const ids = Array.from({ length: turn < 28 ? 2 : 1 }, () => `${tools[call % tools.length]}_${call++}_${turn}a1b2c3`);
          messages.push(
            { role: 'assistant', content: [{ type: 'thinking', thinking: `step ${turn}`, signature: '' }, ...ids.map((id) => ({ type: 'tool_use', id, name: 'lookup', input: { city: 'Paris' } }))] },
            { role: 'user', content: ids.map((id) => ({ type: 'tool_result', tool_use_id: id, content: 'ok' })) },
          );
        }
        // A tool id over the per-key bound could never have been stored, so
        // it restores nothing rather than failing the request.
        const oversized = `Bash_70_${'x'.repeat(9_000)}`;
        messages.push(
          { role: 'assistant', content: [{ type: 'thinking', thinking: 'long id', signature: '' }, { type: 'tool_use', id: oversized, name: 'lookup', input: { city: 'Paris' } }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: oversized, content: 'ok' }] },
        );
        messages.push(
          { role: 'assistant', content: [{ type: 'thinking', thinking: 'done', signature: '' }, { type: 'text', text: 'Done.' }] },
          { role: 'user', content: 'Next task' },
        );
        assert.equal(call, 70);
        const response = await app.request('/v1/messages', {
          method: 'POST',
          headers: { authorization: 'Bearer master', 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'fixture/fixture-openai-chat-only', max_tokens: 64, stream, messages,
            tools: [{ name: 'lookup', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }],
          }),
        });
        const wire = await response.text();
        assert.equal(response.status, 200, wire);
        assert.doesNotMatch(wire, /internal_error|"type":"error"/u);
        assert.ok(lookups.includes(71), `one lookup names every earlier call: ${lookups.join(',')}`);
        assert.deepEqual(logs.map((entry) => entry.error), [undefined], 'the request log records no error');
      });
  }
}

// One reply can open more continuation state than a shared store keeps: more
// tool calls than one lease's keys, a key over its size bound, or more bytes
// than one lease's total. The store refuses that write, and the client gets
// the typed refusal, not an internal error. A buffered reply refuses with
// 413; a stream whose 200 has already been sent ends with the dialect's error
// event.
const OVERSIZED_REPLIES = [
  { name: 'more tool calls than one lease holds', ids: Array.from({ length: 65 }, (_, index) => `Bash_${index}_a1b2c3`) },
  { name: 'a tool call id over the key bound', ids: [`Bash_0_${'x'.repeat(9_000)}`] },
  { name: 'more bytes than one lease holds', ids: Array.from({ length: 20 }, (_, index) => `Bash_${index}_${'x'.repeat(4_000)}`) },
] as const;

function toolCallsUpstream(ids: readonly string[], dispatched: { count: number }): typeof fetch {
  return async (_input, init) => {
    dispatched.count += 1;
    const body = JSON.parse(String(init?.body)) as { readonly stream?: boolean };
    const calls = ids.map((id) => ({ id, type: 'function', function: { name: 'lookup', arguments: '{"city":"Paris"}' } }));
    if (body.stream !== true) {
      return Response.json({
        id: 'chatcmpl-tool', object: 'chat.completion', created: 1, model: MODEL,
        choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: calls } }],
        usage: USAGE,
      });
    }
    const sse = [
      chunk([{ index: 0, delta: { role: 'assistant', tool_calls: calls.map((value, index) => ({ index, ...value })) }, finish_reason: null }]),
      chunk([{ index: 0, delta: {}, finish_reason: 'tool_calls' }]),
      chunk([], { usage: USAGE }),
      'data: [DONE]\n\n',
    ].join('');
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
}

for (const backend of BACKENDS.filter((value) => value.name !== 'in-memory')) {
  for (const reply of OVERSIZED_REPLIES) {
    for (const stream of [false, true]) {
      test(`a ${stream ? 'streamed' : 'buffered'} Messages reply with ${reply.name} is refused as continuation_too_large on ${backend.name} continuation stores`,
        async (t) => {
          let continuationStore: ContinuationLeaseStore;
          if (backend.name === 'postgres') {
            const schema = `tool_lease_${randomBytes(6).toString('hex')}`;
            const database = createPostgresDatabase({ url: url!, schema, poolMax: 2 });
            onTestFinished(async () => {
              await database.db.schema.dropSchema(schema).ifExists().cascade().execute();
              await database.close();
            });
            await runMigrations(database.db, schema, 'auto');
            continuationStore = createPostgresContinuationLeaseStore(database.db);
          } else {
            const keyPrefix = `aa-test:${randomBytes(4).toString('hex')}:`;
            const client = createRedisClient({ url: redisUrl!, keyPrefix });
            onTestFinished(async () => {
              const keys = await client.redis.keys(`${keyPrefix}*`);
              if (keys.length > 0) await client.redis.del(...keys.map((key) => key.slice(keyPrefix.length)));
              await client.close();
            });
            continuationStore = createRedisContinuationLeaseStore(client);
          }
          const dispatched = { count: 0 };
          const validated = compiledGatewayTestValidator.validate(COMPILED_GATEWAY_TEST_INPUT);
          const logs: RequestLogEntry[] = [];
          const { app } = createCompiledGatewayApp({
            compiled: {
              input: COMPILED_GATEWAY_TEST_INPUT,
              composition: createCompiledGatewayTestComposition(),
              ports: { authentication: testStaticAuthentication(), continuationStore, fetchImpl: toolCallsUpstream(reply.ids, dispatched) },
            },
            bindings: [compiledOpenAiChatBinding(), compiledResponsesBinding(), compiledAnthropicMessagesBinding()],
            tenantId: validated.tenantId,
            authEnv: ENV,
            auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } },
            logger: (entry) => { logs.push(entry); },
          });
          const response = await app.request('/v1/messages', {
            method: 'POST',
            headers: { authorization: 'Bearer master', 'content-type': 'application/json' },
            body: JSON.stringify({
              model: 'fixture/fixture-openai-chat-only', max_tokens: 64, stream, messages: [{ role: 'user', content: 'Look up Paris' }],
              tools: [{ name: 'lookup', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }],
            }),
          });
          const wire = await response.text();
          const refusal = { type: 'error', error: { code: 'continuation_too_large', type: 'request_too_large', message: "this reply's continuation state exceeds what the router can keep for one turn (at most 64 tool calls, 8 KiB per tool call id and 64 KiB in total)" } };
          if (stream) {
            // The tool calls already streamed under a 200, so the refusal is
            // the stream's closing error event.
            assert.equal(response.status, 200, wire);
            const events = wire.trim().split('\n\n');
            assert.equal(events.at(-1), `event: error\ndata: ${JSON.stringify(refusal)}`);
          } else {
            assert.equal(response.status, 413, wire);
            assert.deepEqual(JSON.parse(wire), refusal);
          }
          assert.doesNotMatch(wire, /internal_error|Continuation lease/u);
          assert.deepEqual(logs.map((entry) => entry.error?.code), ['continuation_too_large']);
          assert.deepEqual(logs.map((entry) => entry.status), [stream ? 200 : 413]);
          assert.equal(dispatched.count, 1, 'a refused lease write does not dispatch again');
        });
    }
  }
}
