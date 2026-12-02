// The budget and rate gate the gateway calls after authenticating an inference
// key and before reading its body.
//
// `admit`, synchronously and in this order:
//   1. every budget that binds the key (its own, its user's and owner's, its
//      container's, the org's, the defaults, a playground key's fixed one) is
//      read against the ledger's counters; one that is spent refuses 402;
//   2. if any budget binds and the ledger cannot vouch for its counters, 503;
//   3. the in-flight caps, while any budget binds: concurrent requests are how
//      a budget is overshot, so their number is bounded (429) on the key and on
//      the scope of every budget that binds it. A user, container or org budget
//      counts the requests of all its keys, so minting more keys never buys
//      more room past it;
//   4. the rate buckets (429 with `retry-after`); a key refused for its budget
//      never burns a rate token, and one the pre-check below refuses once its
//      body is read gets its token back.
// The admission then meters every attempt the request makes into the ledger,
// whether or not a budget binds (counters are facts, and reports read them),
// and releases its in-flight slots when the gateway finishes it.
//
// Nothing here reads a trace header or the observability switch, and no
// principal is exempt: only inference keys reach `/v1`.

import { GatewayError } from '@tokedex/engine';
import { SPEND_COUNTER_LIMIT, spendWindowStart } from '@tokedex/ports';
import { NANO_USD_PER_USD, memberOfScopeId, modelDenied, modelLayersAdmit, modelOfScopeId, type AccessAuthority, type InferenceKeyAuth, type LimitScopeRef, type LimitSubject } from '../auth/access-types.js';
import { nanoFromPicoCeil, pricesHostedTools, priceUsage, type HostedTool } from '@tokedex/provider-configuration/pricing';
import { pricesFor } from '../pricing/price-usage.js';
import { createPricer, takePriceSnapshot, type PriceSnapshot } from '../pricing/pricer.js';
import type { Pricer } from '../pricing/types.js';
import { applicableBudgets, chargedScopes, modelBudgets, modelBudgetsReaching, type ApplicableBudget } from './budget-resolution.js';
import type { SpendLedger } from './ledger.js';
import { createRequestMeter, type RequestMeter } from './meter.js';
import {
  LimitRefusal,
  type Admission,
  type AdmitOptions,
  type CandidatePrice,
  type LimitRefusalDetail,
  type LimitsGate,
  type LimitsSelfView,
  type RequestEstimate,
} from './port.js';
import { createRateLimiter } from './rate-limiter.js';
import type { LimitWindow, LimitsSettings, LimitsSnapshot } from './snapshot.js';

export const DEFAULT_MAX_IN_FLIGHT_PER_KEY = 32;
/**
 * The in-flight cap on a user's, workspace's or org's budget scope, shared by
 * every key under it. Larger than a key's, because it is shared, and still a
 * bound: a budget above the key ends at most this many requests past its limit.
 */
export const DEFAULT_MAX_IN_FLIGHT_PER_SCOPE = 256;
/**
 * An admission nobody finished in this long is finished for it, so a missed
 * terminal never pins a slot or an open attempt. An hour, not a quarter: a
 * long reasoning stream can legitimately run past fifteen minutes, and a swept
 * attempt is charged an estimate, its later usage then ignored.
 */
export const ADMISSION_LEAK_MS = 60 * 60_000;

const DAY_MS = 86_400_000;

export function windowEndMs(window: LimitWindow, atMs: number): number | null {
  if (window === 'total') return null;
  const start = spendWindowStart(window, atMs);
  if (window === 'day') return start + DAY_MS;
  if (window === 'week') return start + 7 * DAY_MS;
  const date = new Date(start);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
}

/**
 * Six places, the API's display precision; never rounds a spend down to
 * "within". Unlike the contract's `formatUsdAmount` it never throws, so a
 * refusal always prints.
 */
export function formatUsd(nano: number): string {
  const value = Math.max(0, Math.trunc(nano));
  const whole = Math.floor(value / NANO_USD_PER_USD);
  const fraction = String(value % NANO_USD_PER_USD).padStart(9, '0').slice(0, 6);
  return `${whole}.${fraction}`;
}

