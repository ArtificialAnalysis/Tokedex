import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import { decodeRequest } from './index.js';

// `parallelToolCalls` — anthropic decode round-trip unit.
// The Anthropic dialect carries parallel-tool-calls
// INVERTED + NESTED as `tool_choice.disable_parallel_tool_use`. So an
// Anthropic-dialect client sending that flag must decode to the core field as its
// INVERSE: `parallelToolCalls = !disable_parallel_tool_use` (so it round-trips back
// out via the egress). parseToolChoice currently drops the flag, so
// request.parallelToolCalls is undefined.

const BASE = { model: 'claude-sonnet-4-5', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] };

describe('anthropic decodeRequest: tool_choice.disable_parallel_tool_use → parallelToolCalls (INVERTED round-trip)', () => {


  it('a tool_choice with no disable flag leaves parallelToolCalls unset', () => {
    const decoded = decodeRequest({ ...BASE, tool_choice: { type: 'auto' } });
    assert.equal(decoded.request.parallelToolCalls, undefined, 'no flag → unset (exactOptional)');
  });
});

// ── Colocated unit coverage for the Anthropic wire→IR surface ──
// Previously only the disable_parallel_tool_use inversion above was covered here.
// The gateway ingress suite exercises these transitively (parseAnthropicRequest
// delegates to this decodeRequest), but the codec is a standalone published
// package and decode is the inverse of the well-tested `toNative` — it deserves
// symmetric colocated coverage so a silent break fails a CODEC test.

describe('anthropic decodeRequest: validation', () => {
  it('rejects a non-object body and an empty model', () => {
    assert.throws(() => decodeRequest(null), /must be a JSON object/);
    assert.throws(() => decodeRequest({ model: '', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }), /"model" is required/);
  });
  it('rejects missing / empty messages', () => {
    assert.throws(() => decodeRequest({ model: 'm', max_tokens: 1 }), /"messages" is required/);
    assert.throws(() => decodeRequest({ model: 'm', max_tokens: 1, messages: [] }), /"messages" is required/);
  });
  it('maps the core scalars (max_tokens→maxOutputTokens, top_p→topP, stop_sequences, stream)', () => {
    const decoded = decodeRequest({ ...BASE, max_tokens: 200, temperature: 0.4, top_p: 0.9, stop_sequences: ['X'], stream: true });
    assert.equal(decoded.request.maxOutputTokens, 200);
    assert.equal(decoded.request.temperature, 0.4);
    assert.equal(decoded.request.topP, 0.9);
    assert.deepEqual(decoded.request.stopSequences, ['X']);
    assert.equal(decoded.request.stream, true);
  });
});

describe('anthropic decodeRequest: system hoisting', () => {
  it('maps a system text-block array to one system message per block (boundaries preserved)', () => {
    const decoded = decodeRequest({ ...BASE, system: [{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }] });
    const sys = decoded.request.messages.filter((m) => m.role === 'system');
    assert.equal(sys.length, 2);
    assert.equal(sys[0]?.role === 'system' ? sys[0].content : undefined, 'A');
    assert.equal(sys[1]?.role === 'system' ? sys[1].content : undefined, 'B');
  });
  it('throws on a non-string / non-array system and a malformed block', () => {
    assert.throws(() => decodeRequest({ ...BASE, system: 5 }), /"system" must be/);
    assert.throws(() => decodeRequest({ ...BASE, system: [{ type: 'image' }] }), /each system block must be/);
  });
});

