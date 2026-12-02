import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import { decodeRequest } from './index.js';

// `logprobs` + `topLogprobs` — responses decode unit. On the
// Responses API NEITHER logprobs field is sourced: `logprobs` is not a top-level
// boolean (it rides `include: ["...logprobs"]`, which we don't parse), and a
// top-level `top_logprobs` could therefore only ever be an ORPHAN count (the count
// requires the enable) — so it is deliberately not sourced either. Both stay
// canonical for egress on every provider; they're just not produced by responses
// ingress.

describe('responses decodeRequest: sources NEITHER logprobs field', () => {
  it('does NOT source a top-level logprobs boolean (it rides include[])', () => {
    const decoded = decodeRequest({ model: 'm', input: 'hi', max_output_tokens: 100, logprobs: true });
    assert.equal(
      decoded.request.logprobs,
      undefined,
      'responses logprobs is not a top-level boolean source → request.logprobs stays unset'
    );
  });


});

// `parallelToolCalls` — responses decode unit. `parallel_tool_calls`
// IS a native Responses top-level field → source it into the core
// `parallelToolCalls`. The responses decoder currently only collects the nested
// `provider_params` object, so request.parallelToolCalls is undefined.
describe('responses decodeRequest: parallel_tool_calls sources to parallelToolCalls', () => {
  it('routes a native top-level parallel_tool_calls into request.parallelToolCalls', () => {
    const decoded = decodeRequest({ model: 'm', input: 'hi', max_output_tokens: 100, parallel_tool_calls: false });
    assert.equal(decoded.request.parallelToolCalls, false, 'native responses parallel_tool_calls sources → core field');
  });

  it('leaves request.parallelToolCalls unset when absent', () => {
    const decoded = decodeRequest({ model: 'm', input: 'hi', max_output_tokens: 100 });
    assert.equal(decoded.request.parallelToolCalls, undefined, 'absent → unset (exactOptional)');
  });
});

// ── Colocated unit coverage for the Responses input-item parser + side-band ──
// This decoder is the most complex of the three (an ordered input-item stream
// plus a stateful decode side-band) and previously had NO colocated coverage of
// its core surface. The gateway ingress suite exercises it transitively
// (parseResponsesRequest delegates to this decodeRequest), but the codec is a
// standalone published package — these pin the parser at its own boundary.

describe('responses decodeRequest: validation + simple input', () => {
  it('rejects a non-object body and a missing / empty model', () => {
    assert.throws(() => decodeRequest(null), /must be a JSON object/);
    assert.throws(() => decodeRequest({ input: 'hi' }), /"model" is required/);
    assert.throws(() => decodeRequest({ model: '', input: 'hi' }), /"model" is required/);
  });
});

describe('responses decodeRequest: instructions → leading system message', () => {
  it('prepends `instructions` as a system message, preserving input order', () => {
    const decoded = decodeRequest({ model: 'm', instructions: 'be terse', input: 'hi' });
    assert.equal(decoded.request.messages[0]?.role, 'system');
    assert.equal(decoded.request.messages[0]?.role === 'system' ? decoded.request.messages[0].content : undefined, 'be terse');
    assert.equal(decoded.request.messages[1]?.role, 'user');
  });
});

describe('responses decodeRequest: input content blocks', () => {
  it('keeps prior assistant refusal blocks distinct from ordinary content', () => {
    const decoded = decodeRequest({
      model: 'm',
      input: [
        {
          role: 'assistant',
          content: [
            { type: 'output_text', text: 'prefix' },
            { type: 'refusal', refusal: 'cannot comply' },
          ],
        },
      ],
    });
    assert.deepEqual(decoded.request.messages[0], {
      role: 'assistant',
      content: 'prefix',
      refusal: 'cannot comply',
    });
  });
  it('maps system / developer message items to system; throws on an unknown role and bad part', () => {
    assert.equal(decodeRequest({ model: 'm', input: [{ role: 'developer', content: 'dev' }] }).request.messages[0]?.role, 'system');
    assert.throws(() => decodeRequest({ model: 'm', input: [{ role: 'wizard', content: 'x' }] }), /unsupported input message role/);
    assert.throws(() => decodeRequest({ model: 'm', input: [{ role: 'user', content: [{ type: 'input_audio' }] }] }), /unsupported content block type/);
  });

  it('rejects unknown text-bearing block types instead of silently flattening them', () => {
    for (const role of ['system', 'developer', 'assistant']) {
      assert.throws(
        () =>
          decodeRequest({
            model: 'm',
            input: [{ role, content: [{ type: 'input_audio', text: 'must not be accepted as text' }] }],
          }),
        /unsupported message content block type/
      );
    }
    assert.throws(
      () =>
        decodeRequest({
          model: 'm',
          input: [
            {
              type: 'function_call_output',
              call_id: 'call_1',
              output: [{ type: 'input_audio', text: 'must not be accepted as tool text' }],
            },
          ],
        }),
      /unsupported message content block type/
    );
  });
});

