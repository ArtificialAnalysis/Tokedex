import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { InputContentPart, InputItem, ToolDefinition } from '@tokedex/core/ir';
import { decodeRequest as decodeAnthropicRequest } from '@tokedex/codecs/anthropic';
import { decodeChatSdkRequest, decodeRequest as decodeChatRequest } from '@tokedex/codecs/openai-chat';
import {
  MAX_RESPONSE_CONTINUATION_RECORD_BYTES,
  PublicToolTurnTooLargeError,
  ResponseContinuationCapacityError,
  ResponseContinuationKeyError,
} from './response-store-limits.js';
import { createInMemoryResponseContinuationStore } from './response-store.js';
import {
  encodePublicToolTurnRecord,
  parsePublicToolTurnRecord,
  publicToolReplayRecordAuthority,
  publicToolTurnExceedsRecord,
  preparePublicToolReplay,
  preparePublicToolReplayFromCanonical,
  reservePublicToolReplay,
  publicToolCallId,
  restorePublicToolReplay,
  restorePublicToolReplayFromCanonical,
  type PublicToolReplayReservationScope,
  type PublicToolReplayVisibleTurn,
  type RestoredPublicToolReplay,
} from './public-tool-replay.js';

let now = 10_000;

const authority = {
  tenantId: 'tenant-a',
  configurationRevision: 'sha256:revision',
  configurationContentDigest: 'sha256:content',
  groupId: 'group-root',
  servingGroupId: 'group-serving',
  clientDialectId: 'openai.chat-completions',
  publicModelId: 'gemini-3.5-flash',
  semanticOperationId: 'generate-content',
  nativeOperationId: 'models.generateContent',
  deploymentId: 'deployment-a',
  continuationDomainId: 'google.generate-content.conversation',
  continuationPolicyId: 'canonical-history',
} as const;

const rootAuthority = {
  tenantId: authority.tenantId,
  configurationRevision: authority.configurationRevision,
  configurationContentDigest: authority.configurationContentDigest,
  groupId: authority.groupId,
  clientDialectId: authority.clientDialectId,
  publicModelId: authority.publicModelId,
  semanticOperationId: authority.semanticOperationId,
  nativeOperationId: authority.nativeOperationId,
  continuationDomainId: authority.continuationDomainId,
  continuationPolicyId: authority.continuationPolicyId,
} as const;

const messagesAuthority = {
  ...authority,
  clientDialectId: 'anthropic.messages',
} as const;

const messagesRootAuthority = {
  ...rootAuthority,
  clientDialectId: messagesAuthority.clientDialectId,
} as const;

function scope(overrides: Partial<PublicToolReplayReservationScope> = {}): PublicToolReplayReservationScope {
  return {
    ownerKey: 'virtual-key:owner-a',
    authority: rootAuthority,
    expiresAt: now + 1_000,
    now: () => now,
    ...overrides,
  };
}

function nativeHistory(
  assistantMessageId = 'assistant-1',
  calls: readonly { readonly id: string; readonly name: string; readonly arguments: string }[] = [
    { id: 'native-call-1', name: 'weather', arguments: '{"city":"Paris"}' },
  ],
): readonly InputItem[] {
  return [
    { type: 'message', id: 'user-1', role: 'user', content: [{ type: 'input_text', text: 'Weather?' }] },
    {
      type: 'message',
      id: 'assistant-message-1',
      assistantMessageId,
      status: 'completed',
      role: 'assistant',
      content: [{
        type: 'output_text',
        text: 'I will check.',
        annotations: [],
        providerState: [{ type: 'google.thought_signature', signature: 'text-signature==', encoding: 'base64' }],
      }],
    },
    ...calls.map((call) => ({
      type: 'function_call' as const,
      id: `item-${call.id}`,
      status: 'completed' as const,
      assistantMessageId,
      callId: call.id,
      callIdSource: 'provider' as const,
      name: call.name,
      arguments: call.arguments,
      providerState: [{ type: 'google.thought_signature' as const, signature: `${call.id}-signature==`, encoding: 'base64' as const }] as const,
    })),
  ];
}

async function prepared(
  store = createInMemoryResponseContinuationStore({ now: () => now }),
  currentScope = scope(),
  history = nativeHistory(),
  assistantMessageId = 'assistant-1',
  ancestry: readonly string[] = [],
  publicProjection: (recordId: string) => readonly InputItem[] = (recordId) => visibleHistory(recordId, history, assistantMessageId),
) {
  const reservation = await reservePublicToolReplay(currentScope, 50_000, store);
  const value = preparePublicToolReplay(reservation, {
    history,
    assistantMessageId,
    visibleContent: [{ type: 'output_text', text: 'I will check.' }],
    visibleHistory: publicProjection(reservation.recordId),
    authority,
    servingReceipt: { authority: { tenantId: authority.tenantId, configurationRevision: authority.configurationRevision, configurationContentDigest: authority.configurationContentDigest }, root: { groupId: authority.groupId, clientDialectId: authority.clientDialectId, publicModelId: authority.publicModelId }, serving: { groupId: authority.servingGroupId, deploymentId: authority.deploymentId } },
    nativeLeaseExpiresAt: now + 1_000,
    ancestry,
  });
  await value.reservation.commit(value.record);
  return { store, currentScope, value };
}

function visibleHistory(recordId: string, history: readonly InputItem[], assistantMessageId: string): readonly InputItem[] {
  let ordinal = 0;
  return history.map((item) => {
    if (item.type === 'function_call' && item.assistantMessageId === assistantMessageId) {
      const call = { ...item, callId: publicToolCallId(recordId, ordinal) };
      ordinal += 1;
      delete (call as { providerState?: unknown }).providerState;
      return call;
    }
    if (item.type === 'message' && item.role === 'assistant' && Array.isArray(item.content)) {
      return { ...item, content: item.content.map((part) => {
        if (part.type !== 'output_text') return part;
        const text = { ...part };
        delete (text as { providerState?: unknown }).providerState;
        return text;
      }) };
    }
    return item;
  });
}

function replayRequest(
  preparedValue: Awaited<ReturnType<typeof prepared>>['value'],
  results: PublicToolReplayVisibleTurn['results'],
  currentInput: readonly InputItem[] = [],
): { readonly turns: readonly PublicToolReplayVisibleTurn[]; readonly currentInput: readonly InputItem[]; readonly input: readonly InputItem[] } {
  const turn = visible(preparedValue, results);
  const publicResults = results.map((result) => ({
    type: 'function_call_output' as const,
    callId: result.callId,
    output: result.output,
    ...(result.isError === undefined ? {} : { isError: result.isError }),
  }));
  return { turns: [turn], currentInput, input: [...preparedValue.record.publicTurn.visibleHistory, ...publicResults, ...currentInput] };
}

function visible(preparedValue: Awaited<ReturnType<typeof prepared>>['value'], results: PublicToolReplayVisibleTurn['results']): PublicToolReplayVisibleTurn {
  return {
    content: [{ type: 'output_text', text: 'I will check.' }],
    toolCalls: preparedValue.toolCalls,
    results,
  };
}

function decodedChatInput(messages: readonly unknown[]): readonly InputItem[] {
  const input = decodeChatSdkRequest(decodeChatRequest({ model: 'gemini-3.5-flash', messages }).request).input;
  if (!Array.isArray(input)) throw new Error('expected decoded Chat input items');
  return input;
}

function decodedMessagesInput(messages: readonly unknown[]): readonly InputItem[] {
  const input = decodeChatSdkRequest(decodeAnthropicRequest({ model: 'gemini-3.5-flash', max_tokens: 128, messages }).request).input;
  if (!Array.isArray(input)) throw new Error('expected decoded Messages input items');
  return input;
}

function assistantToolCall(input: readonly InputItem[]): Extract<InputItem, { readonly type: 'function_call' }> {
  const call = input.find((item): item is Extract<InputItem, { readonly type: 'function_call' }> => item.type === 'function_call');
  if (call === undefined) throw new Error('decoded public request must contain a tool call');
  return call;
}

