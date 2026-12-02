// The limits half of the access snapshot: budgets, price overrides and the
// playground keys' fixed budgets, compiled on the control side whenever the
// `limits` namespace or a key changes, and swapped with the keys in one
// snapshot, so a request is admitted against one consistent view.
//
// Counters are not here. They are facts the ledger keeps; a budget only names
// one, so deleting or re-creating a budget never resets spend.
//
// Request-path safe: imports only request-path types and the pricing index.

import type { SpendScopeKind, SpendWindow } from '@tokedex/ports';
import { readOnlyIndex } from '../pricing/pricer.js';
import type { ResolvedPrice } from '../pricing/types.js';

/** A budget's window is the ledger counter's it reads. */
export type LimitWindow = SpendWindow;

export type LimitScopeKind = SpendScopeKind;

export type UnknownPriceRule = 'block' | 'allow';

/** An explicit budget on one scope (`key`, `member`, `user`, `workspace` or `org`). */
export interface ExplicitBudgetRule {
  readonly budgetId: string;
  readonly scopeKind: LimitScopeKind;
  readonly scopeId: string;
  readonly window: LimitWindow;
  readonly limitNanoUsd: number;
  /** A `total` budget counts from its creation; 0 for calendar windows. */
  readonly baselineNanoUsd: number;
  readonly unknownPrice: UnknownPriceRule;
  /** Written with no ceiling: the defaults for its scope and window then do not bind. */
  readonly overridesDefaults: boolean;
}

/**
 * A per-key default, applied to every key beside any other default for that
 * key and window, unless an explicit budget that overrides defaults sets the
 * key's own in that window.
 */
export interface DefaultBudgetRule {
  readonly budgetId: string;
  /** Only keys in this container. */
  readonly withinWorkspaceId: string | null;
  readonly window: LimitWindow;
  readonly limitNanoUsd: number;
  readonly unknownPrice: UnknownPriceRule;
  /** A container's default written with no ceiling: the global default for its members and window then does not bind them. */
  readonly overridesDefaults: boolean;
}

/**
 * Which amounts a key holder may see about the budgets that bind them. An
 * org or workspace total is the operator's business; by default a refusal
 * names only its scope kind, window and reset for those, and shows amounts for
 * the key's and the user's own budgets.
 */
export type AmountDisclosure = 'key_and_user' | 'none';

export interface LimitsSettings {
  readonly amountDisclosure: AmountDisclosure;
  /** Success headers naming the constraining budget; only for scopes whose amounts are disclosed. */
  readonly successHeaders: boolean;
}

export const DEFAULT_LIMITS_SETTINGS: LimitsSettings = Object.freeze({ amountDisclosure: 'key_and_user', successHeaders: true });

/**
 * The fixed playground budget. It reads its creator's playground pool, a
 * counter every playground key they mint is charged to beside its own chain,
 * over a day: a key per session and a fresh one every minute all draw on the
 * one allowance, so minting keys renews nothing.
 */
export const PLAYGROUND_BUDGET_ID = 'playground';
export const PLAYGROUND_WINDOW: LimitWindow = 'day';

/**
 * The spend scope a creator's playground keys pool into: a `key`-kind counter
 * no key record holds, so no read by key id or member listing ever shows it.
 */
export function playgroundPoolId(creator: { readonly kind: string; readonly id: string | null }): string {
  return `playground:${creator.kind}:${creator.id ?? '-'}`;
}

export interface LimitsSnapshot {
  /** By `<kind>:<id>`; the org's is `org:org_default`. */
  readonly explicit: ReadonlyMap<string, readonly ExplicitBudgetRule[]>;
  readonly defaults: readonly DefaultBudgetRule[];
  /** By `priceKeyId(provider, model)`. */
  readonly priceOverrides: ReadonlyMap<string, ResolvedPrice>;
  /** Playground keys by id, to their creator's pool, which is held to `playgroundBudgetNanoUsd` a day. */
  readonly playgroundKeys: ReadonlyMap<string, string>;
  readonly playgroundBudgetNanoUsd: number;
  readonly settings: LimitsSettings;
}

export function scopeIndexKey(kind: LimitScopeKind, id: string): string {
  return `${kind}:${id}`;
}

export const EMPTY_LIMITS: LimitsSnapshot = Object.freeze({
  explicit: new Map(),
  defaults: [],
  priceOverrides: readOnlyIndex<ResolvedPrice>([]),
  playgroundKeys: new Map<string, string>(),
  playgroundBudgetNanoUsd: 0,
  settings: DEFAULT_LIMITS_SETTINGS,
});