export interface EvaluatedBudget extends ApplicableBudget {
  readonly windowStart: number;
  readonly resetsAt: number | null;
  /** Since the window started (or, for a `total` budget, since its creation). */
  readonly spentNanoUsd: number;
  readonly remainingNanoUsd: number;
  readonly exhausted: boolean;
}

export function evaluateBudget(budget: ApplicableBudget, ledger: Pick<SpendLedger, 'spent'>, nowMs: number): EvaluatedBudget {
  const counter = ledger.spent(budget.scope, budget.window, nowMs);
  const spent = Math.max(0, counter - budget.baselineNanoUsd);
  return {
    ...budget,
    windowStart: spendWindowStart(budget.window, nowMs),
    resetsAt: windowEndMs(budget.window, nowMs),
    spentNanoUsd: spent,
    remainingNanoUsd: Math.max(0, budget.limitNanoUsd - spent),
    // A saturated counter means "at least this much": treat it as spent.
    exhausted: counter >= SPEND_COUNTER_LIMIT || spent >= budget.limitNanoUsd,
  };
}

/**
 * The key's own amounts and its holder's are the caller's to see; a
 * container's and the org's are the operator's.
 */
export function amountsDisclosed(scope: LimitScopeRef, subject: Pick<LimitSubject, 'keyId' | 'userId'>, settings: LimitsSettings): boolean {
  if (settings.amountDisclosure !== 'key_and_user') return false;
  if (scope.kind === 'key') return scope.id === subject.keyId;
  if (subject.userId === undefined) return false;
  // The holder's own spend, across the organisation or in one workspace.
  if (scope.kind === 'member') return memberOfScopeId(scope.id)?.userId === subject.userId;
  return scope.kind === 'user' && scope.id === subject.userId;
}

/**
 * A budget's scope as a refusal names it: the key, user, workspace or org
 * budget, the user budget in this workspace, or the model budget, in this
 * workspace or across the organisation.
 */
function budgetNoun(scope: LimitScopeRef): string {
  if (scope.kind === 'member') return 'user budget in this workspace';
  if (scope.kind === 'model') return modelOfScopeId(scope.id)?.workspaceId === null ? 'model budget' : 'model budget in this workspace';
  return `${scope.kind} budget`;
}

/** A binding budget's amounts are the caller's when `amountsDisclosed` says so, and a playground key's pool is its creator's own. */
function budgetDisclosed(budget: Pick<ApplicableBudget, 'scope' | 'appliesVia'>, subject: Pick<LimitSubject, 'keyId' | 'userId'>, settings: LimitsSettings): boolean {
  if (budget.appliesVia === 'playground') return settings.amountDisclosure === 'key_and_user';
  return amountsDisclosed(budget.scope, subject, settings);
}

const WINDOW_PHRASE: Readonly<Record<LimitWindow, string>> = { day: 'today (UTC)', week: 'this week (UTC)', month: 'this month (UTC)', total: 'its lifetime' };

/** `disclosed` when the budget's amounts are the caller's to see. */
function refusalDetail(budget: EvaluatedBudget, disclosed: boolean): LimitRefusalDetail {
  return {
    scopeKind: budget.scope.kind,
    window: budget.window,
    resetsAt: budget.resetsAt === null ? null : new Date(budget.resetsAt).toISOString(),
    ...(disclosed ? { limitUsd: formatUsd(budget.limitNanoUsd), spentUsd: formatUsd(budget.spentNanoUsd) } : {}),
  };
}

function resetClause(budget: EvaluatedBudget): string {
  return budget.resetsAt === null ? 'it does not reset' : `it resets at ${new Date(budget.resetsAt).toISOString()}`;
}

function spentRefusal(budget: EvaluatedBudget, disclosed: boolean): LimitRefusal {
  const amounts = disclosed ? ` ($${formatUsd(budget.spentNanoUsd)} of $${formatUsd(budget.limitNanoUsd)})` : '';
  return new LimitRefusal('budget_exceeded', `budget exceeded: the ${budgetNoun(budget.scope)} for ${WINDOW_PHRASE[budget.window]} is spent${amounts}; ${resetClause(budget)}`, refusalDetail(budget, disclosed));
}

