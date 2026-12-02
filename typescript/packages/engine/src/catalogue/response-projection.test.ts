import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { FidelityDecision, ModelInvocationResult, OutputItem } from '@tokedex/core/ir';
import { mergeResponseProjectionReport, projectResponseOutput } from './response-projection.js';

const signaturePolicy = [{
  kind: 'anthropic-thinking-signature', providerDialectId: 'anthropic.messages',
  reportCarrierId: 'fidelity-report-header-and-terminal-metadata',
}] satisfies Parameters<typeof projectResponseOutput>[1];

function result(item: OutputItem): ModelInvocationResult {
  return {
    responses: [{ id: 'response', object: 'response', provider: 'fixture', model: 'fixture', createdAt: 1, status: 'completed', output: [item] }],
    coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
  };
}

test('actual thinking signature omission preserves visible reasoning, summary, and the untouched native result', () => {
  const native = result({
    type: 'reasoning', id: 'thinking', assistantMessageId: 'assistant', content: [{ type: 'reasoning_text', text: 'Visible thought.' }],
    summary: [{ type: 'summary_text', text: 'Visible summary.' }],
    providerState: [{ type: 'anthropic.thinking', signature: 'synthetic-signature' }],
  });
  const original = structuredClone(native);
  const view = projectResponseOutput(native, signaturePolicy);
  const { providerState: _state, ...visible } = native.responses[0]!.output[0]!;
  assert.deepEqual(view.publicResult.responses[0]!.output, [visible]);
  assert.deepEqual(native, original);
  assert.deepEqual(view.degradations.map(({ code, path }) => ({ code, path })), [
    { code: 'provider.degradation.anthropic.thinking_signature_omitted', path: '$.reasoning' },
  ]);
  const admitted: FidelityDecision = { policy: 'strict', providerProfileId: 'fixture', fidelity: 'native', degradations: [] };
  const report = mergeResponseProjectionReport(admitted, [...view.degradations, ...view.degradations]);
  assert.equal(report.policy, 'strict');
  assert.equal(report.fidelity, 'lossy_transform');
  assert.equal(report.degradations.length, 1);
  assert.deepEqual(admitted.degradations, []);
});

test('thinking signature omission has no false positives or permission over foreign replay state', () => {
  const items: OutputItem[] = [
    { type: 'reasoning', id: 'unsigned', assistantMessageId: 'assistant', content: [{ type: 'reasoning_text', text: 'Thought.' }], summary: [] },
    { type: 'reasoning', id: 'empty', assistantMessageId: 'assistant', content: [], summary: [], providerState: [{ type: 'anthropic.thinking', signature: '' }] },
    { type: 'reasoning', id: 'foreign', assistantMessageId: 'assistant', content: [], summary: [], providerState: [{ type: 'openai.reasoning', itemId: 'foreign', encryptedContent: 'synthetic-ciphertext' }] },
    { type: 'reasoning', id: 'redacted', assistantMessageId: 'assistant', content: [], summary: [], providerState: [{ type: 'anthropic.redacted_thinking', data: 'synthetic-redacted' }] },
  ];
  for (const item of items) {
    const native = result(item);
    assert.deepEqual(projectResponseOutput(native, signaturePolicy).degradations, []);
    assert.deepEqual(projectResponseOutput(native, []).publicResult, native);
    if (item.id !== 'empty') assert.deepEqual(projectResponseOutput(native, signaturePolicy).publicResult, native);
  }
});
