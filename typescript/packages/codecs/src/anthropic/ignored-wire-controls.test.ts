import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { fidelityDecision, providerEgressContext, type CanonicalResponseRequest, type FidelityPolicy, type JsonObject } from '@tokedex/core/ir';

import { analyzeAnthropicRequest } from './provider/analyze-request.js';
import { ANTHROPIC_MESSAGES_PROFILE } from './provider/profile.js';
import { encodeAnthropicRequest } from './provider/encode-request.js';
import type { AnthropicMessagesWire } from './messages-wire.js';

// A model that takes these controls on the wire and does not honour them.
const HONOURED: AnthropicMessagesWire = { midConversationSystem: 'absent', thinkingBlock: 'absent', adaptiveThinking: 'accepted', outputEffort: 'accepted', disabledThinking: 'accepted' };
const IGNORING: AnthropicMessagesWire = { ...HONOURED, toolChoice: 'ignored', parallelToolUse: 'ignored', stopSequences: 'ignored', reasoningEffort: 'ignored' };
const TOOL = { type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } } as const;

function request(extra: Partial<CanonicalResponseRequest>): CanonicalResponseRequest {
  return { model: 'fixture-ignoring-model', input: 'Look it up.', maxOutputTokens: 1024, ...extra };
}

const CASES = [
  ['parallel false', { tools: [TOOL], parallelToolCalls: false }, 'provider.degradation.tools.parallel_false_unhonoured', '$.parallelToolCalls'],
  ['stop sequences', { stop: ['END'] }, 'provider.degradation.output.stop_sequences_unhonoured', '$.stop'],
  ['reasoning effort', { reasoning: { mode: 'adaptive', effort: 'low' } }, 'provider.degradation.reasoning.effort_unhonoured', '$.reasoning.effort'],
  ['output effort with thinking off', { reasoning: { effort: 'none' }, providerOptions: { anthropic: { outputConfig: { effort: 'low' } } } }, 'provider.degradation.reasoning.effort_unhonoured', '$.reasoning.effort'],
] as const satisfies readonly (readonly [string, Partial<CanonicalResponseRequest>, string, string])[];

const analyze = (extra: Partial<CanonicalResponseRequest>, wire: AnthropicMessagesWire, policy: FidelityPolicy) =>
  analyzeAnthropicRequest(request(extra), ANTHROPIC_MESSAGES_PROFILE, policy, wire);

describe('Messages wire controls the model ignores', () => {
  it('keeps a host rejection distinct from a budget the host accepts but ignores', () => {
    const wire: AnthropicMessagesWire = { ...HONOURED, thinkingBlock: 'accepted', thinkingBudget: 'ignored',
      minimumThinkingBudgetWithoutEffort: 2048, refusedEffortWithThinking: 'medium' };
    const budget = (budgetTokens: number) => ({ reasoning: { mode: 'manual', budgetTokens }, maxOutputTokens: 4096 } as const);
    for (const policy of ['strict', 'best_effort'] as const) {
      assert.equal(analyze(budget(2047), wire, policy).fidelity, 'unsupported');
      assert.equal(analyze({ reasoning: { mode: 'adaptive', effort: 'medium' } }, wire, policy).fidelity, 'unsupported');
      assert.notEqual(analyze({ reasoning: { effort: 'medium' } }, wire, policy).fidelity, 'unsupported');
    }
    assert.notEqual(analyze(budget(1024), { ...HONOURED, thinkingBlock: 'accepted' }, 'strict').fidelity, 'unsupported');
    for (const extra of [budget(2048), { ...budget(1024), providerOptions: { anthropic: { outputConfig: { effort: 'high' } } } }]) {
      assert.equal(analyze(extra, wire, 'strict').fidelity, 'unsupported');
      const report = analyze(extra, wire, 'best_effort');
      assert.notEqual(report.fidelity, 'unsupported');
      assert.deepEqual(report.degradations.map((loss) => loss.code), ['provider.degradation.reasoning.thinking_budget_unhonoured']);
    }
  });

  for (const [name, extra, code, path] of CASES) {
    it(`${name}: strict refuses, best effort sends it unchanged and reports the loss`, () => {
      const strict = analyze(extra, IGNORING, 'strict');
      assert.equal(strict.fidelity, 'unsupported');
      assert.ok(strict.issues.some((issue) => issue.code === code && issue.path === path), name);

      const lenient = analyze(extra, IGNORING, 'best_effort');
      assert.notEqual(lenient.fidelity, 'unsupported');
      assert.deepEqual(lenient.degradations.map(({ code: reported, path: at, action }) => ({ reported, at, action })), [{ reported: code, at: path, action: 'forward_unhonoured' }]);
      const context = providerEgressContext(ANTHROPIC_MESSAGES_PROFILE, 'https://example.invalid', undefined, fidelityDecision(ANTHROPIC_MESSAGES_PROFILE, lenient), 64_000);
      const body = encodeAnthropicRequest(request(extra), context, IGNORING) as Record<string, unknown>;
      const field = { '$.parallelToolCalls': 'tool_choice', '$.stop': 'stop_sequences', '$.reasoning.effort': 'output_config' }[path];
      assert.notEqual(body[field], undefined, `${name} still reaches the wire`);
    });

  }

  it('a required or named choice is refused under either policy: a text answer cannot stand in for the call', () => {
    for (const toolChoice of ['required', { type: 'function', name: 'lookup' }] as const) {
      for (const policy of ['strict', 'best_effort'] as const) {
        const report = analyze({ tools: [TOOL], toolChoice }, IGNORING, policy);
        assert.equal(report.fidelity, 'unsupported', `${JSON.stringify(toolChoice)} ${policy}`);
        assert.deepEqual(report.degradations, []);
        assert.deepEqual(report.issues.filter((issue) => issue.path === '$.toolChoice'), [{
          path: '$.toolChoice', feature: 'a forced tool choice', fidelity: 'unsupported',
          reason: '"fixture-ignoring-model" takes a tool choice of type tool or any but does not honour it, so it could answer in text instead of making the call.',
        }]);
      }
    }
  });

  it('a named custom choice reaches the wire as a named tool choice, so it is refused under either policy too', () => {
    const extra = { tools: [{ type: 'custom', name: 'patch' }], toolChoice: { type: 'custom', name: 'patch' } } as const satisfies Partial<CanonicalResponseRequest>;
    for (const policy of ['strict', 'best_effort'] as const) {
      const report = analyze(extra, IGNORING, policy);
      assert.equal(report.fidelity, 'unsupported', policy);
      assert.deepEqual(report.degradations, []);
      assert.ok(report.issues.some((issue) => issue.path === '$.toolChoice' && issue.feature === 'a forced tool choice'), policy);
    }
  });

  it('a forced choice a native carrier would merge into the body is refused as the canonical one is', () => {
    const forced: JsonObject[] = [{ type: 'any' }, { type: 'tool', name: 'lookup' }];
    const carriers = (toolChoice: JsonObject): Partial<CanonicalResponseRequest>[] => [
      { extensions: { 'anthropic.messages': { tool_choice: toolChoice } } },
      { extensions: { 'anthropic.messages': { toolChoice } } },
      { providerOptions: { other: { anthropic: { tool_choice: toolChoice } } } },
    ];
    for (const carrier of forced.flatMap(carriers)) {
      for (const policy of ['strict', 'best_effort'] as const) {
        const report = analyze({ tools: [TOOL], ...carrier }, IGNORING, policy);
        assert.equal(report.fidelity, 'unsupported', `${JSON.stringify(carrier)} ${policy}`);
        assert.ok(report.issues.some((issue) => issue.path === '$.toolChoice'), JSON.stringify(carrier));
      }
      const context = providerEgressContext(ANTHROPIC_MESSAGES_PROFILE, 'https://example.invalid', undefined,
        fidelityDecision(ANTHROPIC_MESSAGES_PROFILE, analyze({ tools: [TOOL] }, IGNORING, 'best_effort')), 64_000);
      assert.throws(() => encodeAnthropicRequest(request({ tools: [TOOL], ...carrier }), context, IGNORING), /tool choice/, 'the encoder never sends it');
    }
    for (const carrier of carriers({ type: 'auto' })) {
      assert.notEqual(analyze({ tools: [TOOL], ...carrier }, IGNORING, 'strict').fidelity, 'unsupported', 'auto still reaches the wire');
    }
  });
});

