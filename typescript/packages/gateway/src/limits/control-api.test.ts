// The `/control/v1` budgets, pricing and spend routes, through the assembled
// root: every request meets the single gate, a budget write is held to what
// the workspaces model allows (a workspace's or the org's budget is its
// policy, set through its own reviewed routes), each write is one audited
// event, and every amount is shown through the workspaces `redactMoney` for
// the reader.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { createInMemorySpendStore, SpendStoreUnavailableError, type SpendSettlement, type SpendStore } from '@tokedex/ports';
import { conformanceCalls } from '@tokedex/ports/conformance';
import { mintVirtualKey } from '../auth/virtual-key-verifier.js';
import {
  PROJECT_VIEWER,
  PROJECT_WORKSPACE,
  DEFAULT_WORKSPACE_ID,
  ENV,
  MASTER_TOKEN,
  MEMBER_USER,
  bearer,
  accessHarness,
  mintManagementKey,
  signIn,
  T0,
  type AccessHarness,
} from '../access/control-plane.fixtures.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { compilePriceCard, type PriceCardInput } from '@tokedex/provider-configuration/pricing';
import type { ResolvedPrice } from '../pricing/types.js';
import { limitsModel, paidPriceKey } from './limits.fixtures.js';

type Body = Record<string, unknown>;

const MASTER = bearer(MASTER_TOKEN);
/** The model the tests infer with, and the price key its one deployment bills under. */
const model = (): string => limitsModel().model;
const priceKey = (): { readonly provider: string; readonly model: string } => ({ provider: limitsModel().provider, model: limitsModel().upstream });

async function call(harness: AccessHarness, method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<{ readonly status: number; readonly body: Body }> {
  const response = await harness.request(path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Body) };
}

function code(result: { readonly body: Body }): string | undefined {
  return (result.body['error'] as { code?: string } | undefined)?.code;
}

/** The actions of the changes that committed, oldest first. */
async function actions(harness: AccessHarness, outcome = 'committed'): Promise<readonly string[]> {
  const journal = await harness.journal();
  const operation = (record: Body) => (record['correlation'] as Body)['operationId'];
  const ended = new Set(journal.filter((record) => record['eventType'] === 'control.change.completed' && (record['data'] as Body)['outcome'] === outcome).map(operation));
  return journal
    .filter((record) => record['eventType'] === 'control.change.requested' && ended.has(operation(record)))
    .map((record) => String((record['data'] as Body)['action']));
}

/** An inference key of the project workspace, and a price that makes each call (1 token in, 1 out) cost $2. */
async function pricedKey(harness: AccessHarness): Promise<{ readonly keyId: string; readonly token: string }> {
  const priced = await call(harness, 'POST', '/control/v1/pricing/overrides', MASTER, { ...priceKey(), price: { input: '1000000', output: '1000000' } });
  assert.equal(priced.status, 201, JSON.stringify(priced.body));
  const minted = await call(harness, 'POST', '/control/v1/inference-keys', MASTER, { name: 'project', allowedModels: null, owner: { kind: 'service', workspaceId: PROJECT_WORKSPACE } });
  assert.equal(minted.status, 201, JSON.stringify(minted.body));
  return { keyId: String(minted.body['id']), token: String(minted.body['token']) };
}

/**
 * A policy budget, set as the master key through the reviewed route that
 * writes it: `path` is `/control/v1/policy` for the org's own
 * budget or per-key default, or a workspace's guardrail for its budget.
 */
async function policyBudget(harness: AccessHarness, path: string, body: Body): Promise<void> {
  const preview = await call(harness, 'PUT', `${path}?dryRun=true`, MASTER, body);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const applied = await call(harness, 'PUT', path, MASTER, { ...body, acknowledge: (preview.body['review'] as Body)['digest'] });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
}

/** The one budget of this target kind, as the master key lists it. */
async function budgetOf(harness: AccessHarness, targetKind: string): Promise<Body> {
  const listed = await call(harness, 'GET', `/control/v1/budgets?targetKind=${targetKind}`, MASTER);
  const [budget, ...rest] = listed.body['data'] as Body[];
  assert.ok(budget !== undefined && rest.length === 0, JSON.stringify(listed.body));
  return budget;
}

async function infer(harness: AccessHarness, token: string): Promise<number> {
  const response = await harness.request('/v1/chat/completions', {
    method: 'POST',
    headers: bearer(token),
    body: JSON.stringify({ model: model(), messages: [{ role: 'user', content: 'hi' }] }),
  });
  await response.arrayBuffer();
  return response.status;
}

