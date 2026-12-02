import assert from 'node:assert/strict';
import { test } from 'vitest';

import type { CatalogueContents } from './catalogue-file.js';
import { testCatalogue } from './catalogue-file.fixtures.js';
import {
  modelGroupTraits,
  selectGroup,
  selectGroups,
  selectModelGroup,
  selectModelGroups,
  traits,
  type GroupView,
  type ModelGroupView,
  type Trait,
} from './catalogue-traits.fixtures.js';

const catalogue = testCatalogue();
const every = { allowEmpty: true, includeInactive: true } as const;
const groupIds = (...wanted: Trait<GroupView>[]) => selectGroups(catalogue, ...wanted, every).map((view) => view.group.groupId);
const groupNamed = (groupId: string) => selectGroups(catalogue, every).find((view) => view.group.groupId === groupId)!;

/** A mutable copy of the test catalogue with some Groups or ModelGroups disabled. */
function withDisabled(groupIdsToDisable: readonly string[], modelGroupIdsToDisable: readonly string[] = []): CatalogueContents {
  const copy = structuredClone(catalogue) as { -readonly [Key in keyof CatalogueContents]: CatalogueContents[Key] } & { compiled: any };
  for (const group of copy.compiled.deploymentGroups) if (groupIdsToDisable.includes(group.groupId)) group.enabled = false;
  for (const modelGroup of copy.compiled.modelGroups ?? []) if (modelGroupIdsToDisable.includes(modelGroup.modelGroupId)) modelGroup.enabled = false;
  return copy;
}

/** A Group whose deployments come from several real Groups, so `every` and `some` traits disagree on it. */
function mixed(...groupIdsToMerge: string[]): GroupView {
  const views = groupIdsToMerge.map(groupNamed);
  return { group: views[0]!.group, deployments: views.flatMap((view) => view.deployments) };
}



/** The test catalogue with one Endpoint's prices removed; generation refuses a served unpriced Endpoint, so only a copy has one. */
const UNPRICED_ENDPOINT_ID = 'openai-chat-completions--fixture-openai-chat-spare';
const withOneUnpriced: CatalogueContents = {
  ...catalogue,
  modelMetadata: { ...catalogue.modelMetadata!, endpoints: catalogue.modelMetadata!.endpoints.filter((endpoint) => endpoint.endpointId !== UNPRICED_ENDPOINT_ID) },
};


test('limit and wire traits select exactly their Groups, and need every deployment to agree', () => {
  assert.deepEqual(groupIds(traits.noContextWindow), [
    'anthropic-fixture-google-no-context-window-messages', 'google-fixture-google-no-context-window-generate-content',
    'openai-chat-fixture-google-no-context-window', 'openai-responses-fixture-google-no-context-window',
  ]);
  assert.equal(groupIds(traits.contextWindow).length + groupIds(traits.noContextWindow).length, groupIds().length);
  const halfWindow = mixed('google-fixture-google-no-context-window-generate-content', 'google-fixture-google-thinking-budget-generate-content');
  assert.equal(traits.contextWindow.test(halfWindow, catalogue), false);
  assert.equal(traits.noContextWindow.test(halfWindow, catalogue), false);

  const accepted = traits.messagesWire('thinkingBlock', 'accepted');
  assert.deepEqual(groupIds(accepted), [
    'anthropic-fixture-anthropic-manual-budget-alias-messages', 'openai-chat-fixture-anthropic-manual-budget', 'openai-responses-fixture-anthropic-manual-budget',
  ]);
  assert.equal(accepted.test(mixed('anthropic-fixture-anthropic-manual-budget-alias-messages', 'anthropic-fixture-anthropic-adaptive-messages'), catalogue), false);
});

test('served needs an enabled Group with an enabled deployment', () => {
  assert.equal(groupIds(traits.served).length, groupIds().length);
  const several = groupNamed(groupIds(traits.crossHost)[0]!);
  assert.equal(traits.served.test({ ...several, group: { ...several.group, enabled: false } }, catalogue), false);
  assert.equal(traits.served.test({ ...several, deployments: several.deployments.map((deployment) => ({ ...deployment, enabled: false })) }, catalogue), false);
  const [first, ...rest] = several.deployments;
  assert.ok(rest.length > 0);
  assert.equal(traits.served.test({ ...several, deployments: [{ ...first!, enabled: false }, ...rest] }, catalogue), true);
});