async function preparedFromDecodedPublicTurn(
  decode: (publicCallId: string, includeResult: boolean) => readonly InputItem[],
) {
  const store = createInMemoryResponseContinuationStore({ now: () => now });
  const currentScope = scope();
  const reservation = await reservePublicToolReplay(currentScope, 50_000, store);
  const firstVisibleHistory = decode(publicToolCallId(reservation.recordId, 0), false);
  const firstVisibleCall = assistantToolCall(firstVisibleHistory);
  const value = preparePublicToolReplay(reservation, {
    history: nativeHistory(firstVisibleCall.assistantMessageId),
    assistantMessageId: firstVisibleCall.assistantMessageId,
    visibleContent: [{ type: 'output_text', text: 'I will check.' }],
    visibleHistory: firstVisibleHistory,
    authority,
    servingReceipt: {
      authority: {
        tenantId: authority.tenantId,
        configurationRevision: authority.configurationRevision,
        configurationContentDigest: authority.configurationContentDigest,
      },
      root: {
        groupId: authority.groupId,
        clientDialectId: authority.clientDialectId,
        publicModelId: authority.publicModelId,
      },
      serving: { groupId: authority.servingGroupId, deploymentId: authority.deploymentId },
    },
    nativeLeaseExpiresAt: now + 1_000,
  });
  await value.reservation.commit(value.record);
  return { store, currentScope, value, replayInput: decode(value.toolCalls[0]!.id, true) };
}

test('public tool custody accepts a real Chat decoded echo while retaining its signed native state', async () => {
  now = 9_000;
  const decoded = await preparedFromDecodedPublicTurn((publicCallId, includeResult) => decodedChatInput([
    { role: 'user', content: 'Weather?' },
    {
      role: 'assistant',
      content: 'I will check.',
      tool_calls: [{ id: publicCallId, type: 'function', function: { name: 'weather', arguments: '{"city":"Paris"}' } }],
    },
    ...(includeResult ? [{ role: 'tool', tool_call_id: publicCallId, content: 'sunny' }] : []),
  ]));
  const restored = await restorePublicToolReplay(decoded.currentScope, {
    turns: [visible(decoded.value, [{ callId: decoded.value.toolCalls[0]!.id, output: 'sunny' }])],
    input: decoded.replayInput,
    currentInput: [],
  }, decoded.store);
  const call = assistantToolCall(restored.input);
  assert.equal(call.callId, 'native-call-1');
  assert.deepEqual(call.providerState, [{ type: 'google.thought_signature', signature: 'native-call-1-signature==', encoding: 'base64' }]);
});

test('public tool custody accepts a real Messages decoded echo while retaining its signed native state', async () => {
  now = 9_500;
  const decoded = await preparedFromDecodedPublicTurn((publicCallId, includeResult) => decodedMessagesInput([
    { role: 'user', content: 'Weather?' },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'I will check.' },
        { type: 'tool_use', id: publicCallId, name: 'weather', input: { city: 'Paris' } },
      ],
    },
    ...(includeResult ? [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: publicCallId, content: 'sunny' }] }] : []),
  ]));
  const restored = await restorePublicToolReplay(decoded.currentScope, {
    turns: [visible(decoded.value, [{ callId: decoded.value.toolCalls[0]!.id, output: 'sunny' }])],
    input: decoded.replayInput,
    currentInput: [],
  }, decoded.store);
  const call = assistantToolCall(restored.input);
  assert.equal(call.callId, 'native-call-1');
  assert.deepEqual(call.providerState, [{ type: 'google.thought_signature', signature: 'native-call-1-signature==', encoding: 'base64' }]);
});

test('Engine canonical adapters project and restore a decoded Chat tool turn without gateway-specific parsing', async () => {
  now = 9_750;
  const store = createInMemoryResponseContinuationStore({ now: () => now });
  const currentScope = scope();
  const reservation = await reservePublicToolReplay(currentScope, 50_000, store);
  const value = preparePublicToolReplayFromCanonical({
    reservation,
    publicInput: decodedChatInput([{ role: 'user', content: 'Weather?' }]),
    nativeTurn: {
      history: nativeHistory(),
      assistantMessageId: 'assistant-1',
      authority,
      servingReceipt: {
        authority: {
          tenantId: authority.tenantId,
          configurationRevision: authority.configurationRevision,
          configurationContentDigest: authority.configurationContentDigest,
        },
        root: {
          groupId: authority.groupId,
          clientDialectId: authority.clientDialectId,
          publicModelId: authority.publicModelId,
        },
        serving: { groupId: authority.servingGroupId, deploymentId: authority.deploymentId },
      },
      nativeLeaseExpiresAt: now + 1_000,
    },
  });
  await value.reservation.commit(value.record);
  const restored = await restorePublicToolReplayFromCanonical(currentScope, {
    input: decodedChatInput([
      { role: 'user', content: 'Weather?' },
      {
        role: 'assistant',
        content: 'I will check.',
        tool_calls: [{ id: value.toolCalls[0]!.id, type: 'function', function: { name: 'weather', arguments: '{"city":"Paris"}' } }],
      },
      { role: 'tool', tool_call_id: value.toolCalls[0]!.id, content: 'sunny' },
    ]),
  }, store);
  if (restored === undefined) throw new Error('expected restored public tool replay');
  assert.equal(assistantToolCall(restored.input).callId, 'native-call-1');
  const cancelled = await restorePublicToolReplayFromCanonical(currentScope, {
    input: decodedChatInput([
      { role: 'user', content: 'Weather?' },
      {
        role: 'assistant',
        content: 'I will check.',
        tool_calls: [{ id: value.toolCalls[0]!.id, type: 'function', function: { name: 'weather', arguments: '{"city":"Paris"}' } }],
      },
      { role: 'user', content: 'Cancel that request.' },
    ]),
  }, store);
  if (cancelled === undefined) throw new Error('expected zero-result restored public tool replay');
  const finalInput = cancelled.input.at(-1);
  assert.equal(finalInput?.type, 'message');
  assert.equal(finalInput?.type === 'message' ? finalInput.role : undefined, 'user');
  assert.equal(finalInput?.type === 'message' ? finalInput.content : undefined, 'Cancel that request.');
  await assert.rejects(
    restorePublicToolReplayFromCanonical(currentScope, {
      input: decodedChatInput([
        { role: 'user', content: 'Weather?' },
        {
          role: 'assistant',
          content: 'Edited tool turn.',
          tool_calls: [{ id: value.toolCalls[0]!.id, type: 'function', function: { name: 'weather', arguments: '{"city":"Paris"}' } }],
        },
      ]),
    }, store),
    TypeError,
  );
});

test('Engine canonical Messages adapter preserves native argument bytes behind the canonical public tool shape', async () => {
  now = 9_800;
  const store = createInMemoryResponseContinuationStore({ now: () => now });
  const currentScope = { ...scope(), authority: messagesRootAuthority };
  const reservation = await reservePublicToolReplay(currentScope, 50_000, store);
  const nativeArguments = '{ "city": "Paris" }';
  const value = preparePublicToolReplayFromCanonical({
    reservation,
    publicInput: decodedMessagesInput([{ role: 'user', content: 'Weather?' }]),
    nativeTurn: {
      history: nativeHistory('assistant-1', [{ id: 'native-call-1', name: 'weather', arguments: nativeArguments }]),
      assistantMessageId: 'assistant-1',
      authority: messagesAuthority,
      servingReceipt: {
        authority: {
          tenantId: messagesAuthority.tenantId,
          configurationRevision: messagesAuthority.configurationRevision,
          configurationContentDigest: messagesAuthority.configurationContentDigest,
        },
        root: {
          groupId: messagesAuthority.groupId,
          clientDialectId: messagesAuthority.clientDialectId,
          publicModelId: messagesAuthority.publicModelId,
        },
        serving: { groupId: messagesAuthority.servingGroupId, deploymentId: messagesAuthority.deploymentId },
      },
      nativeLeaseExpiresAt: now + 1_000,
    },
  });
  assert.equal(value.toolCalls[0]!.arguments, '{"city":"Paris"}');
  await value.reservation.commit(value.record);
  const restored = await restorePublicToolReplayFromCanonical(currentScope, {
    input: decodedMessagesInput([
      { role: 'user', content: 'Weather?' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'I will check.' },
          { type: 'tool_use', id: value.toolCalls[0]!.id, name: 'weather', input: { city: 'Paris' } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: value.toolCalls[0]!.id, content: 'sunny' }] },
    ]),
  }, store);
  if (restored === undefined) throw new Error('expected restored public tool replay');
  assert.equal(assistantToolCall(restored.input).arguments, nativeArguments);
  const cancelled = await restorePublicToolReplayFromCanonical(currentScope, {
    input: decodedMessagesInput([
      { role: 'user', content: 'Weather?' },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: value.toolCalls[0]!.id, name: 'weather', input: { city: 'Paris' } },
          { type: 'text', text: 'I will check.' },
        ],
      },
      { role: 'user', content: 'Cancel that request.' },
    ]),
  }, store);
  if (cancelled === undefined) throw new Error('expected zero-result Messages tool replay');
  const finalInput = cancelled.input.at(-1);
  assert.equal(finalInput?.type, 'message');
  assert.equal(finalInput?.type === 'message' ? finalInput.role : undefined, 'user');
  assert.equal(finalInput?.type === 'message' ? finalInput.content : undefined, 'Cancel that request.');
});

