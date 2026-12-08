import { TenantConfigurationSchema, sealArtifact, type AdapterRegistrySnapshot, type BehaviorContractRegistrySnapshot, type CatalogueArtifact, type ModelGroupStrategyRegistrySnapshot, type ModelMetadataArtifact, type ProjectionContractRegistrySnapshot, type RoutingStrategyRegistrySnapshot, type TenantConfiguration } from '@tokedex/provider-configuration';
import { compileReviewedModelGroupStrategy } from '@tokedex/provider-configuration/compiler';
import { admitCompiledGroups, type AdmittedCompiledGroupPlan } from '@tokedex/engine';
import { admitInstalledRouters, type InstalledRouterAuthority } from '@tokedex/engine/internal/build-validated-groups';
import { registerFixtureBehaviorAuthority, validateFixtureCompiled as validateCompiledAuthority } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import { testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { testCatalogueModelMetadata, testCatalogueRegistries } from '../../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import {
  composeFixtureInstalledAuthority,
  type InstalledCompiledGatewayAuthority,
  type InstalledCompiledGatewayAuthoritySources,
} from './installed-authority.js';

/** An installed authority over the given sealed sources, admitted on first use; its registries need not be the pinned ones. */
export function composeInstalledCompiledGatewayAuthority(sources: InstalledCompiledGatewayAuthoritySources, immutableRegistrations = false,
  cataloguePredecessors?: InstalledCompiledGatewayAuthority['cataloguePredecessors']): InstalledCompiledGatewayAuthority {
  return composeFixtureInstalledAuthority(sources, immutableRegistrations, cataloguePredecessors);
}
import { compileStoredAuthoring, type CompiledGatewayAuthoring } from './authoring.js';
import { authoringDigest } from './admin-configuration.js';
import type { ModelMetadataIndex } from '@tokedex/provider-configuration/model-metadata';
import { compactAuthoringGroups, compactAuthoringRegistries } from './authoring-subset.fixtures.js';

/** The test catalogue's compiled document, authoring, registries and metadata, as installed-authority sources. */
export function testCatalogueInstalledSources(): InstalledCompiledGatewayAuthoritySources {
  const catalogue = testCatalogue();
  const { registries } = catalogue;
  return {
    compiled: catalogue.compiled,
    authoring: {
      schemaVersion: 'compiled-gateway-authoring.v1',
      catalogue: catalogue.catalogue,
      tenantConfiguration: catalogue.tenantConfiguration,
      adapterRegistry: registries.adapter,
      behaviorContractRegistry: registries.behaviorContract,
      projectionContractRegistry: registries.projectionContract,
      routingStrategyRegistry: registries.routingStrategy,
      modelGroupStrategyRegistry: registries.modelGroupStrategy,
      modelMetadata: catalogue.modelMetadata,
    },
    composition: () => Object.freeze({
      ...testCatalogueRegistries(catalogue),
      modelMetadata: testCatalogueModelMetadata(catalogue),
      validator: { validate: validateCompiledAuthority },
    }),
  };
}

type UnsealedTenant = Omit<TenantConfiguration, 'revision' | 'contentDigest'>;

/** The test authority with its tenant configuration edited, resealed and compiled as an admin edit would be. */
export function resealedTestAuthority(edit: (tenant: UnsealedTenant) => UnsealedTenant): InstalledCompiledGatewayAuthority {
  const sources = testCatalogueInstalledSources();
  const { revision: _revision, contentDigest: _digest, ...tenant } = sources.authoring.tenantConfiguration as TenantConfiguration;
  const tenantConfiguration = sealArtifact('tenant-configuration.v1', edit(tenant));
  return testAuthorityOver({ ...sources.authoring, tenantConfiguration } as CompiledGatewayAuthoring);
}

/**
 * A fixture source closure composed with its own reviewed registries, admitted as the installed one is;
 * with `modelMetadata`, the engine reads that metadata instead of the source's.
 */
/** `predecessors`: the authorings of the catalogues this one upgrades from, as a release names them. */
export function testAuthorityOver(authoring: CompiledGatewayAuthoring, modelMetadata?: ModelMetadataIndex, predecessors?: readonly CompiledGatewayAuthoring[]): InstalledCompiledGatewayAuthority {
  const { compiled, composition } = fixtureComposition(authoring, modelMetadata);
  return composeInstalledCompiledGatewayAuthority({ authoring, compiled, composition }, modelMetadata === undefined, predecessors === undefined ? undefined
    : { target: authoringDigest(authoring), predecessors: predecessors.map((predecessor) => ({ digest: authoringDigest(predecessor) })) });
}

