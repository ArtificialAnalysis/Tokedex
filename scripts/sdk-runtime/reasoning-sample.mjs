import { singleWireOperation } from '../../typescript/packages/provider-configuration/dist/group-operations.js';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { sealArtifact } from '../../typescript/packages/provider-configuration/dist/index.js';
import { getCompiledProviderConfiguration } from '../../typescript/packages/provider-runtime-assets/dist/compiled-runtime-authority.js';
import { InputItemSchema, ProviderReplayStateSchema } from '../../typescript/packages/core/dist/ir/index.js';
import { singletonQualificationAuthority } from './authority.mjs';
import { reasoningInstructions } from './reasoning-instructions.mjs';
import { reasoningBoundaries } from './reasoning-boundaries.mjs';
import { runReasoningBatches } from './reasoning-batches.mjs';

/** Bounded internal engine execution, separate from the frozen exhaustive inventories. */
export async function reasoningSample() {
  const instructions = reasoningInstructions();
  const boundaries = await reasoningBoundaries();
  // Shared admission refuses these instruction compositions before codec
  // replay. Keep the historical intersections in the ordinary parity gate.
  const instructionStateCells = instructions.cells.filter(cell => cell.policy === 'best_effort'
    && ['google-precedence', 'google-summary-precedence'].includes(cell.block)
    && ['anthropic.thinking', 'anthropic.redacted_thinking'].includes(cell.profile));
  assert.equal(instructionStateCells.length, 4);
  const summaryStateCells = instructions.cells.filter(cell => cell.policy === 'best_effort' && cell.block === 'google-summary-state'
    && ['anthropic.thinking/instructions/empty', 'anthropic.redacted_thinking/instructions/empty'].includes(cell.profile));
  assert.equal(summaryStateCells.length, 2);
  const cells = instructions.cells.filter(cell =>
    !instructionStateCells.includes(cell) && ((cell.block === 'google-result' && cell.profile.endsWith('/order-0') && cell.profile.includes('/named-false/'))
    || (cell.block === 'instructions-encrypted' && cell.profile === 'openai-state')
    || ['google-precedence', 'google-summary-precedence', 'google-summary-order'].includes(cell.block)
    || (cell.block === 'google-summary' && cell.profile.includes('/instructions/'))
    || (cell.block === 'messages' && ['H10-native-signed', 'H3-native-redacted'].includes(cell.profile))
    || (cell.block === 'tools' && cell.profile === 'G6-unsigned-control/order-0')
    || (cell.block === 'google-include' && ['absent', 'S7-singleton', 'mixed'].includes(cell.profile)))
  );
  cells.push(...boundaries.cells.filter(cell => cell.block === 'host-custody'
    && ['empty', 'visible', 'matching/nested-true', 'mismatch/nested-true'].includes(cell.profile)));
  const targets = [...instructions.targets, ...boundaries.targets.filter(target => target.coreProvider)];
  const google = targets.find(target => target.dialect === 'google.generate-content');
  assert.notEqual(google.model, google.deployment.upstreamModelId, 'replay target must differ from the public alias');
  const returned = instructions.cells.find(cell => cell.id === 'google-result/signed-true/named-false/instructions-false/include-false/order-0/google.generate-content/strict');
  assert.ok(returned);
  for (const profile of ['empty-signature', 'malformed', 'non-object', 'named-user', 'named-assistant']) {
    for (const policy of ['strict', 'best_effort']) {
      const cell = structuredClone(returned);
      cell.id = `google-history-control/${profile}/${policy}`;
      cell.block = 'google-history-control';
      cell.profile = profile;
      cell.policy = policy;
      const call = cell.input.input.find(item => item.type === 'function_call');
      delete call.providerState;
      if (profile === 'empty-signature') call.providerState = [{ type: 'google.thought_signature', signature: '', encoding: 'base64' }];
      else if (profile === 'malformed' || profile === 'non-object') call.arguments = profile === 'malformed' ? '{' : '[]';
      else {
        const message = cell.input.input[0];
        message.role = profile.slice('named-'.length);
        message.name = 'fixture-name';
        if (message.role === 'assistant') message.assistantMessageId = 'assistant-named';
      }
      cells.push(cell);
    }
  }
  // Gemini may return a call unsigned. That custody is limited to its model
  // (including a returned pinned version), never the caller's routing alias.
  for (const [profile, marker] of [
    ['same', google.deployment.upstreamModelId],
    ['pinned', `${google.deployment.upstreamModelId}-123`],
    ['different', 'fixture-unrelated-model'],
  ]) for (const policy of ['strict', 'best_effort']) {
    const cell = structuredClone(returned);
    cell.id = `google-returned-unsigned/${profile}/${policy}`;
    cell.block = 'google-returned-unsigned';
    cell.profile = profile;
    cell.policy = policy;
    const call = cell.input.input.find(item => item.type === 'function_call');
    delete call.providerState;
    call.extensions = { 'google.gemini': { returnedUnsigned: marker } };
    cells.push(cell);
  }
  const chat = targets.find(target => target.dialect === 'openai.chat-completions');
  const installed = structuredClone(getCompiledProviderConfiguration());
  const responses = installed.deploymentGroups.find(group => group.enabled && group.addressable !== false
    && group.deploymentIds.length === 1
    && singleWireOperation(group).continuationDomainId === 'openai.responses.conversation' && group.clientDialectId === 'openai.responses'
    && singleWireOperation(group).fidelityAdmission.degradationDecisions.some(rule => rule.degradationId === 'drop-foreign-reasoning-replay'));
  assert.ok(responses, 'installed drop-declaring Responses continuation domain');
  responses.publicModelId = 'fixture-foreign-responses';
  const deployment = installed.deployments.find(row => row.deploymentId === responses.deploymentIds[0]);
  const { contentDigest: _installedDigest, ...installedBody } = installed;
  const responsesTarget = { dialect: 'foreign-responses', model: responses.publicModelId, group: responses, deployment,
    authority: singletonQualificationAuthority(sealArtifact('compiled-provider-configuration.v1', installedBody), { alias: responses.publicModelId, deploymentId: deployment.deploymentId }) };
  targets.push(responsesTarget);
  // Independent protocol inventory, checked against the complete canonical union.
  // Derive this gate's reasoning kinds from their canonical carriers below;
  // output_audio belongs to the separately retained audio/content observations.
  const replay = [
    ['anthropic.messages.conversation', { type: 'anthropic.thinking', signature: 'SIG-FOREIGN-DOMAIN' }],
    ['anthropic.messages.conversation', { type: 'anthropic.redacted_thinking', data: 'SIG-FOREIGN-DOMAIN' }],
    ['minimax.messages.conversation', { type: 'minimax.thinking', signature: 'SIG-FOREIGN-DOMAIN' }],
    ['bedrock.converse.conversation', { type: 'bedrock.reasoning', signature: 'SIG-FOREIGN-DOMAIN' }],
    ['bedrock.converse.conversation', { type: 'bedrock.redacted_reasoning', data: 'U0lHLUZPUkVJR04tRE9NQUlO' }],
    ['xai.responses.conversation', { type: 'xai.reasoning', encryptedContent: 'SIG-FOREIGN-DOMAIN' }],
    ['openai.responses.conversation', { type: 'openai.reasoning', itemId: 'rs_foreign', encryptedContent: 'SIG-FOREIGN-DOMAIN' }],
    ['google.generate-content.conversation', { type: 'google.thought_signature', signature: 'U0lHLUZPUkVJR04tRE9NQUlO', encoding: 'base64' }],
    ['openai.responses.conversation', { type: 'openai.audio', audioId: 'SIG-FOREIGN-DOMAIN' }],
  ];
  assert.deepEqual(replay.map(([, state]) => state.type).sort(), ProviderReplayStateSchema.options.map(option => option.shape.type.value).sort());
  const reasoningReplay = [];
  const excludedReplayKinds = [];
  // Kinds the Python and Rust IRs cannot carry until AA Router delivers the
  // canonical IR schema that names them; they join the gate with those ports.
  const portPendingReplayKinds = ['bedrock.reasoning', 'bedrock.redacted_reasoning'];
  for (const option of ProviderReplayStateSchema.options) {
    const [domain, state] = replay.find(([, state]) => state.type === option.shape.type.value);
    if (portPendingReplayKinds.includes(state.type)) continue;
    const item = { type: 'reasoning', id: 'rs_foreign', assistantMessageId: 'foreign', content: [], summary: [], providerState: [state] };
    let carrier = 'reasoning';
    if (!InputItemSchema.safeParse(item).success) {
      delete item.providerState;
      item.content = [{ type: 'reasoning_text', text: '', providerState: [state] }];
      if (!InputItemSchema.safeParse(item).success) {
        excludedReplayKinds.push(state.type);
        continue;
      }
      carrier = 'content';
    }
    reasoningReplay.push({ domain, state, item, carrier });
  }
  for (const target of [chat, google, targets.find(target => target.dialect === 'xai.responses'), responsesTarget]) {
    assert.ok(singleWireOperation(target.group).fidelityAdmission.degradationDecisions.some(rule => rule.degradationId === 'drop-foreign-reasoning-replay'));
    for (const { domain, state, item, carrier } of reasoningReplay) {
      if (domain === singleWireOperation(target.group).continuationDomainId) continue;
      for (const policy of ['strict', 'best_effort']) cells.push({
        id: `foreign-domain/${target.dialect}/${state.type}/${policy}`, block: 'foreign-domain', profile: singleWireOperation(target.group).continuationDomainId,
        replayKind: state.type, carrier, target: target.dialect, policy, operation: 'responses.create', forbidden: ['SIG-FOREIGN-DOMAIN', 'U0lHLUZPUkVJR04tRE9NQUlO'],
        input: { model: target.model, input: [
          { type: 'message', role: 'user', content: 'Continue.' },
          item,
        ] },
      });
    }
  }
  for (const policy of ['strict', 'best_effort']) {
    const cell = structuredClone(boundaries.cells.find(cell => cell.target === 'reviewed-chat'
      && cell.profile === 'matching/nested-true' && cell.location === 'input' && cell.policy === policy));
    cell.id = `compiled-chat-envelope/${policy}`;
    cell.block = 'compiled-chat-envelope';
    cell.target = chat.dialect;
    cell.input.model = chat.model;
    cells.push(cell);
  }
  const projected = structuredClone(boundaries.cells.find(cell => cell.target === 'reviewed-chat'
    && cell.profile === 'mismatch/nested-true' && cell.location === 'input' && cell.policy === 'best_effort'));
  projected.id = 'projection/foreign-before-mismatch/chat/best_effort';
  projected.target = chat.dialect;
  projected.input.model = chat.model;
  projected.input.input.splice(1, 0, { type: 'reasoning', assistantMessageId: 'foreign', content: [], summary: [], providerState: [{ type: 'anthropic.thinking', signature: 'SIG-FOREIGN' }] });
  cells.push(projected);
  // A narrower sealed Group may remove a capability, never gain one. These
  // controls execute the copied native capability admission rather than inventory it.
  for (const [dialect, profile, capability] of [
    ['anthropic.messages', 'H10-native-signed', 'reasoning.signed-state'],
    ['anthropic.messages', 'H3-native-redacted', 'reasoning.redacted-state'],
    ['google.generate-content', 'G1-G5-H11-H12-signed-call/order-0', 'continuation.signed-tool-state'],
    ['xai.responses', 'native-encrypted', 'continuation.provider-state'],
  ]) {
    const original = instructions.cells.find(cell => cell.target === dialect && cell.profile === profile && cell.policy === 'strict');
    assert.ok(original, `${dialect}/${profile}`);
    const target = structuredClone(targets.find(target => target.dialect === dialect));
    target.dialect = `narrowed-${capability}`;
    const group = target.authority.deploymentGroups.find(group => group.groupId === target.group.groupId);
    const removed = new Set(target.authority.behaviorContractDefinitions.filter(row => row.capabilityId === capability).map(row => row.behaviorContractId));
    assert.ok(group.capabilities.includes(capability) && removed.size > 0);
    let previous;
    do {
      previous = removed.size;
      for (const contract of target.authority.behaviorContractDefinitions) {
        if (contract.requiredBehaviorContractIds.some(id => removed.has(id))) removed.add(contract.behaviorContractId);
      }
    } while (previous !== removed.size);
    singleWireOperation(group).effectiveBehaviorBindings = singleWireOperation(group).effectiveBehaviorBindings.filter(binding => !removed.has(binding.behaviorContractId));
    const retained = new Set(singleWireOperation(group).effectiveBehaviorBindings.map(binding => binding.behaviorContractId));
    const capabilities = new Set(target.authority.behaviorContractDefinitions.filter(row => retained.has(row.behaviorContractId)).map(row => row.capabilityId));
    group.capabilities = group.capabilities.filter(value => capabilities.has(value));
    const { contentDigest: _digest, ...body } = target.authority;
    target.authority = sealArtifact('compiled-provider-configuration.v1', body);
    targets.push(target);
    cells.push({ ...structuredClone(original), id: `capability/${capability}/strict`, block: 'capability', target: target.dialect });
  }
  cells.push(...instructionStateCells, ...summaryStateCells);
  for (const cell of cells) {
    if (!targets.find(target => target.dialect === cell.target).coreProvider) cell.admission = { mode: 'async-accept', delayMs: 1 };
  }
  assert.equal(new Set(cells.map(cell => cell.id)).size, cells.length);
  assert.ok(cells.length > 0 && cells.length <= 192, `bounded sample: ${cells.length}`);
  return { targets, cells, instructionStateCells, summaryStateCells, excludedReplayKinds, portPendingReplayKinds, scope: 'Reasoning-only gate: public signed/unsigned calls and model-bound returned-unsigned replay, include/capability admission, projected indices, native controls, instruction precedence and host custody; compiled async admission only; all six historical instruction-state intersections are exact-parity refusals. Every non-own reasoning replay kind the three SDK IRs carry is covered, with Google signatures on their legal reasoning-text carrier rather than the Group root-drop path. Audio/content parity is outside this gate, and the Bedrock reasoning kinds are port-pending: Python and Rust cannot carry them until the delivered canonical IR schema names them. Not exhaustive reasoning parity.' };
}

