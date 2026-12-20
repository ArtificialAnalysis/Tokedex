import assert from 'node:assert/strict';
import { test } from 'vitest';
import { FidelityError, type CanonicalResponse, type ModelStreamEvent } from '@tokedex/core/ir';
import { projectPublicToolReplayStream } from './public-tool-stream.js';
import type { PublicToolTurnRecord } from './public-tool-replay.js';

const nativeCallId = 'native-call-1';
const publicCallId = 'tokedex_public_tool_11111111-1111-4111-8111-111111111111_0';

const terminal: CanonicalResponse = {
  id: 'response-1', object: 'response', provider: 'google', model: 'gemini-3.5-flash', createdAt: 1, status: 'completed',
  output: [
    {
      type: 'message', id: 'message-1', assistantMessageId: 'native-assistant-1', status: 'completed', role: 'assistant',
      content: [{
        type: 'output_text', text: 'Checking.', annotations: [],
        providerState: [{ type: 'google.thought_signature', signature: 'text-signature==', encoding: 'base64' }],
      }],
    },
    {
      type: 'function_call', id: 'call-item-1', assistantMessageId: 'native-assistant-1', status: 'completed',
      callId: nativeCallId, callIdSource: 'provider', name: 'weather', arguments: '{"city":"Paris"}',
      providerState: [{ type: 'google.thought_signature', signature: 'call-signature==', encoding: 'base64' }],
    },
  ],
};

const publicTurn: PublicToolTurnRecord['publicTurn'] = {
  assistantMessageId: 'public-assistant-1',
  nativeAssistantMessageId: 'native-assistant-1',
  content: [{ type: 'output_text', text: 'Checking.' }],
  visibleHistory: [
    { type: 'message', id: 'user-1', role: 'user', content: [{ type: 'input_text', text: 'Weather?' }] },
    { type: 'message', id: 'public-message-1', assistantMessageId: 'public-assistant-1', role: 'assistant', content: [{ type: 'output_text', text: 'Checking.', annotations: [] }] },
    { type: 'function_call', id: 'public-call-item', assistantMessageId: 'public-assistant-1', callId: publicCallId, callIdSource: 'provider', name: 'weather', arguments: '{"city":"Paris"}' },
  ],
  toolCalls: [{ publicCallId, nativeCallId, name: 'weather', nativeArguments: '{"city":"Paris"}', arguments: '{"city":"Paris"}' }],
};

const packet = (event: ModelStreamEvent['event']): ModelStreamEvent => ({ responseIndex: 0, inputIndex: 0, candidateIndex: 0, event } as ModelStreamEvent);

function events(): readonly ModelStreamEvent[] {
  return [
    packet({ type: 'response.created', sequenceNumber: 0, responseId: 'response-1', response: { ...terminal, status: 'in_progress', output: [] } }),
    packet({ type: 'response.output_item.added', sequenceNumber: 1, responseId: 'response-1', outputIndex: 1, item: terminal.output[1]! }),
    packet({ type: 'response.function_call_arguments.done', sequenceNumber: 2, responseId: 'response-1', itemId: 'call-item-1', outputIndex: 1, name: 'weather', value: '{"city":"Paris"}' }),
    packet({ type: 'response.provider_replay_state.added', sequenceNumber: 3, responseId: 'response-1', itemId: 'call-item-1', outputIndex: 1, state: { type: 'google.thought_signature', signature: 'call-signature==', encoding: 'base64' } }),
    packet({ type: 'response.output_item.done', sequenceNumber: 4, responseId: 'response-1', outputIndex: 1, item: terminal.output[1]! }),
    packet({ type: 'response.completed', sequenceNumber: 5, responseId: 'response-1', response: terminal }),
  ];
}

test('public tool stream projects opaque call IDs and removes only terminal-proven detached state', () => {
  const nativeEvents = events();
  const projected = projectPublicToolReplayStream({
    events: nativeEvents,
    publicOutput: publicTurn.visibleHistory.slice(1),
    publicTurn,
  });
  assert.equal(projected.length, nativeEvents.length);
  assert.equal(projected[3], undefined);
  assert.equal((projected[1]!.event as { readonly item: { readonly callId: string; readonly providerState?: unknown } }).item.callId, publicCallId);
  assert.equal((projected[1]!.event as { readonly item: { readonly providerState?: unknown } }).item.providerState, undefined);
  assert.equal((projected[2]!.event as { readonly value: string }).value, '{"city":"Paris"}');
  assert.equal((projected[5]!.event as { readonly response: CanonicalResponse }).response.output[1]?.type, 'function_call');
  assert.equal((nativeEvents[1]!.event as { readonly item: { readonly callId: string } }).item.callId, nativeCallId);
});

