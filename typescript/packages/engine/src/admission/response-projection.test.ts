import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { FidelityDecision, ModelInvocationResult, OutputItem } from '@tokedex/core/ir';
import { mergeResponseProjectionReport, projectResponseEvent, projectResponseOutput } from './response-projection.js';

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

test('redacted thinking omission is best effort only, reported once, and leaves carried or unpermitted state alone', () => {
  const redactedPolicy = [{
    kind: 'anthropic-redacted-thinking', providerDialectId: 'anthropic.messages',
    reportCarrierId: 'fidelity-report-header-and-terminal-metadata',
  }] satisfies Parameters<typeof projectResponseOutput>[1];
  const native = result({
    type: 'reasoning', id: 'redacted', assistantMessageId: 'assistant', content: [], summary: [],
    providerState: [{ type: 'anthropic.redacted_thinking', data: 'synthetic-redacted' }],
  });
  const original = structuredClone(native);
  const view = projectResponseOutput(native, redactedPolicy, undefined, 'best_effort');
  const { providerState: _state, ...visible } = native.responses[0]!.output[0]!;
  assert.deepEqual(view.publicResult.responses[0]!.output, [visible]);
  assert.deepEqual(native, original);
  assert.deepEqual(view.degradations.map(({ code, path }) => ({ code, path })), [
    { code: 'provider.degradation.anthropic.redacted_thinking_omitted', path: '$.reasoning' },
  ]);
  // Strict keeps the state, so the Chat encoder refuses it; the signature policy alone grants nothing.
  assert.deepEqual(projectResponseOutput(native, redactedPolicy, undefined, 'strict'), { publicResult: native, degradations: [] });
  assert.deepEqual(projectResponseOutput(native, signaturePolicy, undefined, 'best_effort'), { publicResult: native, degradations: [] });
  // A Group whose bindings carry redacted state hands it to the client instead.
  const carrier = { origin: { provider: 'fixture', continuationDomain: 'fixture', model: 'fixture' }, capabilities: new Set(['reasoning.redacted-state']) };
  const carried = projectResponseOutput(native, [...signaturePolicy, ...redactedPolicy], carrier, 'best_effort');
  assert.deepEqual(carried.degradations, []);
  assert.deepEqual(carried.publicResult.responses[0]!.output[0]!.providerState, [{ type: 'anthropic.redacted_thinking', data: 'synthetic-redacted' }]);
});

const orderPolicy = [...signaturePolicy, {
  kind: 'chat-block-order', providerDialectId: 'anthropic.messages',
  reportCarrierId: 'fidelity-report-header-and-terminal-metadata',
}] satisfies Parameters<typeof projectResponseOutput>[1];
const said = (id: string): OutputItem => ({ type: 'message', id, assistantMessageId: 'assistant', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: id, annotations: [] }] });
const thought = (id: string, state: Partial<Extract<OutputItem, { type: 'reasoning' }>> = {}): OutputItem => ({ type: 'reasoning', id, assistantMessageId: 'assistant', content: [{ type: 'reasoning_text', text: id }], summary: [], ...state });
const called = (id: string): OutputItem => ({ type: 'function_call', id, assistantMessageId: 'assistant', callId: id, callIdSource: 'provider', name: 'lookup', arguments: '{}', status: 'completed' });
const searched: OutputItem = { type: 'web_search_call', id: 'search', assistantMessageId: 'assistant', status: 'completed', action: { type: 'search', query: 'x' } };
const reply = (...output: OutputItem[]): ModelInvocationResult => {
  const base = result(output[0]!);
  return { ...base, responses: [{ ...base.responses[0]!, output }] };
};
const ids = (view: ReturnType<typeof projectResponseOutput>) => view.publicResult.responses[0]!.output.map((item) => item.id);
const codes = (view: { degradations: readonly { code: string }[] }) => view.degradations.map((entry) => entry.code);

