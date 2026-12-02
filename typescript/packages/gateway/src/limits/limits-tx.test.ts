// A transaction's budget lookups read its own staged writes: what a plan
// created, replaced or removed is what its next lookup finds, though the
// budgets are listed only once per transaction. A key's own budgets end with
// the key, and a key no budget may target takes none. The Slack app is
// staged through the same transaction, its sealed record beside it.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { StoredEntity } from '@tokedex/ports';
import { AccessApiError, type BudgetDraft, type BudgetTarget, type ControlPrincipal } from '../access/contract/index.js';
import { parseAlertSlackAppSecrets } from './alert-slack-app.js';
import { ALERT_SLACK_APP_ID, ALERT_SLACK_APP_KIND, ALERT_SLACK_APP_SECRET_KIND } from './entities.js';
import { createLimitsTx, type LimitsTxStaging } from './limits-tx.js';

const NOW = Date.UTC(2026, 9, 13);

function memoryStaging(): LimitsTxStaging & { readonly lists: () => number } {
  const entities = new Map<string, StoredEntity>();
  let lists = 0;
  return {
    current: (kind, id) => entities.get(`${kind}/${id}`),
    list: (kind) => {
      lists += 1;
      return [...entities.values()].filter((entity) => entity.kind === kind);
    },
    put: (entity) => {
      const at = new Date(NOW).toISOString();
      entities.set(`${entity.kind}/${entity.id}`, { ...entity, recordRevision: 0, createdAt: at, updatedAt: at });
    },
    remove: (kind, id) => {
      entities.delete(`${kind}/${id}`);
    },
    lists: () => lists,
  };
}

describe('limits transaction: budget lookups', () => {
  it('retains policy ceilings while a single key budget uses the safe-integer money bound', () => {
    const staging = memoryStaging();
    const tx = createLimitsTx({ now: NOW, actor: { kind: 'system' }, staging });
    const target = { kind: 'key', id: '01J9ZX0000000000000000KEYA' } as const;
    const draft: BudgetDraft = { target, window: 'total', limitNanoUsd: Number.MAX_SAFE_INTEGER, unknownPrice: 'block', alertThresholds: [], note: null };
    const budgetId = tx.budgets.put(draft);
    assert.equal(tx.budgets.get(target, 'total')?.limitNanoUsd, Number.MAX_SAFE_INTEGER);
    const reloaded = createLimitsTx({ now: NOW, actor: { kind: 'system' }, staging });
    assert.equal(reloaded.budgets.get(target, 'total')?.limitNanoUsd, Number.MAX_SAFE_INTEGER);
    assert.throws(() => reloaded.budgets.put({ ...draft, budgetId, limitNanoUsd: Number.MAX_SAFE_INTEGER + 1 }), { code: 'validation_failed' });
    for (const policy of [{ kind: 'org' }, { kind: 'workspace', id: 'ws_A' }, { kind: 'each', member: 'key' }] as const) {
      assert.throws(() => tx.budgets.put({ ...draft, target: policy }, { policy: true }), { code: 'validation_failed' });
    }
  });

  it('finds what the transaction created, replaced or removed, listing the budgets once', () => {
    const staging = memoryStaging();
    const tx = createLimitsTx({ now: NOW, actor: { kind: 'system' }, staging });
    const draft: BudgetDraft = { target: { kind: 'workspace', id: 'ws_A' }, window: 'month', limitNanoUsd: 5_000_000_000, unknownPrice: 'block', alertThresholds: [], note: null };
    assert.equal(tx.budgets.get(draft.target, 'month'), undefined);

    const budgetId = tx.budgets.put(draft);
    assert.equal(tx.budgets.get(draft.target, 'month')?.budgetId, budgetId);
    assert.equal(tx.budgets.get(draft.target, 'day'), undefined, 'another window is another budget');
    assert.throws(() => tx.budgets.put(draft), { code: 'unique_conflict' });

    tx.budgets.put({ ...draft, budgetId, limitNanoUsd: 3_000_000_000 });
    assert.equal(tx.budgets.get(draft.target, 'month')?.limitNanoUsd, 3_000_000_000);

    tx.budgets.remove(budgetId);
    assert.equal(tx.budgets.get(draft.target, 'month'), undefined);
    const again = tx.budgets.put(draft);
    assert.notEqual(again, budgetId, 'a removed budget leaves its target and window free');
    assert.equal(tx.budgets.get(draft.target, 'month')?.budgetId, again);
    assert.equal(staging.lists(), 1);
  });

  it('finds a budget staged before the transaction first looked', () => {
    const staging = memoryStaging();
    const first = createLimitsTx({ now: NOW, actor: { kind: 'system' }, staging });
    const draft: BudgetDraft = { target: { kind: 'org' }, window: 'day', limitNanoUsd: 1_000_000_000, unknownPrice: 'block', alertThresholds: [], note: null };
    const budgetId = first.budgets.put(draft);
    const second = createLimitsTx({ now: NOW, actor: { kind: 'system' }, staging });
    assert.equal(second.budgets.get(draft.target, 'day')?.budgetId, budgetId);
    assert.throws(() => second.budgets.put(draft), { code: 'unique_conflict' });
  });
});