describe('responses decodeRequest: prior tool-call history items', () => {
  it('maps a function_call item to an assistant message with toolCalls (string args preserved)', () => {
    const decoded = decodeRequest({
      model: 'm',
      input: [{ type: 'function_call', call_id: 'fc_1', name: 'get_weather', arguments: '{"city":"SF"}' }],
    });
    const msg = decoded.request.messages[0];
    if (msg?.role !== 'assistant') throw new Error('shape');
    assert.equal(msg.toolCalls?.[0]?.id, 'fc_1');
    assert.equal(msg.toolCalls?.[0]?.name, 'get_weather');
    assert.equal(msg.toolCalls?.[0]?.arguments, '{"city":"SF"}');
  });
  it('maps a function_call_output item to a tool message keyed by call_id', () => {
    const decoded = decodeRequest({
      model: 'm',
      input: [{ type: 'function_call_output', call_id: 'fc_1', output: '{"temp":18}' }],
    });
    const msg = decoded.request.messages[0];
    assert.equal(msg?.role, 'tool');
    assert.equal(msg?.role === 'tool' ? msg.toolCallId : undefined, 'fc_1');
    assert.equal(msg?.role === 'tool' ? msg.content : undefined, '{"temp":18}');
  });
  it('coalesces consecutive parallel function calls into one assistant turn', () => {
    const decoded = decodeRequest({
      model: 'm',
      input: [
        { type: 'function_call', call_id: 'fc_1', name: 'first', arguments: '{}' },
        { type: 'function_call', call_id: 'fc_2', name: 'second', arguments: '{"value":2}' },
        { type: 'function_call_output', call_id: 'fc_1', output: 'one' },
        { type: 'function_call_output', call_id: 'fc_2', output: 'two' },
      ],
    });
    const [assistant, firstOutput, secondOutput] = decoded.request.messages;
    if (assistant?.role !== 'assistant') throw new Error('shape');
    assert.deepEqual(
      assistant.toolCalls?.map((call) => call.id),
      ['fc_1', 'fc_2']
    );
    assert.equal(firstOutput?.role, 'tool');
    assert.equal(secondOutput?.role, 'tool');
  });
  it('throws when a function_call / function_call_output lacks call_id or name', () => {
    assert.throws(() => decodeRequest({ model: 'm', input: [{ type: 'function_call', name: 'f', arguments: '{}' }] }), /call_id/);
    assert.throws(() => decodeRequest({ model: 'm', input: [{ type: 'function_call', call_id: 'c', arguments: '{}' }] }), /"name"/);
    assert.throws(() => decodeRequest({ model: 'm', input: [{ type: 'function_call_output', output: 'x' }] }), /call_id/);
  });
});

