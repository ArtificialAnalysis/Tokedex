import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { CanonicalResponseRequest, ContinuationLookupReference, InputItem } from '@tokedex/core/ir';
import { unleasedToolResultsAdmissible } from './unleased-tool-results.js';

const call: InputItem = { type: 'function_call', assistantMessageId: 'assistant', callId: 'caller-call', callIdSource: 'provider', name: 'lookup', arguments: '{}' };
const result: InputItem = { type: 'function_call_output', callId: 'caller-call', output: 'result' };
const request: CanonicalResponseRequest = { model: 'model', input: [call, result] };
const references: readonly ContinuationLookupReference[] = [{ key: { type: 'tool_call', callId: 'caller-call' }, path: '$.input[1]' }];

/** `sent` of them read the state an item holds; every one by default. */
const credentials = (count: number, sent = count) => ({ count, sent: () => sent });

function withItems(...items: InputItem[]): CanonicalResponseRequest {
  return { ...request, input: [...items, call, result] };
}

describe('unleased tool result admission', () => {

  it('refuses custody handles and unresolved item references even on one deployment', () => {
    const custody = 'tokedex_public_tool_missing';
    assert.equal(unleasedToolResultsAdmissible(request, [{ key: { type: 'tool_call', callId: custody }, path: '$.input[1]' }], [], credentials(1), true), false);
    assert.equal(unleasedToolResultsAdmissible({ ...request, input: [{ ...call, callId: custody }, result] }, references, [], credentials(1), true), false);
    assert.equal(unleasedToolResultsAdmissible(withItems({ type: 'item_reference', id: 'provider-item' }), references, [], credentials(1), true), false);
  });

  it('treats a custody handle as an opaque call id where custody holds no lease', () => {
    const custody = 'tokedex_public_tool_00000000-0000-4000-8000-000000000000_0';
    const handled: CanonicalResponseRequest = { ...request, input: [{ ...call, callId: custody }, { ...result, callId: custody }] };
    const handleReferences = [{ key: { type: 'tool_call' as const, callId: custody }, path: '$.input[1]' }];
    assert.equal(unleasedToolResultsAdmissible(handled, handleReferences, [], credentials(1), false), true);
    assert.equal(unleasedToolResultsAdmissible(handled, handleReferences, [], credentials(2), false), true);
    assert.equal(unleasedToolResultsAdmissible(handled, handleReferences, [], credentials(1), true), false);
  });

  it('admits client-held state only when one credential at most would be sent it', () => {
    const state = { type: 'google.thought_signature', signature: 'fixture-signature', encoding: 'base64' } as const;
    const carriers: readonly InputItem[] = [
      { ...call, providerState: [state] },
      { type: 'reasoning', assistantMessageId: 'assistant', content: [], summary: [], encryptedContent: 'encrypted' },
      { type: 'reasoning', assistantMessageId: 'assistant', content: [], summary: [], providerState: [{ type: 'anthropic.thinking', signature: 'fixture-signature' }] },
      { type: 'reasoning', assistantMessageId: 'assistant', content: [], summary: [], providerState: [{ type: 'xai.reasoning', encryptedContent: 'encrypted' }] },
      { type: 'message', role: 'assistant', assistantMessageId: 'assistant', content: [{ type: 'output_text', text: 'fixture', annotations: [], providerState: [state] }] },
      { type: 'message', role: 'assistant', assistantMessageId: 'assistant', content: [{ type: 'output_audio', data: 'fixture', format: 'wav', providerState: [{ type: 'openai.audio', audioId: 'audio-fixture' }] }] },
      { type: 'reasoning', assistantMessageId: 'assistant', content: [{ type: 'reasoning_text', text: 'fixture', providerState: [state] }], summary: [] },
      { type: 'compaction', assistantMessageId: 'assistant', encryptedContent: 'encrypted' },
      { type: 'context_compaction', assistantMessageId: 'assistant', encryptedContent: 'encrypted' },
    ];
    for (const carrier of carriers) {
      assert.equal(unleasedToolResultsAdmissible(withItems(carrier), references, [], credentials(1), true), true, carrier.type);
      assert.equal(unleasedToolResultsAdmissible(withItems(carrier), references, [], credentials(2), true), false, carrier.type);
      for (const sent of [0, 1]) assert.equal(unleasedToolResultsAdmissible(withItems(carrier), references, [], credentials(3, sent), true), true, carrier.type);
    }
  });

});
