import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { validateFixtureCompiled as validateCompiledProviderConfiguration } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import {
  sealArtifact,
  type CompiledProviderConfiguration,
} from '@tokedex/provider-configuration';
import { testFallbackFixture } from '../../../provider-configuration/src/provider-managed-fallback.fixtures.js';

/** The reviewed test catalogue supplies image selections and projection ceilings. */
export function imageFixtureAuthority() {
  return testFallbackFixture();
}

/** Retain exact reviewed records and their closure, then run the real validator. */
export function selectCompiledFixture(
  source: CompiledProviderConfiguration,
  selection: {
    readonly groupIds: readonly string[];
    readonly deploymentIds?: readonly string[];
    readonly modelGroupIds?: readonly string[];
  },
): CompiledProviderConfiguration {
  const groupIds = new Set(selection.groupIds);
  const modelGroupIds = new Set(selection.modelGroupIds);
  const modelGroups = source.modelGroups?.filter((group) => modelGroupIds.has(group.modelGroupId)) ?? [];
  if (modelGroups.length !== modelGroupIds.size) throw new Error('Unknown fixture ModelGroup');
  for (const modelGroup of modelGroups) {
    for (const dialect of modelGroup.clientDialects) {
      for (const candidate of dialect.candidates) groupIds.add(candidate.groupId);
    }
  }
  const groupsById = new Map(source.deploymentGroups.map((group) => [group.groupId, group]));
  for (const id of groupIds) {
    const group = groupsById.get(id);
    if (group === undefined) throw new Error(`Unknown fixture Group ${id}`);
    for (const rule of group.routing.fallbackRules) {
      for (const fallbackId of rule.fallbackGroupIds) groupIds.add(fallbackId);
    }
  }
  const deploymentGroups = source.deploymentGroups.filter((group) => groupIds.has(group.groupId));
  const deploymentIds = new Set([
    ...(selection.deploymentIds ?? []),
    ...deploymentGroups.flatMap((group) => group.deploymentIds),
  ]);
  const deployments = source.deployments.filter((deployment) => deploymentIds.has(deployment.deploymentId));
  if (deployments.length !== deploymentIds.size) throw new Error('Unknown fixture Deployment');
  const projectionKey = (projection: CompiledProviderConfiguration['projectionContracts'][number]) =>
    `${projection.projectionContractId}\0${projection.projectionContractVersion}`;
  const routingKey = (strategy: CompiledProviderConfiguration['routingStrategies'][number]) =>
    `${strategy.routingStrategyId}\0${strategy.routingStrategyVersion}`;
  const projectionKeys = new Set(deploymentGroups.map((group) => projectionKey(group.projectionContract)));
  const routingKeys = new Set(deploymentGroups.map((group) => routingKey(group.routingStrategy)));
  const projectionContracts = source.projectionContracts.filter((projection) => projectionKeys.has(projectionKey(projection)));
  const routingStrategies = source.routingStrategies.filter((strategy) => routingKeys.has(routingKey(strategy)));
  const bindings = [
    ...deployments.flatMap((deployment) => deployment.operations.flatMap((operation) => operation.effectiveBehaviorBindings)),
    ...deploymentGroups.flatMap((group) => singleWireOperation(group).effectiveBehaviorBindings),
    ...projectionContracts.flatMap((projection) => projection.behaviorCeiling),
  ];
  const contractIds = new Set(bindings.map((binding) => binding.behaviorContractId));
  const domainIds = new Set(bindings.flatMap((binding) => binding.parameterBindings.map((parameter) => parameter.parameterDomainId)));
  const {
    revision: _revision, contentDigest: _contentDigest,
    modelGroups: _modelGroups, modelGroupStrategies: _modelGroupStrategies,
    revisionInputs, ...body
  } = source;
  const { modelGroupStrategyRegistryDigest: _modelGroupStrategyRegistryDigest, ...withoutModelGroupRegistry } = revisionInputs;
  const modelGroupStrategyKeys = new Set(modelGroups.map((group) =>
    `${group.modelGroupStrategy.modelGroupStrategyId}\0${group.modelGroupStrategy.modelGroupStrategyVersion}`));
  return validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', {
    ...body,
    revisionInputs: modelGroups.length === 0 ? withoutModelGroupRegistry : revisionInputs,
    deploymentGroups,
    deployments,
    projectionContracts,
    routingStrategies,
    behaviorContractDefinitions: source.behaviorContractDefinitions.filter((definition) => contractIds.has(definition.behaviorContractId)),
    parameterDomainDefinitions: source.parameterDomainDefinitions.filter((definition) => domainIds.has(definition.parameterDomainId)),
    ...(modelGroups.length === 0 ? {} : {
      modelGroups,
      modelGroupStrategies: source.modelGroupStrategies?.filter((strategy) =>
        modelGroupStrategyKeys.has(`${strategy.modelGroupStrategyId}\0${strategy.modelGroupStrategyVersion}`)),
    }),
  }));
}
