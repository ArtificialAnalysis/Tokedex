// Compiled provider authority comes from a sealed revision. The controller
// owns prepare -> persist -> activate for each complete gateway snapshot.

import { OPERATOR_PROVIDER_ID } from '@tokedex/custom-models';
import type { CatalogueArtifact } from '@tokedex/provider-configuration';
import { GatewayError, type CompiledClientProfile } from '@tokedex/engine';
import type { CatalogueModel, CatalogueModelKind, CatalogueProvider, CatalogueReach, CatalogueSetupEfforts, ControllerCatalogue, GatewayController, PreparedMutation } from '../control-plane/controller.js';
import type { StoreState } from '../config/store-state.js';
import { providerDisplayNames } from '../control-plane/credential-bindings.js';
import { createCompiledGatewayApp, type CompiledGatewayApp } from './app.js';
import { keyAdmitsModel } from './app/principal.js';
import { keyDiscoveryScope, type KeyDiscoveryScope } from './app/exposure.js';
import { trackClose } from './app/runtime.js';
import type { CompiledGatewayDeps } from './app/gateway-inputs.js';

/** What the Providers page and a workspace's availability call `operator`: every custom model no reviewed provider's API serves. */
const CUSTOM_ENDPOINTS = 'Custom endpoints';

export interface CompiledGatewayController extends GatewayController {
  /** Components reporting reduced service on this replica's readiness probe. */
  degraded(): readonly string[];
  /** Close the live gateway's operator egress and wait for every gateway it replaced to finish closing. */
  close(): Promise<void>;
}

export interface CompiledGatewayControllerOptions {
  /** Builds a complete gateway snapshot from one mutable store state. */
  readonly createDeps: (state: StoreState) => CompiledGatewayDeps;
}

/**
 * Build a control-plane-compatible controller for one explicitly admitted
 * compiled authority revision.
 *
 * Every candidate compiled app is constructed before the caller persists its
 * state. `activate` publishes the prepared app and matching auth snapshot in
 * one reference swap, so a failed preparation or persistence leaves the live
 * gateway unchanged. Continuation stores stay stable when `createDeps` closes
 * over the gateway-owned ports rather than allocating them per candidate.
 */
export function createCompiledGatewayController(
  initial: StoreState,
  options: CompiledGatewayControllerOptions,
): CompiledGatewayController {
  const preparedApps = new WeakMap<PreparedMutation, CompiledGatewayApp>();
  const closing = new Set<Promise<void>>();
  let closed = false;

  let current = initial;
  let currentApp = createCompiledGatewayApp(options.createDeps(initial));
  let handler = (request: Request) => currentApp.app.fetch(request);

  const prepare = (next: StoreState): PreparedMutation => {
    const candidate = createCompiledGatewayApp(options.createDeps(next));
    const prepared: PreparedMutation = {
      state: next,
      handler: (request) => candidate.app.fetch(request),
    };
    preparedApps.set(prepared, candidate);
    return prepared;
  };

  const activate = (prepared: PreparedMutation): void => {
    const candidate = preparedApps.get(prepared);
    if (candidate === undefined) {
      throw new GatewayError('Configuration', 'compiled gateway activation requires a controller-prepared candidate');
    }
    if (closed) {
      trackClose(closing, candidate.runtime.close());
      return;
    }
    const previous = currentApp;
    current = prepared.state;
    currentApp = candidate;
    handler = prepared.handler;
    // Operator egress pools close after in-flight requests on them finish.
    trackClose(closing, previous.runtime.close());
  };

  return {
    state: () => current,
    degraded: () => currentApp.runtime.degraded(),
    prepare,
    activate,
    apply(next) {
      activate(prepare(next));
    },
    fetch: (request) => handler(request),
    customModelStatuses: () => currentApp.runtime.customModels(),
    routerCustomMemberStatuses: () => currentApp.runtime.routerCustomMemberStatuses(),
    async inspectModelGroups(inputs, state) {
      const candidate = state === undefined || state === current ? undefined : createCompiledGatewayApp(options.createDeps(state));
      try {
        return inputs.map((input) => (candidate ?? currentApp).runtime.inspectModelGroup(input));
      } finally {
        await candidate?.runtime.close();
      }
    },
    catalogue: (workspaceId) => {
      const runtime = currentApp.runtime;
      const fixed = fixedCatalogueOf(currentApp, current);
      // Readiness changes between requests (credentials, health), so what reads it is read for each view, once,
      // and only when a reader asks for it: each of these walks every admitted Group.
      // For one workspace, only what its own keys can reach is ready: a key pool may leave it out.
      const ready = once(() => new Set(runtime.readyDeploymentIds(workspaceId)));
      const models = once(() => catalogueModels(runtime));
      const groups = once(() => runtime.inventoryView());
      const reach = once(() => catalogueReach(runtime, fixed.providerOf, ready(), workspaceId !== undefined));
      const providers = once(() => {
        const readyProviders = new Set([...fixed.providerOf].filter(([deploymentId]) => ready().has(deploymentId)).map(([, provider]) => provider));
        return fixed.providers.map((provider) => ({ ...provider, ready: readyProviders.has(provider.id) }));
      });
      return {
        ...(fixed.providerIds === undefined ? {} : { providerIds: fixed.providerIds }),
        get models() { return models(); },
        accepts: fixed.accepts,
        known: fixed.known,
        get groups() { return groups(); },
        customModels: fixed.customModels,
        deployments: fixed.deployments,
        prices: fixed.prices,
        deploymentPrices: fixed.deploymentPrices,
        get reach() { return reach(); },
        get providers() { return providers(); },
        setupEfforts: (key) => catalogueSetupEfforts(runtime, keyDiscoveryScope(key), (id) => keyAdmitsModel(key, id)),
      };
    },
    close: async () => {
      closed = true;
      await Promise.all([currentApp.runtime.close(), ...closing]);
    },
  };
}

