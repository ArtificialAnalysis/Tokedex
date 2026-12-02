import assert from 'node:assert/strict';
import { test } from 'vitest';
import { assertReasoningPayloadSafety, reasoningObservation } from './reasoning-matrix.mjs';

test('reasoning comparison preserves full diagnostics, decision metadata, and replay text', () => {
  const reference = {
    ok: true,
    decisions: [{ policy: 'best_effort', providerProfileId: 'fixture-profile', fidelity: 'lossy_transform', degradations: [{ code: 'fixture.omitted', path: '$.input', feature: 'fixture', action: 'omit', source: 'fixture-state', target: 'fixture-history', reason: 'fixture reason' }], issues: [{ path: '$.include', feature: 'fixture', fidelity: 'native', reason: 'fixture disclosure' }] }],
    requests: [{ method: 'POST', url: 'https://fixture.invalid/chat/completions', body: { messages: [{ role: 'assistant', reasoning_content: 'thought' }] } }],
  };
  for (const mutate of [
    value => { value.decisions[0].degradations = []; },
    value => { value.decisions[0].degradations[0].path = '$'; },
    value => { value.decisions[0].issues[0].providerProfileId = 'unexpected-extra-metadata'; },
    value => { value.requests[0].body.messages[0].reasoning_content = ''; },
    value => { value.error = { kind: 'FidelityError', message: 'constant', issues: [] }; },
  ]) {
    const changed = structuredClone(reference);
    mutate(changed);
    assert.notDeepEqual(reasoningObservation(changed), reasoningObservation(reference));
  }
  const refused = { ...reference, ok: false, error: { kind: 'FidelityError', message: 'actual public diagnostic', phase: 'request', issues: [{ path: '$.input', feature: 'fixture', fidelity: 'unsupported' }] }, requests: [], decisions: [] };
  const changed = structuredClone(refused);
  changed.error.message = 'canonical mapping is unsupported';
  assert.notDeepEqual(reasoningObservation(changed), reasoningObservation(refused));
});

test('reasoning safety refuses opaque dispatch and dispatch after fidelity refusal', () => {
  const cell = { target: 'openai.chat-completions' };
  for (const value of ['opaque-fixture', 'signature-fixture', 'tokedex.plain-reasoning.v1:dGhvdWdodA==']) {
    assert.throws(() => assertReasoningPayloadSafety(cell, { ok: true, requests: [{ body: { reasoning_content: value } }] }));
  }
  assert.throws(() => assertReasoningPayloadSafety(cell, { ok: false, error: { kind: 'FidelityError' }, requests: [{ body: {} }] }));
  assert.doesNotThrow(() => assertReasoningPayloadSafety(cell, { ok: true, requests: [{ body: { reasoning_content: 'thought' } }] }));
});
