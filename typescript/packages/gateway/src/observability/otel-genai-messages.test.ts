// End-to-end: what a collector reads in the standard GenAI message attributes
// of a text-captured request, on each client API. The gateway serves all three
// through one canonical lifecycle, so the attributes must come from the
// canonical request and result it records, in the OpenTelemetry GenAI message
// shape (`role` plus typed `parts`).

import { strict as assert } from 'node:assert';
import { describe, it } from 'vitest';
import { accessHarness, MASTER_AUTH } from '../access/control-plane.fixtures.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';
import { createTestCompiledApp, openAiChatModel, testProviderEnv } from '../compiled/test-gateway.fixtures.js';
import type { GatewayConfig } from '../config/types.js';
import { testEnv } from '../test-env.fixtures.js';
import { createObservabilityRecorder } from './observability-recorder.js';
import type { OtelExportPayload } from './otel.js';
import { createEmbeddedObservability } from './store/index.js';

const ENV = testEnv({ OPENAI_API_KEY: 'sk-test' });
const installed = defaultTestAuthority();
// One model on the OpenAI Chat wire upstream, addressed on every client API.
const MODEL = openAiChatModel(installed, ['openai.chat-completions', 'openai.responses', 'anthropic.messages']);
const CONFIG: GatewayConfig = { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } };

const SYSTEM = 'GENAI_SYSTEM_SENTINEL';
const PROMPT = 'GENAI_PROMPT_SENTINEL';
const REPLY = 'GENAI_REPLY_SENTINEL';
const TOOL_RESULT = 'GENAI_TOOL_RESULT_SENTINEL';
const TOOL = 'lookup_order';
const CALL_ID = 'call_genai_1';
const TOOL_ARGUMENTS = { order: 'GENAI_ARGUMENT_SENTINEL' };
const SENTINELS = [SYSTEM, PROMPT, REPLY, TOOL_RESULT, TOOL_ARGUMENTS.order];
const TEXT = { 'x-tokedex-trace-text': 'true' };
const USAGE = { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 };

type Json = Record<string, unknown>;
type Upstream = () => Response;

const upstreamText: Upstream = () => Response.json({
  id: 'up', model: MODEL, usage: USAGE,
  choices: [{ index: 0, message: { role: 'assistant', content: REPLY }, finish_reason: 'stop' }],
});

const upstreamToolCall: Upstream = () => Response.json({
  id: 'up', model: MODEL, usage: USAGE,
  choices: [{
    index: 0, finish_reason: 'tool_calls',
    message: { role: 'assistant', content: null, tool_calls: [{ id: CALL_ID, type: 'function', function: { name: TOOL, arguments: JSON.stringify(TOOL_ARGUMENTS) } }] },
  }],
});

