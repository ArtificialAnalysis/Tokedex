import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { RowAsRead } from './access-store-rows.js';
import { conformanceCrossing } from './conformance/spend-alerts.js';
import {
  SPEND_ALERT_COLUMNS,
  SPEND_ALERT_DELIVERY_COLUMNS,
  completeSpendAlertDelivery,
  decodeSpendAlertCursor,
  encodeSpendAlertCursor,
  parseSpendAlertRecipient,
  pendingSpendAlertDelivery,
  spendAlertAddressRecipient,
  spendAlertDeliveryFromRow,
  spendAlertDeliveryRowValues,
  spendAlertFromRow,
  spendAlertOf,
  spendAlertRowValues,
  spendAlertUserRecipient,
  type SpendAlertDeliveryRowValues,
  type SpendAlertRowValues,
} from './spend-alert-rows.js';

// Both SQL backends write these row values and read their rows back through
// these mappers, so the one place a record could round-trip differently is
// what each driver hands back: SQLite returns JSON as text and booleans as
// integers; pg parses jsonb and booleans, and returns int8 as text.

const alert = spendAlertOf(conformanceCrossing({
  thresholds: [50, 75],
  exhausted: true,
  scope: { kind: 'key', id: 'key_ci' },
  subject: {
    target: { kind: 'each', member: 'key', within: { kind: 'workspace', id: 'ws_support' } },
    appliesVia: 'default',
    workspaceId: 'ws_support',
    budgetWorkspaceId: 'ws_support',
    keyOwnerUserId: 'usr_dana',
    names: { workspace: 'Support', key: 'ci "nightly"' },
  },
}), { crossed: [75, 50], createdAt: 1_773_244_800_123 });

function asPg<T extends object>(row: T, json: readonly (keyof T)[], booleans: readonly (keyof T)[]): RowAsRead<T> {
  const read: Record<string, unknown> = {};
  for (const [column, value] of Object.entries(row)) {
    if (json.includes(column as keyof T)) read[column] = JSON.parse(value as string);
    else if (booleans.includes(column as keyof T)) read[column] = value === 1;
    else read[column] = typeof value === 'number' ? String(value) : value;
  }
  return read as RowAsRead<T>;
}

describe('spend alert rows', () => {
  it('round-trip an alert as SQLite and as pg return it', () => {
    assert.deepEqual([alert.threshold, alert.crossed, alert.windowEnd], [75, [50, 75], Date.UTC(2026, 3, 1)]);
    const row = spendAlertRowValues(alert);
    assert.deepEqual(Object.keys(row), [...SPEND_ALERT_COLUMNS], 'the row is the columns, in table order');
    assert.deepEqual([row.target_kind, row.exhausted, row.window_end], ['each', 1, Date.UTC(2026, 3, 1)]);
    assert.deepEqual(spendAlertFromRow(row, (value) => JSON.parse(value as string)), alert);
    const pg = asPg<SpendAlertRowValues>(row, ['crossed', 'budget_thresholds', 'target', 'names'], ['exhausted']);
    assert.deepEqual(spendAlertFromRow(pg, (value) => value), alert);
    const total = spendAlertOf(conformanceCrossing({ window: 'total', windowStart: 0 }), { crossed: [50], createdAt: 1 });
    assert.deepEqual(spendAlertFromRow(spendAlertRowValues({ ...total, exhausted: false }), (value) => JSON.parse(value as string)), { ...total, exhausted: false });
  });


  it('round-trip a delivery through each of its states', () => {
    const pending = pendingSpendAlertDelivery(alert, { deliveryId: 'dlv_000001', channelId: 'ach_mail', channelKind: 'email', recipientKind: 'user', recipient: spendAlertUserRecipient('usr_dana'), minThreshold: 50, maxAttempts: 3 });
    const sending = { ...pending, status: 'sending' as const, attempts: 1, nextAttemptAt: alert.createdAt + 60_000 };
    const retried = completeSpendAlertDelivery(sending, { kind: 'retry', error: 'smtp_unavailable', status: 421, delayMs: 30_000 }, alert.createdAt + 5);
    for (const delivery of [pending, retried]) {
      const row = spendAlertDeliveryRowValues(delivery);
      assert.deepEqual(Object.keys(row), [...SPEND_ALERT_DELIVERY_COLUMNS]);
      assert.deepEqual(spendAlertDeliveryFromRow(row), delivery);
      assert.deepEqual(spendAlertDeliveryFromRow(asPg<SpendAlertDeliveryRowValues>(row, [], [])), delivery);
    }
    assert.deepEqual([retried.status, retried.nextAttemptAt, retried.lastError, retried.lastStatus], ['pending', alert.createdAt + 30_005, 'smtp_unavailable', 421]);
    const claimed = spendAlertDeliveryRowValues(sending, { owner: 'replica-a', token: 'token-1' });
    assert.deepEqual([claimed.claim_owner, claimed.claim_token], ['replica-a', 'token-1']);
  });


});

describe('spend alert recipients', () => {
  it('store a person by id, an address only by its hash, and a Slack channel as its endpoint', () => {
    const hash = '0f'.repeat(32);
    assert.deepEqual(parseSpendAlertRecipient(spendAlertUserRecipient('usr_dana')), { kind: 'user', userId: 'usr_dana' });
    assert.deepEqual(parseSpendAlertRecipient(spendAlertAddressRecipient(hash)), { kind: 'address', sha256: hash });
    assert.deepEqual(parseSpendAlertRecipient('endpoint'), { kind: 'endpoint' });
    for (const raw of ['dana@example.com', 'address:dana@example.com', `address:${hash.toUpperCase()}`, 'user:', 'user:has space', 'endpoint:x']) {
      assert.equal(parseSpendAlertRecipient(raw), undefined, raw);
    }
  });
});

describe('spend alert cursors', () => {
  it('round-trip a page position and refuse one this store did not issue', () => {
    const cursor = encodeSpendAlertCursor({ createdAt: 12, id: 'alr_000001' });
    assert.deepEqual(decodeSpendAlertCursor(cursor), { createdAt: 12, id: 'alr_000001' });
    for (const forged of ['e30', '%%%', encodeSpendAlertCursor({ createdAt: 1.5, id: 'alr_1' }), encodeSpendAlertCursor({ createdAt: 1, id: 'has space' })]) {
      assert.throws(() => decodeSpendAlertCursor(forged), TypeError);
    }
  });
});