describe('limits transaction: a key\'s own budgets end with it', () => {
  const KEY_A = '01J9ZX0000000000000000KEYA';
  const KEY_B = '01J9ZX0000000000000000KEYB';
  const draft = (target: BudgetTarget, window: BudgetDraft['window']): BudgetDraft => ({ target, window, limitNanoUsd: 5_000_000_000, unknownPrice: 'block', alertThresholds: [], note: null });

  it('ends every window of one key\'s own budget and no other budget, listing the budgets once', () => {
    const staging = memoryStaging();
    const tx = createLimitsTx({ now: NOW, actor: { kind: 'system' }, staging });
    const kept: [BudgetTarget, BudgetDraft['window']][] = [
      [{ kind: 'key', id: KEY_B }, 'month'],
      [{ kind: 'each', member: 'key' }, 'month'],
      [{ kind: 'workspace', id: 'ws_A' }, 'month'],
    ];
    for (const [target, window] of [[{ kind: 'key', id: KEY_A }, 'month'], [{ kind: 'key', id: KEY_A }, 'total'], ...kept] as const) tx.budgets.put(draft(target, window));

    tx.endKeyBudgets(KEY_A);
    tx.endKeyBudgets('01J9ZX0000000000000000NONE');
    assert.equal(tx.budgets.get({ kind: 'key', id: KEY_A }, 'month'), undefined);
    assert.equal(tx.budgets.get({ kind: 'key', id: KEY_A }, 'total'), undefined);
    for (const [target, window] of kept) assert.notEqual(tx.budgets.get(target, window), undefined, JSON.stringify(target));
    assert.equal(staging.lists(), 1);
  });

  it('asks whether a key may take a budget on every write that targets one, and no other', () => {
    const asked: string[] = [];
    const tx = createLimitsTx({
      now: NOW,
      actor: { kind: 'system' },
      staging: memoryStaging(),
      assertKeyBudgetTarget: (keyId) => {
        asked.push(keyId);
        if (keyId === KEY_A) throw new AccessApiError('key_revoked', 'this key is revoked, and its budgets ended with it');
      },
    });
    assert.throws(() => tx.budgets.put(draft({ kind: 'key', id: KEY_A }, 'month')), { code: 'key_revoked' });
    assert.throws(() => tx.newKeyBudget(KEY_A, { window: 'month', limitNanoUsd: 5_000_000_000 }), { code: 'key_revoked' });
    assert.equal(tx.budgets.get({ kind: 'key', id: KEY_A }, 'month'), undefined);
    const own = tx.budgets.put(draft({ kind: 'key', id: KEY_B }, 'month'));
    tx.budgets.put({ ...draft({ kind: 'key', id: KEY_B }, 'month'), budgetId: own, limitNanoUsd: 1_000_000_000 });
    tx.budgets.put(draft({ kind: 'workspace', id: 'ws_A' }, 'month'));
    tx.budgets.put(draft({ kind: 'each', member: 'key' }, 'month'));
    assert.deepEqual(asked, [KEY_A, KEY_A, KEY_B, KEY_B]);
  });
});

