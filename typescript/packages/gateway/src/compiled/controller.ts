// Compiled provider authority comes from a sealed revision. The controller
// owns prepare -> persist -> activate for each complete gateway snapshot.

import { OPERATOR_PROVIDER_ID } from '@tokedex/custom-models';
import type { CatalogueArtifact } from '@tokedex/provider-configuration';
import { GatewayError, type CompiledClientProfile } from '@tokedex/engine';
import type { CatalogueModelKind, GatewayController, PreparedMutation } from '../control-plane/controller.js';
import type { StoreState } from '../config/store-state.js';
import { providerDisplayNames } from '../control-plane/credential-bindings.js';
import { createCompiledGatewayApp, trackClose, type CompiledGatewayApp, type CompiledGatewayDeps } from './app.js';

/** What the Providers page and a workspace's availability call `operator`: every custom model no reviewed provider's API serves. */
const CUSTOM_ENDPOINTS = 'Custom endpoints';

export interface CompiledGatewayController extends GatewayController {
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
    catalogue: () => {
      const runtime = currentApp.runtime;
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
            model.clientProfiles[entry.clientDialectId] = entry.clientProfile;
          }
          models.set(entry.publicModelId, model);
        }
      }
      // Scoping may name any Group or ModelGroup the installed authority
      // holds, and any served custom model, served now or not, so enabling one
      // later needs no key to be re-issued.
      const known = [...new Set(
        [...runtime.inventory(), ...runtime.modelGroupInventory(), ...runtime.unreviewedInventory()].map((group) => group.publicModelId),
      )];
      const accepted = new Set(known);
      const deployments = runtime.deployments();
      // A custom model's deployment counts as the provider access judges it by: a reviewed one's, or Custom endpoints.
      const customProviders = runtime.unreviewedProviders();
      const providerOf = new Map([...deployments.map((deployment) => [deployment.deploymentId, deployment.provider] as const), ...customProviders]);
      const ready = new Set(runtime.readyDeploymentIds());
      // An enabled Group's deployments by its id, so a ModelGroup is reached through its candidates'.
      const groupDeployments = new Map<string, Set<string>>();
      for (const group of runtime.inventory()) {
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
      for (const [kind, inventory] of [['group', runtime.inventory()], ['custom', runtime.unreviewedInventory()]] as const) {
        for (const group of inventory) {
          if (!group.enabled || !group.listed || !group.addressable) continue;
          reached(group.publicModelId, kind, group.deploymentIds, group.available);
        }
      }
      for (const group of runtime.modelGroupInventory()) {
        if (!group.enabled || !group.listed) continue;
        reached(group.publicModelId, 'model-group', group.candidateGroupIds.flatMap((groupId) => [...(groupDeployments.get(groupId) ?? [])]), group.available);
      }
      const providersOf = (deploymentIds: Iterable<string>): string[] => [...new Set([...deploymentIds].flatMap((deploymentId) => {
        const provider = providerOf.get(deploymentId);
        return provider === undefined ? [] : [provider];
      }))].sort();
      const names = providerDisplayNames(current);
      const providerCatalogue = current.compiledAuthoring?.catalogue as CatalogueArtifact | undefined;
      return {
        ...(providerCatalogue === undefined ? {} : { providerIds: providerCatalogue.providers.map((provider) => provider.providerId) }),
        models: [...models].map(([id, { clientDialects, kind, clientProfiles }]) => ({ id, clientDialects, kind, ...(Object.keys(clientProfiles).length === 0 ? {} : { clientProfiles }) })),
        accepts: (modelId) => accepted.has(modelId),
        known,
        groups: runtime.inventoryView(),
        customModels: runtime.customModels(),
        deployments,
        prices: runtime.cataloguePrices(),
        deploymentPrices: runtime.deploymentPrices(),
        reach: [...reachOf].map(([id, entry]) => {
          const deploymentIds = [...entry.deploymentIds].sort();
          return { id, kind: entry.kind, providers: providersOf(deploymentIds), readyProviders: providersOf(deploymentIds.filter((deploymentId) => ready.has(deploymentId))), deploymentIds, available: entry.available };
        }),
        providers: [...new Set(providerOf.values())].sort().map((id) => ({
          id,
          displayName: id === OPERATOR_PROVIDER_ID ? CUSTOM_ENDPOINTS : names(id),
          ready: [...providerOf].some(([deploymentId, provider]) => provider === id && ready.has(deploymentId)),
        })),
      };
    },
    close: async () => {
      closed = true;
      await Promise.all([currentApp.runtime.close(), ...closing]);
    },
  };
}