const upstreamStream: Upstream = () => {
  const chunk = (delta: Json, finish: string | null, extra: Json = {}): string =>
    `data: ${JSON.stringify({ id: 'up', object: 'chat.completion.chunk', model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
  return new Response(
    chunk({ role: 'assistant', content: REPLY }, null) + chunk({}, 'stop') +
      `data: ${JSON.stringify({ id: 'up', object: 'chat.completion.chunk', model: MODEL, choices: [], usage: USAGE })}\n\n` + 'data: [DONE]\n\n',
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  );
};

interface ClientApi {
  readonly name: string;
  readonly path: string;
  /** A first turn: a system prompt and one user message. */
  readonly ask: Json;
  /** The same turn offering one tool. */
  readonly askWithTool: Json;
  /** The turn after the model called the tool: its call and the tool's result. */
  readonly answerTool: Json;
}

const PARAMETERS = { type: 'object', properties: { order: { type: 'string' } }, required: ['order'] };

const APIS: readonly ClientApi[] = [
  {
    name: 'Chat Completions',
    path: '/v1/chat/completions',
    ask: { model: MODEL, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: PROMPT }] },
    askWithTool: {
      model: MODEL, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: PROMPT }],
      tools: [{ type: 'function', function: { name: TOOL, parameters: PARAMETERS } }],
    },
    answerTool: {
      model: MODEL,
      messages: [
        { role: 'user', content: PROMPT },
        { role: 'assistant', content: null, tool_calls: [{ id: CALL_ID, type: 'function', function: { name: TOOL, arguments: JSON.stringify(TOOL_ARGUMENTS) } }] },
        { role: 'tool', tool_call_id: CALL_ID, content: TOOL_RESULT },
      ],
      tools: [{ type: 'function', function: { name: TOOL, parameters: PARAMETERS } }],
    },
  },
  {
    name: 'Responses',
    path: '/v1/responses',
    ask: { model: MODEL, instructions: SYSTEM, input: PROMPT },
    askWithTool: { model: MODEL, instructions: SYSTEM, input: PROMPT, tools: [{ type: 'function', name: TOOL, parameters: PARAMETERS }] },
    answerTool: {
      model: MODEL,
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: PROMPT }] },
        { type: 'function_call', call_id: CALL_ID, name: TOOL, arguments: JSON.stringify(TOOL_ARGUMENTS) },
        { type: 'function_call_output', call_id: CALL_ID, output: TOOL_RESULT },
      ],
      tools: [{ type: 'function', name: TOOL, parameters: PARAMETERS }],
    },
  },
  {
    name: 'Messages',
    path: '/v1/messages',
    ask: { model: MODEL, max_tokens: 64, system: SYSTEM, messages: [{ role: 'user', content: PROMPT }] },
    askWithTool: {
      model: MODEL, max_tokens: 64, system: SYSTEM, messages: [{ role: 'user', content: PROMPT }],
      tools: [{ name: TOOL, input_schema: PARAMETERS }],
    },
    answerTool: {
      model: MODEL, max_tokens: 64,
      messages: [
        { role: 'user', content: PROMPT },
        { role: 'assistant', content: [{ type: 'tool_use', id: CALL_ID, name: TOOL, input: TOOL_ARGUMENTS }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: CALL_ID, content: TOOL_RESULT }] },
      ],
      tools: [{ name: TOOL, input_schema: PARAMETERS }],
    },
  },
];

interface Exported {
  readonly payload: OtelExportPayload;
  readonly attributes: Readonly<Record<string, string | undefined>>;
}

/** One request through a fresh gateway; resolves with the span its collector received. */
async function exportedSpan(
  api: ClientApi, body: Json, upstream: Upstream,
  options: { readonly serverTextCapture: boolean; readonly headers?: Record<string, string> },
): Promise<Exported> {
  const payloads: OtelExportPayload[] = [];
  const app = createTestCompiledApp({
    installed,
    config: CONFIG,
    env: { ...ENV, ...testProviderEnv(installed) },
    fetchImpl: async () => upstream(),
    observability: createObservabilityRecorder({
      serverTextCapture: options.serverTextCapture,
      otelDrains: [{ export: (payload) => void payloads.push(payload) }],
    }),
  });
  const response = await app.request(api.path, {
    method: 'POST',
    headers: { Authorization: 'Bearer master', 'Content-Type': 'application/json', ...options.headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  // The export follows the response.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(payloads.length, 1, 'one span per provider call');
  const payload = payloads[0]!;
  const span = payload.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
  return { payload, attributes: Object.fromEntries(span.attributes.map((attribute) => [attribute.key, attribute.value.stringValue])) };
}

function messages(exported: Exported, key: string): unknown {
  const value = exported.attributes[key];
  assert.notEqual(value, undefined, `${key} is exported`);
  return JSON.parse(value!);
}

const captured = { serverTextCapture: true, headers: TEXT };
const text = (content: string): Json => ({ type: 'text', content });
const toolCall = { type: 'tool_call', id: CALL_ID, name: TOOL, arguments: TOOL_ARGUMENTS };

it('redacts the active inference key from captured trace content and metadata before storage and export', async () => {
  const access = await accessHarness({ installed });
  const embedded = await createEmbeddedObservability({ path: ':memory:', captureText: true });
  try {
    const minted = await access.request('/control/v1/inference-keys', {
      method: 'POST', headers: { ...MASTER_AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'trace redaction fixture', allowedModels: [MODEL] }),
    });
    assert.equal(minted.status, 201);
    const { token } = await minted.json() as { token: string };
    const splitAt = Math.floor(token.length * 0.7);
    const fragments = [token.slice(0, splitAt), token.slice(splitAt)];
    const payloads: OtelExportPayload[] = [];
    let dispatched = '';
    const app = createTestCompiledApp({
      installed,
      config: CONFIG,
      env: { ...ENV, ...testProviderEnv(installed) },
      now: () => access.now,
      userManagement: { access: access.runtime.holder, limits: access.runtime.limits.gate },
      fetchImpl: async (input, init) => {
        dispatched = await new Request(input, init).text();
        if ((JSON.parse(dispatched) as { stream?: boolean }).stream === true) {
          // End before a completion event so only the adjacent deltas contain the credential.
          return new Response(fragments.map((text, index) => `data: ${JSON.stringify({
            id: 'split-up', object: 'chat.completion.chunk', model: MODEL,
            choices: [{ index: 0, delta: { ...(index === 0 ? { role: 'assistant' } : {}), content: text }, finish_reason: null }],
          })}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
        }
        return Response.json({
          id: 'up', model: MODEL, usage: USAGE,
          choices: [{ index: 0, message: { role: 'assistant', content: `${REPLY}: ${token}` }, finish_reason: 'stop' }],
        });
      },
      observability: createObservabilityRecorder({
        serverTextCapture: true,
        otelDrains: [embedded.drain, { export: (payload) => void payloads.push(payload) }],
      }),
    });
    const response = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': token, 'content-type': 'application/json', ...TEXT, 'x-tokedex-project-name': `project: ${token}` },
      body: JSON.stringify({ model: MODEL, max_tokens: 64, messages: [{ role: 'user', content: `${PROMPT}: ${token}` }] }),
    });
    assert.equal(response.status, 200);
    assert.ok(dispatched.includes(`${PROMPT}: ${token}`), 'the provider still receives the caller’s original prompt');
    assert.ok((await response.text()).includes(`${REPLY}: ${token}`), 'the caller still receives the provider’s original response');
    embedded.flush();
    assert.equal(payloads.length, 1);
    const stored = JSON.stringify([
      embedded.store.db.prepare('SELECT * FROM traces').all(),
      embedded.store.db.prepare('SELECT * FROM spans').all(),
      embedded.store.db.prepare('SELECT * FROM trace_events').all(),
    ]);
    for (const [destination, json] of [['SQLite', stored], ['OTLP', JSON.stringify(payloads[0])]] as const) {
      assert.equal(json.includes(token), false, `${destination} must omit the active key`);
      assert.ok(json.includes(`${PROMPT}: [redacted]`), `${destination} keeps unrelated prompt text`);
      assert.ok(json.includes(`${REPLY}: [redacted]`), `${destination} keeps unrelated reply text`);
      assert.ok(json.includes('project: [redacted]'), `${destination} keeps unrelated project text`);
    }

    const stream = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...TEXT },
      body: JSON.stringify({ model: MODEL, stream: true, messages: [{ role: 'user', content: PROMPT }] }),
    });
    assert.equal(stream.status, 200);
    const streamed = await stream.text();
    assert.ok(fragments.every((fragment) => streamed.includes(fragment)), 'credential fragments remain intact in the live client stream');
    embedded.flush();
    assert.equal(payloads.length, 2);
    const streamTrace = JSON.stringify(embedded.store.db.prepare('SELECT * FROM trace_events').all());
    for (const [destination, json] of [['SQLite', streamTrace], ['OTLP', JSON.stringify(payloads[1])]] as const) {
      assert.ok(fragments.every((fragment) => !json.includes(fragment)), `${destination} withholds credential-bearing deltas`);
      assert.ok(json.includes(PROMPT), `${destination} keeps the unrelated prompt`);
      assert.ok(json.includes('chunk'), `${destination} keeps the stream timeline`);
    }
  } finally {
    await embedded.close();
    await access.close();
  }
});

