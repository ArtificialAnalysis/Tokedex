import { validateCompiledProviderConfiguration, assertCatalogueUpstreamCapabilities, isImmutableUpstreamCapabilityAuthority, CatalogueArtifactSchema, AdapterRegistrySnapshotSchema, TenantConfigurationSchema, CompiledProviderConfigurationSchema, memberOnlyGroupId } from '@tokedex/provider-configuration';
// Node/Docker's sealed compiled authority.  The portable package owns the
// reviewed bytes and executable provider/projection registrations; this gateway
// contributes only its fixed HTTP bindings.

import { getInstalledRuntime } from '@tokedex/provider-runtime-assets/installed-runtime';
import { getInstalledAuthoring, getSupportedCataloguePredecessors } from '@tokedex/provider-runtime-assets/installed-authoring';
import { createInstalledComposition, attachInstalledRouters, getInstalledRouterPlan, installedRouterDefinitions } from '@tokedex/provider-runtime-assets/trusted-composition';
import { isDeepStrictEqual } from 'node:util';
import { createAdminConfiguration, type CreatedAdminConfiguration } from './admin-configuration.js';
import type { CompiledGatewayAuthority } from './from-store.js';
import type { AdmittedCompiledGroupPlan, CompiledEngineOptions } from '@tokedex/engine';
import type { ModelMetadataIndex } from '@tokedex/provider-configuration/model-metadata';
import type { CompiledProviderConfiguration, UpstreamCapabilityAuthority } from '@tokedex/provider-configuration';
import { compileStoredAuthoring, type CompiledGatewayAuthoring, type InstalledMemberRoots } from './authoring.js';
import { isObject } from '../config/parse.js';
import { preparedAdminConfiguration } from './admin-lifecycle.js';
import { modelAddedAtIndex } from './model-added-at.js';
import { providerNameIndex } from './provider-names.js';
import type { StoreState } from '../config/store-state.js';
import { admitCompiledGroups, createEngine, DialectRoutePlan } from '@tokedex/engine';
import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import {
  compiledAnthropicMessagesBinding,
  compiledGoogleGenerateContentBinding,
  compiledOpenAiChatBinding,
  compiledResponsesBinding,
} from './standard-bindings.js';

export interface InstalledCompiledGatewayAuthority {
  readonly memberRoots?: InstalledMemberRoots;
  readonly detachedRouters?: readonly { readonly modelGroupId: string; readonly publicModelId: string }[];
  readonly cataloguePredecessors?: { readonly target: string; readonly predecessors: readonly { readonly digest: string }[] };
  readonly authority: CompiledGatewayAuthority;
  /** Reviewed initial source closure for a fresh compiled mutable store. */
  readonly authoring: CompiledGatewayAuthoring;
  readonly initialAdminConfiguration: CreatedAdminConfiguration;
  /**
   * Admit a recompiled mutable Group candidate against fixed installed code and
   * registry bytes. This accepts no caller-supplied executable composition.
   */
  admit(input: unknown, authoring?: CompiledGatewayAuthoring): CompiledGatewayAuthority;
  /** Recompile and admit the state's persisted Group-only source closure. */
  resolve(state: StoreState): CompiledGatewayAuthority;
  /** Re-check before any credential is opened or provider factory is reachable. */
  validate(): void;
}

/** The sealed sources one installed authority is composed from. */
export interface InstalledCompiledGatewayAuthoritySources {
  readonly compiled: CompiledProviderConfiguration;
  readonly authoring: CompiledGatewayAuthoring;
  /** Built on first admission, not when the authority is created. */
  readonly composition: () => InstalledComposition;
}

type InstalledComposition = CompiledEngineOptions['compiled']['composition'] & { readonly modelMetadata: ModelMetadataIndex };

let installed: InstalledCompiledGatewayAuthority | undefined;

// The authorities this module built: the pinned one, and those the fixtures
// hook composes. Every entry point that takes an installed authority from its
// caller refuses any other object.
const built = new WeakSet<object>();
const branded = (authority: InstalledCompiledGatewayAuthority) => {
  built.add(authority);
  return authority;
};

/** Refuses an installed authority this module did not build. */
export function assertInstalledAuthority<Authority extends object>(authority: Authority): Authority {
  if (!built.has(authority)) throw new Error('the installed authority was not built by createInstalledCompiledGatewayAuthority');
  return authority;
}

