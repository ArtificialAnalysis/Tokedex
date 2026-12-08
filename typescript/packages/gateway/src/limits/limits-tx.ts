// Budget and price-override writes inside one access transaction.
//
// The service stages them like any other entity, so they commit (or not) with
// the rest of the plan, are audited as its event, and replicate through the
// change log. Every budget write by a principal is held to the workspaces
// `authorizeBudgetWrite`, under the authority it was staged with: only a
// policy route's write (`{ policy: true }`) may set the org's, a workspace's
// or a per-key default budget. A ceiling applies to every write, and a delete
// sets the limit to infinity, so an actor who may only lower a budget can
// never remove one. Letting a budget serve unpriced models (`block` to `allow`),
// which then count nothing against it, is held to the same ceiling. A
// `total` budget takes its baseline here, from the lifetime counter at
// creation, which is why it counts from when it was made.
//
// Only a write with no ceiling may take a default off a member: a budget a
// capped delegate writes stacks with the defaults instead of replacing them
// (`overridesDefaults`), so it can tighten what binds and never loosen it: not
// by a larger limit, not by serving unpriced models the default refuses, and
// not by a fresh `total` baseline that forgives lifetime spend a default
// counts. A capped write that only lowers a budget the org already let
// replace the defaults keeps that override, since it loosens nothing.
//
// A new key's budget from its template is authorized by the mint, not by
// `authorizeBudgetWrite`, and always stacks. Only the service stages it
// (`newKeyBudget`), from inside `keys.create`; no plan can reach it.
//
// A key's own budgets end with the key, as they began with it: the service
// stages their removal (`endKeyBudgets`) in the commit that revokes or purges
// the key, authorized by that, never by `budgets.remove`, so no ceiling can
// stand in a revocation's way. A revoked key takes no new budget, and nor does
// an id no key holds (`assertKeyBudgetTarget`).
//
// A budget that stacks gains the override only from an uncapped write that
// loosens it: a higher limit, or serving unpriced models it refused. A note,
// new alert thresholds or a lower limit keep it stacking, or tightening a
// template's budget would lift the lower per-key default beside it. A write
// never changes a budget's target or window, and keeps its baseline.

import type { StoredEntity } from '@tokedex/ports';
import {
  AccessApiError,
  BUDGET_WINDOWS,
  budgetTargetKind,
  defaultAlertRecipients,
  exceedsBudgetCeiling,
  formatUsdAmount,
  newEntityId,
  type BudgetDefinition,
  type BudgetDraft,
  type BudgetTarget,
  type BudgetWindow,
  type ControlPrincipal,
  type EntityId,
  type NewKeyBudget,
  type SpendScope,
  type SystemActor,
} from '../access/contract/index.js';
import { authorizeBudgetWrite } from '../access/workspaces/index.js';
import { parsePriceCardInput, type PriceCardInput } from '@tokedex/provider-configuration/pricing';
import {
  BUDGET_KIND,
  DEFAULT_ALERT_THRESHOLDS,
  LIMITS_NAMESPACE,
  LimitsEntityError,
  PRICE_OVERRIDE_KIND,
  assertBudgetLimit,
  assertPriceKey,
  budgetScope,
  budgetTargetKey,
  parseBudgetBody,
  parseBudgetTarget,
  parsePriceOverrideBody,
  priceOverrideId,
  serializeBudget,
  serializePriceOverride,
  type PriceOverride,
} from './entities.js';
import { createAlertChannelOps, type AlertChannelOps } from './alert-channels.js';
import { createAlertSlackAppOps, type AlertSlackAppOps } from './alert-slack-app.js';

/**
 * How a staged entity is read back and written, as the service's transaction
 * holds it. A record the model leaves out (a channel's sealed record) reads
 * as the mutation prefetched it; a staged removal reads as gone.
 */
export interface LimitsTxStaging {
  current(kind: string, id: string): StoredEntity | undefined;
  /** Every live entity of the kind in the `limits` namespace, prefetched ones included, staged writes applied. */
  list(kind: string): readonly StoredEntity[];
  put(entity: Omit<StoredEntity, 'recordRevision' | 'createdAt' | 'updatedAt'>): void;
  remove(kind: string, id: string): void;
}