function precheckRefusal(budget: EvaluatedBudget): LimitRefusal {
  return new LimitRefusal(
    'budget_exceeded',
    `budget exceeded: this request could cost more than the ${budgetNoun(budget.scope)} for ${WINDOW_PHRASE[budget.window]} has left; lower max_tokens or shorten the input, or wait: ${resetClause(budget)}`,
    // Only a budget whose amounts are the caller's is ever pre-checked.
    refusalDetail(budget, true),
  );
}

function rateRefusal(scope: LimitScopeRef | undefined, retryAfterMs: number, message: string): LimitRefusal {
  const wait = Math.max(1, Math.ceil(retryAfterMs));
  return new LimitRefusal('rate_limited', message, { ...(scope === undefined ? {} : { scopeKind: scope.kind }), retryAfterMs: wait }, {
    'retry-after': String(Math.max(1, Math.ceil(wait / 1000))),
    'retry-after-ms': String(wait),
  });
}

export interface LimitsGateOptions {
  readonly authority: AccessAuthority;
  readonly ledger: SpendLedger;
  /** Test seam: one pricer for every request. By default each request is priced from its own price snapshot. */
  readonly pricer?: Pricer;
  readonly maxInFlightPerKey?: number;
  /** The cap on each binding budget's scope above the key (user, owner, container, org). */
  readonly maxInFlightPerScope?: number;
  readonly now?: () => number;
  readonly warn?: (message: string) => void;
}

export interface LimitsGateRuntime extends LimitsGate {
  /** Budgets binding a subject, evaluated now, for the control plane's views. */
  evaluate(auth: Pick<InferenceKeyAuth, 'limitSubject'>): readonly EvaluatedBudget[];
  /** Requests admitted and not yet finished. */
  inFlight(): number;
  /** Starts the leak sweep; `stop` ends it. */
  start(): void;
  stop(): void;
}

/** An in-flight slot a budgeted request holds on one scope, `<kind>:<id>`. */
interface Slot {
  readonly id: string;
  readonly scope: LimitScopeRef;
  readonly cap: number;
}

interface OpenAdmission {
  readonly admittedAt: number;
  finish(): void;
}