type CompiledRuntime = CompiledGatewayApp['runtime'];

/** What one published snapshot fixes in the catalogue view: none of it reads readiness. */
interface FixedCatalogue extends Pick<ControllerCatalogue, 'providerIds' | 'accepts' | 'known' | 'customModels' | 'deployments' | 'prices' | 'deploymentPrices'> {
  /** Each deployment's provider as access judges it: a reviewed deployment's own, or a custom model's. */
  readonly providerOf: ReadonlyMap<string, string>;
  readonly providers: readonly Omit<CatalogueProvider, 'ready'>[];
}

const fixedCatalogues = new WeakMap<CompiledGatewayApp, FixedCatalogue>();

/** Built once for each app the controller publishes: it serves one store state, and the controller never replaces its snapshot in place. */
function fixedCatalogueOf(app: CompiledGatewayApp, state: StoreState): FixedCatalogue {
  let fixed = fixedCatalogues.get(app);
  if (fixed === undefined) {
    fixed = fixedCatalogue(app.runtime, state);
    fixedCatalogues.set(app, fixed);
  }
  return fixed;
}

function fixedCatalogue(runtime: CompiledRuntime, state: StoreState): FixedCatalogue {
  // Scoping may name any Group or ModelGroup the installed authority
  // holds, and any served custom model, served now or not, so enabling one
  // later needs no key to be re-issued. An inventory lists every admitted
  // Group whatever its readiness, so these ids are fixed for the snapshot.
  const known = Object.freeze([...new Set(
    [...runtime.inventory(), ...runtime.modelGroupInventory(), ...runtime.unreviewedInventory()].map((group) => group.publicModelId),
  )]);
  const accepted = new Set(known);
  const deployments = Object.freeze(runtime.deployments().map((deployment) => Object.freeze(deployment)));
  // A custom model's deployment counts as the provider access judges it by: a reviewed one's, or Custom endpoints.
  const providerOf = new Map([...deployments.map((deployment) => [deployment.deploymentId, deployment.provider] as const), ...runtime.unreviewedProviders()]);
  const names = providerDisplayNames(state);
  const providerCatalogue = state.compiledAuthoring?.catalogue as CatalogueArtifact | undefined;
  return {
    ...(providerCatalogue === undefined ? {} : { providerIds: Object.freeze(providerCatalogue.providers.map((provider) => provider.providerId)) }),
    accepts: (modelId) => accepted.has(modelId),
    known,
    customModels: runtime.customModels(),
    deployments,
    prices: runtime.cataloguePrices(),
    deploymentPrices: runtime.deploymentPrices(),
    providerOf,
    providers: Object.freeze([...new Set(providerOf.values())].sort().map((id) => Object.freeze({
      id,
      displayName: id === OPERATOR_PROVIDER_ID ? CUSTOM_ENDPOINTS : names(id),
    }))),
  };
}

/** Every model discovery lists now, with the client dialects serving it. */
function catalogueModels(runtime: CompiledRuntime): CatalogueModel[] {
  const hostedProviders = runtime.unreviewedHostedProviders();
  const models = new Map<string, { clientDialects: string[]; kind: CatalogueModelKind; clientProfiles: Record<string, CompiledClientProfile> }>();
  const sources: ReadonlyArray<readonly [CatalogueModelKind, ReadonlyArray<{
    readonly publicModelId: string;
    readonly clientDialectId: string;
    readonly clientProfile?: CompiledClientProfile;
    readonly deploymentIds?: readonly string[];
  }>]> = [
    ['group', runtime.discovery()],
    ['model-group', runtime.modelGroupDiscovery()],
    ['custom', runtime.unreviewedDiscovery()],
  ];
  for (const [kind, entries] of sources) {
    for (const entry of entries) {
      const model = models.get(entry.publicModelId) ?? { clientDialects: [], kind, clientProfiles: {} };
      if (!model.clientDialects.includes(entry.clientDialectId)) model.clientDialects.push(entry.clientDialectId);
      const providerHosted = entry.deploymentIds?.some((id) => hostedProviders.has(id));
      if ((kind !== 'custom' || providerHosted === true) && entry.clientProfile !== undefined) {
        model.clientProfiles[entry.clientDialectId] = withoutSetupEfforts(entry.clientProfile);
      }
      models.set(entry.publicModelId, model);
    }
  }
  return [...models].map(([id, { clientDialects, kind, clientProfiles }]) => ({
    id, clientDialects, kind,
    ...(kind === 'custom' || !clientProfiles['openai.responses'] ? {} : {
      codexSearch: runtime.codexSearch(id, clientProfiles['openai.responses'], {}),
    }),
    ...(Object.keys(clientProfiles).length === 0 ? {} : { clientProfiles }),
  }));
}

