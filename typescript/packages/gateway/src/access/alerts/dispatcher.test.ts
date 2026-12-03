// Delivering alerts through the assembled root, to Slack (mocked in-process)
// and an SMTP server on loopback: what each reply means for a delivery, the
// backoff between tries, what is judged again before a send, a dead
// replica's lease taken over, faults of a replica's own handed back unspent,
// and a shutdown that ends within five seconds.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'vitest';
import { InMemoryKeyWrapper, type KeyWrapper } from '@tokedex/credential-envelope';
import { createInMemorySpendAlertStore, type SpendAlert, type SpendAlertDelivery, type SpendAlertStore } from '@tokedex/ports';
import { MASTER } from '../access.fixtures.js';
import { ADMIN_USER, PLANE_ENV, T0, accessHarness, assignmentEntity, seedIdentity, signIn, userEntity, type AccessHarness } from '../control-plane.fixtures.js';
import { ALERT_CHANNEL_KIND, LIMITS_NAMESPACE } from '../../limits/entities.js';
import { createSpendAlertDispatcher, backoffMs, GIVE_UP_AFTER_MS } from './dispatcher.js';
import { slackHookUrl, slackMessageOf, startSlackMock, startStubSmtp, type SlackMock, type StubSmtp, type StubSmtpOptions } from './alerts.fixtures.js';
import type { SpendAlertsOptions } from './plane.js';
import { createSlackSender } from './slack.js';

type Body = Record<string, unknown>;

const USD = 1_000_000_000;
const VAL: `usr_${string}` = 'usr_01J9ZX0000000000000000VA01';
const REMOVED: `usr_${string}` = 'usr_01J9ZX0000000000000000RM01';
const CLAIMANT: `usr_${string}` = 'usr_01J9ZX0000000000000000CM01';
const FAST_SLACK = { totalMs: 800 };
const HOOK_TOKEN = 'canaryHookToken91e0';
const HOOK_URL = slackHookUrl(HOOK_TOKEN);
const FAST_EMAIL = { connectionMs: 500, greetingMs: 500, socketMs: 500, sendMs: 1_000 };

interface Rig {
  readonly h: AccessHarness;
  readonly store: SpendAlertStore;
  readonly slack: SlackMock;
  readonly smtp: StubSmtp;
  readonly wrapper: KeyWrapper & { broken: boolean };
  /** A channel created by the owner, signed in just now. */
  channel(body: Body): Promise<{ readonly id: string }>;
  /** A change to a channel by the owner, signed in just now. */
  change(method: 'PATCH' | 'DELETE', id: string, body?: Body): Promise<void>;
  /** A new org budget past its 50% threshold, and the alert it raises. */
  raise(): Promise<SpendAlert>;
  deliveries(alertId: string): Promise<readonly SpendAlertDelivery[]>;
  close(): Promise<void>;
}

