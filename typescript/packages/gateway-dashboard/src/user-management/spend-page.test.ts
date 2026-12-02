// Spend & budgets in words: limits without cents when whole, how much of a
// budget is used and when it resets, the meter for a budget, for hidden
// amounts and for none, what each budget applies to, and the line beneath
// each spend row's name.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { BudgetView } from './shared-dto.js';
import { budgetAmount, budgetLimitWords, budgetSubject, budgetUse, providersWords, spendMeter, spendRowSub, workspaceSpendRows, type BudgetNames, type SpendRowContext } from './spend-page.js';
import type { SpendRowView } from './workspaces.js';

function budget(overrides: Partial<BudgetView> = {}): BudgetView {
  return {
    id: 'bud_1',
    target: { kind: 'workspace', id: 'ws_a', within: null },
    window: 'month',
    limit: { amount: '1000', currency: 'USD' },
    unknownPrice: 'block',
    onLimit: 'refuse',
    alertThresholds: [80, 100],
    alertRecipients: ['admins'],
    overridesDefaults: false,
    inherited: null,
    counting: 'window',
    countsFrom: null,
    progress: { spent: { amount: '412.8', currency: 'USD' }, state: 'ok', windowStart: '2026-11-01T00:00:00.000Z', resetsAt: '2026-12-01T00:00:00.000Z' },
    ...overrides,
  } as BudgetView;
}

const names: BudgetNames = {
  workspace: (id) => ({ ws_a: 'Atlas', ws_b: 'Beacon' })[id] ?? id,
  person: (id) => (id === 'usr_1' ? 'Rowan Vale' : undefined),
  key: (id) => (id === 'key_w' ? { name: 'batch-runner', personal: false, holder: null } : id === 'key_p' ? { name: 'rowan-cli', personal: true, holder: 'Rowan Vale' } : id === 'key_u' ? { name: 'unnamed-cli', personal: true, holder: null } : undefined),
  modelProviders: (id) => (id === 'model-one' ? 'Provider One' : null),
};

describe('budget amounts', () => {
  it('writes whole dollars without cents and anything else to the cent', () => {
    assert.equal(budgetAmount('1000'), '$1,000');
    assert.equal(budgetAmount('12.5'), '$12.50');
    assert.equal(budgetAmount(0), '$0');
    assert.equal(budgetAmount('not a number'), '—');
  });

  it('says a limit with its window, or a dash where the amount is hidden', () => {
    assert.equal(budgetLimitWords(budget()), '$1,000 a month');
    assert.equal(budgetLimitWords(budget({ window: 'week', limit: { amount: '50.25', currency: 'USD' } } as Partial<BudgetView>)), '$50.25 a week');
    assert.equal(budgetLimitWords(budget({ window: 'total' })), '$1,000 in total');
    assert.equal(budgetLimitWords(budget({ limit: null })), '—');
  });
});

describe('how much of a budget is used', () => {

  it('says a used-up budget is used up, and clamps its meter', () => {
    const over = budgetUse(budget({ progress: { spent: { amount: '1200', currency: 'USD' }, state: 'exceeded', windowStart: null, resetsAt: '2026-11-16T00:00:00.000Z' } } as Partial<BudgetView>));
    assert.equal(over?.percent, 100);
    assert.equal(over?.tone, 'err');
    assert.equal(over?.sub, 'Used up · Resets Nov 16');
  });

  it('takes its colour from the state the gateway reports, which warns at the budget\'s own first alert', () => {
    const at = (spent: string, state: 'ok' | 'warning' | 'exceeded') => budgetUse(budget({ progress: { spent: { amount: spent, currency: 'USD' }, state, windowStart: null, resetsAt: '2026-12-01T00:00:00.000Z' } } as Partial<BudgetView>))?.tone;
    assert.equal(at('600', 'warning'), 'warn', 'alerting at 50%, it warns at 60%');
    assert.equal(at('900', 'ok'), 'ok', 'alerting only at 100%, 90% is still within');
    assert.equal(at('1000', 'exceeded'), 'err');
    assert.equal(budgetUse(budget({ progress: { spent: { amount: '800', currency: 'USD' }, state: undefined, windowStart: null, resetsAt: null } } as unknown as Partial<BudgetView>))?.tone, 'warn', 'with no state sent, by how much is used');
  });


});