it('withholds just the affected capture when a short legacy master credential occurs inside it', async () => {
  const api = APIS[0]!;
  const exported = await exportedSpan(api, { ...api.ask, messages: [{ role: 'user', content: 'master inside a prompt' }] }, upstreamText, captured);
  assert.equal(exported.attributes['gen_ai.input.messages'], undefined);
  assert.deepEqual(messages(exported, 'gen_ai.output.messages'), [{ role: 'assistant', parts: [text(REPLY)], finish_reason: 'stop' }]);
});

describe('OTLP export: the GenAI message attributes of a text-captured request', () => {
  for (const api of APIS) {
    describe(api.name, () => {
      it('carries the prompt, the system prompt and the reply', async () => {
        const exported = await exportedSpan(api, api.ask, upstreamText, captured);
        // Wherever the API takes its system prompt, it leads the input messages.
        assert.deepEqual(messages(exported, 'gen_ai.input.messages'), [{ role: 'system', parts: [text(SYSTEM)] }, { role: 'user', parts: [text(PROMPT)] }]);
        assert.deepEqual(messages(exported, 'gen_ai.output.messages'), [{ role: 'assistant', parts: [text(REPLY)], finish_reason: 'stop' }]);
      });

      it('carries a streamed reply', async () => {
        const exported = await exportedSpan(api, { ...api.ask, stream: true }, upstreamStream, captured);
        assert.deepEqual(messages(exported, 'gen_ai.output.messages'), [{ role: 'assistant', parts: [text(REPLY)], finish_reason: 'stop' }]);
      });

      it('carries the tool call the model made', async () => {
        const exported = await exportedSpan(api, api.askWithTool, upstreamToolCall, captured);
        assert.deepEqual(messages(exported, 'gen_ai.output.messages'), [{ role: 'assistant', parts: [toolCall], finish_reason: 'tool_call' }]);
      });

      it('carries an earlier tool call and its result as input', async () => {
        const exported = await exportedSpan(api, api.answerTool, upstreamText, captured);
        assert.deepEqual(messages(exported, 'gen_ai.input.messages'), [
          { role: 'user', parts: [text(PROMPT)] },
          { role: 'assistant', parts: [toolCall] },
          { role: 'tool', parts: [{ type: 'tool_call_response', id: CALL_ID, response: TOOL_RESULT }] },
        ]);
      });

      for (const [label, options] of [
        ['the gateway does not allow text capture', { serverTextCapture: false, headers: TEXT }],
        ['the request does not ask for text capture', { serverTextCapture: true }],
      ] as const) {
        it(`exports no text when ${label}`, async () => {
          for (const [body, upstream] of [[api.ask, upstreamText], [api.answerTool, upstreamToolCall]] as const) {
            const exported = await exportedSpan(api, body, upstream, options);
            for (const key of ['gen_ai.input.messages', 'gen_ai.output.messages']) {
              assert.equal(exported.attributes[key], undefined, key);
            }
            const wire = JSON.stringify(exported.payload);
            for (const sentinel of SENTINELS) assert.equal(wire.includes(sentinel), false, sentinel);
          }
        });
      }
    });
  }
});
