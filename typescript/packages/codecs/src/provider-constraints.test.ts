import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { fidelityDecision, fidelityReport, providerEgressContext, type CanonicalResponseRequest, type ProviderProfile } from '@tokedex/core/ir';
import { ANTHROPIC_MESSAGES_PROFILE } from './anthropic/provider/profile.js';
import { analyzeAnthropicRequest as analyzeAnthropicRequestCanonical } from './anthropic/provider/analyze-request.js';
import { encodeAnthropicRequest as encodeAnthropicRequestCanonical } from './anthropic/provider/encode-request.js';
import { messagesWireForModel } from './anthropic/messages-wire.fixtures.js';

function analyzeAnthropicRequest(request: CanonicalResponseRequest, profile: ProviderProfile) {
  return analyzeAnthropicRequestCanonical(request, profile, 'strict', messagesWireForModel(request.model));
}
const encodeAnthropicRequest = (request: CanonicalResponseRequest, profile: ProviderProfile = ANTHROPIC_MESSAGES_PROFILE) =>
  encodeAnthropicRequestCanonical(
    request,
    providerEgressContext(profile, 'https://provider.test/v1/messages', undefined, fidelityDecision(profile, fidelityReport()), 128_000),
    messagesWireForModel(request.model),
  );

const TOOL = {
  type: 'function' as const,
  name: 'lookup',
  description: 'Look something up',
  parameters: { type: 'object' },
};

function request(overrides: Partial<CanonicalResponseRequest> = {}): CanonicalResponseRequest {
  return {
    model: 'claude-sonnet-5',
    input: 'hello',
    tools: [TOOL],
    reasoning: { mode: 'manual', budgetTokens: 2048 },
    ...overrides,
  };
}

function constraintIssue(analysis: ReturnType<typeof analyzeAnthropicRequest>) {
  return analysis.issues.find((issue) => issue.code?.startsWith('provider.constraint.'));
}

describe('Anthropic provider-profile request constraints', () => {
  it('rejects manual thinking with canonical required, Anthropic any, and a named forced tool', () => {
    const cases: readonly CanonicalResponseRequest[] = [
      request({ toolChoice: 'required' }),
      request({ extensions: { 'anthropic.messages': { tool_choice: { type: 'any' } } } }),
      request({ toolChoice: { type: 'function', name: 'lookup' } }),
    ];

    for (const value of cases) {
      const analysis = analyzeAnthropicRequest(value, ANTHROPIC_MESSAGES_PROFILE);
      assert.equal(analysis.fidelity, 'unsupported');
      assert.equal(analysis.features.has('reasoning.manual'), true);
      assert.equal(
        analysis.features.has('tool_choice.required') || analysis.features.has('tool_choice.named'),
        true,
      );
      assert.deepEqual(constraintIssue(analysis), {
        code: 'provider.constraint.anthropic.manual_thinking_forced_tool_choice',
        path: '$.toolChoice',
        relatedPaths: ['$.reasoning'],
        feature: 'manual thinking with forced tool choice',
        fidelity: 'unsupported',
        reason: 'This Anthropic profile accepts manual thinking only with auto or none tool choice.',
        providerProfileId: 'anthropic:messages',
      });
    }
  });

  it('preserves manual thinking with auto/none and adaptive thinking with forced choices', () => {
    for (const toolChoice of ['auto', 'none'] as const) {
      const analysis = analyzeAnthropicRequest(request({ toolChoice }), ANTHROPIC_MESSAGES_PROFILE);
      assert.equal(analysis.fidelity, 'native');
      assert.equal(analysis.features.has(`tool_choice.${toolChoice}`), true);
      assert.deepEqual(encodeAnthropicRequest(request({ toolChoice }))['thinking'], {
        type: 'enabled',
        budget_tokens: 2048,
      });
    }

    for (const toolChoice of ['required', { type: 'function' as const, name: 'lookup' }] as const) {
      const adaptive = request({ reasoning: { mode: 'adaptive', effort: 'high' }, toolChoice });
      const analysis = analyzeAnthropicRequest(adaptive, ANTHROPIC_MESSAGES_PROFILE);
      assert.notEqual(analysis.fidelity, 'unsupported');
      assert.equal(analysis.features.has('reasoning.adaptive'), true);
      const wire = encodeAnthropicRequest(adaptive);
      assert.deepEqual(wire['thinking'], { type: 'adaptive' });
      assert.deepEqual(
        wire['tool_choice'],
        toolChoice === 'required' ? { type: 'any' } : { type: 'tool', name: 'lookup' },
      );
    }
  });

  it('distinguishes native structured output from a profile strategy that synthesizes a forced tool', () => {
    const structured = request({
      tools: null,
      text: {
        format: {
          type: 'json_schema',
          name: 'answer',
          schema: { type: 'object', properties: { answer: { type: 'string' } } },
        },
      },
    });
    const native = analyzeAnthropicRequest(structured, ANTHROPIC_MESSAGES_PROFILE);
    assert.equal(native.fidelity, 'native');
    assert.deepEqual([...native.features], ['reasoning.manual', 'structured_output.native']);

    const syntheticProfile: ProviderProfile = {
      ...ANTHROPIC_MESSAGES_PROFILE,
      id: 'anthropic:messages:synthetic-structured-output',
      capabilities: {
        ...ANTHROPIC_MESSAGES_PROFILE.capabilities,
        structured_output: 'lossless_transform',
      },
    };
    const synthetic = analyzeAnthropicRequest(structured, syntheticProfile);
    assert.equal(synthetic.fidelity, 'unsupported');
    assert.equal(synthetic.features.has('structured_output.synthetic_forced_tool'), true);
    assert.deepEqual(constraintIssue(synthetic), {
      code: 'provider.constraint.anthropic.manual_thinking_synthetic_forced_tool',
      path: '$.text.format',
      relatedPaths: ['$.reasoning'],
      feature: 'manual thinking with forced-tool structured output',
      fidelity: 'unsupported',
      reason: 'This Anthropic structured-output strategy forces a tool and is incompatible with manual thinking.',
      providerProfileId: 'anthropic:messages:synthetic-structured-output',
    });

    const adaptive = analyzeAnthropicRequest({
      ...structured,
      reasoning: { mode: 'adaptive' },
    }, syntheticProfile);
    assert.equal(adaptive.fidelity, 'lossless_transform');
    const wire = encodeAnthropicRequest({ ...structured, reasoning: { mode: 'adaptive' } }, syntheticProfile);
    assert.deepEqual(wire['tool_choice'], {
      type: 'tool',
      name: 'answer',
      disable_parallel_tool_use: true,
    });
  });
});
