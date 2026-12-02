// The inbox through the assembled root: each reader sees the alerts they may
// see, with read state of their own, unread only where the budget tells them
// (its admins, its person, both or neither); the unread count is a passive poll that
// never keeps a session alive; a page's cursor, and the one marking every
// unread alert goes on after, is sealed for its reader, says nothing of rows
// they may not see, and goes on past them however many there are; and
// nothing but `POST /alerts/read` writes anything.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll as after, beforeAll as before, describe, it } from 'vitest';
import { createInMemorySpendAlertStore, decodeSpendAlertCursor, encodeSpendAlertCursor, type SpendAlertStore } from '@tokedex/ports';
import { MASTER } from '../access.fixtures.js';
import {
  ADMIN_USER,
  DEFAULT_WORKSPACE_ID,
  MASTER_AUTH,
  MEMBER_USER,
  PROJECT_VIEWER,
  PROJECT_WORKSPACE,
  T0,
  accessHarness,
  accessModels,
  assignmentEntity,
  mintManagementKey,
  personalOwner,
  seedIdentity,
  sessionLastSeen,
  signIn,
  userEntity,
  type AccessHarness,
} from '../control-plane.fixtures.js';
import { type BudgetTarget, type BudgetWindow } from '../contract/index.js';
import type { AccessModel } from '../snapshot-builder.js';
import { openSqliteSpendAlertStore } from '../store/sqlite-spend-alert-store.js';
import { MARK_ALL_LIMIT, alertView } from './inbox.js';
import { ORG_READER } from './visibility.js';

type Body = Record<string, unknown>;

const USD = 1_000_000_000;
/** An admin of the project workspace alone: told of its budgets' alerts, which its viewer only finds. */
const PROJECT_ADMIN = 'usr_01J9ZX0000000000000000CA01';

