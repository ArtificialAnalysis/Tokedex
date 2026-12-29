import type { CompiledGatewaySnapshot, CompiledGatewaySnapshotInput, CompiledOperatorSnapshot } from './snapshot.js';
import {
  type HealthTracker,
  DEFAULT_CONTINUATION_TTL_MS,
  type CompiledClientProfile,
  type ModelGroupReadinessInput,
  type ModelGroupReadiness,
  type CompiledDeploymentProfile,
  GatewayError,
  DialectRoutePlan,
  createEngine,
  type CompiledEngine,
  type CompiledForeignMembers,
  type CompiledExposureScope,
  type GatewayGroupInventory,
  type GatewayModelGroupInventory,
} from '@tokedex/engine';
import { type KeyDiscoveryScope, providerPriceWire, exposureScopeOf, routedPublicIds } from './exposure.js';
import { inspectCodexSearch } from '../codex-search.js';
import type { CatalogueDeployment } from '../../pricing/types.js';
import { type CataloguePrices, cataloguePrices } from '../../pricing/catalogue-prices.js';
import { type DeploymentPriceIndex, installedDeploymentPrices } from '../../pricing/pricer.js';
import { operatorPublicInventory, NO_ACCESS_PROVIDERS, customModelProviders } from './operator-inventory.js';
import { modelGroupInventoryView } from './inventory-view.js';
import { operatorPublicRouteId } from '../operator/route-id.js';
import { OPERATOR_CLIENT_DIALECTS, legacyOperatorDeploymentId } from '@tokedex/custom-models';
import { servingDisclosure, combinedDisclosure } from './serving-disclosure.js';
import { publicModelIdKey } from '../operator/declarations.js';
import { dialectErrorEncodings } from '../standard-bindings.js';
import { contentDigest, type CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { groupAddedAt } from '../model-added-at.js';
import { retiringLast } from '@tokedex/provider-configuration/group-operations';
import { modelPickerAliases } from './picker-aliases.js';
import { groupReleaseSlugs } from '../model-releases.js';
import type { OperatorModelStatus } from '../operator/serving.js';
import type { AccessAuthResult } from '../../auth/access-types.js';

const SNAPSHOTS = new WeakMap<CompiledGatewayRuntime, CompiledGatewaySnapshot>();

const TENANTS = new WeakMap<CompiledGatewayRuntime, string>();

const HEALTH = new WeakMap<CompiledGatewayRuntime, HealthTracker>();

const KEEP_RAW = new WeakMap<CompiledGatewayRuntime, boolean>();

const CLOSING = new WeakMap<CompiledGatewayRuntime, Set<Promise<void>>>();

export const COMPILED_CONTINUATION_RESERVATION_TTL_MS = 5 * 60_000;

/**
 * Atomically swappable gateway and Engine authority.  A replacement candidate is
 * fully validated before it becomes visible to any request.
 */
export class CompiledGatewayRuntime {
  readonly #continuationTtlMs: number;
  /**
   * `health` observes every Engine this runtime admits whose ports compose no
   * tracker of their own. `keepRaw` decides whether its Engines' providers keep
   * the native payload, whatever the gateway's ports say.
   */
  constructor(input: CompiledGatewaySnapshotInput, tenantId: string, health?: HealthTracker, keepRaw = false, continuationTtlMs = DEFAULT_CONTINUATION_TTL_MS) {
    this.#continuationTtlMs = continuationTtlMs;
    const snapshot = CompiledGatewayRuntime.build(input, health, keepRaw, continuationTtlMs);
    CompiledGatewayRuntime.assertTenant(snapshot, tenantId);
    SNAPSHOTS.set(this, snapshot);
    TENANTS.set(this, tenantId);
    KEEP_RAW.set(this, keepRaw);
    CLOSING.set(this, new Set());
    if (health !== undefined) HEALTH.set(this, health);
  }

  /** Operator-safe state only; executable Engine and codec handles stay private. */
  inventory(): readonly GatewayGroupInventory[] { return snapshotFor(this).plan.inventory(); }
  /** Public discovery, under one caller's scope when given (`keyDiscoveryScope`). */
  codexSearch(model: string, profile: CompiledClientProfile, scope: KeyDiscoveryScope) {
    return inspectCodexSearch(snapshotFor(this).engine, TENANTS.get(this)!, model, profile, scope);
  }

  discovery(scope?: KeyDiscoveryScope): readonly GatewayGroupInventory[] { return snapshotFor(this).plan.discovery(scope); }
  /** Every admitted deployment's sealed provider, ProviderApi and upstream model, as prices are keyed. */
  deployments(): readonly CatalogueDeployment[] {
    const snapshot = snapshotFor(this);
    return [...snapshot.disclosure.deployments, ...(snapshot.operator?.disclosure.deployments ?? [])]
      .map(([deploymentId, served]) => {
        const legacyDeploymentId = snapshot.operator?.legacyDeploymentIds.get(deploymentId);
        return { deploymentId, provider: served.provider, providerApiId: served.providerApiId, model: served.model,
          ...(legacyDeploymentId === undefined ? {} : { legacyDeploymentId }) };
      });
  }
  /** The installed catalogue's route prices, if it carries any. */
  cataloguePrices(): CataloguePrices | undefined { return snapshotFor(this).prices; }
  /** Each deployment's own price in the installed snapshot, if any has one. */
  deploymentPrices(): DeploymentPriceIndex | undefined { return snapshotFor(this).deploymentPrices; }
  /** The deployments, reviewed and operator-declared, whose credentials and endpoint are ready now, for one workspace's keys when given. */
  readyDeploymentIds(workspaceId?: string): readonly string[] {
    const snapshot = snapshotFor(this);
    return [...snapshot.engine.readyDeploymentIds(workspaceId), ...(snapshot.operator?.engine.readyDeploymentIds(workspaceId) ?? [])];
  }
  /** Operator-declared models' Groups; never merged into the reviewed inventory. */
  unreviewedInventory(): readonly GatewayGroupInventory[] { return operatorPublicInventory(snapshotFor(this).operator); }
  unreviewedDiscovery(): readonly GatewayGroupInventory[] { return operatorPublicInventory(snapshotFor(this).operator, undefined, true); }
  /** Custom deployments that borrow a reviewed provider API. */
  unreviewedHostedProviders(): ReadonlyMap<string, string> { return snapshotFor(this).operator?.hostedProviders ?? NO_ACCESS_PROVIDERS; }
  /** Each custom model's deployment, by id, with the provider access judges it by (`customModelProviders`). */
  unreviewedProviders(): ReadonlyMap<string, string> { return snapshotFor(this).operator?.disclosure.accessProviders ?? NO_ACCESS_PROVIDERS; }
  customModels() { return snapshotFor(this).customModels; }
  /** Readiness names only: `custom_models` while any declared custom model is disabled. */
  degraded(): readonly string[] { return this.customModels().some((model) => model.status === 'disabled') ? ['custom_models'] : []; }
  /** ModelGroups per client dialect, each unavailable with its reason while it cannot serve. */
  modelGroups() { return snapshotFor(this).engine.modelGroups(); }
  /** Draft inspection uses admitted bindings and engine readiness, narrowed by this host's dialect admission. */
  inspectModelGroup(input: ModelGroupReadinessInput): ModelGroupReadiness {
    const snapshot = snapshotFor(this);
    const allowed = input.members.filter((member) => snapshot.plan.admittedGroup(member.groupId)?.gatewayStatus === 'routeable');
    const inspected = snapshot.engine.inspectModelGroup({ ...input, members: allowed });
    return { ...inspected, candidates: input.members.map((member) => inspected.candidates.find((candidate) => candidate.groupId === member.groupId && candidate.modelId === member.modelId)
      ?? { modelId: member.modelId, groupId: member.groupId, available: false, reason: 'unsupported-or-missing-group' }) };
  }
  /** The installed reviewed metadata that cost and quality ModelGroups rank by, if any. */
  modelMetadataContentDigest(): string | undefined {
    return snapshotFor(this).modelMetadataContentDigest;
  }
  modelGroupInventory(): readonly GatewayModelGroupInventory[] { return snapshotFor(this).plan.modelGroupInventory(); }
  /** Each router dialect's custom members with whether each serves, and the Engine's reason one does not. */
  routerCustomMemberStatuses() {
    const snapshot = snapshotFor(this);
    return [...snapshot.plan.modelGroupInventory(), ...snapshot.engine.unplacedForeignMembers()].flatMap((row) => (row.foreignMembers ?? []).map(({ publicModelId, available, reason }) => ({
      modelGroupId: row.modelGroupId, clientDialectId: row.clientDialectId, customModel: publicModelId, available, ...(reason === undefined ? {} : { reason }),
    })));
  }
  modelGroupDiscovery(scope?: KeyDiscoveryScope): readonly GatewayModelGroupInventory[] { return snapshotFor(this).plan.modelGroupDiscovery(scope); }
  /** The operator's inventory from one snapshot: reviewed Groups, ModelGroups by id, and operator-declared Groups. */
  inventoryView() {
    const snapshot = snapshotFor(this);
    const { operator } = snapshot;
    const unreviewed = operatorPublicInventory(operator);
    const deploymentView = (profile: CompiledDeploymentProfile, rates: Parameters<typeof providerPriceWire>[0]) => {
      const price = providerPriceWire(rates);
      const providerName = snapshot.providerNames?.[profile.providerId];
      return { ...profile, ...(providerName === undefined ? {} : { providerName }), ...(price === undefined ? {} : { price }) };
    };
    const reviewedDeployments = snapshot.engine.deploymentProfiles().map((profile) =>
      deploymentView(profile, snapshot.prices?.route({ provider: profile.providerId, providerApiId: profile.providerApiId, model: profile.upstreamModelId, deploymentId: profile.deploymentId })?.prices));
    const hostedDeployments = operator?.engine.deploymentProfiles()
      .filter(({ deploymentId }) => operator.hostedProviders.has(deploymentId))
      .map((profile) => deploymentView(profile, snapshot.deploymentPrices?.get(profile.deploymentId)?.input)) ?? [];
    return {
      dialect_bindings_digest: snapshot.bindingsDigest,
      data: snapshot.plan.inventory().map((entry) => {
        const addedAt = snapshot.addedAt.get(entry.groupId);
        const releaseSlug = snapshot.releaseSlugs.get(entry.groupId);
        // An operator's provider order, which the catalogue's routing otherwise sets, beside the
        // catalogue's own order, which a reset restores.
        const defaultProviderOrder = snapshot.operatorRouted.get(entry.groupId)?.();
        const setBy = snapshot.operatorRouted.has(entry.groupId)
          ? { routingSetBy: 'operator' as const, ...(defaultProviderOrder === undefined ? {} : { defaultProviderOrder }) } : undefined;
        return { ...entry, ...setBy, ...(addedAt === undefined ? {} : { addedAt }), ...(releaseSlug === undefined ? {} : { releaseSlug }) };
      }),
      model_groups: modelGroupInventoryView(snapshot.plan),
      unreviewed: unreviewed.map((entry) => ({ ...entry, trust: 'unreviewed' as const })),
      unreviewed_routes: unreviewed.flatMap((entry) => {
        const defaultProviderOrder = [...new Set(entry.deploymentIds.flatMap((id) => snapshot.operator?.hostedProviders.get(id) ?? []))];
        if (defaultProviderOrder.length === 0) return [];
        const groupId = operatorPublicRouteId(entry.publicModelId, entry.clientDialectId);
        const saved = snapshot.operator?.providerOrders.get(groupId);
        const providerOrder = [...new Set([...(saved?.filter((id) => defaultProviderOrder.includes(id)) ?? []), ...defaultProviderOrder])];
        return [{ groupId, publicModelId: entry.publicModelId, clientDialectId: entry.clientDialectId,
          listed: entry.listed, available: entry.available, defaultProviderOrder, providerOrder, readyProviderIds: entry.readyProviderIds ?? [],
          ...(saved === undefined ? {} : { routingSetBy: 'operator' as const }) }];
      }),
      // The catalogue list prices of reviewed deployments and the declared prices of provider-hosted deployments.
      deployments: [...reviewedDeployments, ...hostedDeployments],
    };
  }

  replace(input: CompiledGatewaySnapshotInput): void {
    if (input.tenantId !== undefined && input.tenantId !== TENANTS.get(this)) {
      throw new GatewayError('Configuration', 'compiled gateway replacement cannot change tenantId');
    }
    const candidate = CompiledGatewayRuntime.build(input, HEALTH.get(this), KEEP_RAW.get(this) === true, this.#continuationTtlMs);
    CompiledGatewayRuntime.assertTenant(candidate, TENANTS.get(this));
    const previous = snapshotFor(this);
    SNAPSHOTS.set(this, candidate);
    trackClose(CLOSING.get(this)!, previous.closeOperator());
  }

  /** Close this runtime's operator egress, and wait for the egress of every snapshot it replaced. */
  async close(): Promise<void> {
    await Promise.all([snapshotFor(this).closeOperator(), ...CLOSING.get(this)!]);
  }

  private static build(input: CompiledGatewaySnapshotInput, health: HealthTracker | undefined, keepRaw: boolean, continuationTtlMs: number): CompiledGatewaySnapshot {
    // Checked before anything is assembled, and held as the gateway's own frozen
    // copy: nothing done later to the caller's map or its entries changes it.
    const deploymentPrices = input.deploymentPrices === undefined ? undefined : installedDeploymentPrices(input.deploymentPrices);
    const snapshot = CompiledGatewayRuntime.assemble(input, health, keepRaw, continuationTtlMs);
    return deploymentPrices === undefined ? snapshot : Object.freeze({ ...snapshot, deploymentPrices });
  }

  private static assemble(input: CompiledGatewaySnapshotInput, health: HealthTracker | undefined, keepRaw: boolean, continuationTtlMs: number): CompiledGatewaySnapshot {
    const retentionMs = Math.min(continuationTtlMs, input.compiled.ports.continuationStorageTtlMs ?? continuationTtlMs);
    const ports = {
      ...input.compiled.ports,
      operatorOrderedGroups: new Set(input.operatorRouted?.map((row) => row.groupId)),
      leaseTtlMs: retentionMs,
      continuationStorageTtlMs: retentionMs,
      ...(health === undefined || input.compiled.ports.health !== undefined ? {} : { health }),
      keepRaw,
    };
    const customModels = input.operator?.models ?? [];
    const closeOperator = input.operator?.close ?? (async () => undefined);
    const operatorBindings = input.bindings.filter((binding) => OPERATOR_CLIENT_DIALECTS.some((dialect) => dialect === binding.clientDialectId));
    let operator: CompiledOperatorSnapshot | undefined;
    if (input.operator?.engine !== undefined && operatorBindings.length > 0) {
      try {
        operator = Object.freeze({
          ...(input.operator.withoutLimit === undefined ? {} : { withoutLimit: {
            engine: input.operator.withoutLimit.engine, reasons: input.operator.withoutLimit.reasons,
            plan: new DialectRoutePlan(input.operator.withoutLimit.engine, operatorBindings),
            disclosure: { ...servingDisclosure(input.operator.withoutLimit.compiled, input.installedOutputCeiling),
              accessProviders: customModelProviders(input.compiled.input, input.operator.authority) },
          } }),
          engine: input.operator.engine,
          plan: new DialectRoutePlan(input.operator.engine, operatorBindings),
          messagesVersions: new Map([...(input.operator.authority?.deployments?.values() ?? [])].flatMap(({ model }) => model.declaration?.messages === undefined ? [] : [[model.declaration.publicModelId, model.declaration.messages.apiVersion] as const])),
          hostedProviders: new Map([...(input.operator.authority?.deployments ?? [])].flatMap(([deploymentId, entry]) => entry.template === undefined || entry.providerId === undefined ? [] : [[deploymentId, entry.providerId] as const])),
          hostedModels: new Set([...(input.operator.authority?.deployments?.values() ?? [])].flatMap((entry) => entry.template === undefined || entry.model.declaration === undefined ? [] : [publicModelIdKey(entry.model.declaration.publicModelId)])),
          legacyDeploymentIds: new Map([...(input.operator.authority?.deployments ?? [])].flatMap(([id, entry]) =>
            entry.template === undefined || entry.model.declaration === undefined ? [] : [[id, legacyOperatorDeploymentId(entry.model.declaration.publicModelId)] as const])),
          providerOrders: new Map(input.operator.providerOrders ?? []),
          // An operator model without a plan to disclose is not served.
          disclosure: {
            ...servingDisclosure(input.operator.authority?.compiled, input.installedOutputCeiling),
            accessProviders: customModelProviders(input.compiled.input, input.operator.authority),
          },
        });
      } catch {
        // Reviewed serving never waits on the operator tier.
        operator = undefined;
      }
    }
    const statuses = operator === undefined ? disabledIfUnserved(customModels, input.operator?.engine !== undefined) : customModels;
    const foreignMembers = routerForeignMembers(input.routerCustomMembers, statuses, operator?.engine);
    // The Engine leaves out, with its reason, any custom member a router cannot take.
    const engine = createEngine({ mode: 'compiled', compiled: { ...input.compiled, ports, ...(foreignMembers === undefined ? {} : { foreignMembers }) } });
    const plan = new DialectRoutePlan(engine, input.bindings);
    const errors = dialectErrorEncodings(input.bindings);
    const bindingsDigest = contentDigest('compiled-gateway-host-surface.v3', { version: 3, authority: plan.routeAuthority as string[][] });
    const disclosure = servingDisclosure(input.compiled.input, input.installedOutputCeiling, input.compiled.composition.admittedPlan?.modelGroups);
    const prices = cataloguePrices(input.modelMetadata, [...disclosure.deployments.values()].map((served) => ({ endpointId: served.endpointId, providerApiId: served.providerApiId, upstreamModelId: served.model })));
    const metadata = input.compiled.composition.modelMetadata === undefined
      ? {}
      : { modelMetadataContentDigest: input.compiled.composition.modelMetadata.modelMetadataContentDigest };
    const addedAt = groupAddedAt(input.compiled.input, input.modelAddedAt);
    const routerDisclosure = operator === undefined || foreignMembers === undefined ? undefined : combinedDisclosure(disclosure, operator.disclosure);
    const operatorRouted: CompiledGatewaySnapshot['operatorRouted'] = new Map((input.operatorRouted ?? []).map((group) => {
      if (group.defaultProviderOrder === undefined) return [group.groupId, undefined] as const;
      const order = [...group.defaultProviderOrder];
      const ids = new Set(disclosure.groups.get(group.groupId)?.deploymentIds);
      const dates = new Map((input.compiled.input as CompiledProviderConfiguration).deployments
        .filter((deployment) => ids.has(deployment.deploymentId)).map((deployment) => [deployment.providerId, deployment.deprecatedAt]));
      const now = ports.now ?? Date.now;
      return [group.groupId, () => Object.freeze(retiringLast(order, now(), (provider) => dates.get(provider)))] as const;
    }));
    const pickerAliases = modelPickerAliases(plan, disclosure.deployments, [
      ...input.claimedModelIds ?? [], ...statuses.map((status) => status.publicModelId),
      ...(input.compiled.composition.admittedPlan?.installedRouters ?? []).map((router) => router.publicModelId),
    ]);
    return Object.freeze({ engine, plan, pickerAliases, errors, bindingsDigest, disclosure, prices, addedAt, releaseSlugs: groupReleaseSlugs(input.compiled.input, input.editedAddresses),
      operatorRouted, ...(input.providerNames === undefined ? {} : { providerNames: input.providerNames }), ...metadata,
      ...(operator === undefined ? {} : { operator }), ...(routerDisclosure === undefined ? {} : { routerDisclosure }), closeOperator, customModels: statuses });
  }

  private static assertTenant(snapshot: CompiledGatewaySnapshot, tenantId: string | undefined): void {
    if (tenantId === undefined || snapshot.engine.configurationIdentity().tenantId !== tenantId) {
      throw new GatewayError('Configuration', 'compiled gateway tenantId must exactly match the admitted compiled configuration');
    }
  }

}

/**
 * Each router's custom members as the reviewed engine takes them: a custom
 * model that is not serving carries its status code as the reason it is skipped.
 */
function routerForeignMembers(routers: CompiledGatewaySnapshotInput['routerCustomMembers'], statuses: readonly OperatorModelStatus[], owner: CompiledEngine | undefined): CompiledForeignMembers | undefined {
  if (routers === undefined || routers.length === 0) return undefined;
  const byKey = new Map<string, OperatorModelStatus>();
  for (const status of statuses) {
    const key = publicModelIdKey(status.publicModelId);
    if (byKey.get(key)?.status !== 'serving') byKey.set(key, status);
  }
  return {
    ...(owner === undefined ? {} : { owner }),
    routers: routers.map((router) => ({
      modelGroupId: router.modelGroupId,
      clientDialectId: router.clientDialectId,
      maxRequestNativeAttempts: router.maxRequestNativeAttempts,
      members: router.members.map(({ position, customModel }) => {
        const status = byKey.get(publicModelIdKey(customModel));
        const reason = status === undefined ? 'not_declared' : status.status === 'disabled' ? status.problem?.code ?? 'disabled' : undefined;
        return { position, publicModelId: status?.publicModelId ?? customModel, ...(reason === undefined ? {} : { unavailableReason: reason }) };
      }),
    })),
  };
}

function disabledIfUnserved(models: readonly OperatorModelStatus[], failed: boolean): readonly OperatorModelStatus[] {
  if (!failed) return models;
  return models.map((model) => model.status === 'disabled' ? model : {
    ...model,
    status: 'disabled' as const,
    problem: { code: 'operator_compile_failed' as const, message: 'the operator models could not be served on this gateway; reviewed serving is unaffected' },
  });
}

/** Keep a close that runs in the background until it settles, so a later close can wait for it. */
export function trackClose(closing: Set<Promise<void>>, close: Promise<void>): void {
  const settled: Promise<void> = close.catch(() => undefined).finally(() => closing.delete(settled));
  closing.add(settled);
}

export function snapshotFor(runtime: CompiledGatewayRuntime): CompiledGatewaySnapshot {
  const snapshot = SNAPSHOTS.get(runtime);
  if (snapshot === undefined) throw new GatewayError('Configuration', 'compiled gateway runtime is unavailable');
  return snapshot;
}

/** The exposure scope the Engine holds a principal's fallback targets to, against the runtime's current snapshot. */
export function exposureScopeFor(runtime: CompiledGatewayRuntime, principal: AccessAuthResult): CompiledExposureScope {
  return exposureScopeOf(principal, () => routedPublicIds(snapshotFor(runtime)));
}
