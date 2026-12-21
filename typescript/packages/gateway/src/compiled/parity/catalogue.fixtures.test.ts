import assert from 'node:assert/strict';
import { it } from 'vitest';

import { catalogueDeliveryAccepted, nativePublicProjection } from './catalogue.fixtures.js';

const contract = (projectionContractId: string, clientDialectId: string, ceiling: number) => ({
  projectionContractId, clientDialectId, nativeProtocolId: clientDialectId, nativeOperationId: `${clientDialectId}.create`,
  behaviorCeiling: Array.from({ length: ceiling }, (_, index) => ({ behaviorContractId: `fixture.behavior.${index}` })),
});

it('qualifies through the widest native public projection, and skips a provider dialect no client speaks', () => {
  const contracts = [contract('fixture.chat.narrow', 'fixture.chat', 1), contract('fixture.chat.wide', 'fixture.chat', 3)];
  assert.equal(nativePublicProjection(contracts, { providerDialectId: 'fixture.chat', nativeOperationId: 'fixture.chat.create' }).projectionContractId, 'fixture.chat.wide');
  assert.equal(nativePublicProjection(contracts, { providerDialectId: 'fixture.private-wire', nativeOperationId: 'fixture.private-wire.create' }), 'no-public-client-dialect');
});

it('expects a refusal for a streamed case on a deployment that binds no streaming, and for a message list without history', () => {
  const definitions = [
    { behaviorContractId: 'behavior.fixture.stream.v1', capabilityId: 'streaming.lifecycle' },
    { behaviorContractId: 'behavior.fixture.history.v1', capabilityId: 'conversation.history' },
  ];
  const group = (publicModelId: string, ids: string[]) => ({ groupId: publicModelId, publicModelId, operations: [{ effectiveBehaviorBindings: ids.map((behaviorContractId) => ({ behaviorContractId })) }] });
  const closure = { behaviorContractDefinitions: definitions, deploymentGroups: [
    group('fixture-both', ['behavior.fixture.stream.v1', 'behavior.fixture.history.v1']),
    group('fixture-buffered-only', ['behavior.fixture.history.v1']),
    group('fixture-no-history', ['behavior.fixture.stream.v1']),
  ] } as never;
  const accepted = (model: string, client: string, streamed: boolean) => catalogueDeliveryAccepted(closure, model, client, streamed);
  assert.equal(accepted('fixture-both', 'openai.chat-completions', true), true);
  assert.equal(accepted('fixture-buffered-only', 'openai.chat-completions', false), true);
  assert.equal(accepted('fixture-buffered-only', 'openai.chat-completions', true), false);
  assert.equal(accepted('fixture-buffered-only', 'openai.responses', true), false);
  assert.equal(accepted('fixture-no-history', 'openai.chat-completions', false), false);
  assert.equal(accepted('fixture-no-history', 'openai.responses', true), true);
});