test('public tool custody restores native IDs and signed state while preserving caller current input', async () => {
  now = 10_000;
  const { store, currentScope, value } = await prepared();
  const restored = await restorePublicToolReplay(currentScope, replayRequest(value, [{ callId: value.toolCalls[0]!.id, output: 'sunny' }], [{ type: 'message', id: 'user-2', role: 'user', content: [{ type: 'input_text', text: 'Thanks' }] }]), store);
  const call = restored.input.find((item) => item.type === 'function_call');
  assert.equal(call?.type === 'function_call' ? call.callId : undefined, 'native-call-1');
  assert.deepEqual(call?.type === 'function_call' ? call.providerState : undefined, [{ type: 'google.thought_signature', signature: 'native-call-1-signature==', encoding: 'base64' }]);
  const result = restored.input.find((item) => item.type === 'function_call_output');
  assert.deepEqual(result, { type: 'function_call_output', callId: 'native-call-1', output: 'sunny' });
  assert.deepEqual(restored.input.at(-1), { type: 'message', id: 'user-2', role: 'user', content: [{ type: 'input_text', text: 'Thanks' }] });
  assert.equal(restored.servingReceipt.serving.deploymentId, authority.deploymentId);
});

test('public tool custody admits partial parallel results but rejects reordered/spliced association', async () => {
  now = 20_000;
  const history = nativeHistory('assistant-parallel', [
    { id: 'native-call-a', name: 'weather', arguments: '{"city":"Paris"}' },
    { id: 'native-call-b', name: 'calendar', arguments: '{"day":"today"}' },
  ]);
  const { store, currentScope, value } = await prepared(undefined, undefined, history, 'assistant-parallel');
  const restored = await restorePublicToolReplay(currentScope, replayRequest(value, [{ callId: value.toolCalls[1]!.id, output: 'free' }]), store);
  assert.deepEqual(restored.input.filter((item) => item.type === 'function_call_output'), [{ type: 'function_call_output', callId: 'native-call-b', output: 'free' }]);
  await assert.rejects(
    restorePublicToolReplay(currentScope, { ...replayRequest(value, []), turns: [{ ...visible(value, []), toolCalls: [...value.toolCalls].reverse() }] }, store),
    TypeError,
  );
  await assert.rejects(
    restorePublicToolReplay(currentScope, replayRequest(value, [{ callId: value.toolCalls[0]!.id, output: 'one' }, { callId: value.toolCalls[0]!.id, output: 'duplicate' }]), store),
    TypeError,
  );
});

test('public tool custody binds a ModelGroup turn to the ModelGroup that recorded it', async () => {
  now = 40_000;
  const groupAuthority = { ...authority, publicModelId: 'test/fast', modelGroupId: 'test-fast' } as const;
  const groupRoot = { ...rootAuthority, publicModelId: 'test/fast', modelGroupId: 'test-fast' } as const;
  const store = createInMemoryResponseContinuationStore({ now: () => now });
  const currentScope = scope({ authority: groupRoot });
  const history = nativeHistory();
  const receipt = (modelGroupId?: string) => ({
    authority: { tenantId: authority.tenantId, configurationRevision: authority.configurationRevision, configurationContentDigest: authority.configurationContentDigest },
    root: { groupId: authority.groupId, clientDialectId: authority.clientDialectId, publicModelId: 'test/fast' },
    serving: { ...(modelGroupId === undefined ? {} : { modelGroupId }), groupId: authority.servingGroupId, deploymentId: authority.deploymentId,
      selection: { strategy: { source: 'operator' as const, id: 'measured', digest: `sha256:${'a'.repeat(64)}` }, position: 1, keys: { price: 1 }, attempts: [{ model: 'model-a', result: 'served' as const }] } },
  });
  const nativeTurn = (recordId: string, modelGroupId?: string) => ({
    history, assistantMessageId: 'assistant-1',
    visibleContent: [{ type: 'output_text' as const, text: 'I will check.' }],
    visibleHistory: visibleHistory(recordId, history, 'assistant-1'),
    authority: groupAuthority, servingReceipt: receipt(modelGroupId), nativeLeaseExpiresAt: now + 1_000, ancestry: [],
  });
  const refused = await reservePublicToolReplay(currentScope, 50_000, store);
  assert.throws(() => preparePublicToolReplay(refused, nativeTurn(refused.recordId)), /outside the requested authority/, 'the receipt must name the same ModelGroup');
  await refused.release();

  const reservation = await reservePublicToolReplay(currentScope, 50_000, store);
  const value = preparePublicToolReplay(reservation, nativeTurn(reservation.recordId, 'test-fast'));
  await value.reservation.commit(value.record);
  assert.deepEqual(parsePublicToolTurnRecord(encodePublicToolTurnRecord(value.record)).authority, groupAuthority);
  const request = replayRequest(value, []);
  const restored = await restorePublicToolReplay(currentScope, request, store);
  assert.equal(restored.servingReceipt.serving.modelGroupId, 'test-fast');
  assert.deepEqual(restored.servingReceipt.serving.selection, receipt('test-fast').serving.selection);
  const malformed = JSON.parse(encodePublicToolTurnRecord(value.record));
  malformed.servingReceipt.serving.selection.position = 0;
  assert.throws(() => parsePublicToolTurnRecord(JSON.stringify(malformed)), /Private serving selection is malformed/);
  assert.throws(() => encodePublicToolTurnRecord({ ...value.record, servingReceipt: malformed.servingReceipt }), /Private serving selection is malformed/);
  assert.doesNotMatch(JSON.stringify(visible(value, [])), /measured|"selection"/);
  assert.deepEqual(await publicToolReplayRecordAuthority('virtual-key:owner-a', request.input, store, () => now), groupAuthority);
  for (const other of [{ ...groupRoot, publicModelId: 'test/cost', modelGroupId: 'test-cost' }, { ...groupRoot, modelGroupId: 'test-cost' }, rootAuthority]) {
    await assert.rejects(restorePublicToolReplay({ ...currentScope, authority: other }, request, store), ResponseContinuationKeyError);
  }
});

test('public tool custody rejects wrong owner, authority, expired records, and changed visible text before restoration', async () => {
  now = 30_000;
  const { store, currentScope, value } = await prepared();
  const request = replayRequest(value, []);
  await assert.rejects(
    restorePublicToolReplay({ ...currentScope, ownerKey: 'virtual-key:other' }, request, store),
    ResponseContinuationKeyError,
  );
  await assert.rejects(
    restorePublicToolReplay({ ...currentScope, authority: { ...rootAuthority, clientDialectId: 'other-dialect' } }, request, store),
    ResponseContinuationKeyError,
  );
  await assert.rejects(
    restorePublicToolReplay(currentScope, { ...replayRequest(value, []), turns: [{ ...visible(value, []), content: [{ type: 'output_text', text: 'edited' }] }] }, store),
    TypeError,
  );
  now = 31_001;
  await assert.rejects(restorePublicToolReplay(currentScope, request, store), ResponseContinuationKeyError);
});

