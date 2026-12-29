import { CatalogueArtifactSchema, STRATEGY_TREE_METRIC_FACTS, TenantConfigurationSchema, compileOperatorModelGroupStrategy, parseStrategyTreeValue, type StrategyTree } from '@tokedex/provider-configuration';
import { isCustomMember, type AdminIntent, type AdminAddressEntry } from './admin-intent.js';
import { checkOperatorModelGroup, operatorModelGroupContext } from './admin-model-groups.js';
import { AdminAddressReferenceError, AdminIntentError, AdminModelGroupError, AdminReservedAddressError, AdminSourceReferenceError } from './admin-intent-errors.js';
import { publicModelIdKey, RESERVED_ADDRESS_PREFIX } from './operator/declarations.js';
import { isOperatorPublicRouteId } from './operator/route-id.js';
import { parsedDocument, type CompiledGatewayAuthoring } from './authoring.js';
import type { VirtualKey } from '../config/types.js';

export const ADMIN_REFERENCE_KINDS = [
  'source-edit', 'model-group-edit', 'model-group-strategy', 'model-group-member',
  'operator-strategy', 'model-group', 'address', 'key-scope',
] as const;
export interface DisabledAdminEntry {
  readonly kind: typeof ADMIN_REFERENCE_KINDS[number];
  readonly id: string;
  readonly reference: string;
  readonly message: string;
}