export interface LimitsTxOptions {
  readonly now: number;
  readonly actor: ControlPrincipal | SystemActor;
  readonly staging: LimitsTxStaging;
  /** The scope's lifetime counter now; absent (an embedder with no ledger) means 0. */
  readonly baseline?: (scope: SpendScope) => number;
  /** Refuses a key no budget may target: a revoked one, or an id no key holds. Absent, any key id is taken. */
  readonly assertKeyBudgetTarget?: (keyId: string) => void;
  /**
   * Refuses a person no new budget may target: an id no person holds, a
   * deprovisioned one, or a workspace that is not there or is archived;
   * with `reach`, also one out of the writer's reach. Absent, any is taken.
   */
  readonly assertPersonBudgetTarget?: (userId: string, workspaceId: string | null, reach: boolean) => void;
  /** Refuses a writer whose reach does not cover the person a budget binds, on every write of one. Absent, any is taken. */
  readonly assertPersonBudgetReach?: (userId: string) => void;
  /** Refuses a workspace no new model budget may be confined to: one that is not there, or is archived. Absent, any is taken. */
  readonly assertBudgetWorkspace?: (workspaceId: string) => void;
}

export interface LimitsBudgetOps {
  get(target: BudgetTarget, window: BudgetWindow): BudgetDefinition | undefined;
  /**
   * `newId` names a created budget before the plan runs, so a route's audit
   * resource can carry it; `policy` marks a policy route's write.
   * `provider` marks an identity provider's own write of a person's group
   * default budget, inside a commit another actor makes (a binding change):
   * held to the target checks, not to that actor's reach or ceiling, which
   * the binding route checked when they set the binding's budget.
   */
  put(draft: BudgetDraft, options?: { readonly newId?: EntityId<'bud'>; readonly policy?: boolean; readonly provider?: boolean }): EntityId<'bud'>;
  remove(budgetId: EntityId<'bud'>, options?: { readonly policy?: boolean; readonly provider?: boolean }): void;
  /**
   * Authorizes a signed correction to the counter a budget reads, which the
   * route applies to the ledger once this commits: whoever may write the
   * budget may correct it. A credit (negative) may give back no more than the
   * budget has counted in its window (`countedNanoUsd`).
   */
  authorizeAdjustment(budgetId: EntityId<'bud'>, adjustment: { readonly amountNanoUsd: number; readonly countedNanoUsd: number }): BudgetDefinition;
}

/** Operator pricing: the foundation's own routes use these; a workspaces plan never prices. */
export interface LimitsPricingOps {
  setPriceOverride(input: { readonly provider: string; readonly model: string; readonly price: PriceCardInput; readonly note?: string | null }): PriceOverride;
  removePriceOverride(provider: string, model: string): PriceOverride;
}

function invalid(error: unknown): never {
  if (error instanceof LimitsEntityError) throw new AccessApiError('validation_failed', error.message, { param: error.param });
  throw error;
}

/** A credit refused for giving back more than the budget has counted in its window. */
export function creditBeyondCounted(countedNanoUsd: number): AccessApiError {
  return new AccessApiError('validation_failed', `a credit gives back at most what the budget has counted in this window: $${formatUsdAmount(Math.max(0, countedNanoUsd))}`, { param: 'amount' });
}

export { budgetScope } from './entities.js';

export interface LimitsTx {
  readonly budgets: LimitsBudgetOps;
  readonly pricing: LimitsPricingOps;
  /** Where spend alerts go beyond the inbox; the foundation's own routes write them. */
  readonly alertChannels: AlertChannelOps;
  /** The Slack app Slack channels are added through; the foundation's own routes write it. */
  readonly alertSlackApp: AlertSlackAppOps;
  /**
   * Stages a key's own budget from the template it is minted from. It stacks
   * (`overridesDefaults` false), so it can tighten what binds the key and
   * never loosen it, which is why the mint alone authorizes it. Refused when
   * the key already has a budget in that window.
   */
  newKeyBudget(keyId: string, budget: NewKeyBudget): EntityId<'bud'>;
  /**
   * Stages the end of a key's own budgets, in every window, in the commit
   * that revokes or purges the key. That end authorizes it, as the mint
   * authorizes `newKeyBudget`; only the service stages it, and no plan can
   * reach it.
   */
  endKeyBudgets(keyId: string): void;
}