async function rig(options: { readonly smtp?: StubSmtpOptions; readonly env?: Readonly<Record<string, string>>; readonly alerts?: SpendAlertsOptions } = {}): Promise<Rig> {
  const slack = startSlackMock();
  const smtp = await startStubSmtp(options.smtp);
  let clock = (): number => T0;
  const store = createInMemorySpendAlertStore({ now: () => clock() });
  const inner = new InMemoryKeyWrapper();
  const wrapper = {
    broken: false,
    generateDataKey: (context: Record<string, string>) => inner.generateDataKey(context),
    unwrapDataKey(wrapped: Uint8Array, context: Record<string, string>) {
      return this.broken ? Promise.reject(new Error('the key file at /var/lib/kek-sentinel-path could not be read')) : inner.unwrapDataKey(wrapped, context);
    },
  };
  const h = await accessHarness({
    seed: async (access) => {
      await seedIdentity(access);
      await access.commit(randomUUID(), [
        { op: 'put_entity', entity: userEntity(VAL, 'Val'), expectedRevision: null },
        { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000VA01', VAL, 'viewer'), expectedRevision: null },
      ]);
    },
    alertStore: store,
    planeEnv: {
      ...PLANE_ENV,
      TOKEDEX_SMTP_HOST: '127.0.0.1',
      TOKEDEX_SMTP_PORT: String(smtp.port),
      TOKEDEX_SMTP_TLS: 'none',
      TOKEDEX_SMTP_FROM: 'Spend Alerts <alerts@example.test>',
      ...options.env,
    },
    alerts: { keyWrapper: () => wrapper, slackDispatcher: slack.dispatcher, slackTimeouts: FAST_SLACK, emailTimeouts: FAST_EMAIL, random: () => 0.5, ...options.alerts },
  });
  clock = () => h.now;
  let budgets = 0;
  const request = async (method: string, path: string, body?: Body): Promise<Body> => {
    const page = await signIn(h, ADMIN_USER);
    const response = await h.request(`/control/v1${path}`, { method, headers: page, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    assert.ok(response.status < 300, `${method} ${path}: ${response.status} ${text} ${h.warnings.join(' | ')}`);
    return (text === '' ? {} : JSON.parse(text)) as Body;
  };
  return {
    h,
    store,
    slack,
    smtp,
    wrapper,
    async channel(body) {
      return { id: String((await request('POST', '/alert-channels', body))['id']) };
    },
    async change(method, id, body) {
      await request(method, `/alert-channels/${id}`, body);
    },
    async raise() {
      // Each budget a window of its own kind is not needed: a new budget is a new dedup key.
      budgets += 1;
      await h.runtime.service.mutate(MASTER, {
        action: 'budget.create',
        resource: { type: 'budget', id: 'bud_pending' },
        plan: (tx) => tx.budgets.put({ target: { kind: 'org' }, window: (['month', 'week', 'day', 'total'] as const)[budgets - 1]!, limitNanoUsd: 10 * USD, unknownPrice: 'block', alertThresholds: [50], note: null }, { policy: true }),
      });
      h.runtime.limits.ledger.settle({ settlementId: `dispatch-${budgets}`, kind: 'attempt', admittedAt: h.now, settledAt: h.now, scopes: [{ kind: 'org', id: 'org_default' }], costNanoUsd: 6 * USD, pricing: 'priced' });
      const before = new Set((await store.listAlerts({ readerId: 'master', unreadHorizonMs: 0, limit: 500 })).alerts.map((alert) => alert.alertId));
      assert.equal((await h.plane.alerts.evaluateNow()).alerts, 1);
      return (await store.listAlerts({ readerId: 'master', unreadHorizonMs: 0, limit: 500 })).alerts.find((alert) => !before.has(alert.alertId))!;
    },
    deliveries: async (alertId) => (await store.listDeliveries({ alertId, limit: 100 })).deliveries,
    async close() {
      await h.close();
      await slack.close();
      await smtp.close();
    },
  };
}

/** A message's text as written: quoted-printable undone. */
function textOf(data: string): string {
  const [head = '', ...rest] = data.split('\r\n\r\n');
  const body = rest.join('\r\n\r\n');
  return /^Content-Transfer-Encoding: quoted-printable$/im.test(head)
    ? Buffer.from(body.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))), 'latin1').toString('utf8')
    : body;
}

async function until(condition: () => boolean, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function withBody<T extends { readonly body: object }>(entity: T, changes: Record<string, unknown>): T {
  return { ...entity, body: { ...entity.body, ...changes } };
}


function only<T>(rows: readonly T[]): T {
  assert.equal(rows.length, 1);
  return rows[0]!;
}

describe('spend alerts: the backoff', () => {
  it('waits 30 s, tripling, at most two hours, ±20 %, and never sooner than Retry-After allows', () => {
    const middle = () => 0.5;
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 10].map((attempts) => backoffMs(attempts, middle) / 1_000), [30, 90, 270, 810, 2_430, 7_200, 7_200, 7_200]);
    assert.equal(backoffMs(1, () => 0), 24_000);
    assert.equal(backoffMs(1, () => 1), 36_000);
    assert.equal(backoffMs(9, () => 1), 8_640_000);
    assert.equal(backoffMs(1, middle, 120_000), 120_000);
    assert.equal(backoffMs(3, middle, 10_000), 270_000, 'a Retry-After shorter than the backoff does not hurry it');
    assert.equal(backoffMs(1, middle, 10_800_000), 10_800_000, 'the cap on internal backoff does not shorten the receiver wait');
  });
});