test('plural selections refuse zero matches naming every trait, unless the caller allows none', () => {
  assert.throws(() => selectGroup(catalogue, traits.manualThinking, traits.onProvider('xai')), /no Group with: manual thinking budget, on provider xai/u);
  assert.throws(() => selectGroups(catalogue, traits.manualThinking, traits.onProvider('xai')), /no Group with: manual thinking budget, on provider xai/u);
  assert.deepEqual(selectGroups(catalogue, traits.manualThinking, traits.onProvider('xai'), { allowEmpty: true }), []);
  assert.throws(() => selectModelGroup(catalogue, modelGroupTraits.modelGroupStrategy('model-group.none.v1')), /no ModelGroup with: strategy model-group.none.v1/u);
  assert.throws(() => selectModelGroups(catalogue, modelGroupTraits.modelGroupStrategy('model-group.none.v1')), /no ModelGroup with: strategy model-group.none.v1/u);
  assert.deepEqual(selectModelGroups(catalogue, modelGroupTraits.modelGroupStrategy('model-group.none.v1'), { allowEmpty: true }), []);
  assert.throws(() => selectGroup(catalogue, traits.manualThinking, { allowEmpty: true }, traits.onProvider('xai')), /no Group with/u);
});

test('selectors pick served entries by default, skipping a disabled first match, and name a served refusal', () => {
  const adaptiveChat = [traits.adaptiveThinking, traits.onClientDialect('openai.chat-completions')];
  const [first, second] = selectGroups(catalogue, ...adaptiveChat);
  const authority = withDisabled([first!.group.groupId]);
  assert.equal(selectGroup(authority, ...adaptiveChat).group.groupId, second!.group.groupId);
  assert.equal(selectGroup(authority, ...adaptiveChat, { includeInactive: true }).group.groupId, first!.group.groupId);
  assert.ok(!selectGroups(authority, ...adaptiveChat).some((view) => view.group.groupId === first!.group.groupId));

  const manual = selectGroups(catalogue, traits.manualThinking).map((view) => view.group.groupId);
  const noneServed = withDisabled(manual);
  assert.throws(() => selectGroup(noneServed, traits.manualThinking), /no served Group with: manual thinking budget/u);
  assert.throws(() => selectGroups(noneServed, traits.manualThinking), /no served Group with: manual thinking budget/u);
  assert.deepEqual(selectGroups(noneServed, traits.manualThinking, { includeInactive: true }).map((view) => view.group.groupId), manual);

  const [firstModelGroup, secondModelGroup] = selectModelGroups(catalogue);
  const modelGroupsOff = withDisabled([], [firstModelGroup!.modelGroup.modelGroupId]);
  assert.equal(selectModelGroup(modelGroupsOff).modelGroup.modelGroupId, secondModelGroup!.modelGroup.modelGroupId);
  assert.equal(selectModelGroup(modelGroupsOff, { includeInactive: true }).modelGroup.modelGroupId, firstModelGroup!.modelGroup.modelGroupId);
  const allOff = withDisabled([], selectModelGroups(catalogue).map((view) => view.modelGroup.modelGroupId));
  assert.throws(() => selectModelGroup(allOff), /no served ModelGroup with: no traits/u);
});

test('ModelGroup traits select by strategy, and tell every candidate from some candidate', () => {
  const strategies = (catalogue.compiled.modelGroups ?? []).map((group) => group.modelGroupStrategy.modelGroupStrategyId);
  for (const strategyId of new Set(strategies)) {
    const view = selectModelGroup(catalogue, modelGroupTraits.modelGroupStrategy(strategyId));
    assert.equal(view.modelGroup.modelGroupStrategy.modelGroupStrategyId, strategyId);
    assert.deepEqual(view.candidates.map((candidate) => candidate.group.groupId),
      view.modelGroup.clientDialects.flatMap((dialect) => dialect.candidates.map((candidate) => candidate.groupId)));
  }
  const real = selectModelGroup(catalogue, modelGroupTraits.everyCandidate(traits.priced));
  const someUnpriced: ModelGroupView = { ...real, candidates: [...real.candidates, groupNamed('openai-fixture-openai-chat-spare-chat')] };
  assert.equal(modelGroupTraits.everyCandidate(traits.priced).test(someUnpriced, withOneUnpriced), false);
  assert.equal(modelGroupTraits.someCandidate(traits.unpriced).test(someUnpriced, withOneUnpriced), true);
  assert.equal(modelGroupTraits.someCandidate(traits.unpriced).test(real, withOneUnpriced), false);
});
