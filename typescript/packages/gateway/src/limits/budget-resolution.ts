// Which budgets bind a request. Every scope of the key's chain (the key, its
// holder, its container, the org) is checked, and once the request names its
// model, that model's in the container and across the org (`modelBudgets`).
// They all stack: a key with no budget of its own in a spent workspace is
// refused, and admin authority never exempts anyone, because only inference
// keys reach `/v1` at all.
//
// A default (`each`) applies to every key, and every default that reaches a
// key binds it: two for one key and window (the org's per-key default and one
// a workspace's admin wrote, say) stack, never the first one stored winning.
// A default stops binding a key only where a budget written with no ceiling
// says so (`overridesDefaults`): the key's own explicit budget in that
// window, or the key's container's own per-key default. A budget a capped
// delegate wrote stacks like any other, so it can never loosen what the org's
// defaults hold a key to.
//
// Snapshots and the subjects their keys carry are immutable, so what binds a
// subject is resolved once per snapshot and subject, not on every admission.
// Only the ledger's counters and the window math read the clock, and the gate
// applies both to the resolved budgets.

import { limitScopeChain, modelOfScopeId, modelScopes, ORG_SCOPE_ID, type LimitScopeRef, type LimitSubject } from '../auth/access-types.js';
import { PLAYGROUND_BUDGET_ID, PLAYGROUND_WINDOW, scopeIndexKey, type DefaultBudgetRule, type ExplicitBudgetRule, type LimitWindow, type LimitsSnapshot, type UnknownPriceRule } from './snapshot.js';

export interface ApplicableBudget {
  readonly budgetId: string;
  /** The counter the budget reads: its own scope, or the member a default applies to. */
  readonly scope: LimitScopeRef;
  readonly window: LimitWindow;
  readonly limitNanoUsd: number;
  readonly baselineNanoUsd: number;
  readonly unknownPrice: UnknownPriceRule;
  readonly appliesVia: 'explicit' | 'default' | 'playground';
}

interface Resolution {
  readonly budgets: readonly ApplicableBudget[];
  readonly scopes: readonly LimitScopeRef[];
}

/** A model's budget, with the public model id it caps. */
export interface ModelBudget extends ApplicableBudget {
  readonly publicModelId: string;
}

interface SnapshotResolutions {
  /** `<container>\0<window>` of every container default written with no ceiling. */
  readonly overridingDefaults: ReadonlySet<string>;
  /** Keyed by subject as well as snapshot: limits swap while a key's subject object is reused. */
  readonly bySubject: WeakMap<LimitSubject, Resolution>;
  /** Every model's budgets by container (a workspace's id, or the org's), read only by `GET /v1/limits`, so built on its first call. */
  modelsByContainer?: ReadonlyMap<string, readonly ModelBudget[]>;
}

const resolutions = new WeakMap<LimitsSnapshot, SnapshotResolutions>();

function overridingDefaultKey(workspaceId: string, window: LimitWindow): string {
  return `${workspaceId}\0${window}`;
}

function resolutionsOf(limits: LimitsSnapshot): SnapshotResolutions {
  let held = resolutions.get(limits);
  if (held === undefined) {
    const overridingDefaults = new Set<string>();
    for (const rule of limits.defaults) {
      if (rule.withinWorkspaceId !== null && rule.overridesDefaults) overridingDefaults.add(overridingDefaultKey(rule.withinWorkspaceId, rule.window));
    }
    held = { overridingDefaults, bySubject: new WeakMap() };
    resolutions.set(limits, held);
  }
  return held;
}

/**
 * Whether a workspace's own per-key default, written with no ceiling,
 * replaces the organisation's for every key there in that window.
 */
export function orgDefaultReplacedIn(limits: LimitsSnapshot, workspaceId: string, window: LimitWindow): boolean {
  return resolutionsOf(limits).overridingDefaults.has(overridingDefaultKey(workspaceId, window));
}

/**
 * Whether a default binds one scope: it is a key in the default's container,
 * and neither an overriding explicit budget of the key's nor an overriding
 * default of the key's container replaces it. `workspaceId` is the key's
 * container, when it has one.
 */
export function defaultBinds(limits: LimitsSnapshot, rule: DefaultBudgetRule, scope: LimitScopeRef, workspaceId: string | undefined): boolean {
  if (scope.kind !== 'key') return false;
  if (rule.withinWorkspaceId !== null && rule.withinWorkspaceId !== workspaceId) return false;
  const own = limits.explicit.get(scopeIndexKey(scope.kind, scope.id)) ?? [];
  if (own.some((explicit) => explicit.window === rule.window && explicit.overridesDefaults)) return false;
  if (rule.withinWorkspaceId === null && workspaceId !== undefined) return !orgDefaultReplacedIn(limits, workspaceId, rule.window);
  return true;
}

/**
 * Every scope a request is charged to: the key's chain, and for a playground
 * key its creator's playground pool, which its fixed budget reads.
 */