// The store already scopes reads by owner and expiry; these checks hold even
// behind one that does not.
test('a store that hands back another owner\'s or an expired record is still refused', async () => {
  now = 30_000;
  const { store, currentScope, value } = await prepared();
  const request = replayRequest(value, []);
  const careless = new Proxy(store, {
    get(target, property) {
      if (property === 'getPublicToolTurn') {
        return async (recordId: string) => (recordId === value.record.recordId ? value.record : undefined);
      }
      const member = Reflect.get(target, property) as unknown;
      return typeof member === 'function' ? member.bind(target) : member;
    },
  });
  await assert.rejects(
    publicToolReplayRecordAuthority('virtual-key:other', request.input, careless, () => now),
    ResponseContinuationKeyError,
  );
  await assert.rejects(
    restorePublicToolReplay({ ...currentScope, ownerKey: 'virtual-key:other' }, request, careless),
    ResponseContinuationKeyError,
  );
  now = value.record.expiresAt;
  await assert.rejects(restorePublicToolReplay(currentScope, request, careless), ResponseContinuationKeyError);
  await assert.rejects(
    publicToolReplayRecordAuthority('virtual-key:owner-a', request.input, careless, () => now),
    ResponseContinuationKeyError,
  );
});

test('public tool custody uses create-only commitment and cannot be overwritten through legacy Responses writes', async () => {
  now = 40_000;
  const { store, value } = await prepared();
  await assert.rejects(
    store.reservePublicToolTurn({ ownerKey: value.record.ownerKey, recordId: value.record.recordId, maximumBytes: 50_000, expiresAt: value.record.expiresAt }),
    ResponseContinuationCapacityError,
  );
  await assert.rejects(
    store.put({
      schemaVersion: 1,
      responseId: value.record.recordId,
      ownerKey: value.record.ownerKey,
      publicModelGroup: 'legacy',
      originDeploymentId: 'legacy',
      history: [],
      createdAt: now,
      expiresAt: value.record.expiresAt,
    }),
    ResponseContinuationCapacityError,
  );
});

test('public tool custody evicts an owner\'s oldest turn instead of refusing the next one', async () => {
  now = 45_000;
  const store = createInMemoryResponseContinuationStore({ now: () => now, maxRecords: 8, maxRecordsPerOwner: 2, maxBytes: 1_000_000, maxBytesPerOwner: 1_000_000 });
  const first = await prepared(store);
  const neighbour = await prepared(store, scope({ ownerKey: 'virtual-key:owner-b' }));
  const second = await prepared(store);
  const third = await prepared(store);

  assert.equal(await store.getPublicToolTurn(first.value.record.recordId, 'virtual-key:owner-a'), undefined);
  await assert.rejects(
    restorePublicToolReplay(scope(), replayRequest(first.value, []), store),
    ResponseContinuationKeyError,
  );
  assert.ok(await store.getPublicToolTurn(second.value.record.recordId, 'virtual-key:owner-a'));
  assert.ok(await store.getPublicToolTurn(third.value.record.recordId, 'virtual-key:owner-a'));
  assert.ok(await store.getPublicToolTurn(neighbour.value.record.recordId, 'virtual-key:owner-b'));
});

test('public tool custody rejects cache-bearing stored history without a semantic boundary map', async () => {
  now = 50_000;
  const store = createInMemoryResponseContinuationStore({ now: () => now });
  const reservation = await reservePublicToolReplay(scope(), 50_000, store);
  const cacheHistory: readonly InputItem[] = [
    { type: 'message', id: 'user-cache', role: 'user', content: [{ type: 'input_text', text: 'cache', promptCacheBreakpoint: { type: 'prompt_cache_breakpoint' } }] },
    ...nativeHistory().slice(1),
  ];
  assert.throws(
    () => preparePublicToolReplay(reservation, { history: cacheHistory, assistantMessageId: 'assistant-1', visibleContent: [{ type: 'output_text', text: 'I will check.' }], visibleHistory: visibleHistory(reservation.recordId, cacheHistory, 'assistant-1'), authority, servingReceipt: { authority: { tenantId: authority.tenantId, configurationRevision: authority.configurationRevision, configurationContentDigest: authority.configurationContentDigest }, root: { groupId: authority.groupId, clientDialectId: authority.clientDialectId, publicModelId: authority.publicModelId }, serving: { groupId: authority.servingGroupId, deploymentId: authority.deploymentId } }, nativeLeaseExpiresAt: now + 1_000 }),
    /semantic mapping/,
  );
  await reservation.release();
});

test('public tool custody validates ancestry without duplicating a recorded prefix', async () => {
  now = 60_000;
  const store = createInMemoryResponseContinuationStore({ now: () => now });
  const first = await prepared(store);
  const firstResult: InputItem = { type: 'function_call_output', callId: 'native-call-1', output: 'sunny' };
  const secondHistory: readonly InputItem[] = [
    ...first.value.record.history,
    firstResult,
    ...nativeHistory('assistant-2', [{ id: 'native-call-2', name: 'summary', arguments: '{}' }]).slice(1),
  ];
  const second = await prepared(
    store,
    scope(),
    secondHistory,
    'assistant-2',
    [first.value.record.recordId],
    (recordId) => [
      ...first.value.record.publicTurn.visibleHistory,
      { type: 'function_call_output', callId: first.value.toolCalls[0]!.id, output: 'sunny' },
      ...visibleHistory(recordId, secondHistory.slice(first.value.record.history.length + 1), 'assistant-2'),
    ],
  );
  const firstTurn = visible(first.value, [{ callId: first.value.toolCalls[0]!.id, output: 'sunny' }]);
  const secondTurn = visible(second.value, [{ callId: second.value.toolCalls[0]!.id, output: 'summary' }]);
  const restored = await restorePublicToolReplay(scope(), {
    turns: [firstTurn, secondTurn],
    currentInput: [],
    input: [...second.value.record.publicTurn.visibleHistory, { type: 'function_call_output', callId: second.value.toolCalls[0]!.id, output: 'summary' }],
  }, store);
  assert.equal(restored.input.filter((item) => item.type === 'function_call_output' && item.callId === 'native-call-1').length, 1);
  assert.equal(restored.input.filter((item) => item.type === 'function_call_output' && item.callId === 'native-call-2').length, 1);
});

test('public tool custody restores a late parallel ancestor result after a descendant turn', async () => {
  now = 70_000;
  const store = createInMemoryResponseContinuationStore({ now: () => now });
  const firstHistory = nativeHistory('assistant-a', [
    { id: 'native-call-a', name: 'weather', arguments: '{"city":"Paris"}' },
    { id: 'native-call-b', name: 'calendar', arguments: '{"day":"today"}' },
  ]);
  const first = await prepared(store, scope(), firstHistory, 'assistant-a');
  const firstResult: InputItem = { type: 'function_call_output', callId: 'native-call-a', output: 'sunny' };
  const secondHistory: readonly InputItem[] = [
    ...first.value.record.history,
    firstResult,
    ...nativeHistory('assistant-c', [{ id: 'native-call-c', name: 'summary', arguments: '{}' }]).slice(1),
  ];
  const second = await prepared(
    store,
    scope(),
    secondHistory,
    'assistant-c',
    [first.value.record.recordId],
    (recordId) => [
      ...first.value.record.publicTurn.visibleHistory,
      { type: 'function_call_output', callId: first.value.toolCalls[0]!.id, output: 'sunny' },
      ...visibleHistory(recordId, secondHistory.slice(first.value.record.history.length + 1), 'assistant-c'),
    ],
  );
  const lateResult = { type: 'function_call_output' as const, callId: first.value.toolCalls[1]!.id, output: 'free' };
  const currentResult = { type: 'function_call_output' as const, callId: second.value.toolCalls[0]!.id, output: 'summary' };
  const restored = await restorePublicToolReplayFromCanonical(scope(), {
    input: [...second.value.record.publicTurn.visibleHistory, lateResult, currentResult],
  }, store);
  if (restored === undefined) throw new Error('expected restored public tool replay');
  assert.deepEqual(
    restored.input.filter((item) => item.type === 'function_call_output').map((item) => item.callId),
    ['native-call-a', 'native-call-b', 'native-call-c'],
  );
  const reversed = await restorePublicToolReplayFromCanonical(scope(), {
    input: [...second.value.record.publicTurn.visibleHistory, currentResult, lateResult],
  }, store);
  if (reversed === undefined) throw new Error('expected reversed restored public tool replay');
  assert.deepEqual(
    reversed.input.filter((item) => item.type === 'function_call_output').map((item) => item.callId),
    ['native-call-a', 'native-call-c', 'native-call-b'],
  );
  const descendantStart = second.value.record.publicTurn.visibleHistory.findIndex((item) => (
    item.type === 'function_call' && item.callId === second.value.toolCalls[0]!.id
  ));
  assert.ok(descendantStart > 0);
  await assert.rejects(
    restorePublicToolReplayFromCanonical(scope(), {
      input: [
        ...second.value.record.publicTurn.visibleHistory.slice(0, descendantStart),
        lateResult,
        ...second.value.record.publicTurn.visibleHistory.slice(descendantStart),
        currentResult,
      ],
    }, store),
    /history does not match/,
  );
});

