// Budgets, money and the limit errors `/v1` answers with.
//
// Counters are facts and budgets are thresholds: the ledger counts every scope
// of every request whether or not a budget watches it, and a budget only names
// a counter. So deleting, re-creating or rotating never resets spend.

import {
  SPEND_WINDOWS,
  type SpendCounter,
  type SpendCountersRequest,
  type SpendModelCounter,
  type SpendModelCountersRequest,
  type SpendScope,
  type SpendScopeKind,
  type SpendWindow,
} from '@tokedex/ports';
import { NANO_USD_PER_USD, applyMoneyView, type MoneyView } from '../../auth/access-types.js';
import type { EntityId } from './ids.js';

// The request path may not import `@tokedex/ports`, so `LimitScopeRef` there
// restates `SpendScope`; budgets.test.ts fails to compile if they drift.
export { limitScopeChain, memberOfScopeId, memberScopeId, modelOfScopeId, modelScopeId, ORG_SCOPE_ID } from '../../auth/access-types.js';
export type { LimitScopeRef, LimitSubject, RateLimitRule } from '../../auth/access-types.js';
export type { SpendScope, SpendScopeKind, SpendWindow };

export type BudgetWindow = SpendWindow;

export const BUDGET_WINDOWS: readonly BudgetWindow[] = SPEND_WINDOWS;

export function isBudgetWindow(value: unknown): value is BudgetWindow {
  return typeof value === 'string' && (BUDGET_WINDOWS as readonly string[]).includes(value);
}

/**
 * What a budget binds. A person's (`user`) binds everything they spend
 * through the keys they hold: across the organisation (their `user` counter),
 * or `within` one workspace (their `member` counter there). A model's
 * (`model`, its id the public model id requests name) binds every request
 * naming that model, whoever makes it: across the organisation, or `within`
 * one workspace (the `model` counter of either).
 */
export type BudgetTarget =
  | { readonly kind: 'org' }
  | { readonly kind: 'key' | 'workspace'; readonly id: string }
  | { readonly kind: 'user'; readonly id: string; readonly within?: { readonly kind: 'workspace'; readonly id: string } }
  | { readonly kind: 'model'; readonly id: string; readonly within?: { readonly kind: 'workspace'; readonly id: string } }
  /** A per-key default: applied to every key, or only to the keys of one workspace. */
  | {
      readonly kind: 'each';
      readonly member: 'key';
      readonly within?: { readonly kind: 'workspace'; readonly id: string };
    };

export type BudgetTargetKind = 'org' | 'key' | 'workspace' | 'user' | 'user@workspace' | 'model' | 'model@workspace' | 'each:key' | 'each:key@workspace';

export function budgetTargetKind(target: BudgetTarget): BudgetTargetKind {
  if (target.kind === 'user') return target.within === undefined ? 'user' : 'user@workspace';
  if (target.kind === 'model') return target.within === undefined ? 'model' : 'model@workspace';
  if (target.kind !== 'each') return target.kind;
  return target.within === undefined ? 'each:key' : 'each:key@workspace';
}

export type UnknownPricePolicy = 'block' | 'allow';

/**
 * What a budget does once its limit is spent: `refuse` the next request (the
 * gate binds it), or `alert` alone, raising its alerts while requests go on.
 * An alert-only budget never binds a request, never pre-checks one and never
 * replaces a default; only a budget on one scope (not a per-key default) may be one.
 */
export type BudgetOnLimit = 'refuse' | 'alert';

export function isBudgetOnLimit(value: unknown): value is BudgetOnLimit {
  return value === 'refuse' || value === 'alert';
}

/**
 * Who a budget's alerts are told to: shown unread, with the badge. `admins`
 * are whoever may change the budget (`budgets.manage` over its
 * `budgetResource`); `person` is the person it is about: a key's holder, or
 * the person a person's budget binds. Anyone else who may see the budget
 * finds its alerts already read.
 */
export type BudgetAlertRecipient = 'admins' | 'person';