/** A dispatcher of its own beside the plane's, as another replica's would be. */
function replica(r: Rig, owner: string, overrides: Partial<Parameters<typeof createSpendAlertDispatcher>[0]> = {}) {
  const slack = createSlackSender({ dispatcher: r.slack.dispatcher });
  const dispatcher = createSpendAlertDispatcher({
    service: r.h.runtime.service, store: r.store, keyWrapper: () => r.wrapper, slack, email: null, owner,
    publicOrigin: null, propagationBoundMs: 0, sendCapMs: { slack: 800, email: 1_000 }, now: () => r.h.now, warn: () => undefined,
    ...overrides,
  });
  return { dispatcher, close: async () => {
    await dispatcher.close();
    await slack.close();
  } };
}

describe('spend alerts: claiming', () => {
  it('claims again for a slot that frees as a claim round ends, so a backlog never waits for the next kick', async () => {
    const pending = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((settle) => (resolve = settle));
      return { promise, resolve };
    };
    const claims: { readonly limit: number; readonly answer: ReturnType<typeof pending<{ claimed: unknown[]; gaveUp: unknown[] }>> }[] = [];
    const completions: ReturnType<typeof pending<void>>[] = [];
    let rows = 0;
    // A row whose connection this replica does not know of, so it is completed without a send.
    const row = () => {
      rows += 1;
      return { token: `t${rows}`, alert: {}, delivery: { deliveryId: `d${rows}`, channelId: `ach_${rows}`, channelKind: 'slack', attempts: 1, maxAttempts: 10, recipientKind: 'endpoint' } };
    };
    const store = {
      claimDeliveries(request: { readonly limit: number }) {
        const answer = pending<{ claimed: unknown[]; gaveUp: unknown[] }>();
        claims.push({ limit: request.limit, answer });
        return answer.promise;
      },
      completeDelivery() {
        const completion = pending<void>();
        completions.push(completion);
        return completion.promise;
      },
    } as unknown as SpendAlertStore;
    const service = { store: { getEntity: async () => undefined }, model: () => ({}), syncedAt: () => 0 } as unknown as Parameters<typeof createSpendAlertDispatcher>[0]['service'];
    const dispatcher = createSpendAlertDispatcher({
      service,
      store,
      keyWrapper: () => new InMemoryKeyWrapper(),
      slack: {} as never,
      email: null,
      owner: 'claiming',
      publicOrigin: null,
      propagationBoundMs: 0,
      sendCapMs: { slack: 1_000, email: 1_000 },
      now: () => T0,
      warn: () => undefined,
    });
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    dispatcher.kick();
    await settle();
    // Every slot filled: a backlog.
    claims[0]!.answer.resolve({ claimed: [row(), row(), row(), row()], gaveUp: [] });
    await settle();
    completions[0]!.resolve();
    await settle();
    assert.equal(claims[1]?.limit, 1, 'a freed slot is claimed for at once');
    // That claim answers, and in the same step another row's outcome is recorded, freeing a slot as the round ends.
    claims[1]!.answer.resolve({ claimed: [row()], gaveUp: [] });
    completions[1]!.resolve();
    await settle();
    assert.equal(claims.length, 3, 'the slot freed as the round ended is claimed for too');
    for (const claim of claims.slice(2)) claim.answer.resolve({ claimed: [], gaveUp: [] });
    for (const completion of completions) completion.resolve();
    await dispatcher.close();
  });
});