describe('control API: budgets', () => {
  it('creates, reads, edits and deletes a budget, one audited event each, and the gate enforces it', async () => {
    const harness = await accessHarness();
    try {
      const { keyId, token } = await pricedKey(harness);
      const created = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: { kind: 'key', id: keyId }, window: 'month', limit: '3' });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const id = String(created.body['id']);
      assert.match(id, /^bud_[0-9A-HJKMNP-TV-Z]{26}$/);
      assert.deepEqual(created.body['limit'], { amount: '3.000000', currency: 'USD' });
      assert.deepEqual(created.body['alertThresholds'], [50, 75, 90, 100]);
      assert.deepEqual((created.body['progress'] as Body)['spent'], { amount: '0.000000', currency: 'USD' });

      const duplicate = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: { kind: 'key', id: keyId }, window: 'month', limit: '5' });
      assert.deepEqual([duplicate.status, code(duplicate)], [409, 'unique_conflict']);

      assert.equal(await infer(harness, token), 200);
      assert.equal(await infer(harness, token), 200);
      assert.equal(await infer(harness, token), 402);
      const read = await call(harness, 'GET', `/control/v1/budgets/${id}`, MASTER);
      assert.equal((read.body['progress'] as Body)['state'], 'exceeded');
      assert.deepEqual((read.body['progress'] as Body)['spent'], { amount: '4.000000', currency: 'USD' });

      const moved = await call(harness, 'PATCH', `/control/v1/budgets/${id}`, MASTER, { window: 'day' });
      assert.deepEqual([moved.status, code(moved)], [400, 'validation_failed']);
      const raised = await call(harness, 'PATCH', `/control/v1/budgets/${id}`, MASTER, { limit: '20', note: 'team A' });
      assert.equal(raised.status, 200, JSON.stringify(raised.body));
      assert.equal(await infer(harness, token), 200, 'the raised limit binds at once');

      const list = await call(harness, 'GET', '/control/v1/budgets?targetKind=key', MASTER);
      assert.deepEqual((list.body['data'] as Body[]).map((budget) => budget['id']), [id]);

      const removed = await call(harness, 'DELETE', `/control/v1/budgets/${id}`, MASTER);
      assert.deepEqual(removed.body, { object: 'budget', id, deleted: true });
      assert.equal((await call(harness, 'GET', `/control/v1/budgets/${id}`, MASTER)).status, 404);
      assert.deepEqual((await actions(harness)).filter((action) => action.startsWith('budget.')), ['budget.create', 'budget.update', 'budget.delete']);
    } finally {
      await harness.close();
    }
  });

  it('refuses every writer, the master key included, a budget kept as workspace policy, as the writer\'s own rejected attempt', async () => {
    const harness = await accessHarness();
    try {
      const { keyId } = await pricedKey(harness);
      const { token } = await mintManagementKey(harness, [{ permissions: ['budgets.read', 'budgets.manage'], scope: {} }]);
      const operator = bearer(token);
      const policies = [{ kind: 'org' }, { kind: 'workspace', id: PROJECT_WORKSPACE }, { kind: 'each', member: 'key' }];
      for (const target of policies) {
        const refused = await call(harness, 'POST', '/control/v1/budgets', operator, { target, window: 'month', limit: '1' });
        assert.deepEqual([refused.status, code(refused)], [409, 'managed_by_workspace_policy'], JSON.stringify(target));
      }
      const org = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: { kind: 'org' }, window: 'month', limit: '1' });
      assert.deepEqual([org.status, code(org)], [409, 'managed_by_workspace_policy'], 'the master key sets it as policy too');
      // A single key's budget is the org's operator's to set, raise and lift.
      const own = await call(harness, 'POST', '/control/v1/budgets', operator, { target: { kind: 'key', id: keyId }, window: 'month', limit: '1000' });
      assert.equal(own.status, 201, JSON.stringify(own.body));
      const id = String(own.body['id']);
      assert.equal((await call(harness, 'PATCH', `/control/v1/budgets/${id}`, operator, { limit: '2000' })).status, 200);
      assert.equal((await call(harness, 'DELETE', `/control/v1/budgets/${id}`, operator)).status, 200);
      // The refused writes are journaled as the actor's own rejected attempts.
      assert.deepEqual(await actions(harness, 'rejected'), ['budget.create', 'budget.create', 'budget.create', 'budget.create']);
      assert.deepEqual((await actions(harness)).filter((action) => action.startsWith('budget.')), ['budget.create', 'budget.update', 'budget.delete']);
    } finally {
      await harness.close();
    }
  });

  it('refuses every writer, the master key included, a change or delete of a policy budget through the budget routes', async () => {
    const harness = await accessHarness();
    try {
      await policyBudget(harness, `/control/v1/workspaces/${PROJECT_WORKSPACE}/guardrail`, { budget: { window: 'month', limit: '10' } });
      await policyBudget(harness, '/control/v1/policy', { budget: { window: 'month', limit: '100' }, keyBudgetDefault: { window: 'day', limit: '5' } });
      const listed = async () => (await call(harness, 'GET', '/control/v1/budgets', MASTER)).body['data'] as Body[];
      const policies = await listed();
      assert.deepEqual(policies.map((budget) => (budget['target'] as Body)['kind']).sort(), ['each', 'org', 'workspace']);
      const { token } = await mintManagementKey(harness, [{ permissions: ['budgets.read', 'budgets.manage'], scope: {} }]);
      for (const writer of [bearer(token), MASTER]) {
        for (const budget of policies) {
          const path = `/control/v1/budgets/${String(budget['id'])}`;
          const raised = await call(harness, 'PATCH', path, writer, { limit: '100000' });
          assert.deepEqual([raised.status, code(raised)], [409, 'managed_by_workspace_policy'], JSON.stringify(budget['target']));
          const removed = await call(harness, 'DELETE', path, writer);
          assert.deepEqual([removed.status, code(removed)], [409, 'managed_by_workspace_policy'], JSON.stringify(budget['target']));
        }
      }
      assert.deepEqual(await listed(), policies, 'every policy budget stands as it was');
      // Each refusal is the writer's own rejected attempt, journaled as such.
      assert.deepEqual(await actions(harness, 'rejected'), Array.from({ length: 6 }, () => ['budget.update', 'budget.delete']).flat());
    } finally {
      await harness.close();
    }
  });

  it('lists every budget that applies in a workspace: the organisation\'s, marked inherited, the workspace\'s and its keys\'', async () => {
    const harness = await accessHarness();
    try {
      const { keyId } = await pricedKey(harness);
      assert.equal((await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: { kind: 'key', id: keyId }, window: 'month', limit: '3' })).status, 201);
      const guardrail = (keyBudgetDefault: Body) => policyBudget(harness, `/control/v1/workspaces/${PROJECT_WORKSPACE}/guardrail`, { budget: { window: 'month', limit: '10' }, keyBudgetDefault });
      await guardrail({ window: 'week', limit: '2' });
      await policyBudget(harness, '/control/v1/policy', { budget: { window: 'month', limit: '100' }, keyBudgetDefault: { window: 'day', limit: '5' } });
      // Each row as `kind:id@within inherited`, the last only when the list is read for a workspace.
      const rows = async (query: string) => ((await call(harness, 'GET', `/control/v1/budgets${query}`, MASTER)).body['data'] as Body[]).map((budget) => {
        const target = budget['target'] as Body;
        const within = (target['within'] as Body | undefined)?.['id'];
        return `${String(target['kind'])}:${String(target['id'] ?? '')}${within === undefined ? '' : `@${String(within)}`}${'inherited' in budget ? ` ${String(budget['inherited'])}` : ''}`;
      }).sort();
      const projectOwn = [`each:@${PROJECT_WORKSPACE} false`, `key:${keyId} false`, 'org: true', `workspace:${PROJECT_WORKSPACE} false`];
      assert.deepEqual(await rows(`?workspaceId=${PROJECT_WORKSPACE}`), [...projectOwn, 'each: true'].sort(), 'per-key defaults for different windows both bind');
      assert.deepEqual(await rows(`?workspaceId=${DEFAULT_WORKSPACE_ID}`), ['each: true', 'org: true'], 'another workspace\'s budget, per-key default and keys are not this one\'s');
      assert.deepEqual(await rows(''), ['each:', `each:@${PROJECT_WORKSPACE}`, `key:${keyId}`, 'org:', `workspace:${PROJECT_WORKSPACE}`].sort(), 'an unfiltered list marks nothing');

      // Written with no ceiling in the organisation's window, the workspace's per-key default replaces the organisation's there, and only there.
      await guardrail({ window: 'day', limit: '2' });
      const projectDefault = ((await call(harness, 'GET', '/control/v1/budgets?targetKind=each', MASTER)).body['data'] as Body[])
        .find((budget) => (budget['target'] as Body)['within'] !== undefined);
      assert.deepEqual([projectDefault?.['window'], projectDefault?.['overridesDefaults']], ['day', true]);
      assert.deepEqual(await rows(`?workspaceId=${PROJECT_WORKSPACE}`), projectOwn.sort(), 'the organisation\'s per-key default binds no key here');
      assert.deepEqual(await rows(`?workspaceId=${DEFAULT_WORKSPACE_ID}`), ['each: true', 'org: true']);
    } finally {
      await harness.close();
    }
  });

  it('answers a malformed budget target as a validation error, whoever writes it', async () => {
    const harness = await accessHarness();
    try {
      const { token: scoped } = await mintManagementKey(harness, [{ permissions: ['budgets.read', 'budgets.manage'], scope: { workspaceIds: [PROJECT_WORKSPACE] } }]);
      const { token: operator } = await mintManagementKey(harness, [{ permissions: ['budgets.read', 'budgets.manage'], scope: {} }]);
      const malformed = [
        { target: { kind: 'workspce', id: PROJECT_WORKSPACE }, param: 'target.kind' },
        { target: { kind: 'workspace', id: 'not an id' }, param: 'target.id' },
        { target: PROJECT_WORKSPACE, param: 'target' },
      ];
      for (const writer of [bearer(scoped), bearer(operator), MASTER]) {
        for (const { target, param } of malformed) {
          const refused = await call(harness, 'POST', '/control/v1/budgets', writer, { target, window: 'month', limit: '1' });
          assert.deepEqual([refused.status, code(refused), (refused.body['error'] as Body | undefined)?.['param']], [400, 'validation_failed', param], JSON.stringify(refused.body));
        }
      }
      assert.deepEqual((await actions(harness)).filter((action) => action.startsWith('budget.')), []);
    } finally {
      await harness.close();
    }
  });

  it('credits spend back with an audited adjustment, install-wide only', async () => {
    const harness = await accessHarness();
    try {
      const { keyId, token } = await pricedKey(harness);
      const budget = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: { kind: 'key', id: keyId }, window: 'day', limit: '2' });
      const id = String(budget.body['id']);
      assert.equal(await infer(harness, token), 200);
      assert.equal(await infer(harness, token), 402);
      const { token: scoped } = await mintManagementKey(harness, [{ permissions: ['budgets.manage'], scope: { workspaceIds: [PROJECT_WORKSPACE] } }]);
      const refused = await call(harness, 'POST', `/control/v1/budgets/${id}/adjustments`, bearer(scoped), { amount: '-2', reasonCode: 'refund' });
      assert.deepEqual([refused.status, code(refused)], [403, 'permission_denied']);
      const zero = await call(harness, 'POST', `/control/v1/budgets/${id}/adjustments`, MASTER, { amount: '0', reasonCode: 'refund' });
      assert.deepEqual([zero.status, code(zero)], [400, 'validation_failed']);
      const credit = await call(harness, 'POST', `/control/v1/budgets/${id}/adjustments`, MASTER, { amount: '-1.5', reasonCode: 'refund' });
      assert.equal(credit.status, 201, JSON.stringify(credit.body));
      assert.deepEqual([credit.body['window'], credit.body['amount']], ['day', { amount: '-1.500000', currency: 'USD' }]);
      assert.equal(await infer(harness, token), 200, '$0.50 of $2 spent after the credit');
      assert.deepEqual((await actions(harness)).filter((action) => action === 'budget.adjust'), ['budget.adjust']);
    } finally {
      await harness.close();
    }
  });

  it('answers an adjustment only once the ledger holds it: a write that fails is journaled failed and applies nothing', async () => {
    const inner = createInMemorySpendStore({ now: () => T0 });
    let failing = false;
    const spend: SpendStore = {
      ...inner,
      apply: async (entries, options) => {
        if (failing && entries.some((entry) => entry.kind === 'adjustment')) throw new SpendStoreUnavailableError('the disk is full');
        return inner.apply(entries, options);
      },
    };
    const harness = await accessHarness({ spend });
    try {
      const { keyId, token } = await pricedKey(harness);
      const budget = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: { kind: 'key', id: keyId }, window: 'day', limit: '2' });
      const id = String(budget.body['id']);
      assert.equal(await infer(harness, token), 200);
      assert.equal(await infer(harness, token), 402);
      failing = true;
      const lost = await call(harness, 'POST', `/control/v1/budgets/${id}/adjustments`, MASTER, { amount: '-1.5', reasonCode: 'refund' });
      assert.deepEqual([lost.status, code(lost)], [503, 'ledger_unavailable']);
      assert.equal(await infer(harness, token), 402, 'nothing was credited');
      assert.deepEqual((await inner.settlements({ limit: 100 })).filter((entry) => entry.kind === 'adjustment'), []);
      assert.deepEqual([(await actions(harness)).includes('budget.adjust'), await actions(harness, 'failed')], [false, ['budget.adjust']], 'journaled failed, never committed');
      failing = false;
      assert.equal((await call(harness, 'POST', `/control/v1/budgets/${id}/adjustments`, MASTER, { amount: '-1.5', reasonCode: 'refund' })).status, 201);
      assert.equal((await inner.settlements({ limit: 100 })).filter((entry) => entry.kind === 'adjustment').length, 1, 'durable when answered');
      assert.equal(await infer(harness, token), 200);
    } finally {
      await harness.close();
    }
  });

  it('applies an adjustment a retry repeats once: the same Idempotency-Key answers it again', async () => {
    const harness = await accessHarness();
    try {
      const { keyId, token } = await pricedKey(harness);
      const budget = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: { kind: 'key', id: keyId }, window: 'day', limit: '4' });
      const id = String(budget.body['id']);
      assert.equal(await infer(harness, token), 200);
      assert.equal(await infer(harness, token), 200);
      const keyed = { ...MASTER, 'idempotency-key': 'refund-7781' };
      const first = await call(harness, 'POST', `/control/v1/budgets/${id}/adjustments`, keyed, { amount: '-1', reasonCode: 'refund' });
      const again = await call(harness, 'POST', `/control/v1/budgets/${id}/adjustments`, keyed, { amount: '-1', reasonCode: 'refund' });
      assert.deepEqual([first.status, again.status], [201, 201]);
      assert.deepEqual(again.body, first.body, 'the retry is answered as the first was');
      assert.equal(harness.runtime.limits.ledger.spent({ kind: 'key', id: keyId }, 'day', harness.now), 3_000_000_000, 'credited once');
      assert.deepEqual((await actions(harness)).filter((action) => action === 'budget.adjust'), ['budget.adjust'], 'one change journaled');
      const different = await call(harness, 'POST', `/control/v1/budgets/${id}/adjustments`, keyed, { amount: '-2', reasonCode: 'refund' });
      assert.deepEqual([different.status, code(different)], [409, 'unique_conflict']);
      // Without a key, each request is its own adjustment.
      for (let request = 0; request < 2; request += 1) assert.equal((await call(harness, 'POST', `/control/v1/budgets/${id}/adjustments`, MASTER, { amount: '-1', reasonCode: 'refund' })).status, 201);
      assert.equal(harness.runtime.limits.ledger.spent({ kind: 'key', id: keyId }, 'day', harness.now), 1_000_000_000);
    } finally {
      await harness.close();
    }
  });

  it('adjusts the window a request names or none, and still answers a retry of one made before that window ended', async () => {
    const harness = await accessHarness();
    try {
      const { keyId, token } = await pricedKey(harness);
      const budget = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: { kind: 'key', id: keyId }, window: 'day', limit: '10' });
      const id = String(budget.body['id']);
      const adjust = (headers: Record<string, string>, body: Body) => call(harness, 'POST', `/control/v1/budgets/${id}/adjustments`, headers, body);
      const progress = async () => (await call(harness, 'GET', `/control/v1/budgets/${id}`, MASTER)).body['progress'] as Body;
      const spent = (at = harness.now) => harness.runtime.limits.ledger.spent({ kind: 'key', id: keyId }, 'day', at);
      assert.equal(await infer(harness, token), 200);
      assert.equal(await infer(harness, token), 200);
      const before = await progress();
      const windowStart = before['windowStart'];
      const malformed = await adjust(MASTER, { amount: '-1', reasonCode: 'grant', windowStart: 'yesterday' });
      assert.deepEqual([malformed.status, code(malformed), (malformed.body['error'] as Body)['param']], [400, 'validation_failed', 'windowStart']);
      const keyed = { ...MASTER, 'idempotency-key': 'reset-1' };
      const applied = await adjust(keyed, { amount: '-1', reasonCode: 'grant', windowStart });
      assert.equal(applied.status, 201, JSON.stringify(applied.body));

      // The next day, the key spends $2 there.
      harness.now = Date.parse(String(before['resetsAt'])) + 60_000;
      assert.equal(await infer(harness, token), 200);
      // A retry of the one made yesterday, its answer lost, is answered as the first was and credits nothing more.
      const retried = await adjust(keyed, { amount: '-1', reasonCode: 'grant', windowStart });
      assert.deepEqual([retried.status, retried.body], [201, applied.body]);
      // A credit worked out from yesterday's count, sent now, takes nothing off today's.
      const late = await adjust({ ...MASTER, 'idempotency-key': 'reset-2' }, { amount: '-3', reasonCode: 'grant', windowStart });
      assert.deepEqual([late.status, code(late), (late.body['error'] as Body)['param']], [409, 'budget_window_ended', 'windowStart']);
      // The same key naming today is another adjustment than the one it made.
      const today = (await progress())['windowStart'];
      const reused = await adjust(keyed, { amount: '-1', reasonCode: 'grant', windowStart: today });
      assert.deepEqual([reused.status, code(reused)], [409, 'unique_conflict']);
      assert.equal(spent(), 2_000_000_000, 'today is untouched');
      assert.deepEqual(await actions(harness, 'failed'), [], 'refused before any change began');

      // The day turns between the check and the write: judged again in the write, the credit lands nowhere.
      const counting = harness.now;
      const ledger = harness.runtime.limits.ledger;
      const read = ledger.spent.bind(ledger);
      let turning = true;
      ledger.spent = (scope, window, at) => {
        const counted = read(scope, window, at);
        if (turning) harness.now = Date.parse(String(today)) + 86_400_000 + 60_000;
        return counted;
      };
      const raced = await adjust(MASTER, { amount: '-2', reasonCode: 'grant', windowStart: today });
      turning = false;
      assert.deepEqual([raced.status, code(raced)], [409, 'budget_window_ended']);
      assert.deepEqual(await actions(harness, 'failed'), ['budget.adjust'], 'begun and refused in the write');
      assert.deepEqual([spent(counting), spent()], [2_000_000_000, 0]);
      // Named for the window it counts now, it lands there.
      assert.equal(await infer(harness, token), 200);
      const landed = await adjust(MASTER, { amount: '-2', reasonCode: 'grant', windowStart: (await progress())['windowStart'] });
      assert.equal(landed.status, 201, JSON.stringify(landed.body));
      assert.deepEqual([spent(counting), spent()], [2_000_000_000, 0]);
      assert.deepEqual((await actions(harness)).filter((action) => action === 'budget.adjust'), ['budget.adjust', 'budget.adjust']);
    } finally {
      await harness.close();
    }
  });

  it('holds a credit to what the budget has counted', async () => {
    const harness = await accessHarness();
    try {
      const { keyId, token } = await pricedKey(harness);
      const budget = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: { kind: 'key', id: keyId }, window: 'day', limit: '99' });
      const id = String(budget.body['id']);
      assert.equal(await infer(harness, token), 200);
      assert.equal(await infer(harness, token), 200);
      const { token: operatorToken } = await mintManagementKey(harness, [{ permissions: ['budgets.read', 'budgets.manage'], scope: {} }]);
      const within = await call(harness, 'POST', `/control/v1/budgets/${id}/adjustments`, bearer(operatorToken), { amount: '-1', reasonCode: 'grant' });
      assert.equal(within.status, 201, JSON.stringify(within.body));
      // Nobody, the master key included, credits back more than was counted.
      const overdrawn = await call(harness, 'POST', `/control/v1/budgets/${id}/adjustments`, MASTER, { amount: '-5000000', reasonCode: 'refund' });
      assert.deepEqual([overdrawn.status, code(overdrawn)], [400, 'validation_failed']);
      const rest = await call(harness, 'POST', `/control/v1/budgets/${id}/adjustments`, MASTER, { amount: '-3', reasonCode: 'refund' });
      assert.equal(rest.status, 201, JSON.stringify(rest.body));
      const read = await call(harness, 'GET', `/control/v1/budgets/${id}`, MASTER);
      assert.deepEqual((read.body['progress'] as Body)['spent'], { amount: '0.000000', currency: 'USD' }, 'every credit is in the view: none drove the counter below zero');
      assert.equal(harness.runtime.limits.ledger.spent({ kind: 'key', id: keyId }, 'day', harness.now), 0);
      assert.deepEqual(await actions(harness, 'rejected'), ['budget.adjust']);
    } finally {
      await harness.close();
    }
  });

  it('holds a credit to what the spend store holds, which another replica may have credited already', async () => {
    const spend = createInMemorySpendStore({ now: () => T0 });
    const harness = await accessHarness({ spend });
    try {
      const { keyId, token } = await pricedKey(harness);
      const budget = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: { kind: 'key', id: keyId }, window: 'day', limit: '2' });
      const id = String(budget.body['id']);
      assert.equal(await infer(harness, token), 200);
      await harness.runtime.limits.ledger.flush();
      // Another replica gives the $2 back; this one's view has not seen it.
      await spend.apply([{ settlementId: 'adj:elsewhere', kind: 'adjustment', admittedAt: harness.now, settledAt: harness.now, scopes: [{ kind: 'key', id: keyId }], windows: ['day'], costNanoUsd: -2_000_000_000, pricing: 'none', reasonCode: 'refund' }]);
      assert.equal(harness.runtime.limits.ledger.spent({ kind: 'key', id: keyId }, 'day', harness.now), 2_000_000_000, 'the view still counts $2');
      const again = await call(harness, 'POST', `/control/v1/budgets/${id}/adjustments`, MASTER, { amount: '-2', reasonCode: 'refund' });
      assert.deepEqual([again.status, code(again)], [400, 'validation_failed'], JSON.stringify(again.body));
      assert.match(String((again.body['error'] as Body)['message']), /at most what the budget has counted in this window: \$0\.0+$/, 'judged on what the store holds');
      assert.deepEqual((await spend.settlements({ limit: 10 })).filter((entry) => entry.kind === 'adjustment').map((entry) => entry.settlementId), ['adj:elsewhere'], 'nothing more was credited');
      // Passed this replica's check and lost at the store: journaled as the conflict it lost, never committed.
      assert.deepEqual([await actions(harness), await actions(harness, 'failed')], [['price_override.set', 'inference_key.create', 'budget.create'], ['budget.adjust']]);
      const ended = (await harness.journal()).filter((record) => record['eventType'] === 'control.change.completed' && (record['data'] as Body)['outcome'] === 'failed');
      assert.deepEqual(ended.map((record) => (record['data'] as Body)['reasonCode']), ['write_conflict']);
    } finally {
      await harness.close();
    }
  });

  it('says where a lifetime budget counts from: its creation, or each member\'s first call', async () => {
    const harness = await accessHarness();
    try {
      const { keyId, token } = await pricedKey(harness);
      assert.equal(await infer(harness, token), 200);
      // The key's workspace's budget, the org's and its per-key default are all policy.
      await policyBudget(harness, `/control/v1/workspaces/${PROJECT_WORKSPACE}/guardrail`, { budget: { window: 'total', limit: '100' } });
      const own = await budgetOf(harness, 'workspace');
      assert.deepEqual([own['counting'], own['countsFrom']], ['since_creation', new Date(T0).toISOString()]);
      assert.deepEqual((own['progress'] as Body)['spent'], { amount: '0.000000', currency: 'USD' }, 'the $2 before it is not its');
      await policyBudget(harness, '/control/v1/policy', { budget: { window: 'month', limit: '30' }, keyBudgetDefault: { window: 'total', limit: '3' } });
      const each = await budgetOf(harness, 'each');
      assert.deepEqual([each['counting'], each['countsFrom']], ['member_lifetime', null]);
      const monthly = await budgetOf(harness, 'org');
      assert.deepEqual([monthly['counting'], monthly['countsFrom']], ['window', null]);
      // The default counts the $2 its member spent before it existed: $2 of $3 leaves room for one call.
      assert.equal(await infer(harness, token), 200);
      assert.equal(await infer(harness, token), 402);
      const members = await call(harness, 'GET', `/control/v1/budgets/${String(each['id'])}/members`, MASTER);
      assert.deepEqual((members.body['data'] as Body[]).map((member) => [(member['scope'] as Body)['id'], (member['spent'] as Body)['amount']]), [[keyId, '4.000000']]);
    } finally {
      await harness.close();
    }
  });

  it('lists the members a default binds, each against the default\'s limit', async () => {
    const harness = await accessHarness();
    try {
      const { keyId, token } = await pricedKey(harness);
      const other = await call(harness, 'POST', '/control/v1/inference-keys', MASTER, { name: 'other', allowedModels: null, owner: { kind: 'service', workspaceId: PROJECT_WORKSPACE } });
      await policyBudget(harness, '/control/v1/policy', { keyBudgetDefault: { window: 'month', limit: '3' } });
      const each = await budgetOf(harness, 'each');
      assert.equal(each['progress'], undefined, 'a default has no one counter');
      assert.equal(await infer(harness, token), 200);
      assert.equal(await infer(harness, token), 200);
      assert.equal(await infer(harness, token), 402, 'each key is held to the default');
      assert.equal(await infer(harness, String(other.body['token'])), 200, 'and no key to another\'s spend');
      const members = await call(harness, 'GET', `/control/v1/budgets/${String(each['id'])}/members`, MASTER);
      assert.equal(members.status, 200, JSON.stringify(members.body));
      assert.deepEqual((members.body['data'] as Body[]).map((member) => [(member['scope'] as Body)['id'], (member['spent'] as Body)['amount'], member['state']]), [
        [keyId, '4.000000', 'exceeded'],
        [other.body['id'], '2.000000', 'ok'],
      ]);
    } finally {
      await harness.close();
    }
  });

  it('refuses a target nothing here budgets, and a malformed one', async () => {
    const harness = await accessHarness();
    try {
      const { keyId } = await pricedKey(harness);
      // A person's spend in one workspace is a counter, not a target: a person's budget names them and the workspace.
      const member = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: { kind: 'member', id: `${DEFAULT_WORKSPACE_ID}:${MEMBER_USER}` }, window: 'month', limit: '1' });
      assert.deepEqual([member.status, code(member)], [400, 'validation_failed']);
      const stranger = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: { kind: 'user', id: MEMBER_USER, role: 'admin' }, window: 'month', limit: '1' });
      assert.deepEqual([stranger.status, code(stranger)], [400, 'validation_failed']);
      const stray = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: { kind: 'key', id: keyId, role: 'admin' }, window: 'month', limit: '1' });
      assert.deepEqual([stray.status, code(stray)], [400, 'validation_failed']);
      // A default applies to every key: there is no default over every workspace, or every person.
      for (const target of [{ kind: 'each', member: 'workspace' }, { kind: 'each', member: 'workspace', within: { kind: 'workspace', id: DEFAULT_WORKSPACE_ID } }, { kind: 'each', member: 'user' }]) {
        const each = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target, window: 'month', limit: '1' });
        assert.deepEqual([each.status, code(each), (each.body['error'] as Body | undefined)?.['param']], [400, 'validation_failed', 'target.member'], JSON.stringify(target));
      }
      const zero = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: { kind: 'key', id: keyId }, window: 'month', limit: '0' });
      assert.deepEqual([zero.status, code(zero)], [400, 'validation_failed']);
      const float = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: { kind: 'key', id: keyId }, window: 'month', limit: 1.5 });
      assert.deepEqual([float.status, code(float)], [400, 'validation_failed']);
    } finally {
      await harness.close();
    }
  });

  it('ends a key\'s own budget with the key\'s revocation, keeps the spend it counted, and refuses a new one', async () => {
    const harness = await accessHarness();
    try {
      const { keyId, token } = await pricedKey(harness);
      const created = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: { kind: 'key', id: keyId }, window: 'month', limit: '3' });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const id = String(created.body['id']);
      assert.equal(await infer(harness, token), 200);
      assert.equal(await infer(harness, token), 200);
      const revoked = await call(harness, 'POST', `/control/v1/inference-keys/${keyId}/revoke`, MASTER, {});
      assert.equal(revoked.status, 200, JSON.stringify(revoked.body));

      assert.equal((await call(harness, 'GET', `/control/v1/budgets/${id}`, MASTER)).status, 404);
      assert.deepEqual((await call(harness, 'GET', '/control/v1/budgets?targetKind=key', MASTER)).body['data'], []);
      const subject = await call(harness, 'GET', `/control/v1/spend/subject?keyId=${keyId}`, MASTER);
      assert.equal(subject.status, 200, JSON.stringify(subject.body));
      assert.deepEqual(subject.body['budgets'], []);
      assert.deepEqual((subject.body['spend'] as Body)['month'], { amount: '4.000000', currency: 'USD' }, 'the spend it counted stays');
      const again = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: { kind: 'key', id: keyId }, window: 'month', limit: '3' });
      assert.deepEqual([again.status, code(again)], [409, 'key_revoked']);
      assert.deepEqual((await actions(harness)).filter((action) => action.startsWith('budget.')), ['budget.create'], 'the revocation ended it, with no event of its own');
    } finally {
      await harness.close();
    }
  });

  it('budgets a key only while some key holds its id: a store config key\'s id or an id no key ever held does not', async () => {
    const stored = mintVirtualKey(undefined, ENV);
    const harness = await accessHarness({ virtualKeys: [{ ...stored.entry, allowedModels: [model()] }] });
    try {
      const configured = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: { kind: 'key', id: stored.entry.keyId }, window: 'month', limit: '3' });
      assert.deepEqual([configured.status, code(configured)], [404, 'not_found']);
      const unheld = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: { kind: 'key', id: '01J9ZX0000000000000000NONE' }, window: 'month', limit: '3' });
      assert.deepEqual([unheld.status, code(unheld)], [404, 'not_found']);
    } finally {
      await harness.close();
    }
  });

  it('shows a scoped reader only the budgets its grant reaches, and 404 for the rest', async () => {
    const harness = await accessHarness();
    try {
      await policyBudget(harness, `/control/v1/workspaces/${PROJECT_WORKSPACE}/guardrail`, { budget: { window: 'month', limit: '10' } });
      await policyBudget(harness, '/control/v1/policy', { budget: { window: 'month', limit: '100' } });
      const [mine, org] = [await budgetOf(harness, 'workspace'), await budgetOf(harness, 'org')];
      const { token } = await mintManagementKey(harness, [{ permissions: ['budgets.read'], scope: { workspaceIds: [PROJECT_WORKSPACE] } }]);
      const list = await call(harness, 'GET', '/control/v1/budgets', bearer(token));
      assert.equal(list.status, 200, JSON.stringify(list.body));
      assert.deepEqual((list.body['data'] as Body[]).map((budget) => budget['id']), [mine['id']]);
      assert.equal((await call(harness, 'GET', `/control/v1/budgets/${String(org['id'])}`, bearer(token))).status, 404);
      assert.equal((await call(harness, 'GET', `/control/v1/budgets/${String(mine['id'])}`, bearer(token))).status, 200);
    } finally {
      await harness.close();
    }
  });

  it('shows a scoped reader a key\'s own budget only with that key\'s spend, and never lets it write one', async () => {
    const harness = await accessHarness();
    try {
      const { keyId } = await pricedKey(harness);
      const created = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: { kind: 'key', id: keyId }, window: 'month', limit: '3' });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const id = String(created.body['id']);
      const reader = async (permissions: readonly string[], workspaceId: string) => bearer((await mintManagementKey(harness, [{ permissions, scope: { workspaceIds: [workspaceId] } }])).token);
      const listed = async (headers: Record<string, string>) => {
        const list = await call(harness, 'GET', `/control/v1/budgets?targetKind=key&targetId=${keyId}`, headers);
        assert.equal(list.status, 200, JSON.stringify(list.body));
        return (list.body['data'] as Body[]).map((budget) => budget['id']);
      };

      const budgetsOnly = await reader(['budgets.read'], PROJECT_WORKSPACE);
      assert.deepEqual(await listed(budgetsOnly), [], 'budgets.read alone does not reach a key\'s budget');
      assert.equal((await call(harness, 'GET', `/control/v1/budgets/${id}`, budgetsOnly)).status, 404);

      const withSpend = await reader(['budgets.read', 'spend.read'], PROJECT_WORKSPACE);
      assert.deepEqual(await listed(withSpend), [id]);
      const read = await call(harness, 'GET', `/control/v1/budgets/${id}`, withSpend);
      assert.deepEqual([read.status, (read.body['limit'] as Body | undefined)?.['amount']], [200, '3.000000'], JSON.stringify(read.body));
      const subject = await call(harness, 'GET', `/control/v1/spend/subject?keyId=${keyId}`, withSpend);
      assert.equal(subject.status, 200, JSON.stringify(subject.body));
      assert.deepEqual((subject.body['budgets'] as Body[]).filter((budget) => (budget['scope'] as Body)['kind'] === 'key').map((budget) => budget['budgetId']), [id]);

      const elsewhere = await reader(['budgets.read', 'spend.read'], DEFAULT_WORKSPACE_ID);
      assert.deepEqual(await listed(elsewhere), []);
      assert.equal((await call(harness, 'GET', `/control/v1/budgets/${id}`, elsewhere)).status, 404, 'a reader of another workspace is told it is not there');

      const manager = await reader(['budgets.read', 'spend.read', 'budgets.manage'], PROJECT_WORKSPACE);
      assert.equal((await call(harness, 'GET', `/control/v1/budgets/${id}`, manager)).status, 200);
      assert.equal((await call(harness, 'PATCH', `/control/v1/budgets/${id}`, manager, { limit: '300' })).status, 404, 'a key\'s budget is written as the install');
      assert.equal((await call(harness, 'DELETE', `/control/v1/budgets/${id}`, manager)).status, 404);
      // Nothing past the gate holds a key's budget to a ceiling, so a scoped
      // writer that could create one would lift the org's per-key default.
      const another = await call(harness, 'POST', '/control/v1/budgets', manager, { target: { kind: 'key', id: keyId }, window: 'day', limit: '1000' });
      assert.deepEqual([another.status, code(another), (another.body['error'] as Body | undefined)?.['permission']], [403, 'permission_denied', 'budgets.manage'], JSON.stringify(another.body));
      assert.deepEqual((await actions(harness)).filter((action) => action.startsWith('budget.')), ['budget.create']);
      assert.deepEqual(await actions(harness, 'rejected'), [], 'refused at the gate, before any change is attempted');
    } finally {
      await harness.close();
    }
  });
});

