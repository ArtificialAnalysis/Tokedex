// The workspaces pages' rules without a browser: which stage a reader is in
// and the words it allows (workspaces are named at every stage, and a solo
// install reads none of the organisation words), the tabs a role reaches and
// what it may do there, read from the gateway's own recorded replies, what
// each route is sent and how each reply is read, the review dialog's
// sections, the policy and new-workspace forms, the Spend report's months,
// groupings, rows, summary and chart, the role edit a member change sends,
// and a change to when a member's access ends, offered as the gateway's
// recorded user views say.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'vitest';
import type { GrantStatementView, MeView, RoleAssignmentView, UserView } from './shared-dto.js';
import { GROUP_OTHER, NO_KEY_FILTERS, type RoleAssignmentsBody, capabilityReadKey, capabilityValue, controlRequests, firstKeyDraft, grantsDigest, meHolds, parseBudgetList, parseMe, parseUser, seriesChartModel, soloVocabularyViolations } from './shared.js';
import {
  ACCESS_EDIT_PROVIDED,
  advancedSummary,
  ACCESS_EDIT_STALE,
  ACCESS_EDIT_TOO_LARGE,
  ACCESS_END_STALE,
  MEMBER_CHANGE_STALE,
  DEFAULT_WORKSPACE_ID,
  SEEDED_TEMPLATES,
  TEMPLATE_IDS,
  accessEditBody,
  accessEditPlan,
  accessEditUnsaved,
  accessEditable,
  accessEndChange,
  accessEndChosen,
  accessEndOfEntry,
  accessEndOffer,
  accessEndPlan,
  accessEndRequest,
  accessEndSentence,
  accessEndsAt,
  accessEndsInitial,
  accessEntriesOf,
  keepAccessEdits,
  accessOrgRoleOf,
  assignmentsWithEnd,
  adjustmentsBanner,
  assignmentsAfter,
  budgetBody,
  budgetForm,
  budgetResetsAt,
  budgetResetText,
  createKeyHolders,
  createKeyOwner,
  endedRolesCleared,
  firstKeyDefaultsFor,
  firstKeyOwner,
  firstKeyPreview,
  guardrailHoldsLimits,
  inForceAbove,
  keyDefaultAbove,
  parseEffectivePolicy,
  holdsKeysIn,
  inferenceKeyRequest,
  inviteSentence,
  invitesInto,
  keyBudgetAuditLinks,
  keyBudgetFollowUp,
  keyBudgetId,
  keyBudgetNote,
  keyBudgetWrite,
  keyPreviewBody,
  keyPreviewNotice,
  managesAssignment,
  mayCreateKey,
  memberChangeOffer,
  memberChangePlan,
  membersOf,
  mintsKeysIn,
  NO_WORKSPACE_ACCESS,
  parseAccessReview,
  firstKeyShapeFromPreview,
  parseKeyPreview,
  parseSpendReport,
  parseWorkspace,
  parseWorkspaceFlags,
  parseWorkspaceList,
  policyLayerBody,
  policyLayerForm,
  policyLayerProblems,
  readsWholeWorkspace,
  rechecksReview,
  roleChangeFits,
  reviewSections,
  roleCards,
  showsWorkspaceBudgetMeter,
  spendChartSeries,
  spendCompareLabel,
  spendGroups,
  spendPeriods,
  spendQuery,
  spendReportAnswers,
  policyChangeSnapshot,
  spendSummary,
  templateBudgetLine,
  templateBudgetText,
  templateUnavailable,
  firstKeyTermsText,
  untemplatedBudgetText,
  providerScopeText,
  workspaceBudgetField,
  workspaceBudgetNotice,
  workspaceDisclosure,
  workspaceInviteTarget,
  workspaceKeyFilterOffers,
  workspaceKeyQuery,
  workspaceWords,
  workspacesRequests,
  type AccessEntry,
  type AccessReviewView,
  type KeyHolderChoice,
  type WorkspaceFlags,
  type WorkspaceKeyForm,
  type WorkspaceView,
  ALL_WORKSPACES,
  resolveScope,
  filterScopeOptions,
  scopeOptions,
  availabilitySummary,
  parseWorkspaceAvailability,
  SANDBOX_INPUT_USD_PER_MTOK,
  sandboxModelIds,
  workspaceModelAccessCell,
  budgetLimitText,
  mintableWorkspaces,
  layerModelsBody,
  modelAccessChoices,
  modelListProblem,
  modelsAboveRules,
  scopeSettled,
  scopeState,
  idpBindingsWithheld,
} from './workspaces.js';

const NOW = Date.UTC(2026, 8, 29, 12);

/** A workspace row's model access when nothing keeps a model or provider from it. */
const EVERY_MODEL = { mode: 'all', listed: null, restricted: 0, providersOff: 0 } as const;


/**
 * What `GET /workspaces/:id` sends each reader as `access`, recorded from the
 * gateway (whose `recorded-replies.test.ts` holds it to what it sends now).
 */
const RECORDED = JSON.parse(readFileSync(new URL('./recorded-replies.json', import.meta.url), 'utf8')) as {
  readonly workspaceAccess: Readonly<Record<string, { readonly access: unknown }>>;
  readonly me: Readonly<Record<string, { readonly reply: unknown }>>;
  readonly users: Readonly<Record<string, { readonly subject: string; readonly assignments: unknown }>>;
};
const RECORDED_ACCESS = RECORDED.workspaceAccess;

/** `/me` as the gateway sends it to each recorded reader, through the dashboard's own parser. */
function recordedMe(reader: string): MeView {
  const recorded = RECORDED.me[reader];
  assert.ok(recorded !== undefined, reader);
  return parseMe(recorded.reply);
}

const DAN = 'usr_01J9ZX0000000000000000DAN1';
const GRACE = 'usr_01J9ZX0000000000000000GRAC';

/** A person as one recorded reader reads them (`GET /users/:id`), through the dashboard's own parser. */
function recordedUser(name: string): UserView {
  const recorded = RECORDED.users[name];
  assert.ok(recorded !== undefined, name);
  return parseUser({ object: 'user', id: recorded.subject, displayName: 'Someone', status: 'active', assignments: recorded.assignments });
}

/** A workspace as one recorded reader reads it, through the dashboard's own parser. */
function recordedWorkspace(reader: string, status = 'active'): WorkspaceView {
  const recorded = RECORDED_ACCESS[reader];
  assert.ok(recorded !== undefined, reader);
  return parseWorkspace({ id: 'ws_support', name: 'Support', status, effective: {}, access: recorded.access, modelAccess: EVERY_MODEL });
}

const SOLO_FLAGS = { stage: 'solo', defaultName: 'Default' };
const MULTI_FLAGS = { stage: 'multi', defaultName: 'Default', switcher: true, pause: true, workspaceCount: 3 };
const TEAM_FLAGS = { ...MULTI_FLAGS, stage: 'team', people: true, invites: true, roles: true, policies: true, delegated: true, idpBindings: true, lockIdpBindings: false };

function user(id: string, assignments: UserView['assignments'], overrides: Partial<UserView> = {}): UserView {
  return {
    id,
    email: `${id}@example.test`,
    emailVerified: true,
    displayName: id.replace(/^usr_/, ''),
    status: 'active',
    breakGlass: false,
    via: 'invite',
    createdAt: null,
    assignments,
    identities: null,
    lastSignInAt: null,
    lastSignInMethod: null,
    manageable: false,
    signInManageable: false,
    managedBy: null,
    ...overrides,
  };
}

function assignment(role: string, workspaceId: string | null, source = 'manual', expiresAt: string | null = null, changeable = false): RoleAssignmentView {
  return { id: `rol_${role}_${workspaceId ?? 'org'}`, role, scope: workspaceId === null ? {} : { workspaceId }, source, providerId: source === 'idp' ? 'dex' : null, expiresAt, changeable };
}

const REVIEW_JSON = {
  object: 'access_review',
  kind: 'workspace.guardrail',
  target: 'ws_acme',
  baseRevision: 12,
  changes: [
    { op: '~', path: 'workspaces.acme.guardrail', before: {}, after: { models: ['gpt-5-mini'] } },
    { op: '+', path: 'workspaces.acme.budget', before: null, after: { window: 'month', limit: '10.00' } },
  ],
  keysLosingModels: [{ keyId: 'K1', name: 'acme-prod', workspaceId: 'ws_acme', before: ['gpt-5-mini', 'claude-sonnet'], after: ['gpt-5-mini'] }],
  keysSuspended: [],
  limitsLowered: [{ keyId: 'K2', name: 'acme-ci', workspaceId: 'ws_acme', field: 'rpm', before: 600, after: 60 }],
  budgetsLowered: [{ path: 'workspaces.acme.budget', before: { window: 'month', limit: '20.00' }, after: { window: 'month', limit: '10.00' } }],
  nonCompliant: [{ keyId: 'K3', name: 'forever', workspaceId: 'ws_acme', reasons: ['lifetime'], expiresAt: null }],
  newlyNonCompliant: ['K3'],
  remediation: { clampExpiryDays: 7 },
  remediationEffects: [{ keyId: 'K3', name: 'forever', workspaceId: 'ws_acme', expiresAt: null, shortenedTo: '2026-10-06T00:00:00.000Z' }],
  widening: [{ path: 'workspaces.acme.idpBindings', reason: 'group bound to a role', providerId: 'dex', group: 'team-acme', role: 'developer' }],
  bindingsNarrowed: [],
  details: null,
  counts: {},
  requiresAcknowledgment: true,
  digest: `sha256:${'9f2c'.repeat(16)}`,
};

describe('disclosure: the stage and its words', () => {
  it('reads an unknown or missing stage as solo, the stage that discloses least', () => {
    assert.equal(parseWorkspaceFlags(undefined).stage, 'solo');
    assert.equal(parseWorkspaceFlags({ stage: 'galaxy' }).stage, 'solo');
    assert.deepEqual(parseWorkspaceFlags({ stage: 'scoped', lockedWorkspaceId: 'ws_acme' }).lockedWorkspaceId, 'ws_acme');
    assert.equal(parseWorkspaceFlags(undefined).defaultName, 'Default', 'the Default workspace is named Default until the gateway says otherwise');
    assert.equal(parseWorkspaceFlags({ stage: 'solo', defaultName: 'My projects' }).defaultName, 'My projects');
    assert.equal(parseWorkspaceFlags({ stage: 'scoped', lockedWorkspaceId: '' }).lockedWorkspaceId, null);
  });


  it('promotes a solo stage to team once the tier says someone else is coming, and names policies then', () => {
    const disclosure = workspaceDisclosure(parseWorkspaceFlags(MULTI_FLAGS), 'team');
    assert.deepEqual([disclosure.stage, disclosure.people, disclosure.policies, disclosure.sso, disclosure.soloWords], ['team', true, true, false, false]);
    assert.equal(workspaceDisclosure(parseWorkspaceFlags(TEAM_FLAGS), 'enterprise').sso, true);
    const words = workspaceWords(disclosure);
    assert.equal(words.limits, 'policy');
  });


});

describe('the workspace selector', () => {
  const listed = ['ws_default', 'ws_acme'];


  it('opens on the locked workspace, then the address, then the remembered one, then the Default workspace', () => {
    assert.equal(resolveScope({ query: 'ws_acme', remembered: 'ws_default', listed, orgAdmin: false, locked: 'ws_support' }), 'ws_support');
    assert.equal(resolveScope({ query: 'ws_acme', remembered: 'ws_default', listed, orgAdmin: false, locked: null }), 'ws_acme');
    assert.equal(resolveScope({ query: '', remembered: 'ws_acme', listed, orgAdmin: false, locked: null }), 'ws_acme');
    assert.equal(resolveScope({ query: '', remembered: 'ws_gone', listed, orgAdmin: true, locked: null }), 'ws_default', 'a remembered workspace no longer listed is let go');
    assert.equal(resolveScope({ query: '', remembered: null, listed: ['ws_acme'], orgAdmin: false, locked: null }), 'ws_acme', 'without the Default workspace, the first they see');
    assert.equal(resolveScope({ query: '', remembered: null, listed: [], orgAdmin: false, locked: null }), null, 'nothing to choose');
  });

  it('opens every workspace only for an org administrator, where they chose it last', () => {
    assert.equal(resolveScope({ query: ALL_WORKSPACES, remembered: null, listed, orgAdmin: true, locked: null }), ALL_WORKSPACES);
    assert.equal(resolveScope({ query: ALL_WORKSPACES, remembered: null, listed, orgAdmin: false, locked: null }), 'ws_default');
    assert.equal(resolveScope({ query: '', remembered: ALL_WORKSPACES, listed, orgAdmin: true, locked: null }), ALL_WORKSPACES, 'a bare address in a new tab opens where they were');
    assert.equal(resolveScope({ query: '', remembered: ALL_WORKSPACES, listed, orgAdmin: false, locked: null }), 'ws_default', 'signed in again with a role that may not choose it');
    assert.equal(resolveScope({ query: 'ws_acme', remembered: ALL_WORKSPACES, listed, orgAdmin: true, locked: null }), 'ws_acme', 'a workspace the address names comes first');
  });


  describe('its choices', () => {
    const flags = { defaultName: 'Home base' };
    const workspaces = [
      { id: DEFAULT_WORKSPACE_ID, name: '', status: 'active' as const },
      { id: 'ws_acme', name: 'Acme', status: 'active' as const },
      { id: 'ws_quiet', name: 'Quiet', status: 'paused' as const },
    ];
    const ids = (options: readonly { readonly id: string }[]) => options.map((option) => option.id);



    it('offers a workspace the address names that the list leaves out, as chosen, before the rest', () => {
      const archived = { id: 'ws_gone', name: 'Gone', status: 'archived' as const };
      for (const orgAdmin of [true, false]) {
        const { current, options } = scopeOptions({ selected: archived, workspaces, orgAdmin, flags });
        assert.deepEqual([current.id, current.name, current.note], ['ws_gone', 'Gone', 'Archived']);
        assert.deepEqual(ids(options), [...(orgAdmin ? [ALL_WORKSPACES] : []), 'ws_gone', DEFAULT_WORKSPACE_ID, 'ws_acme', 'ws_quiet']);
        assert.ok(options.includes(current));
      }
      // Out of reach: named by its id until its own read names it.
      const unread = scopeOptions({ selected: { id: 'ws_far', name: 'ws_far' }, workspaces: [], orgAdmin: false, flags });
      assert.deepEqual([unread.current.name, ids(unread.options)], ['ws_far', ['ws_far']]);
    });


    it('finds workspaces by any part of their name, ignoring case and the space around it, never All workspaces', () => {
      const listed = [...workspaces, { id: 'ws_acme_eu', name: 'ACME Europe', status: 'active' as const }];
      const { options } = scopeOptions({ selected: ALL_WORKSPACES, workspaces: listed, orgAdmin: true, flags });
      assert.deepEqual(ids(filterScopeOptions(options, '  acme ')), ['ws_acme', 'ws_acme_eu'], 'in the menu\'s order');
      assert.deepEqual(ids(filterScopeOptions(options, 'base')), [DEFAULT_WORKSPACE_ID], 'the Default workspace by its install name');
      assert.deepEqual(ids(filterScopeOptions(options, '')), [DEFAULT_WORKSPACE_ID, 'ws_acme', 'ws_quiet', 'ws_acme_eu'], 'nothing typed: every workspace');
      assert.deepEqual(ids(filterScopeOptions(options, 'workspaces')), [], 'All workspaces is not a workspace to find');
      assert.deepEqual(ids(filterScopeOptions(options, 'zzz')), []);
    });
  });


  describe('what a page that follows it shows', () => {
    const chosen = { id: 'ws_acme', all: false, settled: true, workspace: null, detailError: '', name: 'Acme' } as const;

    it('waits for the choice and for the chosen workspace\'s own read, and says when the reader works in no workspace', () => {
      assert.deepEqual(scopeState({ ...chosen, id: null, settled: false }), { kind: 'loading' }, 'the choice still to come');
      assert.deepEqual(scopeState({ ...chosen, id: null }), { kind: 'none' });
      assert.deepEqual(scopeState(chosen), { kind: 'loading' }, 'its detail still to come');
    });

    it('chooses once the address, the principal, the features and the reader\'s workspaces are read, and at once for a reader of none', () => {
      const read = { address: true, principal: true, features: true, readsWorkspaces: true, list: true } as const;
      assert.equal(scopeSettled(read), true);
      for (const part of ['address', 'principal', 'features', 'list'] as const) assert.equal(scopeSettled({ ...read, [part]: false }), false, `${part} still to come`);
      // An org Member with no workspace role may read no workspace, so the list is never read: they work in none, rather than waiting for ever.
      const member = recordedMe('member');
      assert.equal(meHolds(member, 'workspaces.read'), false);
      assert.equal(scopeSettled({ ...read, readsWorkspaces: meHolds(member, 'workspaces.read'), list: false }), true);
      assert.deepEqual(scopeState({ ...chosen, id: resolveScope({ query: '', remembered: null, listed: [], orgAdmin: false, locked: null }), settled: true }), { kind: 'none' });
    });



  });
});