describe('spend alerts: delivering to Slack', () => {
  it('retries a 5xx with backoff, then posts the alert to the channel\'s URL', async () => {
    const r = await rig();
    try {
      const { id } = await r.channel({ kind: 'slack', name: 'Ops', url: HOOK_URL });
      let replies = 0;
      r.slack.respond = () => (replies++ === 0 ? { status: 503 } : { status: 200, body: 'ok' });
      const alert = await r.raise();
      assert.equal(await r.h.plane.alerts.deliverNow(), 1);
      const waiting = only(await r.deliveries(alert.alertId));
      assert.deepEqual([waiting.status, waiting.attempts, waiting.lastError, waiting.lastStatus, waiting.nextAttemptAt - waiting.updatedAt], ['pending', 1, 'http_unavailable', 503, 30_000]);
      assert.equal(await r.h.plane.alerts.deliverNow(), 0, 'not due yet');
      r.h.now += 30_000;
      assert.equal(await r.h.plane.alerts.deliverNow(), 1);
      const sent = only(await r.deliveries(alert.alertId));
      assert.deepEqual([sent.status, sent.attempts, sent.lastStatus], ['sent', 2, 200]);
      assert.equal(r.slack.received.length, 2);
      for (const post of r.slack.received) {
        assert.equal(post.path, new URL(HOOK_URL).pathname);
        const message = slackMessageOf(post);
        assert.equal(message.text, 'Budget alert: the whole gateway reached 50% of its monthly budget');
        // A Slack channel is read like an address outside the gateway: linked to the org's spend.
        assert.match(post.body, /http:\/\/gateway\.test\/spend\/\?ws=all&month=2026-09/u);
        assert.match(post.body, /alert connection \\"Ops\\"/u);
      }
      assert.equal(r.h.warnings.filter((line) => line.includes(`channel ${id}`) && line.includes('are failing (http_unavailable 503)')).length, 1);
      assert.ok(r.h.warnings.some((line) => line.includes(`channel ${id}`) && line.includes('succeeding again')));
      for (const line of r.h.warnings) assert.doesNotMatch(line, new RegExp(`${HOOK_TOKEN}|hooks\\.slack\\.com`, 'u'));
    } finally {
      await r.close();
    }
  });

  it('honours a long Slack Retry-After until the delivery expires', async () => {
    const r = await rig();
    try {
      await r.channel({ kind: 'slack', name: 'Ops', url: HOOK_URL });
      r.slack.respond = () => ({ status: 429, headers: { 'retry-after': '10800' } });
      const first = await r.raise();
      await r.h.plane.alerts.deliverNow();
      const throttled = only(await r.deliveries(first.alertId));
      assert.deepEqual([throttled.lastError, throttled.nextAttemptAt - throttled.updatedAt], ['http_throttled', 10_800_000]);
      r.h.now = throttled.nextAttemptAt - 1;
      assert.equal(await r.h.plane.alerts.deliverNow(), 0);
      r.h.now = throttled.nextAttemptAt;
      r.slack.respond = () => ({ status: 200 });
      assert.equal(await r.h.plane.alerts.deliverNow(), 1);
      assert.equal(only(await r.deliveries(first.alertId)).status, 'sent');

      r.slack.respond = () => ({ status: 503, headers: { 'retry-after': '86400' } });
      const second = await r.raise();
      await r.h.plane.alerts.deliverNow();
      const held = only(await r.deliveries(second.alertId));
      assert.equal(held.nextAttemptAt - held.updatedAt, 86_400_000);
      r.h.now = held.createdAt + GIVE_UP_AFTER_MS;
      assert.equal(await r.h.plane.alerts.deliverNow(), 0);
      const expired = only(await r.deliveries(second.alertId));
      assert.deepEqual([expired.status, expired.lastError, expired.attempts], ['failed', 'expired', 1]);
      assert.equal(r.slack.received.length, 3);
    } finally {
      await r.close();
    }
  });


  it('times out Slack when it never answers, and gives up after ten attempts', async () => {
    const r = await rig();
    try {
      await r.channel({ kind: 'slack', name: 'Ops', url: HOOK_URL });
      r.slack.respond = () => 'hang';
      const alert = await r.raise();
      const waits: number[] = [];
      for (let attempt = 1; attempt <= 10; attempt += 1) {
        assert.equal(await r.h.plane.alerts.deliverNow(), 1, `attempt ${attempt}`);
        const row = only(await r.deliveries(alert.alertId));
        assert.equal(row.attempts, attempt);
        assert.equal(row.lastError, 'timeout');
        if (row.status !== 'pending') break;
        waits.push((row.nextAttemptAt - row.updatedAt) / 1_000);
        r.h.now = row.nextAttemptAt;
      }
      assert.deepEqual(waits, [30, 90, 270, 810, 2_430, 7_200, 7_200, 7_200, 7_200]);
      const done = only(await r.deliveries(alert.alertId));
      assert.deepEqual([done.status, done.attempts, done.lastError], ['failed', 10, 'timeout']);
      assert.equal(await r.h.plane.alerts.deliverNow(), 0, 'a row that used its attempts is never claimed');
      assert.equal(r.h.warnings.filter((line) => line.includes('gave up on')).length, 1);
    } finally {
      await r.close();
    }
  });

  it('takes over a dead replica\'s delivery once its lease runs out, posting it again', async () => {
    const r = await rig();
    try {
      await r.channel({ kind: 'slack', name: 'Ops', url: HOOK_URL });
      const alert = await r.raise();
      const alertSubject = 'Budget alert: the whole gateway reached 50% of its monthly budget';
      // A replica that sends and dies before it records the outcome.
      const dead = replica(r, 'replica-that-dies', { store: { ...r.store, completeDelivery: () => new Promise<boolean>(() => undefined) }, sendCapMs: { slack: 15_000, email: 30_000 } });
      dead.dispatcher.kick();
      await until(() => r.slack.received.length === 1);
      assert.equal(only(await r.deliveries(alert.alertId)).status, 'sending');
      assert.equal(await r.h.plane.alerts.deliverNow(), 0, 'a held lease is not taken');
      r.h.now += 120_001;
      assert.equal(await r.h.plane.alerts.deliverNow(), 1);
      const row = only(await r.deliveries(alert.alertId));
      assert.deepEqual([row.status, row.attempts], ['sent', 2]);
      // Slack keeps no delivery id, so the channel is posted the alert twice: at least once, never lost.
      assert.equal(r.slack.received.length, 2);
      assert.deepEqual(r.slack.received.map((post) => slackMessageOf(post).text), [alertSubject, alertSubject]);
      await dead.close();
    } finally {
      await r.close();
    }
  });



  it('counts the time a claim took against its lease on a kick too, handing back a row it could no longer finish in time', async () => {
    const r = await rig();
    try {
      await r.channel({ kind: 'slack', name: 'Ops', url: HOOK_URL });
      const alert = await r.raise();
      const outcomes: string[] = [];
      const slow: SpendAlertStore = {
        ...r.store,
        async claimDeliveries(request) {
          const claimed = await r.store.claimDeliveries(request);
          r.h.now += 100_000;
          return claimed;
        },
        async completeDelivery(claim, outcome) {
          const completed = await r.store.completeDelivery(claim, outcome);
          outcomes.push(outcome.kind);
          return completed;
        },
      };
      const late = replica(r, 'slow-claim', { store: slow, sendCapMs: { slack: 15_000, email: 30_000 } });
      late.dispatcher.kick();
      await until(() => outcomes.length === 1);
      assert.deepEqual(outcomes, ['release']);
      const held = only(await r.deliveries(alert.alertId));
      assert.deepEqual([held.status, held.attempts], ['pending', 0]);
      assert.equal(r.slack.received.length, 0, 'the lease could run out mid-send, and another replica take the row');
      await late.close();
    } finally {
      await r.close();
    }
  });

  it('cancels a delivery whose channel was disabled or deleted, and skips one its filter no longer takes', async () => {
    const r = await rig();
    try {
      const disabled = await r.channel({ kind: 'slack', name: 'Disabled', url: slackHookUrl('A') });
      const deleted = await r.channel({ kind: 'slack', name: 'Deleted', url: slackHookUrl('B') });
      const narrowed = await r.channel({ kind: 'slack', name: 'Narrowed', url: slackHookUrl('C') });
      const alert = await r.raise();
      await r.change('PATCH', disabled.id, { enabled: false });
      await r.change('DELETE', deleted.id);
      await r.change('PATCH', narrowed.id, { filter: { workspaceIds: ['ws_01J9ZX0000000000000000CAB1'] } });
      assert.equal(await r.h.plane.alerts.deliverNow(), 3);
      const outcomes = new Map((await r.deliveries(alert.alertId)).map((row) => [row.channelId, [row.status, row.lastError, row.attempts]]));
      assert.deepEqual(outcomes.get(disabled.id), ['cancelled', 'channel_disabled', 1]);
      assert.deepEqual(outcomes.get(deleted.id), ['cancelled', 'channel_deleted', 1]);
      assert.deepEqual(outcomes.get(narrowed.id), ['skipped', 'filter_changed', 1]);
      assert.equal(r.slack.received.length, 0);
    } finally {
      await r.close();
    }
  });








  it('ends what is in flight and hands it back within five seconds of close', async () => {
    const r = await rig({ alerts: { slackTimeouts: { totalMs: 60_000 } } });
    try {
      await r.channel({ kind: 'slack', name: 'Ops', url: HOOK_URL });
      r.slack.respond = () => 'hang';
      const alert = await r.raise();
      const delivering = r.h.plane.alerts.deliverNow();
      await until(() => r.slack.received.length === 1);
      await r.h.plane.alerts.close();
      assert.equal(await delivering, 1);
      const handedBack = only(await r.deliveries(alert.alertId));
      assert.deepEqual([handedBack.status, handedBack.attempts, handedBack.lastError], ['pending', 0, null]);
    } finally {
      await r.close();
    }
  });

  it('waits on close for a claim asked for before it, handing back what it returns before the store closes', async () => {
    const r = await rig();
    try {
      await r.channel({ kind: 'slack', name: 'Ops', url: HOOK_URL });
      const alert = await r.raise();
      let storeOpen = true;
      let asked!: () => void;
      const claiming = new Promise<void>((resolve) => (asked = resolve));
      let answer!: () => void;
      const answered = new Promise<void>((resolve) => (answer = resolve));
      // The store takes the lease at once; its answer reaches this replica only after shutdown began.
      const slow: SpendAlertStore = {
        ...r.store,
        async claimDeliveries(request) {
          const claimed = await r.store.claimDeliveries(request);
          asked();
          await answered;
          return claimed;
        },
        async completeDelivery(claim, outcome) {
          if (!storeOpen) throw new Error('the store is closed');
          return r.store.completeDelivery(claim, outcome);
        },
      };
      const stopping = replica(r, 'stopping', { store: slow });
      stopping.dispatcher.kick();
      await claiming;
      assert.equal(only(await r.deliveries(alert.alertId)).status, 'sending');
      const closing = stopping.dispatcher.close();
      setTimeout(answer, 50);
      await closing;
      // As the runtime does once the plane has closed.
      storeOpen = false;
      const handedBack = only(await r.deliveries(alert.alertId));
      assert.deepEqual([handedBack.status, handedBack.attempts, handedBack.lastError], ['pending', 0, null], 'not left leased until its lease runs out');
      assert.equal(r.slack.received.length, 0);
      await stopping.close();
    } finally {
      await r.close();
    }
  });
});

