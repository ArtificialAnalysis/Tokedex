import { singleWireOperation } from '../group-operations.js';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { assertEndpointNative, assertWireApprovals } from '../endpoint-native.js';
import { testArtifact, testCatalogue } from '../catalogue-file.fixtures.js';
import { selectGroup, traits } from '../catalogue-traits.fixtures.js';
import type { MessagesNativeBlock } from './anthropic-messages.js';

const anthropicRules = (testArtifact('adapter-registry.v1.json') as {
  manifests: { adapterId: string; operations: { operationId: string; degradationRules: { degradationId: string }[] }[] }[];
}).manifests.find((manifest) => manifest.adapterId === 'anthropic.messages')!
  .operations.find((operation) => operation.operationId === 'chat.completions')!.degradationRules;

// A decision the compiler would mint from the adapter's reviewed rule for one
// dialect; the catalogue need not approve the approximation anywhere.
function decisionFor(degradationId: string, clientDialectId: string) {
  const rule = anthropicRules.find((entry) => entry.degradationId === degradationId);
  assert.ok(rule !== undefined, degradationId);
  return { ...rule, clientDialectId, reportCarrierId: 'fidelity-report-header' } as never;
}

test('registered approximations require approved degradation only in their client dialects', () => {
  const view = selectGroup(testCatalogue(), traits.onClientDialect('anthropic.messages'), traits.onProviderApi('anthropic-messages'),
    traits.messagesWire('midConversationSystem', 'accepted'), traits.messagesWire('adaptiveThinking', 'accepted'), traits.messagesWire('outputEffort', 'accepted'));
  const original = view.deployments[0]!;
  const group = view.group;
  for (const [capability, degradationId, dialects] of [
    ['midConversationSystem', 'hoist-non-leading-instruction', ['anthropic.messages']],
    ['adaptiveThinking', 'approximate-adaptive-thinking-manual-budget', ['anthropic.messages']],
    ['outputEffort', 'approximate-reasoning-effort-manual-budget', ['anthropic.messages', 'openai.chat-completions', 'openai.responses']],
    ['budgetWithEffort', 'omit-thinking-budget-beside-effort', ['anthropic.messages']],
  ] as const) for (const clientDialectId of ['anthropic.messages', 'openai.chat-completions', 'openai.responses', 'google.generate-content']) {
    const deployment = structuredClone(original);
    Object.assign((deployment.native as MessagesNativeBlock).messagesWire, { [capability]: capability === 'budgetWithEffort' ? 'refused' : 'absent' });
    const candidate = structuredClone(group); candidate.clientDialectId = clientDialectId; candidate.deploymentIds = [deployment.deploymentId];
    singleWireOperation(candidate).fidelityAdmission.degradationDecisions = [];
    const run = () => assertWireApprovals([candidate], [deployment]);
    if ((dialects as readonly string[]).includes(clientDialectId)) assert.throws(run, new RegExp('without approving ' + degradationId));
    else assert.doesNotThrow(run);
    singleWireOperation(candidate).fidelityAdmission.degradationDecisions.push(decisionFor(degradationId, clientDialectId));
    assert.doesNotThrow(run);
  }
});

test('native registration refuses unregistered blocks and permits adapters with no native member', () => {
  assert.doesNotThrow(() => assertEndpointNative(undefined, 'fixture.unregistered', 'Fixture'));
  assert.throws(() => assertEndpointNative({ adapterId: 'fixture.unregistered' }, 'fixture.unregistered', 'Fixture'), /has no registered native schema/);
});



test('the MiniMax Messages adapter carries the same reviewed wire block under its own adapter id', async () => {
  const { readMessagesWire } = await import('./anthropic-messages.js');
  const messagesWire = { midConversationSystem: 'absent', thinkingBlock: 'absent', adaptiveThinking: 'accepted', outputEffort: 'accepted', disabledThinking: 'accepted' };
  assert.doesNotThrow(() => assertEndpointNative({ adapterId: 'minimax.messages', messagesWire }, 'minimax.messages', 'Fixture'));
  assert.throws(() => assertEndpointNative({ adapterId: 'minimax.messages' }, 'minimax.messages', 'Fixture'), /messagesWire/);
  assert.throws(() => assertEndpointNative({ adapterId: 'anthropic.messages', messagesWire }, 'minimax.messages', 'Fixture'), /does not match its ProviderApi manifest/);
  assert.deepEqual(readMessagesWire({ adapterId: 'minimax.messages', messagesWire }), { kind: 'wire', wire: messagesWire });
  assert.deepEqual(readMessagesWire({ adapterId: 'anthropic.messages', messagesWire }), { kind: 'wire', wire: messagesWire });
  assert.deepEqual(readMessagesWire({ adapterId: 'minimax.messages' }), { kind: 'invalid' });
  assert.deepEqual(readMessagesWire({ adapterId: 'fixture.unregistered', messagesWire }), { kind: 'unregistered' });
  assert.deepEqual(readMessagesWire(undefined), { kind: 'unregistered' });
});
