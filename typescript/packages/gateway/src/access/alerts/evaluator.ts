// Raising spend alerts: which budgets have crossed which of their thresholds,
// recorded once each.
//
// Every replica evaluates, on its own timer, and nothing here runs on the
// request path. A live pass reads this replica's ledger, the in-memory view
// the budget gate admits by, so an alert says what the gate would: every
// budget with thresholds, on the counter it reads (its own, or for a default,
// each key it binds by the gate's rule: every key the access model knows,
// playground keys included, never a playground pool, which no default
// binds). It is
// skipped while the ledger cannot vouch for its counters.
//
// The ledger forgets a window once it ends, and spend keeps landing in one for
// a while after (a stream admitted at 23:59 settles at 00:30, in the day it
// was admitted), so for about an hour past each day, week and month boundary
// a settle-up pass reads the window that just ended from the spend store: the
// counters that moved since it last looked, and once more, in its last ten
// minutes, the whole window, for a write stamped before an earlier read
// whose commit came after it. It judges only budgets whose
// definition has not changed since the boundary, so a budget created or
// lowered since is never held to spend it did not govern, and never a window
// that ended before the alert store existed, so an upgrade raises nothing
// about the past.
//
// Every crossing goes to `SpendAlertStore.recordCrossing`, whose marks are the
// authority: a threshold is recorded once per budget, scope and window
// however many replicas see it, and alerts again only for spend past what the
// group was told of, as a raised limit's thresholds are; the replica's cache
// of what is marked, and the spend it was marked at, only saves asking again. The cache loads the current windows' marks at each
// boundary, and every lifetime mark once per process, since a lifetime window
// never rolls over; a group the cache cannot vouch for until then waits behind
// the rest, so a restart re-confirming old lifetime groups never holds up a
// new crossing. Otherwise groups are recorded highest threshold first and,
// within a threshold, in an order of this replica's own, so replicas spread
// over them rather than queueing on one. A pass records at most 500 groups and
// 2,000 deliveries, yielding to the event loop between them; the rest wait for
// the next. A store that cannot be reached ends the pass; a group that waits
// too long on another replica's lock is skipped, and the next pass tries it
// after the rest, so a few groups held for long never use up a pass's
// failures before the others are reached; one the store refuses as malformed
// is set aside until its window ends.

import {
  SpendAlertStoreUnavailableError,
  spendAlertAmountUnseen,
  spendWindowStart,
  type SpendAlertDraft,
  type SpendAlertStore,
  type SpendAlertSubject,
  type SpendScope,
  type SpendStore,
  type SpendWindow,
} from '@tokedex/ports';
import { describeError, newEntityId, type BudgetDefinition } from '../contract/index.js';
import type { AccessModel } from '../snapshot-builder.js';
import type { AccessService } from '../service.js';
import { budgetResource } from '../workspaces/index.js';
import { applicableOn, crossedThresholds, targetScope } from '../../limits/budget-evaluation.js';
import { defaultBinds } from '../../limits/budget-resolution.js';
import { ADMISSION_LEAK_MS, evaluateBudget } from '../../limits/gate.js';
import { changedSinceCursor, type SpendLedger } from '../../limits/ledger.js';
import type { DefaultBudgetRule } from '../../limits/snapshot.js';
import { deliveryDrafts } from './fan-out.js';
import { ALERT_NAME_MAX, displayName } from './payload.js';

/** Most crossings one pass records. */
export const MAX_GROUPS_PER_PASS = 500;
/** Most deliveries one pass's crossings carry. */
export const MAX_DELIVERIES_PER_PASS = 2_000;
/**
 * How long after a boundary the window that ended is still read: past the
 * hour an admitted request may run, with ten minutes for its settlement to be
 * flushed and the store read.
 */
export const SETTLE_UP_MS = ADMISSION_LEAK_MS + 10 * 60_000;

const DAY_MS = 86_400_000;
/** Windows a settle-up pass reads. A lifetime window never ends. */
const SETTLED_WINDOWS: readonly Exclude<SpendWindow, 'total'>[] = ['day', 'week', 'month'];
/** A settle-up read starts this far before the boundary, for a store clock behind this replica's. */
const SETTLE_UP_SKEW_MS = 5 * 60_000;
/** Each read after the first starts this far before the last, less how long it took, as the ledger's do: a write stamped before a read can commit after it. */
const REREAD_MARGIN_MS = 5_000;
/** For this long before a window's settle-up ends, a pass reads it whole once more: a commit slower than the margin is seen then. */
const RECONCILE_LEAD_MS = 10 * 60_000;
/** Scopes judged between yields to the event loop. */
const YIELD_EVERY = 1_000;
/** Groups in a row that fail for want of a lock before a pass gives up on the rest. */
const MAX_FAILURES_IN_A_ROW = 5;

