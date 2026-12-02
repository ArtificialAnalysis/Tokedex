import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import type { ChatDelta, ChatResponse, EncodeMeta } from '@tokedex/core';
import { encodeResponse, encodeStream } from './encode.js';
import { decodeRequest } from './decode-request.js';

// Tool-call signature interop through the Responses dialect (parity with
// openai-chat). Egress puts the opaque `ToolCall.signature` on the
// function_call item at the SAME `extra_content.google.thought_signature` path
// as the openai-chat dialect, so the standard Responses tool loop (echo the
// function_call item + append function_call_output) round-trips it back;
// ingress reads it back off that path onto `ToolCall.signature`. See
// `shared/tool-call-signature.ts` for the shape rationale + tripwire.

const META: EncodeMeta = { id: 'resp_x', model: 'gemini-3-pro', created: 1_700_000_000 };

const base: ChatResponse = {
  id: 'resp_x',
  provider: 'google',
  model: 'gemini-3-pro',
  text: '',
  assistant: { role: 'assistant', content: '', toolCalls: [] },
  toolCalls: [],
  finishReason: 'tool_calls',
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
};

async function* stream(deltas: ReadonlyArray<ChatDelta>): AsyncIterable<ChatDelta> {
  for (const d of deltas) yield d;
}

async function collectDataPayloads(gen: AsyncGenerator<string>): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  for await (const frame of gen) {
    for (const line of frame.split('\n')) {
      if (line.startsWith('data: ')) out.push(JSON.parse(line.slice('data: '.length)) as Record<string, unknown>);
    }
  }
  return out;
}

describe('responses encodeResponse: tool-call signature egress', () => {
  it('emits extra_content.google.thought_signature on a signed function_call item', () => {
    const wire = encodeResponse(
      { ...base, toolCalls: [{ id: 'call_0', name: 'record_result', arguments: { v: 1 }, signature: 'SIG==' }] },
      META
    );
    const item = wire.output.find((i) => i.type === 'function_call');
    assert.deepEqual(item?.extra_content, { google: { thought_signature: 'SIG==' } });
  });

  it('omits extra_content entirely for an unsigned function_call item', () => {
    const wire = encodeResponse(
      { ...base, toolCalls: [{ id: 'call_0', name: 'record_result', arguments: { v: 1 } }] },
      META
    );
    const item = wire.output.find((i) => i.type === 'function_call');
    assert.ok(item !== undefined);
    assert.ok(!('extra_content' in item));
  });
});

describe('responses reasoning signature egress', () => {
  it('emits a signature-only reasoning item only when encrypted reasoning was requested', () => {
    const response: ChatResponse = { ...base, finishReason: 'stop', reasoningSignature: 'OPAQUE==' };
    const included = encodeResponse(response, { ...META, includeReasoningSignature: true });
    assert.deepEqual(included.output, [
      {
        type: 'reasoning',
        id: 'resp_x-rs',
        summary: [],
        encrypted_content: 'OPAQUE==',
      },
    ]);
    assert.deepEqual(encodeResponse(response, META).output, []);
  });

  it('keeps signature-only reasoning in response.completed while preserving include gating', async () => {
    const deltas: ReadonlyArray<ChatDelta> = [
      { reasoningSignature: 'OPAQUE==' },
      { finishReason: 'stop' },
    ];
    const included = await collectDataPayloads(
      encodeStream(stream(deltas), { ...META, includeReasoningSignature: true })
    );
    const includedResponse = included.find((payload) => payload['type'] === 'response.completed')?.[
      'response'
    ] as Record<string, unknown> | undefined;
    assert.deepEqual(includedResponse?.['output'], [
      {
        type: 'reasoning',
        id: 'resp_x-rs',
        summary: [],
        encrypted_content: 'OPAQUE==',
      },
    ]);

    const omitted = await collectDataPayloads(encodeStream(stream(deltas), META));
    const omittedResponse = omitted.find((payload) => payload['type'] === 'response.completed')?.[
      'response'
    ] as Record<string, unknown> | undefined;
    assert.deepEqual(omittedResponse?.['output'], []);
  });

});

