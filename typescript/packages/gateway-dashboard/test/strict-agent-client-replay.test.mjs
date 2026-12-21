import assert from 'node:assert/strict';
import { test } from 'vitest';
import { CODING_AGENTS } from '../../../integration/endpoint/matrix/coding-agent-pairs.ts';
import { CLIENT_DIALECTS } from '../src/model-choice.ts';
import { replayCases } from './agent-client-groups.mjs';
import { clients } from './agent-client-launch.mjs';
import { replayAnswer, runAgentProof } from './agent-client-strict-proof.mjs';

assert.deepEqual(Object.keys(clients).sort(), Object.keys(CODING_AGENTS).sort());
for (const agent of Object.keys(clients)) {
  test(`${agent} writes and executes a program and reports its fresh UUID through the gateway`, context => runAgentProof(agent, context));
}

test('Grok keeps only the final answer when the result repeats the recorded tool-turn commentary', () => {
  const commentary = 'I will run the program.';
  const answer = 'Proof complete: 953d206d-b92e-4e95-a9d3-2f3499009dd2';
  const wrong = 'Proof complete: 5fe58399-159a-49f8-a057-148c19e53904';
  const transcript = result => [
    JSON.stringify({ type: 'assistant', message: { content: answer } }),
    JSON.stringify({ type: 'result', result }),
  ].join('\n');
  for (const reply of [
    { choices: [{ message: { content: commentary } }] },
    { output: [{ type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: commentary }] }] },
  ]) {
    const read = result => replayAnswer('grok-build', transcript(result), reply);
    assert.equal(read(commentary + answer), answer);
    assert.equal(read(commentary + wrong), wrong);
    assert.notEqual(read(commentary + answer + wrong), answer);
    assert.notEqual(read('Unrelated text.' + answer), answer);
  }
});

function replayInventory(agent, profiles, { capabilities = [], projections = [] } = {}) {
  const groups = Object.keys(profiles).map(api => ({
    router: { modelGroupId: 'router' }, dialect: CLIENT_DIALECTS[api], levels: [],
    group: { groupId: api, publicModelId: 'fixture/only', deploymentIds: ['only'], capabilities,
      operations: [{ providerDialectId: CLIENT_DIALECTS[api], fidelityAdmission: { degradationDecisions: projections } }] },
  }));
  const clientProfiles = Object.fromEntries(groups.map(({ group, dialect }) => [dialect, {
    providerDialectIds: [dialect], reasoningEfforts: profiles[group.groupId], reasoningModes: [],
    fidelityModes: ['best_effort'], toolNamespaceModes: ['best_effort'], supportsScopedChatCaching: true, functionTools: true,
  }]));
  const row = { id: 'fixture/router', kind: 'model-group', clientDialects: Object.keys(clientProfiles), clientProfiles };
  const declared = new Map(groups.map(({ group, dialect }) => [group.groupId, { ...clientProfiles[dialect], reasoningEfforts: [] }]));
  return replayCases(agent, row, groups, declared);
}

test('Kimi replays the API Connect selects across all isolated router profiles and labels the other wire separately', () => {
  const cases = replayInventory('kimi-code', { responses: ['max'], messages: ['max'] });
  assert.deepEqual(cases.map(({ api, coverage }) => [api, coverage]), [['responses', 'alternate API'], ['messages', 'ordinary']]);
  assert.deepEqual(cases[1].row.clientProfiles[CLIENT_DIALECTS.messages].reasoningEfforts, ['max']);
  const cached = replayInventory('kimi-code', { chat: [], messages: [] });
  assert.deepEqual(cached.map(({ api, coverage }) => [api, coverage]), [['chat', 'ordinary']]);
});

test('a narrower Group replay cannot satisfy a missing ordinary client setup', () => {
  const cases = replayInventory('cline', { chat: ['max'] });
  assert.deepEqual(cases.map(({ api, coverage }) => [api, coverage]), [['chat', 'Group controls']]);
});