export interface SpendAlertEvaluatorOptions {
  readonly service: AccessService;
  readonly store: SpendAlertStore;
  readonly ledger: Pick<SpendLedger, 'spent' | 'health'>;
  readonly spend: Pick<SpendStore, 'changedSince'>;
  /** This replica, on every alert it raises (`detectedBy`), and the seed of its group order. */
  readonly replicaId: string;
  readonly now: () => number;
  readonly warn: (message: string) => void;
  /** Called for every alert raised: the dispatcher is told there is something to send. */
  readonly onAlert?: () => void;
}

export interface SpendAlertPassResult {
  /** Crossings not yet known to be recorded. */
  readonly candidates: number;
  /** Alerts the pass raised. */
  readonly alerts: number;
  /** False when a cap, a fault or a shutdown left crossings for the next pass. */
  readonly complete: boolean;
  readonly skipped?: 'ledger_failed';
}

export interface SpendAlertEvaluator {
  /** One live pass over the current windows. */
  evaluate(): Promise<SpendAlertPassResult>;
  /** One settle-up pass over the windows that ended within the last `SETTLE_UP_MS`. */
  settleUp(): Promise<SpendAlertPassResult>;
  /** Whether a pass is running now. */
  busy(): boolean;
  /** Ends the pass in flight at its next group; resolves when it has, or after `waitMs`. */
  close(waitMs: number): Promise<void>;
}

/** A budget past one of its thresholds on one counter, in one window. */
interface Candidate {
  readonly key: string;
  readonly budget: BudgetDefinition;
  readonly scope: SpendScope;
  readonly windowStart: number;
  readonly windowEnd: number | null;
  readonly spentNanoUsd: number;
  readonly exhausted: boolean;
  readonly crossed: readonly number[];
  readonly top: number;
  readonly spread: number;
}

interface Marked {
  readonly budgetId: string;
  readonly windowStart: number;
  readonly thresholds: Set<number>;
  /** The most spend the group's marks were made or alerted at: a threshold of a raised limit alerts once spend passes it. */
  seen: number;
}

/** What one pass may still record. */
interface Allowance {
  groups: number;
  deliveries: number;
}

function groupKey(budgetId: string, scope: SpendScope, windowStart: number): string {
  return `${budgetId}\u0000${scope.kind}\u0000${scope.id}\u0000${windowStart}`;
}

