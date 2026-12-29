import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  FidelityError, fidelityDecision, fidelityReport, providerEgressContext,
  type CanonicalResponseRequest, type InputItem, type ProviderReplayState,
} from '@tokedex/core/ir';
import { analyzeResponsesRequest } from './provider/analyze-request.js';
import { encodeResponsesRequest, gatewayResponsesRequestCodec } from './provider/encode-request.js';
import { OPENAI_RESPONSES_PROFILE } from './provider/profile.js';

type Result = Extract<InputItem, { readonly type: 'function_call_output' }>;
const POLICIES = ['strict', 'best_effort'] as const;
const under = (policy: (typeof POLICIES)[number]) => providerEgressContext(OPENAI_RESPONSES_PROFILE, 'https://provider.test/v1/responses', undefined, fidelityDecision(OPENAI_RESPONSES_PROFILE, fidelityReport([], policy), policy));
const context = under('strict');
const bestEffort = under('best_effort');
const user: InputItem = { type: 'message', role: 'user', content: 'Look it up.' };
const call: Extract<InputItem, { readonly type: 'function_call' }> = { type: 'function_call', assistantMessageId: 'a1', callId: 'call_1', callIdSource: 'provider', name: 'lookup', arguments: '{}' };
const ask = (...input: InputItem[]): CanonicalResponseRequest => ({ model: 'target', maxOutputTokens: 64, input });
const items = (body: unknown): readonly Record<string, unknown>[] => (body as { readonly input: readonly Record<string, unknown>[] }).input;

describe('a tool result that says the tool failed', () => {
  const failed = (output: Result['output'], isError: boolean | null = true): Result => ({ type: 'function_call_output', callId: 'call_1', output, isError });

  it.each<[Result['output'], unknown]>([
    ['not found', 'Error: not found'],
    ['', 'Error'],
    [[{ type: 'input_text', text: 'not found' }], [{ type: 'input_text', text: 'Error:' }, { type: 'input_text', text: 'not found' }]],
  ])('says so in its text on a Responses provider, case %#', (output, sent) => {
    assert.deepEqual(items(encodeResponsesRequest(ask(user, call, failed(output)), context))[2]!['output'], sent);
  });

  it('is reported once, at the first one, under both policies', () => {
    for (const policy of POLICIES) {
      const { fidelity, issues } = analyzeResponsesRequest(ask(user, call, failed('a'), { ...call, callId: 'call_2' }, { ...failed('b'), callId: 'call_2' }), undefined, policy);
      assert.equal(fidelity, 'lossless_transform');
      assert.deepEqual(issues.map((issue) => [issue.code, issue.path]), [['provider.openai.tool_error_flag_inlined', '$.input[2].isError']]);
    }
    const opening: CanonicalResponseRequest = { ...ask(user), instructions: [call, failed('a')] };
    assert.deepEqual(analyzeResponsesRequest(opening).issues.map((issue) => issue.path), ['$.instructions[1].isError']);
  });

  it('reaches another Tokedex gateway as it was said', () => {
    for (const flag of [true, false]) {
      const request = ask(user, call, failed('not found', flag));
      assert.partialDeepStrictEqual(items(gatewayResponsesRequestCodec.encode(request, context))[2]!, { output: 'not found', is_error: flag });
      assert.deepEqual(gatewayResponsesRequestCodec.analyze(request, OPENAI_RESPONSES_PROFILE).issues, []);
    }
  });

  it('adds nothing when the tool did not fail', () => {
    for (const flag of [false, null]) {
      assert.deepEqual(analyzeResponsesRequest(ask(user, call, failed('found', flag))).issues, []);
      assert.equal(items(encodeResponsesRequest(ask(user, call, failed('found', flag)), context))[2]!['output'], 'found');
    }
  });
});

describe('a signature another provider put on the history', () => {
  const providerState = [{ type: 'google.thought_signature', signature: 'b3BhcXVl', encoding: 'base64' }] as const satisfies readonly ProviderReplayState[];
  const signedCall: InputItem = { ...call, providerState };
  const signedText: InputItem = { type: 'message', role: 'assistant', assistantMessageId: 'a1', content: [{ type: 'output_text', text: 'Looking.', annotations: [], providerState }] };

  it('refuses a tool call by name under strict, and reaches another Tokedex gateway', () => {
    const report = analyzeResponsesRequest(ask(user, signedCall));
    assert.equal(report.fidelity, 'unsupported');
    assert.deepEqual(report.issues.map((issue) => [issue.path, issue.feature]), [['$.input[1].providerState', 'signed tool call']]);
    assert.throws(() => encodeResponsesRequest(ask(user, signedCall), context), FidelityError);
    for (const target of [context, bestEffort]) {
      assert.deepEqual(items(gatewayResponsesRequestCodec.encode(ask(user, signedCall), target))[1]!['extra_content'], { google: { thought_signature: 'b3BhcXVl' } });
    }
  });

  it('is left off a tool call under best effort, so the conversation can move, and reported once', () => {
    const request = ask(user, signedCall, { type: 'function_call_output', callId: 'call_1', output: 'found' }, { ...signedCall, callId: 'call_2' });
    const report = analyzeResponsesRequest(request, undefined, 'best_effort');
    assert.equal(report.fidelity, 'lossless_transform');
    assert.deepEqual(report.issues.map((issue) => [issue.code, issue.path]), [['provider.openai.tool_call_signature_omitted', '$.input[1].providerState']]);
    assert.match(report.issues[0]!.reason!, /2 signed tool calls are sent without it/u);
    assert.deepEqual(items(encodeResponsesRequest(request, bestEffort))[1], { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{}' });
  });

  it('is left off reasoning the same way, which another Tokedex gateway takes whole', () => {
    const reasoning: InputItem = { type: 'reasoning', assistantMessageId: 'a1', status: 'completed', summary: [{ type: 'summary_text', text: 'A thought.' }], content: [], providerState: [{ type: 'anthropic.thinking', signature: 'b3BhcXVl' }] };
    const request = ask(user, reasoning, user);
    const found = (policy: 'strict' | 'best_effort') => analyzeResponsesRequest(request, undefined, policy).issues.map((issue) => [issue.code, issue.path, issue.fidelity]);
    assert.deepEqual(found('best_effort'), [['provider.openai.reasoning_signature_omitted', '$.input[1].providerState', 'lossless_transform']]);
    assert.deepEqual(found('strict'), [[undefined, '$.input[1].providerState', 'unsupported']]);
    assert.partialDeepStrictEqual(items(encodeResponsesRequest(request, bestEffort))[1]!, { type: 'reasoning', summary: [{ type: 'summary_text', text: 'A thought.' }] });
    assert.deepEqual(gatewayResponsesRequestCodec.analyze(request, OPENAI_RESPONSES_PROFILE).issues, []);
  });

  it('is reported once when it is left off the text it was on', () => {
    for (const policy of POLICIES) {
      const report = analyzeResponsesRequest(ask(user, signedText, user, signedText), undefined, policy);
      assert.equal(report.fidelity, 'lossless_transform');
      assert.deepEqual(report.issues.map((issue) => [issue.code, issue.path]), [['provider.openai.text_signature_omitted', '$.input[1].content[0].providerState']]);
    }
    assert.ok(!JSON.stringify(encodeResponsesRequest(ask(user, signedText), context)).includes('b3BhcXVl'));
  });
});
