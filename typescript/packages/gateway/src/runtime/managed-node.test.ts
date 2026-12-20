import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { onTestFinished, test, vi } from 'vitest';
import { accessHarness, ADMIN_USER, MASTER_AUTH, MEMBER_USER, signIn } from '../access/control-plane.fixtures.js';
import { STEP_UP_WINDOW_MS } from '../access/contract/principals.js';
import { connectManagedNode } from './managed-node.js';

const release = '/control/v1/release';
const version = '1.2.3';
const target = '1.2.4';
const counts = { added: 1, changed: 2, removed: 3, conflicts: 0 };

async function setup() {
  const nonce = randomUUID();
  const calls: string[] = [];
  const parent = {
    connected: true,
    hello: { version, cliVersion: version, previous: 'upgraded', ignored: 'untrusted' },
    reply: { state: 'adopts', target, counts, ticket: nonce, ignored: 'untrusted' } as unknown,
    accepted: true,
    async request(action: string, ticket?: string) {
      calls.push(action);
      if (action === 'connect') return this.hello;
      if (action === 'check') return this.reply;
      assert.equal(ticket, nonce);
      return { state: this.accepted ? 'accepted' : 'stale', ignored: 'untrusted' };
    },
  };
  const harness = await accessHarness({
    releaseControl: async (coordinator) => {
      const managedNode = await connectManagedNode(version, coordinator, () => calls.push('restart'), parent);
      assert.ok(managedNode);
      return {
        managedNode,
        release: () => ({ object: 'release', version, environment: 'local', commit: null, catalogue: null,
          update: { state: 'off', latest: null, url: null, checkedAt: null, catalogue: null } }),
      };
    },
  });
  onTestFinished(() => harness.close());
  const post = (action: string, headers: Record<string, string>, body: object = {}) =>
    harness.request(release + '/' + action, { method: 'POST', headers, body: JSON.stringify(body) });
  return { harness, parent, calls, post, nonce };
}

for (const action of ['check', 'upgrade'] as const) {
  test(`a paused ${action} body cannot outlive its Owner's step-up`, async () => {
    const { harness, calls, post } = await setup();
    const owner = await signIn(harness, ADMIN_USER, harness.now - STEP_UP_WINDOW_MS + 1);
    const payload = action === 'upgrade' ? { ticket: (await (await post('check', owner)).json() as { ticket: string }).ticket } : {};
    const before = [...calls];
    // With no buffering, pull runs only once the gate has authenticated and starts reading the body.
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        harness.now += 2;
        controller.enqueue(new TextEncoder().encode(JSON.stringify(payload)));
        controller.close();
      },
    }, { highWaterMark: 0 });
    const reply = await harness.request(release + '/' + action, { method: 'POST', headers: owner, body, duplex: 'half' } as RequestInit);
    assert.deepEqual(calls, before, 'no launcher request or restart after authority expired');
    assert.equal(reply.status, 403);
    assert.match(await reply.text(), /reauthentication_required/u);
  });
}

test('an upgrade rechecks the session after waiting for durable audit intent', async () => {
  const { harness, calls, post } = await setup();
  const owner = await signIn(harness, ADMIN_USER, harness.now - STEP_UP_WINDOW_MS + 1);
  const { ticket } = await (await post('check', owner)).json() as { ticket: string };
  const journal = harness.coordinator.journal!;
  const append = journal.append.bind(journal);
  const spy = vi.spyOn(journal, 'append').mockImplementation(async (record) => {
    const result = await append(record);
    if ((record as { eventType?: string }).eventType === 'control.change.requested') harness.now += 2;
    return result;
  });
  try {
    const reply = await post('upgrade', owner, { ticket });
    assert.equal(reply.status, 403);
    assert.match(await reply.text(), /reauthentication_required/u);
    assert.deepEqual(calls, ['connect', 'check']);
  } finally { spy.mockRestore(); }
});

test('only a local interactive Owner can check, then request the audited switch once from the same recent session', async () => {
  const { harness, calls, post, nonce } = await setup();
  const owner = await signIn(harness, ADMIN_USER);
  const other = await signIn(harness, ADMIN_USER);
  const member = await signIn(harness, MEMBER_USER);
  const master = await signIn(harness, null);
  const launcher = async (headers: Record<string, string>) =>
    ((await (await harness.request(release, { headers })).json()) as { launcher?: unknown }).launcher;
  assert.deepEqual(await launcher(owner), { cliVersion: version, previous: 'upgraded' });
  assert.deepEqual(await launcher(master), await launcher(owner));
  assert.equal(await launcher(member), undefined);
  assert.equal(await launcher(MASTER_AUTH), undefined);
  assert.equal((await post('check', MASTER_AUTH)).status, 403);
  assert.equal((await post('check', member)).status, 403);
  assert.equal((await post('check', { ...owner, 'x-tokedex-csrf': '' })).status, 403);
  assert.equal((await post('check', owner, { target })).status, 400);
  assert.equal((await harness.request(release + '/check', { method: 'POST', headers: owner })).status, 400);
  assert.deepEqual(calls, ['connect']);
  const response = await post('check', owner);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const result = await response.json() as { ticket: string };
  const { ticket } = result;
  assert.ok(ticket && ticket !== nonce);
  assert.deepEqual(result, { state: 'adopts', target, counts, ticket });
  assert.equal((await post('upgrade', owner, { ticket, target })).status, 400);
  assert.equal((await post('upgrade', other, { ticket })).status, 409);
  assert.equal((await post('upgrade', master, { ticket })).status, 409);
  assert.equal((await post('upgrade', { ...owner, origin: 'https://other.example' }, { ticket })).status, 403);
  assert.deepEqual(calls, ['connect', 'check']);
  const accepted = await post('upgrade', owner, { ticket });
  assert.deepEqual(await accepted.json(), { state: 'accepted' });
  assert.notEqual((await post('upgrade', owner, { ticket })).status, 200);
  assert.deepEqual(calls, ['connect', 'check', 'upgrade', 'restart']);
  const journal = await harness.journal();
  const records = journal.filter((row) => (row['data'] as { action?: string }).action === 'gateway.upgrade.request');
  assert.deepEqual(records.map((row) => row['eventType']), ['control.change.requested', 'control.change.completed']);
  assert.ok(!JSON.stringify(journal).includes(nonce) && !JSON.stringify(journal).includes(ticket));
});

