import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  createInMemoryContinuationLeaseStore,
  type CanonicalResponseRequest,
  type InputItem,
  type ModelInvocationResult,
} from '@tokedex/core/ir';
import {
  decodeRequest as decodeAnthropicRequest,
} from '@tokedex/codecs/anthropic';
import {
  decodeChatSdkRequest,
} from '@tokedex/codecs/openai-chat';
import { decodeResponsesResponse, OPENAI_RESPONSES_PROFILE } from '@tokedex/codecs/responses';
import { MAX_RESPONSE_CONTINUATION_RECORD_BYTES, PublicToolTurnTooLargeError } from '../continuation/response-store-limits.js';
import { createInMemoryResponseContinuationStore } from '../continuation/response-store.js';
import { publicToolCallId } from '../continuation/public-tool-replay.js';
import { projectPublicToolResult } from '../continuation/public-tool-stream.js';
import { beginCompiledToolCustody, compiledToolCustodyLossPoint, compiledToolCustodyRestored, requiresCompiledToolCustody, supportsCompiledToolCustody } from './compiled-tool-custody.js';
import type { CompiledPublicGroup } from '../groups/approved-groups.js';
import type { CompiledServingReceipt } from '../contracts/receipts.js';
import { CompiledFidelityRefusal, CompiledGroupError } from '../groups/compiled-group-errors.js';

let now = 10_000;

const group = {
  tenantId: 'tenant-a',
  configurationRevision: 'sha256:revision',
  configurationContentDigest: 'sha256:configuration',
  group: {
    groupId: 'group-a',
    clientDialectId: 'openai.chat-completions',
    publicModelId: 'gemini-3.5-flash',
    continuationPolicyId: 'canonical-history',
    operations: [{
      operationId: 'chat.completions',
      providerDialectId: 'google.generate-content',
      nativeOperationId: 'google.generateContent',
      replayContractId: 'google.generate-content.replay.v1',
      responseContractId: 'google.generate-content.response.v1',
      continuationDomainId: 'google.generate-content.conversation',
      effectiveBehaviorBindings: [
        { behaviorContractId: 'behavior.google.generate-content.function-roundtrip.v1', parameterBindings: [] },
        { behaviorContractId: 'behavior.google.generate-content.opaque-signed-tool-continuation.v1', parameterBindings: [] },
      ],
      fidelityAdmission: { degradationDecisions: [] },
    }],
  },
} as unknown as CompiledPublicGroup;

const signatureGroup = {
  ...group,
  group: {
    ...group.group,
    operations: [{
      ...singleWireOperation(group.group),
      fidelityAdmission: {
        degradationDecisions: [{
          degradationId: 'substitute-expired-tool-signature',
          operationId: 'chat.completions',
          when: { semanticFeatureId: 'operational.replayed-tool-signature', canonicalPath: '$.input' },
          action: 'approximate',
          semanticClass: 'operational',
          resultContract: { kind: 'reported-degradation', reportCode: 'provider.degradation.google.thought_signature_substituted' },
        }],
      },
    }],
  },
} as unknown as CompiledPublicGroup;

const receipt: CompiledServingReceipt = {
  authority: {
    tenantId: 'tenant-a',
    configurationRevision: 'sha256:revision',
    configurationContentDigest: 'sha256:configuration',
  },
  root: {
    groupId: 'group-a',
    clientDialectId: 'openai.chat-completions',
    publicModelId: 'gemini-3.5-flash',
  },
  serving: { groupId: 'group-a', deploymentId: 'deployment-a' },
};

const messagesGroup = {
  ...group,
  group: {
    ...group.group,
    clientDialectId: 'anthropic.messages',
    operations: [{
      ...singleWireOperation(group.group),
      operationId: 'messages.create',
    }],
  },
} as CompiledPublicGroup;


const request: CanonicalResponseRequest = {
  model: 'gemini-3.5-flash',
  input: [{ type: 'message', id: 'user-1', role: 'user', content: [{ type: 'input_text', text: 'Weather?' }] }],
};

function inputItems(value: CanonicalResponseRequest): readonly InputItem[] {
  if (!Array.isArray(value.input)) throw new Error('fixture must use canonical input items');
  return value.input;
}

function result(callId = 'native-call-1'): ModelInvocationResult {
  return {
    responses: [{
      id: 'response-1',
      object: 'response',
      provider: 'google',
      model: 'gemini-3.5-flash',
      createdAt: now,
      status: 'completed',
      output: [
        {
          type: 'message', id: 'assistant-item', assistantMessageId: 'native-assistant-1', status: 'completed', role: 'assistant',
          content: [{
            type: 'output_text', text: 'I will check.', annotations: [],
            providerState: [{ type: 'google.thought_signature', signature: 'text-signature==', encoding: 'base64' }],
          }],
        },
        {
          type: 'function_call', id: 'call-item', status: 'completed', assistantMessageId: 'native-assistant-1',
          callId, callIdSource: 'provider', name: 'weather', arguments: '{"city":"Paris"}',
          providerState: [{ type: 'google.thought_signature', signature: 'call-signature==', encoding: 'base64' }],
        },
      ],
    }],
    coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
  };
}