describe('control API: pricing', () => {
  it('shows admitted custom endpoints at independent declared prices through the same gate and hides pending revisions', async () => {
    const upstreamModelId = 'shared-priced-fixture';
    const customModels = [
      { publicModelId: 'endpoint-east', price: { input: '2', output: '9' } },
      { publicModelId: 'endpoint-west', price: { input: '7', output: '3' } },
      { publicModelId: 'endpoint-free', price: { free: true } },
    ].map((entry) => ({ ...entry, upstreamModelId, protocol: 'openai.chat-completions', baseUrl: 'https://endpoint.fixture.test' }));
    const harness = await accessHarness({ customModels });
    const rows = (body: Body) => (body['data'] as Body[]).filter((row) => row['model'] === upstreamModelId);
    try {
      const { token: reader } = await mintManagementKey(harness, [{ permissions: ['pricing.read'], scope: {} }]);
      const { token: unrelated } = await mintManagementKey(harness, [{ permissions: ['budgets.read'], scope: {} }]);
      assert.equal((await call(harness, 'GET', '/control/v1/pricing', bearer(unrelated))).status, 403);
      const listed = await call(harness, 'GET', '/control/v1/pricing', bearer(reader));
      assert.equal(listed.status, 200);
      const entries = rows(listed.body);
      assert.equal(entries.length, 3);
      assert.equal(new Set(entries.map((row) => row['deploymentId'])).size, 3);
      assert.deepEqual(entries.map((row) => [row['source'], row['price'], row['free']]), [
        ['deployment', { input: '2', output: '9' }, false], ['deployment', { input: '7', output: '3' }, false], ['deployment', { input: '0', output: '0' }, true],
      ]);
      assert.ok(entries.every((row) => typeof row['version'] === 'string' && /^sha256:[a-f0-9]{64}$/u.test(row['version'])));
      const availability = await call(harness, 'GET', `/control/v1/workspaces/${PROJECT_WORKSPACE}/availability`, MASTER);
      assert.equal(availability.status, 200);
      for (const entry of customModels) {
        const available = (availability.body['models'] as Body[]).find((row) => row['id'] === entry.publicModelId)!;
        const expected = 'free' in entry.price ? { input: '0', output: '0' } : entry.price;
        assert.deepEqual(available['prices'], [{ provider: 'operator', model: upstreamModelId, price: expected, free: 'free' in entry.price }]);
      }
      const member = await signIn(harness, MEMBER_USER);
      assert.equal((await call(harness, 'GET', '/control/v1/pricing', member)).status, 403, 'workspace access does not grant organisation pricing access');
      const ownAvailability = await call(harness, 'GET', `/control/v1/workspaces/${DEFAULT_WORKSPACE_ID}/availability`, member);
      assert.equal(ownAvailability.status, 200);
      const ownEndpoints = (ownAvailability.body['models'] as Body[]).filter((entry) => customModels.some((model) => model.publicModelId === entry['id']));
      assert.equal(ownEndpoints.length, 3);
      assert.ok(ownEndpoints.every((entry) => (entry['prices'] as Body[]).every((price) => Object.keys(price).sort().join() === 'free,model,price,provider')), 'workspace prices disclose no version, source or endpoint configuration');
      assert.equal((await call(harness, 'POST', '/control/v1/pricing/overrides', bearer(reader), { provider: 'operator', model: upstreamModelId, free: true })).status, 403);
      const east = customModels[0]!;
      const inventory = await call(harness, 'GET', '/control/compiled/custom-models', MASTER);
      const previous = (inventory.body['customModels'] as Body[]).find((entry) => entry['publicModelId'] === east.publicModelId)!;
      const edited = await call(harness, 'PUT', `/control/compiled/custom-models/${east.publicModelId}`, MASTER, {
        declaration: { ...east, price: { input: '11', output: '5' } }, revision: previous['revision'],
      });
      assert.equal(edited.status, 200, JSON.stringify(edited.body));
      const after = await call(harness, 'GET', '/control/v1/pricing', MASTER);
      assert.equal(rows(after.body).length, 2, 'an edited declaration is pending and its old price is gone');
      assert.deepEqual(rows(after.body), entries.slice(1), 'valid siblings and their versions stay unchanged');
      assert.equal((after.body['models'] as Body[]).some((entry) => entry['id'] === east.publicModelId), false);
      assert.equal((after.body['overrides'] as Body[]).some((entry) => entry['provider'] === 'operator'), false, 'endpoint editing writes no provider/model override');
      assert.equal(harness.upstream.calls, 0, 'inventory reads and pending edits dispatch no inference');
    } finally { await harness.close(); }
  });

  it('lists every deployment with its source, and sets, marks free and deletes an override', async () => {
    const harness = await accessHarness();
    // A key the catalogue prices above zero, so marking it free is a change.
    const key = paidPriceKey(harness.installed);
    const id = `${key.provider}:${key.model}`;
    try {
      const row = async () => {
        const listed = await call(harness, 'GET', '/control/v1/pricing', MASTER);
        assert.equal(listed.status, 200);
        return (listed.body['data'] as Body[]).find((entry) => entry['provider'] === key.provider && entry['model'] === key.model);
      };
      assert.deepEqual([(await row())?.['source'], (await row())?.['free'], (await row())?.['override']], ['catalogue', false, null]);
      const free = await call(harness, 'POST', '/control/v1/pricing/overrides', MASTER, { ...key, free: true, note: 'self-hosted' });
      assert.equal(free.status, 201, JSON.stringify(free.body));
      assert.deepEqual(free.body, {
        object: 'price_override', id: id, ...key, price: { input: '0', output: '0' }, free: true, note: 'self-hosted',
        updatedAt: new Date(T0).toISOString(),
      });
      const after = await row();
      assert.deepEqual([after?.['source'], after?.['free'], after?.['version']], ['override', true, `override:${new Date(T0).toISOString()}`]);
      assert.equal(((after?.['catalogue'] as Body | undefined)?.['sources'] as Body | undefined)?.['rates'] !== undefined, true, 'the catalogue price an override replaces is still shown');
      const both = await call(harness, 'POST', '/control/v1/pricing/overrides', MASTER, { ...key, free: true, price: { input: '1', output: '1' } });
      assert.deepEqual([both.status, code(both)], [400, 'validation_failed']);
      const repriced = await call(harness, 'PATCH', `/control/v1/pricing/overrides/${id}`, MASTER, { price: { input: '0.15', output: '0.6', cachedInput: '0.075' } });
      assert.equal(repriced.status, 200, JSON.stringify(repriced.body));
      assert.equal(repriced.body['free'], false);
      const float = await call(harness, 'PATCH', `/control/v1/pricing/overrides/${id}`, MASTER, { price: { input: 0.15, output: '0.6' } });
      assert.deepEqual([float.status, code(float)], [400, 'validation_failed']);
      // A model id with a slash travels percent-encoded.
      const slashed = await call(harness, 'POST', '/control/v1/pricing/overrides', MASTER, { provider: 'synthetic', model: 'meta/llama-4', price: { input: '1', output: '2' } });
      assert.equal(slashed.status, 201);
      assert.equal((await call(harness, 'DELETE', `/control/v1/pricing/overrides/${encodeURIComponent('synthetic:meta/llama-4')}`, MASTER)).status, 200);
      assert.equal((await call(harness, 'DELETE', `/control/v1/pricing/overrides/${id}`, MASTER)).status, 200);
      assert.equal((await call(harness, 'DELETE', `/control/v1/pricing/overrides/${id}`, MASTER)).status, 404);
      assert.equal((await row())?.['source'], 'catalogue', 'the catalogue prices it again');
      assert.deepEqual((await actions(harness)).filter((action) => action.startsWith('price_override.')), [
        'price_override.set', 'price_override.set', 'price_override.set', 'price_override.delete', 'price_override.delete',
      ]);
    } finally {
      await harness.close();
    }
  });

  it('prices every deployment a Group serves from the catalogue', async () => {
    const harness = await accessHarness();
    try {
      const pricing = await call(harness, 'GET', '/control/v1/pricing', MASTER);
      assert.equal(pricing.status, 200);
      // A captured deployment no Group serves is never routed to, so it may go unpriced.
      const served = new Set((defaultTestAuthority().authority.input as CompiledProviderConfiguration).deploymentGroups.flatMap((group) => group.deploymentIds));
      assert.deepEqual((pricing.body['coverage'] as { unpriced: string[] }).unpriced.filter((deploymentId) => served.has(deploymentId)), []);
      const rows = (pricing.body['data'] as Body[]).filter((row) => served.has(row['deploymentId'] as string));
      assert.deepEqual(new Set(rows.map((row) => row['deploymentId'])), served);
      assert.ok(rows.every((row) => row['source'] === 'catalogue' && ((row['catalogue'] as Body)['sources'] as Body)['rates'] !== undefined));
    } finally {
      await harness.close();
    }
  });

  const resolved = (source: ResolvedPrice['source'], version: string, input: PriceCardInput): ResolvedPrice => ({ input, card: compilePriceCard(input), source, version });

  /** The price list's rows for the deployments of the model the tests infer with, and what the project workspace's availability says that model costs. */
  async function modelPrices(harness: AccessHarness): Promise<{ readonly rows: readonly Body[]; readonly callable: readonly Body[] }> {
    const { provider, model: upstream } = priceKey();
    const pricing = await call(harness, 'GET', '/control/v1/pricing', MASTER);
    assert.equal(pricing.status, 200, JSON.stringify(pricing.body));
    const deploymentIds = new Set((pricing.body['models'] as { id: string; deploymentIds: string[] }[]).find((entry) => entry.id === model())?.deploymentIds);
    const rows = (pricing.body['data'] as Body[]).filter((row) => deploymentIds.has(String(row['deploymentId'])));
    assert.ok(rows.length > 0 && rows.every((row) => row['provider'] === provider && row['model'] === upstream), 'the model\'s deployments bill under its one price key');
    const availability = await call(harness, 'GET', `/control/v1/workspaces/${PROJECT_WORKSPACE}/availability`, MASTER);
    assert.equal(availability.status, 200, JSON.stringify(availability.body));
    const callable = ((availability.body['models'] as Body[]).find((entry) => entry['id'] === model())?.['prices'] ?? []) as Body[];
    return { rows, callable };
  }

  it('reports a deployment at its own price when it has one, and at the override or the catalogue price otherwise, in the price list and a workspace\'s availability', async () => {
    const { provider, model: upstream } = priceKey();
    const shown = (row: Body | undefined) => [row?.['source'], row?.['version'], (row?.['price'] as Body | null)?.['input'], (row?.['price'] as Body | null)?.['output'], row?.['free']];
    const overridden = { provider, model: upstream, price: { input: '3', output: '17' }, free: false };
    const override = async (harness: AccessHarness) => {
      const set = await call(harness, 'POST', '/control/v1/pricing/overrides', MASTER, { provider, model: upstream, price: overridden.price });
      assert.equal(set.status, 201, JSON.stringify(set.body));
    };
    // No deployment has its own price: the catalogue's, then the override's $3 a million tokens in and $17 out.
    const plain = await accessHarness();
    let first: Body | undefined;
    let others = 0;
    try {
      const catalogued = (await modelPrices(plain)).rows;
      [first] = catalogued;
      others = catalogued.length - 1;
      assert.equal(first?.['source'], 'catalogue');
      await override(plain);
      const withoutIt = await modelPrices(plain);
      assert.deepEqual(shown(withoutIt.rows.find((row) => row['deploymentId'] === first?.['deploymentId'])).filter((_value, index) => index !== 1), ['override', '3', '17', false]);
      assert.deepEqual(withoutIt.callable, [overridden]);
    } finally {
      await plain.close();
    }

    // The same gateway with $7 in and $13 out on that one deployment, in its snapshot.
    const deploymentId = String(first?.['deploymentId']);
    const harness = await accessHarness({ deploymentPrices: new Map([[deploymentId, { input: { input: '7', output: '13' }, version: 'deployment:test' }]]) });
    try {
      const rowOf = (rows: readonly Body[]) => rows.find((row) => row['deploymentId'] === deploymentId);
      const own = { provider, model: upstream, price: { input: '7', output: '13' }, free: false };

      const priced = await modelPrices(harness);
      assert.deepEqual(shown(rowOf(priced.rows)), ['deployment', 'deployment:test', '7', '13', false]);
      assert.ok(priced.rows.filter((row) => row['deploymentId'] !== deploymentId).every((row) => row['source'] === 'catalogue'), 'no other deployment of the model takes it');
      assert.equal(priced.rows.length, others + 1);
      assert.ok(priced.callable.some((entry) => JSON.stringify(entry) === JSON.stringify(own)), JSON.stringify(priced.callable));

      await override(harness);
      const both = await modelPrices(harness);
      assert.deepEqual(shown(rowOf(both.rows)), ['deployment', 'deployment:test', '7', '13', false], 'the deployment\'s price stays ahead of the override');
      assert.ok(both.rows.filter((row) => row['deploymentId'] !== deploymentId).every((row) => row['source'] === 'override'));
      assert.ok(both.callable.some((entry) => JSON.stringify(entry) === JSON.stringify(own)), JSON.stringify(both.callable));

      assert.equal((await call(harness, 'DELETE', `/control/v1/pricing/overrides/${encodeURIComponent(`${provider}:${upstream}`)}`, MASTER)).status, 200);
      const cleared = await modelPrices(harness);
      assert.deepEqual(shown(rowOf(cleared.rows)), ['deployment', 'deployment:test', '7', '13', false]);
      assert.ok(cleared.rows.filter((row) => row['deploymentId'] !== deploymentId).every((row) => row['source'] === 'catalogue'), 'the catalogue prices the others again, as before');
    } finally {
      await harness.close();
    }
  });

  it('hands the control plane deployment prices nobody can change, and keeps reporting and charging each deployment its own price', async () => {
    const { provider, model: upstream } = priceKey();
    const compiled = defaultTestAuthority().authority.input as CompiledProviderConfiguration;
    // $7 a million tokens in and $13 out on every deployment; $9 in on any price put in its place.
    const spend = createInMemorySpendStore({ now: () => T0 });
    const harness = await accessHarness({ spend, deploymentPrices: new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, { input: { input: '7', output: '13' }, version: 'deployment:test' }])) });
    try {
      const loose = (value: unknown) => value as Record<string, unknown>;
      const dearer = () => resolved('deployment', 'deployment:dearer', { input: '9', output: '13' });
      const view = harness.catalogue();
      const handedOut = view?.deploymentPrices;
      assert.ok(view !== undefined && handedOut !== undefined && handedOut.size === compiled.deployments.length);
      for (const [deploymentId, entry] of handedOut) {
        for (const attempt of [
          () => { (handedOut as Map<string, ResolvedPrice>).set(deploymentId, dearer()); },
          () => { Map.prototype.set.call(handedOut, deploymentId, dearer()); },
          () => { Map.prototype.delete.call(handedOut, deploymentId); },
          () => { loose(entry)['card'] = dearer().card; },
          () => { loose(entry)['input'] = dearer().input; },
          () => { loose(entry.input)['input'] = '9'; },
          () => { loose(entry.card.base)['input'] = 9_000_000n; },
          () => { (entry.card.tiers as unknown[]).push({ ...dearer().card.base, aboveInputTokens: 1 }); },
        ]) assert.throws(attempt, TypeError, deploymentId);
      }
      assert.throws(() => { Map.prototype.clear.call(handedOut); }, TypeError);
      // The view is made anew for each read, so its field is the reader's to change, to no effect.
      assert.doesNotThrow(() => { loose(view)['deploymentPrices'] = new Map([...handedOut.keys()].map((deploymentId) => [deploymentId, dearer()])); });
      assert.equal(harness.catalogue()?.deploymentPrices, handedOut);

      const { rows, callable } = await modelPrices(harness);
      assert.deepEqual([...new Set(rows.map((row) => JSON.stringify([row['source'], row['version'], (row['price'] as Body)['input'], (row['price'] as Body)['output']])))], ['["deployment","deployment:test","7","13"]']);
      assert.deepEqual(callable, [{ provider, model: upstream, price: { input: '7', output: '13' }, free: false }]);
      const minted = await call(harness, 'POST', '/control/v1/inference-keys', MASTER, { name: 'project', allowedModels: null, owner: { kind: 'service', workspaceId: PROJECT_WORKSPACE } });
      assert.equal(minted.status, 201, JSON.stringify(minted.body));
      assert.equal(await infer(harness, String(minted.body['token'])), 200);
      await harness.runtime.limits.ledger.flush();
      // One token in at 7,000 nano and one out at 13,000.
      assert.deepEqual((await spend.settlements({ limit: 10 })).map((entry) => [entry.pricing, entry.costNanoUsd, entry.priceSource, entry.priceVersion]), [['priced', 20_000, 'deployment', 'deployment:test']]);
    } finally {
      await harness.close();
    }
  });

  it('is operator-only: a reader without pricing.manage cannot set a price', async () => {
    const harness = await accessHarness();
    try {
      const { token } = await mintManagementKey(harness, [{ permissions: ['pricing.read'], scope: {} }]);
      assert.equal((await call(harness, 'GET', '/control/v1/pricing', bearer(token))).status, 200);
      assert.equal((await call(harness, 'GET', '/control/v1/pricing/unpriced', bearer(token))).status, 200);
      const refused = await call(harness, 'POST', '/control/v1/pricing/overrides', bearer(token), { ...priceKey(), free: true });
      assert.deepEqual([refused.status, code(refused)], [403, 'permission_denied']);
      const repriced = await call(harness, 'POST', '/control/v1/pricing/unpriced/reprice', bearer(token), { ...UNPRICED_MODEL, dryRun: true });
      assert.deepEqual([repriced.status, code(repriced)], [403, 'permission_denied']);
    } finally {
      await harness.close();
    }
  });
});