test('public tool stream carries a custom tool call under its opaque ID', () => {
  const input = '*** Begin Patch\n';
  const call = { type: 'custom_tool_call', id: 'call-item-1', assistantMessageId: 'native-assistant-1', status: 'completed',
    callId: nativeCallId, callIdSource: 'provider', name: 'apply_patch', input } as const;
  const response: CanonicalResponse = { ...terminal, output: [call] };
  const turn: PublicToolTurnRecord['publicTurn'] = { ...publicTurn, content: [],
    toolCalls: [{ publicCallId, nativeCallId, name: 'apply_patch', custom: true, nativeArguments: input, arguments: input }] };
  const at = { responseId: 'response-1', outputIndex: 0 };
  const packets = (delta: string) => [
    packet({ type: 'response.output_item.added', sequenceNumber: 0, ...at, item: { ...call, status: 'in_progress', input: '' } }),
    packet({ type: 'response.custom_tool_call_input.delta', sequenceNumber: 1, ...at, itemId: call.id, delta }),
    packet({ type: 'response.custom_tool_call_input.done', sequenceNumber: 2, ...at, itemId: call.id, value: input }),
    packet({ type: 'response.output_item.done', sequenceNumber: 3, ...at, item: call }),
    packet({ type: 'response.completed', sequenceNumber: 4, responseId: 'response-1', response }),
  ];
  const projected = projectPublicToolReplayStream({ events: packets(input), publicOutput: [{ ...call, callId: publicCallId }], publicTurn: turn });
  const visible = { ...call, callId: publicCallId };
  assert.deepEqual(projected.map((entry) => entry?.event), [
    { type: 'response.output_item.added', sequenceNumber: 0, ...at, item: { ...visible, status: 'in_progress', input: '' } },
    packets(input)[1]!.event,
    packets(input)[2]!.event,
    { type: 'response.output_item.done', sequenceNumber: 3, ...at, item: visible },
    { type: 'response.completed', sequenceNumber: 4, responseId: 'response-1', response: { ...response, output: [visible] } },
  ]);
  assert.throws(() => projectPublicToolReplayStream({ events: packets('other'), publicOutput: [visible], publicTurn: turn }), FidelityError);
  // The same call recorded as a function's is another turn.
  const { custom: _custom, ...asFunction } = turn.toolCalls[0]!;
  assert.throws(() => projectPublicToolReplayStream({ events: packets(input), publicOutput: [visible], publicTurn: { ...turn, toolCalls: [asFunction] } }), FidelityError);
});

test('public tool stream rejects a detached signature without an exact committed counterpart', () => {
  const corrupted = events().map((entry) => entry.event.type === 'response.provider_replay_state.added'
    ? packet({ ...entry.event, state: { type: 'google.thought_signature', signature: 'other==', encoding: 'base64' } })
    : entry);
  assert.throws(
    () => projectPublicToolReplayStream({ events: corrupted, publicOutput: publicTurn.visibleHistory.slice(1), publicTurn }),
    FidelityError,
  );
});

test('public tool stream rejects multiple terminal candidates rather than projecting an ambiguous custody view', () => {
  const ambiguous = [...events(), packet({ type: 'response.completed', sequenceNumber: 6, responseId: 'response-1', response: terminal })];
  assert.throws(
    () => projectPublicToolReplayStream({ events: ambiguous, publicOutput: publicTurn.visibleHistory.slice(1), publicTurn }),
    FidelityError,
  );
});

test('public tool stream rejects truncated done arguments and divergent argument deltas', () => {
  const truncated = events().map((entry) => {
    if (entry.event.type !== 'response.output_item.done' || entry.event.item.type !== 'function_call') return entry;
    return packet({ ...entry.event, item: { ...entry.event.item, arguments: '{"city"' } });
  });
  assert.throws(
    () => projectPublicToolReplayStream({ events: truncated, publicOutput: publicTurn.visibleHistory.slice(1), publicTurn }),
    FidelityError,
  );
  const divergent = [
    ...events().slice(0, 2),
    packet({ type: 'response.function_call_arguments.delta', sequenceNumber: 2, responseId: 'response-1', itemId: 'call-item-1', outputIndex: 1, delta: '{"other"' }),
    ...events().slice(2),
  ];
  assert.throws(
    () => projectPublicToolReplayStream({ events: divergent, publicOutput: publicTurn.visibleHistory.slice(1), publicTurn }),
    FidelityError,
  );
});

test('public tool stream rejects an incomplete or post-completion argument delta', () => {
  const incomplete = [
    ...events().slice(0, 2),
    packet({ type: 'response.function_call_arguments.delta', sequenceNumber: 2, responseId: 'response-1', itemId: 'call-item-1', outputIndex: 1, delta: '{"city"' }),
    ...events().slice(3),
  ];
  assert.throws(
    () => projectPublicToolReplayStream({ events: incomplete, publicOutput: publicTurn.visibleHistory.slice(1), publicTurn }),
    FidelityError,
  );
  const postDone = [
    ...events().slice(0, 3),
    packet({ type: 'response.function_call_arguments.delta', sequenceNumber: 31, responseId: 'response-1', itemId: 'call-item-1', outputIndex: 1, delta: 'x' }),
    ...events().slice(3),
  ];
  assert.throws(
    () => projectPublicToolReplayStream({ events: postDone, publicOutput: publicTurn.visibleHistory.slice(1), publicTurn }),
    FidelityError,
  );
});
