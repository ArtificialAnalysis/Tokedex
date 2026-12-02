import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  fidelityDecision,
  fidelityReport,
  providerEgressContext,
  type CanonicalResponseRequest,
  type FidelityPolicy,
  type ProviderRequestAnalysis,
  type JsonObject,
} from '@tokedex/core/ir';
import { analyzeGeminiRequest, encodeGeminiRequest, GEMINI_PROFILE } from '../google/canonical.js';
import { analyzeOpenAiChatRequest, encodeOpenAiChatRequest, OPENAI_CHAT_PROFILE } from '../openai-chat/provider-canonical.js';
import { analyzeResponsesRequest, encodeResponsesRequest, OPENAI_RESPONSES_PROFILE } from '../responses/canonical.js';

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
  ['a tool definition', { model: 'target', input: 'Hi', tools: [{ type: 'function', name: 'run', parameters: { type: 'object' }, promptCacheBreakpoint: BREAKPOINT }] }],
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
  // Only Responses carries namespace declarations; the other targets refuse
  // the declaration itself before its cache policy matters.
  for (const [placement, request] of name === 'OpenAI Responses' ? [...PLACEMENTS, ...NESTED_PLACEMENTS] : PLACEMENTS) {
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