describe('All workspaces', () => {
  const budgets = parseBudgetList({
    object: 'list',
    data: [
      { id: 'bud_acme_total', target: { kind: 'workspace', id: 'ws_acme' }, window: 'total', limit: { amount: '200.00' }, progress: { spent: { amount: '12.00' }, state: 'ok' } },
      { id: 'bud_acme_month', target: { kind: 'workspace', id: 'ws_acme' }, window: 'month', limit: { amount: '10.00' }, progress: { spent: { amount: '8.50' }, state: 'warning' } },
      { id: 'bud_quiet_day', target: { kind: 'workspace', id: 'ws_quiet' }, window: 'day', limit: null, progress: { spent: null, state: 'exceeded' } },
      { id: 'bud_org', target: { kind: 'org' }, window: 'month', limit: { amount: '500.00' } },
      { id: 'bud_key', target: { kind: 'key', id: 'ik_acme' }, window: 'month', limit: { amount: '5.00' } },
      { id: 'bud_gone', target: { kind: 'workspace', id: 'ws_archived' }, window: 'month', limit: { amount: '1.00' } },
    ],
  });


  it('says each budget\'s limit in words, and a dash for an amount the reader is not shown', () => {
    const [total, month, hidden] = budgets;
    assert.deepEqual([budgetLimitText(month!), budgetLimitText(total!), budgetLimitText(hidden!)], ['$10.00 a month', '$200.00 a lifetime', '—']);
  });

  it('asks Create key which workspace among the open ones the reader mints keys in, the workspace\'s own or a person\'s own', () => {
    const workspaces = [
      { id: DEFAULT_WORKSPACE_ID, status: 'active' as const },
      { id: 'ws_support', status: 'active' as const },
      { id: 'ws_search', status: 'active' as const },
      { id: 'ws_quiet', status: 'paused' as const },
    ];
    assert.deepEqual(mintableWorkspaces(workspaces, recordedMe('orgAdmin')), [DEFAULT_WORKSPACE_ID, 'ws_support', 'ws_search'], 'never a paused workspace');
    assert.deepEqual(mintableWorkspaces(workspaces, recordedMe('workspaceAdmin')), ['ws_support'], 'the workspace they run');
    assert.deepEqual(mintableWorkspaces(workspaces, recordedMe('developerOfTwo')), ['ws_support', 'ws_search'], 'their own keys in each');
    assert.deepEqual(mintableWorkspaces(workspaces, recordedMe('orgViewer')), [], 'a reader mints nothing');
    assert.deepEqual(mintableWorkspaces(workspaces, null), [], '/me not read');
    const master = parseMe({ object: 'principal', kind: 'master', permissions: [], grants: null });
    assert.deepEqual(mintableWorkspaces(workspaces, master), [DEFAULT_WORKSPACE_ID, 'ws_support', 'ws_search']);
  });
});