/** The default people, the project's viewer, and its admin. */
function withProjectAdmin(): AccessHarnessOptions {
  return {
    seed: async (seeded) => {
      await seedIdentity(seeded, { projectViewer: true });
      await seeded.commit(randomUUID(), [
        { op: 'put_entity', entity: userEntity(PROJECT_ADMIN, 'Pat'), expectedRevision: null },
        { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000CA01', PROJECT_ADMIN, 'member'), expectedRevision: null },
        { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000CA02', PROJECT_ADMIN, 'workspace_admin', { workspaceId: PROJECT_WORKSPACE }), expectedRevision: null },
      ]);
    },
  };
}

type AccessHarnessOptions = NonNullable<Parameters<typeof accessHarness>[0]>;
const PROJECT_CHAIN = [{ kind: 'workspace' as const, id: PROJECT_WORKSPACE }, { kind: 'org' as const, id: 'org_default' }];

interface Reply {
  readonly status: number;
  readonly body: Body;
}

async function call(h: AccessHarness, method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Reply> {
  const response = await h.request(`/control/v1${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  return { status: response.status, body: (text === '' ? {} : JSON.parse(text)) as Body };
}

async function list(h: AccessHarness, headers: Record<string, string>, query = 'filter=all&limit=100'): Promise<readonly Body[]> {
  const reply = await call(h, 'GET', `/alerts?${query}`, headers);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  return reply.body['data'] as Body[];
}

async function unread(h: AccessHarness, headers: Record<string, string>): Promise<Body> {
  const reply = await call(h, 'GET', '/alerts/unread-count', headers);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  return reply.body;
}

/** An alert of the organisation's own budget, raised at the store's time: every reader of the organisation's money sees it. */
async function raiseOrgAlert(store: Pick<SpendAlertStore, 'recordCrossing'>, prefix: string, n: number, at: number): Promise<string> {
  const id = `01J9${prefix}${String(n).padStart(20, '0')}`;
  const recorded = await store.recordCrossing({
    alertId: `alr_${id}`, budgetId: `bud_${id}`, window: 'month', windowStart: Date.UTC(2026, 8, 1),
    scope: { kind: 'org', id: 'org_default' }, thresholds: [50], budgetThresholds: [50], spentNanoUsd: 6 * USD, limitNanoUsd: 10 * USD, exhausted: false,
    observedAt: at, detectedBy: 'replica-a', deliveries: [],
    subject: { target: { kind: 'org' }, appliesVia: 'explicit', workspaceId: null, budgetWorkspaceId: null, keyOwnerUserId: null, names: { workspace: null, key: null } },
  });
  return recorded.alert!.alertId;
}

/** An alert of the project workspace's own budget: its viewer sees it. */
async function raiseProjectAlert(store: Pick<SpendAlertStore, 'recordCrossing'>, prefix: string, n: number, at: number): Promise<string> {
  const id = `01J9${prefix}${String(n).padStart(20, '0')}`;
  const recorded = await store.recordCrossing({
    alertId: `alr_${id}`, budgetId: `bud_${id}`, window: 'month', windowStart: Date.UTC(2026, 8, 1),
    scope: { kind: 'workspace', id: PROJECT_WORKSPACE }, thresholds: [50], budgetThresholds: [50], spentNanoUsd: 6 * USD, limitNanoUsd: 10 * USD, exhausted: false,
    observedAt: at, detectedBy: 'replica-a', deliveries: [],
    subject: { target: { kind: 'workspace', id: PROJECT_WORKSPACE }, appliesVia: 'explicit', workspaceId: PROJECT_WORKSPACE, budgetWorkspaceId: PROJECT_WORKSPACE, keyOwnerUserId: null, names: { workspace: null, key: null } },
  });
  return recorded.alert!.alertId;
}

describe('spend alerts: who a budget tells', () => {
  /** An admin of the Default workspace, where the key is: they may see a key's budget there, and not change it. */
  const WS_ADMIN = 'usr_01J9ZX0000000000000000CA03';
  let h: AccessHarness;
  let keyId: string;
  let budgetId: string;

  /** Whether each reader is shown the alert unread: in the badge's count, and in their list. */
  async function toldTo(): Promise<Readonly<Record<string, readonly [number, boolean]>>> {
    const told: Record<string, readonly [number, boolean]> = {};
    for (const [name, userId] of [['owner', ADMIN_USER], ['holder', MEMBER_USER], ['workspace admin', WS_ADMIN]] as const) {
      const page = await signIn(h, userId);
      const listed = await list(h, page);
      assert.equal(listed.length, 1, `${name} may see it`);
      told[name] = [Number((await unread(h, page))['count']), listed[0]!['read'] === false];
    }
    return told;
  }

  before(async () => {
    h = await accessHarness({
      seed: async (seeded) => {
        await seedIdentity(seeded);
        await seeded.commit(randomUUID(), [
          { op: 'put_entity', entity: userEntity(WS_ADMIN, 'Wren'), expectedRevision: null },
          { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000CA03', WS_ADMIN, 'member'), expectedRevision: null },
          { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000CA04', WS_ADMIN, 'workspace_admin', { workspaceId: DEFAULT_WORKSPACE_ID }), expectedRevision: null },
        ]);
      },
    });
    const minted = await call(h, 'POST', '/inference-keys', await signIn(h, MEMBER_USER), { name: 'laptop', allowedModels: null, owner: personalOwner(MEMBER_USER) });
    assert.equal(minted.status, 201, JSON.stringify(minted.body));
    keyId = String(minted.body['id']);
    const created = await call(h, 'POST', '/budgets', MASTER_AUTH, { target: { kind: 'key', id: keyId }, window: 'month', limit: '10', alertThresholds: [50], alertRecipients: ['person'] });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.deepEqual(created.body['alertRecipients'], ['person']);
    budgetId = String(created.body['id']);
    h.runtime.limits.ledger.settle({ settlementId: 'told-1', kind: 'attempt', admittedAt: h.now, settledAt: h.now, scopes: [{ kind: 'key', id: keyId }], costNanoUsd: 6 * USD, pricing: 'priced' });
    assert.equal((await h.plane.alerts.evaluateNow()).alerts, 1);
  });

  after(async () => {
    await h.close();
  });

  it('shows an alert unread only to those its budget tells, and read to anyone else who may see it, as the budget says now', async () => {
    assert.deepEqual(await toldTo(), { owner: [0, false], holder: [1, true], 'workspace admin': [0, false] }, 'the key\'s holder alone');
    const admins = await call(h, 'PATCH', `/budgets/${budgetId}`, MASTER_AUTH, { alertRecipients: ['admins'] });
    assert.deepEqual([admins.status, admins.body['alertRecipients']], [200, ['admins']]);
    // A key's budget is changed by the organisation's admins: a workspace's admin sees it, and is not told.
    assert.deepEqual(await toldTo(), { owner: [1, true], holder: [0, false], 'workspace admin': [0, false] }, 'whoever may change it');
    assert.equal((await call(h, 'PATCH', `/budgets/${budgetId}`, MASTER_AUTH, { alertRecipients: ['person', 'admins'] })).status, 200);
    assert.deepEqual(await toldTo(), { owner: [1, true], holder: [1, true], 'workspace admin': [0, false] }, 'both');
    assert.deepEqual((await call(h, 'GET', `/budgets/${budgetId}`, MASTER_AUTH)).body['alertRecipients'], ['admins', 'person'], 'in one order');
    assert.equal((await call(h, 'PATCH', `/budgets/${budgetId}`, MASTER_AUTH, { alertRecipients: [] })).status, 200);
    assert.deepEqual(await toldTo(), { owner: [0, false], holder: [0, false], 'workspace admin': [0, false] }, 'no one: found under Alerts alone');
  });

  it('tells its admins and its person unless it says otherwise, and names a person only on a budget about one', async () => {
    const key = await call(h, 'POST', '/budgets', MASTER_AUTH, { target: { kind: 'key', id: keyId }, window: 'day', limit: '10' });
    assert.deepEqual([key.status, key.body['alertRecipients']], [201, ['admins', 'person']]);
    const model = await call(h, 'POST', '/budgets', MASTER_AUTH, { target: { kind: 'model', id: accessModels().model }, window: 'day', limit: '10', alertRecipients: ['person'] });
    assert.deepEqual([model.status, (model.body['error'] as Body)['param']], [400, 'alertRecipients'], 'a model\'s budget is about no one person');
    const told = await call(h, 'POST', '/budgets', MASTER_AUTH, { target: { kind: 'model', id: accessModels().model }, window: 'day', limit: '10' });
    assert.deepEqual([told.status, told.body['alertRecipients']], [201, ['admins']]);
    for (const alertRecipients of [['everyone'], ['admins', 'admins'], 'admins', [7]]) {
      const refused = await call(h, 'PATCH', `/budgets/${String(key.body['id'])}`, MASTER_AUTH, { alertRecipients });
      assert.deepEqual([refused.status, (refused.body['error'] as Body)['code']], [400, 'validation_failed'], JSON.stringify(alertRecipients));
    }
  });
});


describe('spend alerts: an alert as the inbox shows it', () => {
  it('names a key as it is now only while it is where the alert was raised, so a moved key never shows its new name', () => {
    const dan = 'usr_01J9ZX0000000000000000DAN1';
    const subject = { target: { kind: 'key', id: 'key_k' }, appliesVia: 'explicit', workspaceId: 'ws_one', budgetWorkspaceId: null, keyOwnerUserId: dan, names: { workspace: 'One', key: 'ci' } } as const;
    const alert = {
      alertId: 'alr_01J9ZX0000000000000000AL01', budgetId: 'bud_01J9ZX0000000000000000BD01', window: 'day', windowStart: T0, windowEnd: T0 + 86_400_000,
      scope: { kind: 'key', id: 'key_k' }, threshold: 50, crossed: [50], budgetThresholds: [50], spentNanoUsd: 6 * USD, limitNanoUsd: 10 * USD, exhausted: false,
      observedAt: T0, detectedBy: 'replica-a', createdAt: T0, subject, readAt: null, unread: true,
    } as const;
    const modelWith = (owner: { readonly workspaceId: string; readonly userId: string }) => ({
      snapshot: { workspaces: { workspaces: new Map([['ws_one', { name: 'One' }]]) } },
      records: new Map([['key_k', { name: 'acme-merger-poc', owner }]]),
    }) as unknown as AccessModel;
    const named = (model: AccessModel) => (alertView(alert, ORG_READER, model, new Set()).affected as { readonly name: string | null }).name;
    assert.equal(named(modelWith({ workspaceId: 'ws_one', userId: dan })), 'acme-merger-poc', 'renamed where it was: its name now');
    assert.equal(named(modelWith({ workspaceId: 'ws_two', userId: dan })), 'ci', 'moved to another workspace: the name it had');
    assert.equal(named(modelWith({ workspaceId: 'ws_one', userId: 'usr_01J9ZX0000000000000000EVE1' })), 'ci', 'handed to someone else: the name it had');
  });
});

describe('spend alerts: the inbox', () => {
  let h: AccessHarness;
  let store: SpendAlertStore;
  let orgAlert: string;
  let projectAlert: string;
  let settled = 0;
  /** Whether the store ignores the prefilter, as a superset may be as wide as it likes. */
  let loose = false;

  function spend(usd: number): void {
    h.runtime.limits.ledger.settle({ settlementId: `inbox-${++settled}`, kind: 'attempt', admittedAt: h.now, settledAt: h.now, scopes: PROJECT_CHAIN, costNanoUsd: Math.round(usd * USD), pricing: 'priced' });
  }

  function budget(target: BudgetTarget, window: BudgetWindow, thresholds: readonly number[]): Promise<string> {
    return h.runtime.service.mutate(MASTER, {
      action: 'budget.create',
      resource: { type: 'budget', id: 'bud_pending' },
      plan: (tx) => tx.budgets.put({ target, window, limitNanoUsd: 10 * USD, unknownPrice: 'block', alertThresholds: thresholds, note: null }, { policy: true }),
    });
  }

  before(async () => {
    let clock = (): number => T0;
    const inner = createInMemorySpendAlertStore({ now: () => clock() });
    store = { ...inner, listAlerts: ({ prefilter, ...query }) => inner.listAlerts(loose || prefilter === undefined ? query : { ...query, prefilter }) };
    h = await accessHarness({ ...withProjectAdmin(), alertStore: store });
    clock = () => h.now;
    await budget({ kind: 'org' }, 'month', [50]);
    await budget({ kind: 'workspace', id: PROJECT_WORKSPACE }, 'month', [50]);
    spend(6);
    assert.equal((await h.plane.alerts.evaluateNow()).alerts, 2);
    const raised = await list(h, MASTER_AUTH);
    orgAlert = String(raised.find((alert) => (alert['affected'] as Body)['kind'] === 'org')!['id']);
    projectAlert = String(raised.find((alert) => (alert['affected'] as Body)['kind'] === 'workspace')!['id']);
  });

  after(async () => {
    await h.close();
  });


  it('narrows to the alerts raised in one workspace: its budgets and its keys\', not the organisation\'s', async () => {
    const owner = await signIn(h, ADMIN_USER);
    const inProject = await list(h, owner, `filter=all&limit=100&workspaceId=${PROJECT_WORKSPACE}`);
    assert.deepEqual(inProject.map((alert) => alert['id']), [projectAlert]);
    assert.deepEqual(await list(h, owner, 'filter=all&limit=100&workspaceId=ws_default'), []);
    const count = await call(h, 'GET', `/alerts/unread-count?workspaceId=${PROJECT_WORKSPACE}`, owner);
    assert.equal(count.body['count'], 1);
    assert.equal((await call(h, 'GET', '/alerts?workspaceId=project', owner)).status, 400, 'a workspace id, not a slug');
  });

  it('keeps read state per reader: a person, the master key in every form, and each service key', async () => {
    const owner = await signIn(h, ADMIN_USER);
    const ops = await mintManagementKey(h, [{ permissions: ['budgets.read', 'budgets.manage', 'spend.read'], scope: {} }]);
    const key = { authorization: `Bearer ${ops.token}` };
    assert.equal((await unread(h, owner))['count'], 2);
    assert.deepEqual((await call(h, 'POST', '/alerts/read', owner, { alertIds: [orgAlert] })).body, { object: 'alert_read', marked: 1, more: false });
    // Again: already read, nothing newly marked.
    assert.equal((await call(h, 'POST', '/alerts/read', owner, { alertIds: [orgAlert] })).body['marked'], 0);
    assert.equal((await unread(h, owner))['count'], 1);
    assert.deepEqual((await list(h, owner, 'filter=unread')).map((alert) => alert['id']), [projectAlert]);
    assert.deepEqual((await list(h, owner)).map((alert) => [alert['id'], alert['read']]).sort(), [[orgAlert, true], [projectAlert, false]].sort());
    // Ada's reading is Ada's: the master key and a service key still see both unread.
    assert.equal((await unread(h, MASTER_AUTH))['count'], 2);
    assert.equal((await unread(h, key))['count'], 2);
    // The master key's sessions and its bearer share one state.
    const masterPage = await signIn(h, null);
    assert.equal((await call(h, 'POST', '/alerts/read', masterPage, { all: true })).body['marked'], 2);
    assert.equal((await unread(h, MASTER_AUTH))['count'], 0);
    assert.equal((await unread(h, key))['count'], 2);
    assert.equal((await call(h, 'POST', '/alerts/read', key, { all: true })).body['marked'], 2);
  });

  it('marks only alerts the reader may see, and ignores the rest without saying which exist', async () => {
    const viewer = await signIn(h, PROJECT_ADMIN);
    const unknown = 'alr_01J9ZX00000000000000000000';
    assert.equal((await call(h, 'POST', '/alerts/read', viewer, { alertIds: [orgAlert] })).body['marked'], 0);
    assert.equal((await call(h, 'POST', '/alerts/read', viewer, { alertIds: [unknown] })).body['marked'], 0);
    assert.equal((await call(h, 'POST', '/alerts/read', viewer, { alertIds: [orgAlert, unknown, projectAlert] })).body['marked'], 1);
    assert.equal((await unread(h, viewer))['count'], 0);
    for (const body of [
      {}, { alertIds: [] }, { alertIds: ['bud_01J9ZX00000000000000000000'] }, { all: false }, { all: true, alertIds: [projectAlert] }, { alertIds: projectAlert }, { unknown: true },
      // A cursor goes on from a mark of every unread alert, and only from one it issued.
      { alertIds: [projectAlert], cursor: 'x' }, { all: true, cursor: 7 }, { all: true, cursor: 'not-a-cursor' },
    ]) {
      const refused = await call(h, 'POST', '/alerts/read', viewer, body);
      assert.equal(refused.status, 400, JSON.stringify(body));
    }
    assert.equal(((await call(h, 'POST', '/alerts/read', viewer, { all: true, cursor: 'not-a-cursor' })).body['error'] as Body)['code'], 'invalid_cursor');
    for (const query of ['filter=new', 'limit=0', 'limit=101', 'cursor=not-a-cursor']) assert.equal((await call(h, 'GET', `/alerts?${query}`, viewer)).status, 400, query);
    // Only a cursor the inbox sealed for this reader: not a store's own, nor one issued to someone else.
    const theirs = String((await call(h, 'GET', '/alerts?filter=all&limit=1', MASTER_AUTH)).body['nextCursor']);
    const plain = encodeSpendAlertCursor({ createdAt: h.now, id: projectAlert });
    for (const cursor of [plain, theirs, `${theirs.slice(0, -2)}AA`]) {
      assert.equal(((await call(h, 'GET', `/alerts?filter=all&cursor=${cursor}`, viewer)).body['error'] as Body)['code'], 'invalid_cursor', cursor);
      assert.equal((await call(h, 'POST', '/alerts/read', viewer, { all: true, cursor })).status, 400, cursor);
    }
    assert.equal((await call(h, 'GET', `/alerts?filter=all&cursor=${theirs}`, MASTER_AUTH)).status, 200);
  });

  it('pages a reader through only what they may see, with cursors that say nothing of the rows they may not', async () => {
    // Org and project alerts raised together, a pass at a time: the org's are
    // hidden from the project's viewer. Today's $6 so far, then a dollar a pass.
    await budget({ kind: 'org' }, 'day', [65, 75, 85, 95]);
    await budget({ kind: 'workspace', id: PROJECT_WORKSPACE }, 'day', [65, 75, 85, 95]);
    for (let step = 0; step < 4; step += 1) {
      h.now += 1_000;
      spend(1);
      assert.equal((await h.plane.alerts.evaluateNow()).alerts, 2);
    }
    const viewer = await signIn(h, PROJECT_VIEWER);
    const visible = new Set((await list(h, viewer)).map((alert) => String(alert['id'])));
    const hidden = new Set((await list(h, MASTER_AUTH)).map((alert) => String(alert['id'])).filter((id) => !visible.has(id)));
    assert.equal(visible.size, 5);
    assert.equal(hidden.size, 5);
    const paged: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const reply = await call(h, 'GET', `/alerts?filter=all&limit=2${cursor === undefined ? '' : `&cursor=${cursor}`}`, viewer);
      const rows = reply.body['data'] as Body[];
      paged.push(...rows.map((alert) => String(alert['id'])));
      const again = await call(h, 'GET', `/alerts?filter=all&limit=2${cursor === undefined ? '' : `&cursor=${cursor}`}`, viewer);
      assert.equal(again.body['nextCursor'], reply.body['nextCursor'], 'a page read again offers the same cursor');
      cursor = reply.body['nextCursor'] as string | undefined;
      if (cursor === undefined) break;
      // Sealed: no row's id or time can be read from it.
      assert.throws(() => decodeSpendAlertCursor(cursor!));
      for (const id of [...hidden, ...visible]) assert.equal(Buffer.from(cursor, 'base64url').includes(id), false);
    }
    assert.deepEqual(new Set(paged), visible);
    assert.equal(paged.length, visible.size);
  });



  it('polls the badge without moving a session\'s idle deadline, which an ordinary read does', async () => {
    h.now += 1_000;
    const page = await signIn(h, PROJECT_VIEWER);
    // This page's session: the viewer's newest.
    const lastSeen = (): Promise<number> => sessionLastSeen(h, PROJECT_VIEWER);
    const signedInAt = await lastSeen();
    for (let poll = 0; poll < 5; poll += 1) {
      h.now += 60_000;
      await unread(h, page);
    }
    assert.equal(await lastSeen(), signedInAt, 'a passive poll is not activity');
    await list(h, page);
    assert.equal(await lastSeen(), h.now, 'a read someone asked for is');
    // Left open with only the badge polling, the session still ends at its idle deadline.
    for (let poll = 0; poll < 3; poll += 1) {
      h.now += 4.5 * 60 * 60_000;
      const reply = await call(h, 'GET', '/alerts/unread-count', page);
      if (poll < 1) assert.equal(reply.status, 200);
      else assert.equal(reply.status, 401);
    }
  });



});

describe('spend alerts: inbox pages', () => {
  let h: AccessHarness;
  let store: SpendAlertStore;

  before(async () => {
    let clock = (): number => T0;
    const inner = createInMemorySpendAlertStore({ now: () => clock() });
    // A prefilter as wide as a store likes: every row reaches the scan, which judges each.
    store = {
      ...inner,
      listAlerts: (query) => {
        const { prefilter: _wide, ...every } = query;
        return inner.listAlerts(every);
      },
    };
    h = await accessHarness({ ...withProjectAdmin(), alertStore: store });
    clock = () => h.now;
  });

  after(async () => {
    await h.close();
  });

  const project = { kind: 'workspace', id: PROJECT_WORKSPACE } as const;
  const raise = async (n: number, target: BudgetTarget, step = 1_000): Promise<string> => {
    h.now += step;
    const scope = target.kind === 'workspace' ? { kind: 'workspace' as const, id: target.id } : { kind: 'org' as const, id: 'org_default' };
    const workspaceId = target.kind === 'workspace' ? target.id : null;
    const recorded = await store.recordCrossing({
      alertId: `alr_01J9ZW${String(n).padStart(20, '0')}`, budgetId: `bud_01J9ZW${String(n).padStart(20, '0')}`, window: 'month', windowStart: Date.UTC(2026, 0, 1),
      scope, thresholds: [50], budgetThresholds: [50], spentNanoUsd: 6 * USD, limitNanoUsd: 10 * USD, exhausted: false, observedAt: h.now, detectedBy: 'replica-a', deliveries: [],
      subject: { target, appliesVia: 'explicit', workspaceId, budgetWorkspaceId: workspaceId, keyOwnerUserId: null, names: { workspace: null, key: null } },
    });
    return recorded.alert!.alertId;
  };

  it('offers a next page only when a row the reader may see follows', async () => {
    // Newest first, the viewer reads: theirs, the org's, theirs, the org's.
    await raise(1, { kind: 'org' });
    const older = await raise(2, project);
    await raise(3, { kind: 'org' });
    const newer = await raise(4, project);
    const viewer = await signIn(h, PROJECT_VIEWER);
    const first = await call(h, 'GET', '/alerts?filter=all&limit=1', viewer);
    assert.deepEqual((first.body['data'] as Body[]).map((alert) => alert['id']), [newer]);
    assert.equal(typeof first.body['nextCursor'], 'string', 'one of theirs follows');
    const second = await call(h, 'GET', `/alerts?filter=all&limit=1&cursor=${String(first.body['nextCursor'])}`, viewer);
    assert.deepEqual((second.body['data'] as Body[]).map((alert) => alert['id']), [older]);
    assert.equal(second.body['nextCursor'], undefined, 'only the org\'s follows: no next page that would come back empty');
  });

});

describe('spend alerts: marking every unread alert read', () => {
  let h: AccessHarness;
  let store: SpendAlertStore;
  /** Every alert raised here, oldest first, a millisecond apart. */
  const raised: string[] = [];
  /** While set, each write finds its alerts already marked by the same reader, as another tab of theirs would leave them. */
  let markedElsewhere = false;

  async function raise(count: number): Promise<void> {
    for (let n = 0; n < count; n += 1) {
      h.now += 1;
      raised.push(await raiseOrgAlert(store, 'ZM', raised.length, h.now));
    }
  }

  before(async () => {
    let clock = (): number => T0;
    store = createInMemorySpendAlertStore({ now: () => clock() });
    const racing: SpendAlertStore = {
      ...store,
      async markRead(readerId, alertIds) {
        if (markedElsewhere) await store.markRead(readerId, alertIds);
        return store.markRead(readerId, alertIds);
      },
    };
    h = await accessHarness({ alertStore: racing });
    clock = () => h.now;
  });

  after(async () => {
    await h.close();
  });

  it('marks a whole batch in one call, and says none remain', async () => {
    await raise(MARK_ALL_LIMIT);
    const owner = await signIn(h, ADMIN_USER);
    assert.deepEqual((await call(h, 'POST', '/alerts/read', owner, { all: true })).body, { object: 'alert_read', marked: MARK_ALL_LIMIT, more: false });
    assert.deepEqual(await unread(h, owner), { object: 'alert_unread_count', count: 0, capped: false });
  });

  it('says more remain past a batch, and goes on after the last alert it marked', async () => {
    await raise(1);
    // The master key's own read state: every one of them unread.
    const first = await call(h, 'POST', '/alerts/read', MASTER_AUTH, { all: true });
    assert.deepEqual({ ...first.body, nextCursor: undefined }, { object: 'alert_read', marked: MARK_ALL_LIMIT, more: true, nextCursor: undefined });
    assert.deepEqual((await list(h, MASTER_AUTH, 'filter=unread')).map((alert) => alert['id']), [raised[0]]);
    const second = await call(h, 'POST', '/alerts/read', MASTER_AUTH, { all: true, cursor: first.body['nextCursor'] });
    assert.deepEqual(second.body, { object: 'alert_read', marked: 1, more: false });
    assert.deepEqual(await unread(h, MASTER_AUTH), { object: 'alert_unread_count', count: 0, capped: false });
  });

  it('says where to go on from after a batch another session of the reader\'s marked first', async () => {
    await raise(MARK_ALL_LIMIT + 1);
    markedElsewhere = true;
    const first = await call(h, 'POST', '/alerts/read', MASTER_AUTH, { all: true });
    markedElsewhere = false;
    assert.deepEqual({ ...first.body, nextCursor: undefined }, { object: 'alert_read', marked: 0, more: true, nextCursor: undefined }, 'none newly marked by this call');
    const second = await call(h, 'POST', '/alerts/read', MASTER_AUTH, { all: true, cursor: first.body['nextCursor'] });
    assert.deepEqual(second.body, { object: 'alert_read', marked: 1, more: false });
    assert.deepEqual(await unread(h, MASTER_AUTH), { object: 'alert_unread_count', count: 0, capped: false });
  });
});

describe('spend alerts: one workspace\'s inbox', () => {
  let h: AccessHarness;
  let orgAlert: string;
  const projectAlerts: string[] = [];

  before(async () => {
    let clock = (): number => T0;
    const store = createInMemorySpendAlertStore({ now: () => clock() });
    h = await accessHarness({ alertStore: store });
    clock = () => h.now;
    for (let n = 0; n < 2; n += 1) {
      h.now += 1;
      projectAlerts.push(await raiseProjectAlert(store, 'XP', n, h.now));
    }
    h.now += 1;
    orgAlert = await raiseOrgAlert(store, 'XG', 0, h.now);
  });

  after(async () => {
    await h.close();
  });

  it('marks only that workspace\'s unread alerts read', async () => {
    assert.deepEqual((await call(h, 'POST', '/alerts/read', MASTER_AUTH, { all: true, workspaceId: 'ws_default' })).body, { object: 'alert_read', marked: 0, more: false });
    assert.deepEqual((await call(h, 'POST', '/alerts/read', MASTER_AUTH, { all: true, workspaceId: PROJECT_WORKSPACE })).body, { object: 'alert_read', marked: projectAlerts.length, more: false });
    assert.deepEqual((await list(h, MASTER_AUTH, 'filter=unread')).map((alert) => alert['id']), [orgAlert], 'the organisation\'s alert stays unread');
  });

  it('goes on with a cursor only in the workspace it was issued for', async () => {
    const owner = await signIn(h, ADMIN_USER);
    const page = (query: string) => call(h, 'GET', `/alerts?filter=all&limit=1${query}`, owner);
    const first = await page(`&workspaceId=${PROJECT_WORKSPACE}`);
    const cursor = first.body['nextCursor'];
    assert.equal(typeof cursor, 'string', JSON.stringify(first.body));
    const next = await page(`&workspaceId=${PROJECT_WORKSPACE}&cursor=${String(cursor)}`);
    assert.deepEqual([first, next].flatMap((reply) => (reply.body['data'] as Body[]).map((alert) => alert['id'])), [...projectAlerts].reverse());
    for (const elsewhere of ['&workspaceId=ws_default', '']) {
      const refused = await page(`${elsewhere}&cursor=${String(cursor)}`);
      assert.deepEqual([refused.status, (refused.body['error'] as Body | undefined)?.['code']], [400, 'invalid_cursor'], elsewhere);
    }
  });
});

describe('spend alerts: marking every unread alert read on the embedded store', () => {
  it('goes on after each call\'s cursor, so read alerts above never use up the next call\'s walk', async () => {
    // The embedded store walks read rows too, a bounded number a call: a mark
    // that began again from the newest would walk every alert already marked.
    const dir = mkdtempSync(join(tmpdir(), 'aa-alert-mark-all-'));
    let clock = (): number => T0;
    const store = await openSqliteSpendAlertStore({ path: join(dir, 'access.sqlite'), now: () => clock() });
    const h = await accessHarness({ alertStore: store });
    clock = () => h.now;
    try {
      for (let n = 0; n <= 5 * MARK_ALL_LIMIT; n += 1) {
        h.now += 1;
        await raiseOrgAlert(store, 'ZN', n, h.now);
      }
      const owner = await signIn(h, ADMIN_USER);
      const marks: number[] = [];
      let cursor: string | undefined;
      for (let calls = 0; calls < 10; calls += 1) {
        const reply = await call(h, 'POST', '/alerts/read', owner, { all: true, ...(cursor === undefined ? {} : { cursor }) });
        assert.equal(reply.status, 200, JSON.stringify(reply.body));
        marks.push(reply.body['marked'] as number);
        cursor = reply.body['nextCursor'] as string | undefined;
        if (reply.body['more'] !== true) break;
      }
      assert.deepEqual(marks, [MARK_ALL_LIMIT, MARK_ALL_LIMIT, MARK_ALL_LIMIT, MARK_ALL_LIMIT, MARK_ALL_LIMIT, 1]);
      assert.equal(cursor, undefined);
      assert.deepEqual(await unread(h, owner), { object: 'alert_unread_count', count: 0, capped: false });
    } finally {
      await h.close();
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