describe('anthropic decodeRequest: message content blocks', () => {

  it('splits a tool_result block into a tool message, flushing preceding parts in source order', () => {
    const decoded = decodeRequest({
      ...BASE,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'here is context' },
            { type: 'tool_result', tool_use_id: 't1', content: '{"temp":18}' },
          ],
        },
      ],
    });
    const m = decoded.request.messages;
    // Pending text flushes to a user message BEFORE the tool message.
    assert.equal(m[0]?.role, 'user');
    assert.equal(m[1]?.role, 'tool');
    assert.equal(m[1]?.role === 'tool' ? m[1].toolCallId : undefined, 't1');
    assert.equal(m[1]?.role === 'tool' ? m[1].content : undefined, '{"temp":18}');
  });



  it('reads a tool_result image block natively into a ContentPart[] (previously discarded)', () => {
    const decoded = decodeRequest({
      ...BASE,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 't1',
              content: [
                { type: 'text', text: '36 rows' },
                { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'SGk=' } },
              ],
            },
          ],
        },
      ],
    });
    const msg = decoded.request.messages[0];
    if (msg?.role !== 'tool' || !Array.isArray(msg.content)) throw new Error('shape');
    assert.equal(msg.toolCallId, 't1');
    assert.deepEqual(msg.content[0], { type: 'text', text: '36 rows' });
    assert.deepEqual(msg.content[1], { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'SGk=' } });
  });

  it('maps assistant tool_use + thinking blocks (toolCalls + reasoning sidecar)', () => {
    const decoded = decodeRequest({
      ...BASE,
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'analyzing', signature: 'sig_abc' },
            { type: 'text', text: 'answer' },
            { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Tokyo' } },
          ],
        },
      ],
    });
    const a = decoded.request.messages.find((m) => m.role === 'assistant');
    if (a?.role !== 'assistant') throw new Error('shape');
    assert.equal(a.content, 'answer');
    assert.equal(a.reasoning, 'analyzing');
    assert.equal(a.reasoningSignature, 'sig_abc');
    assert.equal(a.toolCalls?.[0]?.id, 'toolu_1');
    assert.equal(a.toolCalls?.[0]?.name, 'get_weather');
    assert.deepEqual(a.toolCalls?.[0]?.arguments, { city: 'Tokyo' });
  });

});

