import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, it } from 'vitest';
import {
  SPEND_ALERT_COLUMNS,
  SPEND_ALERT_DELIVERY_COLUMNS,
  SpendAlertStoreUnavailableError,
  decodeSpendAlertCursor,
  pendingSpendAlertDelivery,
  spendAlertDeliveryRowValues,
  spendAlertOf,
  spendAlertRowValues,
  type SpendAlertClaimRequest,
  type SpendAlertDeliveryDraft,
} from '@tokedex/ports';
import { conformanceCrossing, describeSpendAlertStoreConformance } from '@tokedex/ports/conformance';
import { loadDatabaseSync } from '../../sqlite/load-database-sync.js';
import { runNamespacedSqliteMigrations } from '../../sqlite/namespaced-migrations.js';
import { openSqliteAccessStore } from './sqlite-access-store.js';
import {
  CLAIMABLE_SQL,
  DUE_PROBE_SQL,
  EXPIRED_PROBE_SQL,
  EXPIRE_SQL,
  INTERRUPTED_PROBE_SQL,
  INTERRUPT_SQL,
  SPEND_ALERT_LIST_SCAN,
  SPEND_ALERT_SQLITE_MIGRATIONS,
  deliveriesSql,
  listAlertsSql,
  listScanEndSql,
  openSqliteSpendAlertStore,
} from './sqlite-spend-alert-store.js';
import { openSqliteSpendStore } from './sqlite-spend-store.js';

