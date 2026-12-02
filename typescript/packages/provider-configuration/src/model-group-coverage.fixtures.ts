import { compileFixtureProviderConfiguration as compileProviderConfiguration } from './compiled-validation.fixtures.js';
import { sealArtifact } from './artifact-digests.js';
import type { CatalogueContents } from './catalogue-file.js';
import { productionArtifact, productionCatalogue, testArtifact, testCatalogue } from './catalogue-file.fixtures.js';
import { selectGroup, traits } from './catalogue-traits.fixtures.js';
import { rankingAsOfFor, type ModelMetadataArtifact } from './model-metadata.js';
import type { TenantConfiguration } from './schemas.js';

const DIALECTS = ['openai.chat-completions', 'anthropic.messages', 'openai.responses'] as const;

export interface ModelGroupSpec {
  readonly modelGroupId: string;
  readonly publicModelId: string;
  readonly strategyId: string;
  readonly models: readonly string[];
  readonly providers?: readonly string[];
  readonly memberProviders?: Readonly<Record<string, readonly string[]>>;
  readonly dialects?: readonly string[];
  readonly rankingVariants?: Readonly<Record<string, string>>;
}

interface ModelGroupExtra {
  readonly modelMetadata?: unknown;
  readonly modelGroupStrategyRegistry?: unknown;
}

/** The model's own public Group on the dialect, independently of its release identity. */
export function directGroupId(authority: Pick<CatalogueContents, 'compiled'>, modelId: string, clientDialectId: string): string {
  const found = authority.compiled.deploymentGroups.filter((group) => group.publicModelId === modelId
    && group.clientDialectId === clientDialectId && group.addressable !== false);
  if (found.length !== 1) throw new Error(`${modelId} has ${found.length} direct Groups on ${clientDialectId}, not one`);
  return found[0]!.groupId;
}

export function testModelId(publicModelId: string): string {
  return selectGroup(testCatalogue(), traits.publicAddress(publicModelId)).group.canonicalModelId;
}

function modelGroupFixture(artifact: (name: string) => unknown, catalogue: () => CatalogueContents) {
  /** The catalogue's authoring plus the given ModelGroups, each member on its direct Group per dialect. */
  const inputs = (specs: readonly ModelGroupSpec[], extra: ModelGroupExtra = {}) => {
    const authority = catalogue();
    const { revision: _revision, contentDigest: _digest, ...tenant } = artifact('tenant.v1.json') as TenantConfiguration;
    const modelGroups = specs.map((spec) => ({
      modelGroupId: spec.modelGroupId, publicModelId: spec.publicModelId, enabled: true, discovery: { listed: true },
      ...(spec.providers === undefined ? {} : { providers: spec.providers }),
      strategyRef: { modelGroupStrategyId: spec.strategyId, modelGroupStrategyVersion: '2.0.0' },
      maxRequestNativeAttempts: spec.models.length,
      fallbackEligibleFailureClasses: ['provider-unavailable'],
      models: spec.models.map((modelId) => ({
        modelId: selectGroup(authority, traits.publicAddress(modelId), traits.onClientDialect(DIALECTS[0])).group.canonicalModelId,
        ...(spec.memberProviders?.[modelId] === undefined ? {} : { providers: spec.memberProviders[modelId] }),
        deploymentGroups: (spec.dialects ?? DIALECTS).map((clientDialectId) => ({ clientDialectId, groupId: directGroupId(authority, modelId, clientDialectId) })),
        ...(spec.rankingVariants?.[modelId] === undefined ? {} : { rankingVariantId: spec.rankingVariants[modelId] }),
      })),
    }));
    return {
      catalogue: artifact('catalogue.v1.json') as never,
      tenantConfiguration: sealArtifact('tenant-configuration.v1', { ...tenant, modelGroups }) as never,
      adapterRegistry: artifact('adapter-registry.v1.json'),
      behaviorContractRegistry: artifact('behavior-contract-registry.v1.json'),
      projectionContractRegistry: artifact('projection-contract-registry.v1.json'),
      routingStrategyRegistry: artifact('routing-strategy-registry.v1.json'),
      modelGroupStrategyRegistry: extra.modelGroupStrategyRegistry ?? artifact('model-group-strategy-registry.v1.json'),
      ...(extra.modelMetadata === undefined ? {} : { modelMetadata: extra.modelMetadata }),
    };
  };
  return { inputs, compile: (specs: readonly ModelGroupSpec[], extra: ModelGroupExtra = {}) => compileProviderConfiguration(inputs(specs, extra)) };
}

