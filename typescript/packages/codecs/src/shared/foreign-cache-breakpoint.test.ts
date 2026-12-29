import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  fidelityDecision,
  fidelityReport,
  providerEgressContext,
  type CanonicalResponseRequest,
  type FidelityPolicy,
  type ProviderRequestAnalysis,
  type InputItem,
  type JsonObject,
} from '@tokedex/core/ir';
import { itemsWithoutCacheBreakpoints } from './foreign-cache-breakpoint.js';
import { analyzeGeminiRequest } from '../google/provider/analyze-request.js';
import { encodeGeminiRequest } from '../google/provider/encode-request.js';
import { GEMINI_PROFILE } from '../google/provider/profile.js';
import { analyzeOpenAiChatRequest } from '../openai-chat/provider/analyze-request.js';
import { encodeOpenAiChatRequest } from '../openai-chat/provider/encode-request.js';
import { OPENAI_CHAT_PROFILE } from '../openai-chat/provider/profile.js';
import { analyzeResponsesRequest } from '../responses/provider/analyze-request.js';
import { encodeResponsesRequest } from '../responses/provider/encode-request.js';
import { OPENAI_RESPONSES_PROFILE } from '../responses/provider/profile.js';

const BREAKPOINT = { type: 'prompt_cache_breakpoint', ttl: '1h' } as const;

const TARGETS: readonly [
  string,
  string,
  (request: CanonicalResponseRequest, policy: FidelityPolicy) => ProviderRequestAnalysis,
  (request: CanonicalResponseRequest) => unknown,
][] = [
  ['OpenAI Chat', 'openai', (request, policy) => analyzeOpenAiChatRequest(request, undefined, policy), (request) => encodeOpenAiChatRequest(request, egress(OPENAI_CHAT_PROFILE))],
  ['OpenAI Responses', 'openai', (request, policy) => analyzeResponsesRequest(request, undefined, policy), (request) => encodeResponsesRequest(request, egress(OPENAI_RESPONSES_PROFILE))],
  ['Gemini', 'google', (request, policy) => analyzeGeminiRequest(request, undefined, policy), (request) => encodeGeminiRequest(request, egress(GEMINI_PROFILE))],
];

function egress(profile: Parameters<typeof providerEgressContext>[0]) {
  const decision = fidelityDecision(profile, fidelityReport([], 'best_effort'), 'best_effort');
  return providerEgressContext(profile, 'https://provider.test/v1', undefined, decision, 1024);
}