describe('a forced tool choice the model refuses', () => {
  const REFUSING: AnthropicMessagesWire = { ...HONOURED, toolChoice: 'refused' };

  it('required and named choices are refused under either policy, before any body is built', () => {
    for (const extra of [{ tools: [TOOL], toolChoice: 'required' }, { tools: [TOOL], toolChoice: { type: 'function', name: 'lookup' } }] as const) {
      for (const policy of ['strict', 'best_effort'] as const) {
        const report = analyze(extra, REFUSING, policy);
        assert.equal(report.fidelity, 'unsupported', `${JSON.stringify(extra.toolChoice)} ${policy}`);
        assert.ok(report.issues.some((issue) => issue.path === '$.toolChoice' && issue.code === undefined), 'no degradation code a policy could approve');
      }
    }
  });

  it('auto and none still reach the wire', () => {
    for (const toolChoice of ['auto', 'none'] as const) {
      const report = analyze({ tools: [TOOL], toolChoice }, REFUSING, 'strict');
      assert.notEqual(report.fidelity, 'unsupported', toolChoice);
      const context = providerEgressContext(ANTHROPIC_MESSAGES_PROFILE, 'https://example.invalid', undefined, fidelityDecision(ANTHROPIC_MESSAGES_PROFILE, report), 64_000);
      const body = encodeAnthropicRequest(request({ tools: [TOOL], toolChoice }), context, REFUSING) as Record<string, unknown>;
      assert.deepEqual(body['tool_choice'], { type: toolChoice });
    }
  });
});

it('forced choices outside the reviewed contract are refused locally under either policy', () => {
  const wire: AnthropicMessagesWire = { ...HONOURED, toolChoice: 'unsupported' };
  for (const toolChoice of ['required', { type: 'function', name: 'lookup' }] as const) {
    for (const policy of ['strict', 'best_effort'] as const) {
      const report = analyze({ tools: [TOOL], toolChoice }, wire, policy);
      assert.equal(report.fidelity, 'unsupported');
      assert.deepEqual(report.degradations, []);
      assert.deepEqual(report.issues.find((issue) => issue.path === '$.toolChoice'), {
        path: '$.toolChoice', feature: 'a forced tool choice', fidelity: 'unsupported',
        reason: 'The reviewed Messages contract does not support a required or named tool choice.',
      });
    }
  }
  const toolChoice = 'auto';
  const report = analyze({ tools: [TOOL], toolChoice }, wire, 'strict');
  const context = providerEgressContext(ANTHROPIC_MESSAGES_PROFILE, 'https://example.invalid', undefined, fidelityDecision(ANTHROPIC_MESSAGES_PROFILE, report), 64_000);
  const body = encodeAnthropicRequest(request({ tools: [TOOL], toolChoice }), context, wire) as Record<string, unknown>;
  assert.deepEqual(body['tool_choice'], { type: toolChoice });
});