async function lease(
  store: ReturnType<typeof createInMemoryContinuationLeaseStore>,
  callId: string,
  expiresAt = now + 500,
  namespace = options().continuationNamespace,
): Promise<void> {
  await store.put({
    schemaVersion: 1,
    leaseId: `lease-${callId}`,
    ownerKey: 'virtual-key:owner-a',
    publicModelGroup: namespace,
    target: {
      originDeploymentId: 'deployment-a', providerProfileId: 'google.generate-content', provider: 'google',
      continuationDomain: 'google.generate-content.conversation', model: 'gemini-3.5-flash',
    },
    reason: 'client_tool_calls',
    keys: [{ type: 'tool_call', callId }],
    replayItems: [{
      type: 'function_call', callId, name: 'weather', arguments: '{"city":"Paris"}',
      providerState: [{ type: 'google.thought_signature', signature: 'call-signature==', encoding: 'base64' }],
    }],
    createdAt: now,
    expiresAt,
  });
}

function options(
  publicToolStore = createInMemoryResponseContinuationStore({ now: () => now }),
  nativeContinuationStore = createInMemoryContinuationLeaseStore({ now: () => now }),
  input: CanonicalResponseRequest = request,
  selectedGroup: CompiledPublicGroup = group,
) {
  const operation = singleWireOperation(selectedGroup.group);
  return {
    group: selectedGroup,
    request: input,
    ownerKey: 'virtual-key:owner-a',
    publicToolStore,
    nativeContinuationStore,
    continuationNamespace: [
      'compiled', selectedGroup.configurationRevision, selectedGroup.tenantId,
      selectedGroup.group.clientDialectId,
      selectedGroup.group.groupId, operation.continuationDomainId, selectedGroup.group.continuationPolicyId,
    ].join('\u0000'),
    now: () => now,
    leaseTtlMs: 500,
  } as const;
}


test('compiled tool custody engages only for a tool request or a retained public handle', () => {
  const handle = publicToolCallId('7f8d1f20-6b1a-4c2e-9f3a-5d6e7a8b9c0d', 0);
  const trailing = (item: InputItem): CanonicalResponseRequest => ({ ...request, input: [...inputItems(request), item] });
  assert.equal(requiresCompiledToolCustody(request), false);
  assert.equal(requiresCompiledToolCustody({ ...request, input: 'Weather?' }), false);
  assert.equal(requiresCompiledToolCustody({ ...request, tools: [] }), false);
  assert.equal(requiresCompiledToolCustody({ ...request, tools: null }), false);
  assert.equal(requiresCompiledToolCustody({
    ...request, tools: [{ type: 'function', name: 'weather', parameters: { type: 'object' } }],
  }), true);
  assert.equal(requiresCompiledToolCustody(trailing({
    type: 'function_call', id: 'echoed-call', assistantMessageId: 'echoed-assistant',
    callId: handle, callIdSource: 'router', name: 'weather', arguments: '{}',
  })), true);
  assert.equal(requiresCompiledToolCustody(trailing({ type: 'function_call_output', callId: handle, output: 'sunny' })), true);
  assert.equal(
    requiresCompiledToolCustody(trailing({ type: 'function_call_output', callId: 'tokedex_public_tool_not-a-record', output: 'sunny' })),
    true,
    'a malformed handle must still reach custody so restoration fails closed',
  );
  assert.equal(requiresCompiledToolCustody(trailing({ type: 'function_call_output', callId: 'native-call-1', output: 'sunny' })), false);
});

test('compiled tool custody reserves before dispatch, retains native state, and exposes only the public assistant slice', async () => {
  now = 10_000;
  const publicToolStore = createInMemoryResponseContinuationStore({ now: () => now });
  const nativeContinuationStore = createInMemoryContinuationLeaseStore({ now: () => now });
  const transaction = await beginCompiledToolCustody(options(publicToolStore, nativeContinuationStore));
  await lease(nativeContinuationStore, 'native-call-1');
  const finalized = await transaction.finalize({ result: result(), servingReceipt: receipt });
  assert.equal(finalized.nativeResult.responses[0]?.output[1]?.type, 'function_call');
  assert.deepEqual((finalized.nativeResult.responses[0]?.output[1] as { readonly providerState?: unknown }).providerState, [
    { type: 'google.thought_signature', signature: 'call-signature==', encoding: 'base64' },
  ]);
  assert.equal(finalized.publicTurn?.toolCalls[0]?.nativeCallId, 'native-call-1');
  assert.match(finalized.publicTurn?.toolCalls[0]?.publicCallId ?? '', /^tokedex_public_tool_/);
  assert.equal(finalized.publicOutput.length, 2);
  assert.equal((finalized.publicOutput[1] as { readonly callId?: string }).callId, finalized.publicTurn?.toolCalls[0]?.publicCallId);
});