async function messagesCustody(firstUserContent: unknown) {
  const store = createInMemoryResponseContinuationStore({ now: () => now });
  const currentScope = { ...scope(), authority: messagesRootAuthority };
  const reservation = await reservePublicToolReplay(currentScope, 50_000, store);
  const value = preparePublicToolReplayFromCanonical({
    reservation,
    publicInput: decodedMessagesInput([{ role: 'user', content: firstUserContent }]),
    nativeTurn: {
      history: nativeHistory(),
      assistantMessageId: 'assistant-1',
      authority: messagesAuthority,
      servingReceipt: {
        authority: {
          tenantId: messagesAuthority.tenantId,
          configurationRevision: messagesAuthority.configurationRevision,
          configurationContentDigest: messagesAuthority.configurationContentDigest,
        },
        root: {
          groupId: messagesAuthority.groupId,
          clientDialectId: messagesAuthority.clientDialectId,
          publicModelId: messagesAuthority.publicModelId,
        },
        serving: { groupId: messagesAuthority.servingGroupId, deploymentId: messagesAuthority.deploymentId },
      },
      nativeLeaseExpiresAt: now + 1_000,
    },
  });
  await value.reservation.commit(value.record);
  return { store, currentScope, value };
}

function messagesEcho(publicCallId: string, userContent: unknown): readonly unknown[] {
  return [
    { role: 'user', content: userContent },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'I will check.' },
        { type: 'tool_use', id: publicCallId, name: 'weather', input: { city: 'Paris' } },
      ],
    },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: publicCallId, content: 'sunny' }] },
  ];
}

test('public tool custody accepts either Messages text carrier for a recorded user turn', async () => {
  now = 80_000;
  const blockFirst = await messagesCustody([{ type: 'text', text: 'Weather?' }]);
  const restored = await restorePublicToolReplayFromCanonical(blockFirst.currentScope, {
    input: decodedMessagesInput(messagesEcho(blockFirst.value.toolCalls[0]!.id, 'Weather?')),
  }, blockFirst.store);
  if (restored === undefined) throw new Error('expected restored public tool replay');
  const call = assistantToolCall(restored.input);
  assert.equal(call.callId, 'native-call-1');
  assert.deepEqual(call.providerState, [{ type: 'google.thought_signature', signature: 'native-call-1-signature==', encoding: 'base64' }]);

  now = 80_500;
  const stringFirst = await messagesCustody('Weather?');
  const reversed = await restorePublicToolReplayFromCanonical(stringFirst.currentScope, {
    input: decodedMessagesInput(messagesEcho(stringFirst.value.toolCalls[0]!.id, [{ type: 'text', text: 'Weather?' }])),
  }, stringFirst.store);
  if (reversed === undefined) throw new Error('expected reversed restored public tool replay');
  assert.equal(assistantToolCall(reversed.input).callId, 'native-call-1');

  await assert.rejects(
    restorePublicToolReplayFromCanonical(stringFirst.currentScope, {
      input: decodedMessagesInput(messagesEcho(stringFirst.value.toolCalls[0]!.id, [{ type: 'text', text: 'Weather!' }])),
    }, stringFirst.store),
    /history does not match/,
  );
});

test('public tool custody accepts either tool result carrier for identical result text', async () => {
  now = 81_000;
  const { store, currentScope, value } = await prepared();
  const request = replayRequest(value, [{ callId: value.toolCalls[0]!.id, output: 'sunny' }]);
  const asParts = request.input.map((item) => (
    item.type === 'function_call_output'
      ? { ...item, output: [{ type: 'input_text' as const, text: 'sunny' }] }
      : item
  ));
  const restored = await restorePublicToolReplay(currentScope, { ...request, input: asParts }, store);
  assert.deepEqual(
    restored.input.filter((item) => item.type === 'function_call_output'),
    [{ type: 'function_call_output', callId: 'native-call-1', output: 'sunny' }],
  );
  await assert.rejects(
    restorePublicToolReplay(currentScope, {
      ...request,
      input: request.input.map((item) => (
        item.type === 'function_call_output'
          ? { ...item, output: [{ type: 'input_text' as const, text: 'cloudy' }] }
          : item
      )),
    }, store),
    TypeError,
  );
});

async function preparedMessagesToolTurn(
  nativeArguments: string,
  at: number,
  options: { readonly name?: string; readonly tools?: readonly ToolDefinition[] } = {},
) {
  const name = options.name ?? 'bash';
  now = at;
  const store = createInMemoryResponseContinuationStore({ now: () => now });
  const currentScope = { ...scope(), authority: messagesRootAuthority };
  const reservation = await reservePublicToolReplay(currentScope, 50_000, store);
  const value = preparePublicToolReplayFromCanonical({
    reservation,
    publicInput: decodedMessagesInput([{ role: 'user', content: 'Weather?' }]),
    nativeTurn: {
      history: nativeHistory('assistant-1', [{ id: 'native-call-1', name, arguments: nativeArguments }]),
      assistantMessageId: 'assistant-1',
      authority: messagesAuthority,
      servingReceipt: {
        authority: {
          tenantId: messagesAuthority.tenantId,
          configurationRevision: messagesAuthority.configurationRevision,
          configurationContentDigest: messagesAuthority.configurationContentDigest,
        },
        root: {
          groupId: messagesAuthority.groupId,
          clientDialectId: messagesAuthority.clientDialectId,
          publicModelId: messagesAuthority.publicModelId,
        },
        serving: { groupId: messagesAuthority.servingGroupId, deploymentId: messagesAuthority.deploymentId },
      },
      nativeLeaseExpiresAt: now + 1_000,
      ...(options.tools === undefined ? {} : { tools: options.tools }),
    },
  });
  await value.reservation.commit(value.record);
  const replay = (input: unknown) => restorePublicToolReplayFromCanonical(currentScope, {
    input: decodedMessagesInput([
      { role: 'user', content: 'Weather?' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'I will check.' },
          { type: 'tool_use', id: value.toolCalls[0]!.id, name, input },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: value.toolCalls[0]!.id, content: 'sunny' }] },
    ]),
  }, store);
  return { store, currentScope, value, replay };
}

const bashArguments = '{"command":"ls -a","description":"List the files","options":{"all":true,"depth":2},"paths":["a","b"]}';

test('public tool custody accepts a Messages echo whose tool input members arrive in another order', async () => {
  const { value, replay } = await preparedMessagesToolTurn(bashArguments, 30_000);
  assert.equal(value.toolCalls[0]!.arguments, bashArguments);
  const restored = await replay({
    paths: ['a', 'b'],
    options: { depth: 2, all: true },
    description: 'List the files',
    command: 'ls -a',
  });
  if (restored === undefined) throw new Error('expected restored public tool replay');
  const call = assistantToolCall(restored.input);
  assert.equal(call.callId, 'native-call-1');
  assert.equal(call.arguments, bashArguments);
});