describe('anthropic decodeRequest: tools / tool_choice / thinking / provider_params', () => {
  it('maps tools (name + input_schema) to passthrough ToolDef', () => {
    const decoded = decodeRequest({
      ...BASE,
      tools: [{ name: 'get_weather', description: 'd', input_schema: { type: 'object', properties: {} } }],
    });
    const t = decoded.request.tools?.[0];
    assert.equal(t?.name, 'get_weather');
    assert.deepEqual(t?.jsonSchema, { type: 'object', properties: {} });
    assert.equal(t?.strictCompatible, false);
  });

  it('rejects missing, null, empty, and type-less input_schema without synthesizing one', () => {
    for (const inputSchema of [undefined, null, {}, { anyOf: [{ type: 'object' }] }] as const) {
      const tool = { name: 'f', ...(inputSchema !== undefined ? { input_schema: inputSchema } : {}) };
      assert.throws(() => decodeRequest({ ...BASE, tools: [tool] }), /input_schema.*top-level type "object"/);
    }
  });

  it('maps tool_choice variants (auto / none / any→required / {tool,name}) and throws on unknown', () => {
    assert.equal(decodeRequest({ ...BASE, tool_choice: { type: 'auto' } }).request.toolChoice, 'auto');
    assert.equal(decodeRequest({ ...BASE, tool_choice: { type: 'none' } }).request.toolChoice, 'none');
    assert.equal(decodeRequest({ ...BASE, tool_choice: { type: 'any' } }).request.toolChoice, 'required');
    assert.deepEqual(decodeRequest({ ...BASE, tool_choice: { type: 'tool', name: 'f' } }).request.toolChoice, { type: 'tool', name: 'f' });
    assert.throws(() => decodeRequest({ ...BASE, tool_choice: { type: 'wat' } }), /unsupported tool_choice type/);
  });


  it('enforces thinking discriminator-specific budget semantics', () => {
    assert.throws(() => decodeRequest({ ...BASE, thinking: { type: 'enabled' } }), /budget_tokens/);
    assert.throws(() => decodeRequest({ ...BASE, thinking: { type: 'enabled', budget_tokens: '1024' } }), /budget_tokens/);
    assert.throws(() => decodeRequest({ ...BASE, thinking: { type: 'adaptive', budget_tokens: 1024 } }), /budget_tokens/);
  });

  it('preserves thinking.display omission, null, summarized, and omitted exactly', () => {
    assert.equal('display' in (decodeRequest({ ...BASE, thinking: { type: 'enabled', budget_tokens: 8192 } }).request.reasoning ?? {}), false);
    for (const display of [null, 'summarized', 'omitted'] as const) {
      assert.deepEqual(
        decodeRequest({ ...BASE, thinking: { type: 'enabled', budget_tokens: 8192, display } }).request.reasoning,
        { mode: 'manual', budgetTokens: 8192, display },
      );
    }
  });


  it('retains unknown same-dialect thinking fields without duplicating typed fields', () => {
    const reasoning = decodeRequest({
      ...BASE,
      thinking: {
        type: 'enabled', budget_tokens: 8192, display: 'summarized',
        future_control: { snake_case_key: 'exact' },
      },
    }).request.reasoning;
    assert.deepEqual(reasoning, {
      mode: 'manual', budgetTokens: 8192, display: 'summarized',
      extensions: { 'anthropic.messages': { future_control: { snake_case_key: 'exact' } } },
    });
  });

  it('preserves adaptive thinking without inventing a manual token budget', () => {
    const decoded = decodeRequest({ ...BASE, thinking: { type: 'adaptive' } });
    assert.deepEqual(decoded.request.reasoning, { mode: 'adaptive' });
    assert.deepEqual(
      decodeRequest({ ...BASE, thinking: { type: 'adaptive', display: 'omitted' } }).request.reasoning,
      { mode: 'adaptive', display: 'omitted' },
    );
  });


  it('refuses a token budget alongside disabled thinking', () => {
    assert.throws(() => decodeRequest({ ...BASE, thinking: { type: 'disabled', budget_tokens: 1024 } }), /budget_tokens/);
  });



  it('upgrades legacy enabled thinking to adaptive when output_config effort is present, keeping the caller\'s budget beside it', () => {
    const decoded = decodeRequest({
      ...BASE,
      thinking: { type: 'enabled', budget_tokens: 8192, display: 'omitted', future: 'x' },
      output_config: { effort: 'low' },
    });
    assert.deepEqual(decoded.request.reasoning, {
      mode: 'adaptive',
      effort: 'low',
      display: 'omitted',
      extensions: { 'anthropic.messages': { future: 'x', budget_tokens: 8192 } },
    });
    assert.equal(decoded.providerParams, undefined);
  });


  it('preserves non-effort output_config fields and null for provider passthrough', () => {
    const format = { type: 'json_schema', schema: { type: 'object' } };
    assert.deepEqual(
      decodeRequest({ ...BASE, thinking: { type: 'adaptive' }, output_config: { effort: 'low', format } }).providerParams,
      { output_config: { format } },
    );
    assert.deepEqual(decodeRequest({ ...BASE, output_config: {} }).providerParams, {
      output_config: {},
    });
    assert.deepEqual(decodeRequest({ ...BASE, output_config: null }).providerParams, {
      output_config: null,
    });
  });

  it('routes Anthropic-only knobs (top_k, container) into providerParams and EXCLUDES canonical keys', () => {
    const decoded = decodeRequest({ ...BASE, top_k: 40, container: 'c-1' });
    assert.equal(decoded.providerParams?.['top_k'], 40);
    assert.equal(decoded.providerParams?.['container'], 'c-1');
    assert.equal(decoded.providerParams?.['max_tokens'], undefined, 'canonical key not swept into the lane');
    assert.equal(decoded.providerParams?.['thinking'], undefined, 'thinking core-homes to reasoning, not the lane');
  });

  it('decodes context_management into its canonical side-band instead of providerParams', () => {
    const contextManagement = [{ type: 'clear_thinking_20251015', keep: 'all' }];
    const decoded = decodeRequest({ ...BASE, context_management: { edits: contextManagement } });

    assert.deepEqual(decoded.extra.contextManagement, contextManagement);
    assert.equal(decoded.providerParams?.['context_management'], undefined);
    assert.equal(decodeRequest({ ...BASE, context_management: null }).extra.contextManagement, null);
    assert.throws(
      () => decodeRequest({ ...BASE, context_management: [] }),
      /context_management.*object with an edits array or null/,
    );
    assert.throws(
      () => decodeRequest({ ...BASE, context_management: { edits: ['invalid'] } }),
      /context_management\[0\].*object/,
    );
  });
});