test('restored custody reserves the next handle and retains all prior record IDs as ancestry', async () => {
  now = 20_000;
  const publicToolStore = createInMemoryResponseContinuationStore({ now: () => now });
  const nativeContinuationStore = createInMemoryContinuationLeaseStore({ now: () => now });
  const first = await beginCompiledToolCustody(options(publicToolStore, nativeContinuationStore));
  await lease(nativeContinuationStore, 'native-call-1');
  const firstFinal = await first.finalize({ result: result(), servingReceipt: receipt });
  const publicCallId = firstFinal.publicTurn?.toolCalls[0]?.publicCallId;
  if (publicCallId === undefined) throw new Error('expected public tool call');
  const secondRequest: CanonicalResponseRequest = {
    ...request,
    input: [
      ...firstFinal.publicTurn!.visibleHistory,
      { type: 'function_call_output', callId: publicCallId, output: 'sunny' },
    ],
  };
  const second = await beginCompiledToolCustody(options(publicToolStore, nativeContinuationStore, secondRequest));
  assert.equal(second.requiredServingReceipt?.serving.deploymentId, 'deployment-a');
  assert.deepEqual(second.ancestry, [first.reservation.recordId]);
  assert.equal((second.request.input as readonly { readonly callId?: string }[]).some((item) => item.callId === 'native-call-1'), true);
  await second.release();
});

test('only custody restored from its record resumes engine-held state, and a rewritten echo restores none', async () => {
  now = 22_000;
  const publicToolStore = createInMemoryResponseContinuationStore({ now: () => now });
  const nativeContinuationStore = createInMemoryContinuationLeaseStore({ now: () => now });
  const first = await beginCompiledToolCustody(options(publicToolStore, nativeContinuationStore));
  assert.equal(compiledToolCustodyRestored(first), false, 'a first tool turn has no record to restore');
  await lease(nativeContinuationStore, 'native-call-1');
  const firstFinal = await first.finalize({ result: result(), servingReceipt: receipt });
  const publicCallId = firstFinal.publicTurn?.toolCalls[0]?.publicCallId;
  if (publicCallId === undefined) throw new Error('expected public tool call');
  const echo = (history: readonly InputItem[]): CanonicalResponseRequest => ({
    ...request, input: [...history, { type: 'function_call_output', callId: publicCallId, output: 'sunny' }],
  });
  const restored = await beginCompiledToolCustody(options(publicToolStore, nativeContinuationStore, echo(firstFinal.publicTurn!.visibleHistory)));
  assert.equal(compiledToolCustodyRestored(restored), true);
  await restored.release();
  const [, ...rest] = firstFinal.publicTurn!.visibleHistory;
  const rewritten = await beginCompiledToolCustody(options(publicToolStore, nativeContinuationStore, echo([
    { type: 'message', id: 'user-1', role: 'user', content: [{ type: 'input_text', text: 'Weather, rewritten?' }] }, ...rest,
  ])));
  assert.equal(compiledToolCustodyRestored(rewritten), false, 'a loss point goes on as sent, with no engine-held state');
  assert.equal(compiledToolCustodyRestored(undefined), false);
  await rewritten.release();
});


async function rewrittenAfterOneToolTurn(selectedGroup: CompiledPublicGroup) {
  const publicToolStore = createInMemoryResponseContinuationStore({ now: () => now });
  const nativeContinuationStore = createInMemoryContinuationLeaseStore({ now: () => now });
  const first = await beginCompiledToolCustody(options(publicToolStore, nativeContinuationStore, request, selectedGroup));
  await lease(nativeContinuationStore, 'native-call-1', now + 500, options(publicToolStore, nativeContinuationStore, request, selectedGroup).continuationNamespace);
  const firstFinal = await first.finalize({ result: result(), servingReceipt: receipt });
  const publicCallId = firstFinal.publicTurn?.toolCalls[0]?.publicCallId;
  if (publicCallId === undefined) throw new Error('expected public tool call');
  const history = firstFinal.publicTurn!.visibleHistory;
  const [, ...rest] = history;
  const tail = { type: 'function_call_output', callId: publicCallId, output: 'sunny' } as const;
  return {
    publicToolStore,
    nativeContinuationStore,
    matching: { ...request, input: [...history, tail] } satisfies CanonicalResponseRequest,
    // A client that compacted its history rewrites the turns before the call.
    rewritten: {
      ...request,
      input: [
        { type: 'message', id: 'user-1', role: 'user', content: [{ type: 'input_text', text: 'Summary of the conversation so far.' }] },
        ...rest,
        tail,
      ],
    } satisfies CanonicalResponseRequest,
  };
}

