import type { CatalogueContents } from '@tokedex/provider-configuration/catalogue-file';
import { indexModelMetadata, validateModelMetadataArtifact } from '@tokedex/provider-configuration/model-metadata';
import type { CompiledDeployment } from '@tokedex/provider-configuration/schemas';

import {
  buildBehaviorRegistry,
  buildDirectAdapterRegistry,
  buildModelGroupStrategyRegistry,
  buildProjectionRegistry,
  buildRoutingStrategyRegistry,
} from './trusted-registries.js';

const admitAny = () => undefined;

/**
 * The trusted registries built from a test catalogue's own registries, with no
 * installed-digest pin: the test catalogue's behaviour registry names its own
 * fixture domains, so the production pin would refuse it. Production keeps the
 * pinned factories in trusted-composition.ts. Like the installed registry, the
 * adapters are installed against the catalogue's own Deployments unless the
 * caller names others, so a templated host's implementation is installed too.
 */
export function testCatalogueRegistries(catalogue: Pick<CatalogueContents, 'registries'> & { readonly compiled?: Pick<CatalogueContents['compiled'], 'deployments'> }, endpoints?: readonly CompiledDeployment[]) {
  const { registries } = catalogue;
  if (registries.modelGroupStrategy === undefined) throw new Error('the catalogue carries no ModelGroup strategy registry');
  return {
    adapters: buildDirectAdapterRegistry(registries.adapter, admitAny, endpoints ?? catalogue.compiled?.deployments ?? []),
    projections: buildProjectionRegistry(registries.projectionContract, admitAny),
    routingStrategies: buildRoutingStrategyRegistry(registries.routingStrategy, admitAny),
    modelGroupStrategies: buildModelGroupStrategyRegistry(registries.modelGroupStrategy, admitAny),
    behaviors: buildBehaviorRegistry(registries.behaviorContract, admitAny, registries.adapter),
  };
}

/** The test catalogue's model metadata as the engine reads it, with no installed-digest pin. */
export function testCatalogueModelMetadata(catalogue: Pick<CatalogueContents, 'modelMetadata'>) {
  if (catalogue.modelMetadata === undefined) throw new Error('the catalogue carries no model metadata');
  return indexModelMetadata(validateModelMetadataArtifact(structuredClone(catalogue.modelMetadata)));
}
