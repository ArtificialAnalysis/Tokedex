import assert from 'node:assert/strict';
import { it } from 'vitest';
import type { CompiledModelGroupStrategy } from '@tokedex/provider-configuration';
import { testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { resolveShadowRouterPool, type RouterSelectionFacts } from './shadow-router.js';

const projectionContract = testCatalogue().compiled.deploymentGroups[0]!.projectionContract;
const dialect = projectionContract.clientDialectId;
const strategy: CompiledModelGroupStrategy = {
  modelGroupStrategyId: 'model-group.sample', modelGroupStrategyVersion: '1', strategyDigest: 'sha256:' + 'a'.repeat(64),
  language: 'strategy-tree.v1', facts: { intelligence: { metric: 'sample.index' } },
  strategy: { pipeline: [{ sort: [{ intelligence: 'desc' }] }] }, maximumNativeAttempts: 5, fallbackEligibleFailureClasses: ['timeout'],
};
const group = (id: string, modelId: string) => ({ groupId: id, canonicalModelId: modelId, clientDialectId: dialect, enabled: true,
  projectionContract, capabilities: ['conversation.history'], deploymentIds: [modelId], totalNativeAttemptCeiling: 1, publicModelId: id });
const shown = (modelId: string, variantId = 'best') => ({ modelId, variantId, coverage: 'reviewed' as const, shownOnAaSite: true, deprecated: false });
const candidates = ['aster', 'birch'];
const fixture = {
  definition: { modelGroupId: 'example-router', publicModelId: 'example/router', enabled: true, discovery: { listed: true }, maxRequestNativeAttempts: 3,
    fallbackEligibleFailureClasses: ['timeout' as const], clientDialectIds: [dialect], strategyRef: { modelGroupStrategyId: strategy.modelGroupStrategyId, modelGroupStrategyVersion: strategy.modelGroupStrategyVersion } },
  strategy, tree: strategy,
  groups: new Map(candidates.map((modelId) => [`own-${modelId}`, group(`own-${modelId}`, modelId)])),
  deployments: new Map(candidates.map((modelId) => [modelId, { endpointId: modelId, modelId, limits: { contextWindowTokens: 2048 } }])),
  modelGroupIds: new Set<string>(),
  facts: { revisionInputs: { catalogueRevision: 'test', configurationContentDigest: 'test', modelMetadataContentDigest: 'test' },
    variants: candidates.toReversed().map((id) => shown(id)), endpoints: candidates.map((endpointId) => ({ endpointId, keptSourceDeleted: false })) },
  metadata: { variants: () => ['best', 'other'].map((variantId) => ({ variantId, effort: null, reasoning: false, intelligenceIndex: null, costPerTask: null, timePerTask: null })),
    intelligence: () => ({ value: 50, estimated: false }), costPerTask: () => null, timePerTask: () => null },
};


it('distinguishes a false display fact from missing and multiple displayed variants', () => {
  const run = (variants: RouterSelectionFacts['variants']) => resolveShadowRouterPool({ ...fixture, facts: { ...fixture.facts, variants } });
  assert.equal(run([shown('aster'), { ...shown('birch'), shownOnAaSite: false }]).state, 'resolved');
  for (const variants of [[shown('aster'), { modelId: 'birch', variantId: 'best', coverage: 'missing' as const }],
    [shown('aster'), shown('aster', 'other')], [shown('aster'), { ...shown('birch'), shownOnAaSite: false, deprecated: 'conflicting' as const }]]) {
    const result = run(variants);
    assert.equal(result.state, 'unavailable');
    assert.equal(result.code, 'selection-facts');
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
  resolveShadowRouterPool({ ...fixture, definition: { ...fixture.definition, clientDialectIds }, groups: new Map(groups.map((entry) => [entry.groupId, entry])) });

it('never binds or counts a capability-only Group on any dialect, so it cannot hide a model', () => {
  for (const [clientDialectId, own, capability] of [[chat, chatOwn, chatCapability], [nonChat, messagesOwn, messagesCapability]] as const) {
    const result = resolveOn([clientDialectId], [own, capability]);
    assert.equal(result.state, 'resolved');
    assert.deepEqual(result.row.clientDialects[0]!.candidates, [{ modelId: 'aster', groupId: own.groupId }]);
    assert.deepEqual(result.ambiguities, []);
  }
});


it('excludes an own Group containing even one kept deployment and excludes missing or estimated facts', () => {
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
});

it('refuses actual contract mismatch even under the same name and version', () => {
  const birch = group('own-birch', 'birch');
  const groups = new Map(fixture.groups).set(birch.groupId, { ...birch, projectionContract: { ...projectionContract, requestContractId: 'another-request' } });
  const result = resolveShadowRouterPool({ ...fixture, groups });
  assert.equal(result.state, 'unavailable');
  assert.equal(result.code, 'incompatible-groups');
});

const fact = (modelId: string, variantId: string, overrides: { shownOnAaSite?: boolean; deprecated?: boolean | null } = {}) =>
  ({ modelId, variantId, coverage: 'reviewed' as const, shownOnAaSite: false, deprecated: false, ...overrides });
const measured = (variantId: string, effort: 'low' | 'high' | 'xhigh' | null, reasoning = true) =>
  ({ variantId, effort, reasoning, intelligenceIndex: null, costPerTask: null, timePerTask: null });

it('admits models the site does not display, ranked at the displayed or highest-effort current variant', () => {
  const pool = ['aster', 'birch', 'cedar', 'dogwood', 'elm'];
  const known: Record<string, ReturnType<typeof measured>[]> = {
    // Displayed wins even over a higher current effort.
    aster: [measured('aster-high', 'high'), measured('aster-xhigh', 'xhigh')],
    // The highest AA effort wins over a lower one and reasoning-off; a deprecated higher effort does not count.
    birch: [measured('birch-off', null, false), measured('birch-low', 'low'), measured('birch-high', 'high'), measured('birch-xhigh', 'xhigh')],
    // Two current variants at the same top effort leave no single variant to rank at.
    cedar: [measured('cedar-a', 'high'), measured('cedar-b', 'high')],
    // A single current variant ranks there whatever its effort.
    dogwood: [measured('dogwood-only', null, false)],
    elm: [measured('elm-old', 'high')],
  };
  const facts = { ...fixture.facts,
    variants: [fact('aster', 'aster-high', { shownOnAaSite: true }), fact('aster', 'aster-xhigh'),
      fact('birch', 'birch-off'), fact('birch', 'birch-low'), fact('birch', 'birch-high'), fact('birch', 'birch-xhigh', { deprecated: true }),
      fact('cedar', 'cedar-a'), fact('cedar', 'cedar-b'), fact('dogwood', 'dogwood-only'), fact('elm', 'elm-old', { deprecated: true })],
    endpoints: pool.map((endpointId) => ({ endpointId, keptSourceDeleted: false })) };
  const result = resolveShadowRouterPool({ ...fixture, facts,
    groups: new Map(pool.map((modelId) => [`own-${modelId}`, group(`own-${modelId}`, modelId)])),
    deployments: new Map(pool.map((modelId) => [modelId, { endpointId: modelId, modelId, limits: { contextWindowTokens: 2048 } }])),
    metadata: { ...fixture.metadata, variants: (modelId: string) => known[modelId] } });
  assert.equal(result.state, 'resolved');
  assert.deepEqual(result.row.models.map((member) => [member.modelId, member.rankingVariantId]),
    [['aster', 'aster-high'], ['birch', 'birch-high'], ['dogwood', 'dogwood-only']]);
  assert.deepEqual(result.exclusions, [
    { modelId: 'cedar', causeDialectIds: [dialect], reason: 'no-ranking-variant' },
    { modelId: 'elm', causeDialectIds: [dialect], reason: 'no-current-variant' },
  ]);
});


it('fails closed when no site-displayed member survives to set the existing capabilities', () => {
  const result = resolveShadowRouterPool({ ...fixture, facts: { ...fixture.facts, variants: candidates.map((modelId) => fact(modelId, 'best')) } });
  assert.equal(result.state, 'unavailable');
  assert.equal(result.code, 'policy');
});



it('leaves out a model lacking a capability the displayed members share, so admitting it removes none', () => {
  const pool = ['aster', 'birch', 'cedar', 'dogwood'];
  // aster and birch are displayed and both have reasoning.control; dogwood lacks a capability only aster has.
  const capabilities: Record<string, string[]> = {
    aster: ['conversation.history', 'reasoning.control', 'input.file'], birch: ['conversation.history', 'reasoning.control'],
    cedar: ['conversation.history'], dogwood: ['conversation.history', 'reasoning.control'],
  };
  const groups = new Map(pool.map((modelId) => [`own-${modelId}`, { ...group(`own-${modelId}`, modelId), capabilities: capabilities[modelId]! }]));
  const result = resolveShadowRouterPool({ ...fixture, groups,
    deployments: new Map(pool.map((modelId) => [modelId, { endpointId: modelId, modelId, limits: { contextWindowTokens: 2048 } }])),
    facts: { ...fixture.facts, variants: pool.map((modelId) => fact(modelId, 'best', { shownOnAaSite: modelId === 'aster' || modelId === 'birch' })),
      endpoints: pool.map((endpointId) => ({ endpointId, keptSourceDeleted: false })) } });
  assert.equal(result.state, 'resolved');
  assert.deepEqual(result.row.models.map((member) => member.modelId), ['aster', 'birch', 'dogwood']);
  assert.deepEqual(result.row.clientDialects[0]!.capabilities, ['conversation.history', 'reasoning.control']);
  assert.deepEqual(result.exclusions, [{ modelId: 'cedar', causeDialectIds: [dialect], reason: 'capability', lackingCapabilities: { [dialect]: ['reasoning.control'] } }]);
});


it('admits a per-effort member only when some current measured variant passes the router filter, so levels nest', () => {
  const pool = ['aster', 'birch', 'cedar', 'dogwood'];
  // Invented scores per variant. birch's best is at a variant the site does not display.
  const scores: Record<string, Record<string, number>> = {
    aster: { 'aster-low': 30, 'aster-high': 72 }, birch: { 'birch-low': 61, 'birch-high': 44 },
    cedar: { 'cedar-low': 22, 'cedar-high': 48 }, dogwood: { 'dogwood-low': 9, 'dogwood-high': 19 },
  };
  const level = (threshold: number) => {
    const tree = { ...strategy, strategy: { pipeline: [{ filter: { intelligence: { '>=': threshold } } }, { sort: [{ intelligence: 'desc' as const }] }] } };
    const result = resolveShadowRouterPool({ ...fixture, tree, strategy: tree,
      definition: { ...fixture.definition, perEffort: true },
      groups: new Map(pool.map((modelId) => [`own-${modelId}`, group(`own-${modelId}`, modelId)])),
      deployments: new Map(pool.map((modelId) => [modelId, { endpointId: modelId, modelId, limits: { contextWindowTokens: 2048 } }])),
      facts: { ...fixture.facts,
        variants: pool.flatMap((modelId) => [fact(modelId, `${modelId}-low`), fact(modelId, `${modelId}-high`, { shownOnAaSite: true })]),
        endpoints: pool.map((endpointId) => ({ endpointId, keptSourceDeleted: false })) },
      metadata: { ...fixture.metadata, variants: (modelId: string) => [measured(`${modelId}-low`, 'low'), measured(`${modelId}-high`, 'high')],
        intelligence: (modelId: string, variantId: string) => ({ value: scores[modelId]![variantId]!, estimated: false }) } });
    assert.equal(result.state, 'resolved', String(threshold));
    return { members: result.row.models.map((member) => member.modelId), filtered: result.exclusions.filter((entry) => entry.reason === 'filter').map((entry) => entry.modelId) };
  };
  assert.deepEqual(level(70), { members: ['aster'], filtered: ['birch', 'cedar', 'dogwood'] });
  assert.deepEqual(level(55), { members: ['aster', 'birch'], filtered: ['cedar', 'dogwood'] });
  assert.deepEqual(level(25), { members: ['aster', 'birch', 'cedar'], filtered: ['dogwood'] });
});

it('admits a per-effort member under a cost ceiling only when some current measured variant costs at most the ceiling', () => {
  const pool = ['aster', 'birch', 'cedar'];
  // Invented USD per variant. birch is cheap only at a variant the site does not display; aster's displayed variant sits on the ceiling of 2.
  const usd: Record<string, Record<string, string>> = {
    aster: { 'aster-low': '2.5', 'aster-high': '2' }, birch: { 'birch-low': '0.7', 'birch-high': '6' }, cedar: { 'cedar-low': '2.5', 'cedar-high': '3.5' },
  };
  const ceiling = (n: number) => {
    const tree = { ...strategy, facts: { ...strategy.facts, 'cost-per-task': { metric: 'sample.index' } },
      strategy: { pipeline: [{ filter: { 'cost-per-task': { '<=': n } } }, { sort: [{ intelligence: 'desc' as const }] }] } };
    const result = resolveShadowRouterPool({ ...fixture, tree, strategy: tree,
      definition: { ...fixture.definition, perEffort: true },
      groups: new Map(pool.map((modelId) => [`own-${modelId}`, group(`own-${modelId}`, modelId)])),
      deployments: new Map(pool.map((modelId) => [modelId, { endpointId: modelId, modelId, limits: { contextWindowTokens: 2048 } }])),
      facts: { ...fixture.facts,
        variants: pool.flatMap((modelId) => [fact(modelId, `${modelId}-low`), fact(modelId, `${modelId}-high`, { shownOnAaSite: true })]),
        endpoints: pool.map((endpointId) => ({ endpointId, keptSourceDeleted: false })) },
      metadata: { ...fixture.metadata, variants: (modelId: string) => [measured(`${modelId}-low`, 'low'), measured(`${modelId}-high`, 'high')],
        costPerTask: (modelId: string, variantId: string) => ({ usd: usd[modelId]![variantId]! }) } });
    assert.equal(result.state, 'resolved', String(n));
    return { members: result.row.models.map((member) => member.modelId), filtered: result.exclusions.filter((entry) => entry.reason === 'filter').map((entry) => entry.modelId) };
  };
  assert.deepEqual(ceiling(1), { members: ['birch'], filtered: ['aster', 'cedar'] });
  assert.deepEqual(ceiling(2), { members: ['aster', 'birch'], filtered: ['cedar'] });
  assert.deepEqual(ceiling(4), { members: ['aster', 'birch', 'cedar'], filtered: [] });
});

it('leaves out a reviewed excluded model with its reason, and refuses a stale exclusion', () => {
  const run = (excludedModels: { modelId: string; reason: string }[]) => resolveShadowRouterPool({ ...fixture, definition: { ...fixture.definition, excludedModels } });
  const result = run([{ modelId: 'birch', reason: 'invented review reason' }]);
  assert.equal(result.state, 'resolved');
  assert.deepEqual(result.row.models.map((member) => member.modelId), ['aster']);
  assert.ok(!('excludedModels' in result.row));
  assert.deepEqual(result.exclusions, [{ modelId: 'birch', causeDialectIds: [dialect], reason: 'excluded', note: 'invented review reason' }]);
  for (const stale of [[{ modelId: 'cedar', reason: 'x' }], [{ modelId: 'birch', reason: 'x' }, { modelId: 'birch', reason: 'y' }]]) {
    const refused = run(stale);
    assert.equal(refused.state, 'unavailable');
    assert.equal(refused.code, 'policy');
  }
});