test('a strict echo that custody cannot restore is refused by name where the Group reviews the signature placeholder', async () => {
  now = 25_500;
  const turn = await rewrittenAfterOneToolTurn(signatureGroup);
  const callIndex = turn.rewritten.input.findIndex((item) => item.type === 'function_call');
  await assert.rejects(
    beginCompiledToolCustody(options(turn.publicToolStore, turn.nativeContinuationStore, { ...turn.rewritten, fidelity: 'strict' }, signatureGroup)),
    (error: unknown) => {
      assert.ok(error instanceof CompiledFidelityRefusal);
      assert.equal(error.publicReason, 'replayed-tool-signature-requires-best-effort');
      assert.deepEqual(error.issues.map(({ code, path }) => [code, path]), [
        ['provider.fidelity.google.thought_signature_replay', `$.input[${callIndex}].providerState`],
      ]);
      return true;
    },
  );
});

test('a strict unrestorable echo names only the calls under a public handle, never a caller-minted one', async () => {
  now = 25_550;
  const turn = await rewrittenAfterOneToolTurn(signatureGroup);
  const [first, ...later] = turn.rewritten.input;
  const handledCall = later.find((item) => item.type === 'function_call');
  if (handledCall === undefined) throw new Error('expected the handled call');
  const mixed: CanonicalResponseRequest = {
    ...turn.rewritten,
    input: [
      first!,
      { ...handledCall, id: 'client-item-1', callId: 'client-call-1', assistantMessageId: 'client-assistant-1' },
      { type: 'function_call_output', callId: 'client-call-1', output: 'rain' },
      ...later,
    ],
  };
  const items = inputItems(mixed);
  const handled = items.findIndex((item) => item.type === 'function_call' && item.callId !== 'client-call-1');
  assert.ok(handled > 1);
  await assert.rejects(
    beginCompiledToolCustody(options(turn.publicToolStore, turn.nativeContinuationStore, { ...mixed, fidelity: 'strict' }, signatureGroup)),
    (error: unknown) => {
      assert.ok(error instanceof CompiledFidelityRefusal);
      assert.deepEqual(error.issues.map(({ path }) => path), [`$.input[${handled}].providerState`]);
      return true;
    },
  );
});

// Messages has no custom tool, so a custom call has no public shape there.
test('custody never hands a public handle to a non-function tool call', async () => {
  now = 25_560;
  const custody = await beginCompiledToolCustody(options(undefined, undefined, request, messagesGroup));
  const custom = result();
  const response = custom.responses[0]!;
  const withCustomCall = {
    ...custom,
    responses: [{
      ...response,
      output: [...response.output, {
        type: 'custom_tool_call', id: 'custom-item', status: 'completed', assistantMessageId: 'native-assistant-1',
        callId: 'native-custom-1', callIdSource: 'provider', name: 'apply_patch', input: '*** Begin Patch',
      }],
    }],
  } as unknown as ModelInvocationResult;
  await assert.rejects(
    custody.finalize({ result: withCustomCall, servingReceipt: receipt }),
    (error: unknown) => error instanceof CompiledGroupError && /non-function tool call/u.test(error.message),
  );
});

test('custody restores a Chat custom tool call beside a function call and refuses a rewritten input', async () => {
  now = 25_700;
  const publicToolStore = createInMemoryResponseContinuationStore({ now: () => now });
  const nativeContinuationStore = createInMemoryContinuationLeaseStore({ now: () => now });
  const custody = await beginCompiledToolCustody(options(publicToolStore, nativeContinuationStore));
  await lease(nativeContinuationStore, 'native-call-1');
  await lease(nativeContinuationStore, 'native-custom-1');
  // Input that happens to be JSON is still compared as text.
  const input = '{"b": 1, "a": 2}\n';
  const base = result();
  const response = base.responses[0]!;
  const custom = { type: 'custom_tool_call', id: 'custom-item', status: 'completed', assistantMessageId: 'native-assistant-1',
    callId: 'native-custom-1', callIdSource: 'provider', name: 'apply_patch', input } as const;
  const finalized = await custody.finalize({ result: { ...base, responses: [{ ...response, output: [...response.output, custom] }] }, servingReceipt: receipt });
  const publicResponse = projectPublicToolResult(finalized).responses[0]!;
  const [functionId, customId] = finalized.publicTurn!.toolCalls.map(({ publicCallId }) => publicCallId);
  assert.deepEqual(publicResponse.output[2], { ...custom, callId: customId });
  assert.deepEqual(finalized.publicOutput[2], { type: 'custom_tool_call', assistantMessageId: finalized.publicTurn!.assistantMessageId,
    callId: customId, callIdSource: 'provider', name: 'apply_patch', input });

  const results: readonly InputItem[] = [
    { type: 'function_call_output', callId: functionId!, output: 'sunny' },
    { type: 'custom_tool_call_output', callId: customId!, output: 'patched' },
  ];
  const echo: CanonicalResponseRequest = { ...request, input: [...inputItems(request), ...finalized.publicOutput, ...results] };
  assert.equal(requiresCompiledToolCustody(echo), true);
  const next = await beginCompiledToolCustody(options(publicToolStore, nativeContinuationStore, echo));
  assert.equal(compiledToolCustodyRestored(next), true);
  assert.deepEqual(inputItems(next.request).slice(-3), [
    custom,
    { type: 'function_call_output', callId: 'native-call-1', output: 'sunny' },
    { type: 'custom_tool_call_output', callId: 'native-custom-1', output: 'patched' },
  ]);

  const rewritten = finalized.publicOutput.map((item) => item.type === 'custom_tool_call' ? { ...item, input: '{"a": 2, "b": 1}\n' } : item);
  await assert.rejects(
    beginCompiledToolCustody(options(publicToolStore, nativeContinuationStore, { ...request, input: [...inputItems(request), ...rewritten, ...results] })),
    CompiledGroupError,
  );
});