describe('responses decodeRequest: tools / tool_choice (flat shape) / text.format', () => {
  it('maps a flat Responses function tool to a passthrough ToolDef', () => {
    const decoded = decodeRequest({
      model: 'm',
      input: 'hi',
      tools: [{ type: 'function', name: 'f', description: 'd', parameters: { type: 'object' } }],
    });
    const t = decoded.request.tools?.[0];
    assert.equal(t?.name, 'f');
    assert.deepEqual(t?.jsonSchema, { type: 'object' });
    assert.equal(t?.strictCompatible, false);
    assert.throws(() => decodeRequest({ model: 'm', input: 'hi', tools: [{ name: 'f' }] }), /type "function"/);
  });
  it('preserves five distinct function parameter states without coercion', () => {
    const values = [undefined, null, {}, { anyOf: [{ type: 'string' }] }, { type: 'object', properties: {} }] as const;
    for (const [index, parameters] of values.entries()) {
      const functionTool = { type: 'function', name: `f${index}`, ...(parameters !== undefined ? { parameters } : {}) };
      const tool = decodeRequest({ model: 'm', input: 'hi', tools: [functionTool] }).request.tools?.[0];
      assert.equal(Object.prototype.hasOwnProperty.call(tool, 'jsonSchema'), parameters !== undefined);
      if (parameters !== undefined) assert.deepEqual(tool?.jsonSchema, parameters);
    }
    assert.throws(
      () => decodeRequest({ model: 'm', input: 'hi', tools: [{ type: 'function', name: 'bad', parameters: [] }] }),
      /parameters.*object or null/,
    );
  });
  it('maps tool_choice auto/none/required and flat forced-function; throws on malformed', () => {
    assert.equal(decodeRequest({ model: 'm', input: 'hi', tool_choice: 'required' }).request.toolChoice, 'required');
    assert.deepEqual(decodeRequest({ model: 'm', input: 'hi', tool_choice: { type: 'function', name: 'f' } }).request.toolChoice, { type: 'tool', name: 'f' });
    assert.throws(() => decodeRequest({ model: 'm', input: 'hi', tool_choice: { type: 'function' } }), /tool_choice/);
  });
  it('maps text.format json_object / text / json_schema (flat) and throws on unknown', () => {
    assert.equal(decodeRequest({ model: 'm', input: 'hi', text: { format: { type: 'text' } } }).request.responseFormat, 'text');
    assert.equal(decodeRequest({ model: 'm', input: 'hi', text: { format: { type: 'json_object' } } }).request.responseFormat, 'json');
    const rf = decodeRequest({
      model: 'm',
      input: 'hi',
      text: { format: { type: 'json_schema', name: 'p', schema: { type: 'object' }, strict: true } },
    }).request.responseFormat;
    assert.deepEqual(rf, { jsonSchema: { type: 'object' }, name: 'p', strict: true });
    assert.throws(() => decodeRequest({ model: 'm', input: 'hi', text: { format: { type: 'yaml' } } }), /unsupported text.format type/);
  });
  it('preserves omitted, null, false, and true JSON Schema strictness', () => {
    const decode = (strict: boolean | null | undefined) =>
      decodeRequest({
        model: 'm',
        input: 'hi',
        text: {
          format: {
            type: 'json_schema',
            name: 'p',
            schema: { type: 'object' },
            ...(strict !== undefined ? { strict } : {}),
          },
        },
      }).request.responseFormat;
    assert.deepEqual(decode(undefined), { jsonSchema: { type: 'object' }, name: 'p' });
    assert.deepEqual(decode(null), { jsonSchema: { type: 'object' }, name: 'p', strict: null });
    assert.deepEqual(decode(false), { jsonSchema: { type: 'object' }, name: 'p', strict: false });
    assert.deepEqual(decode(true), { jsonSchema: { type: 'object' }, name: 'p', strict: true });
  });
});

describe('responses decodeRequest: stateful side-band (extra) + rawRequest', () => {
  it('extracts store + previous_response_id + provider_params; keeps them off request', () => {
    const decoded = decodeRequest({
      model: 'm',
      input: 'hi',
      store: true,
      previous_response_id: 'resp_42',
      provider_params: { foo: 'bar' },
    });
    assert.equal(decoded.extra.store, true);
    assert.equal(decoded.extra.previousResponseId, 'resp_42');
    assert.deepEqual(decoded.providerParams, { foo: 'bar' });
    assert.equal('store' in decoded.request, false);
  });
  it('preserves reasoning summary opt-in separately from reasoning effort', () => {
    assert.equal(
      decodeRequest({ model: 'm', input: 'hi', reasoning: { effort: 'high' } }).extra
        .includeReasoningSummary,
      false
    );
    assert.equal(
      decodeRequest({ model: 'm', input: 'hi', reasoning: { effort: 'high', summary: 'auto' } })
        .extra.includeReasoningSummary,
      true
    );
  });
  it('carries a string target_provider into extra and REJECTS a non-string one', () => {
    assert.equal(decodeRequest({ model: 'm', input: 'hi', target_provider: 'synthetic' }).extra.targetProvider, 'synthetic');
    assert.throws(() => decodeRequest({ model: 'm', input: 'hi', target_provider: 7 }), /"target_provider" must be a string/);
  });
});