function fixtureComposition(authoring: CompiledGatewayAuthoring, modelMetadata?: ModelMetadataIndex) {
  const registries = {
    adapter: authoring.adapterRegistry as AdapterRegistrySnapshot,
    behaviorContract: authoring.behaviorContractRegistry as BehaviorContractRegistrySnapshot,
    projectionContract: authoring.projectionContractRegistry as ProjectionContractRegistrySnapshot,
    routingStrategy: authoring.routingStrategyRegistry as RoutingStrategyRegistrySnapshot,
    modelGroupStrategy: authoring.modelGroupStrategyRegistry as ModelGroupStrategyRegistrySnapshot,
  };
  registerFixtureBehaviorAuthority(registries.behaviorContract, registries.adapter);
  const compiled = compileStoredAuthoring(authoring);
  return {
    compiled,
    composition: () => Object.freeze({
      ...testCatalogueRegistries({ registries }, compiled.deployments),
      modelMetadata: modelMetadata ?? testCatalogueModelMetadata({ modelMetadata: (authoring.modelMetadata ?? testCatalogue().modelMetadata) as ModelMetadataArtifact }),
      validator: { validate: validateCompiledAuthority },
    }),
  };
}

// fixture-multi-host's model, the router's first member, is served on every router dialect: a reviewed ModelGroup
// takes its client dialects from its first member, and some tests turn the router's row into one. These Groups
// serve that model as the test catalogue's aa/fireworks provider router, so they get the model's own address.
const MULTI_HOST_ON_OTHER_DIALECTS = ['aa-fireworks-messages', 'aa-fireworks-responses'];
// One Group for each model on each client dialect it is served on, so every model is a router member there.
// fixture-multi-host is served by two providers; fixture-xai-chat and fixture-anthropic-adaptive-only on one of the
// router's client dialects only, the latter beside a second Anthropic member; and the Google Group on a client
// dialect the router does not serve.
const ROUTED_GROUP_IDS = [
  'fixture-multi-host-chat',
  ...MULTI_HOST_ON_OTHER_DIALECTS,
  'xai-fixture-xai-chat-chat',
  'anthropic-fixture-anthropic-adaptive-only-messages',
  'openai-chat-fixture-anthropic-adaptive',
  'anthropic-fixture-anthropic-adaptive-messages',
  'openai-responses-fixture-anthropic-adaptive',
  'openai-fixture-openai-chat-only-chat',
  'anthropic-fixture-openai-chat-only-messages',
  'openai-responses-fixture-openai-chat-only',
  'google-fixture-google-no-context-window-generate-content',
];
const ROUTER_DIALECTS = ['anthropic.messages', 'openai.chat-completions', 'openai.responses'];
const ROUTER_FAILURE_CLASSES = ['provider-unavailable', 'rate-limited', 'timeout', 'transport-error'] as const;

let routed: InstalledCompiledGatewayAuthority | undefined;

/**
 * A compact test authority that serves one built-in router beside its Groups, attached as the shipped routers are:
 * for claims about built-in routers that do not depend on which routers or members the shipped catalogue has.
 */
export function builtInRouterTestAuthority(): InstalledCompiledGatewayAuthority {
  if (routed !== undefined) return routed;
  const selected = compactAuthoringGroups(testCatalogueInstalledSources().authoring, ROUTED_GROUP_IDS);
  const { revision: _revision, contentDigest: _digest, ...tenant } = selected.tenantConfiguration as TenantConfiguration;
  const deploymentGroups = tenant.deploymentGroups.map((group) => MULTI_HOST_ON_OTHER_DIALECTS.includes(group.groupId)
    ? { ...group, publicModelId: 'fixture/fixture-multi-host' } : group);
  const authoring = freeze(compactAuthoringRegistries({ ...selected, tenantConfiguration: sealArtifact('tenant-configuration.v1', { ...tenant, deploymentGroups }) }));
  const { compiled, composition: compose } = fixtureComposition(authoring);
  const composition = compose();
  // Admission reuses plans only over frozen registrations, as the shipped composition's are.
  Object.values(composition).forEach(Object.freeze);
  const program = {
    id: 'fixture-router.intelligence.v1', version: '1.0.0', language: 'strategy-tree.v1' as const,
    strategy: { pipeline: [{ sort: [{ intelligence: 'desc' as const }] }] },
    facts: { intelligence: { metric: (authoring.modelMetadata as ModelMetadataArtifact).qualityMetric } },
    maximumNativeAttempts: 3, fallbackEligibleFailureClasses: [...ROUTER_FAILURE_CLASSES],
  };
  const revisionInputs = { catalogueRevision: (authoring.catalogue as CatalogueArtifact).revision, configurationContentDigest: compiled.contentDigest,
    modelMetadataContentDigest: composition.modelMetadata.modelMetadataContentDigest };
  const routers = sealArtifact('installed-router-authority.v1', {
    schemaVersion: 'installed-router-authority.v1',
    facts: { revisionInputs, endpoints: [...new Set(compiled.deployments.map(({ endpointId }) => endpointId))].map((endpointId) => ({ endpointId, keptSourceDeleted: false })) },
    strategies: [{ ...program, strategyDigest: compileReviewedModelGroupStrategy(program).strategyDigest }],
    definitions: [{
      modelGroupId: 'fixture-intelligence', publicModelId: 'aa/fixture-intelligence', enabled: true, discovery: { listed: true },
      maxRequestNativeAttempts: 3, fallbackEligibleFailureClasses: [...ROUTER_FAILURE_CLASSES],
      strategyRef: { modelGroupStrategyId: program.id, modelGroupStrategyVersion: program.version },
      clientDialectIds: ROUTER_DIALECTS, capabilities: Object.fromEntries(ROUTER_DIALECTS.map((dialect) => [dialect, []])),
    }],
    revisionInputs,
  } satisfies InstalledRouterAuthority & { revisionInputs: unknown });
  const attach = (base: AdmittedCompiledGroupPlan, effective = base, rebind?: (id: string) => string) =>
    admitInstalledRouters(base, revisionInputs.catalogueRevision, routers, routers.contentDigest, effective, rebind).plan;
  let plan: AdmittedCompiledGroupPlan | undefined;
  routed = composeInstalledCompiledGatewayAuthority({ authoring, compiled, composition: () => composition, routers: {
    definitions: () => structuredClone(routers.definitions),
    plan: () => plan ??= attach(admitCompiledGroups(compiled, composition)),
    attach,
  } }, true);
  return routed;
}

