import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import type {
  OutputItem,
  ModelStreamEvent,
  ProviderIngressContext,
  WireExtensions,
} from '@tokedex/core/ir';
import { assertCanonicalResponse, assertModelStreamEvent } from '@tokedex/core/ir';
import { ANTHROPIC_MESSAGES_PROFILE } from './provider/profile.js';
import { createAnthropicStreamDecoder } from './provider/stream-decoder.js';
import { decodeAnthropicResponse } from './provider/decode-response.js';
import { encodeCompiledAnthropicResponse } from './native/encode-response.js';
import { createAnthropicPublicStreamProjector } from './public-canonical.js';
import { anthropicChunkExtractor } from './chunk-extractor.js';


function context(): ProviderIngressContext {
  return {
    profile: ANTHROPIC_MESSAGES_PROFILE,
    publicResponseIdFor: () => 'resp_public',
  };
}

describe('Anthropic canonical stream decoding', () => {
  it('decodes an empty refusal as an incomplete content-filter response with typed stop_details', () => {
    const decoded = decodeAnthropicResponse({
      id: 'msg_refusal', type: 'message', role: 'assistant', model: 'claude-test',
      content: [], stop_reason: 'refusal', stop_sequence: null,
      // Native fidelity retains this provider detail; gateway variants must not log it.
      stop_details: { type: 'refusal', explanation: 'sensitive provider text' },
      usage: { input_tokens: 1, output_tokens: 0 },
    }, context()).responses[0];
    assert.ok(decoded);
    assert.equal(decoded.status, 'incomplete');
    assert.deepEqual(decoded.output, []);
    assert.deepEqual(decoded.termination, { reason: 'content_filter', nativeReason: 'refusal', details: { type: 'refusal', explanation: 'sensitive provider text' } });
  });

  it('finishes an empty refusal stream exactly once', () => {
    const decoder = createAnthropicStreamDecoder(context());
    const events = [
      ...decoder.decode('message_start', { type: 'message_start', message: { id: 'msg_refusal', type: 'message', role: 'assistant', model: 'claude-test', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }),
      ...decoder.decode('message_delta', { type: 'message_delta', delta: { stop_reason: 'refusal', stop_sequence: null, stop_details: { type: 'refusal', category: null, explanation: null } }, usage: { output_tokens: 0 } }),
      ...decoder.decode('message_stop', { type: 'message_stop' }),
    ];
    assert.equal(events.filter(({ event }) => event.type === 'response.incomplete').length, 1);
    const terminal = events.at(-1)?.event;
    assert.deepEqual(terminal?.type === 'response.incomplete' ? terminal.response.termination : undefined, { reason: 'content_filter', nativeReason: 'refusal', details: { type: 'refusal', category: null, explanation: null } });
  });

  it('keeps explicit end_turn ahead of client-visible tool calls for buffered and streamed responses', () => {
    const wire = {
      id: 'msg_provider', type: 'message', role: 'assistant', model: 'claude-test',
      content: [{ type: 'tool_use', id: 'tool_1', name: 'weather', input: {} }],
      stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
    };
    assert.equal(decodeAnthropicResponse(wire, context()).responses[0]?.termination?.reason, 'stop');

    const decoder = createAnthropicStreamDecoder(context());
    const events: ModelStreamEvent[] = [];
    events.push(...decoder.decode('message_start', { type: 'message_start', message: { ...wire, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } }));
    events.push(...decoder.decode('content_block_start', { type: 'content_block_start', index: 0, content_block: wire.content[0] }));
    events.push(...decoder.decode('content_block_stop', { type: 'content_block_stop', index: 0 }));
    events.push(...decoder.decode('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }));
    events.push(...decoder.decode('message_stop', { type: 'message_stop' }));
    const completed = events.find((event) => event.event.type === 'response.completed');
    assert.equal(completed?.event.type === 'response.completed' ? completed.event.response.termination?.reason : undefined, 'stop');
  });

  it('decodes unsigned thinking, buffered and streamed, as reasoning with no replay state', () => {
    // Hosts serving open models on the Messages wire return thinking with no signature.
    const wire = {
      id: 'msg_unsigned', type: 'message', role: 'assistant', model: 'open-model-test',
      content: [{ type: 'thinking', thinking: 'thought' }, { type: 'text', text: 'answer' }],
      stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 2 },
    };
    for (const content of [wire.content, [{ ...wire.content[0], signature: '' }, wire.content[1]]]) {
      const [reasoning] = decodeAnthropicResponse({ ...wire, content }, context()).responses[0]!.output;
      assert.equal(reasoning?.type, 'reasoning');
      assert.equal(reasoning?.type === 'reasoning' ? reasoning.providerState : 'not reasoning', undefined);
    }

    const decoder = createAnthropicStreamDecoder(context());
    const events: ModelStreamEvent[] = [
      ...decoder.decode('message_start', { type: 'message_start', message: { ...wire, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } }),
      ...decoder.decode('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }),
      ...decoder.decode('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'thought' } }),
      ...decoder.decode('content_block_stop', { type: 'content_block_stop', index: 0 }),
      ...decoder.decode('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } }),
      ...decoder.decode('message_stop', { type: 'message_stop' }),
    ];
    assert.equal(events.some(({ event }) => event.type === 'response.provider_replay_state.added'), false);
    const completed = events.find(({ event }) => event.type === 'response.completed')?.event;
    assert.equal(completed?.type === 'response.completed' ? completed.response.output[0]?.type : undefined, 'reasoning');
  });

  it('assembles signature deltas into one private reasoning replay state', () => {
    const decoder = createAnthropicStreamDecoder(context());
    const events: ModelStreamEvent[] = [];
    const decode = (event: string, data: unknown): void => {
      events.push(...decoder.decode(event, data));
    };

    decode('message_start', {
      type: 'message_start',
      message: {
        id: 'msg_provider',
        type: 'message',
        role: 'assistant',
        model: 'claude-test',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 3, output_tokens: 0 },
      },
    });
    decode('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'thinking', thinking: '', signature: '' },
    });
    decode('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: 'reasoning' },
    });
    decode('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'signature_delta', signature: 'sig_' },
    });
    decode('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'signature_delta', signature: 'abc' },
    });
    decode('content_block_stop', { type: 'content_block_stop', index: 0 });
    decode('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 1 },
    });
    decode('message_stop', { type: 'message_stop' });

    const replayEvents = events.filter(({ event }) => event.type === 'response.provider_replay_state.added');
    assert.equal(replayEvents.length, 1);
    assert.deepEqual(
      replayEvents[0]?.event.type === 'response.provider_replay_state.added'
        ? replayEvents[0].event.state
        : undefined,
      { type: 'anthropic.thinking', signature: 'sig_abc' },
    );
    const completed = events.find(({ event }) => event.type === 'response.completed');
    const output = completed?.event.type === 'response.completed' ? completed.event.response.output[0] : undefined;
    assert.equal(output?.type, 'reasoning');
    assert.deepEqual(output?.type === 'reasoning' ? output.providerState : undefined, [
      { type: 'anthropic.thinking', signature: 'sig_abc' },
    ]);
  });
});