export const BUDGET_ALERT_RECIPIENTS: readonly BudgetAlertRecipient[] = ['admins', 'person'];

/** Whether a budget is about a person who may be told of it: a key's (its holder), a person's, or a per-key default's (each key's holder). */
export function budgetHasPerson(target: BudgetTarget): boolean {
  return target.kind === 'key' || target.kind === 'user' || target.kind === 'each';
}

/** Who a budget tells when it says nothing: its admins, and its person when it has one. */
export function defaultAlertRecipients(target: BudgetTarget): readonly BudgetAlertRecipient[] {
  return budgetHasPerson(target) ? BUDGET_ALERT_RECIPIENTS : ['admins'];
}

export interface BudgetDefinition {
  readonly budgetId: EntityId<'bud'>;
  /** Immutable, like the window: changing either is a new budget. */
  readonly target: BudgetTarget;
  readonly window: BudgetWindow;
  readonly limitNanoUsd: number;
  /**
   * A `total` budget counts from its creation: the lifetime counter's value
   * when it was made. Other windows start at their calendar boundary.
   */
  readonly baselineNanoUsd: number;
  readonly unknownPrice: UnknownPricePolicy;
  readonly onLimit: BudgetOnLimit;
  /** Percentages 1..100, ascending and distinct. */
  readonly alertThresholds: readonly number[];
  /** Who its alerts are told to, in `BUDGET_ALERT_RECIPIENTS` order; stored budgets without it tell `defaultAlertRecipients`. */
  readonly alertRecipients: readonly BudgetAlertRecipient[];
  readonly note: string | null;
  /**
   * Whether this budget replaces the defaults that would otherwise bind its
   * member in its window (an explicit budget over an `each` default, a
   * container's per-key default over the global one). Only a write with no
   * ceiling (the org's authority, the system) sets it: a delegate held to a
   * ceiling may add a budget but never remove one from binding, so theirs
   * stacks with the defaults. Every write sets it anew from its writer.
   */
  readonly overridesDefaults: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/**
 * What a plan (or a route) supplies to create or replace a budget: the
 * foundation mints the id, stamps the clock, takes the `total` baseline from
 * the lifetime counter at creation, which a plan cannot read, and decides
 * from the writer's ceiling whether it overrides the defaults.
 */
export type BudgetDraft = Omit<BudgetDefinition, 'budgetId' | 'baselineNanoUsd' | 'onLimit' | 'alertRecipients' | 'overridesDefaults' | 'createdAt' | 'updatedAt'> & {
  /** Replace this budget instead of creating one; target and window must match it. */
  readonly budgetId?: EntityId<'bud'>;
  /** Absent: what the budget being replaced does, else `refuse`. */
  readonly onLimit?: BudgetOnLimit;
  /** Absent: whoever the budget being replaced tells, else `defaultAlertRecipients`. */
  readonly alertRecipients?: readonly BudgetAlertRecipient[];
};

/** A budget with its progress in the current window, as foundation reads report it. */
export interface BudgetStatus {
  readonly definition: BudgetDefinition;
  readonly windowStart: number;
  readonly spentNanoUsd: number;
  /** The tightest limit among every budget stacked on this counter. */
  readonly effectiveLimitNanoUsd: number;
}

/** A ceiling applies to every write, not just issuance, and deleting a budget sets its limit to ∞. */
export function exceedsBudgetCeiling(next: Pick<BudgetDefinition, 'limitNanoUsd'> | null, ceilingNanoUsd: number | null): boolean {
  if (ceilingNanoUsd === null) return false;
  return next === null || next.limitNanoUsd > ceilingNanoUsd;
}

// ── Money ────────────────────────────────────────────────────────────────────

/** Integer nano-USD: exact under addition, and a safe integer up to about $9M per counter. */
export type NanoUsd = number;

// The request path formats `/v1` refusals in the same unit.
export { NANO_USD_PER_USD };

/** A single budget may not exceed $1M. */
export const MAX_BUDGET_LIMIT_NANO_USD = 1_000_000 * NANO_USD_PER_USD;

const USD_AMOUNT_PATTERN = /^(0|[1-9]\d{0,8})(?:\.(\d{1,9}))?$/;

export function isNanoUsd(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Parse a canonical decimal USD amount (at most 9 decimals) into exact nano-USD. */
export function parseUsdAmount(amount: string): NanoUsd | undefined {
  const match = USD_AMOUNT_PATTERN.exec(amount);
  if (match === null) return undefined;
  const whole = Number(match[1]);
  const fraction = Number((match[2] ?? '').padEnd(9, '0'));
  const value = whole * NANO_USD_PER_USD + fraction;
  return Number.isSafeInteger(value) ? value : undefined;
}

/** Canonical decimal with six places, the API's display precision; never rounds up. */
export function formatUsdAmount(value: NanoUsd, places = 6): string {
  if (!isNanoUsd(value)) throw new RangeError(`not a nano-USD amount: ${value}`);
  const whole = Math.floor(value / NANO_USD_PER_USD);
  const fraction = String(value % NANO_USD_PER_USD).padStart(9, '0').slice(0, places);
  return places === 0 ? String(whole) : `${whole}.${fraction}`;
}

/** An amount of cost on the wire. */
export interface Money {
  readonly amount: string;
  readonly currency: 'USD';
}

/** An amount of cost through a view; null when the view hides it. Negative amounts (credits) show as zero. */
export function moneyOf(nano: number, view: MoneyView): Money | null {
  const shown = applyMoneyView(Math.max(0, Math.trunc(nano)), view);
  return shown === null ? null : { amount: formatUsdAmount(shown), currency: 'USD' };
}

// ── Windows ──────────────────────────────────────────────────────────────────

/**
 * The UTC calendar window containing an instant: day from 00:00Z, ISO week
 * from Monday 00:00Z, month from the 1st, and `total` from the epoch. It is
 * the ledger's own, so a report reads the window a request was charged to.
 */
export { spendWindowStart as windowStart } from '@tokedex/ports';

// ── Money redaction on control reads ─────────────────────────────────────────

/**
 * How a principal may see money for one spend scope, decided by the
 * workspaces `redactMoney`: as it is, or hidden outside the person's reach.
 * Every money read — spend, usage, calls, budgets and their CSV, and the
 * spend report — applies it. The request path reads these, so they live in
 * `auth/access-types.ts`.
 */
export { RAW_MONEY, applyMoneyView } from '../../auth/access-types.js';
export type { MoneyView } from '../../auth/access-types.js';

/**
 * Whose view of money `redactMoney` decides. A person's follows their live
 * roles; a key's and the master key's is never narrowed further, since its
 * grants already bound what it reads. Every `ControlPrincipal` is one, and so
 * is a person judged with no request in hand, as a spend alert's reader is.
 */
export type MoneyReader = { readonly kind: 'master' | 'management_key' } | { readonly kind: 'user'; readonly userId: string };

/**
 * Spend reads for a workspaces route, bound to the request's principal: rows
 * outside its `spend.read` (counters) or `budgets.read` (budgets) scope are
 * dropped, never 404, and every amount is shown through `redactMoney`, with
 * `hidden` rows dropped. So a report route cannot show a member an amount
 * outside their reach, however it is written.
 */
export interface SpendReader {
  /** The view amounts for this scope are shown through. */
  money(scope: SpendScope): MoneyView;
  /** Whether this scope's counters are read at all: within `spend.read`, and its money not hidden. */
  reads(scope: SpendScope): boolean;
  counters(request: SpendCountersRequest): Promise<readonly SpendCounter[]>;
  modelCounters(request: SpendModelCountersRequest): Promise<readonly SpendModelCounter[]>;
  budgets(targets: readonly BudgetTarget[]): Promise<readonly BudgetStatus[]>;
}
