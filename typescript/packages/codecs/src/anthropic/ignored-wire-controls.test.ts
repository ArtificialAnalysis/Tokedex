import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { fidelityDecision, providerEgressContext, type CanonicalResponseRequest, type FidelityPolicy } from '@tokedex/core/ir';

import { analyzeAnthropicRequest, ANTHROPIC_MESSAGES_PROFILE, encodeAnthropicRequest } from './canonical.js';
import type { AnthropicMessagesWire } from './messages-wire.js';

// A model that takes these controls on the wire and does not honour them.
const HONOURED: AnthropicMessagesWire = { midConversationSystem: 'absent', thinkingBlock: 'absent', adaptiveThinking: 'accepted', outputEffort: 'accepted', disabledThinking: 'accepted' };
const IGNORING: AnthropicMessagesWire = { ...HONOURED, toolChoice: 'ignored', parallelToolUse: 'ignored', stopSequences: 'ignored' };
const TOOL = { type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } } as const;

function request(extra: Partial<CanonicalResponseRequest>): CanonicalResponseRequest {
  return { model: 'fixture-ignoring-model', input: 'Look it up.', maxOutputTokens: 1024, ...extra };
}

const CASES = [
  ['named choice', { tools: [TOOL], toolChoice: { type: 'function', name: 'lookup' } }, 'provider.degradation.tools.named_choice_unhonoured', '$.toolChoice'],
  ['required choice', { tools: [TOOL], toolChoice: 'required' }, 'provider.degradation.tools.required_choice_unhonoured', '$.toolChoice'],
  ['parallel false', { tools: [TOOL], parallelToolCalls: false }, 'provider.degradation.tools.parallel_false_unhonoured', '$.parallelToolCalls'],
  ['stop sequences', { stop: ['END'] }, 'provider.degradation.output.stop_sequences_unhonoured', '$.stop'],
] as const satisfies readonly (readonly [string, Partial<CanonicalResponseRequest>, string, string])[];

const analyze = (extra: Partial<CanonicalResponseRequest>, wire: AnthropicMessagesWire, policy: FidelityPolicy) =>
  analyzeAnthropicRequest(request(extra), ANTHROPIC_MESSAGES_PROFILE, policy, wire);

describe('Messages wire controls the model ignores', () => {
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
      const field = { '$.toolChoice': 'tool_choice', '$.parallelToolCalls': 'tool_choice', '$.stop': 'stop_sequences' }[path];
      assert.notEqual(body[field], undefined, `${name} still reaches the wire`);
    });

  }

});

describe('a forced tool choice the model refuses', () => {
  const REFUSING: AnthropicMessagesWire = { ...HONOURED, toolChoice: 'refused' };

  it('required and named choices are refused under either policy, before any body is built', () => {
    for (const extra of [{ tools: [TOOL], toolChoice: 'required' }, { tools: [TOOL], toolChoice: { type: 'function', name: 'lookup' } }] as const) {
      for (const policy of ['strict', 'best_effort'] as const) {
        const report = analyze(extra as Partial<CanonicalResponseRequest>, REFUSING, policy);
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