test('a buffered reply is grouped into Chat’s places under best effort, reported once, with the native result untouched', () => {
  const cases: [OutputItem[], string[]][] = [
    [[called('call'), said('text')], ['text', 'call']],
    [[said('one'), called('call'), said('two')], ['one', 'two', 'call']],
    [[thought('first'), called('one'), thought('second'), called('two')], ['first', 'second', 'one', 'two']],
    [[said('text'), thought('late'), searched, called('call')], ['late', 'search', 'text', 'call']],
  ];
  for (const [output, expected] of cases) {
    const native = reply(...output);
    const original = structuredClone(native);
    const view = projectResponseOutput(native, orderPolicy, undefined, 'best_effort');
    assert.deepEqual(ids(view), expected);
    assert.deepEqual(codes(view), ['provider.degradation.chat.block_order_changed']);
    assert.deepEqual(native, original);
    // Strict, and a contract without the rule, leave the order for the Chat encoder to refuse.
    assert.deepEqual(projectResponseOutput(native, orderPolicy, undefined, 'strict').publicResult, native);
    assert.deepEqual(projectResponseOutput(native, signaturePolicy, undefined, 'best_effort').publicResult, native);
  }
});

test('a reply already in Chat’s order, and a stream’s snapshot, are left alone', () => {
  for (const output of [[thought('t'), said('a'), said('b'), called('c'), called('d')], [said('a'), searched, called('c')]]) {
    const native = reply(...output);
    assert.deepEqual(projectResponseOutput(native, orderPolicy, undefined, 'best_effort'), { publicResult: native, degradations: [] });
  }
  const response = reply(called('call'), said('text')).responses[0]!;
  const event = { event: { type: 'response.completed', sequenceNumber: 1, responseId: response.id, response } } as unknown as Parameters<typeof projectResponseEvent>[0];
  assert.deepEqual(projectResponseEvent(event, orderPolicy, undefined, 'best_effort'), { publicEvent: event, degradations: [] });
});

test('reasoning that keeps its state is never moved, and an unknown item stops the change', () => {
  const signature = { providerState: [{ type: 'anthropic.thinking' as const, signature: 'synthetic-signature' }] as const };
  const signed = reply(said('text'), thought('late', signature), called('call'));
  // The signature is left out and reported first, so nothing is left that must return in place.
  const omitted = projectResponseOutput(signed, orderPolicy, undefined, 'best_effort');
  assert.deepEqual(ids(omitted), ['late', 'text', 'call']);
  assert.deepEqual(codes(omitted), ['provider.degradation.anthropic.thinking_signature_omitted', 'provider.degradation.chat.block_order_changed']);
  const carrier = { origin: { provider: 'fixture', continuationDomain: 'fixture', model: 'fixture' }, capabilities: new Set(['reasoning.signed-state']) };
  const kept: [ModelInvocationResult, typeof carrier | undefined, string[]?][] = [
    [signed, carrier],
    [reply(said('text'), thought('late', { providerState: [{ type: 'minimax.thinking', signature: 'synthetic-signature' }] })), undefined, ['provider.degradation.anthropic.thinking_signature_omitted']],
    [reply(said('text'), thought('late', { providerState: [{ type: 'anthropic.redacted_thinking', data: 'synthetic-redacted' }] })), undefined],
    [reply(said('text'), thought('late', { encryptedContent: 'synthetic-ciphertext' })), undefined],
    [reply(called('call'), said('text'), { type: 'compaction', id: 'other' } as unknown as OutputItem), undefined],
  ];
  for (const [native, holder, reported = []] of kept) {
    const view = projectResponseOutput(native, orderPolicy, holder, 'best_effort');
    assert.deepEqual(ids(view), native.responses[0]!.output.map((item) => item.id));
    assert.deepEqual(codes(view), reported);
  }
  // State that stays first keeps its place while a later text moves ahead of a call.
  assert.deepEqual(ids(projectResponseOutput(reply(thought('first', signature), called('call'), said('text')), orderPolicy, carrier, 'best_effort')), ['first', 'text', 'call']);
});