let installed: InstalledCompiledGatewayAuthority | undefined;
let defaultInstalled: InstalledCompiledGatewayAuthority | undefined;

/** The installed authority a test gateway runs on: the test catalogue, composed exactly as the shipped one is. */
export function testCatalogueInstalledAuthority(): InstalledCompiledGatewayAuthority {
  installed ??= composeInstalledCompiledGatewayAuthority(testCatalogueInstalledSources(), true);
  return installed;
}

function freeze<Value>(value: Value): Value {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

/** The small authority for state and control tests; provider/catalogue coverage names the full fixture explicitly. */
export function defaultTestAuthority(): InstalledCompiledGatewayAuthority {
  if (defaultInstalled === undefined) {
    const baseline = testCatalogueInstalledSources().authoring;
    const tenant = baseline.tenantConfiguration as TenantConfiguration;
    // Two distinct public models per dialect preserve generic source-edit and
    // alias tests. ModelGroup membership brings its complete dependency closure.
    const publicIds = new Map<string, Set<string>>();
    // Generic helpers also need an addressable native fallback, unknown limits,
    // a shorter Anthropic window, the same Chat wire on Chat, Responses and Messages,
    // and two Google-wire models addressed on every client dialect.
    const groupIds = [
      'anthropic-fixture-anthropic-fallback-target-messages',
      'openai-chat-fixture-google-no-context-window',
      'openai-chat-fixture-anthropic-manual-budget',
      'openai-responses-fixture-openai-chat-only',
      'anthropic-fixture-openai-chat-only-messages',
      'anthropic-fixture-google-no-context-window-messages',
      'openai-responses-fixture-google-no-context-window',
    ];
    for (const group of tenant.deploymentGroups) {
      if (group.addressable === false) continue;
      const ids = publicIds.get(group.clientDialectId) ?? new Set<string>();
      if (ids.size === 2 || ids.has(group.publicModelId)) continue;
      ids.add(group.publicModelId);
      publicIds.set(group.clientDialectId, ids);
      groupIds.push(group.groupId);
    }
    const authoring = freeze(compactAuthoringRegistries(compactAuthoringGroups(
      baseline, groupIds, tenant.modelGroups?.map((group) => group.modelGroupId) ?? [],
    )));
    defaultInstalled = testAuthorityOver(authoring);
  }
  return defaultInstalled;
}

/** The reviewed source Groups an authority installs on one client dialect, one per public id, in catalogue order. */
export function reviewedSourceGroups(installed: Pick<InstalledCompiledGatewayAuthority, 'authoring'>, clientDialectId: string): TenantConfiguration['deploymentGroups'] {
  const seen = new Set<string>();
  return TenantConfigurationSchema.parse(installed.authoring.tenantConfiguration).deploymentGroups.filter((group) => group.clientDialectId === clientDialectId
    && !seen.has(group.publicModelId) && seen.add(group.publicModelId) !== undefined);
}

type ReviewedSource = TenantConfiguration['deploymentGroups'][number];

function reviewedSourcesAtLeast(installed: Pick<InstalledCompiledGatewayAuthority, 'authoring'>, clientDialectId: string, needed: number): TenantConfiguration['deploymentGroups'] {
  const sources = reviewedSourceGroups(installed, clientDialectId);
  if (sources.length < needed) throw new Error(`the authority installs ${sources.length} reviewed source Groups on ${clientDialectId}; the test needs ${needed}`);
  return sources;
}

/** The first reviewed source Group on one client dialect; refuses, naming the dialect, when there is none. */
export function reviewedSourceGroup(installed: Pick<InstalledCompiledGatewayAuthority, 'authoring'>, clientDialectId: string): ReviewedSource {
  return reviewedSourcesAtLeast(installed, clientDialectId, 1)[0]!;
}

/** The first two reviewed source Groups on one client dialect, with distinct public ids; refuses, naming the dialect, when there are fewer. */
export function reviewedSourceGroupPair(installed: Pick<InstalledCompiledGatewayAuthority, 'authoring'>, clientDialectId: string): readonly [ReviewedSource, ReviewedSource] {
  const [first, second] = reviewedSourcesAtLeast(installed, clientDialectId, 2);
  return [first!, second!];
}