/**
 * Without a key, a setup cannot tell which members its calls reach, so it
 * keeps the efforts they all share: only a key's view carries the others'.
 */
function withoutSetupEfforts(profile: CompiledClientProfile): CompiledClientProfile {
  if (profile.setupReasoningEfforts === undefined) return profile;
  const { setupReasoningEfforts: _keyed, ...shared } = profile;
  return shared;
}

/** Connect combines the shared profile with just this key's setup efforts.
 * Inspect that same combination under the key's provider restrictions. */
function catalogueSetupEfforts(runtime: CompiledRuntime, scope: KeyDiscoveryScope, allows: (id: string) => boolean): CatalogueSetupEfforts[] {
  const shared = new Map([...runtime.discovery(), ...runtime.modelGroupDiscovery()]
    .filter((entry) => entry.clientDialectId === 'openai.responses')
    .map((entry) => [entry.publicModelId, entry.clientProfile]));
  return [...runtime.discovery(scope), ...runtime.modelGroupDiscovery(scope)].flatMap((entry) => {
    if (!allows(entry.publicModelId)) return [];
    const efforts = entry.clientProfile?.setupReasoningEfforts;
    const profile = shared.get(entry.publicModelId);
    const codexSearch = entry.clientDialectId === 'openai.responses' && profile
      ? runtime.codexSearch(entry.publicModelId, {
        ...withoutSetupEfforts(profile), ...(efforts === undefined ? {} : { setupReasoningEfforts: efforts }),
      }, scope) : undefined;
    return efforts === undefined && codexSearch === undefined ? [] : [{
      id: entry.publicModelId, clientDialect: entry.clientDialectId,
      ...(efforts === undefined ? {} : { setupReasoningEfforts: efforts }),
      ...(codexSearch === undefined ? {} : { codexSearch }),
    }];
  });
}

/** Each enabled, listed model a key may name, served now or not, and what serves it. */
function catalogueReach(runtime: CompiledRuntime, providerOf: ReadonlyMap<string, string>, ready: ReadonlySet<string>, scoped: boolean): CatalogueReach[] {
  // Each of these walks every admitted Group and reads its readiness, so each is read once.
  const inventory = runtime.inventory();
  const modelGroupInventory = runtime.modelGroupInventory();
  const unreviewedInventory = runtime.unreviewedInventory();
  // An enabled Group's deployments by its id, so a ModelGroup is reached through its candidates'.
  const groupDeployments = new Map<string, Set<string>>();
  for (const group of inventory) {
    if (!group.enabled) continue;
    const held = groupDeployments.get(group.groupId) ?? new Set<string>();
    for (const deploymentId of group.deploymentIds) held.add(deploymentId);
    groupDeployments.set(group.groupId, held);
  }
  const reachOf = new Map<string, { kind: CatalogueModelKind; deploymentIds: Set<string>; available: boolean }>();
  const reached = (id: string, kind: CatalogueModelKind, deploymentIds: Iterable<string>, available: boolean): void => {
    const entry = reachOf.get(id) ?? { kind, deploymentIds: new Set<string>(), available: false };
    for (const deploymentId of deploymentIds) entry.deploymentIds.add(deploymentId);
    entry.available ||= available;
    reachOf.set(id, entry);
  };
  // What a key may name: enabled and listed, and a Group only where its id addresses it.
  for (const [kind, groups] of [['group', inventory], ['custom', unreviewedInventory]] as const) {
    for (const group of groups) {
      if (!group.enabled || !group.listed || !group.addressable) continue;
      reached(group.publicModelId, kind, group.deploymentIds, group.available);
    }
  }
  for (const group of modelGroupInventory) {
    if (!group.enabled || !group.listed) continue;
    reached(group.publicModelId, 'model-group', group.candidateGroupIds.flatMap((groupId) => [...(groupDeployments.get(groupId) ?? [])]), group.available);
  }
  const providersOf = (deploymentIds: Iterable<string>): string[] => [...new Set([...deploymentIds].flatMap((deploymentId) => {
    const provider = providerOf.get(deploymentId);
    return provider === undefined ? [] : [provider];
  }))].sort();
  return [...reachOf].map(([id, entry]) => {
    const deploymentIds = [...entry.deploymentIds].sort();
    return { id, kind: entry.kind, providers: providersOf(deploymentIds), readyProviders: providersOf(deploymentIds.filter((deploymentId) => ready.has(deploymentId))), deploymentIds,
      // For one workspace, a model is served only through a deployment its keys can reach.
      available: entry.available && (!scoped || deploymentIds.some((deploymentId) => ready.has(deploymentId))) };
  });
}

function once<Value>(read: () => Value): () => Value {
  let cached: { readonly value: Value } | undefined;
  return () => (cached ??= { value: read() }).value;
}
