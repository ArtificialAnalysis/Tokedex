import { readFile, writeFile } from 'node:fs/promises';
import { compileProviderConfiguration, sealArtifact, projectUpstreamCapabilities } from '../../typescript/packages/provider-configuration/dist/index.js';
import { validateCatalogueFile } from '../../typescript/packages/provider-configuration/dist/catalogue-file.js';
import { cataloguePath } from './authority.mjs';
import { isInvokedAsMain } from '../../typescript/scripts/invoked-as-main.mjs';

// Installed executable contracts stay real; model identities, prices and routing
// inventories are invented and have no dependency on production model choices.
export async function genericAuthority() {
  const source = validateCatalogueFile(JSON.parse(await readFile(cataloguePath, 'utf8')));
  const { registries } = source;
  const template = source.compiled.deployments.find((deployment) => deployment.providerId === 'openai' && deployment.operations.some((operation) => operation.providerDialectId === 'openai.chat-completions'));
  const endpoint = source.catalogue.endpoints.find((endpoint) => endpoint.endpointId === template.endpointId);
  const deployment = source.tenantConfiguration.deployments.find((deployment) => deployment.deploymentId === template.deploymentId);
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
    ...projectUpstreamCapabilities(catalogue, registries.behaviorContract.parameterDomains.map(({bindingScope: _scope, ...domain}) => domain)),
  });
  return compileProviderConfiguration({ catalogue, tenantConfiguration, adapterRegistry: registries.adapter, behaviorContractRegistry, projectionContractRegistry: registries.projectionContract, routingStrategyRegistry: registries.routingStrategy });
}
if (isInvokedAsMain(import.meta.url) && process.argv[2]) {
  await writeFile(process.argv[2], `${JSON.stringify(await genericAuthority(), null, 2)}\n`);
}