/**
 * Compose the Node/Docker gateway from portable sealed bytes and fixed gateway
 * projections.  No mutable store state or credential enters this function.
 */
export function createInstalledCompiledGatewayAuthority(): InstalledCompiledGatewayAuthority {
  if (installed !== undefined) return installed;
  const runtime = getInstalledRuntime();
  installed = branded(composeInstalled({
    compiled: runtime.compiled,
    authoring: getInstalledAuthoring() as CompiledGatewayAuthoring,
    composition: createInstalledComposition,
  }, true, getSupportedCataloguePredecessors(), true));
  return installed;
}

/**
 * The one way an installed authority is built over other sources: only
 * installed-authority.fixtures.ts calls it, for the test catalogue, and no
 * package entry re-exports it.
 */
export function composeFixtureInstalledAuthority(sources: InstalledCompiledGatewayAuthoritySources, immutableRegistrations = false,
  cataloguePredecessors?: InstalledCompiledGatewayAuthority['cataloguePredecessors']): InstalledCompiledGatewayAuthority {
  return branded(composeInstalled(sources, immutableRegistrations, cataloguePredecessors));
}

/** An installed authority over the given sealed sources, admitted on first use. */
function composeInstalled(sources: InstalledCompiledGatewayAuthoritySources, immutableRegistrations: boolean, cataloguePredecessors?: InstalledCompiledGatewayAuthority['cataloguePredecessors'], detached = false): InstalledCompiledGatewayAuthority {
  let admitted: ReturnType<typeof admitInstalledAuthority> | undefined;
  const get = () => admitted ??= admitInstalledAuthority(sources.compiled, sources.authoring, sources.composition(), immutableRegistrations, detached);
  const admitInput = (input: unknown, authoring?: CompiledGatewayAuthoring) => get().admit(input, authoring);
  const authority = {
    ...(detached ? { detachedRouters: freeze(installedRouterDefinitions()) } : {}),
    ...(cataloguePredecessors === undefined ? {} : { cataloguePredecessors }),
    authoring: sources.authoring,
    get authority() { return get().authority; },
    get initialAdminConfiguration() { return structuredClone(get().initialAdminConfiguration); },
    admit: admitInput,
    resolve: (state: StoreState) => get().resolve(state, admitInput),
    validate: () => get().validate(),
  };
  // Spreading a getter would call it and admit everything before a refusal can run.
  if (detached) Object.defineProperty(authority, 'memberRoots', { enumerable: true, get: () => get().memberRoots! });
  return Object.freeze(authority);
}

function freeze<Value>(value: Value, seen = new WeakSet<object>()): Value {
  if (value !== null && typeof value === 'object' && !seen.has(value)) {
    seen.add(value);
    for (const child of Object.values(value)) freeze(child, seen);
    if (!Object.isFrozen(value)) Object.freeze(value);
  }
  return value;
}

/** Only reviewed factories opt in; generic fixture callbacks may retain mutable state. */
function freezeInstalledRegistrations(compiled: CompiledProviderConfiguration, composition: InstalledComposition): void {
  for (const deployment of compiled.deployments) freeze(composition.adapters.get(deployment.trustedImplementationId));
  for (const group of compiled.deploymentGroups) {
    freeze(composition.projections.get(group.projectionContract.trustedImplementationId, group.projectionContract.trustedImplementationVersion));
    freeze(composition.routingStrategies.get(group.routingStrategy.routingStrategyId, group.routingStrategy.routingStrategyVersion));
  }
  for (const registry of [composition.adapters, composition.projections, composition.routingStrategies, composition.behaviors,
    composition.validator, composition.modelGroupStrategies, composition.modelMetadata]) freeze(registry);
}

function freezeInstalledMetadata(metadata: ModelMetadataIndex): ModelMetadataIndex {
  const values = new WeakSet<object>();
  const readPrice = metadata.price;
  const readSources = metadata.sources;
  const readSchedule = metadata.schedule;
  const readIntelligence = metadata.intelligence;
  const readCostPerTask = metadata.costPerTask;
  const readTimePerTask = metadata.timePerTask;
  const readVariants = metadata.variants;
  freeze(metadata);
  return Object.freeze({
    modelMetadataContentDigest: metadata.modelMetadataContentDigest,
    priceLedgerDigest: metadata.priceLedgerDigest,
    publishedMetrics: freeze(structuredClone(metadata.publishedMetrics)),
    rankingAsOf: metadata.rankingAsOf,
    price: (endpointId: string) => freeze(readPrice.call(metadata, endpointId), values),
    sources: (endpointId: string) => freeze(readSources.call(metadata, endpointId), values),
    schedule: (endpointId: string) => freeze(readSchedule.call(metadata, endpointId), values),
    intelligence: (modelId: string, variantId: string) => freeze(readIntelligence.call(metadata, modelId, variantId), values),
    costPerTask: (modelId: string, variantId: string) => freeze(readCostPerTask.call(metadata, modelId, variantId), values),
    timePerTask: (modelId: string, variantId: string) => freeze(readTimePerTask.call(metadata, modelId, variantId), values),
    variants: (modelId: string) => freeze(readVariants.call(metadata, modelId), values),
  });
}