export function chargedScopes(limits: LimitsSnapshot, subject: LimitSubject): readonly LimitScopeRef[] {
  return resolve(limits, subject).scopes;
}

export function applicableBudgets(limits: LimitsSnapshot, subject: LimitSubject): readonly ApplicableBudget[] {
  return resolve(limits, subject).budgets;
}

function resolve(limits: LimitsSnapshot, subject: LimitSubject): Resolution {
  const { bySubject } = resolutionsOf(limits);
  const held = bySubject.get(subject);
  if (held !== undefined) return held;
  const chain = limitScopeChain(subject);
  const pool = limits.playgroundKeys.get(subject.keyId);
  // Frozen: every admission of the subject shares them.
  const resolution: Resolution = Object.freeze({
    budgets: Object.freeze(budgetsBinding(limits, subject, chain, pool)),
    scopes: Object.freeze(pool === undefined ? chain : [...chain, { kind: 'key' as const, id: pool }]),
  });
  bySubject.set(subject, resolution);
  return resolution;
}

function explicitBudget(rule: ExplicitBudgetRule, scope: LimitScopeRef): ApplicableBudget {
  return {
    budgetId: rule.budgetId,
    scope,
    window: rule.window,
    limitNanoUsd: rule.limitNanoUsd,
    baselineNanoUsd: rule.baselineNanoUsd,
    unknownPrice: rule.unknownPrice,
    appliesVia: 'explicit',
  };
}

/** The explicit budgets on one scope. */
function explicitBudgets(limits: LimitsSnapshot, scope: LimitScopeRef): ApplicableBudget[] {
  return (limits.explicit.get(scopeIndexKey(scope.kind, scope.id)) ?? []).map((rule) => explicitBudget(rule, scope));
}

/**
 * What naming a public model adds to a subject's request: the scopes of that
 * model (in the key's workspace, and across the organisation) it is charged
 * to, and the budgets on them, which bind it beside its key's. Resolved per
 * request, since the model is the request's, not the key's; it is two lookups.
 */
export function modelBudgets(limits: LimitsSnapshot, subject: LimitSubject, publicModelId: string): Resolution {
  const scopes = modelScopes(subject, publicModelId);
  return { budgets: scopes.flatMap((scope) => explicitBudgets(limits, scope)), scopes };
}

/**
 * Every model budget that may bind a subject's requests, whichever model they
 * name: those in its workspace, then those across the organisation, each in
 * model id order. A request is held to the ones on the model it names
 * (`modelBudgets`).
 */
export function modelBudgetsReaching(limits: LimitsSnapshot, subject: LimitSubject): readonly ModelBudget[] {
  const held = resolutionsOf(limits);
  held.modelsByContainer ??= modelsByContainer(limits);
  const containers = subject.workspaceId === undefined ? [ORG_SCOPE_ID] : [subject.workspaceId, ORG_SCOPE_ID];
  return containers.flatMap((container) => held.modelsByContainer?.get(container) ?? []);
}

function modelsByContainer(limits: LimitsSnapshot): ReadonlyMap<string, readonly ModelBudget[]> {
  const byContainer = new Map<string, ModelBudget[]>();
  for (const rules of limits.explicit.values()) {
    for (const rule of rules) {
      if (rule.scopeKind !== 'model') continue;
      const named = modelOfScopeId(rule.scopeId);
      if (named === undefined) continue;
      const container = named.workspaceId ?? ORG_SCOPE_ID;
      byContainer.set(container, [...(byContainer.get(container) ?? []), { ...explicitBudget(rule, { kind: 'model', id: rule.scopeId }), publicModelId: named.publicModelId }]);
    }
  }
  for (const budgets of byContainer.values()) budgets.sort((left, right) => (left.publicModelId < right.publicModelId ? -1 : left.publicModelId > right.publicModelId ? 1 : 0));
  return byContainer;
}

function budgetsBinding(limits: LimitsSnapshot, subject: LimitSubject, chain: readonly LimitScopeRef[], pool: string | undefined): ApplicableBudget[] {
  const applicable: ApplicableBudget[] = [];
  for (const scope of chain) applicable.push(...explicitBudgets(limits, scope));
  if (pool !== undefined) {
    applicable.push({
      budgetId: PLAYGROUND_BUDGET_ID,
      scope: { kind: 'key', id: pool },
      window: PLAYGROUND_WINDOW,
      limitNanoUsd: limits.playgroundBudgetNanoUsd,
      baselineNanoUsd: 0,
      unknownPrice: 'block',
      appliesVia: 'playground',
    });
  }
  for (const rule of limits.defaults) {
    // A scope appears in a chain once, so each default binds each member once.
    for (const scope of chain) {
      if (!defaultBinds(limits, rule, scope, subject.workspaceId)) continue;
      applicable.push({
        budgetId: rule.budgetId,
        scope,
        window: rule.window,
        limitNanoUsd: rule.limitNanoUsd,
        baselineNanoUsd: 0,
        unknownPrice: rule.unknownPrice,
        appliesVia: 'default',
      });
    }
  }
  return applicable;
}
