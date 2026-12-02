// The Set budget drawer's rules: the levels a reader may cap from Spend &
// budgets, what each binds, the budget a target already has, what the drawer
// says, the budgets above a target, a row's budget, and the request it saves.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  bindingBudgetOn,
  budgetLevelChoices,
  budgetPlaceOf,
  budgetSaveSpec,
  budgetSummary,
  budgetWhenUsedUp,
  draftProblem,
  mayEditBudget,
  recipientChoices,
  rowBudget,
  toldRecipients,
  type BudgetDraft,
  type BudgetPlace,
} from './budget-drawer.js';
import type { BudgetView, MeView } from './shared-dto.js';

const SEARCH = 'ws_01J9ZX0000000000000000SRCH';
const SUPPORT = 'ws_01J9ZX0000000000000000SUPP';
const DANA = 'usr_01J9ZX0000000000000000DANA';
const LARK = 'acme/lark-2';

type Me = Pick<MeView, 'kind' | 'id' | 'grants'>;

const ORG_ADMIN: Me = { kind: 'user', id: 'usr_01J9ZX0000000000000000ADM1', grants: [{ permissions: ['budgets.read', 'budgets.manage'], scope: {} }] };
const SEARCH_ADMIN: Me = { kind: 'user', id: 'usr_01J9ZX0000000000000000TAR1', grants: [{ permissions: ['budgets.read', 'budgets.manage'], scope: { workspaceIds: [SEARCH] } }] };
const DEVELOPER: Me = { kind: 'user', id: DANA, grants: [{ permissions: ['budgets.read'], scope: { workspaceIds: [SEARCH] } }] };

const ALL: BudgetPlace = { workspaceId: null, workspaceName: 'every workspace', managesWorkspacePolicy: false, managesOrgPolicy: true };
const IN_SEARCH: BudgetPlace = { workspaceId: SEARCH, workspaceName: 'Search', managesWorkspacePolicy: true, managesOrgPolicy: false };

function budget(id: string, target: Partial<BudgetView['target']> & Pick<BudgetView['target'], 'kind'>, overrides: Partial<BudgetView> = {}): BudgetView {
  return {
    id,
    target: { id: null, within: null, ...target },
    window: 'month',
    limit: { amount: '100.000000' },
    unknownPrice: 'block',
    onLimit: 'refuse',
    alertThresholds: [80, 100],
    alertRecipients: ['admins', 'person'],
    overridesDefaults: true,
    inherited: null,
    counting: 'window',
    countsFrom: null,
    progress: { spent: { amount: '40.000000' }, state: 'ok', windowStart: null, resetsAt: null },
    ...overrides,
  };
}

const BUDGETS: readonly BudgetView[] = [
  budget('bud_org', { kind: 'org' }, { limit: { amount: '5000.000000' } }),
  budget('bud_search', { kind: 'workspace', id: SEARCH }, { limit: { amount: '500.000000' } }),
  budget('bud_dana_here', { kind: 'user', id: DANA, within: SEARCH }, { window: 'week', limit: { amount: '50.000000' } }),
  budget('bud_dana', { kind: 'user', id: DANA }),
  budget('bud_lark_here', { kind: 'model', id: LARK, within: SEARCH }, { onLimit: 'alert', alertThresholds: [] }),
  budget('bud_lark', { kind: 'model', id: LARK }, { limit: null }),
  budget('bud_key', { kind: 'key', id: 'KEYCI' }, { window: 'day', progress: { spent: { amount: '120.000000' }, state: 'exceeded', windowStart: null, resetsAt: null } }),
  budget('bud_each', { kind: 'each', id: SEARCH, within: SEARCH }),
];