for (const item of [
  { type: 'computer_call', call_id: 'call_placeholder' },
  { type: 'local_shell_call', call_id: 'call_placeholder' },
  { type: 'shell_call', call_id: 'call_placeholder' },
  { type: 'apply_patch_call', call_id: 'call_placeholder' },
  { type: 'tool_search_call', call_id: 'call_placeholder', execution: 'server' },
  { type: 'program', call_id: 'call_placeholder' },
]) {
  test(`custody refuses an opaque partial ${item.type} from a terminal Responses snapshot`, async () => {
    for (const status of ['completed', 'incomplete', 'failed', 'cancelled']) {
      const native = decodeResponsesResponse({
        id: 'response_placeholder', status,
        output: [{ id: 'item_placeholder', status: status === 'completed' ? 'completed' : 'in_progress', ...item,
          ...(status === 'completed' ? {
            pending_safety_checks: [], action: {}, environment: {}, operation: {},
            arguments: {}, code: '', fingerprint: 'placeholder',
          } : {}),
        }],
      }, { profile: OPENAI_RESPONSES_PROFILE, publicResponseIdFor: () => 'response_placeholder' });
      assert.equal(native.responses[0]?.output[0]?.type, status === 'completed' ? item.type : 'opaque');
      const custody = await beginCompiledToolCustody(options());
      try {
        await assert.rejects(custody.finalize({ result: native, servingReceipt: receipt }),
          (error: unknown) => error instanceof CompiledGroupError
            && error.message === 'compiled public group: public tool replay custody cannot project a non-function tool call');
      } finally {
        await custody.release();
      }
    }
  });
}

test('a serving receipt from another ModelGroup never finalizes custody', async () => {
  now = 25_800;
  const custody = await beginCompiledToolCustody(options());
  await lease(options().nativeContinuationStore, 'native-call-1');
  await assert.rejects(
    custody.finalize({ result: result(), servingReceipt: { ...receipt, serving: { ...receipt.serving, modelGroupId: 'test-other' } } }),
    (error: unknown) => error instanceof CompiledGroupError && /outside the addressed authority/u.test(error.message),
  );
});

test('a best-effort echo that custody cannot restore goes on as sent, for the codec to substitute and report', async () => {
  now = 25_600;
  const turn = await rewrittenAfterOneToolTurn(signatureGroup);
  const bestEffort = { ...turn.rewritten, fidelity: 'best_effort' } as const;
  const second = await beginCompiledToolCustody(options(turn.publicToolStore, turn.nativeContinuationStore, bestEffort, signatureGroup));
  assert.deepEqual(second.request.input, bestEffort.input);
  assert.equal(JSON.stringify(second.request.input).includes('call-signature=='), false);
  await second.release();
});

test('a strict echo that matches its record restores its signature and is never refused', async () => {
  now = 25_700;
  const turn = await rewrittenAfterOneToolTurn(signatureGroup);
  const second = await beginCompiledToolCustody(options(turn.publicToolStore, turn.nativeContinuationStore, { ...turn.matching, fidelity: 'strict' }, signatureGroup));
  assert.equal(JSON.stringify(second.request.input).includes('call-signature=='), true);
  assert.equal(second.ancestry.length, 1);
  await second.release();
});

test('the turn after an unrestored mismatch restores from its own record and never from the older one', async () => {
  now = 26_000;
  const publicToolStore = createInMemoryResponseContinuationStore({ now: () => now });
  const nativeContinuationStore = createInMemoryContinuationLeaseStore({ now: () => now });
  const first = await beginCompiledToolCustody(options(publicToolStore, nativeContinuationStore));
  await lease(nativeContinuationStore, 'native-call-1');
  const firstFinal = await first.finalize({ result: result(), servingReceipt: receipt });
  const id1 = firstFinal.publicTurn?.toolCalls[0]?.publicCallId;
  if (id1 === undefined) throw new Error('expected public tool call');
  const [, ...rest] = firstFinal.publicTurn!.visibleHistory;
  const second = await beginCompiledToolCustody(options(publicToolStore, nativeContinuationStore, {
    ...request,
    input: [
      { type: 'message', id: 'user-1', role: 'user', content: [{ type: 'input_text', text: 'Weather, rewritten?' }] },
      ...rest,
      { type: 'function_call_output', callId: id1, output: 'sunny' },
    ],
  }));
  assert.deepEqual(second.ancestry, []);
  await lease(nativeContinuationStore, 'native-call-2');
  const secondFinal = await second.finalize({ result: result('native-call-2'), servingReceipt: receipt });
  const id2 = secondFinal.publicTurn?.toolCalls[0]?.publicCallId;
  if (id2 === undefined) throw new Error('expected a second public tool call');
  const third = await beginCompiledToolCustody(options(publicToolStore, nativeContinuationStore, {
    ...request,
    input: [
      ...secondFinal.publicTurn!.visibleHistory,
      { type: 'function_call_output', callId: id2, output: 'still sunny' },
    ],
  }));
  const serialized = JSON.stringify(third.request.input);
  assert.equal(serialized.includes('native-call-2'), true, 'the latest turn restores its own native call');
  assert.equal(serialized.includes('native-call-1'), false, 'the older record never reaches the request');
  assert.equal(serialized.includes(id1), true, 'the older public handle stays plain history');
  assert.equal(third.requiredServingReceipt !== undefined, true);
  await third.release();
});

