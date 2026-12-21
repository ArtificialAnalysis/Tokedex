import { singleWireOperation } from '../../typescript/packages/provider-configuration/dist/group-operations.js';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { CanonicalResponseRequestSchema, ProviderReplayStateSchema } from '../../typescript/packages/core/dist/ir/index.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reasoningSample, assertInstructionStateRefusal, runReasoningSample } from './reasoning-sample.mjs';

test('bounded sample gates all instruction-state refusals, valid capability closure and compiled-only callbacks', async () => {
  const inventory = await reasoningSample();
  assert.equal(inventory.cells.length, 179);
  assert.ok(inventory.cells.length <= 192);
  assert.equal(inventory.instructionStateCells.length, 4);
  assert.equal(inventory.summaryStateCells.length, 2);
  assert.deepEqual(inventory.excludedReplayKinds, ['openai.audio'], 'audio/content observations are explicitly outside the reasoning-only gate');
  assert.deepEqual(inventory.portPendingReplayKinds, ['bedrock.reasoning', 'bedrock.redacted_reasoning'], 'Bedrock replay joins the gate when the Python and Rust ports carry it');
  const kinds = ProviderReplayStateSchema.options.map(option => option.shape.type.value).filter(kind => !inventory.excludedReplayKinds.includes(kind) && !inventory.portPendingReplayKinds.includes(kind)).sort();
  assert.equal(inventory.cells.filter(cell => cell.block === 'foreign-domain').length, 42);
  assert.ok(inventory.cells.every(cell => cell.replayKind !== 'openai.audio'));
  for (const [domain, own] of [
    ['openai.chat-completions.conversation', []],
    ['google.generate-content.conversation', ['google.thought_signature']],
    ['xai.responses.conversation', ['xai.reasoning']],
    ['openai.responses.conversation', ['openai.reasoning']],
  ]) {
    const foreign = inventory.cells.filter(cell => cell.block === 'foreign-domain' && cell.profile === domain);
    for (const policy of ['strict', 'best_effort']) {
      assert.deepEqual(foreign.filter(cell => cell.policy === policy).map(cell => cell.replayKind).sort(), kinds.filter(kind => !own.includes(kind)));
    }
    const target = inventory.targets.find(target => target.dialect === foreign[0].target);
    assert.ok(singleWireOperation(target.group).fidelityAdmission.degradationDecisions.some(rule => rule.degradationId === 'drop-foreign-reasoning-replay'));
  }
  for (const cell of inventory.cells.filter(cell => cell.block === 'foreign-domain')) {
    const item = cell.input.input[1];
    assert.equal(item.type, 'reasoning');
    if (cell.replayKind === 'google.thought_signature') {
      assert.equal(cell.carrier, 'content');
      assert.equal(item.providerState, undefined);
      assert.equal(item.content[0].providerState[0].type, cell.replayKind);
    } else {
      assert.equal(cell.carrier, 'reasoning');
      assert.equal(item.providerState[0].type, cell.replayKind);
    }
  }
  for (const cell of [...inventory.instructionStateCells, ...inventory.summaryStateCells]) {
    assert.ok(inventory.cells.includes(cell), 'no special-case exclusions from exact parity');
  }
  const google = inventory.targets.find(target => target.dialect === 'google.generate-content');
  assert.notEqual(google.model, google.deployment.upstreamModelId);
  const returned = inventory.cells.filter(cell => cell.block === 'google-returned-unsigned');
  assert.equal(returned.length, 6);
  for (const profile of ['same', 'pinned', 'different']) {
    assert.deepStrictEqual(returned.filter(cell => cell.profile === profile).map(cell => cell.policy), ['strict', 'best_effort']);
  }
  for (const cell of returned) {
    assert.equal(cell.input.model, google.model);
    const call = cell.input.input.find(item => item.type === 'function_call');
    assert.equal(call.providerState, undefined);
    assert.equal(call.extensions['google.gemini'].returnedUnsigned, cell.profile === 'same'
      ? google.deployment.upstreamModelId : cell.profile === 'pinned'
        ? `${google.deployment.upstreamModelId}-123` : 'fixture-unrelated-model');
  }
  for (const cell of inventory.summaryStateCells) {
    assert.equal(cell.input.instructions[1].encryptedContent, undefined, 'ciphertext must not mask summary-state admission');
    assert.equal(cell.input.instructions[1].summary.length, 1);
  }
  for (const cell of inventory.cells) {
    CanonicalResponseRequestSchema.parse(cell.input);
    const target = inventory.targets.find(target => target.dialect === cell.target);
    assert.equal(cell.admission?.mode, target.coreProvider ? undefined : 'async-accept');
    if (cell.block !== 'capability') continue;
    const group = target.authority.deploymentGroups.find(group => group.groupId === target.group.groupId);
    const bound = new Set(singleWireOperation(group).effectiveBehaviorBindings.map(binding => binding.behaviorContractId));
    for (const definition of target.authority.behaviorContractDefinitions.filter(row => bound.has(row.behaviorContractId))) {
      for (const dependency of definition.requiredBehaviorContractIds) assert.ok(bound.has(dependency));
    }
  }
  const message = 'compiled public group: Group request has incoherent provider continuation metadata';
  const refusal = { ok: false, error: { kind: 'UnsupportedRequest', message }, decisions: [], admissions: [], requests: [] };
  assertInstructionStateRefusal(refusal, message);
  for (const field of ['decisions', 'admissions', 'requests']) assert.throws(() => assertInstructionStateRefusal({ ...refusal, [field]: [{}] }, message));
  assert.throws(() => assertInstructionStateRefusal({ ...refusal, ok: true }, message));
  assert.throws(() => assertInstructionStateRefusal({ ...refusal, error: { ...refusal.error, kind: 'FidelityError' } }, message));
  assert.throws(() => assertInstructionStateRefusal(refusal, 'different admission refusal'));
});

// Every sampled cell through the TypeScript, Python and Rust engine consumers,
// against the oracle.
test('the bounded engine reasoning sample matches its oracle in every engine consumer', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tokedex-reasoning-sample-'));
  try {
    const report = await runReasoningSample(directory);
    assert.deepEqual(report.mismatches, []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