describe('set budget: the levels a reader may cap', () => {

  it('offers a workspace\'s admin a person and a model there, never a key, and a developer nothing', () => {
    assert.deepEqual(budgetLevelChoices(SEARCH_ADMIN, IN_SEARCH).map((choice) => choice.level), ['workspace', 'person', 'model']);
    assert.deepEqual(budgetLevelChoices(SEARCH_ADMIN, { ...IN_SEARCH, workspaceId: SUPPORT, managesWorkspacePolicy: false }), [], 'another workspace');
    assert.deepEqual(budgetLevelChoices(SEARCH_ADMIN, { ...ALL, managesOrgPolicy: false }), [], 'nothing across every workspace');
    assert.deepEqual(budgetLevelChoices(DEVELOPER, { ...IN_SEARCH, managesWorkspacePolicy: false }), []);
  });

  it('changes a person\'s or a model\'s budget where it binds, a key\'s with the install\'s, and never a policy budget', () => {
    const [org, search, danaHere, dana, larkHere, lark, key, each] = BUDGETS;
    assert.deepEqual([danaHere, dana, larkHere, lark, key, org, search, each].map((entry) => mayEditBudget(SEARCH_ADMIN, entry!)), [true, false, true, false, false, false, false, false]);
    assert.deepEqual([dana, lark, key].map((entry) => mayEditBudget(ORG_ADMIN, entry!)), [true, true, true]);
    assert.equal(budgetPlaceOf(dana!, IN_SEARCH).workspaceId, null, 'one across every workspace is changed as the organisation\'s');
    assert.equal(budgetPlaceOf(danaHere!, IN_SEARCH).workspaceId, SEARCH);
  });
});

describe('set budget: the budget a target has', () => {

  it('meters the budget that binds hardest when a target has one in several windows', () => {
    const month = budget('bud_month', { kind: 'workspace', id: SUPPORT }, { limit: { amount: '500.000000' }, progress: { spent: { amount: '150.000000' }, state: 'ok', windowStart: null, resetsAt: null } });
    const usedUp = budget('bud_day', { kind: 'workspace', id: SUPPORT }, { window: 'day', limit: { amount: '20.000000' }, progress: { spent: { amount: '20.000000' }, state: 'exceeded', windowStart: null, resetsAt: null } });
    const week = budget('bud_week', { kind: 'workspace', id: SUPPORT }, { window: 'week', limit: { amount: '100.000000' }, progress: { spent: { amount: '60.000000' }, state: 'ok', windowStart: null, resetsAt: null } });
    assert.equal(bindingBudgetOn([month, usedUp, week], 'workspace', SUPPORT, null)?.id, 'bud_day', 'a used-up window first');
    assert.equal(bindingBudgetOn([month, week], 'workspace', SUPPORT, null)?.id, 'bud_week', 'then the one most used');
    const hidden = (entry: BudgetView): BudgetView => ({ ...entry, limit: null, progress: entry.progress === null ? null : { ...entry.progress, spent: null } });
    assert.equal(bindingBudgetOn([hidden(week), hidden(month)], 'workspace', SUPPORT, null)?.id, 'bud_month', 'the month first where amounts are hidden');
    assert.equal(bindingBudgetOn(BUDGETS, 'workspace', SUPPORT, null), null);
  });


  it('shows a row its own budget here, else one across every workspace, and a key only its own', () => {
    assert.deepEqual(rowBudget(BUDGETS, 'model', LARK, SEARCH), { budget: BUDGETS[4], across: false });
    assert.deepEqual(rowBudget(BUDGETS, 'model', LARK, SUPPORT), { budget: BUDGETS[5], across: true });
    assert.deepEqual(rowBudget(BUDGETS, 'key', 'KEYCI', SEARCH), { budget: BUDGETS[6], across: false });
    assert.equal(rowBudget(BUDGETS, 'key', 'KEYOTHER', SEARCH), null);
    assert.equal(rowBudget(BUDGETS, 'model', 'acme/wren-1', SEARCH), null);
  });
});

