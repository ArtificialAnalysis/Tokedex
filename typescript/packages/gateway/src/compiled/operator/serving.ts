// Operator serving: the operator engine and the status of every declared
// model. Building it never throws for anything reviewed serving cares about:
// a model that collides with a reviewed address, or an operator authority that
// fails to compile, is disabled and reported, and reviewed serving is unaffected.

import { createInMemoryContinuationLeaseStore, type ContinuationLeaseStore } from '@tokedex/core/ir';
import { createEngine, type CompiledAuthenticationResolver, type CompiledEngine, type CompiledSlotResolver, type HealthTracker } from '@tokedex/engine';
import type {
  AdapterRegistrySnapshot,
  BehaviorContractRegistrySnapshot,
  ProjectionContractRegistrySnapshot,
  RoutingStrategyRegistrySnapshot,
} from '@tokedex/provider-configuration';
import { validateCompiledProviderConfiguration } from '@tokedex/provider-configuration';
import {
  createTrustedGatewayModelGroupStrategyRegistry, createTrustedGatewayRoutingStrategyRegistry,
} from '@tokedex/provider-runtime-assets/trusted-composition';
import { getInstalledRuntime } from '@tokedex/provider-runtime-assets/installed-runtime';
import type { DialectBinding } from '@tokedex/engine';
import { apiSelectionReason, withoutMessagesLimit, compileOperatorAuthority, createOperatorProjectionRegistry, OPERATOR_TENANT_ID, operatorCredentialPorts, providerHostedClientDialects, type OperatorAuthority } from '@tokedex/custom-models';
import { createOperatorAdapterRegistry, type OperatorAdapterOptions } from './composition.js';
import { createOperatorCredentialResolver, type OperatorCredentialResolverOptions } from './credentials.js';
import { admitOperatorAddresses, type AdmittedOperatorModel, type OperatorModelProblem } from './declarations.js';
import type { OperatorQualification } from './qualification-state.js';

export interface OperatorModelStatus {
  readonly publicModelId: string;
  readonly provider?: string;
  readonly status: 'serving' | 'disabled';
  readonly problem?: Pick<OperatorModelProblem, 'code' | 'message'>;
  readonly qualification?: Pick<OperatorQualification, 'status' | 'failure' | 'failedCheck'>;
}

export interface OperatorServing {
  readonly withoutLimit?: { readonly engine: CompiledEngine; readonly compiled: unknown; readonly reasons: ReadonlyMap<string, string> };
  /** Absent when no operator model is serving. */
  readonly engine?: CompiledEngine;
  readonly authority?: OperatorAuthority<AdmittedOperatorModel>;
  readonly models: readonly OperatorModelStatus[];
  readonly disabled: readonly OperatorModelProblem[];
  close(): Promise<void>;
}

export interface OperatorSnapshots {
  readonly adapterRegistry: AdapterRegistrySnapshot;
  readonly projectionContractRegistry: ProjectionContractRegistrySnapshot;
  readonly routingStrategyRegistry: RoutingStrategyRegistrySnapshot;
  readonly behaviorContractRegistry: BehaviorContractRegistrySnapshot;
}

export interface OperatorServingInput {
  /** Declarations that already passed `narrowOperatorDeclarations`. */
  readonly models: readonly AdmittedOperatorModel[];
  /** Every public id reviewed serving answers to, on any dialect. */
  readonly reviewedAddresses: Iterable<string>;
  readonly bindings: readonly DialectBinding[];
  readonly snapshots: OperatorSnapshots;
  readonly credentials: OperatorCredentialResolverOptions;
  readonly providerAuthentication?: (authority: OperatorAuthority<AdmittedOperatorModel>) => CompiledAuthenticationResolver;
  readonly providerSlots?: (authority: OperatorAuthority<AdmittedOperatorModel>) => CompiledSlotResolver;
  readonly pooledCredentials?: ReadonlySet<string>;
  readonly pooledModels?: ReadonlySet<string>;
  readonly continuationStore?: ContinuationLeaseStore;
  readonly egress: OperatorAdapterOptions;
  /** The operator tenant's own tracker; never the reviewed engine's. */
  readonly health?: HealthTracker;
  readonly now?: () => number;
}

const COMPILE_FAILED = 'the operator models could not be compiled; reviewed serving is unaffected';