test('public tool custody still rejects a Messages echo that changes a tool input value', async () => {
  const { replay } = await preparedMessagesToolTurn(bashArguments, 31_000);
  await assert.rejects(replay({
    description: 'List the files',
    command: 'ls -al',
    options: { depth: 2, all: true },
    paths: ['a', 'b'],
  }), TypeError);
});

test('public tool custody still rejects a Messages echo that adds or drops a tool input member', async () => {
  const added = await preparedMessagesToolTurn(bashArguments, 32_000);
  await assert.rejects(added.replay({
    description: 'List the files',
    command: 'ls -a',
    options: { depth: 2, all: true },
    paths: ['a', 'b'],
    timeout: 5,
  }), TypeError);
  const dropped = await preparedMessagesToolTurn(bashArguments, 33_000);
  await assert.rejects(dropped.replay({
    description: 'List the files',
    options: { depth: 2, all: true },
    paths: ['a', 'b'],
  }), TypeError);
  const nested = await preparedMessagesToolTurn(bashArguments, 34_000);
  await assert.rejects(nested.replay({
    description: 'List the files',
    command: 'ls -a',
    options: { all: true },
    paths: ['a', 'b'],
  }), TypeError);
});

test('public tool custody still rejects a Messages echo that reorders a tool input array', async () => {
  const { replay } = await preparedMessagesToolTurn(bashArguments, 35_000);
  await assert.rejects(replay({
    description: 'List the files',
    command: 'ls -a',
    options: { depth: 2, all: true },
    paths: ['b', 'a'],
  }), TypeError);
});

const editArguments = '{"file_path":"src/a.ts","old_string":"x","new_string":"y"}';
const editSchema = {
  type: 'object',
  properties: {
    file_path: { type: 'string' },
    old_string: { type: 'string' },
    new_string: { type: 'string' },
    replace_all: { type: 'boolean', default: false },
    mode: { type: 'string', default: 'fast' },
    limit: { type: 'number' },
    options: { type: 'object', properties: { trim: { type: 'boolean', default: false } } },
    entries: { type: 'array', items: { type: 'object', properties: { pinned: { type: 'boolean', default: false } } } },
  },
  required: ['file_path', 'old_string', 'new_string', 'mode'],
};
const editTools: readonly ToolDefinition[] = [{ type: 'function', name: 'Edit', parameters: editSchema }];

function editTurn(at: number, tools: readonly ToolDefinition[] = editTools, args = editArguments) {
  return preparedMessagesToolTurn(args, at, { name: 'Edit', tools });
}

test('public tool custody accepts a Messages echo that adds a member equal to the minting schema default', async () => {
  const { value, replay } = await editTurn(36_000);
  assert.deepEqual(value.record.publicTurn.toolCalls[0]!.argumentDefaults, {
    '/replace_all': false,
    '/options/trim': false,
    '/entries/~2/pinned': false,
  }, 'a required property with a default is never captured');
  // The follow-up carries no tools at all: the record's own defaults decide.
  const restored = await replay({
    replace_all: false,
    file_path: 'src/a.ts',
    old_string: 'x',
    new_string: 'y',
  });
  if (restored === undefined) throw new Error('expected restored public tool replay');
  const call = assistantToolCall(restored.input);
  assert.equal(call.callId, 'native-call-1');
  assert.equal(call.arguments, editArguments, 'the record\'s own arguments are what replays upstream');
});

test('public tool custody still rejects a Messages echo whose added member is not a captured default', async () => {
  const changed = await editTurn(37_000);
  await assert.rejects(changed.replay({
    file_path: 'src/a.ts', old_string: 'x', new_string: 'y', replace_all: true,
  }), TypeError);
  const undeclaredDefault = await editTurn(38_000);
  await assert.rejects(undeclaredDefault.replay({
    file_path: 'src/a.ts', old_string: 'x', new_string: 'y', limit: 0,
  }), TypeError);
  const undeclaredProperty = await editTurn(39_000);
  await assert.rejects(undeclaredProperty.replay({
    file_path: 'src/a.ts', old_string: 'x', new_string: 'y', timeout: 5,
  }), TypeError);
  const required = await editTurn(40_000);
  await assert.rejects(required.replay({
    file_path: 'src/a.ts', old_string: 'x', new_string: 'y', mode: 'fast',
  }), TypeError);
});

test('public tool custody refuses an added member on a record minted without captured defaults', async () => {
  const { value, replay } = await editTurn(41_000, []);
  assert.equal(value.record.publicTurn.toolCalls[0]!.argumentDefaults, undefined);
  await assert.rejects(replay({
    file_path: 'src/a.ts', old_string: 'x', new_string: 'y', replace_all: false,
  }), TypeError);
});

test('public tool custody resolves a captured default inside a nested echoed object or array element', async () => {
  const nested = '{"file_path":"src/a.ts","old_string":"x","new_string":"y","options":{"indent":2},"entries":[{"name":"a"}]}';
  const { replay } = await editTurn(42_000, editTools, nested);
  const restored = await replay({
    file_path: 'src/a.ts', old_string: 'x', new_string: 'y',
    options: { indent: 2, trim: false }, entries: [{ name: 'a', pinned: false }],
  });
  if (restored === undefined) throw new Error('expected restored public tool replay');
  assert.equal(assistantToolCall(restored.input).arguments, nested);
  const changed = await editTurn(43_000, editTools, nested);
  await assert.rejects(changed.replay({
    file_path: 'src/a.ts', old_string: 'x', new_string: 'y',
    options: { indent: 2, trim: true }, entries: [{ name: 'a' }],
  }), TypeError);
});

test('public tool custody still rejects a Messages echo that drops a recorded member equal to a captured default', async () => {
  const recorded = '{"file_path":"src/a.ts","old_string":"x","new_string":"y","replace_all":false}';
  const { replay } = await editTurn(44_000, editTools, recorded);
  await assert.rejects(replay({ file_path: 'src/a.ts', old_string: 'x', new_string: 'y' }), TypeError);
});

async function parallelMessagesTurn(callCount: number) {
  const store = createInMemoryResponseContinuationStore({ now: () => now });
  const currentScope = scope({ authority: messagesRootAuthority });
  const reservation = await reservePublicToolReplay(currentScope, 50_000, store);
  const calls = Array.from({ length: callCount }, (_, index) => ({
    id: `native-call-${index + 1}`,
    name: 'weather',
    arguments: `{"city":"City ${index + 1}"}`,
  }));
  const publicIds = calls.map((_, index) => publicToolCallId(reservation.recordId, index));
  const assistantContent = [
    { type: 'text', text: 'I will check.' },
    ...calls.map((call, index) => ({ type: 'tool_use', id: publicIds[index], name: call.name, input: JSON.parse(call.arguments) as unknown })),
  ];
  const echo = (results: readonly (readonly unknown[])[], trailing: readonly unknown[] = []) => decodedMessagesInput([
    { role: 'user', content: 'Weather?' },
    { role: 'assistant', content: assistantContent },
    ...results.map((content) => ({ role: 'user', content })),
    ...trailing.map((content) => ({ role: 'user', content })),
  ]);
  const visibleHistory = echo([]);
  const assistantMessageId = assistantToolCall(visibleHistory).assistantMessageId;
  const value = preparePublicToolReplay(reservation, {
    history: nativeHistory(assistantMessageId, calls),
    assistantMessageId,
    visibleContent: [{ type: 'output_text', text: 'I will check.' }],
    visibleHistory,
    authority: messagesAuthority,
    servingReceipt: {
      authority: {
        tenantId: authority.tenantId,
        configurationRevision: authority.configurationRevision,
        configurationContentDigest: authority.configurationContentDigest,
      },
      root: {
        groupId: authority.groupId,
        clientDialectId: messagesAuthority.clientDialectId,
        publicModelId: authority.publicModelId,
      },
      serving: { groupId: authority.servingGroupId, deploymentId: authority.deploymentId },
    },
    nativeLeaseExpiresAt: now + 1_000,
  });
  await value.reservation.commit(value.record);
  const result = (index: number) => ({ type: 'tool_result', tool_use_id: publicIds[index], content: `answer ${index + 1}` });
  const replay = async (input: readonly InputItem[]) => {
    const restored = await restorePublicToolReplayFromCanonical(currentScope, { input }, store);
    if (restored === undefined) throw new Error('expected restored public tool replay');
    return restored;
  };
  return { store, currentScope, value, publicIds, echo, result, replay };
}

