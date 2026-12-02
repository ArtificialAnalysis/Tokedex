import { validateFixtureCompiled as validateCompiledProviderConfiguration } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import { admitCompiledGroups, type CompileCompiledGroupsOptions, type CompiledConfigurationValidator } from '@tokedex/engine';
import {
  AdapterRegistrySnapshotSchema,
  BehaviorContractRegistrySnapshotSchema,
  CompiledProviderConfigurationSchema,
  ProjectionContractRegistrySnapshotSchema,
  RoutingStrategyRegistrySnapshotSchema,
  type CompiledProviderConfiguration,
} from '@tokedex/provider-configuration';
import { getModelGroupStrategyRegistrySnapshot } from '@tokedex/provider-runtime-assets/compiled-authority';
const MODEL_GROUP_STRATEGY_REGISTRY_SNAPSHOT = getModelGroupStrategyRegistrySnapshot();
import { createTrustedGatewayModelGroupStrategyRegistry } from '@tokedex/provider-runtime-assets/trusted-composition';
import {
  createTrustedDirectAdapterRegistry,
  createTrustedGatewayBehaviorRegistry,
  createTrustedGatewayProjectionRegistry,
  createTrustedGatewayRoutingStrategyRegistry,
} from '@tokedex/provider-runtime-config';
import { productionArtifact, testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { testCatalogueRegistries } from '../../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import type { GatewayDialectBinding } from './standard-bindings.js';
import type { CompiledGatewayAuthority } from './from-store.js';

function deepFreeze<Value>(value: Value): Value {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

type Registries = Required<Omit<CompileCompiledGroupsOptions, 'validator' | 'modelMetadata' | 'admittedPlan'>>;

interface RegistrySnapshots {
  readonly adapter: { readonly manifests: readonly { readonly trustedImplementationId: string }[] };
  readonly projectionContract: { readonly contracts: readonly { readonly trustedImplementationId: string; readonly trustedImplementationVersion: string }[] };
  readonly routingStrategy: { readonly strategies: readonly { readonly routingStrategyId: string; readonly routingStrategyVersion: string }[] };
}

interface GatewayTestAuthority {
  readonly input: CompiledProviderConfiguration;
  readonly validator: CompiledConfigurationValidator & { validate(input: unknown): CompiledProviderConfiguration };
  readonly createComposition: () => CompileCompiledGroupsOptions;
}

// Validate and freeze one complete authority once, so HTTP tests admit every
// Group it ships without cloning and revalidating it per app.
function gatewayTestAuthority(compiled: unknown, snapshots: RegistrySnapshots, registries: Registries): GatewayTestAuthority {
  const input = deepFreeze(CompiledProviderConfigurationSchema.parse(compiled));
  const validatedInput = deepFreeze(validateCompiledProviderConfiguration(input, registries.behaviors));
  const validatedInputs = new WeakSet<object>([input, validatedInput]);
  // Only this fixture's immutable identities were already validated. A caller's
  // clone or custom artifact always takes the real validation path, every time.
  const validator: CompiledConfigurationValidator & { validate(input: unknown): CompiledProviderConfiguration } = Object.freeze({
    validate(candidate: unknown) {
      return candidate !== null && typeof candidate === 'object' && validatedInputs.has(candidate)
        ? validatedInput
        : validateCompiledProviderConfiguration(candidate, registries.behaviors);
    },
  });
  // Registries hide their lookup maps in closures. Freeze the values they expose
  // as well as the wrappers, so sharing their admitted authority cannot leak edits.
  for (const manifest of snapshots.adapter.manifests) deepFreeze(registries.adapters.get(manifest.trustedImplementationId));
  for (const contract of snapshots.projectionContract.contracts) {
    deepFreeze(registries.projections.get(contract.trustedImplementationId, contract.trustedImplementationVersion));
  }
  for (const strategy of snapshots.routingStrategy.strategies) {
    deepFreeze(registries.routingStrategies.get(strategy.routingStrategyId, strategy.routingStrategyVersion));
  }
  const shared = deepFreeze({ ...registries });
  const plan = admitCompiledGroups(input, Object.freeze({ ...shared, validator }));
  validatedInputs.add(plan.input);
  return Object.freeze({
    input: plan.input,
    validator,
    // Fresh wrappers let a test override composition without changing another app.
    createComposition: plan.createComposition,
  });
}

const testAuthority = gatewayTestAuthority(testCatalogue().compiled, testCatalogue().registries, testCatalogueRegistries(testCatalogue()));

/** The test catalogue's compiled authority, validated once and deep-frozen. */
export const COMPILED_GATEWAY_TEST_INPUT = testAuthority.input;
export const compiledGatewayTestValidator = testAuthority.validator;
/** The test catalogue's trusted registries, in wrappers a test may override. */
export const createCompiledGatewayTestComposition = testAuthority.createComposition;

/** A gateway authority over the test catalogue, served through these bindings. */
export function testCatalogueGatewayAuthority(bindings: readonly GatewayDialectBinding[]): CompiledGatewayAuthority {
  return {
    tenantId: COMPILED_GATEWAY_TEST_INPUT.tenantId,
    input: COMPILED_GATEWAY_TEST_INPUT,
    composition: createCompiledGatewayTestComposition(),
    bindings,
  };
}

let productionAuthority: GatewayTestAuthority | undefined;

/**
 * The shipped production authority, for the HTTP tests that still select
 * production models by id until they move to the test catalogue.
 */
export function productionGatewayTestAuthority(): GatewayTestAuthority {
  if (productionAuthority !== undefined) return productionAuthority;
  const adapter = AdapterRegistrySnapshotSchema.parse(productionArtifact('adapter-registry.v1.json'));
  const projectionContract = ProjectionContractRegistrySnapshotSchema.parse(productionArtifact('projection-contract-registry.v1.json'));
  const routingStrategy = RoutingStrategyRegistrySnapshotSchema.parse(productionArtifact('routing-strategy-registry.v1.json'));
  productionAuthority = gatewayTestAuthority(productionArtifact('compiled.v1.json'), { adapter, projectionContract, routingStrategy }, {
    adapters: createTrustedDirectAdapterRegistry(adapter),
    projections: createTrustedGatewayProjectionRegistry(projectionContract),
    routingStrategies: createTrustedGatewayRoutingStrategyRegistry(routingStrategy),
    behaviors: createTrustedGatewayBehaviorRegistry(BehaviorContractRegistrySnapshotSchema.parse(productionArtifact('behavior-contract-registry.v1.json'))),
    modelGroupStrategies: createTrustedGatewayModelGroupStrategyRegistry(MODEL_GROUP_STRATEGY_REGISTRY_SNAPSHOT),
  });
  return productionAuthority;
}