const root = mkdtempSync(join(tmpdir(), 'aa-spend-alert-store-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let files = 0;
const freshPath = () => join(root, `store-${(files += 1)}`, 'access.sqlite');

describeSpendAlertStoreConformance('sqlite', { clock: 'injected', open: async (now) => openSqliteSpendAlertStore({ path: freshPath(), now }) });

const slack = (deliveryId: string, channelId: string, maxAttempts = 10): SpendAlertDeliveryDraft =>
  ({ deliveryId, channelId, channelKind: 'slack', recipientKind: 'endpoint', recipient: 'endpoint', minThreshold: 0, maxAttempts });
const claimRequest = (overrides: Partial<SpendAlertClaimRequest> = {}): SpendAlertClaimRequest =>
  ({ owner: 'replica-a', kinds: ['email', 'slack'], limit: 50, perChannelLimit: 50, leaseMs: 60_000, giveUpAfterMs: 86_400_000, ...overrides });

describe('sqlite spend alert store', () => {
  it('shares the access store file, under its own migration history', async () => {
    const path = freshPath();
    const access = await openSqliteAccessStore({ path });
    const spend = await openSqliteSpendStore({ path });
    const alerts = await openSqliteSpendAlertStore({ path });
    await alerts.recordCrossing(conformanceCrossing());
    for (const store of [access, spend, alerts]) await store.close();
    const DatabaseSync = await loadDatabaseSync();
    const db = new DatabaseSync(path);
    try {
      assert.deepEqual(db.prepare('SELECT namespace, name FROM aa_migrations ORDER BY namespace').all().map((row) => ({ ...row })), [
        { namespace: 'access', name: '0001_access_store' },
        { namespace: 'access', name: '0002_key_provider_limits' },
        { namespace: 'alerts', name: '0001_spend_alerts' },
        { namespace: 'alerts', name: '0002_person_budgets' },
        { namespace: 'alerts', name: '0003_model_budgets' },
        { namespace: 'limits', name: '0001_spend_ledger' },
        { namespace: 'limits', name: '0002_member_scope' },
        { namespace: 'limits', name: '0003_model_scope' },
        { namespace: 'limits', name: '0004_provider_key' },
        { namespace: 'limits', name: '0005_reprice' },
      ]);
    } finally {
      db.close();
    }
  });

  it('opens again over what it holds, keeping when it was installed and every mark', async () => {
    const path = freshPath();
    const clock = { at: Date.UTC(2026, 2, 11, 16) };
    const installedAt = clock.at;
    const first = await openSqliteSpendAlertStore({ path, now: () => clock.at });
    const { alert } = await first.recordCrossing(conformanceCrossing({ thresholds: [50, 75] }));
    await first.close();
    clock.at += 60_000;
    const second = await openSqliteSpendAlertStore({ path, now: () => clock.at });
    try {
      assert.deepEqual(await second.meta(), { installedAt });
      assert.deepEqual((await second.listAlerts({ readerId: 'master', unreadHorizonMs: 86_400_000, limit: 10 })).alerts.map((entry) => entry.alertId), [alert!.alertId]);
      assert.deepEqual(await second.recordCrossing(conformanceCrossing({ alertId: 'alr_000002', thresholds: [50, 75] })), { marked: [50, 75], seenNanoUsd: 7_500_000_000 }, 'a restart never alerts a threshold again');
    } finally {
      await second.close();
    }
    const DatabaseSync = await loadDatabaseSync();
    const db = new DatabaseSync(path);
    try {
      assert.deepEqual(db.prepare("SELECT name FROM aa_migrations WHERE namespace = 'alerts'").all().map((row) => ({ ...row })), [{ name: '0001_spend_alerts' }, { name: '0002_person_budgets' }, { name: '0003_model_budgets' }]);
    } finally {
      db.close();
    }
  });


  it('upgrades a store made before model budgets, keeping every alert, a person\'s included, with its deliveries and reads', async () => {
    const path = freshPath();
    mkdirSync(dirname(path), { recursive: true });
    const DatabaseSync = await loadDatabaseSync();
    const old = new DatabaseSync(path);
    old.exec('PRAGMA foreign_keys = ON');
    runNamespacedSqliteMigrations(old, 'alerts', SPEND_ALERT_SQLITE_MIGRATIONS.slice(0, 2));
    // A person's alert, its delivery and a read, as the second schema holds them.
    const draft = conformanceCrossing({
      budgetId: 'bud_dana',
      scope: { kind: 'member', id: 'ws_support:usr_dana' },
      subject: { target: { kind: 'user', id: 'usr_dana', within: { kind: 'workspace', id: 'ws_support' } }, appliesVia: 'explicit', workspaceId: 'ws_support', budgetWorkspaceId: 'ws_support', keyOwnerUserId: 'usr_dana', names: { workspace: 'Support', key: null, person: 'Dana' } },
      deliveries: [slack('dlv_000001', 'ach_slack')],
    });
    const alert = spendAlertOf(draft, { crossed: [50], createdAt: draft.observedAt });
    const row = (values: object, columns: readonly string[]) => columns.map((column) => (values as Record<string, string | number | null>)[column] ?? null);
    const insert = (table: string, columns: readonly string[]) => old.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
    insert('aa_alerts', SPEND_ALERT_COLUMNS).run(...row(spendAlertRowValues(alert), SPEND_ALERT_COLUMNS));
    insert('aa_alert_deliveries', SPEND_ALERT_DELIVERY_COLUMNS).run(...row(spendAlertDeliveryRowValues(pendingSpendAlertDelivery(alert, draft.deliveries[0]!)), SPEND_ALERT_DELIVERY_COLUMNS));
    old.prepare('INSERT INTO aa_alert_reads (reader_id, alert_id, read_at) VALUES (?, ?, ?)').run('master', alert.alertId, draft.observedAt);
    old.close();

    const upgraded = await openSqliteSpendAlertStore({ path, now: () => draft.observedAt });
    try {
      assert.deepEqual((await upgraded.listAlerts({ readerId: 'master', unreadHorizonMs: 86_400_000, limit: 10 })).alerts.map((entry) => [entry.alertId, entry.subject.names.person, entry.unread]), [[alert.alertId, 'Dana', false]]);
      assert.deepEqual((await upgraded.listDeliveries({ alertId: alert.alertId, limit: 10 })).deliveries.map((entry) => entry.deliveryId), ['dlv_000001']);
      const model = conformanceCrossing({
        alertId: 'alr_000002',
        budgetId: 'bud_lark',
        scope: { kind: 'model', id: 'ws_support:acme/lark-2:preview' },
        subject: { target: { kind: 'model', id: 'acme/lark-2:preview', within: { kind: 'workspace', id: 'ws_support' } }, appliesVia: 'explicit', workspaceId: 'ws_support', budgetWorkspaceId: 'ws_support', keyOwnerUserId: null, names: { workspace: 'Support', key: null } },
      });
      assert.ok((await upgraded.recordCrossing(model)).alert, 'a model\'s budget is recorded once upgraded');
    } finally {
      await upgraded.close();
    }
    const db = new DatabaseSync(path);
    try {
      assert.deepEqual(db.prepare('PRAGMA foreign_key_list(aa_alert_deliveries)').all().map((entry) => (entry as { table: string }).table), ['aa_alerts']);
      assert.deepEqual(db.prepare('PRAGMA foreign_key_list(aa_alert_reads)').all().map((entry) => (entry as { table: string }).table), ['aa_alerts']);
      assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE '%_next'").all(), []);
    } finally {
      db.close();
    }
  });

  it('finds an idle outbox without the write lock, and takes it only when something is due', async () => {
    const path = freshPath();
    const store = await openSqliteSpendAlertStore({ path });
    const DatabaseSync = await loadDatabaseSync();
    const other = new DatabaseSync(path);
    try {
      // Nothing due: one row sent, one held by a live lease.
      await store.recordCrossing(conformanceCrossing({ deliveries: [slack('dlv_000001', 'ach_a'), slack('dlv_000002', 'ach_b')] }));
      const claimed = (await store.claimDeliveries(claimRequest())).claimed;
      await store.completeDelivery({ deliveryId: 'dlv_000001', token: claimed.find((entry) => entry.delivery.deliveryId === 'dlv_000001')!.token }, { kind: 'sent', status: 200 });
      other.exec('BEGIN IMMEDIATE');
      assert.deepEqual((await store.claimDeliveries(claimRequest())).claimed, []);
      other.exec('ROLLBACK');

      await store.recordCrossing(conformanceCrossing({ alertId: 'alr_000002', budgetId: 'bud_two', deliveries: [slack('dlv_000003', 'ach_a')] }));
      other.exec('BEGIN IMMEDIATE');
      await assert.rejects(store.claimDeliveries(claimRequest()), SpendAlertStoreUnavailableError, 'a due row needs the write lock, which another connection holds');
      other.exec('ROLLBACK');
      assert.deepEqual((await store.claimDeliveries(claimRequest())).claimed.map((entry) => entry.delivery.deliveryId), ['dlv_000003']);
    } finally {
      other.close();
      await store.close();
    }
  });

  it('leaves the write lock alone when only kinds it cannot send are due', async () => {
    const path = freshPath();
    const store = await openSqliteSpendAlertStore({ path });
    const DatabaseSync = await loadDatabaseSync();
    const other = new DatabaseSync(path);
    try {
      // A replica whose mail server was taken away: its email rows are due, and stay due until they expire.
      await store.recordCrossing(conformanceCrossing({ deliveries: [{ ...slack('dlv_000001', 'ach_mail'), channelKind: 'email', recipientKind: 'address', recipient: `address:${'ab'.repeat(32)}` }] }));
      other.exec('BEGIN IMMEDIATE');
      assert.deepEqual(await store.claimDeliveries(claimRequest({ kinds: ['slack'] })), { claimed: [], gaveUp: [] });
      other.exec('ROLLBACK');
    } finally {
      other.close();
      await store.close();
    }
  });

  it('plans every poll, give-up, claim and listing as a search of what it acts on, never a walk of everything kept', async () => {
    const path = freshPath();
    await (await openSqliteSpendAlertStore({ path })).close();
    const DatabaseSync = await loadDatabaseSync();
    const db = new DatabaseSync(path);
    const plan = (sql: string, parameters: Record<string, string | number>) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(parameters) as { detail: string }[]).map((row) => row.detail);
    const at = { at: 1, agedBefore: 1 };
    try {
      const outbox: readonly [string, Record<string, string | number>][] = [
        [DUE_PROBE_SQL, { at: 1, kinds: '["slack"]' }],
        [EXPIRED_PROBE_SQL, { agedBefore: 1 }],
        [INTERRUPTED_PROBE_SQL, at],
        [EXPIRE_SQL, { ...at, batch: 500 }],
        [INTERRUPT_SQL, { ...at, batch: 500 }],
        [CLAIMABLE_SQL, { ...at, kinds: '["slack"]', held: '{}', perChannelLimit: 2, limit: 4 }],
        [deliveriesSql({ alertId: true, channelId: false, cursor: true }), { alertId: 'alr_1', afterCreatedAt: 1, afterId: 'dlv_1', limit: 10 }],
        [deliveriesSql({ alertId: false, channelId: true, cursor: false }), { channelId: 'ach_1', limit: 10 }],
        [deliveriesSql({ alertId: true, channelId: true, cursor: false }), { alertId: 'alr_1', channelId: 'ach_1', limit: 10 }],
      ];
      for (const [sql, parameters] of outbox) {
        const steps = plan(sql, parameters);
        assert.ok(steps.some((step) => step.startsWith('SEARCH aa_alert_deliveries USING')), steps.join(' | '));
        assert.ok(steps.every((step) => !/^SCAN aa_alert_deliveries\b/.test(step)), steps.join(' | '));
      }
      for (const cursor of [false, true]) {
        for (const unreadOnly of [false, true]) {
          for (const prefilter of [undefined, [{ targetKinds: ['workspace', 'each'], budgetWorkspaceIds: ['ws_1'] }, { keyOwnerUserIds: ['usr_1'] }]] as const) {
            const bounds = { scan: 10, ...(cursor ? { afterCreatedAt: 1, afterId: 'alr_1' } : {}), ...(unreadOnly ? { unreadSince: 1 } : {}) };
            const { sql, parameters } = listAlertsSql({ cursor, unreadOnly, ...(prefilter === undefined ? {} : { prefilter: prefilter as never }) });
            const steps = plan(sql, { ...parameters, ...bounds, reader: 'usr_1', limit: 10 });
            const label = `${JSON.stringify({ cursor, unreadOnly, prefilter })}: ${steps.join(' | ')}`;
            // The recent rows drive it, each alert found by its key; never the prefilter's indexes, and nothing sorted.
            assert.ok(steps.some((step) => /^(SCAN|SEARCH) aa_alerts USING COVERING INDEX aa_alerts_recent/.test(step)), label);
            assert.ok(steps.indexOf('SCAN e') < steps.findIndex((step) => step.startsWith('SEARCH a USING INDEX sqlite_autoindex_aa_alerts')), label);
            assert.ok(steps.every((step) => !step.includes('MULTI-INDEX OR') && !step.includes('TEMP B-TREE')), label);
            if (unreadOnly) assert.ok(steps.some((step) => /aa_alerts_recent \(created_at>\?/.test(step)), `the horizon bounds the walk: ${label}`);
            assert.ok(plan(listScanEndSql({ cursor, unreadOnly }), bounds).every((step) => step.includes('aa_alerts_recent')), label);
          }
        }
      }
    } finally {
      db.close();
    }
  });

  it('walks at most a bounded number of rows per inbox page, so a reader who may see few alerts never holds the event loop', async () => {
    const path = freshPath();
    const clock = { at: Date.UTC(2026, 2, 11, 16) };
    const store = await openSqliteSpendAlertStore({ path, now: () => clock.at });
    const DatabaseSync = await loadDatabaseSync();
    const db = new DatabaseSync(path);
    const total = 100_000;
    try {
      // A busy install: a per-key default raising alerts in one workspace,
      // and, oldest of all, three about the workspace this reader may read.
      const insert = db.prepare(`INSERT INTO aa_alerts (alert_id, created_at, observed_at, detected_by, budget_id, budget_window, window_start, window_end, scope_kind, scope_id,
          threshold, crossed, budget_thresholds, spent_nano_usd, limit_nano_usd, exhausted, applies_via, target_kind, target, workspace_id, budget_workspace_id, key_owner_user_id, names)
        VALUES ($id, $at, $at, 'replica-a', 'bud_x', 'day', 0, 86400000, 'key', 'key_x', 50, '[50]', '[50]', 1, 2, 0, 'default', 'each', '{"kind":"each","member":"key"}', $ws, $ws, NULL, '{"workspace":null,"key":null}')`);
      db.exec('BEGIN');
      for (let index = 0; index < total; index += 1) {
        insert.run({ id: `alr_${String(index).padStart(8, '0')}`, at: clock.at - (total - index) * 60_000, ws: index < 3 ? 'ws_mine' : 'ws_busy' });
      }
      db.exec('COMMIT');
      const prefilter = [{ targetKinds: ['each' as const], budgetWorkspaceIds: ['ws_mine'] }];
      const page = await store.listAlerts({ readerId: 'usr_1', prefilter, unreadHorizonMs: 30 * 86_400_000, limit: 100 });
      assert.deepEqual(page.alerts, [], 'nothing it may see among the newest rows');
      const walked = db.prepare(`SELECT created_at, alert_id FROM aa_alerts ORDER BY created_at DESC, alert_id DESC LIMIT 1 OFFSET ${SPEND_ALERT_LIST_SCAN - 1}`).get() as { created_at: number; alert_id: string };
      assert.deepEqual(decodeSpendAlertCursor(page.nextCursor!), { createdAt: walked.created_at, id: walked.alert_id }, 'the page stopped at its walk\'s end, and goes on from there');
      // Paged to the end, every row it may see is found, a bounded walk at a time.
      const found: string[] = [];
      let cursor: string | undefined = page.nextCursor;
      let calls = 1;
      while (cursor !== undefined) {
        const next = await store.listAlerts({ readerId: 'usr_1', prefilter, unreadHorizonMs: 30 * 86_400_000, cursor, limit: 100 });
        found.push(...next.alerts.map((alert) => alert.alertId));
        cursor = next.nextCursor;
        calls += 1;
      }
      assert.deepEqual(found, ['alr_00000002', 'alr_00000001', 'alr_00000000']);
      // A walk that ends full needs one more call to learn nothing follows.
      assert.equal(calls, Math.floor(total / SPEND_ALERT_LIST_SCAN) + 1);
      // Unread, it walks only the horizon: thirty days of one row a minute.
      let unreadCalls = 0;
      cursor = undefined;
      do {
        const next = await store.listAlerts({ readerId: 'usr_1', prefilter, unreadOnly: true, unreadHorizonMs: 30 * 86_400_000, limit: 100, ...(cursor === undefined ? {} : { cursor }) });
        assert.deepEqual(next.alerts, []);
        cursor = next.nextCursor;
        unreadCalls += 1;
      } while (cursor !== undefined);
      assert.equal(unreadCalls, Math.floor((30 * 24 * 60) / SPEND_ALERT_LIST_SCAN) + 1);
    } finally {
      db.close();
      await store.close();
    }
  });

  it('puts back what a stopped process left sending: due at once, or cut off at its last attempt', async () => {
    const path = freshPath();
    const clock = { at: Date.UTC(2026, 2, 11, 16) };
    const first = await openSqliteSpendAlertStore({ path, now: () => clock.at });
    await first.recordCrossing(conformanceCrossing({ deliveries: [slack('dlv_000001', 'ach_last', 1), slack('dlv_000002', 'ach_more', 3)] }));
    const claimed = (await first.claimDeliveries(claimRequest({ leaseMs: 120_000 }))).claimed;
    assert.equal(claimed.length, 2);
    await first.close();

    clock.at += 5_000;
    const reopened = clock.at;
    const second = await openSqliteSpendAlertStore({ path, now: () => clock.at });
    try {
      const rows = new Map((await second.listDeliveries({ limit: 10 })).deliveries.map((row) => [row.deliveryId, row]));
      const last = rows.get('dlv_000001')!;
      assert.deepEqual([last.status, last.attempts, last.lastError, last.finishedAt], ['failed', 1, 'interrupted', reopened]);
      const more = rows.get('dlv_000002')!;
      assert.deepEqual([more.status, more.attempts, more.nextAttemptAt, more.finishedAt], ['pending', 1, reopened, null], 'due at once, not when the lease would have run out');
      const stale = claimed.find((entry) => entry.delivery.deliveryId === 'dlv_000002')!;
      assert.equal(await second.completeDelivery({ deliveryId: 'dlv_000002', token: stale.token }, { kind: 'sent' }), false, 'the stopped process\'s claim is fenced off');
      const [again] = (await second.claimDeliveries(claimRequest())).claimed;
      assert.deepEqual([again?.delivery.deliveryId, again?.delivery.attempts], ['dlv_000002', 2]);
    } finally {
      await second.close();
    }
  });

  it('refuses a taken id as the reference does, and never claims a row that has used its attempts', async () => {
    const path = freshPath();
    const store = await openSqliteSpendAlertStore({ path });
    const DatabaseSync = await loadDatabaseSync();
    const other = new DatabaseSync(path);
    try {
      await store.recordCrossing(conformanceCrossing({ deliveries: [slack('dlv_000001', 'ach_slack', 2), slack('dlv_000002', 'ach_other', 2)] }));
      await assert.rejects(store.recordCrossing(conformanceCrossing({ budgetId: 'bud_two' })), TypeError, 'an error the evaluator reads as this crossing\'s fault');
      await assert.rejects(store.recordCrossing(conformanceCrossing({ alertId: 'alr_000002', budgetId: 'bud_three', deliveries: [slack('dlv_000001', 'ach_slack')] })), TypeError);
      // Pending at its cap, which no completion leaves behind: the sweep ends
      // only lapsed sends at the cap, so the claim's own guard must hold.
      other.prepare("UPDATE aa_alert_deliveries SET attempts = 2 WHERE delivery_id = 'dlv_000001'").run();
      assert.deepEqual((await store.claimDeliveries(claimRequest())).claimed.map((entry) => entry.delivery.deliveryId), ['dlv_000002']);
      const [row] = (await store.listDeliveries({ channelId: 'ach_slack', limit: 1 })).deliveries;
      assert.deepEqual([row?.status, row?.attempts], ['pending', 2]);
    } finally {
      other.close();
      await store.close();
    }
  });

});