function admitInstalledAuthority(installedCompiled: CompiledProviderConfiguration, authoring: CompiledGatewayAuthoring, sourceComposition: InstalledComposition, immutableRegistrations: boolean, detached: boolean) {
  const memberRoots = !detached ? undefined : (() => {
    const { catalogueDigest, tenantConfigurationDigest: tenantDigest } = installedCompiled.revisionInputs;
    const members = Object.freeze([...new Set(getInstalledRouterPlan().modelGroups.flatMap((router) =>
      router.models.flatMap((member) => member.deploymentGroups.map(({ groupId }) => groupId))))]);
    const copies = new Set(members.map(memberOnlyGroupId));
    return Object.freeze({ catalogueDigest, tenantDigest, members, get copies(): ReadonlySet<string> { return new Set(copies); } });
  })();
  const behaviors = sourceComposition.behaviors;
  const reusePlans = immutableRegistrations && isImmutableUpstreamCapabilityAuthority(behaviors);
  const modelMetadata = reusePlans ? freezeInstalledMetadata(sourceComposition.modelMetadata) : sourceComposition.modelMetadata;
  const plans = new WeakMap<CompiledProviderConfiguration, AdmittedCompiledGroupPlan>();
  const validated = new WeakSet<CompiledProviderConfiguration>();
  const installedValidator = memberRoots !== undefined ? {
    validate: (input: unknown, authority: UpstreamCapabilityAuthority) => {
      const revision = CompiledProviderConfigurationSchema.shape.revisionInputs.safeParse(isObject(input) ? input['revisionInputs'] : undefined);
      return revision.success && revision.data.catalogueDigest === memberRoots.catalogueDigest
        ? validateCompiledProviderConfiguration(input, authority, memberRoots.copies)
        : sourceComposition.validator.validate(input, authority);
    },
  } : sourceComposition.validator;
  const privateValidator = reusePlans ? freeze(installedValidator) : undefined;
  // Only snapshots this admission owns can skip a proof. Caller-owned inputs,
  // even frozen ones or ones carrying an admitted digest, are checked afresh.
  const reusable = (input: unknown, authority: UpstreamCapabilityAuthority): input is CompiledProviderConfiguration =>
    authority === behaviors && isImmutableUpstreamCapabilityAuthority(behaviors) && typeof input === 'object' && input !== null
      && validated.has(input as CompiledProviderConfiguration);
  const validateInputSnapshot = (input: unknown): CompiledProviderConfiguration => {
    if (reusable(input, behaviors)) return input;
    const proof = privateValidator === undefined
      ? validateCompiledProviderConfiguration(input, behaviors)
      : privateValidator.validate(input, behaviors);
    const compiled = freeze(structuredClone(proof));
    validated.add(compiled);
    return compiled;
  };
  const planComposition: InstalledComposition = Object.freeze({
    ...sourceComposition,
    modelMetadata,
    ...(privateValidator === undefined ? {} : { validator: Object.freeze({
      validate(input: unknown, authority: UpstreamCapabilityAuthority) {
        return reusable(input, authority) ? input : privateValidator.validate(input, authority);
      },
    }) }),
  });
  const composition: InstalledComposition = Object.freeze({
    ...planComposition,
    validator: {
      validate(input: unknown, authority: UpstreamCapabilityAuthority) {
        const validator = memberRoots === undefined ? sourceComposition.validator : installedValidator;
        return validator.validate.call(validator, input, authority);
      },
    },
  });
  const bindings = Object.freeze([
    compiledOpenAiChatBinding(),
    compiledResponsesBinding(),
    compiledAnthropicMessagesBinding(),
    compiledGoogleGenerateContentBinding(),
  ]);
  const validateInput = (input: unknown, currentComposition?: CompiledGatewayAuthority['composition']) => {
    let compiled = validateInputSnapshot(input);
    let executionComposition: CompiledGatewayAuthority['composition'] = composition;
    if (reusePlans) {
      let plan = plans.get(compiled);
      if (plan === undefined) {
        freezeInstalledRegistrations(compiled, planComposition);
        plan = admitCompiledGroups(compiled, planComposition);
        if (detached) {
          if (compiled.contentDigest === installedCompiled.contentDigest) plan = attachInstalledRouters(plan);
          else {
            const base = getInstalledRouterPlan();
            const ids = new Set(compiled.deploymentGroups.map((group) => group.groupId));
            plan = attachInstalledRouters(base, plan, (id) => ids.has(memberOnlyGroupId(id)) ? memberOnlyGroupId(id) : id);
          }
        }
        compiled = plan.input;
        validated.add(compiled);
        plans.set(compiled, plan);
      }
      executionComposition = currentComposition ?? Object.freeze(plan.createComposition());
    }
    // Build the complete compiled Engine + gateway projection with a resolver
    // that can never open a key. This proves trusted registries and bindings
    // before custody.prime(), without making a provider factory reachable.
    const engine = createEngine({
      mode: 'compiled',
      compiled: {
        input: compiled,
        composition: executionComposition,
        ports: {
          authentication: {
            resolve: () => {
              throw new Error('compiled authority validation must not resolve credentials');
            },
            isReady: () => false,
          },
          continuationStore: createInMemoryContinuationLeaseStore(),
        },
      },
    });
    new DialectRoutePlan(engine, bindings);
    return { compiled, composition: executionComposition };
  };
  // The days Models were added come from the catalogue the served authority
  // was compiled from: a stored source when one is admitted, else the installed one.
  const installedCatalogue = CatalogueArtifactSchema.parse(authoring.catalogue);
  const installedAddedAt = modelAddedAtIndex(installedCatalogue);
  const installedProviderNames = providerNameIndex(installedCatalogue);
  const admit = (input: unknown, source?: CompiledGatewayAuthoring): CompiledGatewayAuthority => {
    let modelAddedAt = installedAddedAt;
    let providerNames = installedProviderNames;
    if (source !== undefined) {
      const catalogue = CatalogueArtifactSchema.parse(source.catalogue);
      assertCatalogueUpstreamCapabilities(catalogue,
        AdapterRegistrySnapshotSchema.parse(source.adapterRegistry).manifests, TenantConfigurationSchema.parse(source.tenantConfiguration).deployments, composition.behaviors);
      modelAddedAt = modelAddedAtIndex(catalogue);
      providerNames = providerNameIndex(catalogue);
    }
    const admitted = validateInput(input);
    return Object.freeze({ tenantId: admitted.compiled.tenantId, input: admitted.compiled, composition: admitted.composition, bindings, modelMetadata, modelAddedAt, providerNames });
  };
  const authority = admit(installedCompiled);
  const initialAdminConfiguration = createAdminConfiguration(authoring, undefined, undefined, memberRoots);
  if (initialAdminConfiguration.compiled.contentDigest !== installedCompiled.contentDigest) {
    throw new Error('installed authoring does not match compiled authority');
  }
  // Only this resolver knows that its saved-closure checks are exactly compile
  // plus installed admission. Custom resolvers must still run their own checks
  // and choose their own returned authority, even for an owned preparation.
  const resolve = (state: StoreState, owner: InstalledCompiledGatewayAuthority['admit']): CompiledGatewayAuthority => {
    if (state.adminConfiguration !== undefined && state.compiledAuthoring !== undefined) {
      const prepared = preparedAdminConfiguration({ adminConfiguration: state.adminConfiguration, compiledAuthoring: state.compiledAuthoring }, { authoring, admit: owner });
      if (prepared !== undefined) return prepared.authority;
    }
    return state.compiledAuthoring === undefined
      ? authority
      : isDeepStrictEqual(state.compiledAuthoring, initialAdminConfiguration.compiledAuthoring)
        ? authority
        : admit(compileStoredAuthoring(state.compiledAuthoring, memberRoots), state.compiledAuthoring);
  };
  return Object.freeze({ authority, authoring, memberRoots, initialAdminConfiguration, admit, resolve, validate: () => { validateInput(authority.input, authority.composition); } });
}
