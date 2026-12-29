import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import { FidelityError, type CanonicalResponse, type CanonicalStreamEvent, type ModelStreamEvent, type ProviderIngressContext } from '@tokedex/core/ir';
import { ANTHROPIC_MESSAGES_PROFILE } from './provider/profile.js';
import { createAnthropicStreamDecoder } from './provider/stream-decoder.js';
import { decodeAnthropicResponse } from './provider/decode-response.js';
import { encodeCompiledAnthropicResponse } from './native/encode-response.js';
import { validateAnthropicStreamEvent } from './stream-validation.js';
import { createAnthropicPublicStreamProjector } from './public-canonical.js';

function response(overrides: Partial<CanonicalResponse> = {}): CanonicalResponse {
  return {
    id: 'msg_public_1',
    object: 'response',
    provider: 'anthropic',
    model: 'claude-provider-model',
    createdAt: 1,
    status: 'in_progress',
    output: [],
    ...overrides,
  };
}

function wrapped(event: CanonicalStreamEvent): ModelStreamEvent {
  return { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event };
}

function decoderContext(): ProviderIngressContext {
  return { profile: ANTHROPIC_MESSAGES_PROFILE, publicResponseIdFor: () => 'msg_public_1' };
}

function payloads(frames: readonly string[]): readonly { readonly event: string; readonly data: Record<string, unknown> }[] {
  return frames.map((value) => {
    const match = /^event: ([^\n]+)\ndata: (.+)\n\n$/s.exec(value);
    assert.ok(match, `invalid SSE frame ${value}`);
    const event = match[1] as string;
    const data = JSON.parse(match[2] as string) as Record<string, unknown>;
    validateAnthropicStreamEvent(event, data);
    return { event, data };
  });
}

