import assert from 'node:assert/strict';
import { it } from 'vitest';
import { fidelityDecisionSchema, streamFidelityReport, type FidelityDecision } from '@tokedex/core/ir';
import { fidelityReportHeader } from '../dialects/fidelity.js';
import { reasoningSettings, reportReasoningChanges } from './reasoning-report.js';

it('reports only validated controls, leaves defaults unknown and preserves the old stream shape', () => {
  const requested = reasoningSettings({
    input: 'private prompt', model: 'fixture', reasoning: {
      mode: 'private mode', budgetTokens: 1024, extensions: { 'anthropic.messages': { token: 'private token' } },
    },
    providerOptions: { anthropic: { outputConfig: { effort: 'private effort' } } },
  });
  const original: FidelityDecision = {
    policy: 'best_effort', fidelity: 'lossy_transform', providerProfileId: 'fixture',
    degradations: [{ code: 'provider.degradation.fixture.budget', path: '$.reasoning.budgetTokens', action: 'omit',
      feature: 'budget', source: 'budget', reason: 'Budget omitted.' }],
  };
  const decision = reportReasoningChanges(original, requested, { input: 'private prompt', model: 'fixture' }, undefined);
  const header = fidelityReportHeader(decision);
  assert.doesNotMatch(header, /private/);
  const change = fidelityDecisionSchema.parse(JSON.parse(header)).degradations[0]!;
  assert.deepEqual(change.reasoning, { requested: { budgetTokens: 1024 }, effective: {} });
  assert.match(change.reason, /1024.*provider default/);
  assert.deepEqual(streamFidelityReport(decision)?.degradations, [{ ...original.degradations[0], reason: change.reason }]);
  assert.throws(() => fidelityReportHeader({ ...decision, degradations: Array(50).fill(change) }), /8000-byte/);
});