// Each place a caller can put a breakpoint, alone.
const PLACEMENTS: readonly [string, CanonicalResponseRequest][] = [
  ['an instruction part', { model: 'target', input: [
    { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'Stable', promptCacheBreakpoint: BREAKPOINT }] },
    { type: 'message', role: 'user', content: 'Hi' },
  ] }],
  ['a user part', { model: 'target', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hi', promptCacheBreakpoint: BREAKPOINT }] }] }],
  ['a tool result', { model: 'target', input: [
    { type: 'message', role: 'user', content: 'Run it' },
    { type: 'function_call', assistantMessageId: 'msg_1', callId: 'call_1', callIdSource: 'provider', name: 'run', arguments: '{}' },
    { type: 'function_call_output', callId: 'call_1', output: 'done', promptCacheBreakpoint: BREAKPOINT },
  ] }],
  ['an assistant text', { model: 'target', input: [
    { type: 'message', role: 'user', content: 'Hi' },
    { type: 'message', role: 'assistant', assistantMessageId: 'msg_1', content: [{ type: 'output_text', text: 'Hello', annotations: [], promptCacheBreakpoint: BREAKPOINT }] },
    { type: 'message', role: 'user', content: 'Bye' },
  ] }],
  ['a tool call', { model: 'target', input: [
    { type: 'message', role: 'user', content: 'Run it' },
    { type: 'function_call', assistantMessageId: 'msg_1', callId: 'call_1', callIdSource: 'provider', name: 'run', arguments: '{}', promptCacheBreakpoint: BREAKPOINT },
    { type: 'function_call_output', callId: 'call_1', output: 'done' },
  ] }],
  ['a tool definition', { model: 'target', input: 'Hi', tools: [{ type: 'function', name: 'run', parameters: { type: 'object' }, promptCacheBreakpoint: BREAKPOINT }] }],
];

const CUSTOM_PLACEMENTS: readonly [string, CanonicalResponseRequest][] = [
  ['a custom tool definition', { model: 'target', input: 'Hi', tools: [{ type: 'custom', name: 'patch', promptCacheBreakpoint: BREAKPOINT }] }],
  ['a custom tool call and its result', { model: 'target', input: [
    { type: 'message', role: 'user', content: 'Run it' },
    { type: 'custom_tool_call', assistantMessageId: 'msg_1', callId: 'call_1', callIdSource: 'provider', name: 'patch', input: 'edit', promptCacheBreakpoint: BREAKPOINT },
    { type: 'custom_tool_call_output', callId: 'call_1', output: 'done', promptCacheBreakpoint: BREAKPOINT },
  ] }],
];

const NESTED_PLACEMENTS: readonly [string, CanonicalResponseRequest][] = [
  ['a namespace member', { model: 'target', input: 'Hi', tools: [{ type: 'namespace', config: { name: 'helpers', tools: [{ type: 'function', name: 'run', parameters: { type: 'object' }, promptCacheBreakpoint: BREAKPOINT }] } }] }],
  ['a replayed namespace member', { model: 'target', input: [{ type: 'additional_tools', id: 'tools_1', role: 'user', tools: [{ type: 'namespace', config: { name: 'helpers', tools: [{ type: 'function', name: 'run', parameters: { type: 'object' }, promptCacheBreakpoint: BREAKPOINT }] } }] }] }],
  ['a namespace function at the encoder depth boundary', nestedNamespaceRequest(8, true)],
];

function nestedNamespaceRequest(depth: number, marker: boolean): CanonicalResponseRequest {
  let nested: JsonObject = { type: 'function', name: 'run', parameters: { type: 'object' }, ...(marker ? { promptCacheBreakpoint: BREAKPOINT } : {}) };
  for (let level = 1; level < depth; level++) nested = { type: 'namespace', config: { name: `level_${level}`, tools: [nested] } };
  return { model: 'target', input: 'Hi', tools: [{ type: 'namespace', config: { name: 'outer', tools: [nested] } }] };
}

test('Responses preserves unmarked namespace order at its depth boundary and refuses deeper declarations', () => {
  let expected: JsonObject = { type: 'function', name: 'run', parameters: { type: 'object' } };
  for (let level = 1; level < 8; level++) expected = { type: 'namespace', name: `level_${level}`, tools: [expected] };
  const wire = encodeResponsesRequest(nestedNamespaceRequest(8, false), egress(OPENAI_RESPONSES_PROFILE));
  assert.deepEqual(wire.tools, [{ type: 'namespace', name: 'outer', tools: [expected] }]);
  assert.throws(() => encodeResponsesRequest(nestedNamespaceRequest(9, false), egress(OPENAI_RESPONSES_PROFILE)), /depth limit/u);
});

for (const [name, provider, analyze, encode] of TARGETS) {
  // Only Responses carries custom tools and namespace declarations without a
  // reviewed fact; the other targets refuse the declaration itself before its
  // cache policy matters.
  for (const [placement, request] of name === 'OpenAI Responses' ? [...PLACEMENTS, ...CUSTOM_PLACEMENTS, ...NESTED_PLACEMENTS] : PLACEMENTS) {
    test(`${name}: best effort drops a breakpoint on ${placement} and reports the drop`, () => {
      const report = analyze(request, 'best_effort');
      assert.notEqual(report.fidelity, 'unsupported', JSON.stringify(report.issues));
      // A replayed Gemini call also reports its substituted signature; only the
      // breakpoint drop is under test.
      assert.deepEqual(
        report.degradations.filter((entry) => entry.path === '$.promptCacheBreakpoint').map((entry) => entry.code),
        [`provider.degradation.${provider}.cache_control_omitted`],
      );
      const wire = JSON.stringify(encode(request));
      assert.equal(/cache|breakpoint/i.test(wire), false, wire);
    });

    test(`${name}: strict refuses a breakpoint on ${placement}`, () => {
      const report = analyze(request, 'strict');
      assert.equal(report.fidelity, 'unsupported');
      assert.deepEqual(report.degradations, []);
    });
  }

}

test('items without their breakpoints are the items the caller would have sent with none', () => {
  const mark = { promptCacheBreakpoint: BREAKPOINT };
  const history = (marked: boolean): readonly InputItem[] => {
    const own = marked ? mark : {};
    const text = (type: 'input_text', ...parts: readonly string[]) => marked ? parts.map((part, index) => ({ type, text: part, ...(index === 0 ? mark : {}) })) : parts.join('');
    return [
      { type: 'message', role: 'system', content: text('input_text', 'Be ', 'brief.') },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Run ', ...own }, { type: 'input_text', text: 'it.' }] },
      { type: 'message', role: 'assistant', assistantMessageId: 'msg_1', content: marked
        ? [{ type: 'output_text', text: 'One ', annotations: [], ...mark }, { type: 'output_text', text: 'moment.', annotations: [] }]
        : [{ type: 'output_text', text: 'One moment.', annotations: [] }] },
      { type: 'function_call', assistantMessageId: 'msg_1', callId: 'call_1', callIdSource: 'provider', name: 'run', arguments: '{"promptCacheBreakpoint":1}', ...own },
      { type: 'function_call_output', callId: 'call_1', output: text('input_text', 'do', 'ne'), ...own },
    ];
  };
  assert.deepEqual(itemsWithoutCacheBreakpoints(history(true)), history(false));
  const plain = history(false);
  assert.equal(itemsWithoutCacheBreakpoints(plain), plain);
});
