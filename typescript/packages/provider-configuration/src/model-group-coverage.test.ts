import { validateFixtureCompiled as validateCompiledProviderConfiguration, compileFixtureProviderConfiguration as compileProviderConfiguration } from './compiled-validation.fixtures.js';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import { sealArtifact } from './artifact-digests.js';
import { testCatalogue } from './catalogue-file.fixtures.js';
import { strategyTreeDigest } from './compiler/strategy-identity.js';
import {
  compileWithModelGroups,
  openAiPrices,
  price,
  modelGroupInputs,
  syntheticModelMetadata as sealedModelMetadata,
  testModelId,
  type ModelGroupSpec,
  type SyntheticVariant,
} from './model-group-coverage.fixtures.js';

import type { StrategyTree } from './strategy-tree.js';
import { compiledStrategyTree, parseStrategyTreeValue, indexModelMetadata, evaluateStrategyTree, strategyTreeMemberFacts, type ModelMetadataArtifact } from './index.js';
import type { TenantConfiguration } from './schemas.js';

const COST: ModelGroupSpec = { modelGroupId: 'test-cost', publicModelId: 'test/cost', strategyId: 'model-group.cost.v1', models: ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-openai-responses-native'] };
const QUALITY: ModelGroupSpec = {
  modelGroupId: 'test-quality', publicModelId: 'test/quality', strategyId: 'model-group.quality.v1',
  models: ['fixture/fixture-anthropic-adaptive', 'fixture/fixture-google-thinking-budget'],
  rankingVariants: { 'fixture/fixture-anthropic-adaptive': 'high', 'fixture/fixture-google-thinking-budget': 'default' },
};
const PRICES = openAiPrices({ 'fixture-openai-chat-none-tools': price(1111.11, 2222.22), 'fixture-openai-responses-native': price(3333.33, 4444.44) });
const INDEX = {
  'fixture/fixture-anthropic-adaptive': {
    high: { effort: 'high', reasoning: true, intelligenceIndex: { value: 60, estimated: false } },
    low: { effort: 'low', reasoning: true, intelligenceIndex: null },
  },
  'fixture/fixture-google-thinking-budget': { default: { effort: null, reasoning: true, intelligenceIndex: { value: 55, estimated: false } } },
} as const;

function syntheticModelMetadata(prices: Parameters<typeof sealedModelMetadata>[0], intelligence: Parameters<typeof sealedModelMetadata>[1] = {}, captured = true) {
  return sealedModelMetadata(prices, Object.fromEntries(Object.entries(intelligence).map(([publicModelId, variants]) => [testModelId(publicModelId), variants])), captured);
}

function refusal(specs: readonly ModelGroupSpec[], metadata: unknown): string {
  try {
    compileWithModelGroups(specs, { modelMetadata: metadata });
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  assert.fail('generation sealed the ModelGroup');
}


function qualification(spec: ModelGroupSpec, metadata: unknown) {
  const input = modelGroupInputs([spec], { modelMetadata: metadata });
  const compiled = compileProviderConfiguration(input);
  const group = compiled.modelGroups![0]!;
  assert.ok(group.modelGroupStrategy.language === 'strategy-tree.v1');
  const tree = parseStrategyTreeValue(compiledStrategyTree(group.modelGroupStrategy), {});
  assert.ok(tree.success);
  const index = indexModelMetadata(metadata as ModelMetadataArtifact);
  const byGroup = new Map(compiled.deploymentGroups.map((entry) => [entry.groupId, entry]));
  const byDeployment = new Map(compiled.deployments.map((entry) => [entry.deploymentId, entry]));
  const facts = new Map(group.models.map((member) => [member.modelId, strategyTreeMemberFacts(tree.value, member, member.deploymentGroups.flatMap((entry) => byGroup.get(entry.groupId)!.deploymentIds).map((id) => byDeployment.get(id)!.endpointId), { price: index, intelligence: new Map(index.publishedMetrics.map((metric) => [metric, index])) })]));
  return evaluateStrategyTree(tree.value, group.models, { members: facts });
}

test('generation refuses only when no member qualifies, including an uncaptured metadata artifact', () => {
  for (const spec of [COST, QUALITY]) for (const metadata of [undefined, syntheticModelMetadata({}, {}, false)]) assert.match(refusal([spec], metadata), /has no qualifying member/);
  assert.equal(compileWithModelGroups([{ ...COST, strategyId: 'model-group.ordered.v1' }]).modelGroups![0]!.modelGroupStrategy.language, 'strategy-tree.v1');
});

test('a missing or disagreeing endpoint price excludes that member while preserving the other', () => {
  const { 'openai-responses--fixture-openai-responses-native': _native, ...missing } = PRICES;
  for (const [prices, detail] of [[missing, 'missing-price'], [{ ...PRICES, 'openai-responses--fixture-openai-responses-native': price(3333.33, 4444.45) }, 'disagreeing-prices']] as const) {
    const selected = qualification(COST, syntheticModelMetadata(prices));
    assert.deepEqual(selected.ranked.map((member) => member.modelId), [testModelId('fixture/fixture-openai-chat-none-tools')]);
    assert.deepEqual(selected.excluded.map((entry) => { assert.ok(entry.reason === 'missing-fact'); return [entry.modelId, entry.detail]; }), [[testModelId('fixture/fixture-openai-responses-native'), detail]]);
  }
  const cacheOnly = { ...PRICES, 'openai-responses--fixture-openai-chat-none-tools': { ...price(1111.11, 2222.22), cachedInput: '1' } };
  assert.equal(qualification(COST, syntheticModelMetadata(cacheOnly)).ranked.length, 2);
});

for (const selection of ['router', 'member'] as const) test(`generation derives prices only from the authored ${selection} providers`, () => {
  const model = 'fixture/fixture-multi-host';
  const deployments = testCatalogue().compiled.deployments.filter((deployment) => deployment.modelId === testModelId(model));
  for (const forbiddenPrice of [undefined, price(10, 10)]) {
    const metadata = syntheticModelMetadata(Object.fromEntries(deployments.flatMap((deployment) => {
      const value = deployment.providerId === 'deepinfra' ? price(1, 1) : forbiddenPrice;
      return value === undefined ? [] : [[deployment.endpointId, value]];
    })));
    const spec = { ...COST, models: [model], dialects: ['openai.chat-completions'], ...(selection === 'router' ? { providers: ['deepinfra'] } : { memberProviders: { [model]: ['deepinfra'] } }) };
    const input = modelGroupInputs([spec], { modelMetadata: metadata });
    assert.doesNotThrow(() => compileProviderConfiguration(input));
  }
});


test('quality gaps retain closed reasons and exclude only affected members', () => {
  for (const [spec, intelligence, model, detail] of [
    [{ ...QUALITY, rankingVariants: { 'fixture/fixture-anthropic-adaptive': 'high' } }, INDEX, 'fixture/fixture-google-thinking-budget', 'no-ranking-variant'],
    [QUALITY, { ...INDEX, 'fixture/fixture-google-thinking-budget': { default: { ...INDEX['fixture/fixture-google-thinking-budget'].default, intelligenceIndex: { value: 55, estimated: true } } } }, 'fixture/fixture-google-thinking-budget', 'estimated-index'],
    [{ ...QUALITY, rankingVariants: { 'fixture/fixture-anthropic-adaptive': 'low', 'fixture/fixture-google-thinking-budget': 'default' } }, INDEX, 'fixture/fixture-anthropic-adaptive', 'no-published-index'],
    [{ ...QUALITY, rankingVariants: { 'fixture/fixture-anthropic-adaptive': 'high', 'fixture/fixture-google-thinking-budget': 'missing' } }, INDEX, 'fixture/fixture-google-thinking-budget', 'unknown-variant'],
  ] as const) {
    const selected = qualification(spec, syntheticModelMetadata({}, intelligence));
    assert.equal(selected.ranked.length, 1);
    assert.deepEqual(selected.excluded.map((entry) => { assert.ok(entry.reason === 'missing-fact'); return [entry.modelId, entry.detail]; }), [[testModelId(model), detail]]);
  }
});

test('generation qualifies an unpinned member at any effort it is scored at, and refuses when none is', () => {
  const unpinned: ModelGroupSpec = { ...QUALITY, rankingVariants: {} };
  // Meaningless variant ids: only the structured effort and reasoning fields classify a variant.
  const at = (effort: SyntheticVariant['effort'], reasoning: boolean, value: number | null, estimated = false): SyntheticVariant => ({ effort, reasoning, intelligenceIndex: value === null ? null : { value, estimated } });
  const scored = syntheticModelMetadata({}, { 'fixture/fixture-anthropic-adaptive': { 'v-a': at('low', true, null), 'v-b': at('max', true, 61) } });
  assert.deepEqual(compileWithModelGroups([unpinned], { modelMetadata: scored }).modelGroups![0]!.models.map((member) => member.rankingVariantId), [undefined, undefined]);
  // Scored only with reasoning off, its reasoning score unmeasured: no effort ranks it, but thinking disabled does, so the group qualifies.
  const offOnly = syntheticModelMetadata({}, { 'fixture/fixture-anthropic-adaptive': { 'v-a': at('low', true, null), 'v-d': at(null, false, 47) } });
  assert.deepEqual(compileWithModelGroups([unpinned], { modelMetadata: offOnly }).modelGroups!.map((group) => group.modelGroupId), [unpinned.modelGroupId]);
  // Ranking last for want of a disabled-thinking score is not qualifying.
  const unscored = syntheticModelMetadata({}, { 'fixture/fixture-anthropic-adaptive': { 'v-a': at('low', true, null), 'v-b': at('max', true, 61, true) }, 'fixture/fixture-google-thinking-budget': { 'v-c': at(null, true, null) } });
  assert.match(refusal([unpinned], unscored), /has no qualifying member/);
});


test('zero-qualifying refusal reports every member and its runtime gap reason', () => {
  const message = refusal([COST], syntheticModelMetadata({}));
  for (const model of COST.models) assert.ok(message.includes(testModelId(model)));
  assert.equal((message.match(/missing-price/gu) ?? []).length, 2);
});

test('operator source definitions are bounded, referenced explicitly and kept outside the reviewed namespace', () => {
  const input = modelGroupInputs([{ ...COST, strategyId: 'model-group.ordered.v1' }]);
  const { revision: _revision, contentDigest: _digest, ...body } = input.tenantConfiguration as TenantConfiguration;
  const program: StrategyTree = { language: 'strategy-tree.v1', strategy: { pipeline: [] }, facts: {}, maximumNativeAttempts: 2, fallbackEligibleFailureClasses: ['provider-unavailable'] };
  const tenant = (id: string, definitions: Record<string, unknown>) => sealArtifact('tenant-configuration.v1', {
    ...body, modelGroupStrategies: definitions, modelGroups: body.modelGroups!.map((group) => ({ ...group, strategyRef: { operator: id } })),
  });
  const compiled = compileProviderConfiguration({ ...input, tenantConfiguration: tenant('authored', { authored: program }) });
  assert.equal(compiled.modelGroups![0]!.strategySource, 'operator');
  assert.deepEqual(validateCompiledProviderConfiguration(compiled), compiled);
  assert.throws(() => compileProviderConfiguration({ ...input, tenantConfiguration: tenant('missing', { authored: program }) }));
  assert.throws(() => compileProviderConfiguration({ ...input, tenantConfiguration: tenant('model-group.ordered.v1', { 'model-group.ordered.v1': program }) }), /reviewed namespace/);
  assert.throws(() => compileProviderConfiguration({ ...input, tenantConfiguration: tenant('authored', { authored: { ...program, ['x'.repeat(100_000)]: 1 } }) }),
    (error: unknown) => error instanceof Error && error.message.length < 1000 && error.message.includes('too-large'));
});




test('standalone reviewed tree validation rejects malformed and inconsistent sealed projections', () => {
  const compiled = compileWithModelGroups([COST], { modelMetadata: syntheticModelMetadata(PRICES) });
  const original = compiled.modelGroupStrategies![0]!;
  assert.equal(original.language, 'strategy-tree.v1');
  // Keep valid tree mutations consistent so validation reaches the ModelGroup's narrowing rules.
  const withStrategyDigest = (patch: Partial<StrategyTree>) => ({
    ...patch, strategyDigest: strategyTreeDigest({ ...compiledStrategyTree(original), ...patch }),
  });
  for (const [patch, expected] of [
    [{ strategyDigest: `sha256:${'0'.repeat(64)}` }, /inconsistent strategy tree/],
    [{ ranking: 'tree' }, /Unrecognized key/],
    [{ tree: compiledStrategyTree(original) }, /Unrecognized key/],
    [{ strategy: { pipeline: [{ invalid: [] }] } }, /Unrecognized key/],
    [withStrategyDigest({ maximumNativeAttempts: 1 }), /attempt/],
    [withStrategyDigest({ fallbackEligibleFailureClasses: [] }), /fallback classifications/],
  ] as const) {
    const strategy = { ...original, ...patch };
    const { revision: _revision, contentDigest: _digest, ...body } = compiled;
    const forged = sealArtifact('compiled-provider-configuration.v1', { ...body, modelGroupStrategies: [strategy], modelGroups: body.modelGroups!.map((group) => ({ ...group, modelGroupStrategy: strategy })) });
    assert.throws(() => validateCompiledProviderConfiguration(forged), expected);
  }
});