test('checks discard previous tickets and never offer a switch for uncertain or conflicting results', async () => {
  const { harness, calls, post, parent, nonce } = await setup();
  const master = await signIn(harness, null);
  parent.reply = { state: 'unchanged', target, counts: { added: 0, changed: 0, removed: 0, conflicts: 0 }, ticket: nonce };
  const { ticket } = await (await post('check', master)).json() as { ticket: string };
  assert.ok(ticket);
  const safe = { state: 'adopts', target, ticket: nonce, counts };
  for (const reply of [{ ...safe, state: 'unchanged', counts: null }, { ...safe, state: 'unchanged' },
    { ...safe, counts: null }, { ...safe, counts: { ...counts, conflicts: 1 } },
    { ...safe, counts: { ...counts, added: -1 } }, { ...safe, target: version }, { ...safe, target: 'latest' }, { ...safe, ticket: 'untrusted' }]) {
    parent.reply = reply;
    assert.deepEqual(await (await post('check', master)).json(), { state: 'failed' });
  }
  for (const state of ['blocked', 'review']) {
    parent.reply = { ...safe, state };
    assert.deepEqual(await (await post('check', master)).json(), { state, counts, target });
  }
  assert.equal((await post('upgrade', master, { ticket })).status, 409);
  const stale = await signIn(harness, ADMIN_USER, harness.now - STEP_UP_WINDOW_MS - 1);
  parent.reply = safe;
  const expiredCheck = await post('check', stale);
  assert.equal(expiredCheck.status, 403);
  assert.match(await expiredCheck.text(), /reauthentication_required/u);
  const owner = await signIn(harness, ADMIN_USER, harness.now - STEP_UP_WINDOW_MS + 1);
  const fresh = await (await post('check', owner)).json() as { ticket: string };
  assert.ok(fresh.ticket);
  harness.now += 2;
  const refused = await post('upgrade', owner, { ticket: fresh.ticket });
  assert.equal(refused.status, 403);
  assert.match(await refused.text(), /reauthentication_required/u);
  assert.ok(!calls.includes('upgrade'));
  const replacement = await signIn(harness, ADMIN_USER);
  assert.equal((await post('upgrade', replacement, { ticket: fresh.ticket })).status, 409);
  parent.accepted = false;
  const next = await (await post('check', master)).json() as { ticket: string };
  assert.equal((await post('upgrade', master, { ticket: next.ticket })).status, 409);
  assert.equal((await post('upgrade', master, { ticket: next.ticket })).status, 409);
  assert.equal(calls.filter((call) => call === 'upgrade').length, 1);
  assert.ok(!calls.includes('restart'));
  parent.connected = false;
  assert.equal((await post('check', master)).status, 404);
});

test('a mismatch, unavailable audit or failed terminal never authorizes a restart', async () => {
  const { harness, calls, post, parent } = await setup();
  const restart = () => assert.fail('no restart');
  assert.equal(await connectManagedNode(version, harness.coordinator, restart, {
    connected: false, request: async () => assert.fail('no handshake without IPC'),
  }), undefined);
  assert.equal(await connectManagedNode(target, harness.coordinator, restart, parent), undefined);
  assert.equal(await connectManagedNode(version, { ...harness.coordinator, mode: 'off' }, restart, parent), undefined);
  const owner = await signIn(harness, ADMIN_USER);
  const journal = harness.coordinator.journal!;
  const append = journal.append.bind(journal);
  const spy = vi.spyOn(journal, 'append');
  try {
    for (const failed of ['control.change.requested', 'control.change.completed']) {
      const { ticket } = await (await post('check', owner)).json() as { ticket: string };
      spy.mockImplementation(async (record) => {
        if ((record as { eventType?: string }).eventType === failed) throw new Error('synthetic audit failure');
        return append(record);
      });
      assert.notEqual((await post('upgrade', owner, { ticket })).status, 200);
      assert.ok(!calls.includes('restart'));
    }
    assert.equal(calls.filter((call) => call === 'upgrade').length, 1);
  } finally { spy.mockRestore(); }
});
