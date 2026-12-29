import { describe, test } from 'vitest';
import assert from 'node:assert/strict';

import { ConfigurationError, text, imageBytes, tool, type ChatRequest } from '@tokedex/core';
import * as z from 'zod';

import {
  toNative,
  fromNative,
  mapStopReason,
  STRUCTURED_OUTPUT_DEFAULT_TOOL_NAME,
  type AnthropicMessagesResponse,
} from './translator.js';
import { reviewedMessagesWire } from './messages-wire.fixtures.js';

describe('anthropic translator: toNative', () => {
  test('preserves strict-compatible tool field presence on the native declaration', () => {
    const built = tool({ name: 'lookup', description: 'Look up a fixture.', parameters: z.object({ key: z.string() }) });
    const { strictCompatible: _strict, ...omitted } = built;
    for (const strict of [undefined, false, true]) {
      const declaration = { ...omitted, ...(strict === undefined ? {} : { strictCompatible: strict }) };
      const body = toNative({ model: 'fixture-model', messages: [{ role: 'user', content: 'hello' }], tools: [declaration] });
      assert.deepEqual(body.tools, [{ name: built.name, description: built.description, input_schema: built.jsonSchema, ...(strict === undefined ? {} : { strict }) }]);
    }
  });
  test('sends the strictness a caller states for a JSON schema on the tool forced to answer it', () => {
    const jsonSchema = { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false };
    for (const strict of [undefined, null, false, true]) {
      const body = toNative({ model: 'fixture-model', messages: [{ role: 'user', content: 'hello' }], responseFormat: { name: 'answer', jsonSchema, ...(strict === undefined ? {} : { strict }) } });
      assert.deepEqual(body.tools, [{
        name: 'answer', description: 'Use this tool to emit a response that matches the provided JSON schema.', input_schema: jsonSchema,
        ...(strict == null ? {} : { strict }),
      }]);
    }
  });
  test('hoists a system message out of messages and into top-level `system`', () => {
    const req: ChatRequest = {
      model: 'claude-3-5-haiku-latest',
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'hi' },
      ],
    };
    const body = toNative(req);
    assert.equal(body.system, 'be brief');
    assert.equal(body.messages.length, 1);
    assert.equal(body.messages[0]?.role, 'user');
  });

  test('combines multiple system messages into an array of text blocks', () => {
    const req: ChatRequest = {
      model: 'claude-3-5-haiku-latest',
      messages: [
        { role: 'system', content: 'system A' },
        { role: 'system', content: 'system B' },
        { role: 'user', content: 'hi' },
      ],
    };
    const body = toNative(req);
    assert.ok(Array.isArray(body.system));
    assert.equal(body.system?.length, 2);
    if (Array.isArray(body.system)) {
      assert.equal(body.system[0]?.text, 'system A');
      assert.equal(body.system[1]?.text, 'system B');
    }
  });



  test('deliberately downgrades refusal history to Anthropic assistant text', () => {
    const body = toNative({
      model: 'claude-3-5-haiku-latest',
      messages: [{ role: 'assistant', content: '', refusal: 'cannot comply' }],
    });
    assert.deepEqual(body.messages[0], {
      role: 'assistant',
      content: [{ type: 'text', text: 'cannot comply' }],
    });
  });

  test('image bytes flow as `{ type: "image", source: { type: "base64", media_type, data } }`', () => {
    const req: ChatRequest = {
      model: 'claude-3-5-haiku-latest',
      messages: [
        {
          role: 'user',
          content: [text('describe'), imageBytes(new Uint8Array([72, 105]), 'image/png')],
        },
      ],
    };
    const body = toNative(req);
    const msg = body.messages[0];
    assert.ok(msg !== undefined);
    assert.ok(Array.isArray(msg.content));
    if (!Array.isArray(msg.content)) return;
    const imgBlock = msg.content[1];
    assert.ok(imgBlock !== undefined);
    assert.equal(imgBlock.type, 'image');
    if (imgBlock.type !== 'image') return;
    assert.equal(imgBlock.source.type, 'base64');
    if (imgBlock.source.type !== 'base64') return;
    assert.equal(imgBlock.source.media_type, 'image/png');
    // "Hi" base64-encoded.
    assert.equal(imgBlock.source.data, 'SGk=');
  });

  test('translates canonical tool messages into a coalesced tool_result user block', () => {
    const req: ChatRequest = {
      model: 'claude-3-5-haiku-latest',
      messages: [
        { role: 'user', content: 'check weather' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'toolu_1', name: 'get_weather', arguments: { city: 'Tokyo' } }],
        },
        { role: 'tool', toolCallId: 'toolu_1', content: '{"temp":18}' },
      ],
    };
    const body = toNative(req);
    assert.equal(body.messages.length, 3);
    const toolResultMsg = body.messages[2];
    assert.ok(toolResultMsg !== undefined);
    assert.equal(toolResultMsg.role, 'user');
    assert.ok(Array.isArray(toolResultMsg.content));
    if (!Array.isArray(toolResultMsg.content)) return;
    const block = toolResultMsg.content[0];
    assert.equal(block?.type, 'tool_result');
  });

  test('maps an array tool result into text + image tool_result blocks', () => {
    const body = toNative({
      model: 'claude-3-5-haiku-latest',
      messages: [
        { role: 'assistant', content: '', toolCalls: [{ id: 'toolu_1', name: 'run', arguments: {} }] },
        {
          role: 'tool',
          toolCallId: 'toolu_1',
          content: [text('36 rows'), imageBytes(new Uint8Array([72, 105]), 'image/png')],
        },
      ],
    });
    const msg = body.messages[1];
    if (msg?.role !== 'user' || !Array.isArray(msg.content)) throw new Error('shape');
    const block = msg.content[0];
    if (block?.type !== 'tool_result' || typeof block.content === 'string') throw new Error('shape');
    assert.deepEqual(block.content, [
      { type: 'text', text: '36 rows' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'SGk=' } },
    ]);
  });

  test('silently drops a per-call thought signature (no Anthropic wire home)', () => {
    const req: ChatRequest = {
      model: 'claude-3-5-haiku-latest',
      messages: [
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'toolu_1', name: 'get_weather', arguments: { city: 'Tokyo' }, signature: 'c2lnLTEyMw==' }],
        },
      ],
    };
    const body = toNative(req);
    // The signature string appears nowhere in the Anthropic wire body.
    assert.ok(!JSON.stringify(body).includes('c2lnLTEyMw=='), 'signature must not leak onto the Anthropic wire');
    // The tool_use block is otherwise intact.
    const msg = body.messages[0];
    if (msg?.role !== 'assistant' || !Array.isArray(msg.content)) throw new Error('shape');
    assert.deepEqual(msg.content[0], { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Tokyo' } });
  });

  test('sends file parts as the canonical encoder does: PDF and URL documents, text documents, image files as images', () => {
    const body = toNative({
      model: 'invented-model',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'file', filename: 'report.pdf', source: { type: 'base64', mediaType: 'application/pdf', data: 'JVBERi0=' } },
            { type: 'file', source: { type: 'bytes', mediaType: 'application/pdf', data: new Uint8Array([37, 80, 68, 70]) } },
            { type: 'file', filename: 'remote.pdf', source: { type: 'url', url: 'https://example.test/remote.pdf' } },
            { type: 'file', filename: 'notes.md', source: { type: 'base64', mediaType: 'text/markdown; charset=utf-8', data: 'IyBOb3Rlcw==' } },
            { type: 'file', filename: 'chart.png', source: { type: 'base64', mediaType: 'image/png', data: 'SGk=' } },
          ],
        },
      ],
    });
    assert.deepEqual(body.messages[0]?.content, [
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' }, title: 'report.pdf' },
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERg==' } },
      { type: 'document', source: { type: 'url', url: 'https://example.test/remote.pdf' }, title: 'remote.pdf' },
      { type: 'document', source: { type: 'text', media_type: 'text/plain', data: '# Notes' }, title: 'notes.md' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'SGk=' } },
    ]);
  });

  test('sends a PDF returned by a tool as a tool_result document', () => {
    const body = toNative({
      model: 'invented-model',
      messages: [
        { role: 'assistant', content: '', toolCalls: [{ id: 'toolu_1', name: 'fetch', arguments: {} }] },
        {
          role: 'tool',
          toolCallId: 'toolu_1',
          content: [text('attached'), { type: 'file', filename: 'invoice.pdf', source: { type: 'base64', mediaType: 'application/pdf', data: 'JVBERi0=' } }],
        },
      ],
    });
    const msg = body.messages[1];
    if (msg?.role !== 'user' || !Array.isArray(msg.content)) throw new Error('shape');
    const block = msg.content[0];
    if (block?.type !== 'tool_result' || typeof block.content === 'string') throw new Error('shape');
    assert.deepEqual(block.content, [
      { type: 'text', text: 'attached' },
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' }, title: 'invoice.pdf' },
    ]);
  });

  test('refuses an inline file that is neither PDF, text nor an image, and text that is not UTF-8', () => {
    const fileReq = (mediaType: string, data: string): ChatRequest => ({
      model: 'invented-model',
      messages: [{ role: 'user', content: [{ type: 'file', source: { type: 'base64', mediaType, data } }] }],
    });
    assert.throws(
      () => toNative(fileReq('application/zip', 'UEsDBA==')),
      (error: unknown) => error instanceof ConfigurationError && /must be PDF or UTF-8 text, not application\/zip/.test(error.message),
    );
    assert.throws(() => toNative(fileReq('text/plain', '/w==')), /text file data is not base64 UTF-8/);
  });

  test('throws on audio / video parts in a tool result', () => {
    const audioReq: ChatRequest = {
      model: 'claude-3-5-haiku-latest',
      messages: [{ role: 'tool', toolCallId: 'c', content: [{ type: 'audio', source: { type: 'url', url: 'x' } }] }],
    };
    assert.throws(() => toNative(audioReq), /audio content parts are not supported in tool results/);
    // Tool-result video is DEFERRED.
    const videoReq: ChatRequest = {
      model: 'claude-3-5-haiku-latest',
      messages: [{ role: 'tool', toolCallId: 'c', content: [{ type: 'video', source: { type: 'url', url: 'x' } }] }],
    };
    assert.throws(() => toNative(videoReq), /video content parts are not supported in tool results/);
  });


  test('emits a thinking block at the start of an assistant turn when reasoning is present', () => {
    const req: ChatRequest = {
      model: 'claude-3-5-haiku-latest',
      messages: [
        { role: 'user', content: 'q?' },
        {
          role: 'assistant',
          content: 'A',
          reasoning: 'because',
          reasoningSignature: 'sig123',
        },
      ],
    };
    const body = toNative(req);
    const assistantMsg = body.messages[1];
    assert.ok(assistantMsg !== undefined);
    assert.ok(Array.isArray(assistantMsg.content));
    if (!Array.isArray(assistantMsg.content)) return;
    const first = assistantMsg.content[0];
    assert.equal(first?.type, 'thinking');
    if (first?.type !== 'thinking') return;
    assert.equal(first.thinking, 'because');
    assert.equal(first.signature, 'sig123');
  });


  test('reasoning.display and same-dialect extensions round-trip into thinking without collisions', () => {
    const body = toNative({
      model: 'claude-3-5-haiku-latest',
      messages: [{ role: 'user', content: 'hi' }],
      reasoning: {
        mode: 'manual', budgetTokens: 8192, display: null,
        extensions: { 'anthropic.messages': { future_control: { snake_case_key: 'exact' } } },
      },
    });
    assert.deepEqual(body.thinking, {
      type: 'enabled', budget_tokens: 8192, display: null,
      future_control: { snake_case_key: 'exact' },
    });
    assert.throws(() => toNative({
      model: 'claude-3-5-haiku-latest',
      messages: [{ role: 'user', content: 'hi' }],
      reasoning: {
        mode: 'manual', budgetTokens: 8192, display: 'summarized',
        extensions: { 'anthropic.messages': { display: 'omitted' } },
      },
    }), /cannot override "display"/);
  });

  test('reasoning.mode=adaptive → adaptive thinking without changing max_tokens', () => {
    const body = toNative({
      model: 'claude-3-5-haiku-latest',
      messages: [{ role: 'user', content: 'hi' }],
      reasoning: { mode: 'adaptive' },
    });
    assert.deepEqual(body.thinking, { type: 'adaptive' });
    assert.equal(body.max_tokens, 4096);
    assert.deepEqual(toNative({
      model: 'claude-3-5-haiku-latest',
      messages: [{ role: 'user', content: 'hi' }],
      reasoning: { mode: 'adaptive', display: 'omitted' },
    }).thinking, { type: 'adaptive', display: 'omitted' });
  });


  test('rejects adaptive thinking combined with a manual token budget', () => {
    assert.throws(() => toNative({
      model: 'claude-3-5-haiku-latest',
      messages: [{ role: 'user', content: 'hi' }],
      reasoning: { mode: 'adaptive', budgetTokens: 8192 },
    }), /adaptive thinking cannot include a manual token budget/);
  });

  test('reasoning.effort=high → 16k token budget (effort-mode map)', () => {
    const body = toNative({
      model: 'claude-3-5-haiku-latest',
      messages: [{ role: 'user', content: 'hi' }],
      reasoning: { effort: 'high' },
    });
    assert.deepEqual(body.thinking, { type: 'enabled', budget_tokens: 16384 });
  });



  test('none is refused for the Fable tier, which rejects a disabled thinking block', () => {
    assert.throws(
      () => toNative({ model: 'claude-fable-5-1', messages: [{ role: 'user', content: 'hi' }], reasoning: { effort: 'none' } }, reviewedMessagesWire('claude-fable-5-1')),
      /"claude-fable-5-1" cannot turn thinking off/
    );
  });

  test('none is refused without a record, which alone says whether the model takes a disabled block', () => {
    assert.throws(
      () => toNative({ model: 'claude-haiku-4-5-20251001', messages: [{ role: 'user', content: 'hi' }], reasoning: { effort: 'none' } }),
      /needs a reviewed Anthropic wire capability/
    );
  });


  test('reasoning.effort xhigh/max have no manual budget tier → explicit error, never silent no-thinking', () => {
    for (const effort of ['xhigh', 'max'] as const) {
      assert.throws(() => toNative({
        model: 'claude-3-5-haiku-latest',
        messages: [{ role: 'user', content: 'hi' }],
        reasoning: { effort },
      }), new RegExp(`reasoning.effort "${effort}" has no manual thinking budget`));
    }
  });

  test('adaptive thinking carries reasoning.effort as output_config.effort on every model', () => {
    const format = { type: 'json_schema', schema: { type: 'object' } };
    const body = toNative({
      model: 'claude-sonnet-5',
      messages: [{ role: 'user', content: 'hi' }],
      reasoning: { mode: 'adaptive', effort: 'xhigh' },
      providerOptions: { anthropic: { output_config: { format } } },
    });
    assert.deepEqual(body.thinking, { type: 'adaptive' });
    assert.deepEqual(body.output_config, { format, effort: 'xhigh' });
    for (const effort of ['none', 'minimal'] as const) {
      assert.throws(() => toNative({
        model: 'claude-sonnet-5',
        messages: [{ role: 'user', content: 'hi' }],
        reasoning: { mode: 'adaptive', effort },
      }), (err: unknown) => err instanceof ConfigurationError
        && err.data.subkind === 'UnsupportedRequest'
        && /is not an output_config.effort level/.test(err.message));
    }
  });

  test('effort none with display or extensions is rejected exactly like an absent effort', () => {
    assert.throws(() => toNative({
      model: 'claude-3-5-haiku-latest',
      messages: [{ role: 'user', content: 'hi' }],
      reasoning: { effort: 'none', display: 'omitted' },
    }), /require a thinking mode/);
    assert.throws(() => toNative({
      model: 'claude-3-5-haiku-latest',
      messages: [{ role: 'user', content: 'hi' }],
      reasoning: { effort: 'none', extensions: { 'anthropic.messages': { future_control: true } } },
    }), /require a thinking mode/);
  });

  test('max_tokens is raised above the thinking budget when reasoning is enabled (Anthropic requires max_tokens > budget_tokens)', () => {
    const body = toNative({
      model: 'claude-3-5-haiku-latest',
      messages: [{ role: 'user', content: 'hi' }],
      reasoning: { effort: 'high' }, // → budget_tokens 16384
    });
    // Default 4096 would be ≤ the 16384 budget and get rejected upstream;
    // reconciled to budget + a reply allowance.
    assert.equal(body.max_tokens, 16384 + 4096);
    assert.ok(body.max_tokens > 16384, 'max_tokens must exceed the thinking budget');
  });

  test('an explicit max_tokens below the thinking budget is bumped (a thinking request with max_tokens ≤ budget is non-functional)', () => {
    const body = toNative({
      model: 'claude-3-5-haiku-latest',
      messages: [{ role: 'user', content: 'hi' }],
      maxOutputTokens: 256,
      reasoning: { budgetTokens: 8192 },
    });
    assert.equal(body.max_tokens, 8192 + 4096);
    assert.deepEqual(body.thinking, { type: 'enabled', budget_tokens: 8192 });
  });

  test('an explicit max_tokens already above the thinking budget is preserved', () => {
    const body = toNative({
      model: 'claude-3-5-haiku-latest',
      messages: [{ role: 'user', content: 'hi' }],
      maxOutputTokens: 50000,
      reasoning: { budgetTokens: 8192 },
    });
    assert.equal(body.max_tokens, 50000);
  });


  test('structured-output responseFormat synthesizes a forced tool with the schema as input_schema', () => {
    const body = toNative({
      model: 'claude-3-5-haiku-latest',
      messages: [{ role: 'user', content: 'extract' }],
      responseFormat: {
        jsonSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
      },
    });
    assert.ok(body.tools !== undefined);
    assert.equal(body.tools?.length, 1);
    assert.equal(body.tools?.[0]?.name, STRUCTURED_OUTPUT_DEFAULT_TOOL_NAME);
    assert.deepEqual(body.tools?.[0]?.input_schema, {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
    });
    assert.deepEqual(body.tool_choice, {
      type: 'tool',
      name: STRUCTURED_OUTPUT_DEFAULT_TOOL_NAME,
      disable_parallel_tool_use: true,
    });
  });

  test('structured-output honors responseFormat.name and .description', () => {
    const body = toNative({
      model: 'claude-3-5-haiku-latest',
      messages: [{ role: 'user', content: 'extract' }],
      responseFormat: {
        name: 'person_profile',
        description: 'Demographic info',
        jsonSchema: { type: 'object', properties: {}, required: [] },
      },
    });
    assert.equal(body.tools?.[0]?.name, 'person_profile');
    assert.equal(body.tools?.[0]?.description, 'Demographic info');
    assert.equal(body.tool_choice && 'name' in body.tool_choice ? body.tool_choice.name : undefined, 'person_profile');
  });


  test("bare 'text' / 'json' responseFormat strings do NOT trigger tool synthesis", () => {
    const bodyText = toNative({
      model: 'claude-3-5-haiku-latest',
      messages: [{ role: 'user', content: 'hi' }],
      responseFormat: 'text',
    });
    assert.equal(bodyText.tools, undefined);
    assert.equal(bodyText.tool_choice, undefined);
    const bodyJson = toNative({
      model: 'claude-3-5-haiku-latest',
      messages: [{ role: 'user', content: 'hi' }],
      responseFormat: 'json',
    });
    assert.equal(bodyJson.tools, undefined);
    assert.equal(bodyJson.tool_choice, undefined);
  });

  test('strips internal _cacheBreakpoints from providerOptions before serializing', () => {
    const body = toNative({
      model: 'claude-3-5-haiku-latest',
      messages: [{ role: 'user', content: 'hi' }],
      providerOptions: {
        anthropic: { _cacheBreakpoints: [{ kind: 'messages', index: 0 }], anthropic_beta: 'test' },
      },
    });
    assert.ok(!('_cacheBreakpoints' in body), 'wire body must not include _cacheBreakpoints');
    assert.equal(body['anthropic_beta'], 'test');
  });

  test('sends each breakpoint the caller placed as the canonical encoder does', () => {
    const mark = { type: 'prompt_cache_breakpoint' } as const;
    const hour = { type: 'prompt_cache_breakpoint', ttl: '1h' } as const;
    const ephemeral = { type: 'ephemeral' };
    const pdf = { type: 'base64', mediaType: 'application/pdf', data: 'JVBERi0=' } as const;
    const lookup = { ...tool({ name: 'lookup', description: 'Look it up.', parameters: z.object({ q: z.string() }) }), promptCacheBreakpoint: mark };
    const body = toNative({
      model: 'invented-model',
      tools: [lookup],
      messages: [
        { role: 'system', content: 'be brief', promptCacheBreakpoint: hour },
        { role: 'user', content: [{ type: 'text', text: 'read', promptCacheBreakpoint: mark }, { type: 'file', source: pdf, promptCacheBreakpoint: mark }] },
        { role: 'assistant', content: [{ type: 'text', text: 'reading', promptCacheBreakpoint: mark }], toolCalls: [{ id: 't1', name: 'lookup', arguments: { q: 'x' } }] },
        { role: 'tool', toolCallId: 't1', content: [{ type: 'text', text: 'found', promptCacheBreakpoint: mark }], promptCacheBreakpoint: mark },
      ],
    });
    assert.deepEqual(body.system, [{ type: 'text', text: 'be brief', cache_control: { type: 'ephemeral', ttl: '1h' } }]);
    assert.deepEqual(body.tools?.map((entry) => entry.cache_control), [ephemeral]);
    assert.deepEqual(body.messages, [
      { role: 'user', content: [
        { type: 'text', text: 'read', cache_control: ephemeral },
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' }, cache_control: ephemeral },
      ] },
      // Neither encoder carries a breakpoint on assistant text.
      { role: 'assistant', content: [{ type: 'text', text: 'reading' }, { type: 'tool_use', id: 't1', name: 'lookup', input: { q: 'x' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'found', cache_control: ephemeral }], cache_control: ephemeral }] },
    ]);
  });

});

