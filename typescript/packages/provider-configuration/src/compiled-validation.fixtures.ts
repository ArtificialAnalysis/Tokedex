import { sealArtifact } from './artifact-digests.js';
import { assertCatalogueUpstreamCapabilities, UpstreamCapabilityError, projectUpstreamCapabilities } from './upstream-capabilities.js';
import { AdapterRegistrySnapshotSchema, TenantConfigurationSchema, CatalogueArtifactSchema, type CatalogueArtifact, type AdapterRegistrySnapshot } from './schemas.js';
import { compileProviderConfiguration } from './compiler/compile.js';
import { validateCompiledProviderConfiguration } from './compiler/validate.js';
import { BehaviorContractRegistrySnapshotSchema, type BehaviorContractRegistrySnapshot, type CompiledOperationContract } from './schemas.js';
import { createUpstreamCapabilityAuthority, type UpstreamCapabilityAuthority } from './upstream-capabilities.js';
import { bindsClassifiedResponsesControl } from './behavior-coverage.js';

const authorities = new Map<string, UpstreamCapabilityAuthority>();
const adapterDigests = new WeakMap<UpstreamCapabilityAuthority, string>();

const authorityKey = (behaviorDigest: string, adapterDigest: string) => JSON.stringify([behaviorDigest, adapterDigest]);

export function fixtureChatControlApplicability(operation: CompiledOperationContract): boolean {
  for (const provider of ['synthetic-one', 'synthetic-two', 'openai', 'anthropic', 'google']) {
    if (operation.operationId === 'chat.completions'
      && (operation.providerDialectId === `${provider}.chat` || provider === 'synthetic-one' && operation.providerDialectId === 'openai.chat-completions')
      && operation.nativeOperationId === `${provider}.chat.create`
      && operation.requestContractId === `${provider}.request.v1`
      && operation.responseContractId === `${provider}.response.v1`
      && operation.streamContractId === `${provider}.stream.v1`
      && operation.replayContractId === `${provider}.replay.v1`) return operation.providerDialectId === 'openai.chat-completions';
  }
  for (const [semantic, dialect, version, applicable] of [
    ['chat.completions', 'openai.chat-completions', 'v1', true],
    ['responses', 'openai.responses', 'v1', false],
    ['chat.completions', 'anthropic.messages', 'v2', false],
    ['chat.completions', 'google.generate-content', 'v2', false],
  ] as const) {
    if (operation.operationId === semantic && operation.providerDialectId === dialect
      && operation.nativeOperationId === `${dialect}.create` && operation.requestContractId === `${dialect}.request.${version}`
      && operation.responseContractId === `${dialect}.response.v1` && operation.streamContractId === `${dialect}.stream.v1`
      && operation.replayContractId === `${dialect}.replay.v1`) return applicable || (dialect === 'openai.responses' && bindsClassifiedResponsesControl(operation.effectiveBehaviorBindings));
  }
  throw new Error('Unknown fixture semantic execution tuple');
}

function isAdapterRegistrySnapshot(value: AdapterRegistrySnapshot | UpstreamCapabilityAuthority): value is AdapterRegistrySnapshot {
  return 'manifests' in value;
}

/** Only fixture source registries establish test authority; compiled candidate definitions never do. */
export function registerFixtureBehaviorAuthority(snapshot: BehaviorContractRegistrySnapshot, adapterRegistry: AdapterRegistrySnapshot | UpstreamCapabilityAuthority): void {
  const adapterDigest = isAdapterRegistrySnapshot(adapterRegistry) ? adapterRegistry.contentDigest : adapterDigests.get(adapterRegistry);
  if (adapterDigest === undefined) throw new Error('fixture adapter authority has no explicitly registered source');
  const key = authorityKey(snapshot.contentDigest, adapterDigest);
  if (authorities.has(key)) return;
  const authority = isAdapterRegistrySnapshot(adapterRegistry)
    ? createUpstreamCapabilityAuthority(snapshot, { adapterRegistry })
    : { ...createUpstreamCapabilityAuthority(snapshot), getAdapterManifest: adapterRegistry.getAdapterManifest };
  adapterDigests.set(authority, adapterDigest);
  authorities.set(key, authority);
}

export function compileFixtureProviderConfiguration(input: Parameters<typeof compileProviderConfiguration>[0]) {
  const catalogue = CatalogueArtifactSchema.parse(input.catalogue);
  let registry = BehaviorContractRegistrySnapshotSchema.parse(input.behaviorContractRegistry);
  try {
    assertCatalogueUpstreamCapabilities(catalogue, AdapterRegistrySnapshotSchema.parse(input.adapterRegistry).manifests,
      TenantConfigurationSchema.parse(input.tenantConfiguration).deployments, createUpstreamCapabilityAuthority(registry, { adapterRegistry: AdapterRegistrySnapshotSchema.parse(input.adapterRegistry) }));
  } catch (error) {
    if (!(error instanceof UpstreamCapabilityError)) throw error;
    registry = declareFixtureUpstreams(catalogue, registry);
  }
  const compiled = compileProviderConfiguration({ ...input, behaviorContractRegistry: registry });
  registerFixtureBehaviorAuthority(registry, AdapterRegistrySnapshotSchema.parse(input.adapterRegistry));
  return compiled;
}

export function fixtureCapabilityAuthority(input: unknown): UpstreamCapabilityAuthority {
  const inputs = (input as { revisionInputs?: { adapterRegistryDigest?: string; behaviorContractRegistry?: { contentDigest?: string } } } | undefined)?.revisionInputs;
  const trusted = authorities.get(authorityKey(inputs?.behaviorContractRegistry?.contentDigest ?? '', inputs?.adapterRegistryDigest ?? ''));
  if (trusted === undefined) throw new Error('fixture has no explicitly registered capability authority');
  return trusted;
}

export function validateFixtureCompiled(input: unknown, authority?: UpstreamCapabilityAuthority) { return validateCompiledProviderConfiguration(input, authority ?? fixtureCapabilityAuthority(input)); }

/** Author a fixture registry explicitly when its reviewed Endpoint capabilities change. */
export function declareFixtureUpstreams(catalogue: CatalogueArtifact, snapshot: BehaviorContractRegistrySnapshot, deriveAllScopes = false): BehaviorContractRegistrySnapshot {
  const { revision: _revision, contentDigest: _contentDigest, ...body } = snapshot;
  const projected = projectUpstreamCapabilities(catalogue, snapshot.parameterDomains);
  return BehaviorContractRegistrySnapshotSchema.parse(sealArtifact('behavior-contract-registry-snapshot.v1', {
    ...body, ...projected,
    parameterDomains: projected.parameterDomains.map((domain) => {
      const original = snapshot.parameterDomains.find((entry) => entry.parameterDomainId === domain.parameterDomainId)!;
      return !deriveAllScopes && original.bindingScope.kind === 'unscoped' ? original : domain;
    }),
  }));
}