describe("a workspace's Settings", () => {
  const binding = { providerId: 'fixture-idp', group: 'fixture-team', role: 'developer' as const };


  it('tells a reader the gateway withholds the groups from whom to ask, an org Admin alone while the organisation keeps them to itself', () => {
    assert.equal(idpBindingsWithheld([binding], true, 'Acme'), null, 'shown to whoever may change them');
    assert.equal(idpBindingsWithheld([], false, 'Acme'), null);
    assert.equal(idpBindingsWithheld(null, true, 'Acme'), 'The organisation binds groups to roles here. Ask an org Admin.');
    assert.equal(idpBindingsWithheld(null, false, 'Acme'), 'Groups in your identity provider can bring people into Acme when they sign in. Ask an org Admin or a workspace admin which ones do.');
  });

  it('keeps a group\'s default budget through an edit, and sends back none of what the gateway marks', () => {
    const shown = parseWorkspace({ id: 'ws_support', name: 'Support', status: 'active', effective: {}, access: {}, modelAccess: EVERY_MODEL, idpBindings: [{ ...binding, budget: { window: 'month', limit: '50.00' }, pushed: false }] });
    const saved = shown.detail!.idpBindings!;
    assert.deepEqual(saved, [{ ...binding, budget: { window: 'month', limit: '50.00' }, pushed: false }]);
    assert.deepEqual(JSON.parse(String(workspacesRequests.idpBindings('ws_support', saved).body)), { bindings: [{ ...binding, budget: { window: 'month', limit: '50.00' } }] });
  });

  it('saves a layer\'s model list with its other limits as they stand, and no list for everything the layers above allow', () => {
    const guardrail = { models: ['fixture/old'], maxKeyLifetimeDays: 30, keyRpmMax: 60, keyBudgetMax: { window: 'month', limit: '25.00' } };
    const rest = { maxKeyLifetimeDays: 30, keyRpmMax: 60, keyBudgetMax: { window: 'month', limit: '25.00' } };
    assert.deepEqual(layerModelsBody('guardrail', guardrail, ['fixture/a', 'fixture/b']), { guardrail: { models: ['fixture/a', 'fixture/b'], ...rest } });
    assert.deepEqual(layerModelsBody('guardrail', guardrail, null), { guardrail: rest });
    assert.deepEqual(layerModelsBody('guardrail', {}, ['fixture/a']), { guardrail: { models: ['fixture/a'] } });
    assert.equal(policyChangeSnapshot(layerModelsBody('guardrail', guardrail, ['fixture/old'])), policyChangeSnapshot({ guardrail }), 'the list put back is no change');
    assert.deepEqual(workspacesRequests.guardrail('ws_acme', layerModelsBody('guardrail', {}, null), {}, true), { url: '/control/v1/workspaces/ws_acme/guardrail?dryRun=true', method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{"guardrail":{}}' });
    // A workspace admin's list is the workspace's own rules, sent with no budget so its keys' default stays as it is.
    assert.deepEqual(workspacesRequests.rules('ws_acme', layerModelsBody('rules', { keyRpmMax: 60 }, ['fixture/a']), {}, true), { url: '/control/v1/workspaces/ws_acme/rules?dryRun=true', method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{"rules":{"models":["fixture/a"],"keyRpmMax":60}}' });
  });

  it('offers a workspace\'s own list only the models the layers above it allow, or every model when none lists any', () => {
    // The gateway says what the organisation and the guardrail allow, whatever the workspace's own list holds.
    const said = (modelsAboveRules: readonly string[] | 'all') => ({ modelsAboveRules, guardrail: {}, effective: parseEffectivePolicy({ models: { value: ['fixture/a'], source: 'rules' } }) });
    assert.deepEqual(modelsAboveRules(said(['fixture/a', 'fixture/b'])), ['fixture/a', 'fixture/b'], 'the list in force is the workspace\'s own, and still chooses from both');
    assert.equal(modelsAboveRules(said('all')), null);
    // A gateway that does not say: the effective policy, and the guardrail's list once the workspace's own is in force.
    const effective = (guardrail: { readonly models?: readonly string[] }, models: unknown) => ({ modelsAboveRules: null, guardrail, effective: parseEffectivePolicy({ models }) });
    assert.deepEqual(modelsAboveRules(effective({ models: ['fixture/a', 'fixture/b'] }, { value: ['fixture/a'], source: 'guardrail' })), ['fixture/a'], 'what the organisation and its guardrail both allow');
    assert.deepEqual(modelsAboveRules(effective({}, { value: ['fixture/a', 'fixture/b'], source: 'org' })), ['fixture/a', 'fixture/b']);
    assert.deepEqual(modelsAboveRules(effective({ models: ['fixture/a', 'fixture/b'] }, { value: ['fixture/a'], source: 'rules' })), ['fixture/a', 'fixture/b']);
    assert.equal(modelsAboveRules(effective({}, { value: ['fixture/a'], source: 'rules' })), null);
    assert.equal(modelsAboveRules(effective({}, { value: 'all', source: null })), null);
  });

  it('chooses from the catalogue\'s models and any the list names that the catalogue no longer has, and refuses an empty list', () => {
    assert.deepEqual(modelAccessChoices(['fixture/a', 'fixture/b'], ['fixture/b', 'fixture/gone']), ['fixture/a', 'fixture/b', 'fixture/gone']);
    assert.deepEqual(modelAccessChoices(['fixture/a'], null), ['fixture/a']);
    assert.equal(modelListProblem(null), null);
    assert.equal(modelListProblem(['fixture/a']), null);
    assert.equal(modelListProblem([]), 'Choose at least one model, or allow everything the organization connects.');
    assert.equal(modelListProblem([], 'every model the organization allows here'), 'Choose at least one model, or allow every model the organization allows here.');
  });
});

describe('what the reader may do in a workspace', () => {
  const team = workspaceDisclosure(parseWorkspaceFlags(TEAM_FLAGS), 'team');
  const scoped = workspaceDisclosure(parseWorkspaceFlags({ stage: 'scoped' }), 'team');
  const access = (reader: string) => recordedWorkspace(reader).detail!.access;
  // What the reader holds in the workspace on screen: a scoped admin key read there, or nothing.

  it('meters a budgeted workspace with the budget meter only for a reader of its own spend, never a developer, who reads their own keys\'', () => {
    assert.equal(showsWorkspaceBudgetMeter(access('viewerWhoAdministersAnother')), true, 'a viewer');
    assert.equal(showsWorkspaceBudgetMeter(access('workspaceAdmin')), true, 'an admin');
    assert.equal(showsWorkspaceBudgetMeter(access('developer')), false, 'a developer: the budget meter would read the workspace\'s spend');
    assert.equal(showsWorkspaceBudgetMeter(undefined), false, 'a workspace not yet read');
  });

  it('offers Create key to whoever mints a key there, the workspace\'s or their own, never to a viewer, whatever they hold elsewhere', () => {
    assert.equal(mintsKeysIn(recordedWorkspace('workspaceAdmin'), 'user'), true);
    assert.equal(mintsKeysIn(recordedWorkspace('developer'), 'user'), true, 'a developer mints their own');
    assert.equal(mintsKeysIn(recordedWorkspace('developerWhoAdministersAnother'), 'user'), true);
    assert.equal(mintsKeysIn(recordedWorkspace('viewerWhoAdministersAnother'), 'user'), false, 'a viewer, whatever they administer elsewhere');
    assert.equal(mintsKeysIn(recordedWorkspace('orgViewer'), 'user'), false);
    assert.equal(mintsKeysIn(recordedWorkspace('masterKey'), 'master'), true);
    // A key of one's own is a person's: an admin key mints only the workspace's.
    assert.equal(mintsKeysIn(recordedWorkspace('developer'), 'management_key'), false);
    assert.equal(mintsKeysIn(recordedWorkspace('workspaceAdmin', 'paused'), 'user'), false, 'a paused workspace takes no new key');
    assert.equal(mintsKeysIn({ status: 'active', detail: null }, 'user'), false, 'a workspace not yet read');
  });

  it('takes Create key away from a developer made a viewer once the workspace is read under their new grants, and offers it from no read before', () => {
    const url = workspacesRequests.get('ws_search').url;
    const asDeveloper = capabilityReadKey(url, grantsDigest(recordedMe('developer')));
    const asViewer = capabilityReadKey(url, grantsDigest(recordedMe('developerMadeViewer')));
    const before = { value: recordedWorkspace('developer'), valueKey: asDeveloper, failed: false };
    assert.equal(mintsKeysIn(capabilityValue(before, asDeveloper)!, 'user'), true);
    // Their page reads who they are again: the workspace read as a developer is not theirs to act on now.
    assert.equal(capabilityValue(before, asViewer), null);
    assert.equal(mintsKeysIn(capabilityValue({ value: recordedWorkspace('developerMadeViewer'), valueKey: asViewer, failed: false }, asViewer)!, 'user'), false);
    assert.equal(readsWholeWorkspace(scoped, access('developerMadeViewer')), true, 'as a viewer, every key there');
  });

  it('offers Invite in a workspace only to whoever may invite into it, and never into an archived one', () => {
    assert.equal(invitesInto(recordedWorkspace('workspaceAdmin')), true);
    assert.equal(invitesInto(recordedWorkspace('owner')), true);
    assert.equal(invitesInto(recordedWorkspace('viewerWhoAdministersAnother')), false, 'an admin of another workspace who views this one');
    assert.equal(invitesInto(recordedWorkspace('developerWhoAdministersAnother')), false, 'an admin of another workspace who develops in this one');
    assert.equal(invitesInto(recordedWorkspace('orgViewer')), false);
    assert.equal(invitesInto(recordedWorkspace('owner', 'archived')), false);
    assert.equal(invitesInto(recordedWorkspace('owner', 'paused')), true, 'a paused workspace still takes people');
    assert.equal(invitesInto({ status: 'active', detail: null }), false, 'a workspace not yet read');
  });

  it('lists a viewer the workspace\'s keys, and a developer only their own', () => {
    assert.equal(readsWholeWorkspace(scoped, access('viewerWhoAdministersAnother')), true, 'a viewer');
    assert.equal(readsWholeWorkspace(scoped, access('developer')), false, 'a developer');
    assert.equal(readsWholeWorkspace(scoped, access('workspaceAdmin')), true, 'a workspace admin');
    assert.equal(readsWholeWorkspace(team, access('orgViewer')), true, 'anyone who reads the organisation');
    assert.equal(readsWholeWorkspace(scoped, NO_WORKSPACE_ACCESS), false, 'a gateway that says nothing');
  });

  it('compares a policy change by what it says, not the order it was put together in', () => {
    assert.equal(
      policyChangeSnapshot({ policy: { models: ['openai/gpt-5-mini', 'anthropic/claude-sonnet-4-5'], maxKeyLifetimeDays: 90 }, budget: null }),
      policyChangeSnapshot({ budget: null, policy: { maxKeyLifetimeDays: 90, models: ['anthropic/claude-sonnet-4-5', 'openai/gpt-5-mini'] } }),
    );
    assert.notEqual(policyChangeSnapshot({ policy: { models: ['openai/gpt-5-mini'] } }), policyChangeSnapshot({ policy: { models: ['openai/gpt-5-mini', 'anthropic/claude-sonnet-4-5'] } }));
    assert.notEqual(policyChangeSnapshot({ policy: {}, lockIdpBindings: false }), policyChangeSnapshot({ policy: {}, lockIdpBindings: true }));
  });

});

describe('model availability', () => {
  const reply = {
    object: 'workspace_availability',
    workspaceId: 'ws_acme',
    workspaceStatus: 'active',
    modelAccess: { mode: 'listed', listed: ['fixture/cheap'], source: 'guardrail' },
    models: [
      { id: 'fixture/cheap', kind: 'group', providers: ['fixture-provider'], status: 'available', restricted: false, providersOff: [] },
      { id: 'fixture/big', kind: 'group', providers: ['fixture-provider'], status: 'restricted', restricted: true, providersOff: [] },
      { id: 'fixture/other', kind: 'group', providers: [], status: 'not_listed', restricted: false, providersOff: [] },
      { id: 'fixture/keyless', kind: 'group', providers: ['fixture-other'], status: 'needs_provider_key', restricted: false, providersOff: [] },
      { id: 'fixture/router', kind: 'model-group', providers: ['fixture-provider', 'fixture-off'], status: 'available', restricted: false, providersOff: ['fixture-off'] },
    ],
    providers: [
      { id: 'fixture-provider', displayName: 'Fixture Provider', status: 'connected', models: 3, callableModels: 2 },
      { id: 'fixture-other', displayName: 'Fixture Other', status: 'not_configured', models: 1, callableModels: 0 },
      { id: 'fixture-off', displayName: 'Fixture Off', status: 'off', models: 1, callableModels: 0 },
    ],
  };
  type ReplyModel = (typeof reply.models)[number];
  const model = (id: string, status: string, providersOff: readonly string[] = [], restricted = status === 'restricted'): ReplyModel => ({ id, kind: 'group', providers: ['fixture-provider', ...providersOff], status, restricted, providersOff: [...providersOff] });
  const withModels = (models: readonly ReplyModel[]) => parseWorkspaceAvailability({ ...reply, models });



  it('refuses a status, a list or a count it does not know, rather than reading it as another', () => {
    const refused = /workspace availability response shape/;
    assert.throws(() => withModels([model('fixture/new', 'galaxy')]), refused, 'an unknown model status is not "needs a provider key"');
    assert.throws(() => parseWorkspaceAvailability({ ...reply, providers: [{ ...reply.providers[0], status: 'galaxy' }] }), refused);
    assert.throws(() => parseWorkspaceAvailability({ ...reply, providers: [{ ...reply.providers[0], models: -1 }] }), refused);
    assert.throws(() => parseWorkspaceAvailability({ ...reply, providers: [{ ...reply.providers[0], callableModels: undefined }] }), refused);
    assert.throws(() => parseWorkspaceAvailability({ ...reply, workspaceStatus: 'sleeping' }), refused);
    assert.throws(() => parseWorkspaceAvailability({ ...reply, providers: undefined }), refused);
    const withoutOff = Object.fromEntries(Object.entries(reply.models[0]!).filter(([field]) => field !== 'providersOff'));
    assert.throws(() => parseWorkspaceAvailability({ ...reply, models: [withoutOff] }), refused);
    assert.throws(() => parseWorkspaceAvailability({ ...reply, models: [{ ...reply.models[0]!, restricted: 'no' }] }), refused);
    assert.throws(() => parseWorkspaceAvailability({ ...reply, modelAccess: {} }), refused);
    assert.throws(() => parseWorkspaceAvailability({ ...reply, modelAccess: { mode: 'listed', listed: null, source: 'guardrail' } }), refused);
  });


  it('says how many connected models a workspace cannot call, and why, never a key it would need', () => {
    const summary = availabilitySummary(parseWorkspaceAvailability(reply), 'Acme');
    assert.equal(summary.hidden, 2);
    assert.deepEqual([summary.restricted, summary.providerOff], [['fixture/big'], []]);
    assert.equal(summary.text, '2 connected models are not available in Acme: restricted to other workspaces, or not on its list.');
    const none = withModels([reply.models[0]!, reply.models[3]!]);
    assert.equal(availabilitySummary(none, 'Acme').text, null);
    assert.equal(availabilitySummary(withModels([model('fixture/big', 'restricted')]), 'Acme').text, '1 connected model is not available in Acme: the organization restricts it to other workspaces.');
    assert.equal(availabilitySummary(withModels([model('fixture/other', 'not_listed'), model('fixture/more', 'not_listed')]), 'Acme').text, '2 connected models are not available in Acme: it allows only the models it lists.');
  });

  it('counts the models whose every provider is off apart, in the singular and the plural', () => {
    const one = availabilitySummary(withModels([model('fixture/solo', 'provider_off', ['fixture-off'])]), 'Acme');
    assert.deepEqual([one.hidden, one.restricted, one.providerOff], [1, [], ['fixture/solo']]);
    assert.equal(one.text, '1 connected model is not available in Acme: the provider that serves it is turned off there.');
    assert.equal(availabilitySummary(withModels([model('fixture/pair', 'provider_off', ['fixture-off', 'fixture-off-too'])]), 'Acme').text, '1 connected model is not available in Acme: the providers that serve it are turned off there.');
    const two = availabilitySummary(withModels([model('fixture/a', 'provider_off', ['fixture-off']), model('fixture/b', 'provider_off', ['fixture-off'])]), 'Acme');
    assert.equal(two.text, '2 connected models are not available in Acme: the providers that serve them are turned off there.');
    const every = availabilitySummary(withModels([model('fixture/a', 'restricted'), model('fixture/b', 'not_listed'), model('fixture/c', 'provider_off', ['fixture-off'])]), 'Acme');
    assert.equal(every.hidden, 3);
    assert.equal(every.text, '3 connected models are not available in Acme: restricted to other workspaces, not on its list, or served only by providers turned off there.');
  });




  it('restricts a model or a provider by its id in the body, since an id may hold a slash', () => {
    const spec = workspacesRequests.putModelAccess('fixture/fast', ['ws_a'], { acknowledge: 'sha256:abc' }, true);
    assert.equal(spec.method, 'PUT');
    assert.equal(spec.url, '/control/v1/policy/model-access?dryRun=true');
    assert.deepEqual(JSON.parse(String(spec.body)), { modelId: 'fixture/fast', workspaces: ['ws_a'], acknowledge: 'sha256:abc' });
    assert.deepEqual(JSON.parse(String(workspacesRequests.putModelAccess('fixture/fast', 'all').body)), { modelId: 'fixture/fast', workspaces: 'all' });
    assert.equal(workspacesRequests.availability('ws_a').url, '/control/v1/workspaces/ws_a/availability');
    assert.deepEqual([workspacesRequests.providerAccess().method, workspacesRequests.providerAccess().url], ['GET', '/control/v1/policy/provider-access']);
    const provider = workspacesRequests.putProviderAccess('fixture-off', ['ws_a'], { acknowledge: 'sha256:abc' }, true);
    assert.deepEqual([provider.method, provider.url], ['PUT', '/control/v1/policy/provider-access?dryRun=true']);
    assert.deepEqual(JSON.parse(String(provider.body)), { providerId: 'fixture-off', workspaces: ['ws_a'], acknowledge: 'sha256:abc' });
    const everywhere = workspacesRequests.putProviderAccess('fixture-off', 'all');
    assert.deepEqual([everywhere.url, JSON.parse(String(everywhere.body))], ['/control/v1/policy/provider-access', { providerId: 'fixture-off', workspaces: 'all' }]);
  });

});

describe('a workspace\'s model access in the Workspaces table', () => {
  const cell = (access: Partial<{ mode: 'all' | 'listed'; listed: number | null; restricted: number; providersOff: number }>) => workspaceModelAccessCell({ ...EVERY_MODEL, ...access });

  it('reads Every model, All but N, or Only listed (N), with what it keeps away in full', () => {
    assert.deepEqual(cell({}), { text: 'Every model', detail: null, sort: 0 });
    assert.deepEqual(cell({ restricted: 3 }).text, 'All but 3');
    assert.equal(cell({ restricted: 1 }).detail, '1 model restricted to other workspaces.');
    assert.equal(cell({ mode: 'listed', listed: 2 }).text, 'Only listed (2)');
    assert.equal(cell({ mode: 'listed', listed: 2, restricted: 1 }).detail, 'Its list names 2 models; new models stay off until they are listed. 1 model restricted to other workspaces.');
  });



  it('reads it from every workspace row, and refuses a row without one rather than call it Every model', () => {
    const row = { id: 'ws_fixture', name: 'Fixture' };
    assert.deepEqual(parseWorkspace({ ...row, modelAccess: { mode: 'listed', listed: 2, restricted: 0, providersOff: 1 } }).modelAccess, { mode: 'listed', listed: 2, restricted: 0, providersOff: 1 });
    assert.deepEqual(parseWorkspace({ ...row, modelAccess: EVERY_MODEL }).modelAccess, EVERY_MODEL);
    for (const modelAccess of [undefined, {}, { ...EVERY_MODEL, mode: 'galaxy' }, { ...EVERY_MODEL, listed: 3 }, { mode: 'listed', listed: null, restricted: 0, providersOff: 0 }, { ...EVERY_MODEL, restricted: -1 }, { ...EVERY_MODEL, providersOff: 1.5 }, { mode: 'all', listed: null, restricted: 0 }]) {
      assert.throws(() => parseWorkspace({ ...row, modelAccess }), /workspace model access response shape/, JSON.stringify(modelAccess));
    }
  });
});

describe('workspace replies', () => {




  it('reads a list: summaries without policy, no spend where the reader may not see it, and no purpose it does not know', () => {
    const [atlas, ops] = parseWorkspaceList({ object: 'list', data: [{ id: 'ws_atlas', name: 'Atlas', purpose: 'galaxy', spend: { spent: '9.20', calls: 12, limit: null, percent: null }, modelAccess: EVERY_MODEL }, { id: 'ws_ops', name: 'Ops', purpose: 'team', modelAccess: EVERY_MODEL }] });
    assert.deepEqual([atlas?.purpose, atlas?.spend, atlas?.detail], [null, { spent: '9.20', calls: 12, limit: null, percent: null }, null]);
    assert.deepEqual([ops?.purpose, ops?.spend], ['team', null]);
    assert.throws(() => parseWorkspace({ name: 'no id' }), /workspace response shape/);
  });



  it('says beside each field of a layer\'s form what a layer above holds it to, and nothing where the form\'s own layer or nothing does', () => {
    const team = workspaceWords(workspaceDisclosure(parseWorkspaceFlags(TEAM_FLAGS), 'team'));
    const effective = parseEffectivePolicy({
      models: { value: ['fixture/a'], source: 'guardrail' },
      maxKeyLifetimeDays: { value: 30, source: 'guardrail' },
      keyRpmMax: { value: 60, source: 'rules' },
      keyBudgetMax: [
        { value: { window: 'month', limit: '40.00' }, source: 'org' },
        { value: { window: 'week', limit: '5.00' }, source: 'rules' },
      ],
    });
    // The workspace's own policies hear of the organisation's layer and its guardrail; its own rate is in its box.
    assert.deepEqual(inForceAbove(effective, team, 'Acme', 'rules'), {
      maxKeyLifetimeDays: [{ value: '30 days', source: 'Organization, for Acme' }],
      keyBudgetMax: [{ value: '$40.00 a month', source: 'Organization' }],
    });
    // A solo owner's one card sets the guardrail, under the limits every key is held to, in their words.
    const solo = workspaceWords(workspaceDisclosure(parseWorkspaceFlags(MULTI_FLAGS), 'solo'));
    assert.deepEqual(inForceAbove(effective, solo, 'Default', 'guardrail'), {
      keyBudgetMax: [{ value: '$40.00 a month', source: 'All keys' }],
    });
    assert.deepEqual(inForceAbove(parseEffectivePolicy({}), team, 'Acme', 'rules'), {}, 'nothing above, nothing said');
    // With no card for the rules below it, a solo owner's card hears of them too; a field the form leaves out hears of its own layer as well.
    const rate = parseEffectivePolicy({ keyRpmMax: { value: 10, source: 'rules' }, keyBudgetMax: [{ value: { window: 'week', limit: '5.00' }, source: 'guardrail' }] });
    assert.deepEqual(inForceAbove(rate, solo, 'Default', 'guardrail', 'others'), { keyRpmMax: [{ value: '10 a minute', source: 'Default rules' }] });
    assert.deepEqual(inForceAbove(rate, solo, 'Default', 'guardrail', 'all').keyBudgetMax, [{ value: '$5.00 a week', source: 'Workspace limit' }]);
    assert.deepEqual(inForceAbove(rate, team, 'Acme', 'rules', 'all').keyRpmMax, [{ value: '10 a minute', source: 'Acme policies' }]);
  });

  it('says under a workspace\'s keys\' default the organisation\'s, while the workspace sets none of its own', () => {
    const team = workspaceWords(workspaceDisclosure(parseWorkspaceFlags(TEAM_FLAGS), 'team'));
    const org = { window: 'month', limit: '20.00' };
    assert.deepEqual(keyDefaultAbove({ keyBudgetDefault: null, orgKeyBudgetDefault: org }, team, 'Acme'), { value: '$20.00 a month', source: 'Organization' });
    assert.equal(keyDefaultAbove({ keyBudgetDefault: { window: 'month', limit: '5.00' }, orgKeyBudgetDefault: org }, team, 'Acme'), null, 'the workspace\'s own replaces it');
    assert.equal(keyDefaultAbove({ keyBudgetDefault: null, orgKeyBudgetDefault: null }, team, 'Acme'), null);
  });


  it('says whether a workspace\'s guardrail holds a limit besides models, since its Settings does not edit them', () => {
    assert.equal(guardrailHoldsLimits({}), false);
    assert.equal(guardrailHoldsLimits({ models: ['model-a'] }), false, 'models have Model access');
    for (const layer of [{ maxKeyLifetimeDays: 7 }, { keyRpmMax: 600 }, { keyBudgetMax: { window: 'week', limit: '25.00' } }]) assert.equal(guardrailHoldsLimits(layer), true, JSON.stringify(layer));
  });

});

describe('the review dialog', () => {
  const review: AccessReviewView = parseAccessReview(REVIEW_JSON);
  const team = { limits: 'policy' };


  it('checks a change again when its review moved before it committed: a stale digest, or a change sent without one that now reduces access', () => {
    assert.equal(rechecksReview('review_stale'), true);
    assert.equal(rechecksReview('review_required'), true, 'a change applied without a dialog shows the review it now needs');
    assert.equal(rechecksReview('permission_denied'), false);
    assert.equal(rechecksReview(null), false);
  });

  it('says what changes, which keys lose access, what goes down and what no longer fits', () => {
    const sections = reviewSections(review, team);
    assert.deepEqual(sections.changes.map((line) => line.text), ['+ acme · guardrail · models: gpt-5-mini', '+ acme · budget: $10.00 a month']);
    assert.deepEqual(sections.losing.map((line) => line.text), ['acme-prod loses claude-sonnet']);
    assert.deepEqual(sections.lowered.map((line) => line.text), ['acme-ci: 600 → 60 requests a minute', 'acme · budget: $20.00 a month → $10.00 a month']);
    assert.deepEqual(sections.nonCompliant.map((line) => line.text), ['forever lives longer than allowed (new) · shortened to 2026-10-06']);
    assert.deepEqual(sections.warnings.map((line) => line.text), ['Group bound to a role team-acme → developer: acme · idp bindings']);
    assert.equal(sections.removesAccess, true);
    assert.equal(sections.shortDigest, 'sha256:9f2c9f2c…');
  });

  it('lists what an archive takes away: the people in it, its admin keys and the invites into it, an invitee\'s address only when the server shows it', () => {
    const archive = reviewSections(parseAccessReview({
      ...REVIEW_JSON,
      kind: 'workspace.archive',
      changes: [],
      keysLosingModels: [],
      limitsLowered: [],
      budgetsLowered: [],
      details: {
        peopleLosingAccess: [{ userId: 'usr_T', name: 'Tariq' }],
        adminKeysRevoked: [{ keyId: 'K7', name: 'lab-deploy' }],
        invitesRevoked: [{ inviteId: 'inv_A', targetLabel: 'Admin of Lab', email: 'sam@example.test' }, { inviteId: 'inv_B', targetLabel: 'Developer of Lab', email: null }],
      },
    }), team);
    assert.deepEqual(archive.losing.map((line) => line.text), [
      'Tariq loses access to this workspace',
      'Admin key lab-deploy is revoked',
      'The invite for sam@example.test to join as Admin of Lab is revoked',
      'The invite to join as Developer of Lab is revoked',
    ]);
    assert.equal(archive.removesAccess, true);
  });



  it('says where a change turns a provider off, the models that go with it and those that move, and the keys that lose one', () => {
    const quiet = { changes: [], keysLosingModels: [], limitsLowered: [], budgetsLowered: [], nonCompliant: [], newlyNonCompliant: [], remediationEffects: [], widening: [] };
    const turnedOff = parseAccessReview({
      ...REVIEW_JSON,
      ...quiet,
      kind: 'policy.provider_access',
      target: 'fixture-off',
      providersNarrowed: [
        { path: 'providerAccess.fixture-off', providerId: 'fixture-off', workspace: 'acme', unreachable: ['fixture/solo'], rerouted: ['fixture/a', 'fixture/b'] },
        { path: 'providerAccess.fixture-off', providerId: 'fixture-off', workspace: 'ops', unreachable: ['fixture/a', 'fixture/b'], rerouted: ['fixture/c'] },
        { path: 'providerAccess.fixture-off', providerId: 'fixture-off', workspace: 'lab', unreachable: [], rerouted: [] },
      ],
      keysLosingModels: [
        { keyId: 'K5', name: 'acme-bot', workspaceId: 'ws_acme', before: 'all', after: 'all', providerOff: ['fixture/solo'] },
        { keyId: 'K6', name: 'ops-ci', workspaceId: 'ws_ops', before: 'all', after: 'all', restricted: ['fixture/big'], providerOff: ['fixture/a', 'fixture/b'] },
      ],
    });
    assert.deepEqual(turnedOff.providersNarrowed[0], { path: 'providerAccess.fixture-off', providerId: 'fixture-off', workspace: 'acme', unreachable: ['fixture/solo'], rerouted: ['fixture/a', 'fixture/b'] });
    const sections = reviewSections(turnedOff, team);
    assert.deepEqual(sections.providers.map((line) => line.text), [
      'fixture-off off in acme: fixture/solo is no longer available there; fixture/a, fixture/b move to other providers',
      'fixture-off off in ops: fixture/a, fixture/b are no longer available there; fixture/c moves to other providers',
      'fixture-off off in lab',
    ]);
    assert.deepEqual(sections.losing.map((line) => line.text), ['acme-bot loses fixture/solo (its providers turned off)', 'ops-ci loses fixture/big; fixture/a, fixture/b (their providers turned off)']);
    assert.equal(sections.removesAccess, true);
    const moved = reviewSections(parseAccessReview({ ...REVIEW_JSON, ...quiet, providersNarrowed: [turnedOff.providersNarrowed[2]] }), team);
    assert.deepEqual([moved.losing, moved.lowered], [[], []]);
    assert.equal(moved.removesAccess, true, 'a provider turned off narrows access even where other providers serve all it did');
    assert.deepEqual(reviewSections(review, team).providers, [], 'a change to anything else turns no provider off');
  });



});

describe('keys in a workspace', () => {
  const form: WorkspaceKeyForm = {
    name: ' acme-app ',
    description: '',
    workspaceId: 'ws_acme',
    owner: 'workspace',
    userId: 'usr_fatima',
    templateId: TEMPLATE_IDS.contractor,
    allowedModels: null,
    expiry: { expiresIn: '30d' },
    rpm: null,
    heldBy: 'Frank (frank@contractor.test)',
  };


  it('previews only a preset window, and reads the clamps it would make', () => {
    assert.deepEqual(keyPreviewBody(form), { templateId: TEMPLATE_IDS.contractor, owner: 'workspace', allowedModels: null, expiresIn: '30d' });
    assert.equal(keyPreviewBody({ ...form, expiry: { expiresAt: '2026-12-01T00:00:00.000Z' } }), null);
    const preview = parseKeyPreview({
      object: 'key_preview',
      allowed: true,
      effective: {},
      adjustments: [
        { field: 'expiresAt', from: null, to: '2026-12-28T12:00:00.000Z', reason: 'keys in Acme live at most 90 days' },
        { field: 'limits.rpm', from: 1000, to: 600, reason: '' },
      ],
      draft: { owner: { kind: 'service', workspaceId: 'ws_acme' } },
    });
    assert.equal(adjustmentsBanner(preview.adjustments, 'Acme'), 'Adjusted to fit Acme: expiry never → 2026-12-28 · requests a minute 1000 → 600');
    assert.equal(adjustmentsBanner([], 'Acme'), null);
    assert.deepEqual(parseKeyPreview({ allowed: false, refusal: { code: 'holder_cannot_hold_keys', message: 'ask an admin' } }).refusal, { code: 'holder_cannot_hold_keys', message: 'ask an admin' });
  });



  it('says why a key cannot be checked, or is refused, before it says how it was adjusted', () => {
    const adjusted = parseKeyPreview({ allowed: true, effective: {}, adjustments: [{ field: 'expiresAt', from: null, to: '2026-12-28T12:00:00.000Z', reason: '' }] });
    const fits = parseKeyPreview({ allowed: true, effective: {}, adjustments: [] });
    const refused = parseKeyPreview({ allowed: false, refusal: { code: 'holder_cannot_hold_keys', message: 'this person holds no role that lets them use keys in Acme' } });
    // A failure wins even beside an older preview that allowed the key: its clamps are unseen now.
    assert.deepEqual(keyPreviewNotice(fits, 'HTTP 503', 'Acme', 'policy'), { tone: 'err', text: "Could not check this key against Acme's policy: HTTP 503" });
    assert.deepEqual(keyPreviewNotice(null, 'HTTP 403', 'Default', 'limits'), { tone: 'err', text: "Could not check this key against Default's limits: HTTP 403" });
    assert.deepEqual(keyPreviewNotice(refused, null, 'Acme', 'policy'), { tone: 'err', text: 'this person holds no role that lets them use keys in Acme' });
    assert.deepEqual(keyPreviewNotice(adjusted, null, 'Acme', 'policy'), { tone: 'warn', text: adjustmentsBanner(adjusted.adjustments, 'Acme') });
    assert.equal(keyPreviewNotice(fits, null, 'Acme', 'policy'), null);
    assert.equal(keyPreviewNotice(null, null, 'Acme', 'policy'), null);
  });

  it('shapes the shared first key as the workspace\'s preview would mint it, and says a refusal up front', () => {
    const preview = parseKeyPreview({ object: 'key_preview', allowed: true, effective: {}, adjustments: [], draft: { owner: { kind: 'personal', userId: 'usr_c', workspaceId: 'ws_acme' }, allowedModels: ['fast'], expiresAt: '2026-10-06T12:00:00.000Z' } });
    assert.deepEqual(firstKeyShapeFromPreview(preview), { models: ['fast'], latestExpiresAt: '2026-10-06T12:00:00.000Z' });
    assert.deepEqual(firstKeyShapeFromPreview(parseKeyPreview({ allowed: true, effective: {}, draft: { allowedModels: null, expiresAt: null } })), { models: null, latestExpiresAt: null });
    assert.throws(() => firstKeyShapeFromPreview(parseKeyPreview({ allowed: false, refusal: { code: 'holder_cannot_hold_keys', message: 'this person holds no role that lets them use keys in Acme' } })), /holds no role/);
  });




  const [codingAgent, productionService, contractor] = SEEDED_TEMPLATES as [(typeof SEEDED_TEMPLATES)[number], (typeof SEEDED_TEMPLATES)[number], (typeof SEEDED_TEMPLATES)[number]];

  it('says what a template\'s keys are given: its budget, and its lifetime', () => {
    assert.equal(templateBudgetText({ window: 'month', limit: '50.00' }), '$50.00 a month');
    assert.equal(templateBudgetText({ window: 'total', limit: '50.00' }), '$50.00 in total');
    assert.equal(templateBudgetText(null), null);
    // The expiry its preview gives, and none said before that is read.
    assert.equal(firstKeyTermsText(codingAgent, { expiresAt: '2027-01-06T09:30:00.000Z' }), 'All permitted models, expires Jan 6, 2027 UTC, and the Coding agent budget of $500.00 a month');
    assert.equal(firstKeyTermsText(codingAgent, undefined), 'All permitted models and the Coding agent budget of $500.00 a month');
    assert.equal(firstKeyTermsText(productionService, { expiresIn: '30d' }), 'All permitted models, expires in 30 days');
    assert.equal(firstKeyTermsText(undefined, { expiresIn: '30d' }), 'All permitted models, expires in 30 days');
    assert.deepEqual(soloVocabularyViolations(firstKeyTermsText(codingAgent, { expiresIn: '30d' })), []);
    // Someone who cannot set budgets is told the mint applies it and who may change it.
    assert.equal(templateBudgetLine(contractor), 'Budget: $500.00 in total, from the Contractor template. Requests stop there; only an organization admin can change it.');
    assert.equal(templateBudgetLine(productionService), null);
    assert.equal(templateBudgetLine(null), null);
  });

  it('says why a template cannot be started from, and offers the master key an account when that is the way forward', () => {
    const reader = { principal: 'user', breakGlass: false, mintsWorkspaceKeys: true, place: 'Search' } as const;
    for (const template of [codingAgent, productionService, contractor]) assert.equal(templateUnavailable(template, reader), null, template.name);
    // A person's own key needs a person: the master key and an admin key are not one.
    assert.deepEqual(templateUnavailable(codingAgent, { ...reader, principal: 'master' }), { reason: 'Needs your own account: the master key isn’t a person.', createAccount: true });
    assert.deepEqual(templateUnavailable(codingAgent, { ...reader, principal: 'master', breakGlass: true }), { reason: 'Needs your own account: sign in with it instead of the master key.', createAccount: false }, 'once accounts exist, the master key is for recovery');
    assert.deepEqual(templateUnavailable(codingAgent, { ...reader, principal: 'management_key' }), { reason: 'Needs a person: an admin key can’t hold a key of its own.', createAccount: false });
    assert.equal(templateUnavailable(productionService, { ...reader, principal: 'master' }), null, 'the master key makes workspace keys');
    // Someone who makes only keys of their own here is told who makes the workspace's.
    const developer = { ...reader, mintsWorkspaceKeys: false };
    assert.equal(templateUnavailable(codingAgent, developer), null);
    for (const template of [productionService, contractor]) assert.deepEqual(templateUnavailable(template, developer), { reason: 'Only an admin of Search makes workspace keys.', createAccount: false }, template.name);
  });

  it('writes nothing after the mint for the template\'s own budget, and changes or sets only one asked for', () => {
    // Empty, or the template's amount as typed any way, is the budget the mint already gave the key.
    for (const typed of ['', '  ', '500', '$500', '500.00']) assert.deepEqual(keyBudgetFollowUp(codingAgent, typed), { kind: 'none' }, typed);
    assert.deepEqual(keyBudgetFollowUp(codingAgent, '75'), { kind: 'change', window: 'month', limit: '75.00' });
    assert.deepEqual(keyBudgetFollowUp(contractor, '20'), { kind: 'change', window: 'total', limit: '20.00' });
    // Without a template budget, an amount is the key's own, a month at a time; nothing typed is none.
    assert.deepEqual(keyBudgetFollowUp(productionService, '100'), { kind: 'create', window: 'month', limit: '100.00' });
    assert.deepEqual(keyBudgetFollowUp(null, '10.5'), { kind: 'create', window: 'month', limit: '10.50' });
    assert.deepEqual(keyBudgetFollowUp(null, ''), { kind: 'none' });
    assert.equal(keyBudgetFollowUp(codingAgent, 'fifty'), null, 'not an amount: the drawer holds Create');
    assert.equal(keyBudgetFollowUp(null, '0'), null);
  });

  it('changes the budget the template gave the key, found in its budget list, and sets one where there is none', () => {
    const KEY = '01J9ZX0000000000000000KEY1';
    const budgets = {
      object: 'list',
      data: [
        { object: 'budget', id: 'bud_other', target: { kind: 'key', id: 'K_OTHER' }, window: 'month' },
        { object: 'budget', id: 'bud_week', target: { kind: 'key', id: KEY }, window: 'week' },
        { object: 'budget', id: 'bud_template', target: { kind: 'key', id: KEY }, window: 'month', limit: { amount: '50.00', currency: 'USD' } },
      ],
    };
    assert.equal(keyBudgetId(budgets, KEY, 'month'), 'bud_template');
    assert.equal(keyBudgetId(budgets, KEY, 'total'), null);
    assert.equal(keyBudgetId(null, KEY, 'month'), null);
    assert.deepEqual(keyBudgetWrite({ kind: 'change', window: 'month', limit: '75.00' }, KEY, budgets), controlRequests.updateBudget('bud_template', '75.00'));
    // A key the template's budget never reached is given the one asked for.
    assert.deepEqual(keyBudgetWrite({ kind: 'change', window: 'total', limit: '20.00' }, KEY, budgets), controlRequests.createBudget({ kind: 'key', id: KEY }, 'total', '20.00'));
    assert.deepEqual(keyBudgetWrite({ kind: 'create', window: 'month', limit: '100.00' }, KEY, null), controlRequests.createBudget({ kind: 'key', id: KEY }, 'month', '100.00'));
    assert.equal(controlRequests.budgets({ kind: 'key', id: KEY }).url, `/control/v1/budgets?targetKind=key&targetId=${KEY}`);
  });

  it('says a key whose budget write failed was created with what its template gave it', () => {
    assert.equal(
      keyBudgetNote('acme coding agent', codingAgent, { kind: 'change', window: 'month', limit: '75.00' }, 'HTTP 503'),
      "acme coding agent was created with the Coding agent template's $500.00 a month budget; the $75.00 a month budget was not applied: HTTP 503",
    );
    assert.equal(keyBudgetNote('acme app', productionService, { kind: 'create', window: 'month', limit: '100.00' }, 'denied'), 'acme app was created with no budget; the $100.00 a month budget was not applied: denied');
    assert.equal(keyBudgetNote('mine', null, { kind: 'create', window: 'month', limit: '5.00' }, 'denied'), 'mine was created with no budget; the $5.00 a month budget was not applied: denied');
  });

  it('finds who set a template\'s budget on the key\'s creation, and who changed it on the budget', () => {
    const KEY = '01J9ZX0000000000000000KEY1';
    const changed = { href: '/events/?resourceId=bud_1', text: 'Who changed its budget' };
    const created = { href: `/events/?resourceId=${KEY}&action=inference_key.create`, text: 'Who gave it its budget' };
    assert.deepEqual(keyBudgetAuditLinks(KEY, { id: 'bud_1', window: 'month' }, codingAgent.id), [created, changed]);
    assert.deepEqual(keyBudgetAuditLinks(KEY, { id: 'bud_1', window: 'total' }, contractor.id), [created, changed]);
    // A budget the template did not give (another window, no template, a template without one) was set later.
    assert.deepEqual(keyBudgetAuditLinks(KEY, { id: 'bud_1', window: 'week' }, codingAgent.id), [changed]);
    assert.deepEqual(keyBudgetAuditLinks(KEY, { id: 'bud_1', window: 'month' }, null), [changed]);
    assert.deepEqual(keyBudgetAuditLinks(KEY, { id: 'bud_1', window: 'month' }, productionService.id), [changed]);
  });

  it('tells the create-key drawer\'s reader that its key gets only the budgets set above it, in the words of the stage', () => {
    assert.equal(untemplatedBudgetText(false), 'It gets no budget of its own: only the budgets the organization or its workspace sets.');
    const solo = untemplatedBudgetText(true);
    assert.equal(solo, 'It gets no budget of its own: only the budgets set for every key or for its workspace.');
    assert.deepEqual(soloVocabularyViolations(solo), []);
  });

  it('explains All providers using the existing solo disclosure without changing multi-member copy', () => {
    for (const flags of [SOLO_FLAGS, MULTI_FLAGS]) {
      const solo = providerScopeText(workspaceDisclosure(parseWorkspaceFlags(flags), 'solo'));
      assert.equal(solo, 'No additional provider restriction here. Existing limits still apply, including to providers added later.');
      assert.deepEqual(soloVocabularyViolations(solo), []);
    }
    assert.equal(providerScopeText(workspaceDisclosure(parseWorkspaceFlags(TEAM_FLAGS), 'team')), 'No additional restriction here. Organization and workspace policy still apply, including to providers added later.');
  });



  describe('the Keys tab\'s filters and the Overview figures that open them', () => {
    const team = workspaceDisclosure(parseWorkspaceFlags(TEAM_FLAGS), 'team');
    const solo = workspaceDisclosure(parseWorkspaceFlags(SOLO_FLAGS), 'solo');
    /** A workspace as one recorded reader reads it, with a 30-day key lifetime unless told otherwise, and its key figures. */
    const read = (reader: string, options: { readonly lifetimeDays?: number | null | undefined; readonly nonCompliant?: number; readonly expiringSoon?: number } = {}): WorkspaceView => {
      const recorded = RECORDED_ACCESS[reader];
      assert.ok(recorded !== undefined, reader);
      const lifetimeDays = options.lifetimeDays === undefined ? 30 : options.lifetimeDays;
      return parseWorkspace({
        id: 'ws_support',
        name: 'Support',
        status: 'active',
        effective: { maxKeyLifetimeDays: { value: lifetimeDays, source: 'rules' } },
        counts: { activeKeys: 5, nonCompliant: options.nonCompliant ?? 2, expiringSoon: options.expiringSoon ?? 1 },
        access: recorded.access,
        modelAccess: EVERY_MODEL,
      });
    };
    const offers = (reader: string, mine = false, principal: 'user' | 'master' | 'management_key' = 'user', options: { readonly disclosure?: typeof team; readonly lifetimeDays?: number | null } = {}) =>
      workspaceKeyFilterOffers({ workspace: read(reader, { lifetimeDays: options.lifetimeDays }), mine, principal, disclosure: options.disclosure ?? team, installPeople: false });

    it('offers Mine to a person and Held by to a reader of the workspace\'s people, as the gateway says', () => {
      assert.deepEqual(offers('workspaceAdmin'), { outsideLimits: true, mine: true, people: true });
      assert.deepEqual(offers('orgViewer'), { outsideLimits: true, mine: true, people: true });
      assert.deepEqual(offers('viewerWhoAdministersAnother'), { outsideLimits: true, mine: true, people: false }, 'reads its keys, not its people');
      assert.deepEqual(offers('developer', true), { outsideLimits: true, mine: false, people: false }, 'their tab lists their own already');
      assert.deepEqual(offers('masterKey', false, 'master'), { outsideLimits: true, mine: false, people: true }, 'the master key owns no keys');
      assert.equal(offers('workspaceAdmin', false, 'management_key').mine, false, 'nor does a token');
      assert.equal(offers('owner', false, 'user', { disclosure: solo }).people, false, 'a solo install has nobody else');
      assert.equal(offers('owner', false, 'user', { lifetimeDays: null }).outsideLimits, false, 'no key outlives a workspace with no limit');
      assert.deepEqual(workspaceKeyFilterOffers({ workspace: { detail: null }, mine: false, principal: 'user', disclosure: team, installPeople: true }), { outsideLimits: false, mine: true, people: false }, 'before the detail is read, nothing it gates');
    });


    it('lists what is offered, drops what is not, and keeps a developer to their own keys', () => {
      const all = { status: 'all', idle: true, expiring: true, outsideLimits: true, holder: 'usr_dana' } as const;
      assert.deepEqual(workspaceKeyQuery(all, offers('workspaceAdmin'), { workspaceId: 'ws_support', mine: false, limit: 100, cursor: 'c1' }), {
        type: 'inference',
        idle: '30d',
        expiring: '7d',
        heldBy: 'usr_dana',
        outsideLimits: true,
        workspaceId: 'ws_support',
        cursor: 'c1',
        limit: 100,
      });
      assert.deepEqual(workspaceKeyQuery({ ...all, holder: 'self' }, offers('developer', true), { workspaceId: 'ws_support', mine: true, limit: 100 }), {
        type: 'inference',
        idle: '30d',
        expiring: '7d',
        owner: 'self',
        outsideLimits: true,
        workspaceId: 'ws_support',
        limit: 100,
      });
      const unlimited = workspaceKeyQuery({ ...NO_KEY_FILTERS, outsideLimits: true }, offers('owner', false, 'user', { lifetimeDays: null }), { workspaceId: null, mine: false, limit: 100 });
      assert.deepEqual(unlimited, { type: 'inference', status: 'active,disabled,awaiting_pickup', limit: 100 });
    });
  });
});

describe('request builders', () => {
  it('sends a review\'s digest and remediation, and a dry run as a query', () => {
    const spec = workspacesRequests.guardrail('ws_acme', { guardrail: { maxKeyLifetimeDays: 90 } }, { acknowledge: 'sha256:abc', remediation: { clampExpiryDays: 7 } });
    assert.deepEqual([spec.method, spec.url, JSON.parse(spec.body!)], ['PUT', '/control/v1/workspaces/ws_acme/guardrail', { guardrail: { maxKeyLifetimeDays: 90 }, acknowledge: 'sha256:abc', remediation: { clampExpiryDays: 7 } }]);
    assert.equal(workspacesRequests.putPolicy({ policy: {} }, {}, true).url, '/control/v1/policy?dryRun=true');
    assert.deepEqual(JSON.parse(workspacesRequests.pause('ws_acme', '  security review ', {}, true).body!), { reason: 'security review' });
    assert.deepEqual(JSON.parse(workspacesRequests.pause('ws_acme', ' ', { acknowledge: 'sha256:d' }).body!), { acknowledge: 'sha256:d' });
  });

  it('asks for a Spend report by month, grouping, key and format, for one workspace or all of them', () => {
    assert.equal(workspacesRequests.spendReport({ period: '2026-10', groupBy: 'workspace', format: 'csv' }).url, '/control/v1/workspaces/spend-report?period=2026-10&groupBy=workspace&format=csv');
    assert.equal(workspacesRequests.spendReport({ period: '2026-10', groupBy: 'model', keyId: 'key_cc' }, 'ws_acme').url, '/control/v1/workspaces/ws_acme/spend-report?period=2026-10&groupBy=model&keyId=key_cc');
    assert.equal(workspacesRequests.spendReport({ period: '2026-10', groupBy: 'key', keyId: null }, 'ws_acme').url, '/control/v1/workspaces/ws_acme/spend-report?period=2026-10&groupBy=key');
  });


});

describe('forms', () => {



  it('round-trips a policy layer through its form, empty meaning no limit', () => {
    const layer = { models: ['gpt-5-mini'], maxKeyLifetimeDays: 90, keyBudgetMax: { window: 'month', limit: '40.00' } };
    const form = policyLayerForm(layer);
    assert.deepEqual(policyLayerProblems(form), {});
    assert.deepEqual(policyLayerBody(form), { models: ['gpt-5-mini'], maxKeyLifetimeDays: 90, keyBudgetMax: { window: 'month', limit: '40.00' } });
    assert.deepEqual(policyLayerBody(policyLayerForm({})), {});
    assert.deepEqual(Object.keys(policyLayerProblems({ ...form, models: [], keyRpmMax: '1.5', maxKeyLifetimeDays: '9999' })).sort(), ['keyRpmMax', 'maxKeyLifetimeDays', 'models']);
  });

  it('sends a budget back in the window it opened with, whatever else the form changed, and starts a new one on a month', () => {
    // A workspace budget in each window the API and a policy file take; the dashboard's own forms make monthly ones.
    for (const window of ['day', 'week', 'month', 'total']) {
      const workspace = parseWorkspace({ id: 'ws_contract', name: 'Contract', guardrail: {}, rules: {}, effective: {}, budget: { window, limit: '20.00' }, modelAccess: EVERY_MODEL });
      assert.deepEqual(budgetBody(budgetForm(workspace.detail?.budget ?? null)), { window, limit: '20.00' }, window);
    }
    assert.deepEqual(budgetBody({ ...budgetForm(null), amount: '5' }), { window: 'month', limit: '5.00' });
    assert.deepEqual([budgetBody(budgetForm(null)), budgetBody({ window: 'total', amount: '' })], [null, null]);
  });

  it('offers a workspace budget\'s window beside its amount only when the budget is not monthly, and words the hint for the window the form holds', () => {
    const monthly = workspaceBudgetField('Atlas', { window: 'month', limit: '10.00' }, 'month', NOW);
    assert.deepEqual(monthly, { label: "Atlas's monthly budget", hint: `Requests stop at this amount each month; running requests finish. ${budgetResetText('month', NOW)}`, windows: false });
    assert.equal(workspaceBudgetField('Atlas', null, 'month', NOW).windows, false, 'a new budget is monthly');
    const lifetime = { window: 'total', limit: '20.00' };
    assert.deepEqual(workspaceBudgetField('Contract', lifetime, 'total', NOW), { label: "Contract's budget", hint: 'Requests stop at this amount; running requests finish. It never resets.', windows: true });
    // Its window changed to a week, the hint follows, and the window stays on offer.
    const weekly = workspaceBudgetField('Contract', lifetime, 'week', NOW);
    assert.deepEqual([weekly.windows, weekly.hint], [true, `Requests stop at this amount each week; running requests finish. ${budgetResetText('week', NOW)}`]);
  });

  it('states a workspace\'s own budget in its window, a lifetime one as never resetting', () => {
    assert.equal(workspaceBudgetNotice('Atlas', { window: 'month', limit: '10.00' }, NOW), `Atlas's own monthly budget: $10.00. Requests stop there; running requests finish. ${budgetResetText('month', NOW)}`);
    assert.match(workspaceBudgetNotice('Ops', { window: 'day', limit: '5.00' }, NOW), /^Ops's own daily budget: \$5\.00\. Requests stop there; running requests finish\. Resets Sep 30, 2026 00:00 UTC \(.+\)\.$/);
    assert.match(workspaceBudgetNotice('Ops', { window: 'week', limit: '5.00' }, NOW), /^Ops's own weekly budget: \$5\.00\. .+ Resets Oct 5, 2026 00:00 UTC \(/);
    assert.equal(workspaceBudgetNotice('Contract', { window: 'total', limit: '20.00' }, NOW), "Contract's own lifetime budget: $20.00. Requests stop there; running requests finish. It never resets.");
  });

  describe('a Sandbox\'s cheap models', () => {
    /** A price list row: a deployment, its upstream id and its input price (null: unpriced). */
    const row = (deploymentId: string, input: string | null, free = false) => ({
      deploymentId,
      provider: 'fixture-provider',
      model: `upstream-${deploymentId}`,
      source: input === null ? null : 'catalogue',
      price: input === null ? null : { input, output: '0.00' },
      free,
      catalogueCapturedAt: null,
      catalogueReviewed: [],
      override: null,
    });
    const pricing = {
      data: [row('dep-cheap', '0.10'), row('dep-cheap-too', '0.99'), row('dep-dear', '15.00'), row('dep-local', null, true), row('dep-unpriced', null), row('dep-at-limit', String(SANDBOX_INPUT_USD_PER_MTOK))],
      models: [
        // Public ids that differ from every upstream id they answer to.
        { id: 'fixture/cheap', kind: 'group', deploymentIds: ['dep-cheap'] },
        { id: 'fixture/two-cheap', kind: 'group', deploymentIds: ['dep-cheap', 'dep-cheap-too'] },
        { id: 'fixture/cheap-or-dear', kind: 'group', deploymentIds: ['dep-cheap', 'dep-dear'] },
        { id: 'fixture/router-cheap', kind: 'model-group', deploymentIds: ['dep-cheap-too', 'dep-local'] },
        { id: 'fixture/router-mixed', kind: 'model-group', deploymentIds: ['dep-cheap', 'dep-dear'] },
        { id: 'fixture/local', kind: 'group', deploymentIds: ['dep-local'] },
        { id: 'fixture/partly-unpriced', kind: 'group', deploymentIds: ['dep-cheap', 'dep-unpriced'] },
        { id: 'fixture/unlisted-deployment', kind: 'group', deploymentIds: ['dep-cheap', 'dep-gone'] },
        { id: 'fixture/no-deployment', kind: 'custom', deploymentIds: [] },
        { id: 'fixture/at-limit', kind: 'group', deploymentIds: ['dep-at-limit'] },
        { id: 'fixture/not-offered', kind: 'group', deploymentIds: ['dep-cheap'] },
      ],
    };
    const offered = pricing.models.map((model) => model.id).filter((id) => id !== 'fixture/not-offered');

    it('ticks a public id only when every deployment answering it is free or priced under the limit, by deployment', () => {
      assert.deepEqual(sandboxModelIds([...offered, 'fixture/no-price-entry'], pricing), ['fixture/cheap', 'fixture/two-cheap', 'fixture/router-cheap', 'fixture/local']);
      assert.deepEqual(sandboxModelIds(['fixture/cheap', 'fixture/cheap'], pricing), ['fixture/cheap'], 'once each');
      assert.deepEqual(sandboxModelIds(offered, pricing, 20), ['fixture/cheap', 'fixture/two-cheap', 'fixture/cheap-or-dear', 'fixture/router-cheap', 'fixture/router-mixed', 'fixture/local', 'fixture/at-limit']);
    });

  });

  it('says when a budget resets as the gateway counts its window, in UTC, and that a lifetime one never does', () => {
    // NOW is a Tuesday, at noon.
    assert.deepEqual(['day', 'week', 'month', 'total'].map((window) => budgetResetsAt(window, NOW)), ['2026-09-30T00:00:00.000Z', '2026-10-05T00:00:00.000Z', '2026-10-01T00:00:00.000Z', null]);
    // A week starts on a Monday: from its first instant the next one is a week away, from a Sunday's last a moment.
    assert.equal(budgetResetsAt('week', Date.UTC(2026, 9, 5)), '2026-10-12T00:00:00.000Z');
    assert.equal(budgetResetsAt('week', Date.UTC(2026, 9, 4, 23, 59, 59, 999)), '2026-10-05T00:00:00.000Z');
    assert.deepEqual(['day', 'month'].map((window) => budgetResetsAt(window, Date.UTC(2026, 11, 31, 23, 59))), ['2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z']);
    assert.match(budgetResetText('month', NOW), /^Resets Oct 1, 2026 00:00 UTC \(.+\)\.$/);
    assert.equal(budgetResetText('total', NOW), 'It never resets.');
  });
});

describe('the Spend report', () => {
  const row = (fields: Readonly<Record<string, unknown>>) => ({
    kind: 'line', workspaceId: null, workspaceSlug: null, workspaceName: null, keyId: null, keyName: null, keyKind: null, userId: null, person: null, heldBy: null, model: null,
    calls: 0, unpricedCalls: 0, estimatedCalls: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: '0.000000', previousCostUsd: null, daily: [],
    ...fields,
  });
  const REPORT_JSON = {
    object: 'spend_report',
    period: '2026-10',
    periodStart: '2026-10-01T00:00:00.000Z',
    periodEnd: '2026-11-01T00:00:00.000Z',
    current: true,
    groupBy: 'key',
    keyId: null,
    days: ['2026-10-01', '2026-10-02', '2026-10-03'],
    compare: { period: '2026-09', from: '2026-09-01T00:00:00.000Z', to: '2026-09-04T00:00:00.000Z', likeForLike: true },
    data: [
      row({ group: 'key_cc', name: 'claude-code', workspaceId: 'ws_platform', workspaceSlug: 'platform', workspaceName: 'Platform', keyId: 'key_cc', keyName: 'claude-code', keyKind: 'personal', calls: 900, unpricedCalls: 6, inputTokens: 1200, cachedInputTokens: 800, outputTokens: 300, costUsd: '8.000000', previousCostUsd: '10.000000', daily: ['2.000000', '3.000000', '3.000000'] }),
      row({ group: 'vk_ci', name: 'ci', workspaceId: 'ws_default', workspaceSlug: 'default', workspaceName: 'Default', keyId: 'vk_ci', keyName: 'ci', keyKind: 'virtual', calls: 300, costUsd: '1.500000', daily: ['0.500000', '0.500000', '0.500000'] }),
      row({ group: 'other', kind: 'other', name: 'Other keys', calls: 10, costUsd: '0.500000', daily: ['0.500000', '0.000000', '0.000000'] }),
    ],
    total: row({ group: 'total', kind: 'total', name: 'Total', calls: 1210, unpricedCalls: 6, estimatedCalls: 12, costUsd: '10.000000', previousCostUsd: '8.000000', daily: ['3.000000', '3.500000', '3.500000'] }),
    projectedCostUsd: '103.33',
    coverage: { calls: 1210, pricedCalls: 1204, unpricedCalls: 6, estimatedCalls: 12 },
  };
  const report = parseSpendReport(REPORT_JSON);

  it('offers this month to date and the twelve before it, opening on this month whatever the day', () => {
    const periods = spendPeriods(Date.UTC(2026, 9, 3));
    assert.equal(periods.length, 13);
    assert.deepEqual([periods[0], periods[1]?.label, periods.at(-1)?.id], [{ id: '2026-10', label: 'October 2026 (to date)' }, 'September 2026', '2025-10']);
    const groups = spendGroups({ stage: 'team', people: true }, false);
    assert.equal(spendQuery({ month: '', by: '', spendKey: '' }, periods, groups).period, '2026-10', 'early in a month it still opens on that month');
    assert.equal(spendQuery({ month: '2026-03', by: '', spendKey: '' }, periods, groups).period, '2026-03');
    assert.equal(spendQuery({ month: '2024-01', by: '', spendKey: '' }, periods, groups).period, '2026-10', 'a month past the breakdown opens on this one');
    assert.equal(spendPeriods(Date.UTC(2026, 0, 31))[1]?.id, '2025-12');
  });

  it('groups by workspace across several, by key, by person once there are people, and by model; at the solo stage by key and model alone', () => {
    const ids = (stage: 'solo' | 'multi' | 'team' | 'scoped', people: boolean, single: boolean) => spendGroups({ stage, people }, single).map((group) => group.id);
    assert.deepEqual(ids('solo', false, false), ['key', 'model']);
    assert.deepEqual(ids('multi', false, false), ['workspace', 'key', 'model']);
    assert.deepEqual(ids('team', true, false), ['workspace', 'key', 'person', 'model']);
    assert.deepEqual(ids('team', true, true), ['key', 'person', 'model']);
    assert.deepEqual(ids('scoped', true, true), ['key', 'person', 'model']);
    const solo = spendGroups({ stage: 'solo', people: false }, false);
    assert.deepEqual(soloVocabularyViolations([...solo.map((group) => group.label), ...spendPeriods(NOW).map((period) => period.label)].join(' ')), []);
  });



  it('reads a model\'s row without unpriced or estimated counts, which only the total and the coverage carry', () => {
    const models = parseSpendReport({
      ...REPORT_JSON,
      groupBy: 'model',
      data: [
        row({ group: 'openai/gpt-5', name: 'openai/gpt-5', model: 'openai/gpt-5', calls: 12, unpricedCalls: null, estimatedCalls: null, costUsd: '9.000000' }),
        row({ group: 'other', kind: 'other', name: 'Model not reported', calls: 1, unpricedCalls: null, estimatedCalls: null, costUsd: '1.000000' }),
      ],
    });
    assert.deepEqual([models.rows[0]?.unpricedCalls, models.rows[0]?.estimatedCalls, models.other?.unpricedCalls, models.other?.estimatedCalls], [null, null, null, null]);
    assert.deepEqual([models.total.unpricedCalls, models.total.estimatedCalls, models.coverage.unpricedCalls], [6, 12, 6]);
  });

  it('shows a report only for the month, grouping and key on screen, not the last one read for another', () => {
    const asked = { period: '2026-10', groupBy: 'key', keyId: null } as const;
    assert.equal(spendReportAnswers(report, asked), true);
    assert.equal(spendReportAnswers(report, { ...asked, period: '2026-09' }), false, 'October\'s figures under September');
    assert.equal(spendReportAnswers(report, { ...asked, groupBy: 'model' }), false);
    assert.equal(spendReportAnswers(report, { period: '2026-10', groupBy: 'model', keyId: 'key_cc' }), false, 'the keys, not one key\'s models');
    assert.equal(spendReportAnswers({ period: '2026-10', groupBy: 'model', keyId: 'key_cc' }, { period: '2026-10', groupBy: 'model', keyId: 'key_cc' }), true);
  });






  it('sums the month up: spent, against the same days of the month before, and on pace for', () => {
    assert.deepEqual(spendSummary(report), { spent: '$10.00', change: '▲ 25% vs Sep 1–3', changeNote: null, pace: '~$103.33' });
    const closed = { ...report, current: false, projectedCostUsd: null, compare: { period: '2026-09', from: '2026-09-01T00:00:00.000Z', to: '2026-10-01T00:00:00.000Z', likeForLike: false } };
    assert.deepEqual(spendSummary(closed), { spent: '$10.00', change: '▲ 25% vs Sep', changeNote: null, pace: null });
    assert.equal(spendSummary({ ...closed, total: { ...report.total, previousCostUsd: null } }).change, 'No spend in Sep');
    assert.equal(spendCompareLabel({ period: '2026-09', from: '2026-09-01T00:00:00.000Z', to: '2026-09-02T00:00:00.000Z', likeForLike: true }), 'Sep 1');
    assert.equal(spendCompareLabel({ period: '2026-09', from: '2026-09-01T00:00:00.000Z', to: '2026-10-01T00:00:00.000Z', likeForLike: true }), 'Sep 1–30');
  });


  it('charts each day: the five rows that cost most, and the rest with what no row names as Other', () => {
    const lines = [6, 5, 4, 3, 2, 1, 0].map((cost) => parseSpendReport({ data: [row({ group: `g${cost}`, name: `g${cost}`, costUsd: String(cost), daily: [String(cost), '0'] })], total: {} }).rows[0]!);
    const other = parseSpendReport({ data: [row({ group: 'other', kind: 'other', name: 'Other keys', costUsd: '1', daily: ['0.5', '0.5'] })], total: {} }).other;
    const chart = spendChartSeries({ days: ['2026-10-01', '2026-10-02'], rows: [...lines].reverse(), other });
    assert.deepEqual(chart.buckets, ['2026-10-01T00:00:00.000Z', '2026-10-02T00:00:00.000Z']);
    assert.deepEqual(chart.series.map((series) => series.name), ['g6', 'g5', 'g4', 'g3', 'g2', GROUP_OTHER]);
    assert.deepEqual(chart.series.at(-1)?.points.map((point) => [point.bucket.slice(0, 10), point.costUsd]), [['2026-10-01', 1.5], ['2026-10-02', 0.5]]);
    const model = seriesChartModel(chart, 'costUsd', new Set(), (name) => name, 'Other');
    assert.deepEqual([model.legend.at(-1)?.label, model.legend.at(-1)?.colour, model.max], ['Other', 0, 21.5]);
    assert.deepEqual(spendChartSeries({ days: ['2026-10-01'], rows: [], other: null }).series, [], 'nothing spent, nothing to chart');
  });

});

describe('members and invites', () => {




  it('builds a contractor\'s invite, whose access ends on its own, and the sentence that goes with the link', () => {
    const ends = accessEndsAt('30d', '', NOW);
    assert.equal(ends, '2026-10-29T12:00:00.000Z');
    assert.deepEqual(workspaceInviteTarget('ws_acme', 'developer', ends), { workspaceId: 'ws_acme', role: 'developer', accessEndsAt: ends });
    assert.deepEqual(workspaceInviteTarget('ws_acme', 'viewer', null), { workspaceId: 'ws_acme', role: 'viewer' });
    assert.equal(accessEndsAt('date', 'yesterday', NOW), null);
    assert.equal(accessEndsAt('never', '', NOW), null);
    assert.equal(
      inviteSentence({ email: 'frank@contractor.test', expiresAt: '2026-10-05T12:00:00.000Z' }, 'Acme', 'developer', '2026-10-28T12:00:00.000Z'),
      'Send this link to frank@contractor.test. It works once, expires 5 Oct, and lets anyone holding it join Acme as Developer until 28 Oct.',
    );
  });

  it('describes each role in the stage\'s words, a viewer as read-only', () => {
    const solo = roleCards('Atlas', { limits: 'limits' });
    assert.deepEqual(solo.map((card) => `${card.title} — ${card.description}`), [
      'Admin — People, keys and automation in Atlas',
      'Developer — Their own keys within Atlas\'s limits',
      'Viewer — Read-only: Atlas\'s keys, usage, spend and limits',
    ]);
    assert.deepEqual(soloVocabularyViolations(solo.map((card) => card.description).join(' ')), []);
    assert.equal(roleCards('Atlas', { limits: 'policy' })[2]?.description, 'Read-only: Atlas\'s keys, usage, spend and policy');
  });
});

describe("when a member's access ends", () => {
  const ENDED = '2026-09-03T00:00:00.000Z';
  const LATER = '2026-11-01T00:00:00.000Z';
  const scoped = (role: RoleAssignmentView) => managesAssignment(recordedMe('workspaceAdmin'), role);
  const everything = (role: RoleAssignmentView) => managesAssignment(recordedMe('orgAdmin'), role);
  const roleIn = (user: Pick<UserView, 'assignments'>, workspaceId: string | null) => user.assignments.find((role) => role.scope['workspaceId'] === (workspaceId ?? undefined))!;
  const offered = (name: string, me: MeView | null) => recordedUser(name).assignments.filter((role) => accessEndOffer(recordedUser(name), role, me)).map((role) => role.id);
  const MASTER = parseMe({ object: 'principal', kind: 'master', permissions: [], grants: null });

  it('reads whether the reader may change each role, and takes a reply that does not say for no', () => {
    assert.equal(roleIn(recordedUser('workspaceAdminReadsDeveloperOfTwo'), 'ws_support').changeable, true);
    const silent = parseUser({ id: GRACE, assignments: [{ id: 'rol_1', role: 'member', scope: {}, source: 'manual', providerId: null, expiresAt: null }] });
    assert.equal(silent.assignments[0]?.changeable, false);
  });

  it('offers a change where the gateway says the reader may, once /me is read, and never on the reader\'s own roles', () => {
    assert.deepEqual(offered('workspaceAdminReadsDeveloperOfTwo', recordedMe('workspaceAdmin')), ['rol_workspace_developer_ws_support']);
    assert.deepEqual(offered('orgAdminReadsDeveloperOfTwo', recordedMe('orgAdmin')), ['rol_member_org', 'rol_workspace_developer_ws_search', 'rol_workspace_developer_ws_support']);
    assert.deepEqual(offered('orgAdminReadsOwner', recordedMe('orgAdmin')), []);
    assert.deepEqual(offered('orgViewerReadsDeveloperOfTwo', recordedMe('orgViewer')), []);
    assert.deepEqual(offered('masterKeyReadsDeveloperOfTwo', MASTER), ['rol_member_org', 'rol_workspace_developer_ws_search', 'rol_workspace_developer_ws_support']);
    assert.deepEqual(offered('masterKeyReadsWorkspaceAdmin', MASTER), []);
    assert.deepEqual(offered('masterKeyReadsDeveloperOfTwo', { ...recordedMe('orgAdmin'), id: GRACE }), [], 'her own');
    // Before /me is read nothing says which roles a change would replace, so a body could drop every one.
    assert.deepEqual(offered('orgAdminReadsDeveloperOfTwo', null), [], '/me not read yet');
    // Nor on a role the gateway calls changeable but the dashboard does not see the reader manage.
    assert.deepEqual(offered('orgAdminReadsDeveloperOfTwo', recordedMe('workspaceAdmin')), ['rol_workspace_developer_ws_support']);
  });

  it('offers the drawer\'s change on a row the person held, and waits while other edits are unsaved', () => {
    const grace = recordedUser('orgAdminReadsDeveloperOfTwo');
    const [search, support] = accessEntriesOf(grace) as [AccessEntry, AccessEntry];
    assert.equal(accessEndOfEntry(grace, support, recordedMe('orgAdmin'))?.id, 'rol_workspace_developer_ws_support');
    assert.equal(accessEndOfEntry(grace, support, recordedMe('workspaceAdmin'))?.id, 'rol_workspace_developer_ws_support');
    assert.equal(accessEndOfEntry(grace, search, recordedMe('workspaceAdmin')), null, 'outside what the reader manages');
    assert.equal(accessEndOfEntry(grace, support, null), null, '/me not read yet');
    assert.equal(accessEndOfEntry(grace, { workspaceId: 'ws_sandbox', role: 'viewer', expiresAt: null, assignmentId: null }, recordedMe('orgAdmin')), null, 'a row added in the editor');
    assert.equal(accessEndOfEntry(recordedUser('orgViewerReadsDeveloperOfTwo'), support, recordedMe('orgViewer')), null);
    // A role that has ended is offered too, to be given a new end.
    const ended = { ...grace, assignments: grace.assignments.map((role) => (role.id === support.assignmentId ? { ...role, expiresAt: '2026-09-03T00:00:00.000Z' } : role)) };
    assert.equal(accessEndOfEntry(ended, accessEntriesOf(ended)[1]!, recordedMe('orgAdmin'))?.id, 'rol_workspace_developer_ws_support');

    const entries = accessEntriesOf(grace);
    assert.equal(accessEditUnsaved(grace, 'member', entries, NOW), false);
    assert.equal(accessEditUnsaved(grace, 'viewer', entries, NOW), true, 'another org role');
    assert.equal(accessEditUnsaved(grace, 'member', [search], NOW), true, 'a row removed');
    assert.equal(accessEditUnsaved(grace, 'member', [search, { ...support, role: 'admin' }], NOW), true, 'another role in a row');
    assert.equal(accessEditUnsaved(grace, 'member', [...entries, { workspaceId: 'ws_sandbox', role: 'developer', expiresAt: null, assignmentId: null }], NOW), true, 'a row added');
  });

  it('keeps what is edited while the person is read again after a save, and takes the rest as read', () => {
    const entry = (workspaceId: string, role: AccessEntry['role'], assignmentId: string | null = `rol_${workspaceId}`): AccessEntry => ({ workspaceId, role, expiresAt: null, assignmentId });
    const from = { startedAt: 1, orgRole: 'member', entries: [entry('a', 'viewer'), entry('b', 'developer'), entry('c', 'admin', null)] } as const;
    const read = { startedAt: 2, orgRole: 'viewer', entries: [entry('a', 'viewer', 'rol_a2'), entry('b', 'developer'), entry('c', 'admin')] } as const;
    assert.deepEqual(keepAccessEdits(from, from, read), read, 'nothing was edited since');
    const shown = { ...from, orgRole: 'admin' as const, entries: [entry('a', 'admin'), entry('c', 'admin', null), entry('d', 'viewer', null)] };
    assert.deepEqual(keepAccessEdits(shown, from, read), { startedAt: 2, orgRole: 'admin', entries: [entry('a', 'admin', 'rol_a2'), entry('c', 'admin'), entry('d', 'viewer', null)] }, 'a role changed, a workspace removed, one saved and one added');
    assert.deepEqual(keepAccessEdits(shown, from, { ...read, entries: [entry('d', 'developer')] }).entries, [entry('d', 'viewer')], 'a workspace they were taken out of goes, and one they were given meanwhile keeps the role chosen');
  });



  it('takes never, a window or a real day after today, from midnight UTC', () => {
    assert.deepEqual(accessEndChosen('never', '', NOW, null), { expiresAt: null });
    assert.deepEqual(accessEndChosen('7d', '', NOW, null), { expiresAt: '2026-10-06T12:00:00.000Z' });
    assert.deepEqual(accessEndChosen('30d', '', NOW, null), { expiresAt: '2026-10-29T12:00:00.000Z' });
    assert.deepEqual(accessEndChosen('date', '2026-11-01', NOW, null), { expiresAt: LATER });
    for (const date of ['2026-09-29', '2026-09-03', 'soon', '', '2026-02-31', '2026-10-01T09:00']) assert.equal(accessEndChosen('date', date, NOW, null), null, date);
  });

  it('changes nothing until the reader does, whatever time of day the role ends', () => {
    // "In 30 days" ends at the time of day it was set; the dialog starts on that day, which keeps that end.
    const set = '2026-10-29T13:22:00.000Z';
    const start = accessEndsInitial(set, NOW);
    assert.deepEqual(start, { choice: 'date', date: '2026-10-29' });
    const kept = accessEndChosen(start.choice, start.date, NOW, set);
    assert.deepEqual(kept, { expiresAt: set });
    assert.equal(accessEndChange(set, kept.expiresAt, NOW), 'same');
    assert.deepEqual(accessEndChosen('date', '2026-10-30', NOW, set), { expiresAt: '2026-10-30T00:00:00.000Z' }, 'another day is from midnight');
    assert.equal(accessEndChange(set, accessEndChosen('date', '2026-10-28', NOW, set)!.expiresAt, NOW), 'earlier');
    // A role that ends later today opens on today, which is no day to pick but keeps its end.
    const tonight = '2026-09-29T18:00:00.000Z';
    const today = accessEndsInitial(tonight, NOW);
    assert.deepEqual(accessEndChosen(today.choice, today.date, NOW, tonight), { expiresAt: tonight });
    assert.equal(accessEndChosen('date', '2026-09-29', NOW, null), null);
    // A role that has ended keeps no end: its day is in the past.
    assert.equal(accessEndChosen('date', '2026-09-03', NOW, ENDED), null);
  });


  describe('says what it does to that role, and to their keys there, which another of their roles may keep', () => {
    const SOON = '2026-10-06T00:00:00.000Z';
    const all = { now: NOW, seesEveryRole: true };
    const developer = (expiresAt: string | null) => assignment('workspace_developer', 'ws_search', 'manual', expiresAt);
    const alone = (role: RoleAssignmentView) => ({ assignments: [assignment('member', null), role] });
    const said = (user: Pick<UserView, 'assignments'>, role: RoleAssignmentView, after: string | null, options = all) => accessEndSentence(user, role, 'Search', after, options);

    it('names the role, and says their keys stop with it when no other role keeps them', () => {
      assert.equal(said(alone(developer(null)), developer(null), SOON), 'Their Developer role in Search ends on Oct 6, 2026 00:00 UTC instead of never. Their own keys there stop then too.');
      assert.equal(said(alone(developer(SOON)), developer(SOON), null), 'Their Developer role in Search ends never instead of on Oct 6, 2026 00:00 UTC. Keys they made while it had an end keep the end they were given.');
      assert.equal(
        said(alone(developer(ENDED)), developer(ENDED), LATER),
        'Their Developer role in Search, ended on Sep 3, 2026 00:00 UTC, starts again now and ends on Nov 1, 2026 00:00 UTC. Their keys there that it stopped work again; keys made while it had an end expired with it.',
      );
      assert.equal(said(alone(developer(LATER)), developer(LATER), LATER), 'Nothing changes.');
      // A reader not shown every role cannot see an org role that would keep them.
      assert.equal(
        said(alone(developer(null)), developer(null), SOON, { now: NOW, seesEveryRole: false }),
        "Their Developer role in Search ends on Oct 6, 2026 00:00 UTC instead of never. Their own keys there stop then too, unless they are an org Owner or Admin, which you can't see.",
      );
    });

    it('names the role that keeps their keys working, and until when', () => {
      // An Admin role that is to end sooner, beside a Developer role there that never does.
      const admin = assignment('workspace_admin', 'ws_search', 'manual', LATER);
      const both = { assignments: [assignment('member', null), admin, developer(null)] };
      assert.equal(said(both, admin, SOON), 'Their Admin role in Search ends on Oct 6, 2026 00:00 UTC instead of on Nov 1, 2026 00:00 UTC. Their Developer role there keeps their own keys working.');
      const until = { assignments: [assignment('member', null), admin, developer('2026-10-20T00:00:00.000Z')] };
      assert.equal(said(until, admin, SOON), 'Their Admin role in Search ends on Oct 6, 2026 00:00 UTC instead of on Nov 1, 2026 00:00 UTC. Their Developer role there keeps their own keys working until Oct 20, 2026 00:00 UTC.');
      // One that ends before the new end keeps them no longer than this role does.
      const shorter = { assignments: [assignment('member', null), admin, developer('2026-10-02T00:00:00.000Z')] };
      assert.match(said(shorter, admin, SOON), /Their own keys there stop then too\.$/);
      // An org Owner or Admin holds keys in every workspace; an org Member, a Viewer there, or a role elsewhere keeps nothing.
      const orgAdmin = { assignments: [assignment('admin', null), developer(null)] };
      assert.equal(said(orgAdmin, developer(null), SOON), 'Their Developer role in Search ends on Oct 6, 2026 00:00 UTC instead of never. Their org Admin role keeps their own keys there working.');
      const none = { assignments: [assignment('member', null), assignment('workspace_viewer', 'ws_search'), assignment('workspace_developer', 'ws_support'), developer(null)] };
      assert.match(said(none, developer(null), SOON), /Their own keys there stop then too\.$/);
      // Nor does one that has ended.
      const ended = { assignments: [assignment('member', null), assignment('workspace_admin', 'ws_search', 'manual', ENDED), developer(null)] };
      assert.match(said(ended, developer(null), SOON), /Their own keys there stop then too\.$/);
      // A role that starts again beside one that keeps them already.
      const renewed = { assignments: [assignment('member', null), assignment('workspace_admin', 'ws_search', 'manual', ENDED), developer(null)] };
      assert.equal(
        said(renewed, renewed.assignments[1]!, LATER),
        'Their Admin role in Search, ended on Sep 3, 2026 00:00 UTC, starts again now and ends on Nov 1, 2026 00:00 UTC. Their Developer role there already keeps their own keys working.',
      );
    });

  });

  it('sends every role the reader manages in the changed role\'s place, as it stands, with the new end on the one changed, and those roles as read', () => {
    const grace = recordedUser('orgAdminReadsDeveloperOfTwo');
    const support = roleIn(grace, 'ws_support').id;
    // Whoever reads it, the change names Support alone, so the route leaves their roles elsewhere as they are.
    const inSupport = { assignments: [{ role: 'workspace_developer', scope: { workspaceId: 'ws_support' }, expiresAt: LATER }], places: [{ workspaceId: 'ws_support' }], expected: [{ id: support, expiresAt: null }] };
    assert.deepEqual(assignmentsWithEnd(grace, support, LATER, scoped, NOW), inSupport);
    assert.deepEqual(assignmentsWithEnd(grace, support, LATER, everything, NOW), inSupport);
    // An org role goes without a scope, in the organisation's place.
    assert.deepEqual(assignmentsWithEnd(grace, roleIn(grace, null).id, LATER, everything, NOW), { assignments: [{ role: 'member', expiresAt: LATER }], places: [{}], expected: [{ id: 'rol_member_org', expiresAt: null }] });
    // One that has ended there is left for the route to clear, unless it is the one being given a new end.
    const withEnded = { assignments: [...grace.assignments, assignment('workspace_viewer', 'ws_support', 'manual', ENDED)] };
    assert.deepEqual(assignmentsWithEnd(withEnded, support, LATER, everything, NOW), {
      ...inSupport,
      expected: [{ id: support, expiresAt: null }, { id: 'rol_workspace_viewer_ws_support', expiresAt: ENDED }],
    });
    assert.deepEqual(assignmentsWithEnd(withEnded, 'rol_workspace_viewer_ws_support', LATER, everything, NOW)?.assignments, [
      { role: 'workspace_developer', scope: { workspaceId: 'ws_support' }, expiresAt: null },
      { role: 'workspace_viewer', scope: { workspaceId: 'ws_support' }, expiresAt: LATER },
    ]);
    // None at all when the body would not carry the role: it is not the reader's to replace, or it is gone.
    assert.equal(assignmentsWithEnd(grace, roleIn(grace, null).id, LATER, scoped, NOW), null);
    assert.equal(assignmentsWithEnd(grace, support, LATER, (role) => managesAssignment(null, role), NOW), null, '/me not read');
    assert.equal(assignmentsWithEnd(grace, 'rol_gone', LATER, everything, NOW), null);
    assert.equal(assignmentsWithEnd(grace, support, ENDED, everything, NOW), null, 'an end that has passed');
    // A second role in the same workspace is kept.
    const two = { assignments: [assignment('workspace_admin', 'ws_support'), assignment('workspace_developer', 'ws_support', 'manual', LATER)] };
    assert.deepEqual(assignmentsWithEnd(two, 'rol_workspace_developer_ws_support', null, scoped, NOW)?.assignments, [
      { role: 'workspace_admin', scope: { workspaceId: 'ws_support' }, expiresAt: null },
      { role: 'workspace_developer', scope: { workspaceId: 'ws_support' }, expiresAt: null },
    ]);
    // A provider's role there goes as it stands, so the route keeps it, unless a role by hand at the same place keeps it already.
    const provided = { assignments: [{ ...assignment('workspace_viewer', 'ws_support', 'idp'), id: 'rol_provided' }, assignment('workspace_developer', 'ws_support'), assignment('workspace_developer', 'ws_search', 'idp', LATER)] };
    assert.deepEqual(assignmentsWithEnd(provided, 'rol_workspace_developer_ws_support', LATER, everything, NOW)?.assignments.map((role) => [role.role, role.scope?.['workspaceId'], role.expiresAt]), [
      ['workspace_viewer', 'ws_support', null],
      ['workspace_developer', 'ws_support', LATER],
    ]);
    const twinned = { assignments: [{ ...assignment('workspace_viewer', 'ws_support', 'idp'), id: 'rol_provided' }, assignment('workspace_viewer', 'ws_support')] };
    assert.deepEqual(assignmentsWithEnd(twinned, 'rol_workspace_viewer_ws_support', LATER, everything, NOW)?.assignments, [{ role: 'workspace_viewer', scope: { workspaceId: 'ws_support' }, expiresAt: LATER }]);
  });


  it('plans on the person as just read, and refuses when that role changed since', () => {
    const grace = recordedUser('orgAdminReadsDeveloperOfTwo');
    const support = roleIn(grace, 'ws_support');
    const plan = accessEndPlan(grace, support.id, null, LATER, everything, NOW);
    assert.deepEqual(plan, { body: assignmentsWithEnd(grace, support.id, LATER, everything, NOW) });
    const without = { assignments: grace.assignments.filter((role) => role !== support) };
    const moved = { assignments: grace.assignments.map((role) => (role === support ? { ...role, expiresAt: LATER } : role)) };
    const locked = recordedUser('orgViewerReadsDeveloperOfTwo');
    for (const fresh of [without, moved, locked]) assert.deepEqual(accessEndPlan(fresh, support.id, null, LATER, everything, NOW), { problem: ACCESS_END_STALE });
    // The gateway says the reader may, but the dashboard cannot tell which roles the change replaces: it sends nothing.
    assert.deepEqual(accessEndPlan(grace, support.id, null, LATER, (role) => managesAssignment(null, role), NOW), { problem: ACCESS_END_STALE });
    assert.deepEqual(accessEndPlan(grace, roleIn(grace, null).id, null, LATER, scoped, NOW), { problem: ACCESS_END_STALE });
  });

  it('marks the copied request for a session unless the reader sees every role and none is administrative', () => {
    const grace = recordedUser('orgAdminReadsDeveloperOfTwo');
    const support = roleIn(grace, 'ws_support').id;
    const sent = accessEndRequest(grace, support, LATER, { manages: everything, seesEveryRole: true, now: NOW });
    assert.deepEqual([sent?.method, sent?.url, sent?.sessionOnly], ['PUT', `/control/v1/users/${GRACE}/role-assignments`, undefined]);
    assert.deepEqual(JSON.parse(sent!.body!), assignmentsWithEnd(grace, support, LATER, everything, NOW));
    assert.equal(accessEndRequest(grace, support, LATER, { manages: scoped, seesEveryRole: false, now: NOW })?.sessionOnly, true, 'a reader shown only some of their roles');
    const tariq = recordedUser('masterKeyReadsWorkspaceAdmin');
    assert.equal(accessEndRequest(tariq, roleIn(tariq, null).id, LATER, { manages: everything, seesEveryRole: true, now: NOW })?.sessionOnly, true, 'they hold administrative authority');
    assert.equal(accessEndRequest(grace, roleIn(grace, null).id, LATER, { manages: scoped, seesEveryRole: false, now: NOW }), null, 'no body to copy');
  });

});

describe("a change to a member's role, from a workspace's Members tab or a person's access editor", () => {
  const ENDED = '2026-09-03T00:00:00.000Z';
  const LATER = '2026-11-01T00:00:00.000Z';
  const scoped = (role: RoleAssignmentView) => managesAssignment(recordedMe('workspaceAdmin'), role);
  const everything = (role: RoleAssignmentView) => managesAssignment(recordedMe('orgAdmin'), role);
  const unread = (role: RoleAssignmentView) => managesAssignment(null, role);
  const support = (role: string, expiresAt: string | null) => ({ role, scope: { workspaceId: 'ws_support' }, expiresAt });
  const SUPPORT = { workspaceId: 'ws_support' };
  const provider = (role: string, workspaceId: string | null) => ({ ...assignment(role, workspaceId, 'idp'), id: `rol_provided_${role}_${workspaceId ?? 'org'}` });
  /** What a body names: its roles, and the places it replaces them in. */
  const named = (body: { readonly assignments: readonly { readonly role: string; readonly scope?: Readonly<Record<string, string>>; readonly expiresAt?: string | null }[]; readonly places?: readonly Readonly<Record<string, string>>[] } | null | undefined) =>
    body === null || body === undefined ? body : { roles: body.assignments.map((role) => [role.role, role.scope?.['workspaceId'] ?? null, role.expiresAt ?? null]), places: body.places?.map((place) => place['workspaceId'] ?? null) };
  // Dana: an org Member role and an Admin role in Support that end in November, a Viewer role there that never
  // does, a Sandbox role that has ended, and a Search role from an identity provider, which may not sync it at sign-in.
  const dana = user('usr_dana', [
    assignment('member', null, 'manual', LATER),
    assignment('workspace_admin', 'ws_support', 'manual', LATER),
    assignment('workspace_viewer', 'ws_support'),
    assignment('workspace_viewer', 'ws_sandbox', 'manual', ENDED),
    provider('workspace_viewer', 'ws_search'),
  ]);
  const shown = membersOf([dana], 'ws_support', NOW)[0]!;

  it('puts the new role in place of the one the row shows, with its end, keeps the rest there as it stands, and names that workspace alone', () => {
    assert.deepEqual([shown.role, shown.assignment.id], ['admin', 'rol_workspace_admin_ws_support']);
    // Their roles elsewhere, the ended Sandbox role and the provider's Search role among them, the route leaves as they are.
    const body = assignmentsAfter(dana, 'ws_support', shown.assignment.id, 'developer', everything, NOW);
    assert.deepEqual(body, {
      assignments: [support('workspace_developer', LATER), support('workspace_viewer', null)],
      places: [SUPPORT],
      expected: [{ id: 'rol_workspace_admin_ws_support', expiresAt: LATER }, { id: 'rol_workspace_viewer_ws_support', expiresAt: null }],
    });
    assert.deepEqual(endedRolesCleared(dana, body, everything, NOW), []);
    // A workspace admin manages Support alone, and sends the same.
    assert.deepEqual(assignmentsAfter(dana, 'ws_support', shown.assignment.id, 'developer', scoped, NOW), body);
    // To a role they hold there already: one role, which ends with the later of the two.
    assert.deepEqual(named(assignmentsAfter(dana, 'ws_support', shown.assignment.id, 'viewer', scoped, NOW)), { roles: [['workspace_viewer', 'ws_support', null]], places: ['ws_support'] });
  });



  it('sends nothing when the body could not carry the change: the role is gone, or the dashboard does not see the reader manage it', () => {
    assert.equal(assignmentsAfter(dana, 'ws_support', 'rol_gone', 'viewer', everything, NOW), null);
    assert.equal(assignmentsAfter(dana, 'ws_support', shown.assignment.id, 'viewer', unread, NOW), null, '/me not read');
    assert.equal(assignmentsAfter(dana, 'ws_support', shown.assignment.id, null, unread, NOW), null);
  });

  it('offers a change only where the gateway says the reader may change that role, which it never does where the write would remove a role the reader is not shown', () => {
    const grace = recordedUser('workspaceAdminReadsDeveloperOfTwo');
    const row = membersOf([grace], 'ws_support', NOW)[0]!;
    const tariq = recordedMe('workspaceAdmin');
    assert.equal(memberChangeOffer(row, tariq), true);
    // Someone whose users.manage reaches further than their users.read is shown only some roles, and told none is changeable.
    const hiding = { ...grace, assignments: grace.assignments.map((role) => ({ ...role, changeable: false })) };
    assert.equal(memberChangeOffer(membersOf([hiding], 'ws_support', NOW)[0]!, tariq), false);
    assert.equal(memberChangeOffer(row, null), false, '/me not read');
    assert.equal(memberChangeOffer(row, { ...tariq, id: GRACE }), false, 'her own');
    assert.equal(memberChangeOffer({ ...row, idp: true }, tariq), false, 'a provider\'s role there');
    assert.equal(memberChangeOffer(membersOf([recordedUser('orgViewerReadsDeveloperOfTwo')], 'ws_support', NOW)[0]!, recordedMe('orgViewer')), false);
  });

  it('plans a change on the person as just read, and refuses when their row there changed since or the gateway no longer says the reader may', () => {
    const grace = recordedUser('workspaceAdminReadsDeveloperOfTwo');
    const row = membersOf([grace], 'ws_support', NOW)[0]!;
    const read = [{ id: 'rol_workspace_developer_ws_support', expiresAt: null }];
    assert.deepEqual(memberChangePlan(grace, row, 'ws_support', 'viewer', scoped, NOW), { body: { assignments: [support('workspace_viewer', null)], places: [SUPPORT], expected: read } });
    assert.deepEqual(memberChangePlan(grace, row, 'ws_support', null, scoped, NOW), { body: { assignments: [], places: [SUPPORT], expected: read } });
    const changed = (patch: Partial<RoleAssignmentView>) => ({ ...grace, assignments: grace.assignments.map((role) => ({ ...role, ...patch })) });
    const stale = [
      { ...grace, assignments: [] },
      changed({ role: 'workspace_admin' }),
      changed({ expiresAt: LATER }),
      changed({ changeable: false }),
      { ...grace, assignments: [...grace.assignments, provider('workspace_viewer', 'ws_support')] },
      { ...grace, status: 'disabled' as const },
    ];
    for (const fresh of stale) assert.deepEqual(memberChangePlan(fresh, row, 'ws_support', 'viewer', scoped, NOW), { problem: MEMBER_CHANGE_STALE });
    assert.deepEqual(memberChangePlan(grace, row, 'ws_support', 'viewer', unread, NOW), { problem: MEMBER_CHANGE_STALE }, '/me not read');
    // A role given there since, below the one the row shows, which a demotion would take away unseen; one given elsewhere is no matter.
    assert.deepEqual(memberChangePlan({ ...grace, assignments: [...grace.assignments, { ...assignment('workspace_viewer', 'ws_support'), changeable: true }] }, row, 'ws_support', 'viewer', scoped, NOW), { problem: MEMBER_CHANGE_STALE });
    assert.ok('body' in memberChangePlan({ ...grace, assignments: [...grace.assignments, assignment('workspace_developer', 'ws_search')] }, row, 'ws_support', 'viewer', everything, NOW));
  });

  describe('the access editor', () => {
    const withOrgAdmin = user('usr_dana', [...dana.assignments, provider('admin', null)]);
    const entries = accessEntriesOf(withOrgAdmin);
    const [inSupport, inSandbox] = entries as [AccessEntry, AccessEntry];






    it('refuses a save when a workspace role it shows ends while it is open, rather than clearing it in place of the role chosen', () => {
      const STARTED = Date.UTC(2026, 8, 29, 11);
      const SAVED = Date.UTC(2026, 8, 29, 15);
      const ending = user('usr_ending', [assignment('member', null), assignment('workspace_developer', 'ws_support', 'manual', '2026-09-29T14:00:00.000Z')]);
      const [inSupportNow] = accessEntriesOf(ending) as [AccessEntry];
      assert.deepEqual(accessEditPlan(ending, ending, 'member', [{ ...inSupportNow, role: 'admin' }], everything, SAVED, STARTED), { problem: ACCESS_EDIT_STALE });
      assert.ok('body' in accessEditPlan(ending, ending, 'member', [{ ...inSupportNow, role: 'admin' }], everything, STARTED, STARTED));
      // The Members tab's row is a running role, so one that has ended since is a changed row.
      const row = membersOf([ending], 'ws_support', STARTED)[0]!;
      const offered = { ...ending, assignments: ending.assignments.map((role) => ({ ...role, changeable: true })) };
      assert.deepEqual(memberChangePlan(offered, row, 'ws_support', 'admin', everything, SAVED), { problem: MEMBER_CHANGE_STALE });
    });


    it('refuses a save when a role was given since in a place it changes, which it would take away unseen, and not for one elsewhere', () => {
      const edited = [{ ...inSupport, role: 'viewer' as const }, inSandbox];
      const since = { assignments: [...withOrgAdmin.assignments, assignment('workspace_developer', 'ws_support')] };
      assert.deepEqual(accessEditPlan(withOrgAdmin, since, 'member', edited, everything, NOW, NOW), { problem: ACCESS_EDIT_STALE });
      // The editor shows every workspace's role by hand, so a provider's, given elsewhere.
      const elsewhere = { assignments: [...withOrgAdmin.assignments, provider('workspace_developer', 'ws_acme')] };
      assert.ok('body' in accessEditPlan(withOrgAdmin, elsewhere, 'member', edited, everything, NOW, NOW));
    });

    it('gives nothing by hand that only a running provider\'s grant holds in that place, which the route would take for the provider\'s', () => {
      const provided = user('usr_provided', [provider('member', null), assignment('workspace_admin', 'ws_support'), provider('workspace_developer', 'ws_support')]);
      assert.equal(accessOrgRoleOf(provided, NOW), null);
      const [admin] = accessEntriesOf(provided) as [AccessEntry];
      assert.equal(accessEditBody(provided, 'member', [admin], everything, NOW, NOW), null, 'the provider\'s org role');
      assert.equal(accessEditBody(provided, null, [{ ...admin, role: 'developer' }], everything, NOW, NOW), null, 'the provider\'s role in Support');
      assert.deepEqual(accessEditPlan(provided, provided, 'member', [admin], everything, NOW, NOW), { problem: ACCESS_EDIT_PROVIDED });
      // Another role, or one whose provider's grant has ended, it gives.
      assert.deepEqual(named(accessEditBody(provided, 'viewer', [admin], everything, NOW, NOW)), { roles: [['member', null, null], ['viewer', null, null]], places: [null] });
      const lapsed = user('usr_provided', [{ ...provider('member', null), expiresAt: ENDED }]);
      assert.deepEqual(named(accessEditBody(lapsed, 'member', [], everything, NOW, NOW)), { roles: [['member', null, null]], places: [null] });
      // A role given by hand there that has ended is no role by hand: the provider's grant still holds it alone.
      const expiredTwin = user('usr_provided', [provider('member', null), assignment('member', null, 'manual', ENDED)]);
      assert.equal(accessOrgRoleOf(expiredTwin, NOW), null);
      assert.equal(accessEditBody(expiredTwin, 'member', [], everything, NOW, NOW), null);
      assert.deepEqual(accessEditPlan(expiredTwin, expiredTwin, 'member', [], everything, NOW, NOW), { problem: ACCESS_EDIT_PROVIDED });
    });


    it('saves no more than one write carries, and says so', () => {
      const added = (count: number) => Array.from({ length: count }, (_, index): AccessEntry => ({ workspaceId: `ws_${index}`, role: 'viewer', expiresAt: null, assignmentId: null }));
      const nobody = user('usr_new', []);
      const most = accessEditBody(nobody, null, added(64), everything, NOW, NOW)!;
      assert.equal(roleChangeFits(most), true);
      assert.equal(roleChangeFits(accessEditBody(nobody, null, added(65), everything, NOW, NOW)!), false);
      assert.equal(roleChangeFits(accessEditBody(nobody, 'member', added(64), everything, NOW, NOW)!), false, 'the organisation is a place too');
      assert.deepEqual(accessEditPlan(nobody, nobody, null, added(65), everything, NOW, NOW), { problem: ACCESS_EDIT_TOO_LARGE });
      assert.ok('body' in accessEditPlan(nobody, nobody, null, added(64), everything, NOW, NOW));
      // Taking away workspaces where three roles by hand have ended beside two providers' Viewer grants: few places and
      // roles to keep, but five roles each that it expects.
      const crowded = (count: number) => user('usr_crowded', Array.from({ length: count }, (_, index) => {
        const workspaceId = `ws_${index}`;
        return [
          assignment('workspace_admin', workspaceId, 'manual', ENDED),
          assignment('workspace_developer', workspaceId, 'manual', ENDED),
          assignment('workspace_viewer', workspaceId, 'manual', ENDED),
          { ...assignment('workspace_viewer', workspaceId, 'idp'), id: `rol_dex_${index}` },
          { ...assignment('workspace_viewer', workspaceId, 'idp'), id: `rol_okta_${index}`, providerId: 'okta' },
        ];
      }).flat());
      const takenAway = (person: UserView) => accessEditPlan(person, person, null, [], everything, NOW, NOW);
      assert.deepEqual(takenAway(crowded(52)), { problem: ACCESS_EDIT_TOO_LARGE });
      const fits = takenAway(crowded(51));
      assert.ok('body' in fits);
      assert.deepEqual([fits.body.places?.length, fits.body.assignments.length, fits.body.expected?.length], [51, 51, 255]);
    });




    it('sends nothing unless the dashboard sees the reader manage every role, which only someone who may edit them all does', () => {
      assert.equal(accessEditBody(withOrgAdmin, 'member', entries, unread, NOW, NOW), null, '/me not read');
      assert.equal(accessEditBody(withOrgAdmin, 'member', entries, scoped, NOW, NOW), null);
      const bob = recordedMe('orgAdmin');
      assert.equal(accessEditable(bob, withOrgAdmin), true);
      assert.equal(accessEditable(parseMe({ object: 'principal', kind: 'master', permissions: [], grants: null }), withOrgAdmin), true);
      assert.equal(accessEditable(bob, { status: 'deprovisioned' }), false);
      assert.equal(accessEditable(null, withOrgAdmin), false);
      assert.equal(accessEditable(recordedMe('workspaceAdmin'), withOrgAdmin), false);
      assert.equal(accessEditable(recordedMe('orgViewer'), withOrgAdmin), false);
      // Who manages everyone but reads only some people's roles is not shown all a place holds.
      assert.equal(accessEditable({ ...bob, installPermissions: bob.installPermissions.filter((permission) => permission !== 'users.read') }, withOrgAdmin), false);
    });

    it('saves on the person as just read, and refuses when what it started from changed since', () => {
      assert.deepEqual(accessEditPlan(withOrgAdmin, withOrgAdmin, 'viewer', entries, everything, NOW, NOW), { body: accessEditBody(withOrgAdmin, 'viewer', entries, everything, NOW, NOW) });
      const stale = [
        { assignments: withOrgAdmin.assignments.map((role) => (role.id === 'rol_member_org' ? { ...role, expiresAt: null } : role)) },
        { assignments: withOrgAdmin.assignments.filter((role) => role.id !== 'rol_workspace_admin_ws_support') },
        { assignments: [...withOrgAdmin.assignments, assignment('workspace_viewer', 'ws_acme')] },
      ];
      for (const fresh of stale) assert.deepEqual(accessEditPlan(withOrgAdmin, fresh, 'viewer', entries, everything, NOW, NOW), { problem: ACCESS_EDIT_STALE });
      // A role granted since in a place it does not touch is not in the change, which the route leaves it beside.
      const granted = { assignments: [...withOrgAdmin.assignments, provider('workspace_viewer', 'ws_acme')] };
      assert.deepEqual(named((accessEditPlan(withOrgAdmin, granted, 'viewer', entries, everything, NOW, NOW) as { body: RoleAssignmentsBody }).body)?.places, [null]);
      assert.deepEqual(accessEditPlan(withOrgAdmin, withOrgAdmin, 'member', entries, unread, NOW, NOW), { problem: ACCESS_EDIT_STALE });
    });
  });
});

describe('the user drawer and offboarding', () => {


  it("mints a person's first key where they may hold keys of their own, and asks which when that is several", () => {
    const scoped = parseWorkspaceFlags({ stage: 'scoped', switcher: true });
    const team = parseWorkspaceFlags(TEAM_FLAGS);
    const where = (reader: string, remembered: string | null, flags: WorkspaceFlags = scoped, chosen: string | null = null) => firstKeyOwner(recordedMe(reader), flags, remembered, chosen);
    const workspaceOf = (owner: ReturnType<typeof firstKeyOwner>) => (owner !== undefined && 'workspaceId' in owner ? owner.workspaceId : undefined);
    const choicesOf = (owner: ReturnType<typeof firstKeyOwner>) => (owner !== undefined && 'choose' in owner ? [...owner.choose].sort() : undefined);
    // Dan develops in Search and only views Support: Search, whatever this browser last opened, never the Default workspace, where he holds no role.
    for (const remembered of [null, 'org', 'ws_support', 'ws_default', 'ws_search']) {
      assert.deepEqual(where('developerAndViewer', remembered), { kind: 'personal', userId: DAN, workspaceId: 'ws_search' }, `remembered ${remembered}`);
    }
    assert.equal(workspaceOf(where('workspaceAdmin', null)), 'ws_support', 'an admin of Support alone');
    // Grace develops in Search and Support: the one she last opened, else she is asked; her choice wins, but only within her reach.
    assert.equal(workspaceOf(where('developerOfTwo', 'ws_support')), 'ws_support');
    for (const remembered of [null, 'org', 'ws_default']) assert.deepEqual(choicesOf(where('developerOfTwo', remembered)), ['ws_search', 'ws_support'], `remembered ${remembered}`);
    assert.equal(workspaceOf(where('developerOfTwo', 'ws_support', scoped, 'ws_search')), 'ws_search');
    assert.deepEqual(choicesOf(where('developerOfTwo', null, scoped, 'ws_default')), ['ws_search', 'ws_support']);
    // Locked to one workspace: that one.
    assert.equal(workspaceOf(where('developerOfTwo', 'ws_other', parseWorkspaceFlags({ stage: 'scoped', lockedWorkspaceId: 'ws_support' }))), 'ws_support');
    // An org Admin reaches every workspace: the one selected in the sidebar, else the Default one, named.
    assert.equal(workspaceOf(where('orgAdmin', 'ws_search', team)), 'ws_search');
    for (const remembered of [null, 'all']) assert.equal(workspaceOf(where('orgAdmin', remembered, team)), 'ws_default', `remembered ${remembered}`);
    assert.equal(workspaceOf(where('orgAdmin', null, parseWorkspaceFlags(SOLO_FLAGS))), 'ws_default');
    // A developer of Default and of Search is asked, Default among the choices; a developer of Default alone goes there.
    const developerIn = (...workspaceIds: string[]) => ({ kind: 'user', id: 'usr_sam', grants: [{ permissions: ['inference_keys.manage'], scope: { workspaceIds, self: true } }] });
    assert.deepEqual(choicesOf(firstKeyOwner(developerIn('ws_default', 'ws_search'), scoped, null)), ['ws_default', 'ws_search']);
    assert.equal(workspaceOf(firstKeyOwner(developerIn('ws_default', 'ws_search'), scoped, 'ws_search')), 'ws_search', 'the one they last opened');
    assert.equal(workspaceOf(firstKeyOwner(developerIn('ws_default'), scoped, null)), 'ws_default');
    // Reaching nowhere (an org Viewer, a member with no workspace role), there is nothing to choose.
    assert.deepEqual(choicesOf(where('orgViewer', null, team)), []);
    assert.deepEqual(choicesOf(where('member', null)), []);
    // The master key holds no personal key: its first key is nobody's, in the selected workspace, else the Default one.
    const masterKey = { kind: 'master', id: null };
    assert.deepEqual(firstKeyOwner(masterKey, parseWorkspaceFlags(SOLO_FLAGS), null), { kind: 'none', userId: null, workspaceId: 'ws_default' });
    assert.deepEqual(firstKeyOwner(masterKey, team, 'ws_search'), { kind: 'none', userId: null, workspaceId: 'ws_search' }, 'the workspace on screen');
    assert.deepEqual(firstKeyOwner(masterKey, team, ALL_WORKSPACES), { kind: 'none', userId: null, workspaceId: 'ws_default' }, 'all workspaces names none');
    // Asked, the first-key flow names no owner yet, and its key keeps its template.
    const asked = firstKeyDefaultsFor(recordedMe('developerOfTwo'), scoped, null);
    assert.equal(asked.owner, undefined);
    assert.deepEqual([...(asked.choose ?? [])].sort(), ['ws_search', 'ws_support']);
    assert.equal(asked.template?.id, TEMPLATE_IDS.codingAgent);
    assert.deepEqual(firstKeyDefaultsFor(recordedMe('developerOfTwo'), scoped, null, 'ws_search').owner, { kind: 'personal', userId: GRACE, workspaceId: 'ws_search' });
  });

  it("sends a person's own API key from the create-key drawer only once they have chosen its workspace, when they were asked", () => {
    const scoped = parseWorkspaceFlags({ stage: 'scoped', switcher: true });
    const grace = recordedMe('developerOfTwo');
    const form = { name: ' My key ', description: '', allowedModels: ['fast'], expiry: { expiresIn: '30d' }, rpm: '' } as const;
    const sent = (spec: ReturnType<typeof inferenceKeyRequest>) => (spec === null ? null : JSON.parse(spec.body!));
    // Grace develops in Search and Support and opened neither: asked, and nothing is sent, where it would land in Default and be refused.
    assert.equal(inferenceKeyRequest(form, { kind: 'me' }, 'user', firstKeyDefaultsFor(grace, scoped, null)), null);
    for (const workspaceId of ['ws_search', 'ws_support']) {
      const spec = inferenceKeyRequest(form, { kind: 'me' }, 'user', firstKeyDefaultsFor(grace, scoped, null, workspaceId));
      assert.deepEqual(sent(spec), { name: 'My key', allowedModels: ['fast'], expiresIn: '30d', owner: { kind: 'personal', userId: GRACE, workspaceId } });
      assert.equal(spec?.sessionOnly, undefined, 'her own key, which her own access token may make from a script too');
    }
    // Dan has one workspace to mint in: his key names it, unasked.
    assert.deepEqual(sent(inferenceKeyRequest(form, { kind: 'me' }, 'user', firstKeyDefaultsFor(recordedMe('developerAndViewer'), scoped, null)))?.owner, { kind: 'personal', userId: DAN, workspaceId: 'ws_search' });
    // A key nobody holds, or one offered to a person, is not a person's own: never waits for a workspace.
    const team = firstKeyDefaultsFor(recordedMe('orgAdmin'), parseWorkspaceFlags(TEAM_FLAGS), null);
    assert.deepEqual(sent(inferenceKeyRequest({ ...form, rpm: '60' }, { kind: 'nobody' }, 'user', team)), { name: 'My key', allowedModels: ['fast'], expiresIn: '30d', owner: { kind: 'none', userId: null, workspaceId: null }, limits: { rpm: 60 } });
    assert.deepEqual(sent(inferenceKeyRequest(form, { kind: 'offer', userId: GRACE }, 'user', team)), { name: 'My key', allowedModels: ['fast'], expiresIn: '30d', owner: { kind: 'personal', userId: GRACE, workspaceId: null }, secretless: true });
    // Nothing is sent without a name, a model or a valid expiry.
    const placed = firstKeyDefaultsFor(grace, scoped, null, 'ws_search');
    for (const missing of [{ name: ' ' }, { allowedModels: [] }, { expiry: null }]) assert.equal(inferenceKeyRequest({ ...form, ...missing }, { kind: 'me' }, 'user', placed), null, JSON.stringify(missing));
    assert.deepEqual(sent(inferenceKeyRequest({ ...form, allowedModels: null }, { kind: 'me' }, 'user', placed))?.allowedModels, null, 'every model, an explicit choice');
  });

  it('offers to create a key only for a holder the gateway lets the caller mint for', () => {
    const me = (kind: 'user' | 'master' | 'management_key', grants: readonly GrantStatementView[] | null, id: string | null = kind === 'user' ? 'usr_me' : null) => ({ kind, id, grants });
    const locked = (workspaceId: string) => firstKeyDefaultsFor({ kind: 'user', id: 'usr_me' }, parseWorkspaceFlags({ stage: 'scoped', lockedWorkspaceId: workspaceId }), null);
    const may = (who: ReturnType<typeof me>, type: 'inference' | 'management', personal: boolean, holder: KeyHolderChoice, defaults = locked('ws_atlas')) => mayCreateKey(who, type, personal, holder, defaults);
    // The holders each page offers.
    assert.deepEqual(createKeyHolders('user', false, true), ['me', 'nobody', 'offer']);
    assert.deepEqual(createKeyHolders('master', false, true), ['nobody', 'offer']);
    assert.deepEqual([createKeyHolders('user', true, false), createKeyHolders('user', false, false)], [['me'], ['nobody']]);
    assert.deepEqual(createKeyOwner({ kind: 'nobody' }, 'user', locked('ws_atlas')), { kind: 'none', userId: null, workspaceId: null });
    assert.deepEqual(createKeyOwner({ kind: 'offer', userId: 'usr_sam' }, 'user', locked('ws_atlas')), { kind: 'personal', userId: 'usr_sam', workspaceId: null });
    // An org viewer holds no key-management grant but over their own access tokens: no API key, no admin key, their own token.
    const viewer = me('user', [{ permissions: ['inference_keys.read', 'management_keys.read'], scope: {} }, { permissions: ['management_keys.read', 'management_keys.manage'], scope: { self: true } }]);
    assert.deepEqual([may(viewer, 'inference', false, { kind: 'nobody' }), may(viewer, 'inference', false, { kind: 'me' }), may(viewer, 'management', false, { kind: 'nobody' })], [false, false, false]);
    assert.equal(may(viewer, 'management', true, { kind: 'me' }), true, 'an access token of their own');
    // Atlas's admin: their own key in Atlas, nobody's or an offered key only in a workspace they run (the Default one is not), and no org admin key.
    const admin = me('user', [{ permissions: ['inference_keys.manage', 'management_keys.manage'], scope: { workspaceIds: ['ws_atlas'] } }]);
    assert.deepEqual([may(admin, 'inference', false, { kind: 'me' }), may(admin, 'inference', false, { kind: 'nobody' }), may(admin, 'inference', false, { kind: 'offer', userId: 'usr_sam' })], [true, false, false]);
    assert.equal(may(admin, 'management', false, { kind: 'nobody' }), false);
    // A developer: their own key where they develop, nobody else's.
    const developer = me('user', [{ permissions: ['inference_keys.manage'], scope: { workspaceIds: ['ws_atlas'], self: true } }]);
    assert.deepEqual([may(developer, 'inference', true, { kind: 'me' }), may(developer, 'inference', false, { kind: 'nobody' })], [true, false]);
    assert.equal(may(developer, 'management', true, { kind: 'me' }), false, 'no org role, so no access token');
    // An org admin, anywhere; the master key, everything; an admin key scoped to Atlas, a key nobody holds there.
    const owner = me('user', [{ permissions: ['inference_keys.manage', 'management_keys.manage'], scope: {} }]);
    assert.deepEqual([may(owner, 'inference', false, { kind: 'nobody' }), may(owner, 'inference', false, { kind: 'offer', userId: 'usr_sam' }), may(owner, 'management', false, { kind: 'nobody' })], [true, true, true]);
    const scopedKey = me('management_key', [{ permissions: ['inference_keys.manage'], scope: { workspaceIds: ['ws_atlas'] } }], 'mk_1');
    const keyDefaults = firstKeyDefaultsFor(scopedKey, parseWorkspaceFlags(SOLO_FLAGS), null);
    assert.deepEqual([may(scopedKey, 'inference', false, { kind: 'nobody' }, keyDefaults), may(scopedKey, 'inference', false, { kind: 'offer', userId: 'usr_sam' }, keyDefaults)], [true, false]);
    assert.equal(mayCreateKey(null, 'inference', false, { kind: 'nobody' }, undefined), false);
    // With no owner to send (the features not read yet, or an admin key whose grants reach no workspace) the gateway's own: the caller's key, or for anyone else one nobody holds, in the Default workspace.
    assert.equal(mayCreateKey(owner, 'inference', true, { kind: 'me' }, undefined), true);
    assert.equal(mayCreateKey(admin, 'inference', true, { kind: 'me' }, undefined), false, 'Atlas\'s admin, whose key would land in the Default workspace');
    assert.equal(mayCreateKey(me('master', null), 'inference', false, { kind: 'nobody' }, {}), true);
    const peopleKey = me('management_key', [{ permissions: ['inference_keys.manage'], scope: { userIds: ['usr_sam'] } }], 'mk_2');
    assert.deepEqual(firstKeyDefaultsFor(peopleKey, parseWorkspaceFlags(SOLO_FLAGS), null), {}, 'its grants reach no workspace');
    assert.deepEqual([mayCreateKey(peopleKey, 'inference', false, { kind: 'nobody' }, {}), mayCreateKey(peopleKey, 'inference', false, { kind: 'offer', userId: 'usr_sam' }, {})], [false, true]);
  });

  it('offers Create on a key list only to recorded readers the gateway lets mint that key: an org Viewer an access token, never an API key', () => {
    // A person's own API key lands where their one workspace is; Account's access token is theirs; the API keys and Automation pages' keys are nobody's.
    const creates = (reader: string, workspaceId: string | null) => {
      const who = recordedMe(reader);
      const defaults = firstKeyDefaultsFor(who, parseWorkspaceFlags(workspaceId === null ? TEAM_FLAGS : { stage: 'scoped', lockedWorkspaceId: workspaceId }), null);
      return [mayCreateKey(who, 'inference', true, { kind: 'me' }, defaults), mayCreateKey(who, 'management', true, { kind: 'me' }, defaults), mayCreateKey(who, 'inference', false, { kind: 'nobody' }, defaults), mayCreateKey(who, 'management', false, { kind: 'nobody' }, defaults)];
    };
    assert.deepEqual(creates('orgViewer', null), [false, true, false, false], 'an org Viewer mints access tokens only');
    assert.deepEqual(creates('member', null), [false, true, false, false]);
    assert.deepEqual(creates('developer', 'ws_search'), [true, true, false, false], 'a developer, their own key where they develop');
    assert.deepEqual(creates('developerOfTwo', null), [true, true, false, false], 'a developer of two workspaces, their own key in the one they choose');
    assert.deepEqual(creates('workspaceAdmin', 'ws_support'), [true, true, false, false], 'nothing of the organisation\'s');
    assert.deepEqual(creates('orgAdmin', null), [true, true, true, true]);
  });

  it('offers a key only to people who may hold one where it lands, as the gateway judges them', () => {
    const person = (assignments: readonly ReturnType<typeof assignment>[]) => user('usr_sam', assignments);
    assert.equal(holdsKeysIn(person([assignment('owner', null)]), 'ws_default', NOW), true, 'an org owner, anywhere');
    assert.equal(holdsKeysIn(person([assignment('admin', null)]), 'ws_atlas', NOW), true, 'an org admin, anywhere');
    assert.equal(holdsKeysIn(person([assignment('viewer', null), assignment('member', null)]), 'ws_default', NOW), false, 'an org viewer or member holds none');
    assert.equal(holdsKeysIn(person([assignment('workspace_admin', 'ws_atlas')]), 'ws_atlas', NOW), true);
    assert.equal(holdsKeysIn(person([assignment('workspace_developer', 'ws_atlas')]), 'ws_atlas', NOW), true);
    assert.equal(holdsKeysIn(person([assignment('workspace_developer', 'ws_atlas')]), 'ws_default', NOW), false, 'only in their workspace');
    assert.equal(holdsKeysIn(person([assignment('workspace_viewer', 'ws_default')]), 'ws_default', NOW), false, 'a viewer holds none');
    assert.equal(holdsKeysIn(person([assignment('workspace_developer', 'ws_default', 'manual', '2026-01-01T00:00:00.000Z')]), 'ws_default', NOW), false, 'a role that has ended');
  });


  it("mints an admin key's first key as one nobody holds, in a workspace its grants reach", () => {
    const team = parseWorkspaceFlags({ stage: 'team', switcher: true });
    const admin = (scope: Record<string, unknown>) => ({ kind: 'management_key', id: 'mk_support', grants: [{ permissions: ['inference_keys.manage'], scope }] });
    // Scoped to Support: named there, since a mint that named none would land in Default and be refused.
    const support = firstKeyDefaultsFor(admin({ workspaceIds: ['ws_support'] }), team, 'ws_search');
    assert.deepEqual(support, { owner: { kind: 'none', userId: null, workspaceId: 'ws_support' } }, 'no template: the Coding agent one is a person\'s own');
    const mint = JSON.parse(controlRequests.createInferenceKey(firstKeyDraft({ name: 'Claude Code', now: NOW, owner: support.owner })).body!);
    assert.deepEqual(mint.owner, { kind: 'none', userId: null, workspaceId: 'ws_support' });
    // Previewed as a workspace key, which the same policy holds, at the one-click 30 days.
    const nobody = firstKeyPreview(support.owner)!;
    assert.equal(nobody.url, '/control/v1/workspaces/ws_support/key-preview');
    assert.deepEqual(JSON.parse(nobody.body!), { owner: 'workspace', allowedModels: null, expiresIn: '30d' });
    // Reaching Default, or every workspace, it mints there.
    assert.deepEqual(firstKeyOwner(admin({ workspaceIds: ['ws_support', 'ws_default'] }), team, null), { kind: 'none', userId: null, workspaceId: 'ws_default' });
    assert.deepEqual(firstKeyOwner(admin({}), team, null), { kind: 'none', userId: null, workspaceId: 'ws_default' });
    // The selected workspace when its grants reach it; else as if none were selected.
    assert.deepEqual(firstKeyOwner(admin({}), team, 'ws_search'), { kind: 'none', userId: null, workspaceId: 'ws_search' });
    assert.deepEqual(firstKeyOwner(admin({ workspaceIds: ['ws_support', 'ws_default'] }), team, 'ws_support'), { kind: 'none', userId: null, workspaceId: 'ws_support' });
    assert.deepEqual(firstKeyOwner(admin({ workspaceIds: ['ws_support', 'ws_default'] }), team, 'ws_search'), { kind: 'none', userId: null, workspaceId: 'ws_default' });
    assert.deepEqual(firstKeyOwner(admin({}), team, ALL_WORKSPACES), { kind: 'none', userId: null, workspaceId: 'ws_default' });
    // Reaching no unowned key, it names no owner (and `firstKeyMode` offers no one-click key).
    assert.equal(firstKeyOwner(admin({ userIds: ['usr_dan'] }), team, null), undefined);
    // A person's first key keeps its template.
    assert.equal(firstKeyDefaultsFor(recordedMe('orgAdmin'), team, null).template?.id, TEMPLATE_IDS.codingAgent);
    // Its preview sends no expiry, so the template's lifetime is the one the gateway ends sooner where it must.
    assert.deepEqual(JSON.parse(firstKeyPreview({ kind: 'personal', workspaceId: 'ws_search' })!.body!), { templateId: TEMPLATE_IDS.codingAgent, owner: 'personal', allowedModels: null });
    assert.deepEqual(firstKeyDefaultsFor({ kind: 'master', id: null }, team, 'ws_search'), { owner: { kind: 'none', userId: null, workspaceId: 'ws_search' } });
  });
});

describe('the create-key drawer', () => {
  it('says on the closed Advanced line what a new key gets', () => {
    assert.equal(advancedSummary({ expiresIn: 'never' }, '', '', 'month'), 'Advanced · never expires · no request limit · no budget');
    assert.equal(advancedSummary({ expiresIn: '30d' }, '60', '50', 'month'), 'Advanced · expires in 30 days · 60 requests a minute · a budget of $50.00 a month');
    assert.equal(advancedSummary({ expiresIn: 'never' }, '', '12.5', 'total'), 'Advanced · never expires · no request limit · a budget of $12.50 in total');
    assert.equal(advancedSummary(null, '', 'fifty', 'month'), 'Advanced · choose when it expires · no request limit · no budget', 'what is not an amount is not a budget');
    assert.equal(advancedSummary({ expiresAt: '2026-12-01T00:00:00.000Z' }, '', '', 'month'), 'Advanced · expires Dec 1, 2026 00:00 UTC · no request limit · no budget');
    assert.deepEqual(soloVocabularyViolations(advancedSummary({ expiresIn: 'never' }, '', '', 'month')), []);
  });
});