export function createLimitsGate(options: LimitsGateOptions): LimitsGateRuntime {
  const { authority, ledger } = options;
  const clock = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const rateLimiter = createRateLimiter();
  const limitsOf = (): LimitsSnapshot => authority.current().limits;
  /** The snapshots this gate took. It prices from no other object: one typed by hand, or taken elsewhere, lacks its overrides. */
  const taken = new WeakSet<PriceSnapshot>();
  const priceSnapshot = (sources: Omit<PriceSnapshot, 'overrides'>): PriceSnapshot => {
    const snapshot = takePriceSnapshot({ ...sources, overrides: limitsOf().priceOverrides });
    taken.add(snapshot);
    return snapshot;
  };
  const pricerFor = (prices: PriceSnapshot): Pricer => {
    if (!taken.has(prices)) throw new GatewayError('Configuration', 'the limits gate prices a request only from a price snapshot it took (priceSnapshot)');
    return options.pricer ?? createPricer(prices);
  };
  const keyCap = options.maxInFlightPerKey ?? DEFAULT_MAX_IN_FLIGHT_PER_KEY;
  const scopeCap = options.maxInFlightPerScope ?? DEFAULT_MAX_IN_FLIGHT_PER_SCOPE;
  /** Requests in flight against a budget, by `<kind>:<id>` of the scope they hold a slot on. */
  const inFlightByScope = new Map<string, number>();
  const open = new Set<OpenAdmission>();

  /**
   * The slots a budgeted request holds: its key's, and one on the scope of
   * every other budget that binds it, each scope once however many budgets
   * (windows, defaults) watch it.
   */
  function slotsFor(subject: LimitSubject, budgets: readonly EvaluatedBudget[], held: readonly Slot[] = []): readonly Slot[] {
    if (budgets.length === 0) return [];
    const taken = new Set(held.map((slot) => slot.id));
    const slots = new Map<string, Slot>();
    const add = (slot: Slot): void => {
      if (!taken.has(slot.id) && !slots.has(slot.id)) slots.set(slot.id, slot);
    };
    add({ id: `key:${subject.keyId}`, scope: { kind: 'key', id: subject.keyId }, cap: keyCap });
    for (const budget of budgets) add({ id: `${budget.scope.kind}:${budget.scope.id}`, scope: budget.scope, cap: budget.scope.kind === 'key' ? keyCap : scopeCap });
    return [...slots.values()];
  }

  /** Refuses (429) when any of the slots is at its cap. */
  function assertSlotsFree(slots: readonly Slot[]): void {
    for (const slot of slots) {
      if ((inFlightByScope.get(slot.id) ?? 0) < slot.cap) continue;
      throw rateRefusal(slot.scope, 1_000, `this ${slot.scope.kind} already has ${slot.cap} requests in flight against its budget; retry when one finishes`);
    }
  }

  /** Refuses (503) a budgeted request while the ledger cannot vouch for its counters. */
  function assertLedgerVouches(): void {
    const health = ledger.health();
    if (health.state === 'failed') {
      // Once per outage, not once per refused request.
      if (!refusingForLedger) warn(`[tokedex] budgeted requests are refused until the spend ledger recovers: ${health.reason ?? 'it is unavailable'}`);
      refusingForLedger = true;
      throw new LimitRefusal('limits_unavailable', 'spend limits cannot be checked right now; retry shortly');
    }
    refusingForLedger = false;
  }
  let sweep: ReturnType<typeof setInterval> | undefined;
  let refusingForLedger = false;

  function evaluate(auth: Pick<InferenceKeyAuth, 'limitSubject'>): readonly EvaluatedBudget[] {
    const now = clock();
    return applicableBudgets(limitsOf(), auth.limitSubject).map((budget) => evaluateBudget(budget, ledger, now));
  }

  function admit(auth: InferenceKeyAuth, admitOptions: AdmitOptions): Admission {
    const now = clock();
    const limits = limitsOf();
    const settings = limits.settings;
    const counting = admitOptions.spendsNothing === true;
    const pricer = pricerFor(admitOptions.prices);
    const subject = auth.limitSubject;
    const disclosed = (budget: EvaluatedBudget): boolean => budgetDisclosed(budget, subject, settings);
    // The key's budgets now; a model's join them once the body names it (`model`).
    let budgets: readonly EvaluatedBudget[] = counting ? [] : applicableBudgets(limits, subject).map((budget) => evaluateBudget(budget, ledger, now));
    for (const budget of budgets) if (budget.exhausted) throw spentRefusal(budget, disclosed(budget));
    if (budgets.length > 0) assertLedgerVouches();
    let slots = slotsFor(subject, budgets);
    assertSlotsFree(slots);
    const rate = auth.rateLimits.length === 0 ? undefined : rateLimiter.take(auth.rateLimits, now);
    if (rate !== undefined && !rate.allowed) {
      throw rateRefusal(rate.tightest?.scope, rate.retryAfterMs, `rate limit exceeded: ${rate.tightest?.limit ?? 0} requests per minute for this ${rate.tightest?.scope.kind ?? 'key'}; retry in ${Math.max(1, Math.ceil(rate.retryAfterMs / 1000))} s`);
    }

    const headers: Record<string, string> = {};
    // The tightest of the budgets whose amounts are the caller's, never of all
    // of them: were a hidden budget allowed to win, the headers would vanish
    // exactly when it had less left than the caller's own, reading it out.
    let constraining: EvaluatedBudget | undefined;
    for (const budget of budgets) {
      if (disclosed(budget) && (constraining === undefined || budget.remainingNanoUsd < constraining.remainingNanoUsd)) constraining = budget;
    }
    if (constraining !== undefined && settings.successHeaders) {
      headers['x-tokedex-budget-remaining-usd'] = formatUsd(constraining.remainingNanoUsd);
      headers['x-tokedex-budget-limit-usd'] = formatUsd(constraining.limitNanoUsd);
      headers['x-tokedex-budget-scope'] = constraining.scope.kind;
      headers['x-tokedex-budget-window'] = constraining.window;
      headers['x-tokedex-budget-reset'] = constraining.resetsAt === null ? 'never' : new Date(constraining.resetsAt).toISOString();
    }
    if (rate?.tightest !== undefined && settings.successHeaders) {
      headers['x-tokedex-ratelimit-limit'] = String(rate.tightest.limit);
      headers['x-tokedex-ratelimit-remaining'] = String(rate.tightest.remaining);
      headers['x-tokedex-ratelimit-reset-ms'] = String(rate.tightest.resetMs);
    }

    let inputEstimate = 0;
    let outputBound: number | undefined;
    let hostedTools: readonly HostedTool[] = [];
    let hostedToolsEveryCall: readonly HostedTool[] = [];
    /** The scopes of the model the request names, once `model` has been told it. */
    let namedModelScopes: readonly LimitScopeRef[] | undefined;
    // Made when the first attempt is observed, by when the request has named
    // its model: every attempt is then charged to that model's scopes too.
    let meter: RequestMeter | undefined;
    const meterOf = (): RequestMeter => meter ??= createRequestMeter({
      requestId: admitOptions.requestId,
      admittedAt: now,
      scopes: [...chargedScopes(limits, subject), ...(namedModelScopes ?? [])],
      pricer,
      settle: (entry) => ledger.settle(entry),
      now: clock,
      inputEstimate: () => inputEstimate,
      outputBound: () => outputBound,
      hostedTools: () => hostedTools,
      hostedToolsEveryCall: () => hostedToolsEveryCall,
      warn,
    });
    const take = (taken: readonly Slot[]): void => {
      for (const slot of taken) inFlightByScope.set(slot.id, (inFlightByScope.get(slot.id) ?? 0) + 1);
    };
    take(slots);
    let finished = false;
    const entry: OpenAdmission = {
      admittedAt: now,
      finish: () => {
        if (finished) return;
        finished = true;
        open.delete(entry);
        meter?.finish();
        for (const slot of slots) {
          const left = (inFlightByScope.get(slot.id) ?? 1) - 1;
          if (left <= 0) inFlightByScope.delete(slot.id);
          else inFlightByScope.set(slot.id, left);
        }
      },
    };
    open.add(entry);

    /** The budget refusals a request's candidates and estimate earn before dispatch. */
    function refuseUnaffordable(candidates: readonly CandidatePrice[], estimate: RequestEstimate): void {
      if (budgets.length === 0) return;
      const best = candidates.map((candidate) => pricesFor(candidate.key, pricer, { at: now })[0]);
      if (best.some((price) => price === undefined) && budgets.some((budget) => budget.unknownPrice === 'block')) {
        throw new LimitRefusal('price_unavailable', 'this model has no known price, and a budget that applies to this key refuses unpriced models; ask the gateway operator to set its price');
      }
      // A hosted tool is billed per call beside the tokens: one a candidate's
      // price does not cover is an unknown price like an unpriced model's.
      if (hostedTools.length > 0 && best.some((price) => price !== undefined && !pricesHostedTools(price.card, hostedTools)) && budgets.some((budget) => budget.unknownPrice === 'block')) {
        throw new LimitRefusal('price_unavailable', 'a hosted tool this request allows has no known price for this model, and a budget that applies to this key refuses unpriced calls; ask the gateway operator to set its price');
      }
      // Soft: only the output the request asked to allow is priced, at the
      // cheapest candidate, so a request is refused only when even its
      // cheapest possible answer at `max_tokens` could not fit. Only budgets
      // whose amounts are the caller's are pre-checked: probing max_tokens
      // against a container's or the org's would read out what it has left.
      // Those bind by exhaustion alone, their overshoot bounded by the caps.
      const own = budgets.filter(disclosed);
      if (estimate.maxOutputTokens === undefined || own.length === 0) return;
      const usage = { inputTokens: 0, outputTokens: estimate.maxOutputTokens };
      let cheapest: number | undefined;
      for (const price of best) {
        if (price === undefined) continue;
        const nano = Number(nanoFromPicoCeil(priceUsage(usage, price.card)));
        if (cheapest === undefined || nano < cheapest) cheapest = nano;
      }
      if (cheapest === undefined) return;
      for (const budget of own) if (cheapest > budget.remainingNanoUsd) throw precheckRefusal(budget);
    }

    /** Gives back the rate token `admit` took, for a request refused for its budget. */
    function refundRate(): void {
      if (rate?.allowed === true) rateLimiter.refund(auth.rateLimits, clock());
    }

    return {
      headers,
      model(publicModelId: string): void {
        if (counting || finished || namedModelScopes !== undefined) return;
        if (meter !== undefined) throw new Error('a request names its model before its first attempt');
        const resolved = modelBudgets(limits, subject, publicModelId);
        // In the admission's window, the one its attempts settle in (`admittedAt`), as the key's budgets are.
        const evaluated = resolved.budgets.map((budget) => evaluateBudget(budget, ledger, now));
        const more = slotsFor(subject, evaluated, slots);
        try {
          for (const budget of evaluated) if (budget.exhausted) throw spentRefusal(budget, disclosed(budget));
          if (evaluated.length > 0) assertLedgerVouches();
          assertSlotsFree(more);
        } catch (error) {
          refundRate();
          throw error;
        }
        namedModelScopes = resolved.scopes;
        budgets = [...budgets, ...evaluated];
        take(more);
        slots = [...slots, ...more];
      },
      checkCandidates(candidates: readonly CandidatePrice[], estimate: RequestEstimate): void {
        inputEstimate = Math.max(0, Math.trunc(estimate.inputTokens));
        outputBound = estimate.maxOutputTokens;
        hostedTools = estimate.hostedTools ?? [];
        hostedToolsEveryCall = estimate.hostedToolsEveryCall ?? [];
        try {
          refuseUnaffordable(candidates, estimate);
        } catch (error) {
          // Refused for its budget, so the rate token `admit` took goes back.
          refundRate();
          throw error;
        }
      },
      observer(plan) {
        return counting ? () => undefined : meterOf().observer(plan);
      },
      finish() {
        entry.finish();
      },
    };
  }

  function selfView(auth: InferenceKeyAuth): LimitsSelfView {
    const now = clock();
    const limits = limitsOf();
    const settings = limits.settings;
    // A model's budget binds only a request naming that model, so the key is
    // shown those on models it may name, each with the model's id.
    const models = modelBudgetsReaching(limits, auth.limitSubject)
      .filter((budget) => modelLayersAdmit(auth.modelLayers, budget.publicModelId) && !modelDenied(auth.deniedModels, budget.publicModelId))
      .map((budget) => ({ ...evaluateBudget(budget, ledger, now), publicModelId: budget.publicModelId }));
    const listed: readonly (EvaluatedBudget & { readonly publicModelId?: string })[] = [...evaluate(auth), ...models];
    const budgets = listed.map((budget) => {
      const disclosed = budgetDisclosed(budget, auth.limitSubject, settings);
      return {
        scope: budget.scope.kind,
        ...(budget.publicModelId === undefined ? {} : { model: budget.publicModelId }),
        window: budget.window,
        applies_via: budget.appliesVia,
        resets_at: budget.resetsAt === null ? null : new Date(budget.resetsAt).toISOString(),
        exhausted: budget.exhausted,
        ...(disclosed ? { limit_usd: formatUsd(budget.limitNanoUsd), spent_usd: formatUsd(budget.spentNanoUsd), remaining_usd: formatUsd(budget.remainingNanoUsd) } : {}),
      };
    });
    const rates = rateLimiter.peek(auth.rateLimits, clock()).map((bucket) => ({
      scope: bucket.scope.kind,
      requests_per_minute: bucket.limit,
      remaining: bucket.remaining,
      reset_ms: bucket.resetMs,
    }));
    return { object: 'limits', key_id: auth.keyId, budgets, rate_limits: rates };
  }

  return {
    admit,
    selfView,
    priceSnapshot,
    pricerFor,
    estimateInputTokens(bodyBytes) {
      return Number.isFinite(bodyBytes) && bodyBytes > 0 ? Math.ceil(bodyBytes) : 0;
    },
    evaluate,
    inFlight: () => open.size,
    start() {
      if (sweep !== undefined) return;
      sweep = setInterval(() => {
        const cutoff = clock() - ADMISSION_LEAK_MS;
        for (const admission of [...open]) {
          if (admission.admittedAt > cutoff) continue;
          warn('[tokedex] an admitted request was never finished by the gateway; it is charged as cancelled and its in-flight slot released');
          admission.finish();
        }
      }, 60_000);
      sweep.unref?.();
    },
    stop() {
      if (sweep !== undefined) clearInterval(sweep);
      sweep = undefined;
    },
  };
}