export function createLimitsTx(options: LimitsTxOptions): LimitsTx {
  const { staging, actor, now } = options;

  /**
   * `before` is the budget as it stands (undefined on create). Answers the
   * ceiling the write was held to, null when none (the system never is).
   */
  function authorize(target: BudgetTarget, next: BudgetDefinition | null, before: BudgetDefinition | undefined, authority: 'actor' | 'policy'): number | null {
    if (actor.kind === 'system') return null;
    const ceiling = authorizeBudgetWrite(actor, target, authority);
    if (exceedsBudgetCeiling(next, ceiling)) {
      throw new AccessApiError('budget_ceiling_exceeded', next === null
        ? 'deleting this budget would lift it past the ceiling this principal may set'
        : 'this limit is above the ceiling this principal may set', { param: 'limit' });
    }
    // A budget that starts serving unpriced models counts nothing for them: a
    // lift as unbounded as a delete. Creating one that allows them tightens
    // nothing less than having no budget, so only the switch is held.
    if (ceiling !== null && next !== null && next.unknownPrice === 'allow' && before?.unknownPrice === 'block') {
      throw new AccessApiError('budget_ceiling_exceeded', 'letting this budget serve unpriced models would lift it past the ceiling this principal may set', { param: 'unknownPrice' });
    }
    // So does one that stops refusing: an alert-only budget binds nothing.
    if (ceiling !== null && next !== null && next.onLimit === 'alert' && before?.onLimit === 'refuse') {
      throw new AccessApiError('budget_ceiling_exceeded', 'making this budget alert only would lift it past the ceiling this principal may set', { param: 'onLimit' });
    }
    return ceiling;
  }

  function uniqueKey(target: BudgetTarget, window: BudgetWindow): string {
    return `${budgetTargetKey(target)}|${window}`;
  }

  /**
   * Budget ids by `uniqueKey`, listed on the first lookup and then moved with
   * every budget write this transaction stages (`writeBudget`; nothing else
   * stages one), so a plan that writes many budgets lists them once.
   */
  let budgetIds: Map<string, string> | undefined;

  function find(target: BudgetTarget, window: BudgetWindow): BudgetDefinition | undefined {
    if (budgetIds === undefined) {
      budgetIds = new Map();
      for (const entity of staging.list(BUDGET_KIND)) if (entity.uniqueKey !== null) budgetIds.set(entity.uniqueKey, entity.id);
    }
    const id = budgetIds.get(uniqueKey(target, window));
    const entity = id === undefined ? undefined : staging.current(BUDGET_KIND, id);
    return entity === undefined ? undefined : parseBudgetBody(entity.id, entity.body);
  }

  /** Stages a budget entity, or with null its removal, and moves its index entry with it. */
  function writeBudget(id: string, entity: Parameters<LimitsTxStaging['put']>[0] | null): void {
    const replaced = budgetIds === undefined ? undefined : staging.current(BUDGET_KIND, id);
    if (entity === null) staging.remove(BUDGET_KIND, id);
    else staging.put(entity);
    if (typeof replaced?.uniqueKey === 'string') budgetIds?.delete(replaced.uniqueKey);
    if (typeof entity?.uniqueKey === 'string') budgetIds?.set(entity.uniqueKey, id);
  }

  /**
   * Stages a budget write. An `actor` or `policy` write is held to
   * `authorizeBudgetWrite` and its ceiling settles whether it replaces the
   * defaults; a `new_key` write is the mint's, and always stacks.
   */
  function stage(draft: BudgetDraft, newId: EntityId<'bud'> | undefined, authority: 'actor' | 'policy' | 'new_key' | 'provider'): EntityId<'bud'> {
    let target: BudgetTarget;
    try {
      target = parseBudgetTarget(draft.target);
      assertBudgetLimit(draft.limitNanoUsd, 'limit', target);
    } catch (error) {
      invalid(error);
    }
    const kind = budgetTargetKind(target);
    if (authority === 'new_key' && (target.kind !== 'key' || draft.budgetId !== undefined)) throw new Error('a new key\'s budget is created for that key alone');
    if (target.kind === 'key') options.assertKeyBudgetTarget?.(target.id);
    const existing = draft.budgetId === undefined ? undefined : staging.current(BUDGET_KIND, draft.budgetId);
    if (target.kind === 'user') {
      // Only an actor's write is held to reach: the system's are its own.
      if (authority !== 'new_key' && authority !== 'provider') options.assertPersonBudgetReach?.(target.id);
      // A new one only: a budget already set may still be lowered or noted after its person or workspace is gone.
      if (existing === undefined) options.assertPersonBudgetTarget?.(target.id, target.within?.id ?? null, authority !== 'provider');
    }
    // Likewise a new model budget's workspace; the model is the route's to check, against the catalogue it serves.
    if (target.kind === 'model' && target.within !== undefined && existing === undefined) options.assertBudgetWorkspace?.(target.within.id);
    if (draft.budgetId !== undefined && existing === undefined) throw new AccessApiError('not_found', `no budget ${draft.budgetId}`);
    const before = existing === undefined ? undefined : parseBudgetBody(existing.id, existing.body);
    if (before !== undefined && (budgetTargetKey(before.target) !== budgetTargetKey(target) || before.window !== draft.window)) {
      throw new AccessApiError('validation_failed', 'a budget\'s target and window cannot change; create a new budget instead', { param: 'target' });
    }
    if (before === undefined && find(target, draft.window) !== undefined) {
      throw new AccessApiError('unique_conflict', `a ${kind} budget for this ${draft.window === 'total' ? 'lifetime' : draft.window} already exists`, { param: 'window' });
    }
    const budgetId = before?.budgetId ?? newId ?? newEntityId('bud', now);
    const baseline = before?.baselineNanoUsd
      ?? (draft.window === 'total' && target.kind !== 'each' ? Math.max(0, Math.trunc(options.baseline?.(budgetScope(target)) ?? 0)) : 0);
    const next: BudgetDefinition = {
      budgetId,
      target,
      window: draft.window,
      limitNanoUsd: draft.limitNanoUsd,
      baselineNanoUsd: baseline,
      unknownPrice: draft.unknownPrice,
      onLimit: draft.onLimit ?? before?.onLimit ?? 'refuse',
      alertThresholds: draft.alertThresholds,
      alertRecipients: draft.alertRecipients ?? before?.alertRecipients ?? defaultAlertRecipients(target),
      note: draft.note,
      // Settled below, from the writer's ceiling; a capped write is judged as one that stacks.
      overridesDefaults: false,
      createdAt: before?.createdAt ?? now,
      updatedAt: now,
    };
    try {
      parseBudgetBody(budgetId, serializeBudget(next));
    } catch (error) {
      invalid(error);
    }
    let overridesDefaults = false;
    if (authority !== 'new_key') {
      const ceiling = authority === 'provider' ? null : authorize(target, next, before, authority);
      const tightens = before !== undefined && next.limitNanoUsd <= before.limitNanoUsd && !(before.unknownPrice === 'block' && next.unknownPrice === 'allow') && !(before.onLimit === 'refuse' && next.onLimit === 'alert');
      // An override the org set survives a capped write only when that write
      // tightens it: lowering a budget that already replaced a default can
      // loosen nothing. A budget that stacks (a template's, a delegate's)
      // replaces the defaults only once an uncapped write loosens it; a new
      // one does whenever its writer has no ceiling.
      overridesDefaults = before?.overridesDefaults === true ? ceiling === null || tightens : ceiling === null && !tightens;
    }
    const written: BudgetDefinition = { ...next, overridesDefaults };
    writeBudget(budgetId, { namespace: LIMITS_NAMESPACE, kind: BUDGET_KIND, id: budgetId, uniqueKey: uniqueKey(target, draft.window), parentId: null, status: null, body: serializeBudget(written), deletedAt: null });
    return budgetId;
  }

  const budgets: LimitsBudgetOps = {
    get: (target, window) => find(target, window),
    put: (draft, putOptions = {}) => stage(draft, putOptions.newId, putOptions.provider === true ? 'provider' : putOptions.policy === true ? 'policy' : 'actor'),
    remove(budgetId, removeOptions = {}) {
      const existing = staging.current(BUDGET_KIND, budgetId);
      if (existing === undefined) throw new AccessApiError('not_found', `no budget ${budgetId}`);
      const before = parseBudgetBody(existing.id, existing.body);
      if (removeOptions.provider !== true) {
        if (before.target.kind === 'user') options.assertPersonBudgetReach?.(before.target.id);
        authorize(before.target, null, before, removeOptions.policy === true ? 'policy' : 'actor');
      }
      writeBudget(budgetId, null);
    },
    authorizeAdjustment(budgetId, { amountNanoUsd, countedNanoUsd }) {
      const existing = staging.current(BUDGET_KIND, budgetId);
      if (existing === undefined) throw new AccessApiError('not_found', `no budget ${budgetId}`);
      const budget = parseBudgetBody(existing.id, existing.body);
      if (!Number.isSafeInteger(amountNanoUsd) || amountNanoUsd === 0) throw new AccessApiError('validation_failed', 'an adjustment is a non-zero amount', { param: 'amount' });
      const credit = amountNanoUsd < 0 ? -amountNanoUsd : 0;
      const counted = Math.max(0, Math.trunc(countedNanoUsd));
      if (credit > counted) throw creditBeyondCounted(counted);
      // A write of the budget as it stands. Policy never adjusts, and to any
      // other write `authorizeBudgetWrite` admits only a key's budget, with no
      // ceiling, so there is no ceiling a credit could lift it past.
      authorize(budget.target, budget, budget, 'actor');
      return budget;
    },
  };

  const pricing: LimitsPricingOps = {
    setPriceOverride(input) {
      let override: PriceOverride;
      try {
        const key = assertPriceKey(input.provider, input.model);
        const note = input.note ?? null;
        if (note !== null && (typeof note !== 'string' || note.length > 200)) throw new LimitsEntityError('note', 'note is at most 200 characters, or null');
        override = { ...key, price: parsePriceCardInput(input.price), note, updatedAt: now };
        parsePriceOverrideBody(priceOverrideId(key.provider, key.model), serializePriceOverride(override));
      } catch (error) {
        if (error instanceof Error && error.name === 'PriceCardError') throw new AccessApiError('validation_failed', error.message, { param: 'price' });
        invalid(error);
      }
      staging.put({ namespace: LIMITS_NAMESPACE, kind: PRICE_OVERRIDE_KIND, id: priceOverrideId(override.provider, override.model), uniqueKey: null, parentId: null, status: null, body: serializePriceOverride(override), deletedAt: null });
      return override;
    },
    removePriceOverride(provider, model) {
      const id = priceOverrideId(provider, model);
      const existing = staging.current(PRICE_OVERRIDE_KIND, id);
      if (existing === undefined) throw new AccessApiError('not_found', `no price override for ${provider}/${model}`);
      const override = parsePriceOverrideBody(id, existing.body);
      staging.remove(PRICE_OVERRIDE_KIND, id);
      return override;
    },
  };

  return {
    budgets,
    pricing,
    alertChannels: createAlertChannelOps(staging, now),
    alertSlackApp: createAlertSlackAppOps(staging, now),
    newKeyBudget: (keyId, budget) => stage(
      { target: { kind: 'key', id: keyId }, window: budget.window, limitNanoUsd: budget.limitNanoUsd, unknownPrice: 'block', alertThresholds: DEFAULT_ALERT_THRESHOLDS, note: null },
      undefined,
      'new_key',
    ),
    endKeyBudgets(keyId) {
      for (const window of BUDGET_WINDOWS) {
        const held = find({ kind: 'key', id: keyId }, window);
        if (held !== undefined) writeBudget(held.budgetId, null);
      }
    },
  };
}
