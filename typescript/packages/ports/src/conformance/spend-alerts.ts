import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SpendAlertStoreUnavailableError,
  type SpendAlertClaimRequest,
  type SpendAlertDelivery,
  type SpendAlertDeliveryDraft,
  type SpendAlertDeliveryOutcome,
  type SpendAlertDraft,
  type SpendAlertGetQuery,
  type SpendAlertListQuery,
  type SpendAlertPrefilter,
  type SpendAlertStore,
  type SpendAlertSubject,
} from '../spend-alerts.js';
import { SPEND_ALERT_MARK_READ_LIMIT, encodeSpendAlertCursor, spendAlertAddressRecipient, spendAlertUserRecipient } from '../spend-alert-rows.js';
import type { SpendScope } from '../spend.js';

// The suite every spend-alert store runs: the in-memory reference, the
// embedded SQLite store and the Postgres adapter. It pins what the evaluator,
// the dispatcher and the inbox rely on: a threshold marked once per (budget,
// scope, window start) however often or concurrently it is seen; one alert
// per crossing at the highest new threshold, with exactly the deliveries its
// channels asked for, all in one write; claims that are disjoint, count the
// attempt and are fenced, and a per-channel cap that holds across them;
// give-ups that end every stale row and are reported once; prunes that never
// take a mark made after their list of live budgets; and an inbox paged
// newest first with read state per reader.
//
// A Postgres store stamps times from the database clock, which a test cannot
// set, so every case here holds on a real clock: durations are parameters
// and a lapse is a few real milliseconds. The cases that pin exact times and
// equal timestamps are registered only for a store that takes its clock from
// the suite; they are not skipped, because CI fails a run that skips.

export type SpendAlertStoreConformanceFactory =
  /** The store reads its clock from `now` (in-memory, SQLite), so the exact-time cases run too. A fresh, empty store each call. */
  | { readonly clock: 'injected'; readonly open: (now: () => number) => Promise<SpendAlertStore> }
  /** The store keeps its own clock (Postgres's database clock). A fresh, empty store each call. */
  | { readonly clock: 'store'; readonly open: () => Promise<SpendAlertStore> };

const DAY = 86_400_000;
const MONTH_START = Date.UTC(2026, 2, 1);
const DAY_START = Date.UTC(2026, 2, 11);
const OBSERVED = Date.UTC(2026, 2, 11, 15, 30);
const THRESHOLDS = [50, 75, 90, 100];
const SUPPORT: SpendScope = { kind: 'workspace', id: 'ws_support' };
const USER = spendAlertUserRecipient('usr_dana');
const ADDRESS = spendAlertAddressRecipient('ab'.repeat(32));

const SUPPORT_SUBJECT: SpendAlertSubject = {
  target: { kind: 'workspace', id: 'ws_support' },
  appliesVia: 'explicit',
  workspaceId: 'ws_support',
  budgetWorkspaceId: 'ws_support',
  keyOwnerUserId: null,
  names: { workspace: 'Support', key: null },
};

/** A crossing as the evaluator makes one; its spend, left out, is exactly its highest threshold's. */
export function conformanceCrossing(overrides: Partial<SpendAlertDraft> = {}): SpendAlertDraft {
  const thresholds = overrides.thresholds ?? [50];
  const limitNanoUsd = overrides.limitNanoUsd ?? 10_000_000_000;
  return {
    alertId: 'alr_000001',
    budgetId: 'bud_support',
    window: 'month',
    windowStart: MONTH_START,
    scope: SUPPORT,
    thresholds,
    budgetThresholds: THRESHOLDS,
    spentNanoUsd: Math.ceil((limitNanoUsd / 100) * Math.max(...thresholds)),
    limitNanoUsd,
    exhausted: false,
    observedAt: OBSERVED,
    detectedBy: 'replica-a',
    subject: SUPPORT_SUBJECT,
    deliveries: [],
    ...overrides,
  };
}

function slack(deliveryId: string, channelId = 'ach_slack', overrides: Partial<SpendAlertDeliveryDraft> = {}): SpendAlertDeliveryDraft {
  return { deliveryId, channelId, channelKind: 'slack', recipientKind: 'endpoint', recipient: 'endpoint', minThreshold: 0, maxAttempts: 10, ...overrides };
}

function email(deliveryId: string, recipient: string, channelId = 'ach_mail', overrides: Partial<SpendAlertDeliveryDraft> = {}): SpendAlertDeliveryDraft {
  const recipientKind = recipient.startsWith('user:') ? 'user' : 'address';
  return { deliveryId, channelId, channelKind: 'email', recipientKind, recipient, minThreshold: 0, maxAttempts: 10, ...overrides };
}

function claimRequest(overrides: Partial<SpendAlertClaimRequest> = {}): SpendAlertClaimRequest {
  return { owner: 'replica-a', kinds: ['email', 'slack'], limit: 50, perChannelLimit: 50, leaseMs: 60_000, giveUpAfterMs: DAY, ...overrides };
}

function inbox(readerId: string, overrides: Partial<SpendAlertListQuery> = {}): SpendAlertListQuery {
  return { readerId, unreadHorizonMs: DAY, limit: 100, ...overrides };
}

async function alertIds(store: SpendAlertStore, query: SpendAlertListQuery): Promise<string[]> {
  return (await store.listAlerts(query)).alerts.map((alert) => alert.alertId);
}

async function deliveryRow(store: SpendAlertStore, deliveryId: string): Promise<SpendAlertDelivery> {
  const row = (await store.listDeliveries({ limit: 500 })).deliveries.find((delivery) => delivery.deliveryId === deliveryId);
  assert.ok(row, `delivery ${deliveryId} exists`);
  return row;
}