test('a history that drops an earlier restored turn goes on unrestored instead of failing', async () => {
  now = 27_000;
  const publicToolStore = createInMemoryResponseContinuationStore({ now: () => now });
  const nativeContinuationStore = createInMemoryContinuationLeaseStore({ now: () => now });
  const first = await beginCompiledToolCustody(options(publicToolStore, nativeContinuationStore));
  await lease(nativeContinuationStore, 'native-call-1');
  const firstFinal = await first.finalize({ result: result(), servingReceipt: receipt });
  const id1 = firstFinal.publicTurn?.toolCalls[0]?.publicCallId;
  if (id1 === undefined) throw new Error('expected public tool call');
  const second = await beginCompiledToolCustody(options(publicToolStore, nativeContinuationStore, {
    ...request,
    input: [...firstFinal.publicTurn!.visibleHistory, { type: 'function_call_output', callId: id1, output: 'sunny' }],
  }));
  assert.equal(second.ancestry.length, 1, 'turn 2 restores turn 1');
  await lease(nativeContinuationStore, 'native-call-2');
  const secondFinal = await second.finalize({ result: result('native-call-2'), servingReceipt: receipt });
  const id2 = secondFinal.publicTurn?.toolCalls[0]?.publicCallId;
  if (id2 === undefined) throw new Error('expected a second public tool call');
  // A partial compaction drops turn 1's call and result and keeps turn 2.
  const kept = secondFinal.publicTurn!.visibleHistory.filter((item) => !('callId' in item) || item.callId !== id1);
  const dropped: CanonicalResponseRequest = {
    ...request,
    input: [...kept, { type: 'function_call_output', callId: id2, output: 'still sunny' }],
  };
  const third = await beginCompiledToolCustody(options(publicToolStore, nativeContinuationStore, dropped));
  assert.deepEqual(third.request.input, dropped.input, 'the request goes on exactly as the caller sent it');
  const serialized = JSON.stringify(third.request.input);
  assert.equal(/native-call-[12]/u.test(serialized), false, 'no recorded native call ID reaches the request');
  assert.equal(serialized.includes('call-signature=='), false, 'no recorded signature reaches the request');
  assert.equal(third.requiredServingReceipt, undefined);
  assert.equal(compiledToolCustodyLossPoint(third), true);
  assert.deepEqual(third.ancestry, []);
  await third.release();
  // Compaction stays unpinned and needs no live native lease for the calls it rewrote.
  await nativeContinuationStore.consume({ ownerKey: options().ownerKey, publicModelGroup: options().continuationNamespace, keys: [{ type: 'tool_call', callId: 'native-call-1' }, { type: 'tool_call', callId: 'native-call-2' }] });
  const leaseless = await beginCompiledToolCustody(options(publicToolStore, nativeContinuationStore, dropped));
  assert.equal(leaseless.requiredServingReceipt, undefined);
  assert.equal(compiledToolCustodyLossPoint(leaseless), true);
  await leaseless.release();
});

test('a handle in the submitted chain that is unknown to its owner still fails closed', async () => {
  now = 28_000;
  const publicToolStore = createInMemoryResponseContinuationStore({ now: () => now });
  const nativeContinuationStore = createInMemoryContinuationLeaseStore({ now: () => now });
  const first = await beginCompiledToolCustody(options(publicToolStore, nativeContinuationStore));
  await lease(nativeContinuationStore, 'native-call-1');
  const firstFinal = await first.finalize({ result: result(), servingReceipt: receipt });
  const id1 = firstFinal.publicTurn?.toolCalls[0]?.publicCallId;
  if (id1 === undefined) throw new Error('expected public tool call');
  now += 10 * 60_000 * 60 * 24 * 30;
  await assert.rejects(
    beginCompiledToolCustody(options(publicToolStore, nativeContinuationStore, {
      ...request,
      input: [...firstFinal.publicTurn!.visibleHistory, { type: 'function_call_output', callId: id1, output: 'sunny' }],
    })),
    /unknown, expired, or not owned/u,
  );
});