describe('Anthropic custom tools', () => {
  const patch = '*** Begin Patch\n+"x" \\ ✓\n*** End Patch\n';
  const customContext = (): ProviderIngressContext => ({ ...context(), customToolNames: new Set(['apply_patch']) });
  const toolUse = (input: unknown) => ({
    id: 'msg_patch', type: 'message', role: 'assistant', model: 'claude-test',
    content: [{ type: 'tool_use', id: 'toolu_patch', name: 'apply_patch', input }],
    stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
  });


  it('refuses a custom tool call whose input is not a single string', () => {
    for (const input of [{ input: 3 }, { input: patch, extra: true }, {}]) {
      assert.throws(() => decodeAnthropicResponse(toolUse(input), customContext()), /custom tool apply_patch call input is not/u, JSON.stringify(input));
    }
    const decoder = createAnthropicStreamDecoder(customContext());
    decoder.decode('message_start', { type: 'message_start', message: { id: 'msg_patch', type: 'message', role: 'assistant', model: 'claude-test', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } });
    decoder.decode('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_patch', name: 'apply_patch', input: {} } });
    decoder.decode('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"input": 3}' } });
    assert.throws(() => decoder.decode('content_block_stop', { type: 'content_block_stop', index: 0 }), /not a single string/u);
  });


});