describe('limits transaction: the Slack app', () => {
  it('stages the app and its sealed record together, reads them back, and removes both', () => {
    const staging = memoryStaging();
    const tx = createLimitsTx({ now: NOW, actor: { kind: 'system' }, staging });
    assert.equal(tx.alertSlackApp.get(), undefined);
    const draft = { connectionId: 'Q2FuYXJ5Q29ubmVjdGlvbg', clientId: '1234567890.9876543210', version: 1, redirectUrl: null, connectedBy: { kind: 'master_key', id: null } } as const;
    const clientSecret = { sealId: '01J9ZX00000000000000000001', envelope: { ciphertext: 'opaque' } };
    const app = tx.alertSlackApp.put(draft, { clientSecret });
    assert.deepEqual(app, { ...draft, createdAt: NOW, updatedAt: NOW });
    assert.deepEqual(tx.alertSlackApp.get(), app);
    assert.deepEqual(parseAlertSlackAppSecrets(staging.current(ALERT_SLACK_APP_SECRET_KIND, ALERT_SLACK_APP_ID)?.body), { clientSecret });
    tx.alertSlackApp.remove();
    assert.equal(staging.current(ALERT_SLACK_APP_KIND, ALERT_SLACK_APP_ID), undefined);
    assert.equal(staging.current(ALERT_SLACK_APP_SECRET_KIND, ALERT_SLACK_APP_ID), undefined);
  });
});

describe('limits transaction: an alert-only budget', () => {
  const draft = (target: BudgetTarget, onLimit?: 'refuse' | 'alert'): BudgetDraft => ({ target, window: 'month', limitNanoUsd: 5_000_000_000, unknownPrice: 'block', alertThresholds: [80], note: null, ...(onLimit === undefined ? {} : { onLimit }) });
  /** A writer held to a ceiling: a delegate writing a workspace's own budget through its rules. */
  const delegate: ControlPrincipal = {
    kind: 'management_key',
    keyId: '01J9ZX0000000000000000MGT1',
    generation: 1,
    owner: { kind: 'service', userId: null, workspaceId: 'ws_A' },
    grants: [{ permissions: ['budgets.manage', 'workspace_rules.manage'], scope: { workspaceIds: ['ws_A'] } }],
    via: { method: 'bearer' },
  };

  it('refuses by default, keeps what it does when a write leaves it out, and is never a per-key default', () => {
    const tx = createLimitsTx({ now: NOW, actor: { kind: 'system' }, staging: memoryStaging() });
    const target: BudgetTarget = { kind: 'model', id: 'acme/lark-2' };
    assert.equal(tx.budgets.get(target, 'month'), undefined);
    const budgetId = tx.budgets.put(draft(target, 'alert'));
    assert.equal(tx.budgets.get(target, 'month')?.onLimit, 'alert');
    tx.budgets.put({ ...draft(target), budgetId, limitNanoUsd: 1_000_000_000 });
    assert.equal(tx.budgets.get(target, 'month')?.onLimit, 'alert', 'a write that says nothing of it keeps it');
    assert.equal(tx.budgets.get({ kind: 'org' }, 'month'), undefined);
    tx.budgets.put(draft({ kind: 'org' }));
    assert.equal(tx.budgets.get({ kind: 'org' }, 'month')?.onLimit, 'refuse');
    assert.throws(() => tx.budgets.put(draft({ kind: 'each', member: 'key' }, 'alert')), { code: 'validation_failed' });
  });

  it('is never something a writer held to a ceiling may turn a refusing budget into', () => {
    const staging = memoryStaging();
    const target: BudgetTarget = { kind: 'workspace', id: 'ws_A' };
    const budgetId = createLimitsTx({ now: NOW, actor: { kind: 'system' }, staging }).budgets.put(draft(target));
    const tx = createLimitsTx({ now: NOW, actor: delegate, staging });
    assert.throws(() => tx.budgets.put({ ...draft(target, 'alert'), budgetId }, { policy: true }), { code: 'budget_ceiling_exceeded' });
    tx.budgets.put({ ...draft(target), budgetId, limitNanoUsd: 1_000_000_000 }, { policy: true });
    assert.equal(tx.budgets.get(target, 'month')?.onLimit, 'refuse');
  });
});
