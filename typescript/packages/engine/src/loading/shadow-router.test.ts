import assert from 'node:assert/strict';
import { it } from 'vitest';
import type { CompiledModelGroupStrategy } from '@tokedex/provider-configuration';
import { testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { projectionContractJson } from '@tokedex/provider-configuration/model-group-projection';
import { resolveShadowRouterPool } from './shadow-router.js';

const projectionContract = testCatalogue().compiled.deploymentGroups[0]!.projectionContract;
const dialect = projectionContract.clientDialectId;
const strategy: CompiledModelGroupStrategy = {
  modelGroupStrategyId: 'model-group.sample', modelGroupStrategyVersion: '1', strategyDigest: 'sha256:' + 'a'.repeat(64),
  language: 'strategy-tree.v1', facts: { intelligence: { metric: 'sample.index' } },
  strategy: { pipeline: [{ sort: [{ intelligence: 'desc' }] }] }, maximumNativeAttempts: 5, fallbackEligibleFailureClasses: ['timeout'],
};
const group = (id: string, modelId: string) => ({ groupId: id, canonicalModelId: modelId, clientDialectId: dialect, enabled: true,
  projectionContract, capabilities: ['conversation.history'], deploymentIds: [modelId], totalNativeAttemptCeiling: 1, publicModelId: id });
const measured = (variantId: string, effort: 'low' | 'high' | 'xhigh' | null, reasoning = true) =>
  ({ variantId, effort, reasoning, intelligenceIndex: null, costPerTask: null, timePerTask: null });
const candidates = ['aster', 'birch'];
const lifecycle = (models: readonly string[]) => models.map((endpointId) => ({ endpointId, keptSourceDeleted: false }));
const deploymentsOf = (models: readonly string[]) => new Map(models.map((modelId) => [modelId, { endpointId: modelId, modelId, limits: { contextWindowTokens: 2048 } }]));
const fixture = {
  definition: { modelGroupId: 'example-router', publicModelId: 'example/router', enabled: true, discovery: { listed: true }, maxRequestNativeAttempts: 3,
    fallbackEligibleFailureClasses: ['timeout' as const], clientDialectIds: [dialect], capabilities: { [dialect]: ['conversation.history'] },
    strategyRef: { modelGroupStrategyId: strategy.modelGroupStrategyId, modelGroupStrategyVersion: strategy.modelGroupStrategyVersion } },
  strategy, tree: strategy,
  groups: new Map(candidates.map((modelId) => [`own-${modelId}`, group(`own-${modelId}`, modelId)])),
  deployments: deploymentsOf(candidates),
  modelGroupIds: new Set<string>(),
  facts: { revisionInputs: { catalogueRevision: 'test', configurationContentDigest: 'test', modelMetadataContentDigest: 'test' }, endpoints: lifecycle(candidates) },
  metadata: { variants: () => [measured('low', 'low'), measured('high', 'high')],
    intelligence: () => ({ value: 50, estimated: false }), costPerTask: () => null, timePerTask: () => null },
};
const pool = (models: readonly string[]) => ({ groups: new Map(models.map((modelId) => [`own-${modelId}`, group(`own-${modelId}`, modelId)])),
  deployments: deploymentsOf(models), facts: { ...fixture.facts, endpoints: lifecycle(models) } });

it('sorts canonical membership per dialect, joins by admitted ID, pins no variant and clamps the reviewed cap to capacity', () => {
  const result = resolveShadowRouterPool(fixture);
  assert.equal(result.state, 'resolved');
  assert.equal(result.row.candidateCoverage, 'per-dialect');
  assert.deepEqual(result.row.models, [
    { modelId: 'aster', deploymentGroups: [{ clientDialectId: dialect, groupId: 'own-aster' }] },
    { modelId: 'birch', deploymentGroups: [{ clientDialectId: dialect, groupId: 'own-birch' }] },
  ]);
  assert.equal(result.row.maxRequestNativeAttempts, 2);
  assert.equal(result.row.clientDialects[0]!.contextWindowTokens, 2048);
});

it('refuses a router whose declared capabilities do not name exactly its client dialects', () => {
  for (const capabilities of [{}, { [dialect]: [], 'example.other': [] }]) {
    const result = resolveShadowRouterPool({ ...fixture, definition: { ...fixture.definition, capabilities } });
    assert.equal(result.state, 'unavailable');
    assert.equal(result.code, 'policy');
  }
});


const chat = 'openai.chat-completions';
const nonChat = 'example.messages';
const onDialect = (id: string, modelId: string, clientDialectId: string) => ({
  ...group(id, modelId), clientDialectId, projectionContract: { ...projectionContract, clientDialectId },
});
const chatOwn = onDialect('aster-chat', 'aster', chat);
const messagesOwn = onDialect('aster-messages', 'aster', nonChat);
const chatCapability = { ...onDialect('aster-chat-file', 'aster', chat), addressable: false as const };
const messagesCapability = { ...onDialect('aster-messages-file', 'aster', nonChat), addressable: false as const };
const resolveOn = (clientDialectIds: string[], groups: (ReturnType<typeof onDialect> & { addressable?: false })[]) =>
  resolveShadowRouterPool({ ...fixture, definition: { ...fixture.definition, clientDialectIds,
    capabilities: Object.fromEntries(clientDialectIds.map((id) => [id, ['conversation.history']])) },
  groups: new Map(groups.map((entry) => [entry.groupId, entry])) });

it('never binds or counts a capability-only Group on any dialect, so it cannot hide a model', () => {
  for (const [clientDialectId, own, capability] of [[chat, chatOwn, chatCapability], [nonChat, messagesOwn, messagesCapability]] as const) {
    const result = resolveOn([clientDialectId], [own, capability]);
    assert.equal(result.state, 'resolved');
    assert.deepEqual(result.row.clientDialects[0]!.candidates, [{ modelId: 'aster', groupId: own.groupId }]);
    assert.deepEqual(result.ambiguities, []);
  }
  const unbound = resolveOn([chat], [chatCapability]);
  assert.equal(unbound.state, 'unavailable');
  assert.equal(unbound.code, 'no-candidates');
});

it('makes a model a member on each dialect it is served on, and serves only the dialects some member qualifies on', () => {
  const birchChat = onDialect('birch-chat', 'birch', chat);
  const result = resolveOn([chat, nonChat], [chatOwn, messagesOwn, birchChat]);
  assert.equal(result.state, 'resolved');
  assert.deepEqual(result.row.models, [
    { modelId: 'aster', deploymentGroups: [{ clientDialectId: nonChat, groupId: 'aster-messages' }, { clientDialectId: chat, groupId: 'aster-chat' }] },
    { modelId: 'birch', deploymentGroups: [{ clientDialectId: chat, groupId: 'birch-chat' }] },
  ]);
  assert.deepEqual(result.row.clientDialects.map((entry) => [entry.clientDialectId, entry.candidates.map((candidate) => candidate.modelId)]),
    [[nonChat, ['aster']], [chat, ['aster', 'birch']]]);
  assert.deepEqual(result.exclusions, [], 'a model not served on a dialect is not excluded there, only absent');
  const chatOnly = resolveOn([chat, nonChat], [birchChat]);
  assert.equal(chatOnly.state, 'resolved');
  assert.deepEqual(chatOnly.row.clientDialects.map((entry) => entry.clientDialectId), [chat]);
});

it('leaves an ambiguous model out only on the dialect with two own Groups', () => {
  const result = resolveOn([chat, nonChat], [chatOwn, onDialect('aster-chat-2', 'aster', chat), messagesOwn]);
  assert.equal(result.state, 'resolved');
  assert.deepEqual(result.row.models, [{ modelId: 'aster', deploymentGroups: [{ clientDialectId: nonChat, groupId: 'aster-messages' }] }]);
  assert.deepEqual(result.ambiguities, [{ modelId: 'aster', clientDialectId: chat, groupIds: ['aster-chat', 'aster-chat-2'] }]);
});

it('selects the reviewed public address when two Groups serve the same release', () => {
  const alternate = { ...group('alternate', 'aster'), publicModelId: 'fixture/alternate' };
  const result = resolveShadowRouterPool({ ...fixture,
    groups: new Map([...fixture.groups, [alternate.groupId, alternate]]),
    definition: { ...fixture.definition, preferredAddresses: { aster: fixture.groups.get('own-aster')!.publicModelId } },
  });
  assert.equal(result.state, 'resolved');
  assert.deepEqual(result.row.models.find((member) => member.modelId === 'aster')?.deploymentGroups,
    [{ clientDialectId: dialect, groupId: 'own-aster' }]);
  assert.deepEqual(result.ambiguities, []);
});

it('holds a reviewed model out on every dialect it serves and refuses an invalid hold', () => {
  const heldModels = [{ modelId: 'aster', reason: 'Recording follows.' }];
  const result = resolveShadowRouterPool({ ...fixture, definition: { ...fixture.definition, heldModels } });
  assert.equal(result.state, 'resolved');
  assert.deepEqual(result.row.models.map((member) => member.modelId), ['birch']);
  assert.deepEqual(result.exclusions, [{ modelId: 'aster', causeDialectIds: [dialect], reason: 'held' }]);
  assert.equal('heldModels' in result.row, false);
  for (const invalid of [[...heldModels, ...heldModels], [{ modelId: 'aster', reason: ' ' }], [{ modelId: '', reason: 'Recording follows.' }]]) {
    const refused = resolveShadowRouterPool({ ...fixture, definition: { ...fixture.definition, heldModels: invalid } });
    assert.equal(refused.state, 'unavailable');
    assert.equal(refused.code, 'policy');
  }
});

it('leaves a retired own Group out on its dialect and excludes a model without a measured score', () => {
  const groups = new Map(fixture.groups).set('own-aster', { ...group('own-aster', 'aster'), deploymentIds: ['aster', 'old-aster'] });
  const deployments = new Map(fixture.deployments).set('old-aster', { ...fixture.deployments.get('aster')!, endpointId: 'old-aster' });
  const facts = { ...fixture.facts, endpoints: [...fixture.facts.endpoints, { endpointId: 'old-aster', keptSourceDeleted: true }] };
  const result = resolveShadowRouterPool({ ...fixture, groups, deployments, facts });
  assert.equal(result.state, 'resolved');
  assert.deepEqual(result.row.models.map((member) => member.modelId), ['birch']);
  assert.deepEqual(result.exclusions, [{ modelId: 'aster', causeDialectIds: [dialect], reason: 'retired-endpoint' }]);
  for (const intelligence of [() => null, () => ({ value: 90, estimated: true })]) {
    const withoutMetrics = resolveShadowRouterPool({ ...fixture, metadata: { ...fixture.metadata, intelligence } });
    assert.equal(withoutMetrics.state, 'unavailable');
    assert.equal(withoutMetrics.code, 'no-candidates');
    assert.deepEqual(withoutMetrics.exclusions?.map((entry) => entry.reason), ['missing-metric', 'missing-metric']);
  }
  const unknown = resolveShadowRouterPool({ ...fixture, metadata: { ...fixture.metadata, variants: (modelId: string) => modelId === 'aster' ? undefined : [measured('low', 'low')] } });
  assert.equal(unknown.state, 'resolved');
  assert.deepEqual(unknown.exclusions, [{ modelId: 'aster', causeDialectIds: [dialect], reason: 'no-ranking-variant' }]);
});

it('admits a model the site neither displays nor benchmarks currently: only own Groups and measured metadata decide', () => {
  // No display or deprecation fact reaches the resolver; a model with an own Group and a measured variant is a member.
  const models = ['aster', 'birch', 'cedar'];
  const result = resolveShadowRouterPool({ ...fixture, ...pool(models),
    metadata: { ...fixture.metadata, variants: (modelId: string) => modelId === 'cedar' ? [measured('only', null, false)] : [measured('low', 'low')] } });
  assert.equal(result.state, 'resolved');
  assert.deepEqual(result.row.models.map((member) => member.modelId), models);
});

it('keeps the projection contract most members share on each dialect and leaves the others out there only', () => {
  const models = ['aster', 'birch', 'cedar'];
  const other = { ...projectionContract, requestContractId: 'another-request' };
  const groups = new Map(models.map((modelId) => [`own-${modelId}`, { ...group(`own-${modelId}`, modelId), ...(modelId === 'aster' ? { projectionContract: other } : {}) }]));
  const majority = resolveShadowRouterPool({ ...fixture, ...pool(models), groups });
  assert.equal(majority.state, 'resolved');
  assert.deepEqual(majority.row.models.map((member) => member.modelId), ['birch', 'cedar']);
  assert.deepEqual(majority.exclusions, [{ modelId: 'aster', causeDialectIds: [dialect], reason: 'projection-contract' }]);
  // A tie keeps the contract whose members offer more ranked (model, effort) candidates, then the lexically first.
  const tied = new Map([...groups].filter(([key]) => key !== 'own-cedar'));
  const tie = (variants: (modelId: string) => ReturnType<typeof measured>[]) => resolveShadowRouterPool({ ...fixture, ...pool(['aster', 'birch']), groups: tied,
    metadata: { ...fixture.metadata, variants } });
  const moreRanked = tie((modelId) => modelId === 'aster' ? [measured('low', 'low'), measured('high', 'high')] : [measured('low', 'low')]);
  assert.equal(moreRanked.state, 'resolved');
  assert.deepEqual(moreRanked.row.models.map((member) => member.modelId), ['aster']);
  const evenly = tie(() => [measured('low', 'low')]);
  assert.equal(evenly.state, 'resolved');
  const lexical = projectionContractJson({ projectionContract: other }) < projectionContractJson({ projectionContract }) ? 'aster' : 'birch';
  assert.deepEqual(evenly.row.models.map((member) => member.modelId), [lexical]);
  // On two dialects, a minority contract on one leaves the model a member on the other.
  const groupsOn = models.flatMap((modelId) => [chat, nonChat].map((clientDialectId) => {
    const own = onDialect(`${modelId}-${clientDialectId}`, modelId, clientDialectId);
    return modelId === 'aster' && clientDialectId === chat ? { ...own, projectionContract: { ...own.projectionContract, requestContractId: 'another-request' } } : own;
  }));
  const split = resolveShadowRouterPool({ ...fixture, ...pool(models),
    definition: { ...fixture.definition, clientDialectIds: [chat, nonChat], capabilities: { [chat]: ['conversation.history'], [nonChat]: ['conversation.history'] } },
    groups: new Map(groupsOn.map((entry) => [entry.groupId, entry])) });
  assert.equal(split.state, 'resolved');
  assert.deepEqual(split.row.models[0], { modelId: 'aster', deploymentGroups: [{ clientDialectId: nonChat, groupId: `aster-${nonChat}` }] });
  assert.deepEqual(split.exclusions, [{ modelId: 'aster', causeDialectIds: [chat], reason: 'projection-contract' }]);
});

it('leaves a model out on each dialect where its own Group lacks a capability the router declares there', () => {
  const models = ['aster', 'birch'];
  const groups = models.flatMap((modelId) => [chat, nonChat].map((clientDialectId) => ({ ...onDialect(`${modelId}-${clientDialectId}`, modelId, clientDialectId),
    capabilities: modelId === 'birch' && clientDialectId === nonChat ? ['conversation.history'] : ['conversation.history', 'reasoning.control', 'input.file'] })));
  const result = resolveShadowRouterPool({ ...fixture, ...pool(models),
    definition: { ...fixture.definition, clientDialectIds: [chat, nonChat], capabilities: { [chat]: ['conversation.history'], [nonChat]: ['conversation.history', 'reasoning.control'] } },
    groups: new Map(groups.map((entry) => [entry.groupId, entry])) });
  assert.equal(result.state, 'resolved');
  assert.deepEqual(result.row.models.map((member) => [member.modelId, member.deploymentGroups.map((entry) => entry.clientDialectId)]),
    [['aster', [nonChat, chat]], ['birch', [chat]]]);
  assert.deepEqual(result.exclusions, [{ modelId: 'birch', causeDialectIds: [nonChat], reason: 'capability', lackingCapabilities: { [nonChat]: ['reasoning.control'] } }]);
  // The router promises at least what it declares, and the members' shared capabilities on top.
  assert.deepEqual(result.row.clientDialects.find((entry) => entry.clientDialectId === nonChat)!.capabilities, ['conversation.history', 'reasoning.control', 'input.file']);
});

it('admits a member only when some measured variant passes the router filter, so levels nest', () => {
  const models = ['aster', 'birch', 'cedar', 'dogwood'];
  // Invented scores per variant.
  const scores: Record<string, Record<string, number>> = {
    aster: { 'aster-low': 30, 'aster-high': 72 }, birch: { 'birch-low': 61, 'birch-high': 44 },
    cedar: { 'cedar-low': 22, 'cedar-high': 48 }, dogwood: { 'dogwood-low': 9, 'dogwood-high': 19 },
  };
  const level = (threshold: number) => {
    const tree = { ...strategy, strategy: { pipeline: [{ filter: { intelligence: { '>=': threshold } } }, { sort: [{ intelligence: 'desc' as const }] }] } };
    const result = resolveShadowRouterPool({ ...fixture, ...pool(models), tree, strategy: tree,
      metadata: { ...fixture.metadata, variants: (modelId: string) => [measured(`${modelId}-low`, 'low'), measured(`${modelId}-high`, 'high')],
        intelligence: (modelId: string, variantId: string) => ({ value: scores[modelId]![variantId]!, estimated: false }) } });
    assert.equal(result.state, 'resolved', String(threshold));
    return { members: result.row.models.map((member) => member.modelId), filtered: result.exclusions.filter((entry) => entry.reason === 'filter').map((entry) => entry.modelId) };
  };
  assert.deepEqual(level(70), { members: ['aster'], filtered: ['birch', 'cedar', 'dogwood'] });
  assert.deepEqual(level(55), { members: ['aster', 'birch'], filtered: ['cedar', 'dogwood'] });
  assert.deepEqual(level(25), { members: ['aster', 'birch', 'cedar'], filtered: ['dogwood'] });
});

it('admits a member under a cost ceiling only when some measured variant costs at most the ceiling', () => {
  const models = ['aster', 'birch', 'cedar'];
  // Invented USD per variant.
  const usd: Record<string, Record<string, string>> = {
    aster: { 'aster-low': '2.5', 'aster-high': '2' }, birch: { 'birch-low': '0.7', 'birch-high': '6' }, cedar: { 'cedar-low': '2.5', 'cedar-high': '3.5' },
  };
  const ceiling = (n: number) => {
    const tree = { ...strategy, facts: { ...strategy.facts, 'cost-per-task': { metric: 'sample.index' } },
      strategy: { pipeline: [{ filter: { 'cost-per-task': { '<=': n } } }, { sort: [{ intelligence: 'desc' as const }] }] } };
    const result = resolveShadowRouterPool({ ...fixture, ...pool(models), tree, strategy: tree,
      metadata: { ...fixture.metadata, variants: (modelId: string) => [measured(`${modelId}-low`, 'low'), measured(`${modelId}-high`, 'high')],
        costPerTask: (modelId: string, variantId: string) => ({ usd: usd[modelId]![variantId]! }) } });
    assert.equal(result.state, 'resolved', String(n));
    return { members: result.row.models.map((member) => member.modelId), filtered: result.exclusions.filter((entry) => entry.reason === 'filter').map((entry) => entry.modelId) };
  };
  assert.deepEqual(ceiling(1), { members: ['birch'], filtered: ['aster', 'cedar'] });
  assert.deepEqual(ceiling(2), { members: ['aster', 'birch'], filtered: ['cedar'] });
  assert.deepEqual(ceiling(4), { members: ['aster', 'birch', 'cedar'], filtered: [] });
});

it('restricts providers only for the selected router member', () => {
  const result = resolveShadowRouterPool({
    ...fixture, definition: { ...fixture.definition, memberProviders: { aster: ['north'] } },
  });
  assert.equal(result.state, 'resolved');
  assert.deepEqual(result.row.models.map(({ modelId, providers }) => [modelId, providers]), [
    ['aster', ['north']], ['birch', undefined],
  ]);
  assert.equal(result.row.providers, undefined);
});
