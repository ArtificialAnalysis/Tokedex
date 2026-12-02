// The reference spend-alert store: everything in memory, every method's
// critical section its synchronous body, so a crossing, a claim and a
// completion are each atomic and concurrent callers are serialised. It
// carries the semantics the conformance suite holds the embedded SQLite store
// and the Postgres adapter to, and it is what gateway tests compose when they
// need an alert store without a file.
//
// Values are copied through JSON on the way in and out, as a database would,
// so a caller mutating what it passed or got back never changes stored state.

import {
  SpendAlertStoreUnavailableError,
  type ClaimedSpendAlertDelivery,
  type SpendAlert,
  type SpendAlertGiveUp,
  type SpendAlertClaimRequest,
  type SpendAlertDelivery,
  type SpendAlertMark,
  type SpendAlertStore,
} from './spend-alerts.js';
import {
  afterSpendAlertCursor,
  assertSpendAlertClaimRequest,
  assertSpendAlertCompletion,
  assertSpendAlertDeliveryQuery,
  assertSpendAlertDraft,
  assertSpendAlertGetQuery,
  assertSpendAlertListQuery,
  assertSpendAlertMarkRead,
  assertSpendAlertPruneRequest,
  assertSpendAlertWindowStarts,
  compareSpendAlertMarks,
  compareSpendAlertPageRows,
  completeSpendAlertDelivery,
  decodeSpendAlertCursor,
  encodeSpendAlertCursor,
  pendingSpendAlertDelivery,
  planSpendAlertCrossing,
  readerSpendAlert,
  spendAlertChannelRoom,
  spendAlertDeliveriesAt,
  spendAlertGiveUps,
  spendAlertMatchesPrefilter,
  spendAlertOf,
  spendAlertSeen,
} from './spend-alert-rows.js';
import { spendWindowEnd } from './spend-support.js';

export interface InMemorySpendAlertStoreOptions {
  /** The store clock, epoch ms: every stored time, lease and age. */
  readonly now?: () => number;
  readonly location?: string;
}

interface StoredMark extends SpendAlertMark {
  readonly windowEnd: number | null;
  readonly createdAt: number;
}

interface StoredDelivery {
  row: SpendAlertDelivery;
  claim: { readonly owner: string; readonly token: string } | null;
}

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function groupKey(budgetId: string, scope: SpendAlertMark['scope'], windowStart: number): string {
  return `${budgetId}\u0000${scope.kind}\u0000${scope.id}\u0000${windowStart}`;
}

function byDeliveryPage(left: SpendAlertDelivery, right: SpendAlertDelivery): number {
  return compareSpendAlertPageRows({ createdAt: left.createdAt, id: left.deliveryId }, { createdAt: right.createdAt, id: right.deliveryId });
}

/** The error the give-up sweep ends a row with: a send cut off at its last attempt or past the age, or a row waiting past the age. */
function givenUp(delivery: SpendAlertDelivery, at: number, giveUpAfterMs: number): 'interrupted' | 'expired' | undefined {
  const aged = delivery.createdAt <= at - giveUpAfterMs;
  if (delivery.status === 'pending') return aged ? 'expired' : undefined;
  if (delivery.status !== 'sending' || delivery.nextAttemptAt > at) return undefined;
  return aged || delivery.attempts >= delivery.maxAttempts ? 'interrupted' : undefined;
}

/** Due, of a kind this claimer sends, with an attempt left and inside the give-up age; an expired lease is due again. */
function claimable(delivery: SpendAlertDelivery, at: number, request: SpendAlertClaimRequest): boolean {
  return (delivery.status === 'pending' || delivery.status === 'sending') && delivery.nextAttemptAt <= at
    && request.kinds.includes(delivery.channelKind) && delivery.attempts < delivery.maxAttempts
    && delivery.createdAt > at - request.giveUpAfterMs;
}