/** Pin shared admission before fidelity observation, callback or dispatch. */
export function assertInstructionStateRefusal(output, message) {
  assert.equal(output.ok, false);
  assert.deepStrictEqual(output.error, { kind: 'UnsupportedRequest', message });
  for (const key of ['decisions', 'admissions', 'requests']) assert.deepStrictEqual(output[key], []);
}

/** Execute every cell under the same unmodified public diagnostics comparison. */
export async function runReasoningSample(directory, environment = process.env) {
  const inventory = await reasoningSample();
  const report = await runReasoningBatches(inventory, directory, environment);
  const rows = (await readFile(`${directory}/results.ndjson`, 'utf8')).trim().split('\n').map(JSON.parse);
  const instructionIds = new Set([...inventory.instructionStateCells, ...inventory.summaryStateCells].map(cell => cell.id));
  const instructionRows = rows.filter(row => instructionIds.has(row.id));
  assert.equal(instructionRows.length, 6);
  const google = inventory.targets.find(target => target.dialect === 'google.generate-content');
  for (const row of instructionRows) {
    const capability = row.profile.startsWith('anthropic.thinking') ? 'reasoning.signed-state' : 'reasoning.redacted-state';
    const message = row.block === 'google-summary-state'
      ? `compiled public group: Group ${google.group.groupId} does not admit requested behavior ${capability}`
      : 'compiled public group: Group request has incoherent provider continuation metadata';
    for (const output of Object.values(row.outputs)) assertInstructionStateRefusal(output, message);
  }
  const unsigned = rows.filter(row => row.block === 'google-result' && row.profile.startsWith('signed-false/') && row.policy === 'strict');
  assert.equal(unsigned.length, 4);
  for (const row of unsigned) for (const output of Object.values(row.outputs)) {
    assert.equal(output.error.issues[0].code, 'provider.fidelity.google.thought_signature_replay');
    // Google codecs prepend string instructions to their combined history.
    const index = row.input.instructions === undefined ? 1 : 2;
    assert.equal(output.error.issues[0].path, `$.input[${index}].providerState`);
    for (const key of ['decisions', 'admissions', 'requests']) assert.deepStrictEqual(output[key], []);
  }
  const returnedUnsigned = rows.filter(row => row.block === 'google-returned-unsigned');
  assert.equal(returnedUnsigned.length, 6);
  for (const row of returnedUnsigned) for (const output of Object.values(row.outputs)) {
    if (row.profile === 'different' && row.policy === 'strict') {
      assert.equal(output.ok, false);
      assert.equal(output.error.kind, 'FidelityError');
      assert.equal(output.error.issues[0].code, 'provider.fidelity.google.thought_signature_replay');
      assert.equal(output.error.issues[0].path, '$.input[1].providerState');
      for (const key of ['decisions', 'admissions', 'requests']) assert.deepStrictEqual(output[key], []);
      continue;
    }
    assert.equal(output.ok, true);
    assert.equal(output.requests.length, 1);
    assert.equal(output.decisions.length, 1);
    assert.equal(output.admissions.length, 1);
    const native = row.profile !== 'different';
    assert.equal(output.decisions[0].fidelity, native ? 'native' : 'lossy_transform');
    const parts = output.requests[0].body.contents.flatMap(content => content.parts).filter(part => part.functionCall);
    assert.equal(parts.length, 1);
    assert.ok(!JSON.stringify(output.requests[0].body).includes('returnedUnsigned'));
    if (native) {
      assert.deepStrictEqual(output.decisions[0].degradations, []);
      assert.equal(Object.hasOwn(parts[0], 'thoughtSignature'), false, 'same-model replay must remain unsigned');
    } else {
      assert.equal(parts[0].thoughtSignature, Buffer.from('skip_thought_signature_validator').toString('base64'));
      assert.equal(output.decisions[0].degradations.length, 1);
      assert.equal(output.decisions[0].degradations[0].code, 'provider.degradation.google.thought_signature_substituted');
    }
  }
  for (const row of rows.filter(row => row.block === 'capability')) for (const output of Object.values(row.outputs)) {
    assert.equal(output.ok, false);
    assert.equal(output.error.kind, 'UnsupportedRequest', 'the narrowed authority must reach behavior admission, not fail construction');
    const capability = row.id.slice('capability/'.length, -'/strict'.length);
    assert.ok(output.error.message.endsWith(`does not admit requested behavior ${capability}`));
    assert.deepStrictEqual(output.admissions, []);
  }
  const projected = rows.find(row => row.id === 'projection/foreign-before-mismatch/chat/best_effort');
  for (const output of Object.values(projected.outputs)) {
    assert.equal(output.error.issues[0].path, '$.input[1].encryptedContent', 'retain projected, not caller, indices');
    for (const key of ['decisions', 'admissions', 'requests']) assert.deepStrictEqual(output[key], []);
  }
  const foreign = rows.filter(row => row.block === 'foreign-domain');
  assert.equal(foreign.length, 42);
  // Google content signatures retain the unchanged full comparator and safety
  // checks; the Group's omission rule only visits reasoning roots.
  for (const row of foreign.filter(row => row.carrier === 'reasoning')) for (const output of Object.values(row.outputs)) {
    assert.equal(output.ok, row.policy === 'best_effort');
    if (output.ok) {
      assert.equal(output.decisions[0].fidelity, 'lossy_transform');
      assert.equal(output.decisions[0].degradations.length, 1);
      assert.equal(output.decisions[0].degradations[0].action, 'omit');
      assert.ok(!JSON.stringify(output.requests).includes('SIG-FOREIGN-DOMAIN'));
    } else {
      // Strict keeps the state, so the refusal names the capability the history
      // needs, or the target codec names the state it cannot carry.
      const named = output.error.issues === undefined
        ? /does not admit requested behavior (reasoning|continuation)\.[a-z-]+$/.test(output.error.message)
        : output.error.issues[0].path.startsWith('$.input');
      assert.ok(named, JSON.stringify(output.error));
      assert.ok(!JSON.stringify(output.error).includes('SIG-FOREIGN-DOMAIN'));
    }
  }
  for (const row of rows.filter(row => row.block === 'compiled-chat-envelope')) for (const output of Object.values(row.outputs)) {
    assert.equal(output.ok, true);
    assert.equal(output.decisions[0].fidelity, 'native');
    assert.equal(output.requests[0].body.messages[1].reasoning_content, 'thought');
    assert.ok(!JSON.stringify(output.requests).includes('tokedex.plain-reasoning'));
  }
  const check = { scope: inventory.scope, parityCells: report.executedCount, instructionStateCells: instructionRows.length,
    observations: report.observations, unexpectedMismatchCount: report.mismatches.length, excludedReplayKinds: inventory.excludedReplayKinds, portPendingReplayKinds: inventory.portPendingReplayKinds,
    dispositions: instructionRows.flatMap(row => Object.keys(row.outputs).map(language => ({
      id: row.id, language, disposition: 'exact shared admission refusal; zero decisions, callbacks and dispatches',
    }))) };
  await writeFile(`${directory}/sample-check.json`, `${JSON.stringify(check, null, 2)}\n`);
  process.stdout.write(`${check.parityCells} exact-parity reasoning-only cells; ${check.instructionStateCells} instruction-state refusals included; ${check.unexpectedMismatchCount} differences; outside gate: ${check.excludedReplayKinds.join(', ')}; port-pending: ${check.portPendingReplayKinds.join(', ')}; no attributed exceptions.\n`);
  return { ...report, sampleCheck: check };
}