test('a Group controls replay offers only the efforts every member admits at the router levels', () => {
  const dialect = CLIENT_DIALECTS.chat;
  const profile = { providerDialectIds: [dialect], reasoningModes: [], fidelityModes: ['best_effort'], toolNamespaceModes: ['best_effort'],
    supportsScopedChatCaching: true, functionTools: true };
  const group = { groupId: 'chat', publicModelId: 'fixture/only', deploymentIds: ['only', 'other'], capabilities: [],
    operations: [{ providerDialectId: dialect, fidelityAdmission: { degradationDecisions: [] } }] };
  const row = { id: 'fixture/router', kind: 'model-group', clientDialects: [dialect], clientProfiles: { [dialect]: { ...profile, reasoningEfforts: ['max'] } } };
  // One member admits medium and both admit high; the router ranks both.
  const declared = new Map([['chat', { ...profile, reasoningEfforts: ['medium', 'high'], sharedReasoningEfforts: ['high'] }]]);
  const [cell] = replayCases('cline', row, [{ router: { modelGroupId: 'router' }, dialect, levels: ['medium', 'high'], group }], declared);
  assert.equal(cell.coverage, 'Group controls');
  const setup = cell.row.clientProfiles[dialect];
  assert.deepEqual(setup.reasoningEfforts, ['high']);
  assert.equal(setup.sharedReasoningEfforts, undefined);
});

test('a Group controls replay narrows the efforts the members not fixed at max share to the router levels', () => {
  const dialect = CLIENT_DIALECTS.messages;
  const profile = { providerDialectIds: [dialect], reasoningModes: [], fidelityModes: ['best_effort'], toolNamespaceModes: ['best_effort'],
    functionTools: true };
  const group = { groupId: 'messages', publicModelId: 'fixture/only', deploymentIds: ['only', 'fixed'], capabilities: [],
    operations: [{ providerDialectId: dialect, fidelityAdmission: { degradationDecisions: [] } }] };
  const row = { id: 'fixture/router', kind: 'model-group', clientDialects: [dialect], clientProfiles: { [dialect]: { ...profile, reasoningEfforts: ['minimal'] } } };
  // A member fixed at max narrows the shared efforts to max; the router ranks only low and max.
  const declared = new Map([['messages', { ...profile, reasoningEfforts: ['low', 'high', 'max'], sharedReasoningEfforts: ['max'], setupReasoningEfforts: ['low', 'high', 'max'] }]]);
  const [cell] = replayCases('claude-code', row, [{ router: { modelGroupId: 'router' }, dialect, levels: ['low', 'max'], group }], declared);
  assert.equal(cell.coverage, 'Group controls');
  const setup = cell.row.clientProfiles[dialect];
  assert.deepEqual([setup.reasoningEfforts, setup.setupReasoningEfforts], [['max'], ['low', 'max']]);
});

test('a native Responses route lacking cached search gets a refusal check until its capability or projection changes', () => {
  const target = options => replayInventory('codex', { responses: [] }, options)[0];
  assert.equal(target().refusalModel, 'fixture/only');
  assert.match(target().id, /unsupported cached search/u);
  for (const capability of ['tools.web-search', 'tools.cached-web-search']) {
    assert.equal(target({ capabilities: [capability] }).refusalModel, undefined);
  }
  const projection = { when: { semanticFeatureId: 'operational.hosted-tool-access' },
    action: 'approximate', clientDialectId: CLIENT_DIALECTS.responses };
  for (const degradationId of ['drop-closed-hosted-web-search', 'translate-hosted-web-search']) {
    assert.equal(target({ projections: [{ ...projection, degradationId }] }).refusalModel, 'fixture/only');
  }
  assert.equal(target({ projections: [{ ...projection, degradationId: 'translate-cached-web-search' }] }).refusalModel, undefined);
});