function restoredResultIds(restored: RestoredPublicToolReplay): readonly string[] {
  return restored.input.filter((item) => item.type === 'function_call_output').map((item) => item.callId);
}

test('public tool custody replays two parallel results whether they share one user message or arrive split or reversed', async () => {
  now = 80_000;
  const turn = await parallelMessagesTurn(2);
  const oneMessage = await turn.replay(turn.echo([[turn.result(0), turn.result(1)]]));
  assert.deepEqual(restoredResultIds(oneMessage), ['native-call-1', 'native-call-2']);
  assert.deepEqual(
    oneMessage.input.filter((item) => item.type === 'function_call').map((item) => item.callId),
    ['native-call-1', 'native-call-2'],
  );
  assert.deepEqual(
    oneMessage.input.filter((item) => item.type === 'function_call').map((item) => item.providerState),
    [
      [{ type: 'google.thought_signature', signature: 'native-call-1-signature==', encoding: 'base64' }],
      [{ type: 'google.thought_signature', signature: 'native-call-2-signature==', encoding: 'base64' }],
    ],
  );
  const split = await turn.replay(turn.echo([[turn.result(0)], [turn.result(1)]]));
  assert.deepEqual(restoredResultIds(split), ['native-call-1', 'native-call-2']);
  const reversed = await turn.replay(turn.echo([[turn.result(1), turn.result(0)]]));
  assert.deepEqual(restoredResultIds(reversed), ['native-call-2', 'native-call-1']);
  const reversedSplit = await turn.replay(turn.echo([[turn.result(1)], [turn.result(0)]]));
  assert.deepEqual(restoredResultIds(reversedSplit), ['native-call-2', 'native-call-1']);
});

test('public tool custody replays three parallel results in any grouping and keeps caller input after them', async () => {
  now = 81_000;
  const turn = await parallelMessagesTurn(3);
  const grouped = await turn.replay(turn.echo([[turn.result(0), turn.result(1), turn.result(2)]]));
  assert.deepEqual(restoredResultIds(grouped), ['native-call-1', 'native-call-2', 'native-call-3']);
  const mixed = await turn.replay(turn.echo([[turn.result(2)], [turn.result(0), turn.result(1)]]));
  assert.deepEqual(restoredResultIds(mixed), ['native-call-3', 'native-call-1', 'native-call-2']);
  const withCallerInput = await turn.replay(turn.echo([[turn.result(0), turn.result(1), turn.result(2)]], ['Anything else?']));
  assert.deepEqual(restoredResultIds(withCallerInput), ['native-call-1', 'native-call-2', 'native-call-3']);
  const last = withCallerInput.input.at(-1);
  assert.equal(last?.type === 'message' ? last.role : undefined, 'user');
});

test('public tool custody refuses a parallel turn whose echoed calls, results, or ownership were altered', async () => {
  now = 82_000;
  const turn = await parallelMessagesTurn(2);
  await assert.rejects(
    turn.replay(turn.echo([[turn.result(0), turn.result(0)]])),
    /duplicate tool results/,
  );
  await assert.rejects(
    restorePublicToolReplayFromCanonical(turn.currentScope, {
      input: decodedMessagesInput([
        { role: 'user', content: 'Weather?' },
        { role: 'assistant', content: [
          { type: 'text', text: 'I will check.' },
          { type: 'tool_use', id: turn.publicIds[0], name: 'weather', input: { city: 'City 1' } },
        ] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: turn.publicIds[0], content: 'answer 1' }] },
      ]),
    }, turn.store),
    /tool-call structure does not match/,
  );
  await assert.rejects(
    restorePublicToolReplayFromCanonical({ ...turn.currentScope, ownerKey: 'virtual-key:other' }, {
      input: turn.echo([[turn.result(0), turn.result(1)]]),
    }, turn.store),
    ResponseContinuationKeyError,
  );
});

test('a stored record written with the three retired id keys is refused as malformed, like any other unknown key', async () => {
  const { value } = await prepared();
  const current = JSON.parse(encodePublicToolTurnRecord(value.record)) as {
    authority: Record<string, unknown>;
    servingReceipt: { root: Record<string, unknown> };
  };
  assert.doesNotThrow(() => parsePublicToolTurnRecord(JSON.stringify(current)));

  const retired = (holder: Record<string, unknown>) => {
    const { clientDialectId, ...rest } = holder;
    return { ...rest, surfaceId: clientDialectId, publicProtocolId: clientDialectId, publicDialectId: clientDialectId };
  };
  assert.throws(
    () => parsePublicToolTurnRecord(JSON.stringify({ ...current, authority: retired(current.authority) })),
    /Public tool replay authority is malformed/,
  );
  assert.throws(
    () => parsePublicToolTurnRecord(JSON.stringify({ ...current, servingReceipt: { ...current.servingReceipt, root: retired(current.servingReceipt.root) } })),
    /Public tool replay serving receipt is malformed/,
  );
  assert.throws(
    () => parsePublicToolTurnRecord(JSON.stringify({ ...current, authority: { ...current.authority, unknownKey: 'x' } })),
    /Public tool replay authority is malformed/,
  );
  // A retired key is not tolerated as an extra beside the current one either.
  const rootWithExtra = { ...current.servingReceipt.root, surfaceId: current.servingReceipt.root['clientDialectId'] };
  assert.throws(
    () => parsePublicToolTurnRecord(JSON.stringify({ ...current, servingReceipt: { ...current.servingReceipt, root: rootWithExtra } })),
    /Public tool replay serving receipt is malformed/,
  );
});

test('a stored record whose serving receipt is rooted on another dialect than its authority is refused', async () => {
  const { value } = await prepared();
  const current = JSON.parse(encodePublicToolTurnRecord(value.record)) as {
    authority: Record<string, unknown>;
    servingReceipt: { root: Record<string, unknown> };
  };
  const elsewhere = 'anthropic.messages';
  assert.notEqual(current.authority['clientDialectId'], elsewhere);
  assert.equal(current.servingReceipt.root['clientDialectId'], current.authority['clientDialectId']);
  assert.throws(
    () => parsePublicToolTurnRecord(JSON.stringify({
      ...current, servingReceipt: { ...current.servingReceipt, root: { ...current.servingReceipt.root, clientDialectId: elsewhere } },
    })),
    /Public tool replay serving receipt is outside the recorded authority/,
  );
});

test('a record written under one dialect is not restored for the same owner, group and model under another', async () => {
  const { store, currentScope, value } = await prepared();
  const request = replayRequest(value, []);
  const elsewhere = { ...currentScope, authority: { ...currentScope.authority, clientDialectId: 'anthropic.messages' } };
  assert.notEqual(elsewhere.authority.clientDialectId, currentScope.authority.clientDialectId);
  await assert.rejects(restorePublicToolReplay(elsewhere, request, store), ResponseContinuationKeyError);
  const restored = await restorePublicToolReplay(currentScope, request, store);
  assert.equal(restored.records.length, 1);
});

function inlineFile(data: string, mediaType = 'application/pdf'): InputContentPart {
  return mediaType.startsWith('image/')
    ? { type: 'input_image', source: { type: 'base64', mediaType, data } }
    : { type: 'input_file', source: { type: 'base64', mediaType, data }, filename: 'report.pdf' };
}

function historyWithFiles(...turns: readonly (readonly InputContentPart[])[]): readonly InputItem[] {
  return [
    ...turns.map((parts, index) => ({ type: 'message' as const, id: `user-files-${index}`, role: 'user' as const, content: parts })),
    ...nativeHistory(),
  ];
}