/** An upstream model nothing prices: neither a deployment, an override nor the catalogue. */
const UNPRICED_MODEL = { provider: 'synthetic', model: 'beta-1' } as const;
const DAY = 86_400_000;

/**
 * Settles a call to `UNPRICED_MODEL` as the meter does with no price: 1M
 * tokens in and 0.5M out, charged to the project workspace and the org.
 */
async function settleUnpriced(harness: AccessHarness, requestId: string, admittedAt: number, overrides: Partial<SpendSettlement> = {}): Promise<void> {
  harness.runtime.limits.ledger.settle({
    settlementId: `${requestId}:1`, kind: 'attempt', admittedAt, settledAt: admittedAt + 1_000, requestId,
    scopes: [{ kind: 'workspace', id: PROJECT_WORKSPACE }, { kind: 'org', id: 'org_default' }],
    costNanoUsd: 0, pricing: 'unpriced', ...UNPRICED_MODEL, usage: { inputTokens: 1_000_000, outputTokens: 500_000 }, ...overrides,
  });
  await harness.runtime.limits.ledger.flush();
}

describe('control API: pricing calls made with no price', () => {
  it('refuses to preview or apply a token-only price when all the calls used hosted search', async () => {
    const harness = await accessHarness();
    try {
      await settleUnpriced(harness, 'search', T0, { usageDetail: { toolCalls: { web_search: 2 } } });
      const price = { input: '1', output: '2' };
      const set = await call(harness, 'POST', '/control/v1/pricing/overrides', MASTER, { ...UNPRICED_MODEL, price, applyToUnpriced: true });
      assert.equal(set.status, 201);
      const saved = set.body['repriced'] as Body;
      assert.deepEqual([saved['calls'], saved['unpricedCalls']], [0, 1]);
      const [row] = (await call(harness, 'GET', '/control/v1/pricing/unpriced', MASTER)).body['data'] as Body[];
      const reprice = (dryRun: boolean) => call(harness, 'POST', '/control/v1/pricing/unpriced/reprice', MASTER, { ...UNPRICED_MODEL, dryRun });
      const preview = await reprice(true);
      const apply = await reprice(false);
      assert.deepEqual([row?.['uncoveredCalls'], preview.status, apply.status], [1, 400, 400]);
      assert.deepEqual([row?.['price'], code(preview), code(apply)], [null, 'validation_failed', 'validation_failed']);
      assert.deepEqual(await actions(harness), ['price_override.set']);

      const updated = await call(harness, 'POST', '/control/v1/pricing/overrides', MASTER, { ...UNPRICED_MODEL, price: { ...price, toolCalls: { web_search: '0.01' } } });
      assert.equal(updated.status, 200);
      for (const dryRun of [true, false]) {
        const result = await reprice(dryRun);
        assert.deepEqual([result.status, result.body['calls'], result.body['unpricedCalls'], (result.body['cost'] as Body)['amount']], [200, 1, 0, '2.020000']);
      }
    } finally {
      await harness.close();
    }
  });

  it('counts coverage separately for calls on the same route with different hosted tools or missing usage', async () => {
    const harness = await accessHarness();
    try {
      harness.runtime.limits.ledger.settle({
        settlementId: 'missing:1', kind: 'attempt', admittedAt: T0, settledAt: T0, scopes: [{ kind: 'org', id: 'org_default' }],
        costNanoUsd: 0, pricing: 'unpriced', ...UNPRICED_MODEL,
      });
      await settleUnpriced(harness, 'text', T0 - DAY);
      await settleUnpriced(harness, 'zero', T0, { usageDetail: { toolCalls: { web_search: 0 } } });
      await settleUnpriced(harness, 'search', T0, { usageDetail: { toolCalls: { web_search: 1 } } });
      await settleUnpriced(harness, 'both', T0, { usageDetail: { toolCalls: { web_search: 1, file_search: 2 } } });
      const price = { input: '1', output: '2' };
      const set = await call(harness, 'POST', '/control/v1/pricing/overrides', MASTER, { ...UNPRICED_MODEL, price });
      assert.equal(set.status, 201);
      const [row] = (await call(harness, 'GET', `/control/v1/pricing/unpriced?since=${new Date(T0).toISOString()}`, MASTER)).body['data'] as Body[];
      assert.deepEqual([row?.['calls'], row?.['uncoveredCalls'], row?.['price'] === null], [4, 3, false]);
      for (const dryRun of [true, false]) {
        const result = await call(harness, 'POST', '/control/v1/pricing/unpriced/reprice', MASTER, { ...UNPRICED_MODEL, dryRun });
        assert.deepEqual([result.status, result.body['calls'], result.body['unpricedCalls'], (result.body['cost'] as Body)['amount']], [200, 2, 3, '4.000000']);
      }
      const updated = await call(harness, 'POST', '/control/v1/pricing/overrides', MASTER, {
        ...UNPRICED_MODEL, price: { ...price, toolCalls: { web_search: '0' } }, applyToUnpriced: true,
      });
      const repriced = updated.body['repriced'] as Body;
      assert.deepEqual([repriced['calls'], repriced['unpricedCalls'], (repriced['cost'] as Body)['amount']], [1, 2, '2.000000']);
      const [left] = (await call(harness, 'GET', '/control/v1/pricing/unpriced', MASTER)).body['data'] as Body[];
      assert.deepEqual([left?.['calls'], left?.['uncoveredCalls'], left?.['price']], [2, 2, null]);
    } finally {
      await harness.close();
    }
  });

  it('lists calls made with no price by upstream model, and prices them once at the price set later, in the windows they were made', async () => {
    const harness = await accessHarness();
    try {
      const earlier = T0 - 3 * DAY;
      await settleUnpriced(harness, 'req-a', earlier);
      await settleUnpriced(harness, 'req-b', earlier, { usageDetail: { estimated: true } });
      await settleUnpriced(harness, 'req-c', T0);
      const listed = async () => (await call(harness, 'GET', '/control/v1/pricing/unpriced', MASTER)).body;
      const first = await listed();
      assert.equal(first['retentionDays'], 400);
      assert.deepEqual(first['data'], [{
        ...UNPRICED_MODEL, models: [], deploymentIds: [], calls: 3, estimatedCalls: 1,
        usage: { inputTokens: 3_000_000, outputTokens: 1_500_000, cachedInputTokens: 0, cacheCreationInputTokens: 0, cacheCreationLongInputTokens: 0, reasoningOutputTokens: 0 },
        firstSeenAt: new Date(earlier + 1_000).toISOString(), lastSeenAt: new Date(T0 + 1_000).toISOString(), price: null, uncoveredCalls: 3,
      }]);
      for (const dryRun of [true, false]) {
        const early = await call(harness, 'POST', '/control/v1/pricing/unpriced/reprice', MASTER, { ...UNPRICED_MODEL, dryRun });
        assert.deepEqual([early.status, code(early), (early.body['error'] as Body)['param']], [400, 'validation_failed', 'model'], 'no price covers it yet');
      }
      assert.deepEqual((await listed())['data'], first['data']);
      assert.deepEqual(await actions(harness), []);
      const set = await call(harness, 'POST', '/control/v1/pricing/overrides', MASTER, { ...UNPRICED_MODEL, price: { input: '1', output: '2' } });
      assert.equal(set.status, 201, JSON.stringify(set.body));
      assert.equal(set.body['repriced'], undefined, 'a price alone prices nothing already recorded');
      assert.equal(((await listed())['data'] as Body[])[0]?.['price'] !== null, true, 'the list says a price now covers them');
      // $1 for 1M input and $1 for 0.5M output at $2/M: $2 a call.
      const expected = { calls: 3, estimatedCalls: 1, unpricedCalls: 0, cost: { amount: '6.000000', currency: 'USD' }, workspaceIds: [PROJECT_WORKSPACE] };
      const preview = await call(harness, 'POST', '/control/v1/pricing/unpriced/reprice', MASTER, { ...UNPRICED_MODEL, dryRun: true });
      assert.deepEqual(preview.body, { object: 'unpriced_reprice', ...UNPRICED_MODEL, dryRun: true, ...expected });
      assert.equal(((await listed())['data'] as Body[])[0]?.['calls'], 3, 'a preview prices nothing');
      const applied = await call(harness, 'POST', '/control/v1/pricing/unpriced/reprice', MASTER, UNPRICED_MODEL);
      assert.deepEqual(applied.body, { object: 'unpriced_reprice', ...UNPRICED_MODEL, dryRun: false, ...expected });
      assert.deepEqual((await listed())['data'], []);
      const series = await call(harness, 'GET', `/control/v1/spend/series?scopeKind=workspace&scopeId=${PROJECT_WORKSPACE}&window=day&from=${new Date(earlier).toISOString()}&to=${new Date(T0).toISOString()}`, MASTER);
      assert.equal(series.status, 200, JSON.stringify(series.body));
      const days = (series.body['points'] as Body[]).filter((point) => point['calls'] !== 0).map((point) => [point['windowStart'], (point['spent'] as Body)['amount'], point['unpricedCalls']]);
      assert.deepEqual(days, [
        [new Date(earlier - (earlier % DAY)).toISOString(), '4.000000', 0],
        [new Date(T0 - (T0 % DAY)).toISOString(), '2.000000', 0],
      ], 'each call is charged to the day it was made');
      assert.equal(harness.runtime.limits.ledger.spent({ kind: 'workspace', id: PROJECT_WORKSPACE }, 'month', T0), 6_000_000_000, 'the gate counts it');
      for (const dryRun of [true, false]) {
        const again = await call(harness, 'POST', '/control/v1/pricing/unpriced/reprice', MASTER, { ...UNPRICED_MODEL, dryRun });
        assert.deepEqual([again.status, again.body['calls'], again.body['unpricedCalls'], (again.body['cost'] as Body)['amount']], [200, 0, 0, '0.000000'], 'a call is priced once');
      }
      assert.deepEqual((await actions(harness)).filter((action) => action.startsWith('price_override.')), ['price_override.set', 'price_override.reprice'], 'one audited change priced them; nothing to price is no change');
    } finally {
      await harness.close();
    }
  });

  it('covers a custom model’s historical usage with its own price only for the same upstream', async () => {
    const declaration = { publicModelId: 'team/retarget', provider: 'openai', upstreamModelId: 'original-upstream', protocol: 'openai.responses' };
    const harness = await accessHarness({ customModels: [declaration] });
    try {
      const listedModels = await call(harness, 'GET', '/control/compiled/custom-models', MASTER);
      assert.equal(listedModels.status, 200);
      const [stored] = listedModels.body['customModels'] as Body[];
      const old = harness.catalogue()!.deployments.find((deployment) => deployment.model === declaration.upstreamModelId)!;
      const target = { provider: old.provider, model: old.model };
      const { deploymentId, providerApiId } = old;
      const record = (id: string) => settleUnpriced(harness, id, T0, { ...target, deploymentId, usageDetail: { providerApiId }, usage: { inputTokens: 15, outputTokens: 4 } });
      const listed = async () => ((await call(harness, 'GET', '/control/v1/pricing/unpriced', MASTER)).body['data'] as Body[])[0];
      const reprice = (dryRun: boolean) => call(harness, 'POST', '/control/v1/pricing/unpriced/reprice', MASTER, { ...target, dryRun });
      const edit = (revision: unknown, upstreamModelId: string, input: string, output: string) =>
        call(harness, 'PUT', `/control/compiled/custom-models/${encodeURIComponent(declaration.publicModelId)}`, MASTER,
          { revision, declaration: { ...declaration, upstreamModelId, price: { input, output } } });

      await record('original-call');
      assert.equal((await listed())?.['price'], null);
      const priced = await edit(stored?.['revision'], old.model, '1', '2');
      assert.equal(priced.status, 200, JSON.stringify(priced.body));
      const covered = await listed();
      assert.deepEqual([covered?.['uncoveredCalls'], (covered?.['price'] as Body)['source']], [0, 'deployment']);
      for (const dryRun of [true, false]) {
        const result = await reprice(dryRun);
        assert.deepEqual([result.status, result.body['calls'], (result.body['cost'] as Body)['amount']], [200, 1, '0.000023']);
      }

      await record('historical-call');
      const retargeted = await edit(priced.body['revision'], 'replacement-upstream', '100', '200');
      assert.equal(retargeted.status, 200, JSON.stringify(retargeted.body));
      assert.equal(harness.catalogue()!.deployments.find((deployment) => deployment.deploymentId === deploymentId)?.model, 'replacement-upstream');
      const uncovered = await listed();
      assert.deepEqual([uncovered?.['model'], uncovered?.['uncoveredCalls'], uncovered?.['price']], [old.model, 1, null]);
      for (const dryRun of [true, false]) {
        const result = await reprice(dryRun);
        assert.deepEqual([result.status, code(result)], [400, 'validation_failed']);
      }
      assert.deepEqual(await listed(), uncovered);

      const override = await call(harness, 'POST', '/control/v1/pricing/overrides', MASTER, { ...target, price: { input: '2', output: '3' } });
      assert.equal(override.status, 201, JSON.stringify(override.body));
      const applied = await reprice(false);
      assert.deepEqual([applied.status, applied.body['calls'], (applied.body['cost'] as Body)['amount']], [200, 1, '0.000042']);
    } finally {
      await harness.close();
    }
  });


  it('tells calls a price covers from those it does not, and prices a call still queued for the ledger', async () => {
    const harness = await accessHarness();
    try {
      // A catalogue price covers the model on its own ProviderApi; a call with neither that nor a deployment it can read one from is not covered.
      const key = priceKey();
      const compiled = harness.installed.authority.input as CompiledProviderConfiguration;
      const providerApiId = compiled.deployments.find((deployment) => deployment.providerId === key.provider && deployment.upstreamModelId === key.model)!.providerApiId;
      const at = T0 - DAY;
      const settle = (requestId: string, usageDetail?: SpendSettlement['usageDetail']) => harness.runtime.limits.ledger.settle({
        settlementId: `${requestId}:1`, kind: 'attempt', admittedAt: at, settledAt: at + 1_000, requestId, scopes: [{ kind: 'org', id: 'org_default' }],
        costNanoUsd: 0, pricing: 'unpriced', ...key, usage: { inputTokens: 1_000, outputTokens: 10 }, ...(usageDetail === undefined ? {} : { usageDetail }),
      });
      settle('req-covered', { providerApiId });
      settle('req-uncovered');
      await harness.runtime.limits.ledger.flush();
      const [row] = (await call(harness, 'GET', '/control/v1/pricing/unpriced', MASTER)).body['data'] as Body[];
      assert.deepEqual([row?.['calls'], row?.['uncoveredCalls'], row?.['price'] === null], [2, 1, false]);
      // Settled and not yet written: pricing waits for it.
      settle('req-queued', { providerApiId });
      const priced = await call(harness, 'POST', '/control/v1/pricing/unpriced/reprice', MASTER, key);
      assert.equal(priced.status, 200, JSON.stringify(priced.body));
      assert.deepEqual([priced.body['calls'], priced.body['unpricedCalls']], [2, 1], 'the covered calls, the queued one included, and not the other');
      const [left] = (await call(harness, 'GET', '/control/v1/pricing/unpriced', MASTER)).body['data'] as Body[];
      assert.deepEqual([left?.['calls'], left?.['uncoveredCalls']], [1, 1]);
    } finally {
      await harness.close();
    }
  });

  it('prices a model\'s calls with the override that sets its price, and gives their traces the cost', async () => {
    const harness = await accessHarness();
    try {
      const [span] = conformanceCalls().filter((stored) => stored.requestId === 'r4');
      await harness.traces.recordBatch([{ ...span!, provider: UNPRICED_MODEL.provider, model: UNPRICED_MODEL.model }]);
      await settleUnpriced(harness, 'r4', T0);
      const set = await call(harness, 'POST', '/control/v1/pricing/overrides', MASTER, { ...UNPRICED_MODEL, price: { input: '1', output: '2' }, applyToUnpriced: true });
      assert.equal(set.status, 201, JSON.stringify(set.body));
      assert.deepEqual(set.body['repriced'], { calls: 1, estimatedCalls: 0, unpricedCalls: 0, cost: { amount: '2.000000', currency: 'USD' }, workspaceIds: [PROJECT_WORKSPACE] });
      assert.equal(harness.traces.calls().find((stored) => stored.requestId === 'r4')?.usage.costUsd, 2);
      const bad = await call(harness, 'POST', '/control/v1/pricing/overrides', MASTER, { ...UNPRICED_MODEL, free: true, applyToUnpriced: 'yes' });
      assert.deepEqual([bad.status, code(bad)], [400, 'validation_failed']);
      assert.deepEqual((await actions(harness)).filter((action) => action.startsWith('price_override.')), ['price_override.set', 'price_override.reprice']);
    } finally {
      await harness.close();
    }
  });
});

