// How a budget reads against a counter, shared by the budgets routes and the
// spend-alert evaluator: the progress a reader is shown and the thresholds an
// alert fires on are one piece of arithmetic, over the same counter, judged
// as the same resource.
//
// Percentages are exact. A counter is a safe integer of nano-USD, up to about
// 9e15, so `spent * 100` passes 2^53 well inside a $1M budget's range, and a
// float there can round a crossing a nano-dollar early or late. The
// arithmetic is done in BigInt instead.

import { ORG_SCOPE_ID, keyResource, memberOfScopeId, modelOfScopeId, type AuthzResource, type BudgetDefinition, type BudgetTarget, type SpendScope } from '../access/contract/index.js';
import type { AccessModel } from '../access/snapshot-builder.js';
import type { ApplicableBudget } from './budget-resolution.js';
import { budgetScope } from './limits-tx.js';

export const ORG_SCOPE: SpendScope = { kind: 'org', id: ORG_SCOPE_ID };

/** The counter a non-default budget reads. */
export function targetScope(target: BudgetTarget): SpendScope | undefined {
  return target.kind === 'each' ? undefined : budgetScope(target);
}

/**
 * Whose money a budget's limit is shown as: its own counter's, or for a
 * default, which binds many members, the org's.
 */
export function limitScopeOf(budget: BudgetDefinition): SpendScope {
  return targetScope(budget.target) ?? ORG_SCOPE;
}

/** The budget as the gate evaluates it on one counter: a default reads its member's, from the member's first spend. */
export function applicableOn(budget: BudgetDefinition, scope: SpendScope): ApplicableBudget {
  return {
    budgetId: budget.budgetId,
    scope,
    window: budget.window,
    limitNanoUsd: budget.limitNanoUsd,
    baselineNanoUsd: budget.window === 'total' && budget.target.kind !== 'each' ? budget.baselineNanoUsd : 0,
    unknownPrice: budget.unknownPrice,
    appliesVia: budget.target.kind === 'each' ? 'default' : 'explicit',
  };
}

/**
 * The resource a spend scope is authorized as; undefined for a key nobody
 * knows. A stored key's record outlives its revocation.
 */
export function scopeResource(scope: SpendScope, model: AccessModel): AuthzResource | undefined {
  switch (scope.kind) {
    case 'key': {
      const owner = model.records.get(scope.id)?.owner;
      return owner === undefined ? undefined : keyResource(owner);
    }
    case 'member': {
      const member = memberOfScopeId(scope.id);
      return member === undefined ? undefined : { workspaceId: member.workspaceId, userId: member.userId };
    }
    case 'user':
      return { userId: scope.id };
    case 'workspace':
      return { workspaceId: scope.id };
    case 'model': {
      // A model's spend in a workspace is the workspace's; across the organisation, the install's.
      const workspaceId = modelOfScopeId(scope.id)?.workspaceId;
      return workspaceId === undefined ? undefined : workspaceId === null ? {} : { workspaceId };
    }
    case 'org':
      return {};
  }
}

/** Progress is reported up to 999%, however far past its limit spend runs. */
const MAX_PERCENT = 999;

/** Spend as a whole count: a credit that leaves a counter below zero has spent nothing. */
function spentOf(nanoUsd: number): bigint {
  return BigInt(Math.max(0, Math.trunc(nanoUsd)));
}

/** A stored limit is at least one nano-dollar (`assertBudgetLimit`); held there, a damaged one never divides by zero. */
function limitOf(nanoUsd: number): bigint {
  return BigInt(Math.max(1, Math.trunc(nanoUsd)));
}

/**
 * The thresholds (whole percentages of the limit) spend has reached, in the
 * order given: each `t` with `spent * 100 >= limit * t`, so a threshold is
 * crossed at exactly `ceil(limit * t / 100)` nano-USD. An exhausted budget
 * (spent at its limit, or a saturated counter, which means "at least this
 * much") has reached every one.
 */
export function crossedThresholds(spentNanoUsd: number, limitNanoUsd: number, thresholds: readonly number[], exhausted: boolean): readonly number[] {
  if (exhausted) return [...thresholds];
  const spent = spentOf(spentNanoUsd) * 100n;
  const limit = limitOf(limitNanoUsd);
  return thresholds.filter((threshold) => spent >= limit * BigInt(threshold));
}

/** How much of its limit spend is, as a whole percentage rounded down, from 0 to 999. */
export function percentOf(spentNanoUsd: number, limitNanoUsd: number): number {
  return Math.min(MAX_PERCENT, Number((spentOf(spentNanoUsd) * 100n) / limitOf(limitNanoUsd)));
}