async function thresholdsMarked(store: SpendAlertStore, windowStart: number, budgetId = 'bud_support'): Promise<number[]> {
  return (await store.marks([windowStart])).filter((mark) => mark.budgetId === budgetId).map((mark) => mark.threshold);
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function describeSpendAlertStoreConformance(label: string, factory: SpendAlertStoreConformanceFactory): void {
  const open = (): Promise<SpendAlertStore> => (factory.clock === 'injected' ? factory.open(() => Date.now()) : factory.open());

  async function withStore(run: (store: SpendAlertStore) => Promise<void>): Promise<void> {
    const store = await open();
    try {
      await run(store);
    } finally {
      await store.close();
    }
  }

  describe(`spend alert store conformance: ${label}`, () => {
    it('records a crossing as its marks, one alert and its deliveries, and reads each back exactly', () => withStore(async (store) => {
      assert.equal(typeof store.location, 'string');
      const draft = conformanceCrossing({
        thresholds: [50, 75],
        exhausted: true,
        subject: { ...SUPPORT_SUBJECT, target: { kind: 'workspace', id: 'ws_support', note: ['kept', 1, null] } },
        deliveries: [slack('dlv_000001'), email('dlv_000002', USER), email('dlv_000003', ADDRESS, 'ach_mail', { maxAttempts: 3 })],
      });
      const result = await store.recordCrossing(draft);
      assert.deepEqual(result.marked, [50, 75]);
      const alert = result.alert;
      assert.ok(alert);
      assert.ok(Number.isSafeInteger(alert.createdAt));
      const { thresholds: _thresholds, deliveries: _deliveries, ...observed } = draft;
      assert.deepEqual(alert, { ...observed, windowEnd: Date.UTC(2026, 3, 1), threshold: 75, crossed: [50, 75], createdAt: alert.createdAt });

      const page = await store.listAlerts(inbox('usr_dana'));
      assert.deepEqual(page, { alerts: [{ ...alert, readAt: null, unread: true }] });
      assert.deepEqual(result.seenNanoUsd, draft.limitNanoUsd, 'an exhausted crossing stands for at least its limit');
      assert.deepEqual(await store.marks([MONTH_START]), [50, 75].map((threshold) => ({ budgetId: 'bud_support', scope: SUPPORT, windowStart: MONTH_START, threshold, spentNanoUsd: draft.limitNanoUsd })));

      const { deliveries, nextCursor } = await store.listDeliveries({ alertId: alert.alertId, limit: 10 });
      assert.equal(nextCursor, undefined);
      assert.deepEqual(deliveries.map((row) => row.deliveryId), ['dlv_000003', 'dlv_000002', 'dlv_000001'], 'newest first, then by id');
      const pending = { alertId: alert.alertId, status: 'pending', attempts: 0, createdAt: alert.createdAt, updatedAt: alert.createdAt, nextAttemptAt: alert.createdAt, finishedAt: null, lastError: null, lastStatus: null };
      assert.deepEqual(deliveries[2], { ...pending, deliveryId: 'dlv_000001', channelId: 'ach_slack', channelKind: 'slack', recipientKind: 'endpoint', recipient: 'endpoint', maxAttempts: 10 });
      assert.deepEqual(deliveries[1], { ...pending, deliveryId: 'dlv_000002', channelId: 'ach_mail', channelKind: 'email', recipientKind: 'user', recipient: USER, maxAttempts: 10 });
      assert.deepEqual(deliveries[0], { ...pending, deliveryId: 'dlv_000003', channelId: 'ach_mail', channelKind: 'email', recipientKind: 'address', recipient: ADDRESS, maxAttempts: 3 });
      assert.deepEqual(await store.listDeliveries({ channelId: 'ach_mail', limit: 10 }), { deliveries: [deliveries[0], deliveries[1]] });
    }));

    it('records a person\'s budget crossing within a workspace, and reads back the person it names', () => withStore(async (store) => {
      const member: SpendScope = { kind: 'member', id: 'ws_support:usr_dana' };
      const subject: SpendAlertSubject = {
        target: { kind: 'user', id: 'usr_dana', within: { kind: 'workspace', id: 'ws_support' } },
        appliesVia: 'explicit',
        workspaceId: 'ws_support',
        budgetWorkspaceId: 'ws_support',
        keyOwnerUserId: 'usr_dana',
        names: { workspace: 'Support', key: null, person: 'Dana' },
      };
      const { alert } = await store.recordCrossing(conformanceCrossing({ budgetId: 'bud_dana', scope: member, subject }));
      assert.ok(alert);
      assert.deepEqual([alert.scope, alert.subject], [member, subject]);
      assert.deepEqual((await store.listAlerts({ ...inbox('usr_dana'), prefilter: [{ targetKinds: ['user'], keyOwnerUserIds: ['usr_dana'] }] })).alerts.map((entry) => entry.alertId), [alert.alertId]);
      assert.deepEqual(await store.marks([MONTH_START]), [{ budgetId: 'bud_dana', scope: member, windowStart: MONTH_START, threshold: 50, spentNanoUsd: 5_000_000_000 }]);
    }));

    it('records a model budget\'s crossing in a workspace and across the organisation, each under its own scope', () => withStore(async (store) => {
      const subject = (workspaceId: string | null): SpendAlertSubject => ({
        target: { kind: 'model', id: 'acme/lark-2:preview', ...(workspaceId === null ? {} : { within: { kind: 'workspace', id: workspaceId } }) },
        appliesVia: 'explicit',
        workspaceId,
        budgetWorkspaceId: workspaceId,
        keyOwnerUserId: null,
        names: { workspace: workspaceId === null ? null : 'Support', key: null },
      });
      const here: SpendScope = { kind: 'model', id: 'ws_support:acme/lark-2:preview' };
      const everywhere: SpendScope = { kind: 'model', id: 'org_default:acme/lark-2:preview' };
      const within = (await store.recordCrossing(conformanceCrossing({ alertId: 'alr_000001', budgetId: 'bud_lark_here', scope: here, subject: subject('ws_support') }))).alert;
      const across = (await store.recordCrossing(conformanceCrossing({ alertId: 'alr_000002', budgetId: 'bud_lark', scope: everywhere, subject: subject(null) }))).alert;
      assert.ok(within && across);
      assert.deepEqual([within.scope, within.subject, across.scope, across.subject], [here, subject('ws_support'), everywhere, subject(null)]);
      assert.deepEqual(await alertIds(store, inbox('usr_1', { prefilter: [{ targetKinds: ['model'], budgetWorkspaceIds: ['ws_support'] }] })), [within.alertId]);
      assert.deepEqual(await store.marks([MONTH_START]), [
        { budgetId: 'bud_lark', scope: everywhere, windowStart: MONTH_START, threshold: 50, spentNanoUsd: 5_000_000_000 },
        { budgetId: 'bud_lark_here', scope: here, windowStart: MONTH_START, threshold: 50, spentNanoUsd: 5_000_000_000 },
      ]);
    }));

    it('marks each threshold once per budget, scope and window start, and alerts only above every earlier mark', () => withStore(async (store) => {
      assert.equal((await store.recordCrossing(conformanceCrossing({ alertId: 'alr_000001' }))).alert?.threshold, 50);
      const replay = await store.recordCrossing(conformanceCrossing({ alertId: 'alr_000002', deliveries: [slack('dlv_000002')] }));
      assert.deepEqual(replay, { marked: [50], seenNanoUsd: 5_000_000_000 }, 'a repeated observation records nothing');

      const jump = await store.recordCrossing(conformanceCrossing({ alertId: 'alr_000003', thresholds: [50, 75, 90] }));
      assert.deepEqual([jump.alert?.threshold, jump.alert?.crossed, jump.marked], [90, [75, 90], [50, 75, 90]], 'a jump is one alert at its highest new threshold');

      const late = await store.recordCrossing(conformanceCrossing({ alertId: 'alr_000004', thresholds: [50, 60, 75, 90], budgetThresholds: [50, 60, 75, 90, 100], deliveries: [slack('dlv_000004')] }));
      assert.deepEqual(late, { marked: [50, 60, 75, 90], seenNanoUsd: 9_000_000_000 }, 'a threshold below an earlier mark is marked and stays silent');

      const member = await store.recordCrossing(conformanceCrossing({ alertId: 'alr_000005', scope: { kind: 'key', id: 'key_ci' } }));
      assert.equal(member.alert?.threshold, 50, 'another scope of the same budget is its own group');
      const nextMonth = await store.recordCrossing(conformanceCrossing({ alertId: 'alr_000006', windowStart: Date.UTC(2026, 3, 1), thresholds: [50, 75] }));
      assert.deepEqual([nextMonth.alert?.crossed, nextMonth.alert?.windowEnd], [[50, 75], Date.UTC(2026, 4, 1)], 'a new period fires again');
      assert.equal((await store.recordCrossing(conformanceCrossing({ alertId: 'alr_000007', budgetId: 'bud_other' }))).alert?.threshold, 50, 'another budget on the same counter is its own group');

      assert.deepEqual(await alertIds(store, inbox('usr_dana')), ['alr_000007', 'alr_000006', 'alr_000005', 'alr_000003', 'alr_000001']);
      assert.deepEqual((await store.listDeliveries({ limit: 10 })).deliveries, [], 'no alert, no delivery');
      assert.deepEqual(await thresholdsMarked(store, MONTH_START), [50, 50, 60, 75, 90], 'the key member and the workspace, in key order');
    }));

    it('alerts at a raised limit\'s thresholds once spend passes what the group was told of, and never again for spend it was', () => withStore(async (store) => {
      const USD = 1_000_000_000;
      const at = (n: number, overrides: Partial<SpendAlertDraft>) => store.recordCrossing(conformanceCrossing({ alertId: `alr_00000${n}`, deliveries: [slack(`dlv_00000${n}`)], ...overrides }));
      assert.equal((await at(1, { thresholds: THRESHOLDS, spentNanoUsd: 10 * USD, exhausted: true })).alert?.threshold, 100);
      // Raised to $20: $10 is half of it, and was told of already.
      assert.deepEqual(await at(2, { limitNanoUsd: 20 * USD, thresholds: [50], spentNanoUsd: 10 * USD }), { marked: THRESHOLDS, seenNanoUsd: 10 * USD });
      const past = await at(3, { limitNanoUsd: 20 * USD, thresholds: [50, 75], spentNanoUsd: 15 * USD });
      assert.deepEqual([past.alert?.threshold, past.alert?.crossed, past.alert?.limitNanoUsd, past.seenNanoUsd], [75, [75], 20 * USD, 15 * USD], 'spend no alert spoke of');
      assert.equal((await at(4, { limitNanoUsd: 20 * USD, thresholds: [50, 75], spentNanoUsd: 16 * USD })).alert, undefined);
      const exhausted = await at(5, { limitNanoUsd: 20 * USD, thresholds: THRESHOLDS, spentNanoUsd: 20 * USD, exhausted: true });
      assert.deepEqual([exhausted.alert?.threshold, exhausted.alert?.crossed], [100, [90, 100]], 'the raised limit used up');
      // A credit back below it, then used up again: spend that was told of.
      assert.equal((await at(6, { limitNanoUsd: 20 * USD, thresholds: THRESHOLDS, spentNanoUsd: 20 * USD, exhausted: true })).alert, undefined);
      assert.deepEqual((await store.marks([MONTH_START])).map((mark) => [mark.threshold, mark.spentNanoUsd]), [[50, 10 * USD], [75, 15 * USD], [90, 20 * USD], [100, 20 * USD]]);
      assert.deepEqual((await store.listDeliveries({ limit: 10 })).deliveries.map((row) => row.alertId).sort(), ['alr_000001', 'alr_000003', 'alr_000005']);
    }));

    it('counts as told of only the spend an alert reported, never that of a threshold marked without one', () => withStore(async (store) => {
      const USD = 1_000_000_000;
      const at = (n: number, overrides: Partial<SpendAlertDraft>) => store.recordCrossing(conformanceCrossing({ alertId: `alr_00000${n}`, ...overrides }));
      assert.equal((await at(1, { budgetThresholds: [50, 90], thresholds: [50, 90], spentNanoUsd: 9 * USD })).alert?.threshold, 90);
      // 75 added since: marked below 90 with no alert, at what was told of.
      assert.deepEqual(await at(2, { budgetThresholds: [50, 75, 90], thresholds: [50, 75, 90], spentNanoUsd: 9.6 * USD }), { marked: [50, 75, 90], seenNanoUsd: 9 * USD });
      // Raised to $19.20: half of it is $9.60, more than any alert spoke of.
      const raised = await at(3, { budgetThresholds: [50, 75, 90], limitNanoUsd: 19.2 * USD, thresholds: [50], spentNanoUsd: 9.6 * USD });
      assert.deepEqual([raised.alert?.threshold, raised.seenNanoUsd], [50, 9.6 * USD]);
    }));

    it('creates only the deliveries whose channel minimum the alert reaches', () => withStore(async (store) => {
      const { alert } = await store.recordCrossing(conformanceCrossing({
        thresholds: [50, 75],
        deliveries: [slack('dlv_000001', 'ach_all', { minThreshold: 50 }), slack('dlv_000002', 'ach_75', { minThreshold: 75 }), slack('dlv_000003', 'ach_90', { minThreshold: 90 })],
      }));
      assert.equal(alert?.threshold, 75);
      assert.deepEqual((await store.listDeliveries({ limit: 10 })).deliveries.map((row) => row.channelId), ['ach_75', 'ach_all']);
    }));

    it('marks each threshold once when overlapping crossings race', () => withStore(async (store) => {
      const seen = [[50], [50, 75], [50, 75, 90], [50, 75, 90, 100], [50, 75], [50, 75, 90, 100], [50], [50, 75, 90]];
      const results = await Promise.all(seen.map((thresholds, index) => store.recordCrossing(conformanceCrossing({
        alertId: `alr_00000${index}`, thresholds, deliveries: [slack(`dlv_00000${index}`)],
      }))));
      const alerts = results.flatMap((result) => (result.alert === undefined ? [] : [result.alert]));
      const crossed = alerts.flatMap((alert) => alert.crossed);
      assert.equal(new Set(crossed).size, crossed.length, 'no threshold is in two alerts');
      for (const alert of alerts) assert.equal(alert.threshold, Math.max(...alert.crossed));
      assert.ok(alerts.some((alert) => alert.threshold === 100), 'the highest threshold always alerts');
      results.forEach((result, index) => assert.ok(seen[index]!.every((threshold) => result.marked.includes(threshold)), 'a crossing answers at least its own thresholds as marked'));
      assert.deepEqual(await thresholdsMarked(store, MONTH_START), THRESHOLDS);
      const deliveries = (await store.listDeliveries({ limit: 50 })).deliveries;
      assert.deepEqual(deliveries.map((row) => row.alertId).sort(), alerts.map((alert) => alert.alertId).sort(), 'a delivery exactly for each alert');
    }));

    it('refuses a crossing whose alert or delivery id is taken, recording none of it', () => withStore(async (store) => {
      await store.recordCrossing(conformanceCrossing({ alertId: 'alr_000001', deliveries: [slack('dlv_000001')] }));
      await assert.rejects(store.recordCrossing(conformanceCrossing({ alertId: 'alr_000001', budgetId: 'bud_two' })));
      await assert.rejects(store.recordCrossing(conformanceCrossing({ alertId: 'alr_000002', budgetId: 'bud_three', deliveries: [slack('dlv_000001')] })));
      assert.deepEqual((await store.marks([MONTH_START])).map((mark) => mark.budgetId), ['bud_support'], 'neither refused crossing left a mark');
      assert.deepEqual(await alertIds(store, inbox('usr_dana')), ['alr_000001']);
      assert.equal((await store.listDeliveries({ limit: 10 })).deliveries.length, 1);
    }));

    it('claims due deliveries once, counting the attempt and fencing the completion', () => withStore(async (store) => {
      const { alert } = await store.recordCrossing(conformanceCrossing({ deliveries: [slack('dlv_000001', 'ach_a'), slack('dlv_000002', 'ach_b'), slack('dlv_000003', 'ach_c')] }));
      const claimed = (await store.claimDeliveries(claimRequest({ leaseMs: 45_000 }))).claimed;
      assert.deepEqual(claimed.map((entry) => entry.delivery.deliveryId).sort(), ['dlv_000001', 'dlv_000002', 'dlv_000003']);
      for (const entry of claimed) {
        assert.deepEqual(entry.alert, alert);
        assert.equal(entry.delivery.status, 'sending');
        assert.equal(entry.delivery.attempts, 1, 'the attempt counts at claim');
        assert.equal(entry.delivery.nextAttemptAt, entry.delivery.updatedAt + 45_000, 'the lease runs from the claim');
        assert.ok(typeof entry.token === 'string' && entry.token.length > 0);
      }
      assert.equal(new Set(claimed.map((entry) => entry.token)).size, 3);
      assert.deepEqual((await store.claimDeliveries(claimRequest({ owner: 'replica-b' }))).claimed, [], 'a held lease is not claimed again');

      const byId = new Map(claimed.map((entry) => [entry.delivery.deliveryId, entry.token]));
      assert.equal(await store.completeDelivery({ deliveryId: 'dlv_000001', token: byId.get('dlv_000002')! }, { kind: 'sent' }), false, 'another row\'s token');
      assert.equal(await store.completeDelivery({ deliveryId: 'dlv_000001', token: byId.get('dlv_000001')! }, { kind: 'sent', status: 200 }), true);
      assert.equal(await store.completeDelivery({ deliveryId: 'dlv_000001', token: byId.get('dlv_000001')! }, { kind: 'sent', status: 200 }), false, 'a completed claim cannot complete again');
      assert.equal(await store.completeDelivery({ deliveryId: 'dlv_000002', token: byId.get('dlv_000002')! }, { kind: 'failed', error: 'http_rejected', status: 400 }), true);
      assert.equal(await store.completeDelivery({ deliveryId: 'dlv_000003', token: byId.get('dlv_000003')! }, { kind: 'cancelled', error: 'channel_deleted' }), true);
      assert.equal(await store.completeDelivery({ deliveryId: 'dlv_missing', token: 'token' }, { kind: 'sent' }), false);

      const sent = await deliveryRow(store, 'dlv_000001');
      assert.deepEqual([sent.status, sent.attempts, sent.lastError, sent.lastStatus, sent.finishedAt], ['sent', 1, null, 200, sent.updatedAt]);
      const failed = await deliveryRow(store, 'dlv_000002');
      assert.deepEqual([failed.status, failed.lastError, failed.lastStatus, failed.finishedAt], ['failed', 'http_rejected', 400, failed.updatedAt]);
      const cancelled = await deliveryRow(store, 'dlv_000003');
      assert.deepEqual([cancelled.status, cancelled.lastError, cancelled.lastStatus], ['cancelled', 'channel_deleted', null]);
      assert.deepEqual((await store.claimDeliveries(claimRequest())).claimed, [], 'a finished row is never claimed');
    }));

    it('gives concurrent claimers disjoint sets', () => withStore(async (store) => {
      for (const alert of [1, 2]) {
        await store.recordCrossing(conformanceCrossing({
          alertId: `alr_00000${alert}`, budgetId: `bud_${alert}`, deliveries: [1, 2, 3, 4, 5].map((channel) => slack(`dlv_${alert}0000${channel}`, `ach_${channel}`)),
        }));
      }
      const batches = (await Promise.all([0, 1, 2, 3].map((replica) => store.claimDeliveries(claimRequest({ owner: `replica-${replica}`, limit: 3 }))))).map((claim) => claim.claimed);
      for (const batch of batches) assert.ok(batch.length <= 3);
      const claimed = batches.flat().map((entry) => entry.delivery.deliveryId);
      for (let round = 0; round < 10; round += 1) {
        const more = (await store.claimDeliveries(claimRequest({ owner: 'replica-drain', limit: 3 }))).claimed;
        if (more.length === 0) break;
        claimed.push(...more.map((entry) => entry.delivery.deliveryId));
      }
      assert.equal(claimed.length, 10, 'every row claimed');
      assert.equal(new Set(claimed).size, 10, 'and none twice');
    }));

    it('caps a claim per channel and takes only the kinds asked for', () => withStore(async (store) => {
      await store.recordCrossing(conformanceCrossing({
        alertId: 'alr_000001',
        deliveries: [slack('dlv_a00001', 'ach_slack_a'), email('dlv_a00002', USER), email('dlv_a00003', spendAlertUserRecipient('usr_erin')), email('dlv_a00004', ADDRESS)],
      }));
      await store.recordCrossing(conformanceCrossing({ alertId: 'alr_000002', budgetId: 'bud_two', deliveries: [slack('dlv_b00001', 'ach_slack_a'), slack('dlv_b00002', 'ach_slack_b')] }));
      const slacks = (await store.claimDeliveries(claimRequest({ kinds: ['slack'], perChannelLimit: 1 }))).claimed;
      assert.deepEqual(slacks.map((entry) => entry.delivery.deliveryId).sort(), ['dlv_a00001', 'dlv_b00002'], 'one per channel, oldest first');
      const mixed = (await store.claimDeliveries(claimRequest({ limit: 3, perChannelLimit: 2 }))).claimed;
      assert.deepEqual(mixed.map((entry) => entry.delivery.deliveryId).sort(), ['dlv_a00002', 'dlv_a00003', 'dlv_b00001']);
      const rest = (await store.claimDeliveries(claimRequest({ kinds: ['email'] }))).claimed;
      assert.deepEqual(rest.map((entry) => entry.delivery.deliveryId), ['dlv_a00004']);
      assert.deepEqual((await store.claimDeliveries(claimRequest({ kinds: [] }))).claimed, [], 'no kinds, no claim');
    }));

    it('holds the per-channel cap across claims, less what the claimer still sends', () => withStore(async (store) => {
      for (const n of [1, 2, 3]) {
        await store.recordCrossing(conformanceCrossing({ alertId: `alr_00000${n}`, budgetId: `bud_${n}`, deliveries: [slack(`dlv_s0000${n}`, 'ach_slow')] }));
      }
      await store.recordCrossing(conformanceCrossing({ alertId: 'alr_000004', budgetId: 'bud_4', deliveries: [slack('dlv_z00001', 'ach_fast')] }));
      const ids = (claim: { readonly claimed: readonly { readonly delivery: SpendAlertDelivery }[] }) => claim.claimed.map((entry) => entry.delivery.deliveryId).sort();
      assert.deepEqual(ids(await store.claimDeliveries(claimRequest({ limit: 1, perChannelLimit: 2 }))), ['dlv_s00001']);
      assert.deepEqual(ids(await store.claimDeliveries(claimRequest({ limit: 3, perChannelLimit: 2, heldPerChannel: { ach_slow: 1 } }))), ['dlv_s00002', 'dlv_z00001'], 'one more of the channel it holds one of');
      assert.deepEqual(ids(await store.claimDeliveries(claimRequest({ perChannelLimit: 2, heldPerChannel: { ach_slow: 2 } }))), [], 'none of a channel at its cap');
      assert.deepEqual(ids(await store.claimDeliveries(claimRequest({ perChannelLimit: 2, heldPerChannel: { ach_slow: 7, ach_fast: 0 } }))), [], 'nor past it');
      assert.deepEqual(ids(await store.claimDeliveries(claimRequest({ perChannelLimit: 2, heldPerChannel: { ach_slow: 1, ach_elsewhere: 2 } }))), ['dlv_s00003']);
    }));

    it('reclaims a delivery whose lease lapsed, with a new token, and fences the old one off', () => withStore(async (store) => {
      await store.recordCrossing(conformanceCrossing({ deliveries: [slack('dlv_000001', 'ach_slack', { maxAttempts: 5 })] }));
      const [first] = (await store.claimDeliveries(claimRequest({ leaseMs: 1 }))).claimed;
      assert.equal(first?.delivery.attempts, 1);
      await pause(30);
      const [second] = (await store.claimDeliveries(claimRequest({ owner: 'replica-b' }))).claimed;
      assert.equal(second?.delivery.deliveryId, 'dlv_000001');
      assert.equal(second.delivery.attempts, 2);
      assert.notEqual(second.token, first.token);
      assert.equal(await store.completeDelivery({ deliveryId: 'dlv_000001', token: first.token }, { kind: 'sent', status: 200 }), false, 'a lapsed claim is fenced off');
      assert.equal(await store.completeDelivery({ deliveryId: 'dlv_000001', token: second.token }, { kind: 'retry', error: 'http_unavailable', status: 503, delayMs: 60_000 }), true);
      const row = await deliveryRow(store, 'dlv_000001');
      assert.deepEqual([row.status, row.attempts, row.lastError, row.lastStatus, row.finishedAt], ['pending', 2, 'http_unavailable', 503, null]);
      assert.equal(row.nextAttemptAt, row.updatedAt + 60_000, 'due again after its delay');
      assert.deepEqual((await store.claimDeliveries(claimRequest())).claimed, [], 'and not before');
    }));

    it('retries once due, and fails a retry that used the last attempt', () => withStore(async (store) => {
      await store.recordCrossing(conformanceCrossing({ deliveries: [slack('dlv_000001', 'ach_slack', { maxAttempts: 2 })] }));
      const [first] = (await store.claimDeliveries(claimRequest())).claimed;
      await store.completeDelivery({ deliveryId: 'dlv_000001', token: first!.token }, { kind: 'retry', error: 'connect', delayMs: 0 });
      const [second] = (await store.claimDeliveries(claimRequest())).claimed;
      assert.equal(second?.delivery.attempts, 2, 'a retry with no delay is due at once');
      assert.equal(await store.completeDelivery({ deliveryId: 'dlv_000001', token: second.token }, { kind: 'retry', error: 'timeout', delayMs: 0 }), true);
      const row = await deliveryRow(store, 'dlv_000001');
      assert.deepEqual([row.status, row.attempts, row.lastError, row.finishedAt], ['failed', 2, 'timeout', row.updatedAt], 'the last attempt fails with its own error');
      assert.deepEqual((await store.claimDeliveries(claimRequest())).claimed, []);
    }));

    it('releases a claim without spending its attempt or its last error', () => withStore(async (store) => {
      await store.recordCrossing(conformanceCrossing({ deliveries: [slack('dlv_000001', 'ach_one', { maxAttempts: 1 }), slack('dlv_000002', 'ach_three', { maxAttempts: 3 })] }));
      const [one] = (await store.claimDeliveries(claimRequest({ kinds: ['slack'], perChannelLimit: 1, limit: 1 }))).claimed;
      assert.equal(one?.delivery.deliveryId, 'dlv_000001');
      assert.equal(await store.completeDelivery({ deliveryId: 'dlv_000001', token: one.token }, { kind: 'release', delayMs: 0 }), true);
      const released = await deliveryRow(store, 'dlv_000001');
      assert.deepEqual([released.status, released.attempts, released.lastError, released.finishedAt], ['pending', 0, null, null]);
      const claimed = (await store.claimDeliveries(claimRequest())).claimed;
      const again = claimed.find((entry) => entry.delivery.deliveryId === 'dlv_000001');
      assert.equal(again?.delivery.attempts, 1, 'a release leaves the attempt to spend');
      await store.completeDelivery({ deliveryId: 'dlv_000001', token: again.token }, { kind: 'retry', error: 'http_throttled', status: 429, delayMs: 0 });
      assert.deepEqual([(await deliveryRow(store, 'dlv_000001')).status, (await deliveryRow(store, 'dlv_000001')).lastError], ['failed', 'http_throttled']);

      const three = claimed.find((entry) => entry.delivery.deliveryId === 'dlv_000002')!;
      await store.completeDelivery({ deliveryId: 'dlv_000002', token: three.token }, { kind: 'retry', error: 'connect', status: 502, delayMs: 0 });
      const [retried] = (await store.claimDeliveries(claimRequest())).claimed;
      await store.completeDelivery({ deliveryId: 'dlv_000002', token: retried!.token }, { kind: 'release', delayMs: 60_000 });
      const row = await deliveryRow(store, 'dlv_000002');
      assert.deepEqual([row.status, row.attempts, row.lastError, row.lastStatus], ['pending', 1, 'connect', 502], 'a release reports no outcome of its own');
      assert.equal(row.nextAttemptAt, row.updatedAt + 60_000);
    }));

    it('gives up a send cut off at its last attempt', () => withStore(async (store) => {
      await store.recordCrossing(conformanceCrossing({ deliveries: [slack('dlv_000001', 'ach_slack', { maxAttempts: 1 })] }));
      assert.equal((await store.claimDeliveries(claimRequest({ leaseMs: 1 }))).claimed.length, 1);
      await pause(30);
      assert.deepEqual(await store.claimDeliveries(claimRequest()), { claimed: [], gaveUp: [{ channelId: 'ach_slack', channelKind: 'slack', error: 'interrupted', count: 1 }] }, 'the claim says what it gave up');
      assert.deepEqual((await store.claimDeliveries(claimRequest())).gaveUp, [], 'once');
      const row = await deliveryRow(store, 'dlv_000001');
      assert.deepEqual([row.status, row.attempts, row.lastError, row.finishedAt], ['failed', 1, 'interrupted', row.updatedAt]);
    }));

    it('gives up every row past the give-up age, whatever kinds the claimer sends', () => withStore(async (store) => {
      await store.recordCrossing(conformanceCrossing({ deliveries: [slack('dlv_000001'), email('dlv_000002', USER), email('dlv_000003', ADDRESS)] }));
      assert.deepEqual(await store.claimDeliveries(claimRequest({ kinds: [], giveUpAfterMs: DAY })), { claimed: [], gaveUp: [] }, 'young rows live on');
      assert.equal((await deliveryRow(store, 'dlv_000002')).status, 'pending');
      await pause(30);
      assert.deepEqual(await store.claimDeliveries(claimRequest({ kinds: ['slack'], giveUpAfterMs: 10 })), {
        claimed: [],
        gaveUp: [{ channelId: 'ach_mail', channelKind: 'email', error: 'expired', count: 2 }, { channelId: 'ach_slack', channelKind: 'slack', error: 'expired', count: 1 }],
      }, 'an aged row is never claimed, and every one given up is counted, by channel');
      for (const deliveryId of ['dlv_000001', 'dlv_000002', 'dlv_000003']) {
        const row = await deliveryRow(store, deliveryId);
        assert.deepEqual([row.status, row.attempts, row.lastError, row.finishedAt], ['failed', 0, 'expired', row.updatedAt], `${deliveryId} expired`);
      }
    }));

    it('pages the inbox newest first, with read state per reader and an unread horizon', () => withStore(async (store) => {
      const ids = ['alr_000001', 'alr_000002', 'alr_000003', 'alr_000004', 'alr_000005'];
      for (const alertId of ids) await store.recordCrossing(conformanceCrossing({ alertId, budgetId: `bud_${alertId}` }));
      const first = await store.listAlerts(inbox('usr_dana', { limit: 2 }));
      assert.deepEqual(first.alerts.map((alert) => alert.alertId), ['alr_000005', 'alr_000004']);
      const second = await store.listAlerts(inbox('usr_dana', { limit: 2, cursor: first.nextCursor! }));
      assert.deepEqual(second.alerts.map((alert) => alert.alertId), ['alr_000003', 'alr_000002']);
      const last = await store.listAlerts(inbox('usr_dana', { limit: 2, cursor: second.nextCursor! }));
      assert.deepEqual([last.alerts.map((alert) => alert.alertId), last.nextCursor], [['alr_000001'], undefined]);
      const fourth = first.alerts[1]!;
      assert.deepEqual(await alertIds(store, inbox('usr_dana', { cursor: encodeSpendAlertCursor({ createdAt: fourth.createdAt, id: fourth.alertId }) })), ['alr_000003', 'alr_000002', 'alr_000001'], 'a cursor made from any returned row resumes after it');

      assert.equal(await store.markRead('usr_dana', ['alr_000001', 'alr_000002']), 2);
      assert.equal(await store.markRead('usr_dana', ['alr_000001', 'alr_000002']), 0, 'reading again changes nothing');
      assert.equal(await store.markRead('usr_dana', ['alr_000002', 'alr_000003', 'alr_missing', 'alr_000003']), 1, 'unknown ids are ignored');
      assert.equal(await store.markRead('key:01J00000000000000000000001', ['alr_000005']), 1);
      const dana = (await store.listAlerts(inbox('usr_dana'))).alerts;
      assert.deepEqual(dana.map((alert) => alert.unread), [true, true, false, false, false]);
      assert.ok(dana.slice(2).every((alert) => Number.isSafeInteger(alert.readAt)));
      assert.ok(dana.slice(0, 2).every((alert) => alert.readAt === null));
      assert.deepEqual(await alertIds(store, inbox('usr_dana', { unreadOnly: true })), ['alr_000005', 'alr_000004']);
      assert.deepEqual(await alertIds(store, inbox('master', { unreadOnly: true })), ['alr_000005', 'alr_000004', 'alr_000003', 'alr_000002', 'alr_000001'], 'read state is per reader');
      assert.deepEqual(await alertIds(store, inbox('key:01J00000000000000000000001', { unreadOnly: true })), ['alr_000004', 'alr_000003', 'alr_000002', 'alr_000001']);

      await pause(30);
      const aged = (await store.listAlerts(inbox('master', { unreadHorizonMs: 10 }))).alerts;
      assert.deepEqual(aged.map((alert) => [alert.unread, alert.readAt]), ids.map(() => [false, null]), 'an alert past the horizon reads as read');
      assert.deepEqual(await alertIds(store, inbox('master', { unreadHorizonMs: 10, unreadOnly: true })), []);
    }));

    it('reads named alerts with the reader\'s read state, wherever they sit in the inbox', () => withStore(async (store) => {
      for (const alertId of ['alr_000001', 'alr_000002', 'alr_000003']) await store.recordCrossing(conformanceCrossing({ alertId, budgetId: `bud_${alertId}` }));
      await store.markRead('usr_dana', ['alr_000002']);
      const named = await store.getAlerts({ readerId: 'usr_dana', alertIds: ['alr_000001', 'alr_missing', 'alr_000002', 'alr_000001'], unreadHorizonMs: DAY });
      assert.deepEqual(named.map((alert) => [alert.alertId, alert.unread]), [['alr_000002', false], ['alr_000001', true]], 'newest first, once each, unknown ids left out');
      assert.deepEqual(named, (await store.listAlerts(inbox('usr_dana'))).alerts.filter((alert) => alert.alertId !== 'alr_000003'), 'each read as the inbox reads it');
      assert.deepEqual(await store.getAlerts({ readerId: 'usr_dana', alertIds: [], unreadHorizonMs: DAY }), []);
      assert.equal((await store.getAlerts({ readerId: 'master', alertIds: ['alr_000002'], unreadHorizonMs: DAY }))[0]?.unread, true, 'read state is per reader');
      await pause(30);
      const aged = await store.getAlerts({ readerId: 'master', alertIds: ['alr_000003'], unreadHorizonMs: 10 });
      assert.deepEqual(aged.map((alert) => [alert.unread, alert.readAt]), [[false, null]], 'an alert past the horizon reads as read');
    }));

    it('narrows the inbox by a prefilter over the subject recorded with each alert', () => withStore(async (store) => {
      const subject = (overrides: Partial<SpendAlertSubject>): SpendAlertSubject => ({ ...SUPPORT_SUBJECT, budgetWorkspaceId: null, workspaceId: null, names: { workspace: null, key: null }, ...overrides });
      const raised: readonly [string, SpendScope, SpendAlertSubject][] = [
        ['org', { kind: 'org', id: 'org_default' }, subject({ target: { kind: 'org' } })],
        ['workspace', { kind: 'workspace', id: 'ws_1' }, subject({ target: { kind: 'workspace', id: 'ws_1' }, workspaceId: 'ws_1', budgetWorkspaceId: 'ws_1' })],
        ['key', { kind: 'key', id: 'key_1' }, subject({ target: { kind: 'key', id: 'key_1' }, workspaceId: 'ws_1', keyOwnerUserId: 'usr_1' })],
        ['other-key', { kind: 'key', id: 'key_2' }, subject({ target: { kind: 'key', id: 'key_2' }, workspaceId: 'ws_2', keyOwnerUserId: 'usr_2' })],
        ['member', { kind: 'key', id: 'key_3' }, subject({ target: { kind: 'each', member: 'key', within: { kind: 'workspace', id: 'ws_1' } }, appliesVia: 'default', workspaceId: 'ws_1', budgetWorkspaceId: 'ws_1', keyOwnerUserId: 'usr_3' })],
      ];
      for (const [index, [name, scope, alertSubject]] of raised.entries()) {
        await store.recordCrossing(conformanceCrossing({ alertId: `alr_00000${index + 1}`, budgetId: `bud_${name}`, scope, subject: alertSubject }));
      }
      const matching = async (prefilter: SpendAlertPrefilter | undefined) => (await alertIds(store, inbox('usr_1', prefilter === undefined ? {} : { prefilter }))).map((id) => raised[Number(id.slice(-1)) - 1]![0]);
      assert.deepEqual(await matching(undefined), ['member', 'other-key', 'key', 'workspace', 'org']);
      assert.deepEqual(await matching([]), [], 'no clause admits no row');
      assert.deepEqual(await matching([{}]), ['member', 'other-key', 'key', 'workspace', 'org'], 'an empty clause constrains nothing');
      assert.deepEqual(await matching([{ budgetWorkspaceIds: ['ws_1'] }]), ['member', 'workspace']);
      assert.deepEqual(await matching([{ targetKinds: ['key'], workspaceIds: ['ws_1'] }]), ['key'], 'fields of a clause all apply');
      assert.deepEqual(await matching([{ keyOwnerUserIds: ['usr_2'] }]), ['other-key']);
      assert.deepEqual(await matching([{ targetKinds: ['workspace'], budgetWorkspaceIds: ['ws_1'] }, { keyOwnerUserIds: ['usr_1'] }]), ['key', 'workspace'], 'any clause admits a row');
      assert.deepEqual(await matching([{ workspaceIds: ['ws_1', 'ws_2'] }]), ['member', 'other-key', 'key', 'workspace'], 'a null column matches no list');
      assert.deepEqual(await matching([{ workspaceIds: [] }]), [], 'an empty list admits nothing');
      assert.deepEqual(await matching([{ targetKinds: ['org', 'each'] }]), ['member', 'org']);
      const paged = await store.listAlerts(inbox('usr_1', { prefilter: [{ workspaceIds: ['ws_1', 'ws_2'] }], limit: 2 }));
      assert.deepEqual(paged.alerts.map((alert) => alert.alertId), ['alr_000005', 'alr_000004']);
      assert.deepEqual(await alertIds(store, inbox('usr_1', { prefilter: [{ workspaceIds: ['ws_1', 'ws_2'] }], cursor: paged.nextCursor! })), ['alr_000003', 'alr_000002']);
    }));

    it('prunes old alerts with their deliveries and read state, ended marks, and the total marks of deleted budgets', () => withStore(async (store) => {
      const dayEnd = DAY_START + DAY;
      const old = await store.recordCrossing(conformanceCrossing({ alertId: 'alr_000001', budgetId: 'bud_day', window: 'day', windowStart: DAY_START, deliveries: [slack('dlv_000001')] }));
      await store.markRead('usr_dana', ['alr_000001']);
      await pause(5);
      const young = await store.recordCrossing(conformanceCrossing({ alertId: 'alr_000002', budgetId: 'bud_total', window: 'total', windowStart: 0, deliveries: [slack('dlv_000002')] }));
      const gone = await store.recordCrossing(conformanceCrossing({ alertId: 'alr_000003', budgetId: 'bud_gone', window: 'total', windowStart: 0 }));
      assert.ok(old.alert!.createdAt < young.alert!.createdAt, 'the first alert is the older');
      assert.equal(old.alert!.windowEnd, dayEnd);
      assert.equal(young.alert!.windowEnd, null, 'a total window never ends');
      const marked = gone.alert!.createdAt;

      const live = ['bud_day', 'bud_total', 'bud_gone'];
      assert.equal(await store.prune({ alertsCreatedBefore: old.alert!.createdAt, marksWindowEndedBefore: dayEnd, liveBudgetIds: live, orphanedMarksCreatedBefore: marked + 1, limit: 100 }), 0, 'every bound is exclusive');
      // A budget missing from the list may be one created after the list was read.
      const unlisted = { alertsCreatedBefore: 0, marksWindowEndedBefore: 0, liveBudgetIds: ['bud_day', 'bud_total'], limit: 100 };
      assert.equal(await store.prune({ ...unlisted, orphanedMarksCreatedBefore: marked }), 0, 'a total mark made at or after the cutoff stays');
      assert.deepEqual((await store.marks([0])).map((mark) => mark.budgetId), ['bud_gone', 'bud_total']);
      let removed = 0;
      for (let round = 0; round < 10; round += 1) {
        const count = await store.prune({ alertsCreatedBefore: young.alert!.createdAt, marksWindowEndedBefore: dayEnd + 1, liveBudgetIds: ['bud_day', 'bud_total'], orphanedMarksCreatedBefore: marked + 1, limit: 1 });
        if (count === 0) break;
        removed += count;
      }
      assert.equal(removed, 3, 'the old alert, its ended mark, and the deleted budget\'s total mark');
      assert.deepEqual(await alertIds(store, inbox('usr_dana')), ['alr_000003', 'alr_000002']);
      assert.deepEqual((await store.listDeliveries({ limit: 10 })).deliveries.map((row) => row.deliveryId), ['dlv_000002'], 'deliveries went with their alert');
      assert.equal(await store.markRead('usr_dana', ['alr_000001']), 0, 'a pruned alert reads as unknown');
      assert.deepEqual(await store.marks([DAY_START]), []);
      assert.deepEqual((await store.marks([0])).map((mark) => mark.budgetId), ['bud_total'], 'a live budget keeps its total marks');
    }));

    it('reports when it was installed', () => withStore(async (store) => {
      const meta = await store.meta();
      assert.ok(Number.isSafeInteger(meta.installedAt) && meta.installedAt > 0);
      assert.deepEqual(await store.meta(), meta);
    }));

    it('refuses a malformed crossing, recording nothing', () => withStore(async (store) => {
      const bad = (overrides: Record<string, unknown>) => conformanceCrossing(overrides as Partial<SpendAlertDraft>);
      const target = (value: unknown) => bad({ subject: { ...SUPPORT_SUBJECT, target: value } });
      const delivery = (overrides: Record<string, unknown>) => bad({ deliveries: [{ ...slack('dlv_000001'), ...overrides }] });
      const refused: readonly SpendAlertDraft[] = [
        bad({ thresholds: [] }),
        bad({ thresholds: [0] }),
        bad({ thresholds: [101] }),
        bad({ thresholds: [50.5] }),
        bad({ thresholds: [75, 50] }),
        bad({ thresholds: [50, 50] }),
        bad({ thresholds: [60] }),
        bad({ thresholds: [50, 75], spentNanoUsd: 7_499_999_999 }),
        bad({ budgetThresholds: [50, 50] }),
        bad({ windowStart: MONTH_START + 1 }),
        bad({ window: 'total', windowStart: MONTH_START }),
        bad({ window: 'year' }),
        bad({ scope: { kind: 'team', id: 'tm_1' } }),
        bad({ scope: { kind: 'workspace', id: 'has space' } }),
        bad({ spentNanoUsd: -1 }),
        bad({ spentNanoUsd: 1.5 }),
        bad({ limitNanoUsd: 0 }),
        bad({ exhausted: 'yes' }),
        bad({ observedAt: -1 }),
        bad({ alertId: '' }),
        bad({ alertId: 'alr_\u0000' }),
        bad({ budgetId: 'bud/1' }),
        // Text neither SQLite nor Postgres returns unchanged: a NUL, a lone surrogate.
        bad({ detectedBy: 'replica\ud800' }),
        bad({ detectedBy: '' }),
        bad({ subject: { ...SUPPORT_SUBJECT, names: { workspace: 'Sup\u0000port', key: null } } }),
        bad({ subject: { ...SUPPORT_SUBJECT, names: { workspace: 'Support', key: 'k'.repeat(257) } } }),
        bad({ subject: { ...SUPPORT_SUBJECT, appliesVia: 'sometimes' } }),
        bad({ subject: { ...SUPPORT_SUBJECT, workspaceId: 'ws\u0000' } }),
        bad({ subject: { ...SUPPORT_SUBJECT, keyOwnerUserId: 7 } }),
        target({ kind: 'team' }),
        target({ kind: 'workspace', id: 'ws\u0000' }),
        target([{ kind: 'org' }]),
        target({ kind: 'org', pad: 'x'.repeat(2_100) }),
        delivery({ channelKind: 'sms' }),
        delivery({ channelKind: 'email' }),
        delivery({ recipientKind: 'address', recipient: 'endpoint' }),
        bad({ deliveries: [email('dlv_000001', 'address:NOTHEX')] }),
        bad({ deliveries: [email('dlv_000001', 'dana@example.com')] }),
        bad({ deliveries: [{ ...email('dlv_000001', USER), recipientKind: 'address' }] }),
        delivery({ maxAttempts: 0 }),
        delivery({ maxAttempts: 21 }),
        delivery({ minThreshold: 101 }),
        delivery({ deliveryId: 'dlv\u0000' }),
        bad({ deliveries: [slack('dlv_000001', 'ach_a'), slack('dlv_000001', 'ach_b')] }),
        bad({ deliveries: [slack('dlv_000001'), slack('dlv_000002')] }),
      ];
      for (const draft of refused) await assert.rejects(store.recordCrossing(draft), TypeError);
      assert.deepEqual(await store.marks([MONTH_START, DAY_START, 0]), []);
      assert.deepEqual((await store.listAlerts(inbox('usr_dana'))).alerts, []);
      assert.deepEqual((await store.listDeliveries({ limit: 10 })).deliveries, []);
    }));

    it('refuses a malformed request, changing nothing', () => withStore(async (store) => {
      await store.recordCrossing(conformanceCrossing({ deliveries: [slack('dlv_000001')] }));
      const [claimed] = (await store.claimDeliveries(claimRequest())).claimed;
      const claim = { deliveryId: 'dlv_000001', token: claimed!.token };
      const outcomes: readonly unknown[] = [
        { kind: 'lost' },
        { kind: 'retry', error: 'http_unavailable' },
        { kind: 'retry', error: 'http_unavailable', delayMs: -1 },
        { kind: 'failed', error: 'teapot' },
        { kind: 'skipped' },
        { kind: 'sent', status: 99 },
        { kind: 'release', delayMs: 1.5 },
      ];
      for (const outcome of outcomes) await assert.rejects(store.completeDelivery(claim, outcome as SpendAlertDeliveryOutcome), TypeError);
      await assert.rejects(store.completeDelivery({ deliveryId: 'dlv_000001', token: '' }, { kind: 'sent' }), TypeError);
      assert.equal((await deliveryRow(store, 'dlv_000001')).status, 'sending', 'a refused completion leaves the claim in place');

      const claims: readonly Partial<Record<keyof SpendAlertClaimRequest, unknown>>[] = [
        { owner: '' }, { kinds: ['sms'] }, { limit: 0 }, { limit: 501 }, { perChannelLimit: 0 }, { leaseMs: 0 }, { giveUpAfterMs: 0 }, { giveUpAfterMs: 1.5 },
        { heldPerChannel: [] }, { heldPerChannel: { 'has space': 1 } }, { heldPerChannel: { ach_a: -1 } }, { heldPerChannel: { ach_a: 1.5 } },
      ];
      for (const overrides of claims) await assert.rejects(store.claimDeliveries(claimRequest(overrides as Partial<SpendAlertClaimRequest>)), TypeError);
      const queries: readonly Partial<Record<keyof SpendAlertListQuery, unknown>>[] = [
        { limit: 0 }, { limit: 501 }, { readerId: '' }, { readerId: 'usr\u0000' }, { cursor: 'not-a-cursor' }, { cursor: 'e30' }, { unreadHorizonMs: -1 },
        { unreadOnly: 'yes' }, { prefilter: {} }, { prefilter: [{ targetKinds: ['team'] }] }, { prefilter: [{ teamIds: [] }] }, { prefilter: [{ workspaceIds: ['ws\u0000'] }] },
      ];
      for (const overrides of queries) await assert.rejects(store.listAlerts(inbox('usr_dana', overrides as Partial<SpendAlertListQuery>)), TypeError);
      const gets: readonly unknown[] = [
        null,
        { readerId: '', alertIds: [], unreadHorizonMs: DAY },
        { readerId: 'usr_dana', alertIds: 'alr_000001', unreadHorizonMs: DAY },
        { readerId: 'usr_dana', alertIds: ['has space'], unreadHorizonMs: DAY },
        { readerId: 'usr_dana', alertIds: Array.from({ length: SPEND_ALERT_MARK_READ_LIMIT + 1 }, (_, index) => `alr_${index}`), unreadHorizonMs: DAY },
        { readerId: 'usr_dana', alertIds: [], unreadHorizonMs: -1 },
      ];
      for (const query of gets) await assert.rejects(store.getAlerts(query as SpendAlertGetQuery), TypeError);
      await assert.rejects(store.markRead('usr\u0000', ['alr_000001']), TypeError);
      await assert.rejects(store.markRead('usr_dana', ['has space']), TypeError);
      await assert.rejects(store.marks([1.5]), TypeError);
      await assert.rejects(store.marks([-1]), TypeError);
      await assert.rejects(store.listDeliveries({ limit: 0 }), TypeError);
      await assert.rejects(store.listDeliveries({ limit: 1, cursor: 'e30' }), TypeError);
      await assert.rejects(store.listDeliveries({ limit: 1, alertId: 'alr\u0000' }), TypeError);
      await assert.rejects(store.prune({ alertsCreatedBefore: 0, marksWindowEndedBefore: 0, liveBudgetIds: [], orphanedMarksCreatedBefore: 0, limit: 0 }), TypeError);
      await assert.rejects(store.prune({ alertsCreatedBefore: 0, marksWindowEndedBefore: 0, liveBudgetIds: ['has space'], orphanedMarksCreatedBefore: 0, limit: 1 }), TypeError);
      await assert.rejects(store.prune({ alertsCreatedBefore: 0, marksWindowEndedBefore: 0, liveBudgetIds: [], orphanedMarksCreatedBefore: -1, limit: 1 }), TypeError);
      assert.equal(await store.markRead('usr_dana', ['alr_000001']), 1, 'nothing refused was recorded');
    }));

    it('refuses every call once closed', async () => {
      const store = await open();
      await store.close();
      await assert.rejects(store.recordCrossing(conformanceCrossing()), SpendAlertStoreUnavailableError);
      await assert.rejects(store.listAlerts(inbox('usr_dana')), SpendAlertStoreUnavailableError);
      await assert.rejects(store.getAlerts({ readerId: 'usr_dana', alertIds: ['alr_000001'], unreadHorizonMs: DAY }), SpendAlertStoreUnavailableError);
      await assert.rejects(store.claimDeliveries(claimRequest()), SpendAlertStoreUnavailableError);
      await assert.rejects(store.meta(), SpendAlertStoreUnavailableError);
    });

    if (factory.clock === 'injected') describeOnInjectedClock(factory.open);
  });
}

/** Exact times, equal timestamps and boundaries: only a store whose clock the suite sets can be held to them. */
function describeOnInjectedClock(openAt: (now: () => number) => Promise<SpendAlertStore>): void {
  async function withClock(run: (store: SpendAlertStore, clock: { at: number }) => Promise<void>): Promise<void> {
    const clock = { at: Date.UTC(2026, 2, 11, 16) };
    const store = await openAt(() => clock.at);
    try {
      await run(store, clock);
    } finally {
      await store.close();
    }
  }

  describe('on an injected clock', () => {
    it('stamps a crossing, a claim, a completion and a read with the store clock', () => withClock(async (store, clock) => {
      assert.deepEqual(await store.meta(), { installedAt: clock.at }, 'installed when first opened');
      clock.at += 1_000;
      const { alert } = await store.recordCrossing(conformanceCrossing({ deliveries: [slack('dlv_000001')] }));
      assert.equal(alert?.createdAt, clock.at);
      const [pending] = (await store.listDeliveries({ limit: 10 })).deliveries;
      assert.deepEqual([pending?.createdAt, pending?.updatedAt, pending?.nextAttemptAt], [clock.at, clock.at, clock.at]);
      clock.at += 500;
      const [claimed] = (await store.claimDeliveries(claimRequest({ leaseMs: 30_000 }))).claimed;
      assert.deepEqual([claimed?.delivery.updatedAt, claimed?.delivery.nextAttemptAt], [clock.at, clock.at + 30_000]);
      clock.at += 100;
      await store.completeDelivery({ deliveryId: 'dlv_000001', token: claimed!.token }, { kind: 'retry', error: 'timeout', delayMs: 5_000 });
      const retried = await deliveryRow(store, 'dlv_000001');
      assert.deepEqual([retried.updatedAt, retried.nextAttemptAt], [clock.at, clock.at + 5_000]);
      clock.at += 7;
      await store.markRead('usr_dana', [alert!.alertId]);
      assert.equal((await store.listAlerts(inbox('usr_dana'))).alerts[0]?.readAt, clock.at);
    }));

    it('orders rows of one store time by id, newest first, across pages and claims', () => withClock(async (store, clock) => {
      for (const suffix of ['b', 'd', 'a', 'c']) {
        await store.recordCrossing(conformanceCrossing({ alertId: `alr_${suffix}`, budgetId: `bud_${suffix}`, deliveries: [slack(`dlv_${suffix}`)] }));
      }
      clock.at += 1;
      await store.recordCrossing(conformanceCrossing({ alertId: 'alr_0', budgetId: 'bud_0', deliveries: [slack('dlv_0')] }));
      const first = await store.listAlerts(inbox('usr_dana', { limit: 3 }));
      assert.deepEqual(first.alerts.map((alert) => alert.alertId), ['alr_0', 'alr_d', 'alr_c']);
      assert.deepEqual(await alertIds(store, inbox('usr_dana', { limit: 3, cursor: first.nextCursor! })), ['alr_b', 'alr_a']);
      const deliveries = await store.listDeliveries({ limit: 2 });
      assert.deepEqual(deliveries.deliveries.map((row) => row.deliveryId), ['dlv_0', 'dlv_d']);
      assert.deepEqual((await store.listDeliveries({ limit: 10, cursor: deliveries.nextCursor! })).deliveries.map((row) => row.deliveryId), ['dlv_c', 'dlv_b', 'dlv_a']);
      const claimed = (await store.claimDeliveries(claimRequest({ limit: 3 }))).claimed;
      assert.deepEqual(claimed.map((entry) => entry.delivery.deliveryId), ['dlv_a', 'dlv_b', 'dlv_c'], 'claims take the longest due first, then by id');
    }));

    it('judges the unread horizon, a lease and the give-up age at their exact boundaries', () => withClock(async (store, clock) => {
      const created = clock.at;
      await store.recordCrossing(conformanceCrossing({ deliveries: [slack('dlv_000001'), email('dlv_000002', USER)] }));
      clock.at = created + 10;
      assert.equal((await store.claimDeliveries(claimRequest({ kinds: ['slack'], leaseMs: 100 }))).claimed.length, 1);
      clock.at = created + 109;
      assert.deepEqual((await store.claimDeliveries(claimRequest({ kinds: ['slack'] }))).claimed, [], 'the lease holds to its last millisecond');
      clock.at = created + 110;
      const [again] = (await store.claimDeliveries(claimRequest({ kinds: ['slack'], leaseMs: 100 }))).claimed;
      assert.equal(again?.delivery.attempts, 2, 'due again the moment its lease runs out');

      clock.at = created + 1_000;
      assert.equal((await store.listAlerts(inbox('usr_dana', { unreadHorizonMs: 1_000 }))).alerts[0]?.unread, true, 'unread at exactly the horizon');
      clock.at += 1;
      assert.equal((await store.listAlerts(inbox('usr_dana', { unreadHorizonMs: 1_000 }))).alerts[0]?.unread, false, 'read just past it');

      clock.at = created + 4_999;
      assert.deepEqual((await store.claimDeliveries(claimRequest({ kinds: [], giveUpAfterMs: 5_000 }))).gaveUp, []);
      assert.deepEqual([(await deliveryRow(store, 'dlv_000001')).status, (await deliveryRow(store, 'dlv_000002')).status], ['sending', 'pending'], 'not yet given up');
      clock.at = created + 5_000;
      assert.deepEqual((await store.claimDeliveries(claimRequest({ kinds: [], giveUpAfterMs: 5_000 }))).gaveUp, [
        { channelId: 'ach_mail', channelKind: 'email', error: 'expired', count: 1 },
        { channelId: 'ach_slack', channelKind: 'slack', error: 'interrupted', count: 1 },
      ]);
      const interrupted = await deliveryRow(store, 'dlv_000001');
      const expired = await deliveryRow(store, 'dlv_000002');
      assert.deepEqual([interrupted.status, interrupted.lastError, interrupted.finishedAt], ['failed', 'interrupted', clock.at], 'a lapsed send at the age was cut off');
      assert.deepEqual([expired.status, expired.lastError, expired.finishedAt], ['failed', 'expired', clock.at]);
    }));
  });
}