describe('the meter at the top of the page', () => {

  it('says a budget that only alerts keeps requests going', () => {
    const meter = spendMeter({ budget: budget({ onLimit: 'alert', window: 'week' }), workspaceName: 'Atlas', monthSpent: null, solo: false });
    assert.equal(meter.title, 'Spend this week');
    assert.match(meter.sub, /It only alerts: requests keep going\./);
  });


  it('says there is no budget, without a figure, to a reader who does not read the workspace\'s spend', () => {
    const none = spendMeter({ budget: null, workspaceName: 'Atlas', monthSpent: null, solo: false });
    assert.equal(none.text, 'No budget for Atlas');
    assert.equal(none.percent, null);
    assert.equal(none.sub, 'A request must fit every budget that applies to it: organization, workspace, person, key and model.', 'said once');
  });

  it('keeps a budget whose amounts are hidden, without a track', () => {
    const hidden = spendMeter({ budget: budget({ limit: null, progress: { spent: null, state: 'warning', windowStart: null, resetsAt: null } } as Partial<BudgetView>), workspaceName: 'Atlas', monthSpent: null, solo: false });
    assert.equal(hidden.text, 'A monthly budget applies; its amounts are hidden from you.');
    assert.equal(hidden.percent, null);
    assert.equal(hidden.tone, 'warn');
  });

  it('names no level a solo reader does not meet', () => {
    assert.equal(spendMeter({ budget: null, workspaceName: 'Default', monthSpent: '1', solo: true }).sub, 'No budget for Default. A request must fit every budget that applies to it.');
    const everything = spendMeter({ budget: null, workspaceName: null, monthSpent: '1', solo: true });
    assert.deepEqual([everything.title, everything.sub], ['Budget for everything', 'No budget for everything. Each workspace is held to its own. A request must fit every budget that applies to it.']);
    assert.equal(spendMeter({ budget: null, workspaceName: null, monthSpent: null, solo: true }).text, 'No budget for everything');
    assert.equal(spendMeter({ budget: budget({ target: { kind: 'org', id: null, within: null } }), workspaceName: null, monthSpent: null, solo: true }).title, 'Budget for everything');
  });
});

describe('what a budget applies to', () => {
  const subject = (target: BudgetView['target'], solo = false) => budgetSubject({ target }, names, solo);

  it('names the organisation, a workspace and their keys\' defaults', () => {
    assert.deepEqual(subject({ kind: 'org', id: null, within: null }), { label: 'The organization', sub: 'Every workspace', chips: [{ text: 'Organization-wide', accent: true }], mono: false, avatar: 'org', rank: 1 });
    assert.equal(subject({ kind: 'org', id: null, within: null }, true).label, 'Everything');
    assert.deepEqual(subject({ kind: 'org', id: null, within: null }, true).chips, []);
    const workspace = subject({ kind: 'workspace', id: 'ws_a', within: null });
    assert.equal(workspace.label, 'Atlas');
    assert.equal(workspace.sub, 'Everything spent in it');
    assert.equal(workspace.avatar, 'workspace');
    assert.equal(subject({ kind: 'each', id: 'ws_b', within: 'ws_b' }).label, 'Each key in Beacon');
    assert.deepEqual(subject({ kind: 'each', id: null, within: null }).chips.map((chip) => chip.text), ['Key default', 'Organization-wide']);
  });


  it('names a key by who holds it', () => {
    assert.equal(subject({ kind: 'key', id: 'key_w', within: null }).sub, 'Workspace key');
    assert.equal(subject({ kind: 'key', id: 'key_p', within: null }).sub, 'Held by Rowan Vale');
    assert.equal(subject({ kind: 'key', id: 'key_u', within: null }).sub, 'Personal key');
    const unread = subject({ kind: 'key', id: 'key_gone', within: null });
    assert.deepEqual([unread.label, unread.sub, unread.mono], ['API key', 'API key', true]);
  });

});

describe('the line beneath a spend row', () => {
  const row = (overrides: Partial<SpendRowView>): SpendRowView => ({ kind: 'line', keyKind: null, person: null, heldBy: null, userId: null, model: null, ...overrides }) as SpendRowView;
  const context: SpendRowContext = {
    role: (userId) => (userId === 'usr_1' ? 'Developer' : null),
    keysHeld: (userId) => (userId === 'usr_1' ? 1 : userId === 'usr_2' ? 3 : null),
    modelProviders: (id) => (id === 'model-one' ? 'Provider One' : null),
  };


  it('says a person\'s role there and how many keys they hold, as far as either is known', () => {
    assert.equal(spendRowSub(row({ userId: 'usr_1' }), 'person', context), 'Developer · 1 key');
    assert.equal(spendRowSub(row({ userId: 'usr_2' }), 'person', context), '3 keys');
    assert.equal(spendRowSub(row({ userId: 'usr_3' }), 'person', context), null);
    assert.equal(spendRowSub(row({ userId: null }), 'person', context), null, 'the workspace\'s own keys');
  });


  it('says which provider serves a model, or that several do', () => {
    const display = (id: string) => (id === 'p1' ? 'Provider One' : undefined);
    assert.equal(providersWords(['p1'], display), 'Provider One');
    assert.equal(providersWords(['p2'], display), 'p2');
    assert.equal(providersWords(['p1', 'p2'], display), 'Several providers');
    assert.equal(providersWords([], display), null);
  });
});

describe('every workspace\'s spend beside its budget', () => {
  const budgetRows = [{ workspaceId: 'ws_a', budget: budget() }, { workspaceId: 'ws_b', budget: null }];


  it('says no figure before the report is read', () => {
    assert.deepEqual(workspaceSpendRows(budgetRows, null).map((row) => [row.kind, row.spent]), [['workspace', null], ['workspace', null]]);
  });
});