describe('control API: spend', () => {
  it('reads a key\'s subject view, series and settlements from the ledger', async () => {
    const harness = await accessHarness();
    try {
      const { keyId, token } = await pricedKey(harness);
      await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: { kind: 'key', id: keyId }, window: 'day', limit: '100' });
      await policyBudget(harness, `/control/v1/workspaces/${PROJECT_WORKSPACE}/guardrail`, { budget: { window: 'month', limit: '10' } });
      assert.equal(await infer(harness, token), 200);
      const subject = await call(harness, 'GET', `/control/v1/spend/subject?keyId=${keyId}`, MASTER);
      assert.equal(subject.status, 200, JSON.stringify(subject.body));
      assert.deepEqual((subject.body['spend'] as Body)['day'], { amount: '2.000000', currency: 'USD' });
      const budgets = subject.body['budgets'] as Body[];
      assert.deepEqual(budgets.map((budget) => [(budget['scope'] as Body)['kind'], budget['constraining']]).sort(), [['key', false], ['workspace', true]]);
      assert.deepEqual((subject.body['effective'] as Body)['remaining'], { amount: '8.000000', currency: 'USD' });

      const series = await call(harness, 'GET', `/control/v1/spend/series?scopeKind=key&scopeId=${keyId}&window=day&from=2026-09-28T00:00:00.000Z&to=${new Date(T0).toISOString()}`, MASTER);
      assert.equal(series.status, 200, JSON.stringify(series.body));
      assert.deepEqual((series.body['points'] as Body[]).map((point) => [point['windowStart'], (point['spent'] as Body)['amount'], point['calls']]), [
        ['2026-09-28T00:00:00.000Z', '0.000000', 0],
        ['2026-09-29T00:00:00.000Z', '2.000000', 1],
      ]);

      const settlements = await call(harness, 'GET', `/control/v1/spend/settlements?scopeKind=key&scopeId=${keyId}`, MASTER);
      for (const limit of ['1.5', '0', '-1', 'many']) {
        assert.equal((await call(harness, 'GET', `/control/v1/spend/settlements?scopeKind=key&scopeId=${keyId}&limit=${limit}`, MASTER)).status, 400, `limit=${limit}`);
      }
      const [entry] = settlements.body['data'] as Body[];
      assert.deepEqual([entry?.['pricing'], entry?.['priceSource'], (entry?.['cost'] as Body)['amount'], entry?.['provider'], entry?.['model']], ['priced', 'override', '2.000000', priceKey().provider, priceKey().model]);
    } finally {
      await harness.close();
    }
  });

  it('reads exactly the scope the gate authorized: a reader\'s own scope never unlocks another beside it', async () => {
    const harness = await accessHarness();
    try {
      const { keyId, token } = await pricedKey(harness);
      await policyBudget(harness, `/control/v1/workspaces/${PROJECT_WORKSPACE}/guardrail`, { budget: { window: 'month', limit: '10' } });
      await policyBudget(harness, '/control/v1/policy', { budget: { window: 'month', limit: '100' } });
      assert.equal(await infer(harness, token), 200);
      const settled = await call(harness, 'GET', `/control/v1/spend/settlements?keyId=${keyId}`, MASTER);
      const requestId = String(((settled.body['data'] as Body[])[0] as Body)['requestId']);
      const own = `workspaceId=${DEFAULT_WORKSPACE_ID}`;
      const { token: scopedToken } = await mintManagementKey(harness, [{ permissions: ['spend.read', 'budgets.read'], scope: { workspaceIds: [DEFAULT_WORKSPACE_ID] } }]);
      const scoped = bearer(scopedToken);
      const status = async (path: string) => {
        const result = await call(harness, 'GET', path, scoped);
        return [result.status, code(result) ?? null];
      };
      assert.deepEqual(await status(`/control/v1/spend/series?${own}`), [200, null], 'its own workspace');
      for (const foreign of ['scopeKind=org', `scopeKind=workspace&scopeId=${PROJECT_WORKSPACE}`, `keyId=${keyId}`]) {
        assert.deepEqual(await status(`/control/v1/spend/series?${foreign}`), [404, 'not_found'], foreign);
        assert.deepEqual(await status(`/control/v1/spend/settlements?${foreign}`), [404, 'not_found'], foreign);
        // Its own workspace beside a foreign scope is refused, not resolved.
        assert.deepEqual(await status(`/control/v1/spend/series?${own}&${foreign}`), [400, 'validation_failed'], foreign);
        assert.deepEqual(await status(`/control/v1/spend/settlements?${own}&${foreign}`), [400, 'validation_failed'], foreign);
        assert.deepEqual(await status(`/control/v1/spend/subject?${own}&${foreign}`), [400, 'validation_failed'], foreign);
      }
      // A request's settlements are install-wide reading, whatever else is named.
      assert.deepEqual(await status(`/control/v1/spend/settlements?requestId=${requestId}`), [404, 'not_found']);
      assert.deepEqual(await status(`/control/v1/spend/settlements?${own}&requestId=${requestId}`), [400, 'validation_failed']);
      const byRequest = await call(harness, 'GET', `/control/v1/spend/settlements?requestId=${requestId}`, MASTER);
      assert.deepEqual([byRequest.status, (byRequest.body['data'] as Body[]).length], [200, 1]);
      assert.deepEqual((await call(harness, 'GET', '/control/v1/spend/series?scopeId=x', MASTER)).status, 400, 'a scopeId names nothing without its kind');
    } finally {
      await harness.close();
    }
  });

  it('shows a reader of one workspace only the budgets its budgets.read reaches', async () => {
    const harness = await accessHarness();
    try {
      const { keyId, token } = await pricedKey(harness);
      await policyBudget(harness, `/control/v1/workspaces/${PROJECT_WORKSPACE}/guardrail`, { budget: { window: 'month', limit: '10' } });
      await policyBudget(harness, '/control/v1/policy', { budget: { window: 'month', limit: '3' } });
      assert.equal(await infer(harness, token), 200);
      const { token: scopedToken } = await mintManagementKey(harness, [{ permissions: ['spend.read', 'budgets.read'], scope: { workspaceIds: [PROJECT_WORKSPACE] } }]);
      const subject = await call(harness, 'GET', `/control/v1/spend/subject?workspaceId=${PROJECT_WORKSPACE}`, bearer(scopedToken));
      assert.equal(subject.status, 200, JSON.stringify(subject.body));
      assert.deepEqual((subject.body['budgets'] as Body[]).map((budget) => (budget['scope'] as Body)['kind']), ['workspace']);
      const master = await call(harness, 'GET', `/control/v1/spend/subject?keyId=${keyId}`, MASTER);
      assert.deepEqual((master.body['budgets'] as Body[]).map((budget) => (budget['scope'] as Body)['kind']).sort(), ['org', 'workspace']);
      assert.deepEqual(((master.body['effective'] as Body)['scope'] as Body)['kind'], 'org', 'the org\'s $1 left is the tightest');
      const scopedKey = await call(harness, 'GET', `/control/v1/spend/subject?keyId=${keyId}`, bearer(scopedToken));
      assert.deepEqual((scopedKey.body['budgets'] as Body[]).map((budget) => (budget['scope'] as Body)['kind']), ['workspace'], 'the org budget binding the key is not this reader\'s to see');
      assert.deepEqual(((scopedKey.body['effective'] as Body)['scope'] as Body)['kind'], 'workspace');
    } finally {
      await harness.close();
    }
  });

  it('shows a workspace viewer that workspace\'s cost and its keys\' budgets, and nothing of anyone else', async () => {
    const harness = await accessHarness({ projectViewer: true });
    try {
      const { keyId, token } = await pricedKey(harness);
      assert.equal(await infer(harness, token), 200);
      const viewer = await signIn(harness, PROJECT_VIEWER);
      const own = await call(harness, 'GET', `/control/v1/spend/subject?workspaceId=${PROJECT_WORKSPACE}`, viewer);
      assert.equal(own.status, 200, JSON.stringify(own.body));
      assert.deepEqual((own.body['spend'] as Body)['day'], { amount: '2.000000', currency: 'USD' });
      assert.equal((await call(harness, 'GET', `/control/v1/spend/subject?userId=${MEMBER_USER}`, viewer)).status, 404, 'another principal is not in its scope');
      assert.equal((await call(harness, 'GET', `/control/v1/spend/subject?workspaceId=${DEFAULT_WORKSPACE_ID}`, viewer)).status, 404, 'nor another workspace');
      const settlements = await call(harness, 'GET', `/control/v1/spend/settlements?scopeKind=workspace&scopeId=${PROJECT_WORKSPACE}`, viewer);
      assert.deepEqual(((settlements.body['data'] as Body[])[0]?.['cost'] as Body)['amount'], '2.000000');

      const created = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: { kind: 'key', id: keyId }, window: 'month', limit: '3' });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.equal((await call(harness, 'GET', `/control/v1/budgets/${String(created.body['id'])}`, viewer)).status, 200, 'the budget of a key in its workspace');
      const subject = await call(harness, 'GET', `/control/v1/spend/subject?keyId=${keyId}`, viewer);
      assert.deepEqual((subject.body['budgets'] as Body[]).map((budget) => [(budget['scope'] as Body)['kind'], budget['budgetId']]), [['key', created.body['id']]]);
    } finally {
      await harness.close();
    }
  });
});