export function createInMemorySpendAlertStore(options: InMemorySpendAlertStoreOptions = {}): SpendAlertStore {
  const now = options.now ?? Date.now;
  const location = options.location ?? 'memory://spend-alerts';
  const installedAt = now();
  const marks = new Map<string, Map<number, StoredMark>>();
  const alerts = new Map<string, SpendAlert>();
  const deliveries = new Map<string, StoredDelivery>();
  /** alertId → readerId → readAt */
  const reads = new Map<string, Map<string, number>>();
  let closed = false;

  function open(): void {
    if (closed) throw new SpendAlertStoreUnavailableError('spend alert store is closed');
  }

  function removeAlert(alertId: string): void {
    alerts.delete(alertId);
    reads.delete(alertId);
    for (const [deliveryId, delivery] of deliveries) if (delivery.row.alertId === alertId) deliveries.delete(deliveryId);
  }

  return {
    location,
    async recordCrossing(draft) {
      open();
      assertSpendAlertDraft(draft);
      const at = now();
      const key = groupKey(draft.budgetId, draft.scope, draft.windowStart);
      const group = marks.get(key) ?? new Map<number, StoredMark>();
      const plan = planSpendAlertCrossing(draft, [...group.values()]);
      let alert: SpendAlert | undefined;
      let rows: readonly SpendAlertDelivery[] = [];
      if (plan.crossed.length > 0) {
        alert = spendAlertOf(draft, { crossed: plan.crossed, createdAt: at });
        rows = spendAlertDeliveriesAt(draft, alert.threshold).map((delivery) => pendingSpendAlertDelivery(alert!, delivery));
        // A taken id refuses the whole crossing, marks included, as a
        // database's primary key rolls its transaction back.
        if (alerts.has(alert.alertId) || rows.some((row) => deliveries.has(row.deliveryId))) throw new TypeError('alertId or a deliveryId is already recorded');
      }
      const windowEnd = spendWindowEnd(draft.window, draft.windowStart);
      const spentNanoUsd = spendAlertSeen(draft);
      for (const fresher of plan.fresh) group.set(fresher, { budgetId: draft.budgetId, scope: { kind: draft.scope.kind, id: draft.scope.id }, windowStart: draft.windowStart, threshold: fresher, spentNanoUsd: plan.freshNanoUsd, windowEnd, createdAt: at });
      for (const renewed of plan.renewed) {
        const mark = group.get(renewed)!;
        group.set(renewed, { ...mark, spentNanoUsd: Math.max(mark.spentNanoUsd, spentNanoUsd) });
      }
      marks.set(key, group);
      if (alert !== undefined) {
        alerts.set(alert.alertId, copy(alert));
        for (const row of rows) deliveries.set(row.deliveryId, { row: copy(row), claim: null });
      }
      const marked = [...group.keys()].sort((left, right) => left - right);
      return alert === undefined ? { marked, seenNanoUsd: plan.seenNanoUsd } : { alert: copy(alert), marked, seenNanoUsd: plan.seenNanoUsd };
    },
    async marks(windowStarts) {
      open();
      assertSpendAlertWindowStarts(windowStarts);
      const wanted = new Set(windowStarts);
      const found: SpendAlertMark[] = [];
      for (const group of marks.values()) {
        for (const mark of group.values()) {
          if (wanted.has(mark.windowStart)) found.push({ budgetId: mark.budgetId, scope: copy(mark.scope), windowStart: mark.windowStart, threshold: mark.threshold, spentNanoUsd: mark.spentNanoUsd });
        }
      }
      return found.sort(compareSpendAlertMarks);
    },
    async listAlerts(query) {
      open();
      assertSpendAlertListQuery(query);
      const at = now();
      const after = query.cursor === undefined ? undefined : decodeSpendAlertCursor(query.cursor);
      const rows = [...alerts.values()]
        .map((alert) => readerSpendAlert(alert, reads.get(alert.alertId)?.get(query.readerId) ?? null, at, query.unreadHorizonMs))
        .filter((alert) => spendAlertMatchesPrefilter(alert, query.prefilter)
          && (query.unreadOnly !== true || alert.unread)
          && (after === undefined || afterSpendAlertCursor(alert.createdAt, alert.alertId, after)))
        .sort((left, right) => compareSpendAlertPageRows({ createdAt: left.createdAt, id: left.alertId }, { createdAt: right.createdAt, id: right.alertId }));
      const page = rows.slice(0, query.limit).map(copy);
      if (rows.length <= query.limit) return { alerts: page };
      const last = page[page.length - 1]!;
      return { alerts: page, nextCursor: encodeSpendAlertCursor({ createdAt: last.createdAt, id: last.alertId }) };
    },
    async getAlerts(query) {
      open();
      assertSpendAlertGetQuery(query);
      const at = now();
      return [...new Set(query.alertIds)]
        .flatMap((alertId) => {
          const alert = alerts.get(alertId);
          return alert === undefined ? [] : [readerSpendAlert(alert, reads.get(alertId)?.get(query.readerId) ?? null, at, query.unreadHorizonMs)];
        })
        .sort((left, right) => compareSpendAlertPageRows({ createdAt: left.createdAt, id: left.alertId }, { createdAt: right.createdAt, id: right.alertId }))
        .map(copy);
    },
    async markRead(readerId, alertIds) {
      open();
      assertSpendAlertMarkRead(readerId, alertIds);
      const at = now();
      let marked = 0;
      for (const alertId of new Set(alertIds)) {
        if (!alerts.has(alertId)) continue;
        const readers = reads.get(alertId) ?? new Map<string, number>();
        if (readers.has(readerId)) continue;
        readers.set(readerId, at);
        reads.set(alertId, readers);
        marked += 1;
      }
      return marked;
    },
    async claimDeliveries(request) {
      open();
      assertSpendAlertClaimRequest(request);
      const at = now();
      const ended: Pick<SpendAlertGiveUp, 'channelId' | 'channelKind' | 'error'>[] = [];
      for (const delivery of deliveries.values()) {
        const error = givenUp(delivery.row, at, request.giveUpAfterMs);
        if (error === undefined) continue;
        delivery.row = { ...delivery.row, status: 'failed', lastError: error, updatedAt: at, finishedAt: at };
        delivery.claim = null;
        ended.push({ channelId: delivery.row.channelId, channelKind: delivery.row.channelKind, error });
      }
      const due = [...deliveries.values()]
        .filter((delivery) => claimable(delivery.row, at, request))
        .sort((left, right) => left.row.nextAttemptAt - right.row.nextAttemptAt || (left.row.deliveryId < right.row.deliveryId ? -1 : 1));
      const perChannel = new Map<string, number>();
      const claimed: ClaimedSpendAlertDelivery[] = [];
      for (const delivery of due) {
        if (claimed.length === request.limit) break;
        const taken = perChannel.get(delivery.row.channelId) ?? 0;
        if (taken >= spendAlertChannelRoom(request, delivery.row.channelId)) continue;
        perChannel.set(delivery.row.channelId, taken + 1);
        const token = globalThis.crypto.randomUUID();
        delivery.row = { ...delivery.row, status: 'sending', attempts: delivery.row.attempts + 1, updatedAt: at, nextAttemptAt: at + request.leaseMs };
        delivery.claim = { owner: request.owner, token };
        claimed.push({ delivery: copy(delivery.row), alert: copy(alerts.get(delivery.row.alertId)!), token });
      }
      return { claimed, gaveUp: spendAlertGiveUps(ended) };
    },
    async completeDelivery(claim, outcome) {
      open();
      assertSpendAlertCompletion(claim, outcome);
      const delivery = deliveries.get(claim.deliveryId);
      if (delivery === undefined || delivery.row.status !== 'sending' || delivery.claim?.token !== claim.token) return false;
      delivery.row = completeSpendAlertDelivery(delivery.row, outcome, now());
      delivery.claim = null;
      return true;
    },
    async listDeliveries(query) {
      open();
      assertSpendAlertDeliveryQuery(query);
      const after = query.cursor === undefined ? undefined : decodeSpendAlertCursor(query.cursor);
      const rows = [...deliveries.values()]
        .map((delivery) => delivery.row)
        .filter((row) => (query.alertId === undefined || row.alertId === query.alertId)
          && (query.channelId === undefined || row.channelId === query.channelId)
          && (after === undefined || afterSpendAlertCursor(row.createdAt, row.deliveryId, after)))
        .sort(byDeliveryPage);
      const page = rows.slice(0, query.limit).map(copy);
      if (rows.length <= query.limit) return { deliveries: page };
      const last = page[page.length - 1]!;
      return { deliveries: page, nextCursor: encodeSpendAlertCursor({ createdAt: last.createdAt, id: last.deliveryId }) };
    },
    async meta() {
      open();
      return { installedAt };
    },
    async prune(request) {
      open();
      assertSpendAlertPruneRequest(request);
      const live = new Set(request.liveBudgetIds);
      const oldAlerts = [...alerts.values()]
        .filter((alert) => alert.createdAt < request.alertsCreatedBefore)
        .sort((left, right) => left.createdAt - right.createdAt)
        .slice(0, request.limit);
      for (const alert of oldAlerts) removeAlert(alert.alertId);
      const all = [...marks.values()].flatMap((group) => [...group.values()]);
      const ended = all.filter((mark) => mark.windowEnd !== null && mark.windowEnd < request.marksWindowEndedBefore).slice(0, request.limit);
      const orphaned = all.filter((mark) => mark.windowEnd === null && !live.has(mark.budgetId) && mark.createdAt < request.orphanedMarksCreatedBefore).slice(0, request.limit);
      for (const mark of [...ended, ...orphaned]) {
        const key = groupKey(mark.budgetId, mark.scope, mark.windowStart);
        const group = marks.get(key);
        group?.delete(mark.threshold);
        if (group?.size === 0) marks.delete(key);
      }
      return oldAlerts.length + ended.length + orphaned.length;
    },
    async close() {
      closed = true;
    },
  };
}