describe('Anthropic canonical public stream projection', () => {
  it('restores native refusal detail field names in buffered and streaming Messages', () => {
    const details = {
      type: 'refusal', category: 'general_harms', explanation: 'Fixture refusal',
      fallback_credit_token: 'obvious-fixture-credit', fallback_has_prefill_claim: false,
      recommended_model: 'fixture-target',
    };
    const decoded = decodeAnthropicResponse({
      id: 'msg_provider', type: 'message', role: 'assistant', model: 'fixture-provider',
      content: [], stop_reason: 'refusal', stop_sequence: null, stop_details: details,
      usage: { input_tokens: 3, output_tokens: 0 },
    }, decoderContext());
    const terminal = decoded.responses[0];
    assert.ok(terminal);
    assert.equal(terminal.termination?.details?.['fallbackCreditToken'], details.fallback_credit_token);
    assert.deepEqual(encodeCompiledAnthropicResponse(decoded, { id: 'msg_public_1', model: 'fixture-public' })['stop_details'], details);
    const projector = createAnthropicPublicStreamProjector();
    projector.project(wrapped({ type: 'response.created', sequenceNumber: 0, responseId: terminal.id, response: response() }));
    const events = payloads(projector.project(wrapped({ type: 'response.completed', sequenceNumber: 1, responseId: terminal.id, response: terminal })));
    assert.deepEqual((events[0]?.data['delta'] as Record<string, unknown>)['stop_details'], details);
  });

  it('preserves signed tool blocks and omits absent or empty signatures', () => {
    for (const signature of ['SIG==', undefined, '']) {
      const current = response();
      const projector = createAnthropicPublicStreamProjector();
      projector.project(wrapped({ type: 'response.created', sequenceNumber: 0, responseId: current.id, response: current }));
      const rawFrames = projector.project(wrapped({
        type: 'response.output_item.added', sequenceNumber: 1, responseId: current.id, outputIndex: 0,
        item: {
          type: 'function_call', id: 'fc_signed', assistantMessageId: 'am_signed', status: 'in_progress',
          callId: 'call_signed', callIdSource: 'provider', name: 'record_result', arguments: '',
          ...(signature === undefined ? {} : {
            providerState: [{ type: 'google.thought_signature', signature, encoding: 'base64' }],
          }),
        },
      }));
      assert.equal(rawFrames.length, 1);
      // Tool signatures are a public cross-provider extension; the native
      // Anthropic ingress validator deliberately accepts only native fields.
      const match = /^event: content_block_start\ndata: (.+)\n\n$/s.exec(rawFrames[0] ?? '');
      assert.ok(match);
      const data = JSON.parse(match[1] as string) as Record<string, unknown>;
      assert.deepEqual(data['content_block'], {
        type: 'tool_use', id: 'call_signed', name: 'record_result', input: {},
        ...(signature === 'SIG==' ? { signature } : {}),
      });
    }
  });

  it('streams a reasoning summary as one unsigned thinking block, the way buffered egress gives it', () => {
    const current = response();
    const projector = createAnthropicPublicStreamProjector();
    const base = { responseId: current.id, outputIndex: 0, itemId: 'rs_1' } as const;
    const item = { type: 'reasoning', id: 'rs_1', assistantMessageId: 'am_1', status: 'in_progress', content: [], summary: [] } as const;
    const part = { type: 'summary_text', text: '' } as const;
    const frames = [
      { type: 'response.created', sequenceNumber: 0, responseId: current.id, response: current },
      { type: 'response.output_item.added', sequenceNumber: 1, responseId: current.id, outputIndex: 0, item },
      { type: 'response.reasoning_summary_part.added', sequenceNumber: 2, ...base, summaryIndex: 0, part },
      { type: 'response.reasoning_summary_text.delta', sequenceNumber: 3, ...base, contentIndex: 0, summaryIndex: 0, delta: 'list ' },
      { type: 'response.reasoning_summary_text.delta', sequenceNumber: 4, ...base, contentIndex: 0, summaryIndex: 0, delta: 'first' },
      { type: 'response.reasoning_summary_text.done', sequenceNumber: 5, ...base, contentIndex: 0, summaryIndex: 0, text: 'list first' },
      { type: 'response.reasoning_summary_part.done', sequenceNumber: 6, ...base, summaryIndex: 0, part: { ...part, text: 'list first' } },
      { type: 'response.reasoning_summary_text.done', sequenceNumber: 7, ...base, contentIndex: 0, summaryIndex: 1, text: '; then read' },
      { type: 'response.output_item.done', sequenceNumber: 8, responseId: current.id, outputIndex: 0, item: { ...item, status: 'completed', summary: [{ type: 'summary_text', text: 'list first' }, { type: 'summary_text', text: '; then read' }] } },
    ] as unknown as CanonicalStreamEvent[];
    const wire = payloads(frames.flatMap((event) => projector.project(wrapped(event))));
    assert.deepEqual(wire.map(({ event, data }) => [event, data['content_block'] ?? data['delta'] ?? null]).slice(1), [
      ['content_block_start', { type: 'thinking', thinking: '', signature: '' }],
      ['content_block_delta', { type: 'thinking_delta', thinking: 'list ' }],
      ['content_block_delta', { type: 'thinking_delta', thinking: 'first' }],
      ['content_block_delta', { type: 'thinking_delta', thinking: '; then read' }],
      ['content_block_stop', null],
    ]);
  });

  it('refuses a reasoning summary that contradicts its deltas or mixes with reasoning content', () => {
    const start = () => {
      const current = response();
      const projector = createAnthropicPublicStreamProjector();
      projector.project(wrapped({ type: 'response.created', sequenceNumber: 0, responseId: current.id, response: current }));
      projector.project(wrapped({ type: 'response.output_item.added', sequenceNumber: 1, responseId: current.id, outputIndex: 0, item: { type: 'reasoning', id: 'rs_1', assistantMessageId: 'am_1', status: 'in_progress', content: [], summary: [] } } as never));
      const at = { responseId: current.id, outputIndex: 0, itemId: 'rs_1', contentIndex: 0 };
      const send = (event: Record<string, unknown>) => projector.project(wrapped({ sequenceNumber: 2, ...at, ...event } as never));
      return send;
    };
    const contradicted = start();
    contradicted({ type: 'response.reasoning_summary_text.delta', summaryIndex: 0, delta: 'list' });
    assert.throws(() => contradicted({ type: 'response.reasoning_summary_text.done', summaryIndex: 0, text: 'other' }), FidelityError);
    const summaryThenContent = start();
    summaryThenContent({ type: 'response.reasoning_summary_text.delta', summaryIndex: 0, delta: 'list' });
    assert.throws(() => summaryThenContent({ type: 'response.reasoning_text.delta', delta: 'raw' }), FidelityError);
    const contentThenSummary = start();
    contentThenSummary({ type: 'response.reasoning_text.delta', delta: 'raw' });
    assert.throws(() => contentThenSummary({ type: 'response.reasoning_summary_text.delta', summaryIndex: 0, delta: 'list' }), FidelityError);
  });

  it('refuses a summary item that also carries content, replay state or an Anthropic signature', () => {
    const current = response();
    const item = { type: 'reasoning', id: 'rs_1', assistantMessageId: 'am_1', status: 'in_progress', content: [], summary: [] } as const;
    const begin = () => {
      const projector = createAnthropicPublicStreamProjector();
      projector.project(wrapped({ type: 'response.created', sequenceNumber: 0, responseId: current.id, response: current }));
      projector.project(wrapped({ type: 'response.output_item.added', sequenceNumber: 1, responseId: current.id, outputIndex: 0, item } as never));
      projector.project(wrapped({ type: 'response.reasoning_summary_text.delta', sequenceNumber: 2, responseId: current.id, outputIndex: 0, itemId: 'rs_1', contentIndex: 0, summaryIndex: 0, delta: 'plan' } as never));
      return projector;
    };
    const summary = [{ type: 'summary_text', text: 'plan' }];
    for (const extra of [
      { providerState: [{ type: 'xai.reasoning', encryptedContent: 'blob' }] },
      { content: [{ type: 'reasoning_text', text: 'raw' }] },
    ]) {
      assert.throws(() => begin().project(wrapped({ type: 'response.output_item.done', sequenceNumber: 3, responseId: current.id, outputIndex: 0, item: { ...item, status: 'completed', summary, ...extra } } as never)), FidelityError, JSON.stringify(extra));
    }
    assert.throws(() => begin().project(wrapped({ type: 'response.provider_replay_state.added', sequenceNumber: 3, responseId: current.id, outputIndex: 0, itemId: 'rs_1', state: { type: 'anthropic.thinking', signature: 'SIG' } } as never)), FidelityError);
    // Signed first, then a summary: refused at the summary, before it streams.
    const signed = createAnthropicPublicStreamProjector();
    signed.project(wrapped({ type: 'response.created', sequenceNumber: 0, responseId: current.id, response: current }));
    signed.project(wrapped({ type: 'response.output_item.added', sequenceNumber: 1, responseId: current.id, outputIndex: 0, item } as never));
    signed.project(wrapped({ type: 'response.provider_replay_state.added', sequenceNumber: 2, responseId: current.id, outputIndex: 0, itemId: 'rs_1', state: { type: 'anthropic.thinking', signature: 'SIG' } } as never));
    assert.throws(() => signed.project(wrapped({ type: 'response.reasoning_summary_text.delta', sequenceNumber: 3, responseId: current.id, outputIndex: 0, itemId: 'rs_1', contentIndex: 0, summaryIndex: 0, delta: 'plan' } as never)), FidelityError);
  });

  it('rejects an invocation-level terminal that Anthropic cannot represent', () => {
    const invocationTerminal: ModelStreamEvent = {
      event: { type: 'invocation.completed', sequenceNumber: 0, result: { invocation: { id: 'blocked' }, responses: [], coordinates: [], extensions: { 'google.gemini': { promptFeedback: { blockReason: 'SAFETY' } } } } },
    };
    assert.throws(() => createAnthropicPublicStreamProjector().project(invocationTerminal), FidelityError);
  });

  it('preserves exact native terminal identities and rejects incoherent terminal carriers', () => {
    const terminal = (termination: NonNullable<CanonicalResponse['termination']>, extensions?: CanonicalResponse['extensions']) => {
      const projector = createAnthropicPublicStreamProjector();
      const current = response();
      projector.project(wrapped({ type: 'response.created', sequenceNumber: 0, responseId: current.id, response: current }));
      const frames = projector.project(wrapped({
        type: 'response.completed', sequenceNumber: 1, responseId: current.id,
        response: response({ status: 'completed', output: [], termination, ...(extensions === undefined ? {} : { extensions }) }),
      }));
      const event = payloads(frames)[0];
      assert.equal(event?.event, 'message_delta');
      return event?.data['delta'];
    };
    assert.deepEqual(terminal({ reason: 'length', nativeReason: 'model_context_window_exceeded' }), { stop_reason: 'model_context_window_exceeded', stop_sequence: null });
    assert.deepEqual(terminal({ reason: 'pause', nativeReason: 'pause_turn' }), { stop_reason: 'pause_turn', stop_sequence: null });
    assert.deepEqual(terminal({ reason: 'stop', nativeReason: 'stop_sequence' }, { 'anthropic.messages': { stopSequence: 'END' } }), { stop_reason: 'stop_sequence', stop_sequence: 'END' });
    assert.throws(
      () => terminal({ reason: 'length', nativeReason: 'max_tokens' }, { 'anthropic.messages': { stopSequence: 'END' } }),
      FidelityError,
    );
  });

  it('round-trips genuine native decoder lifecycles without double-closing reasoning parts', () => {
    const decoder = createAnthropicStreamDecoder(decoderContext());
    const events: ModelStreamEvent[] = [
      ...decoder.decode('message_start', { type: 'message_start', message: {
        id: 'msg_provider', type: 'message', role: 'assistant', model: 'claude-provider', content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 3, output_tokens: 0 },
      } }),
      ...decoder.decode('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }),
      ...decoder.decode('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'reason' } }),
      ...decoder.decode('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_1' } }),
      ...decoder.decode('content_block_stop', { type: 'content_block_stop', index: 0 }),
      ...decoder.decode('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
      ...decoder.decode('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'answer' } }),
      ...decoder.decode('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'citations_delta', citation: { type: 'char_location', cited_text: 'answer' } } }),
      ...decoder.decode('content_block_stop', { type: 'content_block_stop', index: 1 }),
      ...decoder.decode('content_block_start', { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} } }),
      ...decoder.decode('content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"q":1}' } }),
      ...decoder.decode('content_block_stop', { type: 'content_block_stop', index: 2 }),
      ...decoder.decode('content_block_start', { type: 'content_block_start', index: 3, content_block: { type: 'redacted_thinking', data: 'opaque-state' } }),
      ...decoder.decode('content_block_stop', { type: 'content_block_stop', index: 3 }),
      ...decoder.decode('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 4 } }),
      ...decoder.decode('message_stop', { type: 'message_stop' }),
    ];
    const projector = createAnthropicPublicStreamProjector();
    const frames = events.flatMap((event) => projector.project(event));
    const wire = payloads(frames);

    assert.equal(events.filter(({ event }) => event.type === 'response.content_part.added' && event.part.type === 'reasoning_text').length, 1);
    assert.equal(events.filter(({ event }) => event.type === 'response.content_part.done' && event.part.type === 'reasoning_text').length, 1);
    assert.equal(wire.filter(({ event }) => event === 'content_block_start').length, 4);
    assert.equal(wire.filter(({ event }) => event === 'content_block_stop').length, 4);
    assert.deepEqual((wire[3]?.data['delta']), { type: 'signature_delta', signature: 'sig_1' });
    assert.ok(wire.some(({ data }) => JSON.stringify(data).includes('"citations_delta"')));
    assert.ok(wire.some(({ data }) => JSON.stringify(data).includes('"input_json_delta"')));
    assert.ok(wire.some(({ data }) => JSON.stringify(data).includes('"redacted_thinking"')));
    assert.equal(wire.at(-1)?.event, 'message_stop');
  });


  it('fails closed on a truncated stream rather than inventing a terminal lifecycle', () => {
    const projector = createAnthropicPublicStreamProjector();
    const current = response();
    projector.project(wrapped({ type: 'response.created', sequenceNumber: 0, responseId: current.id, response: current }));
    projector.project(wrapped({
      type: 'response.output_item.added', sequenceNumber: 1, responseId: current.id, outputIndex: 0,
      item: { type: 'message', id: 'msg_item', role: 'assistant', assistantMessageId: 'am', status: 'in_progress', content: [] },
    }));
    projector.project(wrapped({
      type: 'response.content_part.added', sequenceNumber: 2, responseId: current.id, itemId: 'msg_item', outputIndex: 0, contentIndex: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    }));
    assert.throws(
      () => projector.project(wrapped({ type: 'response.completed', sequenceNumber: 3, responseId: current.id, response: response({ status: 'completed' }) })),
      FidelityError,
    );
  });

  it('projects commentary and final-answer phases through item and terminal boundaries', () => {
    const current = response();
    const item = (phase: 'commentary' | 'final_answer', status: 'in_progress' | 'completed' = 'in_progress') => ({
      type: 'message' as const, id: 'msg_phase', role: 'assistant' as const, assistantMessageId: 'am_phase', status,
      phase, content: [],
    });
    const projector = createAnthropicPublicStreamProjector();
    projector.project(wrapped({ type: 'response.created', sequenceNumber: 0, responseId: current.id, response: current }));
    for (const [phase, text, index] of [['commentary', 'preamble', 0], ['final_answer', 'answer', 1]] as const) {
      const message = { ...item(phase), id: `msg_${phase}` };
      assert.deepEqual(projector.project(wrapped({ type: 'response.output_item.added', sequenceNumber: index * 4 + 1, responseId: current.id, outputIndex: index, item: message })), []);
      const frames = projector.project(wrapped({ type: 'response.content_part.added', sequenceNumber: index * 4 + 2, responseId: current.id, itemId: message.id, outputIndex: index, contentIndex: 0, part: { type: 'output_text', text, annotations: [] } }));
      assert.equal(frames.some((frame) => frame.includes(`\"text\":\"${text}\"`)), true);
      assert.deepEqual(projector.project(wrapped({ type: 'response.content_part.done', sequenceNumber: index * 4 + 3, responseId: current.id, itemId: message.id, outputIndex: index, contentIndex: 0, part: { type: 'output_text', text, annotations: [] } })), ['event: content_block_stop\ndata: {"type":"content_block_stop","index":' + index + '}\n\n']);
      assert.deepEqual(projector.project(wrapped({ type: 'response.output_item.done', sequenceNumber: index * 4 + 4, responseId: current.id, outputIndex: index, item: { ...message, status: 'completed' } })), []);
    }

    const terminalOnly = createAnthropicPublicStreamProjector();
    terminalOnly.project(wrapped({ type: 'response.created', sequenceNumber: 0, responseId: current.id, response: current }));
    assert.doesNotThrow(() => terminalOnly.project(wrapped({
      type: 'response.completed', sequenceNumber: 1, responseId: current.id,
      response: response({ status: 'completed', output: [{ ...item('commentary', 'completed'), content: [{ type: 'output_text', text: 'commentary', annotations: [] }] }, { ...item('final_answer', 'completed'), id: 'msg_final', content: [{ type: 'output_text', text: 'answer', annotations: [] }] }], termination: { reason: 'stop' } }),
    })));
  });


  it('emits a safe in-band terminal error after output has begun', () => {
    const projector = createAnthropicPublicStreamProjector();
    const current = response();
    const start = projector.project(wrapped({ type: 'response.created', sequenceNumber: 0, responseId: current.id, response: current }));
    const terminal = projector.project(wrapped({
      type: 'error', sequenceNumber: 1, responseId: current.id,
      error: { code: 'provider_error', message: 'upstream said secret-token-value' },
    }));
    assert.equal(payloads(start)[0]?.event, 'message_start');
    const [error] = payloads(terminal);
    assert.equal(error?.event, 'error');
    const payload = error?.data['error'] as Record<string, unknown>;
    assert.equal(payload['type'], 'api_error');
    assert.equal(payload['message'], 'stream failed: internal error');
    assert.doesNotMatch(JSON.stringify(payload), /secret-token-value/);
  });

  it("ends a completed response whose reason nobody has named as a buffered one ends", () => {
    const projector = createAnthropicPublicStreamProjector();
    const current = response();
    projector.project(wrapped({ type: "response.created", sequenceNumber: 0, responseId: current.id, response: current }));
    const terminal = payloads(projector.project(wrapped({
      type: "response.completed", sequenceNumber: 1, responseId: current.id,
      response: response({ status: "completed", completedAt: 2, termination: { reason: "unknown" } }),
    })));
    assert.deepEqual(terminal.map(({ event }) => event), ["message_delta", "message_stop"]);
    assert.deepEqual(terminal[0]!.data["delta"], { stop_reason: "end_turn", stop_sequence: null });
  });

  it("never turns incomplete error, cancellation, or unknown terminals into message_stop", () => {
    for (const reason of ["error", "cancelled", "unknown"] as const) {
      const projector = createAnthropicPublicStreamProjector();
      const current = response();
      projector.project(
        wrapped({
          type: "response.created",
          sequenceNumber: 0,
          responseId: current.id,
          response: current,
        }),
      );
      const terminal = projector.project(
        wrapped({
          type: "response.incomplete",
          sequenceNumber: 1,
          responseId: current.id,
          response: response({
            status: "incomplete",
            completedAt: 2,
            incompleteDetails: {},
            termination: { reason },
            error: {
              code: "provider_error",
              message: "secret upstream detail",
            },
          }),
        }),
      );
      const events = payloads(terminal);
      assert.deepEqual(
        events.map(({ event }) => event),
        ["error"],
      );
      assert.doesNotMatch(JSON.stringify(events), /secret upstream detail/);
    }
  });

  it("streams a Gemini-signed text part as ordinary text without a signature frame", () => {
    const projector = createAnthropicPublicStreamProjector();
    const current = response();
    const message = {
      type: "message" as const,
      id: "message_1",
      assistantMessageId: "assistant_1",
      role: "assistant" as const,
      status: "in_progress" as const,
      content: [],
    };
    projector.project(wrapped({ type: "response.created", sequenceNumber: 0, responseId: current.id, response: current }));
    projector.project(wrapped({ type: "response.output_item.added", sequenceNumber: 1, responseId: current.id, outputIndex: 0, item: message }));
    projector.project(wrapped({
      type: "response.content_part.added", sequenceNumber: 2, responseId: current.id,
      itemId: message.id, outputIndex: 0, contentIndex: 0, part: { type: "output_text", text: "", annotations: [] },
    }));
    assert.deepEqual(
      projector.project(wrapped({
        type: "response.provider_replay_state.added", sequenceNumber: 3, responseId: current.id,
        itemId: message.id, outputIndex: 0, contentIndex: 0,
        state: { type: "google.thought_signature", signature: "text-state", encoding: "base64" },
      })),
      [],
    );
    const text = payloads(projector.project(wrapped({
      type: "response.output_text.delta", sequenceNumber: 4, responseId: current.id,
      itemId: message.id, outputIndex: 0, contentIndex: 0, delta: "Rome.",
    })));
    assert.deepEqual(text.map(({ event }) => event), ["content_block_delta"]);
    assert.deepEqual(text[0]?.data["delta"], { type: "text_delta", text: "Rome." });
    projector.project(wrapped({
      type: "response.content_part.done", sequenceNumber: 5, responseId: current.id,
      itemId: message.id, outputIndex: 0, contentIndex: 0, part: { type: "output_text", text: "Rome.", annotations: [] },
    }));
    projector.project(wrapped({ type: "response.output_item.done", sequenceNumber: 6, responseId: current.id, outputIndex: 0, item: { ...message, status: "completed" } }));
    const terminal = payloads(projector.project(wrapped({
      type: "response.completed", sequenceNumber: 7, responseId: current.id,
      response: response({ status: "completed", output: [], termination: { reason: "stop", nativeReason: "end_turn" } }),
    })));
    assert.deepEqual(terminal.map(({ event }) => event), ["message_delta", "message_stop"]);
  });


  it("opens a signature-only thinking block for a signed reasoning item without public text", () => {
    const projector = createAnthropicPublicStreamProjector();
    const current = response();
    const item = { type: "reasoning" as const, id: "reasoning_1", assistantMessageId: "assistant_1", status: "in_progress" as const, content: [], summary: [] };
    projector.project(wrapped({ type: "response.created", sequenceNumber: 0, responseId: current.id, response: current }));
    projector.project(wrapped({ type: "response.output_item.added", sequenceNumber: 1, responseId: current.id, outputIndex: 0, item }));
    const frames = payloads(projector.project(wrapped({
      type: "response.provider_replay_state.added", sequenceNumber: 2, responseId: current.id,
      itemId: item.id, outputIndex: 0, state: { type: "anthropic.thinking", signature: "sig_only" },
    })));
    assert.deepEqual(frames.map(({ event }) => event), ["content_block_start", "content_block_delta"]);
    assert.deepEqual(frames[0]?.data["content_block"], { type: "thinking", thinking: "", signature: "" });
    assert.deepEqual(frames[1]?.data["delta"], { type: "signature_delta", signature: "sig_only" });
    assert.deepEqual(
      payloads(projector.project(wrapped({ type: "response.output_item.done", sequenceNumber: 3, responseId: current.id, outputIndex: 0, item: { ...item, status: "completed" } }))).map(({ event }) => event),
      ["content_block_stop"],
    );
  });

  it("still rejects a Google thought signature offered as an Anthropic item-level carrier", () => {
    const projector = createAnthropicPublicStreamProjector();
    const current = response();
    projector.project(wrapped({ type: "response.created", sequenceNumber: 0, responseId: current.id, response: current }));
    projector.project(wrapped({
      type: "response.output_item.added", sequenceNumber: 1, responseId: current.id, outputIndex: 0,
      item: { type: "reasoning", id: "reasoning_1", assistantMessageId: "assistant_1", status: "in_progress", content: [], summary: [] },
    }));
    assert.throws(
      () => projector.project(wrapped({
        type: "response.provider_replay_state.added", sequenceNumber: 2, responseId: current.id,
        itemId: "reasoning_1", outputIndex: 0,
        state: { type: "google.thought_signature", signature: "item-state", encoding: "base64" },
      })),
      FidelityError,
    );
  });

  it("fails closed when a later canonical event changes the response identity", () => {
    const projector = createAnthropicPublicStreamProjector();
    const current = response();
    projector.project(
      wrapped({
        type: "response.created",
        sequenceNumber: 0,
        responseId: current.id,
        response: current,
      }),
    );
    assert.throws(
      () =>
        projector.project(
          wrapped({
            type: "response.in_progress",
            sequenceNumber: 1,
            responseId: "msg_other",
            response: response({ id: "msg_other" }),
          }),
        ),
      /multiple response identities/,
    );
  });
});


describe('Anthropic canonical message_start usage', () => {
  function usageFrames(usage?: CanonicalResponse['usage'], finalUsage = usage) {
    const projector = createAnthropicPublicStreamProjector();
    const initial = response({ ...(usage === undefined ? {} : { usage }) });
    const final = response({ status: 'completed', ...(finalUsage === undefined ? {} : { usage: finalUsage }), termination: { reason: 'stop' } });
    return payloads([
      ...projector.project(wrapped({ type: 'response.created', sequenceNumber: 0, responseId: initial.id, response: initial })),
      ...projector.project(wrapped({ type: 'response.completed', sequenceNumber: 1, responseId: final.id, response: final })),
    ]);
  }
  const openingUsage = (frames: ReturnType<typeof usageFrames>) => (frames[0]?.data['message'] as Record<string, unknown>)['usage'];


  it('keeps explicit zero cache reads and writes', () => {
    const frames = usageFrames({ inputTokens: 9, outputTokens: 0, totalTokens: 9, inputTokensDetails: { cachedTokens: 0, cacheWriteTokens: 0 } });
    assert.deepEqual(openingUsage(frames), { input_tokens: 9, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
    assert.deepEqual(frames[1]?.data['usage'], { input_tokens: 9, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
  });


});