async function fileTurn(history: readonly InputItem[], maximumBytes = MAX_RESPONSE_CONTINUATION_RECORD_BYTES) {
  const store = createInMemoryResponseContinuationStore({ now: () => now });
  const currentScope = scope();
  const reservation = await reservePublicToolReplay(currentScope, maximumBytes, store);
  const value = preparePublicToolReplay(reservation, {
    history,
    assistantMessageId: 'assistant-1',
    visibleContent: [{ type: 'output_text', text: 'I will check.' }],
    visibleHistory: visibleHistory(reservation.recordId, history, 'assistant-1'),
    authority,
    servingReceipt: { authority: { tenantId: authority.tenantId, configurationRevision: authority.configurationRevision, configurationContentDigest: authority.configurationContentDigest }, root: { groupId: authority.groupId, clientDialectId: authority.clientDialectId, publicModelId: authority.publicModelId }, serving: { groupId: authority.servingGroupId, deploymentId: authority.deploymentId } },
    nativeLeaseExpiresAt: now + 1_000,
  });
  return { store, currentScope, value };
}

const PDF = 'JVBERi0xLjQKcmVwb3J0';
const PNG = 'iVBORw0KGgo=';

test('a stored tool turn keeps each inline payload once and restores both histories exactly', async () => {
  const history = historyWithFiles([inlineFile(PDF)], [{ type: 'input_text', text: 'Weather?' }, inlineFile(PDF), inlineFile(PNG, 'image/png')]);
  const { store, currentScope, value } = await fileTurn(history, 50_000);
  const encoded = encodePublicToolTurnRecord(value.record);
  const stored = JSON.parse(encoded) as {
    attachments: string[];
    history: { content?: { source?: unknown }[] }[];
    publicTurn: { visibleHistory: { content?: { source?: unknown }[] }[] };
  };
  // Both histories carry the PDF twice and the image once; storage keeps each once.
  assert.deepEqual(stored.attachments, [PDF, PNG]);
  assert.equal(encoded.split(PDF).length - 1, 1);
  assert.equal(encoded.split(PNG).length - 1, 1);
  for (const items of [stored.history, stored.publicTurn.visibleHistory]) {
    assert.deepEqual(items[0]!.content![0]!.source, { type: 'base64', mediaType: 'application/pdf', attachment: 0 });
    assert.deepEqual(items[1]!.content![1]!.source, { type: 'base64', mediaType: 'application/pdf', attachment: 0 });
    assert.deepEqual(items[1]!.content![2]!.source, { type: 'base64', mediaType: 'image/png', attachment: 1 });
  }
  const parsed = parsePublicToolTurnRecord(encoded);
  assert.deepEqual(parsed, value.record);
  assert.equal(encodePublicToolTurnRecord(parsed), encoded, 'the stored form is canonical');

  await value.reservation.commit(value.record);
  const result = { callId: value.toolCalls[0]!.id, output: [inlineFile(PDF)] };
  const restored = await restorePublicToolReplay(currentScope, replayRequest(value, [result]), store);
  assert.deepEqual(restored.input, [...history, { type: 'function_call_output', callId: 'native-call-1', output: [inlineFile(PDF)] }]);
  assert.deepEqual(restored.records[0], value.record);
});

test('a stored tool turn is read back only in the shape its writer produces', async () => {
  const { value } = await fileTurn(historyWithFiles([inlineFile(PDF), inlineFile(PNG, 'image/png')]), 50_000);
  const encoded = encodePublicToolTurnRecord(value.record);
  const stored = JSON.parse(encoded) as Record<string, unknown> & { attachments: string[] };
  const rejects = (mutated: string, pattern: RegExp, label: string) => assert.throws(() => parsePublicToolTurnRecord(mutated), pattern, label);
  const withoutTable: Record<string, unknown> = { ...stored };
  delete withoutTable.attachments;
  rejects(JSON.stringify(withoutTable), /Public tool replay record is malformed/, 'the table is required');
  rejects(JSON.stringify({ ...stored, schemaVersion: 1 }), /Public tool replay record is malformed/, 'the earlier version has no reader');
  rejects(JSON.stringify({ ...stored, attachments: [...stored.attachments, 'QUJD'] }), /attachments are malformed/, 'every entry is referenced');
  rejects(JSON.stringify({ ...stored, attachments: [...stored.attachments, PDF] }), /attachments are malformed/, 'entries are distinct');
  rejects(JSON.stringify({ ...stored, attachments: [PDF, 7] }), /attachments are malformed/, 'entries are strings');
  const swapped = encoded
    .replace(JSON.stringify(stored.attachments), JSON.stringify([PNG, PDF]))
    .replaceAll('"attachment":0', '"attachment":x').replaceAll('"attachment":1', '"attachment":0').replaceAll('"attachment":x', '"attachment":1');
  rejects(swapped, /attachment reference is malformed/, 'entries follow first reference');
  rejects(encoded.replace('"attachment":1', '"attachment":9'), /attachment reference is malformed/, 'references stay in the table');
  rejects(
    encoded.replace('{"type":"base64","mediaType":"image/png","attachment":1}', `{"type":"base64","mediaType":"image/png","data":"${PNG}"}`),
    /carries an unshared attachment/,
    'no payload is stored outside the table',
  );
  // Opaque JSON shaped like a reference would read back as one, so it is never written.
  const opaque: InputItem = { type: 'opaque', id: 'item_opaque', dialect: 'future.dialect', nativeType: 'future_item', data: { source: { type: 'base64', mediaType: 'image/png', attachment: 0 } } };
  assert.throws(() => encodePublicToolTurnRecord({ ...value.record, history: [opaque, ...value.record.history] }), /carries an attachment reference/);
  assert.throws(() => publicToolTurnExceedsRecord([opaque], []), /carries an attachment reference/);
});

test('a tool turn record holds a file both its histories carry, and still refuses distinct payloads past its bound', async () => {
  // Each copy is under the bound and the pair is over it: the record held
  // both before payloads were shared.
  const file = 'A'.repeat(900_000);
  const shared = await fileTurn(historyWithFiles([inlineFile(file)]));
  assert.ok(new TextEncoder().encode(JSON.stringify(shared.value.record)).byteLength > MAX_RESPONSE_CONTINUATION_RECORD_BYTES);
  const encoded = encodePublicToolTurnRecord(shared.value.record);
  assert.ok(new TextEncoder().encode(encoded).byteLength <= MAX_RESPONSE_CONTINUATION_RECORD_BYTES);
  assert.deepEqual(parsePublicToolTurnRecord(encoded), shared.value.record);
  await shared.value.reservation.commit(shared.value.record);

  const distinct = await fileTurn(historyWithFiles([inlineFile('A'.repeat(800_000))], [inlineFile('B'.repeat(800_000))]));
  assert.throws(() => encodePublicToolTurnRecord(distinct.value.record), PublicToolTurnTooLargeError);
  await assert.rejects(distinct.value.reservation.commit(distinct.value.record), PublicToolTurnTooLargeError);
  const single = await fileTurn(historyWithFiles([inlineFile('A'.repeat(MAX_RESPONSE_CONTINUATION_RECORD_BYTES))]));
  assert.throws(() => encodePublicToolTurnRecord(single.value.record), PublicToolTurnTooLargeError);
});

test('a tool turn that cannot fit its record is known from its histories before dispatch', () => {
  const user = (parts: readonly InputContentPart[]): InputItem => ({ type: 'message', role: 'user', content: parts });
  const fits = [user([inlineFile('A'.repeat(900_000))])];
  assert.equal(publicToolTurnExceedsRecord(fits, fits), false, 'a file in both histories counts once');
  assert.equal(publicToolTurnExceedsRecord([user([inlineFile('A'.repeat(800_000))])], [user([inlineFile('B'.repeat(800_000))])]), true);
  const over = [user([inlineFile('A'.repeat(MAX_RESPONSE_CONTINUATION_RECORD_BYTES))])];
  assert.equal(publicToolTurnExceedsRecord(over, over), true);
  assert.equal(publicToolTurnExceedsRecord([], []), false);
});
