import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { CanonicalResponseRequest, FidelityPolicy, ProviderRequestAnalysis } from '@tokedex/core/ir';
import { analyzeGeminiRequest } from '../google/provider/analyze-request.js';
import { analyzeOpenAiChatRequest } from '../openai-chat/provider/analyze-request.js';
import { analyzeResponsesRequest } from '../responses/provider/analyze-request.js';

const TARGETS: readonly [string, string, (request: CanonicalResponseRequest, policy: FidelityPolicy) => ProviderRequestAnalysis][] = [
  ['OpenAI Chat', 'openai', (request, policy) => analyzeOpenAiChatRequest(request, undefined, policy)],
  ['OpenAI Responses', 'openai', (request, policy) => analyzeResponsesRequest(request, undefined, policy)],
  ['Gemini', 'google', (request, policy) => analyzeGeminiRequest(request, undefined, policy)],
];

function request(anthropic: NonNullable<CanonicalResponseRequest['providerOptions']>['anthropic']): CanonicalResponseRequest {
  return { model: 'target', input: 'Hi', providerOptions: { anthropic } } as CanonicalResponseRequest;
}

for (const [name, provider, analyze] of TARGETS) {
  test(`${name}: best effort drops Anthropic betas and reports the drop`, () => {
    const report = analyze(request({ betas: ['interleaved-thinking-2025-05-14'] }), 'best_effort');
    assert.notEqual(report.fidelity, 'unsupported', JSON.stringify(report.issues));
    assert.deepEqual(
      report.degradations.map((entry) => [entry.code, entry.path]),
      [[`provider.degradation.${provider}.public_beta_omitted`, '$.providerOptions.anthropic.betas']],
    );
  });

  test(`${name}: strict refuses Anthropic betas`, () => {
    const report = analyze(request({ betas: ['interleaved-thinking-2025-05-14'] }), 'strict');
    assert.equal(report.fidelity, 'unsupported');
    assert.deepEqual(report.degradations, []);
  });

}