test('an unknown handle earlier in a valid record\'s chain fails closed instead of going on unrestored', async () => {
  now = 29_000;
  const publicToolStore = createInMemoryResponseContinuationStore({ now: () => now });
  const nativeContinuationStore = createInMemoryContinuationLeaseStore({ now: () => now });
  const first = await beginCompiledToolCustody(options(publicToolStore, nativeContinuationStore));
  await lease(nativeContinuationStore, 'native-call-1');
  const firstFinal = await first.finalize({ result: result(), servingReceipt: receipt });
  const id1 = firstFinal.publicTurn?.toolCalls[0]?.publicCallId;
  if (id1 === undefined) throw new Error('expected public tool call');
  const second = await beginCompiledToolCustody(options(publicToolStore, nativeContinuationStore, {
    ...request,
    input: [...firstFinal.publicTurn!.visibleHistory, { type: 'function_call_output', callId: id1, output: 'sunny' }],
  }));
  await lease(nativeContinuationStore, 'native-call-2');
  const secondFinal = await second.finalize({ result: result('native-call-2'), servingReceipt: receipt });
  const id2 = secondFinal.publicTurn?.toolCalls[0]?.publicCallId;
  if (id2 === undefined) throw new Error('expected a second public tool call');
  // Turn 2's record is valid; the handle standing where turn 1's was names no record.
  const forged = 'tokedex_public_tool_00000000-0000-4000-8000-000000000000_0';
  const history = JSON.parse(JSON.stringify(secondFinal.publicTurn!.visibleHistory).replaceAll(id1, forged)) as InputItem[];
  await assert.rejects(
    beginCompiledToolCustody(options(publicToolStore, nativeContinuationStore, {
      ...request,
      input: [...history, { type: 'function_call_output', callId: id2, output: 'still sunny' }],
    })),
    /unknown, expired, or not owned/u,
  );
});

test('compiled tool custody rejects unadmitted contract tuples before reserving state', async () => {
  now = 30_000;
  const unadmitted = {
    ...group,
    group: {
      ...group.group,
      operations: [{ ...singleWireOperation(group.group), providerDialectId: 'openai.chat-completions' }],
    },
  } as CompiledPublicGroup;
  assert.equal(supportsCompiledToolCustody(unadmitted), false);
  await assert.rejects(
    () => beginCompiledToolCustody({ ...options(), group: unadmitted }),
    (error: unknown) => error instanceof Error && error.message.includes('outside the admitted continuation contract'),
  );
});

test('recognized malformed public replay state becomes a stable pre-credential request rejection', async () => {
  now = 35_000;
  const nativeContinuationStore = createInMemoryContinuationLeaseStore({ now: () => now });
  const recognized: CanonicalResponseRequest = {
    ...request,
    input: [
      ...inputItems(request),
      { type: 'message', id: 'assistant-public', assistantMessageId: 'public-assistant', role: 'assistant', content: [{ type: 'output_text', text: 'Checking.', annotations: [] }] },
      { type: 'function_call', id: 'public-call', assistantMessageId: 'public-assistant', callId: 'tokedex_public_tool_11111111-1111-4111-8111-111111111111_0', callIdSource: 'provider', name: 'weather', arguments: '{"city":"Paris"}' },
    ],
  };
  let reserveCalls = 0;
  await assert.rejects(
    () => beginCompiledToolCustody({
      ...options(undefined, nativeContinuationStore, recognized),
      publicToolStore: {
        async getPublicToolTurn() { throw new TypeError('untrusted stored detail'); },
        async reservePublicToolTurn() { reserveCalls += 1; throw new Error('should not reserve'); },
      },
    }),
    (error: unknown) => error instanceof CompiledGroupError
      && error.kind === 'Request'
      && error.message === 'compiled public group: public tool replay request is invalid',
  );
  assert.equal(reserveCalls, 0);
});

test('no-tool finalization releases its reservation and preserves the native result', async () => {
  now = 40_000;
  const transaction = await beginCompiledToolCustody(options());
  const noTools: ModelInvocationResult = {
    responses: [{ ...result().responses[0]!, output: [] }],
    coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
  };
  const finalized = await transaction.finalize({ result: noTools, servingReceipt: receipt });
  assert.equal(finalized.nativeResult, noTools);
  assert.deepEqual(finalized.publicOutput, []);
  assert.equal(finalized.publicTurn, undefined);
  await transaction.release();
});