describe('spend alerts: delivering email', () => {
  it('sends each recipient one message, with the delivery as its Message-ID and the reader\'s own link', async () => {
    const r = await rig();
    try {
      await r.channel({ kind: 'email', name: 'Finance', people: [ADMIN_USER], addresses: ['ap@outside.example'] });
      const alert = await r.raise();
      assert.equal(await r.h.plane.alerts.deliverNow(), 2);
      const rows = await r.deliveries(alert.alertId);
      assert.deepEqual(rows.map((row) => row.status), ['sent', 'sent']);
      assert.deepEqual(r.smtp.messages.map((message) => message.to).sort(), [['ada@example.test'], ['ap@outside.example']]);
      for (const message of r.smtp.messages) {
        const row = rows.find((candidate) => message.data.includes(`Message-ID: <${candidate.deliveryId}@example.test>`));
        assert.ok(row !== undefined, 'the Message-ID is the delivery');
        assert.match(message.data, /^Auto-Submitted: auto-generated$/m);
        const text = textOf(message.data);
        assert.ok(text.includes('View the spend: http://gateway.test/spend/?ws=all&month=2026-09'), text);
        assert.ok(text.includes('alert connection "Finance"'));
      }
    } finally {
      await r.close();
    }
  });


  it('sends nothing to an address once its holder is removed, and judges none by a claim nobody verified', async () => {
    const r = await rig();
    try {
      await r.channel({ kind: 'email', name: 'Finance', addresses: ['pat@contractor.example', 'cfo@outside.example'] });
      const alert = await r.raise();
      // Pat joined with that address, verified, and was removed; a member typed the CFO's address, unverified.
      await r.h.store.commit(randomUUID(), [
        { op: 'put_entity', entity: withBody(userEntity(REMOVED, 'Pat'), { email: 'pat@contractor.example', status: 'deprovisioned' }), expectedRevision: null },
        { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000RM01', REMOVED, 'viewer'), expectedRevision: null },
        { op: 'put_entity', entity: withBody(userEntity(CLAIMANT, 'Cid'), { email: 'cfo@outside.example', emailVerified: false }), expectedRevision: null },
        { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000CM01', CLAIMANT, 'member'), expectedRevision: null },
      ]);
      await r.h.runtime.service.serialiser.run(() => r.h.runtime.service.refreshUnserialized());
      assert.equal(await r.h.plane.alerts.deliverNow(), 2);
      const rows = await r.deliveries(alert.alertId);
      assert.deepEqual(rows.map((row) => [row.status, row.lastError]).sort(), [['sent', null], ['skipped', 'recipient_inactive']]);
      assert.deepEqual(r.smtp.messages.map((message) => message.to), [['cfo@outside.example']]);
    } finally {
      await r.close();
    }
  });

  it('sends a recipient\'s one copy through another channel that lists them when theirs stops taking the alert, and ends it only when none does', async () => {
    const r = await rig();
    try {
      const finance = await r.channel({ kind: 'email', name: 'Finance', people: [ADMIN_USER], addresses: ['ap@outside.example'] });
      // In id order, and so in the order they are read: two that no longer take a 50% alert, then two that do.
      await r.channel({ kind: 'email', name: 'High', addresses: ['ap@outside.example'], filter: { minThreshold: 90 } });
      await r.channel({ kind: 'email', name: 'Elsewhere', addresses: ['ap@outside.example'], filter: { workspaceIds: ['ws_01J9ZX0000000000000000CAB1'] } });
      await r.channel({ kind: 'email', name: 'Ops', addresses: ['ap@outside.example'], filter: { minThreshold: 50 } });
      await r.channel({ kind: 'email', name: 'Quarter', addresses: ['ap@outside.example'], filter: { minThreshold: 25 } });
      const alert = await r.raise();
      assert.deepEqual((await r.deliveries(alert.alertId)).map((row) => row.channelId), [finance.id, finance.id], 'one copy each, through the lowest floor');
      // A channel made after the alert sends nothing about it, even for one whose own channel stopped.
      r.h.now += 1_000;
      await r.channel({ kind: 'email', name: 'Later', people: [ADMIN_USER] });
      await r.change('PATCH', finance.id, { enabled: false });
      assert.equal(await r.h.plane.alerts.deliverNow(), 2);
      const rows = await r.deliveries(alert.alertId);
      assert.deepEqual(rows.map((row) => [row.recipientKind, row.status, row.lastError]).sort(), [['address', 'sent', null], ['user', 'cancelled', 'channel_disabled']]);
      assert.deepEqual(r.smtp.messages.map((message) => message.to), [['ap@outside.example']]);
      assert.ok(textOf(r.smtp.messages[0]!.data).includes('alert connection "Quarter"'), 'sent as the channel that took it, the lowest floor of those that do');
    } finally {
      await r.close();
    }
  });

  it('hands a copy back, unsent, when its channel stopped and only one this build cannot read might take it', async () => {
    const r = await rig();
    try {
      const finance = await r.channel({ kind: 'email', name: 'Finance', addresses: ['ap@outside.example'] });
      const later = await r.channel({ kind: 'email', name: 'Later build', addresses: ['ap@outside.example'], filter: { minThreshold: 50 } });
      const alert = await r.raise();
      const { recordRevision, ...entity } = (await r.h.store.getEntity(LIMITS_NAMESPACE, ALERT_CHANNEL_KIND, later.id))!;
      await r.h.store.commit(randomUUID(), [{ op: 'put_entity', entity: { ...entity, body: { ...entity.body, addresses: 'a shape a later build writes' } }, expectedRevision: recordRevision }]);
      await r.change('PATCH', finance.id, { enabled: false });
      assert.equal(await r.h.plane.alerts.deliverNow(), 1);
      assert.deepEqual((await r.deliveries(alert.alertId)).map((row) => [row.status, row.attempts]), [['pending', 0]], 'a replica that can read it decides');
      assert.equal(r.smtp.messages.length, 0);
    } finally {
      await r.close();
    }
  });

  it('never claims email on a replica without a mail server', async () => {
    const r = await rig();
    try {
      await r.channel({ kind: 'email', name: 'Finance', addresses: ['ap@outside.example'] });
      await r.channel({ kind: 'slack', name: 'Ops', url: HOOK_URL });
      const alert = await r.raise();
      const slackOnly = replica(r, 'no-smtp');
      assert.equal(await slackOnly.dispatcher.deliverNow(), 1);
      await slackOnly.close();
      const rows = new Map((await r.deliveries(alert.alertId)).map((row) => [row.channelKind, row]));
      assert.equal(rows.get('slack')?.status, 'sent');
      assert.deepEqual([rows.get('email')?.status, rows.get('email')?.attempts], ['pending', 0]);
    } finally {
      await r.close();
    }
  });


  it('hands email back unspent when the server refuses this replica\'s credentials, and says so once', async () => {
    const r = await rig({ smtp: { credentials: { user: 'alerts', pass: 'the-right-one' } }, env: { TOKEDEX_SMTP_USER: 'alerts', TOKEDEX_SMTP_PASSWORD: 'smtp-password-sentinel' } });
    try {
      await r.channel({ kind: 'email', name: 'Finance', addresses: ['ap@outside.example'] });
      const alert = await r.raise();
      await r.h.plane.alerts.deliverNow();
      const held = only(await r.deliveries(alert.alertId));
      assert.deepEqual([held.status, held.attempts, held.lastError], ['pending', 0, null]);
      r.h.now = held.nextAttemptAt;
      await r.h.plane.alerts.deliverNow();
      assert.equal(r.h.warnings.filter((line) => line.includes('refused this replica\'s credentials')).length, 1);
      for (const line of r.h.warnings) assert.doesNotMatch(line, /smtp-password-sentinel|ap@outside/);
    } finally {
      await r.close();
    }
  });
});
