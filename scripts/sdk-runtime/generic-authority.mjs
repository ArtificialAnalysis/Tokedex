import { readFile, writeFile } from 'node:fs/promises';
import { compileProviderConfiguration, sealArtifact, projectUpstreamCapabilities } from '../../typescript/packages/provider-configuration/dist/index.js';
import { validateCatalogueFile } from '../../typescript/packages/provider-configuration/dist/catalogue-file.js';
import { cataloguePath } from './authority.mjs';
import { isInvokedAsMain } from '../../typescript/scripts/invoked-as-main.mjs';

// Installed executable contracts stay real; model identities, prices and routing
// inventories are invented and have no dependency on production model choices.
// The production catalogue serves no OpenAI Chat deployment, so the template
// comes from the invented test catalogue, under the installed registries.
const testCataloguePath = new URL('../../typescript/catalogue/test/expected/compiled.v1.json', import.meta.url);

export async function genericAuthority() {
  const { registries } = validateCatalogueFile(JSON.parse(await readFile(cataloguePath, 'utf8')));
  const source = validateCatalogueFile(JSON.parse(await readFile(testCataloguePath, 'utf8')));
  // The OpenAI Chat fixture with the most behaviours, under the fidelity policy of one that approves no Chat-caller loss.
  const bindingCount = (deployment) => source.catalogue.endpoints.find((endpoint) => endpoint.endpointId === deployment.endpointId).routes.flatMap((route) => route.behaviorBindings).length;
  const template = source.compiled.deployments.filter((deployment) => deployment.providerId === 'openai' && deployment.operations.some((operation) => operation.providerDialectId === 'openai.chat-completions'))
    .sort((a, b) => bindingCount(b) - bindingCount(a))[0];
  // Only what the installed adapter admits: with no OpenAI Chat model served, its ceiling has no effort.
  const adapter = new Set(registries.adapter.manifests.find((manifest) => manifest.adapterId === template.adapterManifestRef.adapterId)
    .operations.flatMap((operation) => operation.behaviorCeiling.map((binding) => binding.behaviorContractId)));
  const admitted = (bindings) => bindings.filter((binding) => adapter.has(binding.behaviorContractId));
  const sourceEndpoint = source.catalogue.endpoints.find((endpoint) => endpoint.endpointId === template.endpointId);
  const endpoint = { ...sourceEndpoint, routes: sourceEndpoint.routes.map((route) => ({ ...route, behaviorBindings: admitted(route.behaviorBindings) })) };
  const sourceDeployment = source.tenantConfiguration.deployments.find((deployment) => deployment.deploymentId === template.deploymentId);
  const plain = source.compiled.deployments.find((candidate) => candidate.providerId === 'openai' && candidate.operations.some((operation) => operation.providerDialectId === 'openai.chat-completions'
    && !operation.fidelityAdmission.degradationDecisions.some((decision) => decision.clientDialectId === 'openai.chat-completions')));
  const { fidelityPolicyId } = source.tenantConfiguration.deployments.find((candidate) => candidate.deploymentId === plain.deploymentId);
  const deployment = { ...sourceDeployment, fidelityPolicyId, behaviorSelections: sourceDeployment.behaviorSelections.map((selection) => ({ ...selection, bindings: admitted(selection.bindings) })) };
  const providerTenant = source.tenantConfiguration.providerTenants.find((tenant) => tenant.providerTenantId === template.providerTenantId);
  const withoutSeal = ({ revision: _revision, contentDigest: _digest, modelGroups: _modelGroups, ...artifact }) => artifact;
  const catalogue = sealArtifact('catalogue.v1', {
    ...withoutSeal(source.catalogue),
    providers: source.catalogue.providers.filter((provider) => provider.providerId === template.providerId),
    providerApis: source.catalogue.providerApis.filter((api) => api.providerApiId === template.providerApiId),
    models: [{ modelId: 'fixture-model', displayName: 'Fixture model', maxOutputTokens: 4096 }],
    endpoints: ['alpha', 'beta'].map((name) => ({ ...endpoint, endpointId: `fixture-${name}`, modelId: 'fixture-model', upstreamModelId: `fixture-${name}`, variants: [{ variantId: 'default', displayName: name, reasoning: 'enabled' }] })),
  });
  const projection = registries.projectionContract.contracts.filter((contract) => contract.clientDialectId === 'openai.chat-completions' && contract.nativeProtocolId === 'openai.chat-completions').sort((a, b) => b.behaviorCeiling.length - a.behaviorCeiling.length)[0];
  const ceiling = new Set(projection.behaviorCeiling.map((binding) => binding.behaviorContractId));
  const bindings = deployment.behaviorSelections[0].bindings.filter((binding) => ceiling.has(binding.behaviorContractId));
  const strategy = registries.routingStrategy.strategies.find((strategy) => strategy.maximumNativeAttempts >= 2);
  const groups = ['alpha', 'beta', 'fallback'].map((name) => ({
    groupId: `fixture-${name}`, clientDialectId: 'openai.chat-completions', publicModelId: `fixture-${name}`, enabled: true, discovery: {listed:true},
    projectionContractRef: { projectionContractId: projection.projectionContractId, projectionContractVersion: projection.projectionContractVersion },
    deploymentIds: name === 'fallback' ? ['fixture-alpha', 'fixture-beta'] : [`fixture-${name}`],
    operationId: projection.semanticOperationId, behaviorSelections: bindings,
    routing: { routingStrategyRef: { routingStrategyId: strategy.routingStrategyId, routingStrategyVersion: strategy.routingStrategyVersion }, maxTotalNativeAttempts: name === 'fallback' ? 2 : 1, withinGroupRetryableFailureClasses: ['rate-limited', 'provider-unavailable', 'transport-error'], fallbackRules: [] },
  }));
  const tenantConfiguration = sealArtifact('tenant-configuration.v1', {
    ...withoutSeal(source.tenantConfiguration),
    providerTenants: [{ ...providerTenant, enabledEndpointIds: ['fixture-alpha', 'fixture-beta'] }],
    deployments: ['alpha', 'beta'].map((name) => ({ ...deployment, deploymentId: `fixture-${name}`, endpointId: `fixture-${name}` })),
    deploymentGroups: groups,
  });
  const behaviorContractRegistry = sealArtifact('behavior-contract-registry-snapshot.v1', {
    ...withoutSeal(registries.behaviorContract),
    ...projectUpstreamCapabilities(catalogue, [...registries.behaviorContract.parameterDomains, ...source.registries.behaviorContract.parameterDomains
      .filter((domain) => !registries.behaviorContract.parameterDomains.some((installed) => installed.parameterDomainId === domain.parameterDomainId))]
      .map(({bindingScope: _scope, ...domain}) => domain)),
  });
  return compileProviderConfiguration({ catalogue, tenantConfiguration, adapterRegistry: registries.adapter, behaviorContractRegistry, projectionContractRegistry: registries.projectionContract, routingStrategyRegistry: registries.routingStrategy });
}
if (isInvokedAsMain(import.meta.url) && process.argv[2]) {
  await writeFile(process.argv[2], `${JSON.stringify(await genericAuthority(), null, 2)}\n`);
}