/** Test-catalogue authoring plus the given ModelGroups, and its compiled form. */
export const { inputs: modelGroupInputs, compile: compileWithModelGroups } = modelGroupFixture(testArtifact, testCatalogue);

/** The production-bound form, only for the engine and gateway tests not yet moved to the test catalogue. */
export const { compile: compileWithProductionModelGroups } = modelGroupFixture(productionArtifact, productionCatalogue);

type Prices = ModelMetadataArtifact['endpoints'][number]['prices'];
const CAPTURED = { kind: 'capture' as const, capturedAt: '2026-01-01' };
const REVIEWED = { kind: 'reviewed' as const, documentation: 'https://vendor.example/pricing', retrievedAt: '2026-01-01' };

/** A source for each field group the prices set, as generation would name them. */
function syntheticSources(prices: Prices) {
  return {
    rates: CAPTURED,
    ...(prices.tiers.length > 0 ? { tiers: CAPTURED } : {}),
    ...(prices.cacheWriteLong !== null || prices.tiers.some((tier) => tier.cacheWriteLong !== null) ? { cacheWriteLong: REVIEWED } : {}),
    ...(Object.keys(prices.toolCalls).length > 0 ? { toolCalls: REVIEWED } : {}),
  };
}

/** The measured facts of one synthetic variant; cost and time per task stay unpublished unless given. */
export type SyntheticVariant = Pick<ModelMetadataArtifact['models'][number]['variants'][number], 'effort' | 'reasoning' | 'intelligenceIndex'>
  & Partial<Pick<ModelMetadataArtifact['models'][number]['variants'][number], 'costPerTask' | 'timePerTask'>>;

/** A sealed, captured model metadata artifact with obviously synthetic facts. */
export function syntheticModelMetadata(
  prices: Readonly<Record<string, Prices>>,
  intelligence: Readonly<Record<string, Readonly<Record<string, SyntheticVariant>>>> = {},
  captured = true,
): ModelMetadataArtifact {
  const sorted = <Value>(record: Readonly<Record<string, Value>>) => Object.entries(record).sort(([a], [b]) => (a < b ? -1 : 1));
  // Each Endpoint's one card, at every instant.
  const endpoints = sorted(prices).map(([endpointId, value]) => {
    const card = { prices: value, sources: syntheticSources(value) };
    return { endpointId, ...card, schedule: [{ start: { kind: 'unknown' as const }, ...card }] };
  });
  return sealArtifact('model-metadata.v3', {
    schemaVersion: 'model-metadata.v3' as const,
    revisionInputs: {
      metadataSnapshotDigest: captured ? `sha256:${'a'.repeat(64)}` : null,
      projectionDigest: `sha256:${'c'.repeat(64)}`,
      priceLedgerDigest: `sha256:${'d'.repeat(64)}`,
      generatorContractVersion: 'model-metadata-generator.v5' as const,
    },
    priceUnit: 'usd-per-million-tokens' as const,
    qualityMetric: 'aa-intelligence-index.v5' as const,
    rankingAsOf: rankingAsOfFor(endpoints),
    endpoints,
    models: sorted(intelligence).map(([modelId, variants]) => ({
      modelId,
      variants: sorted(variants).map(([variantId, facts]) => ({ variantId, costPerTask: null, timePerTask: null, ...facts })),
    })),
  });
}

export const price = (input: number, output: number): Prices => ({
  input: String(input), output: String(output), cachedInput: null, cacheWrite: null, cacheWriteLong: null, tiers: [], toolCalls: {},
});

/** One agreed price on both OpenAI Endpoints of each model. */
export function openAiPrices(byModel: Readonly<Record<string, Prices>>): Record<string, Prices> {
  return Object.fromEntries(Object.entries(byModel).flatMap(([modelId, value]) => [
    [`openai-chat-completions--${modelId}`, value],
    [`openai-responses--${modelId}`, value],
  ]));
}