describe('Anthropic canonical stream: server-owned blocks', () => {
  it('carries a streamed opaque block to the decoder instead of failing closed', () => {
    const decoder = createAnthropicStreamDecoder(context());
    const mcpToolUse = { type: 'mcp_tool_use', id: 'mcptoolu_1', name: 'search', input: {} };
    const events: ModelStreamEvent[] = [
      ...decoder.decode('message_start', { type: 'message_start', message: {
        id: 'msg_opaque', type: 'message', role: 'assistant', model: 'claude-sonnet-5', content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 2, output_tokens: 0 },
      } }),
      ...decoder.decode('content_block_start', { type: 'content_block_start', index: 0, content_block: mcpToolUse }),
      ...decoder.decode('content_block_stop', { type: 'content_block_stop', index: 0 }),
      ...decoder.decode('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }),
      ...decoder.decode('message_stop', { type: 'message_stop' }),
    ];
    const added = events.find(({ event }) => event.type === 'response.output_item.added')?.event;
    assert.ok(added !== undefined && 'item' in added);
    assert.equal(added.item.type, 'opaque');
    assert.equal(events.at(-1)?.event.type, 'response.completed');
  });
});

describe('Anthropic fallback stream lifecycle', () => {
  const marker = {
    type: 'fallback', from: { model: 'claude-fable-5-1' }, to: { model: 'claude-opus-5' },
    trigger: { type: 'refusal', category: null },
  };
  const start = {
    type: 'message_start', message: {
      id: 'msg_fallback', type: 'message', role: 'assistant', model: 'claude-fable-5-1', content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 2, output_tokens: 0 },
    },
  };
  const terminal = {
    type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 },
  };
  const fullTurn = [
    start,
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'before' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: marker },
    { type: 'content_block_stop', index: 1 },
    { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'after' } },
    { type: 'content_block_stop', index: 2 },
    terminal,
    { type: 'message_stop' },
  ];

  it('keeps the complete fallback marker between canonical output segments', () => {
    const decoder = createAnthropicStreamDecoder(context());
    const events = fullTurn.flatMap((event) => decoder.decode(event.type, event));
    assert.deepEqual(decoder.finish(), []);
    assert.equal(events.filter(({ event }) => event.type === 'response.completed').length, 1);
    const completed = events.at(-1)?.event;
    assert.ok(completed?.type === 'response.completed');
    assert.deepEqual(completed.response.output.map((item) => item.type), ['message', 'opaque', 'message']);
    const fallback = completed.response.output[1];
    assert.ok(fallback?.type === 'opaque');
    assert.equal(fallback.nativeType, 'fallback');
    assert.deepEqual(fallback.data, marker);
    assert.deepEqual(events.filter(({ event }) => event.type === 'response.output_text.delta').map(({ event }) => event.type === 'response.output_text.delta' ? event.delta : undefined), ['before', 'after']);
    assert.equal(completed.response.usage?.totalTokens, 5);
  });

  it('keeps the SDK marker balanced without manufacturing assistant replay', () => {
    const state = anthropicChunkExtractor.newState();
    const deltas = fullTurn.flatMap((event) => anthropicChunkExtractor.extract({ event: event.type, data: event }, state));
    assert.deepEqual(anthropicChunkExtractor.finalize(state), []);
    assert.equal(state.blocks.size, 0);
    assert.equal(state.sawOpaqueBlock, true);
    assert.equal(state.stopped, true);
    assert.deepEqual(deltas.flatMap((delta) => delta.text === undefined ? [] : [delta.text]), ['before', 'after']);
    assert.equal(deltas.filter((delta) => delta.finishReason === 'stop').length, 1);
    assert.ok(deltas.every((delta) => delta.assistant === undefined));
    assert.deepEqual(deltas.find((delta) => delta.usage !== undefined)?.usage, { inputTokens: 2, outputTokens: 3, totalTokens: 5 });
  });

  for (const [name, create] of [
    ['canonical', () => {
      const decoder = createAnthropicStreamDecoder(context());
      return (event: string, data: unknown) => decoder.decode(event, data);
    }],
    ['SDK extractor', () => {
      const state = anthropicChunkExtractor.newState();
      return (event: string, data: unknown) => anthropicChunkExtractor.extract({ event, data }, state);
    }],
  ] as const) {
    // A fallback is an ordinary start/stop pair with no deltas. Compaction and
    // unknown deltas remain unadmitted by stateless validation, but the direct
    // extractor must also reject them rather than treating this marker as opaque.
    for (const delta of [
      { type: 'text_delta', text: 'invalid fallback payload' },
      { type: 'thinking_delta', thinking: 'invalid fallback payload' },
      { type: 'signature_delta', signature: 'invalid fallback payload' },
      { type: 'input_json_delta', partial_json: '{}' },
      { type: 'citations_delta', citation: {} },
      { type: 'compaction_delta', content: 'invalid fallback payload' },
      { type: 'unknown_opaque_delta', data: {} },
    ]) {
      it(`${name} rejects ${delta.type} addressing an active fallback before emitting a delta`, () => {
        const decode = create();
        decode('message_start', start);
        decode('content_block_start', { type: 'content_block_start', index: 0, content_block: marker });
        let emitted: readonly unknown[] = [];
        assert.throws(() => {
          emitted = decode('content_block_delta', { type: 'content_block_delta', index: 0, delta });
        }, TypeError);
        assert.deepEqual(emitted, []);
      });
    }

    it(`${name} preserves the existing nonfallback opaque lifecycle`, () => {
      const decode = create();
      decode('message_start', start);
      decode('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'mcp_tool_use', id: 'mcp_test', name: 'search', input: {} } });
      assert.deepEqual(decode('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } }), []);
      decode('content_block_stop', { type: 'content_block_stop', index: 0 });
      decode('message_delta', terminal);
      assert.doesNotThrow(() => decode('message_stop', { type: 'message_stop' }));
    });
  }
});

describe('a block Claude streams that no other API has', () => {
  const inputDelta = (partial_json: string) => ({ type: 'input_json_delta', partial_json });
  it.each([
    ['a server tool with its input in pieces', { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_fetch', input: {} }, [inputDelta(''), inputDelta('{"url":"https://exa'), inputDelta('mple.test/\\u00e9"}')], { input: { url: 'https://example.test/é' } }],
    ['a server tool with no input', { type: 'mcp_tool_use', id: 'mcptoolu_1', name: 'list', server_name: 'docs', input: {} }, [], {}],
    ['a result', { type: 'web_fetch_tool_result', tool_use_id: 'srvtoolu_1', content: { type: 'web_fetch_tool_result_error', error_code: 'unavailable' } }, [], {}],
  ])('%s is the block a whole answer holds', (_name, opened, deltas, added) => {
    const decoder = createAnthropicStreamDecoder(context());
    const usage = { input_tokens: 2, output_tokens: 3 };
    const message = { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-fixture', content: [], stop_reason: null, stop_sequence: null, usage };
    decoder.decode('message_start', { type: 'message_start', message });
    decoder.decode('content_block_start', { type: 'content_block_start', index: 0, content_block: opened });
    for (const delta of deltas) decoder.decode('content_block_delta', { type: 'content_block_delta', index: 0, delta });
    decoder.decode('content_block_stop', { type: 'content_block_stop', index: 0 });
    decoder.decode('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } });
    const [streamed] = decoder.decode('message_stop', { type: 'message_stop' }).flatMap(({ event }) => event.type === 'response.completed' ? [event.response] : []);
    const whole = decodeAnthropicResponse({ ...message, content: [{ ...opened, ...added }], stop_reason: 'end_turn' }, context());
    const blocks = (output: readonly OutputItem[] = []) => output.map((item) => item.type === 'opaque' ? item.data : item);
    assert.deepEqual(blocks(whole.responses[0]?.output), [{ ...opened, ...added }]);
    assert.deepEqual(blocks(streamed?.output), [{ ...opened, ...added }]);
  });
});

describe('Anthropic internal beta usage metadata', () => {
  const counts = { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const iterations = [
    { ...counts, type: 'message', model: null, cache_creation: null },
    { ...counts, type: 'compaction' },
    { ...counts, type: 'advisor_message', model: 'claude-opus-5' },
    { ...counts, type: 'fallback_message', model: 'claude-opus-5' },
  ];
  const credit = { status: { type: 'not_applied', reason: 'expired' } };
  const base = {
    id: 'msg_usage', type: 'message', role: 'assistant', model: 'claude-fable-5-1', content: [],
    stop_reason: 'stop_sequence', stop_sequence: 'END', usage: { input_tokens: 2, output_tokens: 3 },
  };
  const metadata = (response: { readonly extensions?: WireExtensions }) => response.extensions?.['anthropic.messages']?.['usage'];
  const stream = (initial: Record<string, unknown>, updates: readonly Record<string, unknown>[]) => {
    const decoder = createAnthropicStreamDecoder(context());
    const events = [...decoder.decode('message_start', {
      type: 'message_start', message: { ...base, stop_reason: null, stop_sequence: null, usage: { input_tokens: 2, output_tokens: 0, ...initial } },
    })];
    updates.forEach((update, index) => events.push(...decoder.decode('message_delta', {
      type: 'message_delta', delta: { stop_reason: index === updates.length - 1 ? 'stop_sequence' : null, stop_sequence: index === updates.length - 1 ? 'END' : null },
      usage: { output_tokens: 3, ...update },
    })));
    events.push(...decoder.decode('message_stop', { type: 'message_stop' }));
    assert.deepEqual(decoder.finish(), []);
    events.forEach((event) => assertModelStreamEvent(event));
    const created = events[0]?.event;
    const terminal = events.at(-1)?.event;
    assert.ok(created?.type === 'response.created');
    assert.ok(terminal?.type === 'response.completed');
    assertCanonicalResponse(terminal.response);
    assert.deepEqual(terminal.response.usage, { inputTokens: 2, outputTokens: 3, totalTokens: 5 });
    assert.equal(terminal.response.extensions?.['anthropic.messages']?.['stopSequence'], 'END');
    return { created: created.response, terminal: terminal.response };
  };

  it('preserves validated buffered iteration order and credit without changing returned-attempt totals', () => {
    const raw = structuredClone({ ...base, usage: { ...base.usage, iterations, fallback_credit: credit } });
    const response = decodeAnthropicResponse(raw, context()).responses[0];
    assert.ok(response);
    assertCanonicalResponse(response);
    assert.deepEqual(metadata(response), { effective: { iterations, fallback_credit: credit } });
    assert.deepEqual(response.usage, { inputTokens: 2, outputTokens: 3, totalTokens: 5 });
    assert.equal(response.extensions?.['anthropic.messages']?.['stopSequence'], 'END');
    raw.usage.iterations[0]!.input_tokens = 99;
    assert.deepEqual(metadata(response), { effective: { iterations, fallback_credit: credit } });
    const kept = metadata(response) as { effective: { iterations: { input_tokens: number }[] } };
    kept.effective.iterations[1]!.input_tokens = 88;
    assert.equal(raw.usage.iterations[1]!.input_tokens, 10);
  });


  it('preserves initial nulls and exact empty source frames before late usage metadata', () => {
    const initial = { iterations: null, fallback_credit: null };
    const unchanged = stream(initial, [{}]);
    assert.deepEqual(metadata(unchanged.created), { effective: initial, message_start: initial });
    assert.deepEqual(metadata(unchanged.terminal), { effective: initial, message_start: initial, message_delta: {} });
    const late = stream({}, [{ fallback_credit: credit }]);
    assert.equal(metadata(late.created), undefined);
    assert.deepEqual(metadata(late.terminal), { effective: { fallback_credit: credit }, message_start: {}, message_delta: { fallback_credit: credit } });
  });

  it('retains effective fields on terminal null or omission while retaining exact source presence', () => {
    const initial = { iterations, fallback_credit: credit };
    for (const latest of [{}, { iterations: null, fallback_credit: null }]) {
      const { terminal } = stream(initial, [latest]);
      assert.deepEqual(metadata(terminal), { effective: initial, message_start: initial, message_delta: latest });
    }
  });


  it('leaves ordinary stream extension shape unchanged when selected fields never appear', () => {
    const { created, terminal } = stream({ iterations: undefined }, [{ fallback_credit: undefined }]);
    assert.equal(created.extensions, undefined);
    assert.deepEqual(terminal.extensions, { 'anthropic.messages': { stopSequence: 'END' } });
  });

  it('isolates source and published metadata mutations from private streaming snapshots', () => {
    const decoder = createAnthropicStreamDecoder(context());
    const initial = structuredClone({ iterations, fallback_credit: credit });
    const created = decoder.decode('message_start', { type: 'message_start', message: { ...base, stop_reason: null, stop_sequence: null, usage: { input_tokens: 2, output_tokens: 0, ...initial } } })[0]?.event;
    assert.ok(created?.type === 'response.created');
    const kept = metadata(created.response) as { effective: { iterations: { input_tokens: number }[] }; message_start: { iterations: { input_tokens: number }[] } };
    kept.effective.iterations[0]!.input_tokens = 99;
    kept.message_start.iterations[1]!.input_tokens = 88;
    assert.equal(initial.iterations[0]!.input_tokens, 10);
    initial.iterations[2]!.input_tokens = 77;
    const delta = { fallback_credit: structuredClone({ status: { type: 'redeemed' } }) };
    decoder.decode('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3, ...delta } });
    delta.fallback_credit.status.type = 'mutated after validation';
    const terminal = decoder.decode('message_stop', { type: 'message_stop' })[0]?.event;
    assert.ok(terminal?.type === 'response.completed');
    assert.deepEqual(metadata(terminal.response), {
      effective: { iterations, fallback_credit: { status: { type: 'redeemed' } } },
      message_start: { iterations, fallback_credit: credit },
      message_delta: { fallback_credit: { status: { type: 'redeemed' } } },
    });
  });
});

// Captured provider replies (HTTP 200) for a turn that ends with nothing to
// say: a stop sequence that matched the first tokens, and `tool_choice: none`
// over a turn the model would have spent on a tool call.
const EMPTY_END_TURN_WIRE = {
  id: 'msg_01none', type: 'message', role: 'assistant', model: 'claude-sonnet-5',
  content: [], stop_reason: 'end_turn', stop_sequence: null,
  usage: { input_tokens: 30, output_tokens: 1 },
};

describe('Anthropic empty terminal responses', () => {


  it('keeps an empty tool-use or continuation response malformed', () => {
    for (const stopReason of ['tool_use', 'pause_turn', 'model_context_window_exceeded']) {
      assert.throws(
        () => decodeAnthropicResponse({ ...EMPTY_END_TURN_WIRE, stop_reason: stopReason }, context()),
        TypeError,
        stopReason,
      );
    }
  });

  it('ends output that never matched the caller\'s schema as incomplete, buffered and streamed', () => {
    const wire = { ...EMPTY_END_TURN_WIRE, stop_reason: 'schema_enforcement_failed', stop_details: null };
    const decoded = decodeAnthropicResponse(wire, context());
    assert.equal(decoded.responses[0]!.status, 'incomplete');
    assert.deepEqual(decoded.responses[0]!.termination, { reason: 'length', nativeReason: 'schema_enforcement_failed' });
    assert.equal(encodeCompiledAnthropicResponse(decoded, { id: 'msg_public', model: 'fixture-model' })['stop_reason'], 'schema_enforcement_failed');

    const decoder = createAnthropicStreamDecoder(context());
    const events = [
      ...decoder.decode('message_start', { type: 'message_start', message: { ...wire, stop_reason: null } }),
      ...decoder.decode('message_delta', { type: 'message_delta', delta: { stop_reason: 'schema_enforcement_failed', stop_sequence: null, stop_details: null }, usage: { output_tokens: 1 } }),
      ...decoder.decode('message_stop', { type: 'message_stop' }),
    ];
    const terminal = events.at(-1)!.event;
    assert.ok(terminal.type === 'response.incomplete');
    assert.deepEqual(terminal.response.termination, { reason: 'length', nativeReason: 'schema_enforcement_failed' });
  });

  it('preserves a token limit reached before the first content block, buffered and streamed', () => {
    const usage = { input_tokens: 9, output_tokens: 1, output_tokens_details: { thinking_tokens: 0 } };
    const decoded = decodeAnthropicResponse({ ...EMPTY_END_TURN_WIRE, stop_reason: 'max_tokens', usage }, context());
    const response = decoded.responses[0]!;
    assertCanonicalResponse(response);
    assert.equal(response.status, 'incomplete');
    assert.deepEqual(response.output, []);
    assert.deepEqual(response.termination, { reason: 'length', nativeReason: 'max_tokens' });
    const projected = encodeCompiledAnthropicResponse(decoded, { id: 'msg_public', model: 'fixture-model' });
    assert.deepEqual(projected['content'], []);
    assert.equal(projected['stop_reason'], 'max_tokens');

    const decoder = createAnthropicStreamDecoder(context());
    const events = [
      ...decoder.decode('message_start', { type: 'message_start', message: { ...EMPTY_END_TURN_WIRE, stop_reason: null, usage: { input_tokens: 9, output_tokens: 0 } } }),
      ...decoder.decode('message_delta', { type: 'message_delta', delta: { stop_reason: 'max_tokens', stop_sequence: null }, usage: { output_tokens: 1, output_tokens_details: { thinking_tokens: 0 } } }),
      ...decoder.decode('message_stop', { type: 'message_stop' }),
    ];
    const terminal = events.at(-1)?.event;
    assert.equal(terminal?.type, 'response.incomplete');
    assert.deepEqual(terminal?.type === 'response.incomplete' ? terminal.response.output : undefined, []);
    for (const event of events) assertModelStreamEvent(event);
    const projector = createAnthropicPublicStreamProjector({ model: 'fixture-model' });
    const wire = events.flatMap((packet) => projector.project(packet)).join('');
    assert.ok(!wire.includes('content_block_start'));
    assert.match(wire, /"stop_reason":"max_tokens"/);
    assert.match(wire, /event: message_stop/);
  });



  it('streams a stop-sequence hit as an empty turn with the stop sequence echoed', () => {
    const decoder = createAnthropicStreamDecoder(context());
    const events = [
      ...decoder.decode('message_start', { type: 'message_start', message: {
        id: 'msg_01stop', type: 'message', role: 'assistant', model: 'claude-sonnet-5', content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 },
      } }),
      ...decoder.decode('message_delta', { type: 'message_delta', delta: { stop_reason: 'stop_sequence', stop_sequence: 'BANANA' }, usage: { output_tokens: 4 } }),
      ...decoder.decode('message_stop', { type: 'message_stop' }),
    ];
    const terminal = events.at(-1)?.event;
    assert.equal(terminal?.type, 'response.completed');
    assert.deepEqual(terminal?.type === 'response.completed' ? terminal.response.output : undefined, []);

    const projector = createAnthropicPublicStreamProjector({ model: 'aa/claude' });
    const wire = events.flatMap((packet) => projector.project(packet)).join('');
    assert.ok(!wire.includes('content_block_start'), 'an empty turn opens no content block');
    assert.match(wire, /"stop_reason":"stop_sequence","stop_sequence":"BANANA"/);
    assert.match(wire, /event: message_stop/);
  });
});