describe('anthropic translator: fromNative', () => {
  test('concatenates text blocks into ChatResponse.text', () => {
    const native: AnthropicMessagesResponse = {
      id: 'msg_a',
      role: 'assistant',
      model: 'claude-3-5-haiku-20241022',
      content: [
        { type: 'text', text: 'Hello ' },
        { type: 'text', text: 'world' },
      ],
      stop_reason: 'end_turn',
      usage: { input_tokens: 5, output_tokens: 2 },
    };
    const res = fromNative(native, 'anthropic', false);
    assert.equal(res.text, 'Hello world');
    assert.equal(res.finishReason, 'stop');
    assert.equal(res.usage.inputTokens, 5);
    assert.equal(res.usage.outputTokens, 2);
    assert.equal(res.usage.totalTokens, 7);
    assert.equal(res.assistant?.content, 'Hello world');
    assert.deepEqual(res.assistant?.replay?.items.map((item) => item.type), ['message', 'message']);
  });

  test('surfaces tool_use blocks as ChatResponse.toolCalls', () => {
    const native: AnthropicMessagesResponse = {
      id: 'msg_b',
      role: 'assistant',
      model: 'claude-3-5-haiku-20241022',
      content: [{ type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Tokyo' } }],
      stop_reason: 'tool_use',
      usage: { input_tokens: 12, output_tokens: 3 },
    };
    const res = fromNative(native, 'anthropic', false);
    assert.equal(res.finishReason, 'tool_calls');
    assert.equal(res.toolCalls.length, 1);
    assert.equal(res.toolCalls[0]?.name, 'get_weather');
    assert.deepEqual(res.toolCalls[0]?.arguments, { city: 'Tokyo' });
    assert.deepEqual(res.assistant?.toolCalls, res.toolCalls);
    assert.deepEqual(res.assistant?.replay?.items.map((item) => item.type), ['function_call']);
  });

  test('surfaces thinking blocks as reasoning + reasoningSignature', () => {
    const native: AnthropicMessagesResponse = {
      id: 'msg_c',
      role: 'assistant',
      model: 'claude-3-5-haiku-20241022',
      content: [
        { type: 'thinking', thinking: 'analyze...', signature: 'sig_abc' },
        { type: 'text', text: 'answer' },
      ],
      stop_reason: 'end_turn',
      usage: { input_tokens: 8, output_tokens: 5 },
    };
    const res = fromNative(native, 'anthropic', false);
    assert.equal(res.reasoning, 'analyze...');
    assert.equal(res.reasoningSignature, 'sig_abc');
    assert.equal(res.text, 'answer');
  });

  test('replays an interleaved signed thinking, tool, and text turn in native order', () => {
    const res = fromNative({
      id: 'msg_ordered', role: 'assistant', model: 'claude-3-5-haiku-20241022',
      content: [
        { type: 'thinking', thinking: 'consider', signature: 'sig_1' },
        { type: 'text', text: 'before' },
        { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'x' } },
        { type: 'text', text: 'after' },
      ],
      stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 },
    }, 'anthropic', false);
    assert.deepEqual(res.assistant?.replay?.items.map((item) => item.type), [
      'reasoning', 'message', 'function_call', 'message',
    ]);
    assert.deepEqual(res.assistant?.replay?.items.map((item) => [item.id, item.idSource]), [
      ['reasoning_0', 'router'], ['message_1', 'router'], ['call_2', 'router'], ['message_3', 'router'],
    ]);
    assert.deepEqual(toNative({ model: 'm', messages: [res.assistant] }).messages[0]?.content, [
      { type: 'thinking', thinking: 'consider', signature: 'sig_1' },
      { type: 'text', text: 'before' },
      { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'x' } },
      { type: 'text', text: 'after' },
    ]);
  });

  test('cache usage fields propagate into canonical Usage', () => {
    const native: AnthropicMessagesResponse = {
      id: 'msg_d',
      role: 'assistant',
      model: 'claude-3-5-haiku-20241022',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: {
        input_tokens: 10,
        output_tokens: 1,
        cache_read_input_tokens: 200,
        cache_creation_input_tokens: 50,
        output_tokens_details: { thinking_tokens: 1 },
      },
    };
    const res = fromNative(native, 'anthropic', false);
    assert.equal(res.usage.cachedInputTokens, 200);
    assert.equal(res.usage.cacheCreationInputTokens, 50);
    assert.equal(res.usage.inputTokens, 10 + 200 + 50);
    assert.equal(res.usage.reasoningOutputTokens, 1);
    // Totals roll up everything billed.
    assert.equal(res.usage.totalTokens, 10 + 1 + 200 + 50);
  });


  test('preserves an empty refusal as a content-filter response', () => {
    const native: AnthropicMessagesResponse = {
      id: 'msg_refusal',
      role: 'assistant',
      model: 'claude-3-5-haiku-20241022',
      content: [],
      stop_reason: 'refusal',
      usage: { input_tokens: 5, output_tokens: 0 },
    };
    const response = fromNative(native, 'anthropic', false);
    assert.equal(response.text, '');
    assert.equal(response.finishReason, 'content_filter');
  });
});

describe('anthropic translator: mapStopReason', () => {
  test('refusal → content_filter', () => {
    assert.equal(mapStopReason('refusal'), 'content_filter');
  });
  test('unknown / null → stop (defensive default)', () => {
    assert.equal(mapStopReason(null), 'stop');
    assert.equal(mapStopReason('what'), 'stop');
  });
});