describe('responses encodeStream: tool-call signature egress', () => {
  it('carries the signature on output_item.added, output_item.done, and the completed response', async () => {
    const payloads = await collectDataPayloads(
      encodeStream(
        stream([
          { toolCallDelta: { index: 0, id: 'call_0', name: 'record_result', signature: 'SIG==' } },
          { toolCallDelta: { index: 0, argumentsChunk: '{"v":1}' } },
          { finishReason: 'tool_calls' },
        ]),
        META
      )
    );
    const itemOf = (p: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
      const item = p?.['item'];
      return typeof item === 'object' && item !== null ? (item as Record<string, unknown>) : undefined;
    };
    const added = payloads.find((p) => p['type'] === 'response.output_item.added');
    const done = payloads.find((p) => p['type'] === 'response.output_item.done');
    assert.deepEqual(itemOf(added)?.['extra_content'], { google: { thought_signature: 'SIG==' } });
    assert.deepEqual(itemOf(done)?.['extra_content'], { google: { thought_signature: 'SIG==' } });

    const completed = payloads.find((p) => p['type'] === 'response.completed');
    const response = completed?.['response'];
    assert.ok(typeof response === 'object' && response !== null);
    const output = (response as Record<string, unknown>)['output'];
    assert.ok(Array.isArray(output));
    const fc = output.find(
      (i: unknown) => typeof i === 'object' && i !== null && (i as Record<string, unknown>)['type'] === 'function_call'
    ) as Record<string, unknown> | undefined;
    assert.deepEqual(fc?.['extra_content'], { google: { thought_signature: 'SIG==' } });
  });

  // A signature that arrives on a LATER delta than the opening frame still
  // lands: it updates the stored per-tool state, so `output_item.done` and the
  // assembled `response.completed` carry it. `output_item.added` was already
  // emitted and stays key-less — the frames are not retroactively rewritten.
  it('a signature arriving on a later delta updates the state (done + completed carry it)', async () => {
    const payloads = await collectDataPayloads(
      encodeStream(
        stream([
          { toolCallDelta: { index: 0, id: 'call_0', name: 'record_result' } },
          { toolCallDelta: { index: 0, argumentsChunk: '{"v":1}', signature: 'LATE==' } },
          { finishReason: 'tool_calls' },
        ]),
        META
      )
    );
    const itemOf = (p: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
      const item = p?.['item'];
      return typeof item === 'object' && item !== null ? (item as Record<string, unknown>) : undefined;
    };
    const added = itemOf(payloads.find((p) => p['type'] === 'response.output_item.added'));
    assert.ok(added !== undefined);
    assert.ok(!('extra_content' in added), 'the already-emitted added frame is not rewritten');

    const done = itemOf(payloads.find((p) => p['type'] === 'response.output_item.done'));
    assert.deepEqual(done?.['extra_content'], { google: { thought_signature: 'LATE==' } });

    const completed = payloads.find((p) => p['type'] === 'response.completed');
    const output = (completed?.['response'] as Record<string, unknown> | undefined)?.['output'];
    assert.ok(Array.isArray(output));
    const fc = output.find(
      (i: unknown) => typeof i === 'object' && i !== null && (i as Record<string, unknown>)['type'] === 'function_call'
    ) as Record<string, unknown> | undefined;
    assert.deepEqual(fc?.['extra_content'], { google: { thought_signature: 'LATE==' } });
  });

  // The presence rule applies to the streaming STATE UPDATE, not just the emit:
  // an empty-string signature on a later delta means "absent", and absent must
  // never clobber a signature the stream already established. Getting this wrong
  // silently drops a real Gemini signature and 400s the client's turn 2.
  it('an empty-string signature on a later delta does NOT clobber the stored signature', async () => {
    const payloads = await collectDataPayloads(
      encodeStream(
        stream([
          { toolCallDelta: { index: 0, id: 'call_0', name: 'record_result', signature: 'KEEP==' } },
          { toolCallDelta: { index: 0, argumentsChunk: '{"v":1}', signature: '' } },
          { finishReason: 'tool_calls' },
        ]),
        META
      )
    );
    const done = payloads.find((p) => p['type'] === 'response.output_item.done');
    const doneItem = done?.['item'] as Record<string, unknown> | undefined;
    assert.deepEqual(
      doneItem?.['extra_content'],
      { google: { thought_signature: 'KEEP==' } },
      'an absent (empty) signature must not erase the established one'
    );

    const completed = payloads.find((p) => p['type'] === 'response.completed');
    const output = (completed?.['response'] as Record<string, unknown> | undefined)?.['output'];
    assert.ok(Array.isArray(output));
    const fc = output.find(
      (i: unknown) => typeof i === 'object' && i !== null && (i as Record<string, unknown>)['type'] === 'function_call'
    ) as Record<string, unknown> | undefined;
    assert.deepEqual(fc?.['extra_content'], { google: { thought_signature: 'KEEP==' } });
  });
});

describe('responses decodeRequest: tool-call signature ingress', () => {
  it('reads extra_content.google.thought_signature back onto ToolCall.signature', () => {
    const decoded = decodeRequest({
      model: 'm',
      input: [
        {
          type: 'function_call',
          call_id: 'call_0',
          name: 'record_result',
          arguments: '{"v":1}',
          extra_content: { google: { thought_signature: 'SIG==' } },
        },
        { type: 'function_call_output', call_id: 'call_0', output: 'ok' },
      ],
    });
    const msg = decoded.request.messages[0];
    assert.equal(msg?.role, 'assistant');
    const tc = msg?.role === 'assistant' ? msg.toolCalls?.[0] : undefined;
    assert.equal(tc?.signature, 'SIG==');
  });

  it('function_call item without extra_content decodes with no signature field', () => {
    const decoded = decodeRequest({
      model: 'm',
      input: [{ type: 'function_call', call_id: 'call_0', name: 'f', arguments: '{}' }],
    });
    const msg = decoded.request.messages[0];
    const tc = msg?.role === 'assistant' ? msg.toolCalls?.[0] : undefined;
    assert.equal(tc?.signature, undefined);
  });

  it('full round-trip: egress signature → client echo → ingress signature (verbatim)', () => {
    const wire = encodeResponse(
      { ...base, toolCalls: [{ id: 'call_0', name: 'record_result', arguments: { v: 1 }, signature: 'ROUNDTRIP==' }] },
      META
    );
    const item = wire.output.find((i) => i.type === 'function_call');
    // The standard Responses tool loop replays the function_call item as-is.
    const decoded = decodeRequest({ model: 'm', input: [item] });
    const msg = decoded.request.messages[0];
    const tc = msg?.role === 'assistant' ? msg.toolCalls?.[0] : undefined;
    assert.equal(tc?.signature, 'ROUNDTRIP==');
  });
});