/** FNV-1a: a cheap, stable order of this replica's own for the groups of one threshold. */
function spreadOf(replicaId: string, key: string): number {
  let hash = 0x811c9dc5;
  const text = `${replicaId}\u0000${key}`;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/** Until when a group set aside stays so: past its window's settle-up, since an ended window is still read for that long. */
function setAsideUntil(candidate: Candidate, now: number): number {
  return Math.max(candidate.windowEnd ?? now + DAY_MS, now) + SETTLE_UP_MS;
}

function yieldToLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** A name as an alert keeps it: displayable, capped, and nothing a store refuses (a lone surrogate). */
function storedName(raw: string | undefined): string | null {
  return raw === undefined ? null : displayName(raw.replace(/\p{Cs}/gu, ''), ALERT_NAME_MAX);
}

/** Every key the model knows: stored ones, revoked included, whose last spend may still land. */
function knownKeyIds(model: AccessModel): ReadonlySet<string> {
  return new Set(model.records.keys());
}

/** A key's container as the gate binds defaults by it. */
function keyContainer(model: AccessModel, keyId: string): string | undefined {
  return model.records.get(keyId)?.owner.workspaceId ?? undefined;
}

/** Whether a default binds a key the model knows, as the gate decides it. */
function bindsKey(model: AccessModel, rule: DefaultBudgetRule, keyId: string): boolean {
  return defaultBinds(model.snapshot.limits, rule, { kind: 'key', id: keyId }, keyContainer(model, keyId));
}

/** Who and what the alert is about, kept with it (`SpendAlertSubject`). */
export function alertSubject(budget: BudgetDefinition, scope: SpendScope, model: AccessModel): SpendAlertSubject {
  // A key's container and holder as its access record has them; a config
  // virtual key has none, so only install-wide readers see its alerts.
  const record = scope.kind === 'key' ? model.records.get(scope.id) : undefined;
  // A person's budget is about that person, and a model's about that model,
  // in its workspace or across the organisation.
  const person = budget.target.kind === 'user' ? budget.target : undefined;
  const within = budget.target.kind === 'user' || budget.target.kind === 'model' ? budget.target.within?.id ?? null : undefined;
  const workspaceId = scope.kind === 'workspace' ? scope.id : within !== undefined ? within : record?.owner.workspaceId ?? null;
  const workspace = workspaceId === null ? undefined : model.snapshot.workspaces.workspaces.get(workspaceId);
  return {
    target: budget.target as unknown as SpendAlertSubject['target'],
    appliesVia: budget.target.kind === 'each' ? 'default' : 'explicit',
    workspaceId,
    budgetWorkspaceId: budgetResource(budget.target).workspaceId ?? null,
    keyOwnerUserId: person?.id ?? record?.owner.userId ?? null,
    names: {
      workspace: storedName(workspace?.name),
      key: storedName(record?.name),
      ...(person === undefined ? {} : { person: storedName(model.identity.users.get(person.id)?.displayName) }),
    },
  };
}

function ascending(values: readonly number[]): readonly number[] {
  return [...new Set(values)].sort((left, right) => left - right);
}

export function createSpendAlertEvaluator(options: SpendAlertEvaluatorOptions): SpendAlertEvaluator {
  const { service, store, ledger, replicaId, warn } = options;
  const clock = options.now;
  /** What this replica knows is marked, by group: a hint, never the authority. */
  const marked = new Map<string, Marked>();
  /** Groups the store refused as malformed, until when they are left alone. */
  const quarantined = new Map<string, number>();
  /** Groups that last waited too long on another replica's lock: when, and until when that is remembered (`setAsideUntil`). */
  const held = new Map<string, { readonly at: number; readonly until: number }>();
  /** Which current windows the cache was last loaded for. */
  let warmedFor: string | undefined;
  /** Whether every lifetime mark is in the cache: loaded once, then learnt group by group. */
  let lifetimeLoaded = false;
  /** Where each settle-up read resumes, for the window that ended last, and whether its last whole read is done. */
  const settling = new Map<SpendWindow, { readonly windowStart: number; cursor: number; reconciled: boolean }>();
  let installedAt: number | undefined;
  /** Conditions warned about once, until they clear. */
  const raised = new Set<string>();
  let chain: Promise<unknown> = Promise.resolve();
  let running = 0;
  let closed = false;

  function warnOnce(key: string, message: string): void {
    if (raised.has(key)) return;
    raised.add(key);
    warn(message);
  }

  function cleared(key: string, message?: string): void {
    if (raised.delete(key) && message !== undefined) warn(message);
  }

  /** Runs passes one after another: they share the cache, and two at once would record the same groups twice. */
  function serial<T>(work: () => Promise<T>): Promise<T> {
    const next = chain.then(async () => {
      running += 1;
      try {
        return await work();
      } finally {
        running -= 1;
      }
    });
    chain = next.catch(() => undefined);
    return next;
  }

  function remember(key: string, budgetId: string, windowStart: number, thresholds: readonly number[], seen: number): void {
    const held = marked.get(key);
    if (held === undefined) {
      marked.set(key, { budgetId, windowStart, thresholds: new Set(thresholds), seen });
      return;
    }
    for (const threshold of thresholds) held.thresholds.add(threshold);
    held.seen = Math.max(held.seen, seen);
  }

  /**
   * At a boundary (and first): forget what is marked in windows no pass reads
   * any more and for budgets that are gone, then load the marks of the
   * current windows, so a restart does not ask the store again about every
   * group already past a threshold. The first load also takes the windows
   * that just ended, which a settle-up pass may still read; later ones have
   * them already, learnt while those windows ran. Lifetime marks are loaded
   * with the first, and never again: after that the cache learns them as
   * crossings are recorded, and keeps them while their budget lives.
   */
  async function warm(model: AccessModel, now: number): Promise<void> {
    const starts = SETTLED_WINDOWS.map((window) => spendWindowStart(window, now));
    const signature = starts.join(',');
    if (signature === warmedFor && lifetimeLoaded) return;
    const previous = SETTLED_WINDOWS.map((window, index) => spendWindowStart(window, starts[index]! - 1));
    const kept = new Set([0, ...starts, ...previous]);
    const budgets = new Set<string>(model.limitsRecords.budgets.map((budget) => budget.budgetId));
    for (const [key, entry] of marked) if (!kept.has(entry.windowStart) || !budgets.has(entry.budgetId)) marked.delete(key);
    for (const [key, until] of quarantined) if (until <= now) quarantined.delete(key);
    for (const [key, entry] of held) if (entry.until <= now) held.delete(key);
    try {
      const current = warmedFor === undefined ? [...starts, ...previous] : starts;
      const windowStarts = [...(signature === warmedFor ? [] : new Set(current)), ...(lifetimeLoaded ? [] : [0])];
      for (const mark of await store.marks(windowStarts)) {
        remember(groupKey(mark.budgetId, mark.scope, mark.windowStart), mark.budgetId, mark.windowStart, [mark.threshold], mark.spentNanoUsd);
      }
      warmedFor = signature;
      lifetimeLoaded = true;
    } catch (error) {
      // Only a hint: the pass asks the store group by group instead, and the next pass loads it again.
      warnOnce('marks', `[tokedex] spend alerts: what is already marked could not be read, so each crossing is checked with the store: ${describeError(error)}`);
    }
  }

  function candidateOf(budget: BudgetDefinition, scope: SpendScope, evaluated: { readonly windowStart: number; readonly resetsAt: number | null; readonly spentNanoUsd: number; readonly exhausted: boolean }, now: number): Candidate | undefined {
    const crossed = ascending(crossedThresholds(evaluated.spentNanoUsd, budget.limitNanoUsd, budget.alertThresholds, evaluated.exhausted));
    if (crossed.length === 0) return undefined;
    const key = groupKey(budget.budgetId, scope, evaluated.windowStart);
    const known = marked.get(key);
    const top = crossed[crossed.length - 1]!;
    if (known !== undefined && crossed.every((threshold) => known.thresholds.has(threshold)) && !spendAlertAmountUnseen(top, budget.limitNanoUsd, known.seen)) return undefined;
    const until = quarantined.get(key);
    if (until !== undefined && until > now) return undefined;
    return {
      key,
      budget,
      scope,
      windowStart: evaluated.windowStart,
      windowEnd: evaluated.resetsAt,
      spentNanoUsd: evaluated.spentNanoUsd,
      exhausted: evaluated.exhausted,
      crossed,
      top,
      spread: spreadOf(replicaId, key),
    };
  }

  function draftOf(candidate: Candidate, model: AccessModel, now: number): SpendAlertDraft {
    const { budget, scope } = candidate;
    const subject = alertSubject(budget, scope, model);
    return {
      alertId: newEntityId('alr', now),
      budgetId: budget.budgetId,
      window: budget.window,
      windowStart: candidate.windowStart,
      scope: { kind: scope.kind, id: scope.id },
      thresholds: candidate.crossed,
      budgetThresholds: ascending(budget.alertThresholds),
      spentNanoUsd: candidate.spentNanoUsd,
      limitNanoUsd: budget.limitNanoUsd,
      exhausted: candidate.exhausted,
      observedAt: now,
      detectedBy: replicaId,
      subject,
      deliveries: deliveryDrafts({ alert: { scope, subject }, channels: model.limitsRecords.alertChannels, model, now, newId: () => newEntityId('dlv', now) }),
    };
  }

  /** Records crossings in pass order until the allowance or the store gives out; true when every one was settled. */
  async function record(candidates: Candidate[], model: AccessModel, now: number, allowance: Allowance): Promise<{ readonly alerts: number; readonly complete: boolean }> {
    // Behind the rest: a lifetime group the cache has not heard of before the
    // lifetime marks are loaded, most likely one already marked; and last, a
    // group held when last tried, the one held longest ago first.
    const tier = (candidate: Candidate): number => (held.has(candidate.key) ? 2 : !lifetimeLoaded && candidate.windowStart === 0 && !marked.has(candidate.key) ? 1 : 0);
    const heldAt = (candidate: Candidate): number => held.get(candidate.key)?.at ?? 0;
    candidates.sort((left, right) => tier(left) - tier(right) || heldAt(left) - heldAt(right) || right.top - left.top || left.spread - right.spread);
    let alerts = 0;
    let failures = 0;
    let complete = true;
    for (const candidate of candidates) {
      if (closed || allowance.groups === 0) {
        complete = false;
        break;
      }
      const draft = draftOf(candidate, model, now);
      if (draft.deliveries.length > allowance.deliveries && allowance.groups < MAX_GROUPS_PER_PASS) {
        complete = false;
        break;
      }
      allowance.groups -= 1;
      allowance.deliveries = Math.max(0, allowance.deliveries - draft.deliveries.length);
      try {
        const result = await store.recordCrossing(draft);
        remember(candidate.key, candidate.budget.budgetId, candidate.windowStart, result.marked, result.seenNanoUsd);
        held.delete(candidate.key);
        failures = 0;
        if (result.alert !== undefined) {
          alerts += 1;
          options.onAlert?.();
        }
      } catch (error) {
        complete = false;
        if (error instanceof SpendAlertStoreUnavailableError) {
          warnOnce('store', `[tokedex] spend alerts: the alert store could not be written, so crossings wait for the next pass: ${describeError(error)}`);
          break;
        }
        if (error instanceof TypeError) {
          // The same draft would be refused every pass: set aside until its window ends.
          quarantined.set(candidate.key, setAsideUntil(candidate, now));
          warn(`[tokedex] spend alerts: a crossing of budget ${candidate.budget.budgetId} was refused by the alert store (${error.message}); it is not raised again until its window ends`);
          continue;
        }
        // Most likely another replica holds the group's lock: it is recording the same crossing.
        warnOnce('skipped', `[tokedex] spend alerts: a crossing could not be recorded and waits for the next pass: ${describeError(error)}`);
        held.set(candidate.key, { at: now, until: setAsideUntil(candidate, now) });
        failures += 1;
        if (failures >= MAX_FAILURES_IN_A_ROW) break;
        continue;
      }
      await yieldToLoop();
    }
    if (complete) {
      cleared('store', '[tokedex] spend alerts: the alert store is being written again');
      cleared('skipped');
    }
    return { alerts, complete };
  }

  /** The scopes a budget is read on now: its own counter, or each key a default binds. */
  function* boundScopes(budget: BudgetDefinition, model: AccessModel, keys: () => ReadonlySet<string>): Iterable<SpendScope> {
    if (budget.target.kind !== 'each') {
      yield targetScope(budget.target)!;
      return;
    }
    const rule = model.snapshot.limits.defaults.find((candidate) => candidate.budgetId === budget.budgetId);
    if (rule === undefined) return;
    // Only keys the model knows: a playground pool is a key-kind counter no default binds.
    for (const id of keys()) {
      if (bindsKey(model, rule, id)) yield { kind: 'key', id };
    }
  }

  async function evaluate(): Promise<SpendAlertPassResult> {
    const now = clock();
    if (ledger.health().state === 'failed') {
      warnOnce('ledger', '[tokedex] spend alerts: the spend ledger cannot vouch for its counters, so budgets are not evaluated until it recovers');
      return { candidates: 0, alerts: 0, complete: false, skipped: 'ledger_failed' };
    }
    cleared('ledger', '[tokedex] spend alerts: the spend ledger recovered; budgets are evaluated again');
    const model = service.model();
    await warm(model, now);
    let keys: ReadonlySet<string> | undefined;
    const knownKeys = (): ReadonlySet<string> => (keys ??= knownKeyIds(model));
    const candidates: Candidate[] = [];
    let judged = 0;
    for (const budget of model.limitsRecords.budgets) {
      if (budget.alertThresholds.length === 0) continue;
      for (const scope of boundScopes(budget, model, knownKeys)) {
        judged += 1;
        if (judged % YIELD_EVERY === 0) await yieldToLoop();
        const candidate = candidateOf(budget, scope, evaluateBudget(applicableOn(budget, scope), ledger, now), now);
        if (candidate !== undefined) candidates.push(candidate);
      }
    }
    const result = await record(candidates, model, now, { groups: MAX_GROUPS_PER_PASS, deliveries: MAX_DELIVERIES_PER_PASS });
    return { candidates: candidates.length, ...result };
  }

  async function storeInstalledAt(): Promise<number> {
    installedAt ??= (await store.meta()).installedAt;
    return installedAt;
  }

  async function settleUp(): Promise<SpendAlertPassResult> {
    const now = clock();
    const ended = SETTLED_WINDOWS.map((window) => {
      const end = spendWindowStart(window, now);
      return { window, start: spendWindowStart(window, end - 1), end };
    }).filter((entry) => now < entry.end + SETTLE_UP_MS);
    for (const window of [...settling.keys()]) if (!ended.some((entry) => entry.window === window)) settling.delete(window);
    if (ended.length === 0) return { candidates: 0, alerts: 0, complete: true };
    let since: number;
    try {
      since = await storeInstalledAt();
    } catch (error) {
      warnOnce('store', `[tokedex] spend alerts: the alert store could not be read, so ended windows are settled later: ${describeError(error)}`);
      return { candidates: 0, alerts: 0, complete: false };
    }
    const model = service.model();
    const allowance: Allowance = { groups: MAX_GROUPS_PER_PASS, deliveries: MAX_DELIVERIES_PER_PASS };
    let keys: ReadonlySet<string> | undefined;
    const knownKeys = (): ReadonlySet<string> => (keys ??= knownKeyIds(model));
    let candidateCount = 0;
    let alerts = 0;
    let complete = true;
    for (const { window, start, end } of ended) {
      if (closed) return { candidates: candidateCount, alerts, complete: false };
      // A window that ended before the alert store existed was never this store's to judge.
      if (end <= since) continue;
      // Only a budget whose definition is the one that governed the window when it ended.
      const budgets = model.limitsRecords.budgets.filter((budget) => budget.window === window && budget.alertThresholds.length > 0 && budget.createdAt < end && budget.updatedAt < end);
      if (budgets.length === 0) continue;
      let state = settling.get(window);
      if (state === undefined || state.windowStart !== start) {
        state = { windowStart: start, cursor: start - SETTLE_UP_SKEW_MS, reconciled: false };
        settling.set(window, state);
      }
      const reconciling = !state.reconciled && now >= end + SETTLE_UP_MS - RECONCILE_LEAD_MS;
      const startedAt = clock();
      let read;
      try {
        read = await options.spend.changedSince(reconciling ? start - SETTLE_UP_SKEW_MS : state.cursor, [{ window, windowStart: start }]);
      } catch (error) {
        warnOnce('spend', `[tokedex] spend alerts: the spend store could not be read, so the ${window} that ended is settled later: ${describeError(error)}`);
        complete = false;
        continue;
      }
      cleared('spend');
      const explicit = new Map<string, BudgetDefinition[]>();
      const defaults: { readonly budget: BudgetDefinition; readonly rule: DefaultBudgetRule }[] = [];
      for (const budget of budgets) {
        const own = targetScope(budget.target);
        if (own !== undefined) {
          const scopeKey = `${own.kind}\u0000${own.id}`;
          explicit.set(scopeKey, [...(explicit.get(scopeKey) ?? []), budget]);
          continue;
        }
        const rule = model.snapshot.limits.defaults.find((candidate) => candidate.budgetId === budget.budgetId);
        if (rule !== undefined) defaults.push({ budget, rule });
      }
      const candidates: Candidate[] = [];
      let judged = 0;
      for (const counter of read.counters) {
        if (counter.window !== window || counter.windowStart !== start) continue;
        judged += 1;
        if (judged % YIELD_EVERY === 0) await yieldToLoop();
        // Defaults bind only keys the model knows: a playground pool is a key-kind counter none binds.
        const keyId = counter.scope.kind === 'key' && knownKeys().has(counter.scope.id) ? counter.scope.id : undefined;
        const bound = [
          ...(explicit.get(`${counter.scope.kind}\u0000${counter.scope.id}`) ?? []),
          ...(keyId === undefined ? [] : defaults.filter((entry) => bindsKey(model, entry.rule, keyId)).map((entry) => entry.budget)),
        ];
        for (const budget of bound) {
          // The counter as the store has it, judged as the gate judged the window.
          const evaluated = evaluateBudget(applicableOn(budget, counter.scope), { spent: () => counter.spentNanoUsd }, start);
          const candidate = candidateOf(budget, counter.scope, evaluated, now);
          if (candidate !== undefined) candidates.push(candidate);
        }
      }
      candidateCount += candidates.length;
      const result = await record(candidates, model, now, allowance);
      alerts += result.alerts;
      // Read again from here only once everything it found is recorded.
      if (result.complete) {
        state.cursor = Math.max(state.cursor, changedSinceCursor(read.cursor, startedAt, clock()) - REREAD_MARGIN_MS);
        if (reconciling) state.reconciled = true;
      } else {
        complete = false;
      }
    }
    return { candidates: candidateCount, alerts, complete };
  }

  return {
    evaluate: () => serial(evaluate),
    settleUp: () => serial(settleUp),
    busy: () => running > 0,
    async close(waitMs) {
      closed = true;
      let timer: NodeJS.Timeout | undefined;
      const lapse = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
        timer.unref?.();
      });
      await Promise.race([chain, lapse]);
      clearTimeout(timer);
    },
  };
}