export function createOperatorServing(input: OperatorServingInput): OperatorServing {
  const { admitted, disabled: collisions } = admitOperatorAddresses(input.models, input.reviewedAddresses);
  const registries = {
    reviewedAdapterRegistry: input.snapshots.adapterRegistry,
    projectionContractRegistry: input.snapshots.projectionContractRegistry,
    routingStrategyRegistry: input.snapshots.routingStrategyRegistry,
    behaviorContractRegistry: input.snapshots.behaviorContractRegistry,
  };
  const disabled: OperatorModelProblem[] = [...collisions];
  const routing = { groupHostedProviders: true, ...(input.pooledCredentials === undefined ? {} : { pooledCredentials: input.pooledCredentials }),
    ...(input.pooledModels === undefined ? {} : { pooledModels: input.pooledModels }) };
  // A server-URL model is served on its own API; a provider-hosted one on every API, translated to its own.
  const bindingsFor = (models: readonly AdmittedOperatorModel[]) => {
    const protocols = new Set(models.flatMap<string>(({ declaration }) => declaration.provider === undefined ? [declaration.protocol] : providerHostedClientDialects(declaration.protocol)));
    return input.bindings.filter((binding) => protocols.has(binding.clientDialectId));
  };
  const compilable = admitted.filter((model) => {
    const bindings = bindingsFor([model]);
    try {
      // A bad native profile/binding must not disable an unrelated peer.
      const authority = compileOperatorAuthority([model], registries, bindings, routing);
      createOperatorProjectionRegistry(input.snapshots.projectionContractRegistry, bindings, authority);
      return true;
    } catch {
      disabled.push({ index: input.models.indexOf(model), publicModelId: model.declaration.publicModelId, code: 'operator_compile_failed', message: COMPILE_FAILED });
      return false;
    }
  });
  disabled.sort((left, right) => left.index - right.index);
  const status = (disabled: readonly OperatorModelProblem[]): OperatorServing['models'] => {
    const byIndex = new Map(disabled.map((problem) => [problem.index, problem]));
    return input.models.map(({ declaration }, index) => {
      const problem = byIndex.get(index);
      const member = { publicModelId: declaration.publicModelId, ...(declaration.provider === undefined ? {} : { provider: declaration.provider }) };
      return problem === undefined
        ? { ...member, status: 'serving' as const }
        : { ...member, status: 'disabled' as const, problem: { code: problem.code, message: problem.message } };
    });
  };
  if (compilable.length === 0) {
    return { models: status(disabled), disabled, close: async () => undefined };
  }
  const bindings = bindingsFor(compilable);
  let adapters: ReturnType<typeof createOperatorAdapterRegistry> | undefined;
  try {
    const authority = compileOperatorAuthority(compilable, registries, bindings, routing);
    adapters = createOperatorAdapterRegistry(authority, input.egress);
    const slots = input.providerSlots?.(authority);
    const continuationStore = input.continuationStore ?? createInMemoryContinuationLeaseStore(input.now === undefined ? {} : { now: input.now });
    const engine = createEngine({
      mode: 'compiled',
      compiled: {
        input: authority.compiled,
        composition: {
          adapters,
          projections: createOperatorProjectionRegistry(input.snapshots.projectionContractRegistry, bindings, authority),
          routingStrategies: createTrustedGatewayRoutingStrategyRegistry(input.snapshots.routingStrategyRegistry),
          ...(authority.compiled.modelGroups === undefined ? {} : { modelGroupStrategies: createTrustedGatewayModelGroupStrategyRegistry(getInstalledRuntime().registries.modelGroupStrategy) }),
          behaviors: authority.capabilityAuthority,
          validator: { validate: validateCompiledProviderConfiguration },
        },
        ports: {
          ...operatorCredentialPorts(authority, createOperatorCredentialResolver(input.credentials), input.providerAuthentication?.(authority)),
          ...(slots === undefined ? {} : { slotResolver: slots }),
          // Live pool continuations use an operator-tenant namespace in the host store.
          continuationStore,
          ...(input.health === undefined ? {} : { health: input.health }),
          ...(input.now === undefined ? {} : { now: input.now }),
          // The gateway hands over capture hooks only when it audits, as for reviewed serving.
          keepRaw: true,
        },
      },
    });
    const registry = adapters;
    // Compile both choices against the same credentials and admission rules.
    // A refused request must never be retried on a different provider API.
    const reasons = new Map<string, string>();
    const alternate = compilable.map((model) => {
      const template = withoutMessagesLimit(model.declaration);
      if (template === undefined) return model;
      const declaration = { ...model.declaration, protocol: template.protocol, baseUrl: template.deployment.providerApiOrigin };
      const entry = [...authority.deployments.values()].find((candidate) => candidate.model === model)!;
      reasons.set(entry.deploymentId, apiSelectionReason(template.protocol));
      return { ...model, declaration };
    });
    const other = reasons.size === 0 ? undefined : createOperatorServing({ ...input, continuationStore, models: alternate, reviewedAddresses: [] });
    const withoutLimit = other?.engine === undefined || other.authority === undefined ? undefined
      : { engine: other.engine, compiled: other.authority.compiled, reasons };
    return { engine, authority, ...(withoutLimit === undefined ? {} : { withoutLimit }),
      models: status(disabled), disabled, close: async () => { await Promise.all([registry.close(), other?.close()]); } };
  } catch {
    void adapters?.close();
    const failed: OperatorModelProblem[] = [
      ...disabled,
      ...compilable.map((model) => ({
        index: input.models.indexOf(model),
        publicModelId: model.declaration.publicModelId,
        code: 'operator_compile_failed' as const,
        message: COMPILE_FAILED,
      })),
    ].sort((left, right) => left.index - right.index);
    return { models: status(failed), disabled: failed, close: async () => undefined };
  }
}

export { OPERATOR_TENANT_ID };