describe('set budget: the draft', () => {
  const draft: BudgetDraft = { level: 'model', targetId: LARK, limit: '250', window: 'month', onLimit: 'refuse', thresholds: [80, 100], recipients: ['person', 'admins'] };


  it('offers to tell whoever may change the budget, and the person it is about', () => {
    const dana = { userId: DANA, name: 'Dana' };
    assert.deepEqual(recipientChoices('person', 'Search', dana, null), [{ recipient: 'admins', label: 'Search admins' }, { recipient: 'person', label: 'Dana' }]);
    assert.deepEqual(recipientChoices('person', null, dana, DANA), [{ recipient: 'admins', label: 'Organization admins' }, { recipient: 'person', label: 'You' }]);
    // A key's budget is changed by the organisation's admins, wherever the key is.
    assert.deepEqual(recipientChoices('key', null, dana, null).map((choice) => choice.label), ['Organization admins', 'Dana']);
    assert.deepEqual(recipientChoices('key', null, null, null).map((choice) => choice.recipient), ['admins'], 'a workspace key has no holder');
    assert.deepEqual(recipientChoices('model', 'Search', dana, null), [{ recipient: 'admins', label: 'Search admins' }]);
  });

  it('keeps a key\'s person while its holder is unknown, and drops it only for a key known to have none', () => {
    const adminsOnly = recipientChoices('key', null, null, null);
    // A failed or unfinished lookup offers no person, and must not quietly stop telling them.
    assert.deepEqual(toldRecipients(['admins', 'person'], adminsOnly, true), ['admins', 'person']);
    assert.deepEqual(toldRecipients(['admins', 'person'], adminsOnly, false), ['admins'], 'a workspace key has no one to tell');
    assert.deepEqual(toldRecipients(['person'], recipientChoices('key', null, { userId: DANA, name: 'Dana' }, null), false), ['person']);
  });

  it('is not saved without a target or a limit, nor alert-only with no alert', () => {
    assert.equal(draftProblem({ ...draft, targetId: '' }), 'Choose what to cap.');
    for (const limit of ['', '0', '-3', 'ten', '1.234']) assert.match(draftProblem({ ...draft, limit }) ?? '', /limit in dollars/u, limit);
    assert.match(draftProblem({ ...draft, onLimit: 'alert', thresholds: [] }) ?? '', /at least one alert/u);
    assert.equal(budgetSaveSpec({ ...draft, onLimit: 'alert', thresholds: [] }, null, SEARCH), null);
    assert.equal(draftProblem(draft), null);
  });

});

describe('set budget: what the drawer says', () => {
  it('says what a budget caps and what happens once it is used up, with its alerts', () => {
    assert.deepEqual(budgetSummary({ level: 'model', targetName: LARK, workspaceName: 'Search', limit: '250.00', window: 'month', onLimit: 'refuse', thresholds: [100, 80], told: ['Search admins'] }), {
      what: `Calls to ${LARK} in Search can cost up to $250.00 a month in total, whoever makes them.`,
      then: 'Once it is used up, new calls to it are refused until it resets on the 1st at midnight UTC. Alerts at 80% and 100% go to Search admins.',
    });
    assert.deepEqual(budgetSummary({ level: 'person', targetName: 'Dana', workspaceName: null, limit: null, window: 'total', onLimit: 'alert', thresholds: [], told: ['Organization admins'] }), {
      what: 'Dana can spend up to $… in total across every workspace, counting all of their keys.',
      then: 'Once it is used up, requests keep going: it only alerts. It raises no alerts.',
    });
    assert.equal(budgetSummary({ level: 'key', targetName: 'ci', workspaceName: 'Search', limit: '5.00', window: 'total', onLimit: 'refuse', thresholds: [50], told: ['Organization admins', 'You'] }).then, 'Once it is used up, new requests with it are refused for good: a lifetime budget never resets. Alerts at 50% go to Organization admins and you.');
    assert.match(budgetSummary({ level: 'key', targetName: 'ci', workspaceName: null, limit: '5.00', window: 'day', onLimit: 'alert', thresholds: [80], told: [] }).then, / Alerts at 80% show on the Alerts page only\.$/u);
  });

});

describe('set budget: the budgets tables', () => {

  it('says what a budget does once used up, now or when it comes to it', () => {
    assert.deepEqual(budgetWhenUsedUp(BUDGETS[6]!), { label: 'Refusing now', tone: 'chip-err', alerts: 'Alerts at 80% and 100%' });
    assert.deepEqual(budgetWhenUsedUp(BUDGETS[4]!), { label: 'Only alert', tone: null, alerts: 'No alerts' });
    assert.deepEqual(budgetWhenUsedUp({ ...BUDGETS[4]!, progress: { spent: null, state: 'exceeded', windowStart: null, resetsAt: null } }).label, 'Over: alerting');
    assert.deepEqual(budgetWhenUsedUp(BUDGETS[0]!).label, 'Refuse new requests');
  });
});