/** Derive usable intent without changing the saved operator document. */
export function resolveAdminReferences(baseline: CompiledGatewayAuthoring, intent: AdminIntent,
  options: { readonly retainOperatorDisabledMembers?: boolean } = {},
): {
  readonly intent: AdminIntent;
  readonly disabled: readonly DisabledAdminEntry[];
} {
  const tenant = parsedDocument(TenantConfigurationSchema, baseline.tenantConfiguration);
  const installed = operatorModelGroupContext(baseline, tenant);
  const reviewed = new Set((tenant.modelGroups ?? []).map((group) => group.modelGroupId));
  const disabled: DisabledAdminEntry[] = [];
  const disable = (kind: DisabledAdminEntry['kind'], id: string, reference: string, reason: string) => {
    const boundedReference = reference.length <= 64 ? reference : `${reference.slice(0, 64)}…`;
    disabled.push({ kind, id, reference: boundedReference, message: `${kind} ${JSON.stringify(id)} disabled: ${reason.replaceAll(reference, boundedReference)}` });
  };
  const modelGroupStrategies = Object.fromEntries(Object.entries(intent.modelGroupStrategies ?? {}).filter(([id, tree]) => {
    if (id.startsWith('model-group.') || installed.strategies.some((entry) => entry.id === id)) throw new AdminModelGroupError(id, 'operator strategy id uses the reviewed namespace');
    const publishedMetrics = installed.metadata?.publishedMetrics ?? [];
    const parsed = parseStrategyTreeValue(tree, { publishedMetrics });
    if (!parsed.success) {
      const syntax = parseStrategyTreeValue(tree, {});
      const facts = syntax.success ? syntax.value.facts : undefined;
      // Name the metric that is no longer published, not merely the first the strategy reads.
      const metric = STRATEGY_TREE_METRIC_FACTS.map((fact) => facts?.[fact]?.metric)
        .find((value) => value !== undefined && !publishedMetrics.includes(value));
      disable('operator-strategy', id, metric ?? id, `strategy ${JSON.stringify(id)} is invalid: ${JSON.stringify(parsed.errors)}`);
      return false;
    }
    compileOperatorModelGroupStrategy(id, parsed.value);
    return true;
  })) as Record<string, StrategyTree>;
  const context = operatorModelGroupContext(baseline, tenant, modelGroupStrategies);
  const sourceEdits = Object.fromEntries(Object.entries(intent.sourceEdits).filter(([id]) => {
    if (context.sources.has(id)) return true;
    // Custom route orders belong to the operator serving tier, outside the reviewed closure.
    if (isOperatorPublicRouteId(id)) return false;
    disable('source-edit', id, id, 'reviewed Group is absent from the catalogue');
    return false;
  }));
  const modelGroupEdits = Object.fromEntries(Object.entries(intent.modelGroupEdits ?? {}).filter(([id]) => {
    if (reviewed.has(id)) return true;
    disable('model-group-edit', id, id, 'reviewed ModelGroup is absent from the catalogue');
    return false;
  }));
  const catalogue = parsedDocument(CatalogueArtifactSchema, baseline.catalogue);
  const models = new Set(catalogue.models.map((model) => model.modelId));
  const blocked = new Set<string>();
  for (const [id, group] of Object.entries(intent.modelGroups ?? {})) {
    const begin = disabled.length;
    if ('reviewed' in group.strategy) {
      const reference = group.strategy.reviewed;
      const strategy = context.strategies.find((entry) => entry.id === reference.modelGroupStrategyId && entry.version === reference.modelGroupStrategyVersion);
      if (strategy === undefined) disable('model-group-strategy', id, reference.modelGroupStrategyId, `strategy ${reference.modelGroupStrategyId} version ${reference.modelGroupStrategyVersion} is absent`);
    } else if (!Object.hasOwn(modelGroupStrategies, group.strategy.operator)) {
      disable('model-group-strategy', id, group.strategy.operator, `operator strategy ${group.strategy.operator} is absent or disabled`);
    }
    group.members.forEach((member, index) => {
      if (isCustomMember(member)) return;
      const memberModels = new Set<string>();
      for (const [dialect, sourceId] of Object.entries(member.sourceGroupIds)) {
        const source = context.sources.get(sourceId);
        const operatorEnabled = sourceEdits[sourceId]?.enabled;
        const disabled = (operatorEnabled ?? source?.enabled) === false &&
          !(options.retainOperatorDisabledMembers === true && operatorEnabled === false);
        if (source === undefined || source.clientDialectId !== dialect || disabled) {
          disable('model-group-member', `${id}/members/${index + 1}/${dialect}`, sourceId, `reviewed Group ${sourceId} is missing or unavailable on ${dialect}`);
          continue;
        }
        const model = context.modelIdOf(source);
        if (model !== undefined) memberModels.add(model);
      }
      for (const model of memberModels) {
        if (!models.has(model)) disable('model-group-member', `${id}/members/${index + 1}`, model, `model ${model} is absent`);
      }
    });
    if (reviewed.has(id) || context.sources.has(id)) disable('model-group', id, id, 'operator id collides with a reviewed id');
    if (disabled.length === begin) {
      try { checkOperatorModelGroup(context, id, group); }
      catch (error) { if (!(error instanceof AdminIntentError)) throw error; disable('model-group', id, id, error.message); }
    }
    if (disabled.length !== begin) {
      blocked.add(id);
      if (!disabled.slice(begin).some((entry) => entry.kind === 'model-group')) disable('model-group', id, id, 'one or more dependencies are unavailable');
    }
  }
  const modelGroups = Object.fromEntries(Object.entries(intent.modelGroups ?? {}).filter(([id]) => !blocked.has(id)));
  // A Group without an address holds none (see the address table).
  const holders = new Map<string, string>([
    ...tenant.deploymentGroups.filter((group) => group.addressable !== false)
      .map((group) => [`${group.clientDialectId}/${group.publicModelId}`, group.groupId] as const),
    ...(tenant.modelGroups ?? []).flatMap((group) => [...new Set(group.models.flatMap((member) => member.deploymentGroups.map((entry) => entry.clientDialectId)))].map((dialect) => [`${dialect}/${group.publicModelId}`, group.modelGroupId] as const)),
  ]);
  const addresses = Object.fromEntries(Object.entries(intent.addresses).map(([dialect, entries]) => [dialect,
    Object.fromEntries(Object.entries(entries).map(([address, entry]): [string, AdminAddressEntry] => {
      const id = `${dialect}/${address}`;
      const holder = holders.get(id) ?? null;
      let reason: string | undefined;
      let reference = entry.replaces ?? id;
      if (holder === null && publicModelIdKey(address).startsWith(RESERVED_ADDRESS_PREFIX)) reason = new AdminReservedAddressError(address).message;
      if (entry.replaces !== holder) reason = new AdminAddressReferenceError(dialect, address, entry.replaces, holder).message;
      if (entry.target !== null) {
        if ('sourceGroupId' in entry.target) {
          reference = entry.target.sourceGroupId;
          const source = context.sources.get(reference);
          // A source the catalogue turns off, which no operator edit turns back on, leaves the alias serving nothing.
          const operatorEnabled = sourceEdits[reference]?.enabled;
          if (source === undefined || source.clientDialectId !== dialect) reason = new AdminSourceReferenceError(reference, dialect, address).message;
          else if (source.enabled === false && operatorEnabled !== true && operatorEnabled !== false) reason = `source Group ${reference} is disabled in the catalogue`;
        } else {
          reference = entry.target.modelGroupId;
          const group = Object.hasOwn(modelGroups, reference) ? modelGroups[reference] : undefined;
          if (reference !== holder && group === undefined) reason = new AdminModelGroupError(reference, 'is not an operator ModelGroup or is disabled').message;
          if (group !== undefined && group.members.some((member) => !isCustomMember(member) && member.sourceGroupIds[dialect] === undefined)) reason = `target ModelGroup ${reference} has a member missing on ${dialect}`;
        }
      }
      if (reason === undefined) return [address, entry];
      disable('address', id, reference, reason);
      // A broken override reserves the address; it never restores a reviewed holder.
      return [address, { replaces: holder, target: null }];
    })),
  ]));
  return { intent: { ...intent, sourceEdits, addresses,
    ...(intent.modelGroups === undefined ? {} : { modelGroups }),
    ...(intent.modelGroupStrategies === undefined ? {} : { modelGroupStrategies }),
    ...(intent.modelGroupEdits === undefined ? {} : { modelGroupEdits }) }, disabled };
}

export function disabledKeyScopes(keys: readonly VirtualKey[], served: readonly string[]): readonly DisabledAdminEntry[] {
  const available = new Set(served);
  return keys.flatMap((key, index) => (key.allowedModels ?? []).filter((model) => !available.has(model)).map((model) => ({
    kind: 'key-scope' as const, id: key.keyId ?? `key-${index + 1}`, reference: model,
    message: `key-scope ${JSON.stringify(key.keyId ?? `key-${index + 1}`)} disabled for ${JSON.stringify(model)}: public model is unavailable`,
  })));
}