test('a matching echo whose native lease is gone is refused as lost state, while a rewritten one goes on unpinned', async () => {
  for (const fidelity of ['strict', 'best_effort'] as const) {
    now = 36_000;
    const turn = await rewrittenAfterOneToolTurn(signatureGroup);
    await turn.nativeContinuationStore.consume({ ownerKey: options().ownerKey, publicModelGroup: options().continuationNamespace, keys: [{ type: 'tool_call', callId: 'native-call-1' }] });
    await assert.rejects(beginCompiledToolCustody(options(turn.publicToolStore, turn.nativeContinuationStore, { ...turn.matching, fidelity }, signatureGroup)),
      (error: unknown) => error instanceof CompiledGroupError && error.kind === 'UnsupportedRequest' && error.publicReason === 'continuation-state-unavailable', fidelity);
    const rewritten = beginCompiledToolCustody(options(turn.publicToolStore, turn.nativeContinuationStore, { ...turn.rewritten, fidelity }, signatureGroup));
    if (fidelity === 'strict') {
      await assert.rejects(rewritten, (error: unknown) => error instanceof CompiledFidelityRefusal && error.publicReason === 'replayed-tool-signature-requires-best-effort');
      continue;
    }
    const transaction = await rewritten;
    assert.equal(transaction.requiredServingReceipt, undefined);
    assert.equal(compiledToolCustodyLossPoint(transaction), true);
    await transaction.release();
  }
});

test('custody on one dialect refuses a serving receipt rooted on another, for the same group and model', async () => {
  const store = createInMemoryResponseContinuationStore({ now: () => now });
  const leases = createInMemoryContinuationLeaseStore({ now: () => now });
  const initial = decodeChatSdkRequest(decodeAnthropicRequest({
    model: 'gemini-3.5-flash', max_tokens: 128, messages: [{ role: 'user', content: 'Weather?' }],
  }).request).input;
  const custodyOptions = options(store, leases, { ...request, input: initial }, messagesGroup);
  assert.equal(messagesGroup.group.clientDialectId, 'anthropic.messages');
  assert.equal(receipt.root.clientDialectId, 'openai.chat-completions');

  const refused = await beginCompiledToolCustody(custodyOptions);
  await lease(leases, 'native-call-1', now + 500, custodyOptions.continuationNamespace);
  await assert.rejects(
    refused.finalize({ result: result(), servingReceipt: receipt }),
    /public tool replay serving receipt is outside the addressed authority/,
  );
});

test('custody refuses a tool turn too large to keep before reserving or dispatching, and only when a tool call could follow', async () => {
  now = 40_000;
  const tools = [{ type: 'function' as const, name: 'weather', parameters: { type: 'object' } }];
  const file = (data: string): InputItem => ({
    type: 'message', role: 'user',
    content: [{ type: 'input_file', source: { type: 'base64', mediaType: 'application/pdf', data }, filename: 'report.pdf' }],
  });
  const publicToolStore = createInMemoryResponseContinuationStore({ now: () => now });
  let reservations = 0;
  const countingStore = {
    getPublicToolTurn: publicToolStore.getPublicToolTurn.bind(publicToolStore),
    reservePublicToolTurn: (value: Parameters<typeof publicToolStore.reservePublicToolTurn>[0]) => {
      reservations += 1;
      return publicToolStore.reservePublicToolTurn(value);
    },
  };
  const nativeContinuationStore = createInMemoryContinuationLeaseStore({ now: () => now });
  const begin = (input: CanonicalResponseRequest) => beginCompiledToolCustody({ ...options(publicToolStore, nativeContinuationStore, input), publicToolStore: countingStore });
  const over = [...inputItems(request), file('A'.repeat(MAX_RESPONSE_CONTINUATION_RECORD_BYTES))];

  await assert.rejects(begin({ ...request, tools, input: over }), PublicToolTurnTooLargeError);
  assert.equal(reservations, 0);
  // Without a tool to call, no record follows, so nothing is refused.
  for (const input of [{ ...request, input: over }, { ...request, tools, toolChoice: 'none' as const, input: over }]) {
    await (await begin(input)).release();
  }
  // Both histories hold this file, but it is kept once.
  await (await begin({ ...request, tools, input: [...inputItems(request), file('A'.repeat(1_000_000))] })).release();
  assert.equal(reservations, 3);

  // A restored turn counts its recorded native history with the new tool result.
  const first = await begin({ ...request, tools });
  await lease(nativeContinuationStore, 'native-call-1');
  const firstFinal = await first.finalize({ result: result(), servingReceipt: receipt });
  const publicCallId = firstFinal.publicTurn!.toolCalls[0]!.publicCallId;
  const continued = (data: string): CanonicalResponseRequest => ({
    ...request, tools,
    input: [
      ...firstFinal.publicTurn!.visibleHistory,
      { type: 'function_call_output', callId: publicCallId, output: [{ type: 'input_file', source: { type: 'base64', mediaType: 'application/pdf', data }, filename: 'report.pdf' }] },
    ],
  });
  await assert.rejects(begin(continued('A'.repeat(MAX_RESPONSE_CONTINUATION_RECORD_BYTES))), PublicToolTurnTooLargeError);
  assert.equal(reservations, 4);
  const fitting = await begin(continued('A'.repeat(1_000_000)));
  assert.equal((fitting.request.input as readonly { readonly callId?: string }[]).some((item) => item.callId === 'native-call-1'), true);
  await fitting.release();
});
