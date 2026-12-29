// The user-management UI kit's rules, without a browser: what the sidebar
// shows at each tier, the words a solo install never reads, what a reader may
// do with each key and person (read from the gateway's own recorded replies)
// and when that is read again, how a key's status reads, what the key lists'
// filters send and keep in the address, the expiry and rotation choices, the
// snippets a new key comes with, a key's own budgets and what changing them
// says, and the geometry the charts and meters draw.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'vitest';
import { classifyAccessToken, formatAccessToken, parseAccessToken } from '../access-token-grammar.js';
import { agentSetup, agentSetupModels } from '../agent-configs.js';
import { SIGN_IN_ERROR_CODES } from '../sign-in-error-codes.js';
import type { RequestSpec } from '../client.js';
import type { BudgetView, GrantStatementView, KeyOwnerView, KeyType, KeyView, MeView, OffboardingPlanView, SubjectLimitsView, UserView } from './shared-dto.js';
import {
  ADJUSTMENT_REASONS,
  FOUNDATION_NAV,
  KEY_BUDGETS_INTRO,
  KEY_BUDGET_TRIED_AFTER_END,
  NO_KEY_FILTERS,
  assignmentsAdminGrade,
  budgetMeter,
  buildKeySnippets,
  capabilityReadKey,
  capabilityValue,
  controlCurl,
  controlErrorText,
  controlRequests,
  customExpiry,
  defaultOffboardingChoices,
  deprovisionDecision,
  deriveKeyDisplayStatus,
  disclosureFor,
  effectiveLimitProvenance,
  expiryPresets,
  FirstKeyUnavailable,
  firstKeyDraft,
  firstKeyMode,
  fitPresets,
  grantsDigest,
  keyBudgetCredit,
  keyBudgetRaiseNote,
  budgetSetAgainText,
  keyBudgetRemoveText,
  keyBudgetReplaces,
  keyBudgetReset,
  keyBudgetResetText,
  keyBudgetText,
  keyBudgetWindowEndedText,
  keyBudgetWindowHint,
  keyDrawerActions,
  keyFiltersOf,
  keysStillWorkingHref,
  keysStillWorkingText,
  keyFiltersSet,
  keyListFiltersOf,
  leastPreset,
  meAllows,
  meterTone,
  navEntryActive,
  navFor,
  navGroups,
  newIdempotencyKey,
  offboardingClose,
  offboardingIncomplete,
  offboardingUncopied,
  ownKeyBudgets,
  personBudgetPlaces,
  parseReply,
  parseAuthConfig,
  parseAuthFragment,
  parseBudgetList,
  parseSubjectLimits,
  primaryBudget,
  parseCatalogueModels,
  parseFeatures,
  parseKey,
  parseMe,
  parseMintedKey,
  parseOffboardingPlan,
  parsePermissionCatalog,
  parseReprice,
  parseUnpricedUsage,
  estimateUnpricedCost,
  unpricedModelName,
  unpricedOf,
  unpricedPriceHref,
  spendInWords,
  estimatedCallsText,
  ratesInWords,
  parseSessionEstablished,
  parseUser,
  loopbackLink,
  passwordLength,
  passwordTooShort,
  pastedTokenLookup,
  presetReachText,
  principalLabel,
  readAuthConfigProbe,
  readSessionContext,
  revealExpiryNote,
  saveStoredIn,
  unownedKeyReach,
  seriesChartModel,
  seriesWindowFor,
  sessionOnly,
  setsKeyBudgets,
  signInErrorMessage,
  snippetModels,
  homeFeaturesFor,
  soloVocabularyViolations,
  MASTER_KEY_EXPLAINER,
  usageDimensionLabel,
  usageDimensions,
  statusAction,
  userDrawerActions,
  userDrawerInitialTab,
  userDrawerTabs,
  UserManagementShapeError,
  withPersonSeen,
  type NavContext,
  type UserDrawerActions,
} from './shared.js';
import { ROUTER_PREFIX } from '../model-choice.js';

const NOW = Date.UTC(2026, 8, 29, 12);
const KEY_ID = '01J9ZX0000000000000000KEY1';
const SECRET = 'a'.repeat(43);

function key(overrides: Partial<KeyView> = {}): KeyView {
  return {
    type: 'inference',
    id: KEY_ID,
    name: 'ci',
    description: null,
    preview: `tokedex_ik_${KEY_ID}_…`,
    status: 'active',
    owner: { kind: 'none', userId: null, workspaceId: null },
    allowedModels: null,
    allowedProviders: null,
    grants: null,
    preset: null,
    rpm: null,
    tags: [],
    heldBy: null,
    createdAt: new Date(NOW - 86_400_000).toISOString(),
    createdBy: null,
    expiresAt: null,
    disabledAt: null,
    revokedAt: null,
    revokedReason: null,
    lastUsedAt: null,
    secrets: [{ generation: 0, state: 'current', createdAt: null, notAfter: null, lastUsedAt: null }],
    ...overrides,
  };
}

function um(overrides: Partial<NonNullable<NavContext['userManagement']>> = {}): NavContext {
  const permissions = overrides.permissions ?? new Set(['catalogue.read', 'credentials.read', 'inference_keys.read', 'playground.use', 'traces.read', 'usage.read', 'audit.read', 'users.read', 'pricing.read']);
  return {
    userManagement: {
      principal: 'master',
      permissions,
      // Held install-wide unless a test says otherwise.
      installPermissions: permissions,
      scope: null,
      ...overrides,
    },
  };
}

// Every module here, so a module added beside them needs no edit here, and
// the two leaves they share with `client.ts`: the client kit, which imports
// nothing at runtime, and the model choice, which imports only the generated
// example models, which import nothing. The modules beside shared.ts may also
// import what Add to Slack names on both sides, a leaf that imports nothing
// either (`alerts.test.ts`).
describe('purity', () => {
  const directory = new URL('./', import.meta.url);
  const modules = readdirSync(directory).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'));
  const KIT = '../client-kit.ts';
  const MODEL_CHOICE = '../model-choice.ts';
  const AGENT_CONFIGS = '../agent-configs.ts';
  const EXAMPLE_MODELS = '../example-models.generated.ts';
  const SLACK_INSTALL_CODES = '../alert-slack-install-codes.js';
  const LEAVES = ['../client-kit.js', '../model-choice.js', '../agent-configs.js'];
  const runtimeImports = (name: string): readonly string[] => (name === KIT || name === EXAMPLE_MODELS ? []
    : name === MODEL_CHOICE ? ['./example-models.generated.js']
    : name === AGENT_CONFIGS ? ['./model-choice.js']
      : name === 'shared.ts' ? LEAVES
        : [...LEAVES, './shared.js', SLACK_INSTALL_CODES]);


  for (const name of [...modules, KIT, MODEL_CHOICE, EXAMPLE_MODELS, AGENT_CONFIGS]) {
    it(`${name}: no DOM, fetch or Node, and runtime imports only from: ${runtimeImports(name).join(', ') || 'none'}`, () => {
      const source = readFileSync(new URL(name, directory), 'utf8');
      const imports = [...source.matchAll(/^import\s+(type\s+)?[^;]+?\s+from\s+'([^']+)';/gm)];
      assert.equal(imports.length, source.match(/^import\b/gm)?.length ?? 0, 'an import this check cannot read');
      for (const [statement, typeOnly, from] of imports) {
        if (typeOnly !== undefined) continue;
        assert.ok(from !== undefined && runtimeImports(name).includes(from), `a runtime import: ${statement}`);
      }
      // Prose may say "the features document"; only code is held to it.
      const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      assert.doesNotMatch(code, /\b(?:window|document|localStorage|sessionStorage|fetch|process|Buffer|require)\s*[.(]/);
    });
  }
});

describe('navigation', () => {
  it('marks the entry for the page shown, the root only on itself', () => {
    assert.equal(navEntryActive({ href: '/providers/' }, '/providers'), true);
    assert.equal(navEntryActive({ href: '/providers/' }, '/providers-archive'), false);
    assert.equal(navEntryActive({ href: '/' }, '/'), true);
    assert.equal(navEntryActive({ href: '/' }, '/providers'), false);
  });



  it('leads a reader of people to Members at every tier, and shows only what a principal may read', () => {
    assert.ok(navFor(um()).some((entry) => entry.id === 'people' && entry.href === '/members/'));
    const viewer = navFor(um({ principal: 'user', permissions: new Set(['usage.read', 'inference_keys.read']) }));
    // A reader of their own usage finds their own requests in Observability.
    assert.deepEqual(viewer.map((entry) => entry.id), ['home', 'observability', 'usage', 'api-keys', 'docs']);
  });

  it('leads only an install-wide reader to the audit log and the workspaces, and every reader of usage to Observability', () => {
    // An audit read held in one workspace, as a workspace admin's audit.read is, leads nowhere; their people do.
    const workspaceAdmin = um({ principal: 'user', permissions: new Set(['catalogue.read', 'workspaces.read', 'users.read', 'usage.read', 'audit.read', 'traces.read']), installPermissions: new Set(['catalogue.read']) });
    assert.deepEqual(navFor(workspaceAdmin).map((entry) => entry.id), ['home', 'observability', 'usage', 'settings', 'models', 'people', 'docs']);
    const orgViewer = um({ principal: 'user', permissions: new Set(['catalogue.read', 'workspaces.read', 'users.read', 'usage.read', 'audit.read']), installPermissions: new Set(['catalogue.read', 'workspaces.read', 'users.read', 'usage.read', 'audit.read']) });
    assert.deepEqual(navFor(orgViewer).map((entry) => entry.id), ['home', 'observability', 'usage', 'settings', 'models', 'workspaces', 'people', 'audit', 'docs']);
    assert.deepEqual(FOUNDATION_NAV.filter((entry) => entry.installWide === true).map((entry) => entry.id), ['workspaces', 'audit']);
  });


  it('leads a reader of budgets to Alerts, wherever they read them, and never without user management', () => {
    const developer = navFor(um({ principal: 'user', permissions: new Set(['usage.read', 'inference_keys.read', 'budgets.read']), installPermissions: new Set() }));
    assert.deepEqual(developer.map((entry) => entry.id), ['home', 'observability', 'usage', 'api-keys', 'alerts', 'docs']);
    assert.ok(!navFor(um({ principal: 'user', permissions: new Set(['usage.read', 'spend.read']) })).some((entry) => entry.id === 'alerts'));
    assert.ok(!navFor({ userManagement: null }).some((entry) => entry.id === 'alerts'));
  });


  it('shows Providers, read-only, to whoever reads the selected workspace, judged there, and never to a member with no role in it', () => {
    // Each role's grants in one workspace, as the gateway confers them, judged as the sidebar judges them (`meAllows`).
    const here = { workspaceIds: ['ws_a'] };
    const roles: Readonly<Record<string, readonly GrantStatementView[]>> = {
      developer: [
        { permissions: ['workspaces.read', 'budgets.read'], scope: here },
        { permissions: ['inference_keys.read', 'usage.read', 'spend.read'], scope: { ...here, self: true } },
        { permissions: ['playground.use'], scope: {} },
      ],
      workspaceViewer: [{ permissions: ['workspaces.read', 'inference_keys.read', 'usage.read', 'spend.read', 'budgets.read', 'audit.read'], scope: here }],
      workspaceAdmin: [{ permissions: ['workspaces.read', 'users.read', 'inference_keys.read', 'usage.read', 'spend.read', 'budgets.read', 'audit.read'], scope: here }, { permissions: ['playground.use'], scope: {} }],
      orgViewer: [{ permissions: ['catalogue.read', 'workspaces.read', 'inference_keys.read', 'usage.read', 'spend.read', 'budgets.read', 'audit.read', 'users.read', 'pricing.read'], scope: {} }],
      member: [{ permissions: ['playground.use'], scope: {} }],
      orgAdmin: [{ permissions: ['catalogue.read', 'catalogue.manage', 'credentials.read', 'workspaces.read', 'workspaces.manage', 'pricing.read'], scope: {} }],
    };
    const gatewayFor = (role: string, scopeId: string | null = 'ws_a') => {
      // catalogue.read is every reader's, install-wide.
      const grants = [...roles[role]!, { permissions: ['catalogue.read'], scope: {} }];
      const me = { kind: 'user' as const, id: 'usr_a', grants };
      const permissions = new Set(grants.flatMap((grant) => grant.permissions));
      const installPermissions = new Set(grants.filter((grant) => Object.keys(grant.scope).length === 0).flatMap((grant) => grant.permissions));
      const scope = scopeId === null ? null : { id: scopeId, allowsHere: (permission: string) => meAllows(me, permission, { workspaceId: scopeId, userId: me.id }) };
      return navFor(um({ principal: 'user', permissions, installPermissions, scope })).filter((entry) => entry.section === 'gateway').map((entry) => [entry.id, entry.href]);
    };
    const readOnly = [['credentials', '/providers/?ws=ws_a'], ['models', '/models/?ws=ws_a']];
    assert.deepEqual(gatewayFor('developer'), readOnly);
    assert.deepEqual(gatewayFor('workspaceViewer'), readOnly);
    assert.deepEqual(gatewayFor('workspaceAdmin'), readOnly);
    assert.deepEqual(gatewayFor('orgViewer'), [...readOnly, ['pricing', '/pricing/?ws=ws_a']]);
    assert.deepEqual(gatewayFor('member'), [['models', '/models/?ws=ws_a']], 'a member with no role in the workspace reads none of it');
    // Another workspace selected, or none yet: judged there, so not shown.
    assert.deepEqual(gatewayFor('developer', 'ws_b'), [['models', '/models/?ws=ws_b']]);
    assert.deepEqual(gatewayFor('developer', null), [['models', '/models/']]);
    assert.deepEqual(gatewayFor('orgAdmin', null), [['credentials', '/providers/'], ['models', '/models/'], ['pricing', '/pricing/']], 'a reader of credentials sees them wherever they are');
    assert.deepEqual(FOUNDATION_NAV.filter((entry) => entry.readOnlyIn !== undefined).map((entry) => [entry.id, entry.readOnlyIn]), [['credentials', ['workspaces.read']]]);
  });

  it('groups the sidebar under the selected workspace\'s name, and keeps the master-key dashboard\'s groups', () => {
    const groups = navGroups(navFor(um({ permissions: 'all' })), { name: 'Platform team', swatch: 3 });
    assert.deepEqual(groups.map((group) => [group.id, group.label, group.entries.length]), [
      ['home', null, 1],
      ['workspace', 'Platform team', 7],
      ['gateway', 'Gateway', 3],
      ['org', 'Organization', 3],
    ]);
    assert.equal(groups[1]?.swatch, 3);
    // Each group is its heading and its links: no line under the heading.
    assert.deepEqual(groups.map((group) => Object.keys(group).sort()), [['entries', 'id', 'label'], ['entries', 'id', 'label', 'swatch'], ['entries', 'id', 'label'], ['entries', 'id', 'label']]);
    assert.equal(navGroups(navFor(um({ permissions: 'all' })), { name: 'All workspaces' }).find((group) => group.id === 'workspace')?.swatch, undefined);
    // A group with nothing in it is left out.
    assert.deepEqual(navGroups(navFor(um({ principal: 'user', permissions: new Set(['usage.read']) })), { name: 'Default' }).map((group) => group.id), ['home', 'workspace']);
    const legacy = navGroups(navFor({ userManagement: null }), null);
    assert.deepEqual(legacy.map((group) => [group.label, group.entries.map((entry) => entry.label)]), [
      [null, ['Home']],
      ['Configure', ['Providers', 'Models & Routing', 'Playground']],
      ['Observe', ['Observability', 'Usage', 'Audit log']],
      ['Access', ['Virtual keys']],
    ]);
  });
});

describe('progressive disclosure', () => {

  it('introduces the gateway on Home with feature cards that link only where the sidebar leads', () => {
    const master = homeFeaturesFor(navFor(um({ permissions: 'all', installPermissions: 'all' })));
    assert.deepEqual(master.map((feature) => feature.id), ['unified-api', 'routing', 'observability', 'cost', 'people', 'workspaces']);
    assert.deepEqual(master.find((feature) => feature.id === 'routing')?.links.map((link) => link.href), [`/models/?q=${encodeURIComponent(ROUTER_PREFIX)}`]);
    assert.deepEqual(master.find((feature) => feature.id === 'cost')?.links.map((link) => link.href), ['/spend/', '/pricing/', '/alerts/']);
    // Someone who may only use the Playground keeps that link, and no card that would lead nowhere.
    const member = homeFeaturesFor(navFor(um({ principal: 'user', permissions: new Set(['playground.use']), installPermissions: new Set() })));
    assert.deepEqual(member.map((feature) => [feature.id, feature.links.map((link) => link.label)]), [['unified-api', ['Playground']]]);
  });


  it('keeps the team invitation available without granting access to the user directory', () => {
    const entries = navFor(um({ principal: 'user', permissions: new Set(['invites.create']), installPermissions: new Set() }));
    assert.deepEqual(homeFeaturesFor(entries, true).map((feature) => [feature.id, feature.links]), [['people', []]]);
    assert.deepEqual(homeFeaturesFor(entries, false), [], 'without the invitation action, a card needs an accessible destination');
  });


  it('discloses people, offers and attribution from the team tier, and SSO only to an enterprise', () => {
    assert.deepEqual(disclosureFor('solo'), { people: false, sso: false, offers: false, attributionDimensions: false });
    assert.deepEqual(disclosureFor('team'), { people: true, sso: false, offers: true, attributionDimensions: true });
    assert.equal(disclosureFor('enterprise').sso, true);
    assert.deepEqual(usageDimensions(['agent', 'model'], 'solo'), ['agent', 'model']);
    assert.deepEqual(usageDimensions(['agent', 'model'], 'team'), ['agent', 'model', 'user', 'workspace']);
    assert.deepEqual(usageDimensions(['agent'], 'enterprise'), ['agent', 'user', 'workspace']);
    assert.deepEqual(usageDimensions(['agent'], null), ['agent']);
    assert.deepEqual((['user', 'workspace', 'agent', 'model'] as const).map(usageDimensionLabel), ['Person', 'Workspace', 'Model alias', 'Model']);
  });

  it('mints the first key directly only where the principal may', () => {
    const mints = (scope: Record<string, unknown>) => [{ permissions: ['inference_keys.manage', 'inference_keys.read'], scope }];
    assert.equal(firstKeyMode({ kind: 'master', selfServe: null, grants: null }), 'direct');
    assert.equal(firstKeyMode({ kind: 'user', selfServe: 'direct', grants: [] }), 'direct');
    assert.equal(firstKeyMode({ kind: 'user', selfServe: null, grants: mints({}) }), 'none');
    // An admin key's first key is one nobody holds: it mints one wherever its grants reach such a key.
    assert.equal(firstKeyMode({ kind: 'management_key', selfServe: null, grants: mints({}) }), 'direct');
    assert.equal(firstKeyMode({ kind: 'management_key', selfServe: null, grants: mints({ workspaceIds: ['ws_support'] }) }), 'direct');
    // Held to people, it reaches no unowned key: the one-click key would be refused.
    assert.equal(firstKeyMode({ kind: 'management_key', selfServe: null, grants: mints({ userIds: ['usr_a'] }) }), 'none');
    assert.equal(firstKeyMode({ kind: 'management_key', selfServe: null, grants: mints({ workspaceIds: ['ws_support'], self: true }) }), 'none');
    assert.equal(firstKeyMode({ kind: 'management_key', selfServe: null, grants: [{ permissions: ['inference_keys.read'], scope: {} }] }), 'none');
    assert.deepEqual(unownedKeyReach([...mints({ workspaceIds: ['ws_support', 'ws_search'] }), ...mints({ workspaceIds: ['ws_search'] })]), ['ws_support', 'ws_search']);
    assert.equal(unownedKeyReach([...mints({ workspaceIds: ['ws_support'] }), ...mints({})]), 'anywhere');
    assert.deepEqual(unownedKeyReach(null), []);
    assert.equal(principalLabel({ kind: 'master', name: 'Master key' }), 'Master key');
    assert.equal(principalLabel({ kind: 'management_key', name: 'ci' }), 'Admin key · ci');
    // Shown on a one-person install too.
    assert.deepEqual(soloVocabularyViolations(MASTER_KEY_EXPLAINER), []);
  });



});

/**
 * `/me` as the gateway sends it to each recorded reader (whose
 * `recorded-replies.test.ts` holds it to what it sends now), through the
 * dashboard's own parser, and a key's own budgets as an org Admin lists them.
 * Workspace ids are recorded as `ws_search`, `ws_support` and `ws_sandbox`;
 * the key as `ik_agent`.
 */
const RECORDED = JSON.parse(readFileSync(new URL('./recorded-replies.json', import.meta.url), 'utf8')) as {
  readonly me: Readonly<Record<string, { readonly reply: unknown }>>;
  readonly keyBudgets: { readonly reply: unknown };
};
const RECORDED_ME = RECORDED.me;

function recordedMe(reader: string): MeView {
  const recorded = RECORDED_ME[reader];
  assert.ok(recorded !== undefined, reader);
  return parseMe(recorded.reply);
}

describe('what a reader may do with a key or a person', () => {
  const DAN = 'usr_01J9ZX0000000000000000DAN1';
  const ERIN = 'usr_01J9ZX0000000000000000ER1N';
  const GRACE = 'usr_01J9ZX0000000000000000GRAC';
  const TARIQ = 'usr_01J9ZX0000000000000000TAR1';
  const keyOf = (type: KeyType, owner: KeyOwnerView, status: KeyView['status'] = 'active') => ({ type, owner, status });
  const dansSearchKey = keyOf('inference', { kind: 'personal', userId: DAN, workspaceId: 'ws_search' });
  const gracesSearchKey = keyOf('inference', { kind: 'personal', userId: GRACE, workspaceId: 'ws_search' });
  const searchServiceKey = keyOf('inference', { kind: 'service', userId: null, workspaceId: 'ws_search' });
  const supportServiceKey = keyOf('inference', { kind: 'service', userId: null, workspaceId: 'ws_support' });
  const orgAdminKey = keyOf('management', { kind: 'none', userId: null, workspaceId: null });
  const supportAdminKey = keyOf('management', { kind: 'service', userId: null, workspaceId: 'ws_support' });
  const erinsToken = keyOf('management', { kind: 'personal', userId: ERIN, workspaceId: null });


  it('offers a key\'s changes only to whoever may change that key, where it is and whose it is, and nothing before /me is read', () => {
    const manages = (reader: string, keys: readonly ReturnType<typeof keyOf>[]) => keys.map((entry) => keyDrawerActions(recordedMe(reader), entry).manage);
    assert.deepEqual(manages('developerAndViewer', [dansSearchKey, gracesSearchKey, searchServiceKey, supportServiceKey]), [true, false, false, false], 'his own key, not a colleague\'s, the workspace\'s nor one where he only views');
    assert.deepEqual(manages('orgViewer', [dansSearchKey, supportServiceKey, orgAdminKey, supportAdminKey, erinsToken]), [false, false, false, false, true], 'an org Viewer changes only her own access tokens');
    assert.deepEqual(manages('workspaceAdmin', [supportServiceKey, supportAdminKey, dansSearchKey, orgAdminKey]), [true, true, false, false], 'a workspace admin, that workspace\'s keys');
    assert.deepEqual(manages('orgAdmin', [dansSearchKey, supportServiceKey, orgAdminKey, supportAdminKey]), [true, true, true, true]);
    assert.deepEqual(keyDrawerActions(null, supportServiceKey), { manage: false, rotate: false, pickup: false, budget: false }, 'nobody read yet');
  });

  it('rotates a person\'s key only for that person, who alone may see its new secret', () => {
    const bob = recordedMe('orgAdmin');
    const dan = recordedMe('developer');
    const master = parseMe({ object: 'principal', kind: 'master', permissions: [], grants: null });
    assert.deepEqual(keyDrawerActions(dan, dansSearchKey), { manage: true, rotate: true, pickup: false, budget: false });
    assert.deepEqual(keyDrawerActions(bob, dansSearchKey), { manage: true, rotate: false, pickup: false, budget: true }, 'an org Admin disables it, and does not rotate it');
    assert.deepEqual(keyDrawerActions(master, dansSearchKey), { manage: true, rotate: false, pickup: false, budget: true }, 'nor does the master key');
    assert.deepEqual(keyDrawerActions(bob, searchServiceKey), { manage: true, rotate: true, pickup: false, budget: true }, 'a key no person holds');
    assert.equal(keyDrawerActions(recordedMe('orgViewer'), erinsToken).rotate, true, 'her own access token');
    // A revoked key rotates no more; an offer is picked up by its holder alone.
    assert.equal(keyDrawerActions(bob, { ...searchServiceKey, status: 'revoked' }).rotate, false);
    const offer = keyOf('inference', { kind: 'personal', userId: DAN, workspaceId: 'ws_search' }, 'awaiting_pickup');
    assert.deepEqual(keyDrawerActions(dan, offer), { manage: true, rotate: false, pickup: true, budget: false });
    assert.deepEqual(keyDrawerActions(bob, offer), { manage: true, rotate: false, pickup: false, budget: true });
    assert.deepEqual(keyDrawerActions(recordedMe('workspaceAdmin'), { ...offer, owner: { ...offer.owner, userId: TARIQ, workspaceId: 'ws_support' } }).pickup, true);
  });

  it('offers a person\'s Danger zone only where the gateway says the reader may act on them', () => {
    const grace = (fields: Record<string, unknown>) => parseUser({ id: GRACE, status: 'active', identities: [], ...fields });
    assert.equal(grace({}).manageable, false, 'a gateway that does not say');
    assert.equal(grace({ manageable: 'yes' }).manageable, false);
    assert.deepEqual(userDrawerTabs(grace({ manageable: true })), ['Profile', 'Access', 'Sessions', 'Identities', 'Danger zone']);
    assert.deepEqual(userDrawerTabs(grace({ manageable: false })), ['Profile', 'Access', 'Sessions', 'Identities'], 'an org Admin opening an Owner, or an org Viewer');
    assert.deepEqual(userDrawerTabs(grace({ manageable: true, status: 'deprovisioned' })), ['Profile', 'Access', 'Sessions', 'Identities']);
    assert.deepEqual(userDrawerTabs(grace({ manageable: false, identities: undefined })), ['Profile', 'Access'], 'a workspace admin, shown no sessions');
    assert.deepEqual(userDrawerTabs(grace({ manageable: false, identities: undefined }), true), ['Profile', 'Access', 'Budget'], 'and their budgets, for a reader of them');
    assert.equal(userDrawerInitialTab('budget', ['Profile', 'Access', 'Budget']), 'Budget', 'a link opens the tab it names');
    assert.equal(userDrawerInitialTab('budget', ['Profile', 'Access']), 'Profile', 'or the profile, where the tab is not offered');
    assert.equal(userDrawerInitialTab('', ['Profile', 'Access']), 'Profile');
  });

  it('offers each action on a person only where the gateway says the reader may take it', () => {
    const grace = (fields: Record<string, unknown>) => parseUser({ id: GRACE, status: 'active', identities: [], ...fields });
    const offered = (actions: UserDrawerActions) => Object.entries(actions).filter(([, shown]) => shown).map(([action]) => action);
    const everything = ['rename', 'disable', 'resetLink', 'endSessions', 'unlink', 'offboard'];
    // An org Admin's session on Grace: everything.
    assert.deepEqual(offered(userDrawerActions(grace({ manageable: true, signInManageable: true }), false)), everything);
    // An admin key signed in to the dashboard: rename and disable her, nothing only a person's session may do.
    assert.deepEqual(offered(userDrawerActions(grace({ manageable: true, signInManageable: false }), false)), ['rename', 'disable']);
    // An org Admin on an Owner, a workspace admin, an org Viewer, or a gateway that does not say: nothing.
    assert.deepEqual(offered(userDrawerActions(grace({ manageable: false, signInManageable: false }), false)), []);
    assert.deepEqual(offered(userDrawerActions(grace({}), false)), []);
    assert.equal(grace({ signInManageable: 'yes' }).signInManageable, false);
    // Herself: she unlinks her own identities, and acts on nothing else of hers here.
    assert.deepEqual(offered(userDrawerActions(grace({}), true)), ['unlink']);
    // Disabled, she gets no reset link until enabled; offboarded, nothing is left to rename, disable or offboard.
    assert.deepEqual(offered(userDrawerActions(grace({ manageable: true, signInManageable: true, status: 'disabled' }), false)), ['rename', 'disable', 'endSessions', 'unlink', 'offboard']);
    assert.deepEqual(offered(userDrawerActions(grace({ manageable: true, signInManageable: true, status: 'deprovisioned' }), false)), ['endSessions', 'unlink']);
    // A provider provisions her over SCIM: her name is changed there, until it deletes her.
    const managedBy = { providerId: 'okta', recordId: 'scu_01J9ZX0000000000000000SCU1', idpActive: true, localHold: false, removed: false };
    assert.deepEqual(offered(userDrawerActions(grace({ manageable: true, signInManageable: true, managedBy }), false)), everything.filter((action) => action !== 'rename'));
    // Deleted there: renamed here again, and cleared here, even once offboarded.
    assert.deepEqual(offered(userDrawerActions(grace({ manageable: true, signInManageable: true, managedBy: { ...managedBy, removed: true } }), false)), [...everything, 'clearProvisioning']);
    assert.deepEqual(offered(userDrawerActions(grace({ manageable: true, signInManageable: true, status: 'deprovisioned', managedBy: { ...managedBy, removed: true } }), false)), ['endSessions', 'unlink', 'clearProvisioning']);
  });

  it('follows the administrator\'s hold on someone a provider provisions', () => {
    const managed = (fields: Record<string, unknown>, status = 'disabled') => parseUser({ id: GRACE, status, managedBy: { providerId: 'okta', recordId: 'scu_01J9ZX0000000000000000SCU1', idpActive: false, localHold: false, removed: false, ...fields } });
    assert.deepEqual(statusAction(managed({})), { verb: 'disable', label: 'Hold disabled' }, 'deactivated there, not yet held here');
    assert.deepEqual(statusAction(managed({ localHold: true })), { verb: 'enable', label: 'Release hold' });
    assert.deepEqual(statusAction(managed({ idpActive: true }, 'active')), { verb: 'disable', label: 'Disable' });
    assert.deepEqual(statusAction(parseUser({ id: GRACE, status: 'disabled' })), { verb: 'enable', label: 'Enable' });
  });

  it('reads again what the gateway says the reader may do once their grants change, and offers nothing from the read before', () => {
    const bob = recordedMe('orgAdmin');
    const demoted = recordedMe('orgAdminMadeViewer');
    assert.notEqual(grantsDigest(demoted), grantsDigest(bob), 'an org Admin made a Viewer');
    assert.notEqual(grantsDigest(recordedMe('developerMadeViewer')), grantsDigest(recordedMe('developer')), 'a developer made a viewer');
    const reauthenticated = parseMe({ ...(RECORDED_ME['orgAdmin']!.reply as Record<string, unknown>), csrfToken: 'csrf-rotated', stepUpUntil: '2026-10-15T12:00:00.000Z' });
    assert.equal(grantsDigest(reauthenticated), grantsDigest(bob), 'confirming it is them grants nothing');
    assert.equal(grantsDigest(null), '', 'nobody read yet');
    // Bob opened Grace's drawer as an Admin: the drawer's read is keyed by her and by what he held.
    const url = controlRequests.user(GRACE).url;
    const asAdmin = capabilityReadKey(url, grantsDigest(bob));
    const asViewer = capabilityReadKey(url, grantsDigest(demoted));
    assert.notEqual(capabilityReadKey(controlRequests.user(DAN).url, grantsDigest(bob)), asAdmin, 'another person');
    const read = { value: parseUser({ id: GRACE, status: 'active', identities: [], manageable: true, signInManageable: true }), valueKey: asAdmin, failed: false };
    assert.equal(capabilityValue(read, asAdmin), read.value);
    // Made a Viewer, he is offered nothing on her until the read under his new grants lands, and then what it says.
    assert.equal(capabilityValue(read, asViewer), null);
    const reread = { value: parseUser({ id: GRACE, status: 'active', identities: [], manageable: false, signInManageable: false }), valueKey: asViewer, failed: false };
    assert.deepEqual(Object.values(userDrawerActions(capabilityValue(reread, asViewer)!, false)).filter(Boolean), []);
    // The page's first read of her may land before the page knows his grants. It stays when they arrive, but not another person's.
    const first = { ...read, valueKey: capabilityReadKey(url, grantsDigest(null)) };
    assert.equal(capabilityValue(first, asAdmin), read.value);
    assert.equal(capabilityValue(first, capabilityReadKey(controlRequests.user(DAN).url, grantsDigest(bob))), null);
    assert.equal(capabilityValue({ ...first, failed: true }, asAdmin), null);
    // A value kept from before a read that was refused offers nothing either, nor while a Retry of it is
    // under way (`useLoaded` clears the error then, and keeps `failed` until a read succeeds); nor does one never read.
    const refused = { ...read, failed: true };
    assert.equal(capabilityValue(refused, asAdmin), null);
    const retrying = { ...refused, error: '', loading: true };
    assert.equal(capabilityValue(retrying, asAdmin), null, 'the earlier tabs and actions stay hidden while the retry waits');
    const retried = { ...retrying, failed: false, loading: false };
    assert.equal(capabilityValue(retried, asAdmin), read.value, 'and come back once it succeeds');
    assert.equal(capabilityValue({ value: null, valueKey: null, failed: false }, asAdmin), null);
  });
});

describe("a person's budgets", () => {
  const WS = 'ws_01J9ZX0000000000000000SUP1';
  const OTHER = 'ws_01J9ZX0000000000000000OTH1';
  const DANA = 'usr_01J9ZX0000000000000000DAN1';
  const NOW = Date.parse('2026-10-14T12:00:00.000Z');
  const reader = (grants: readonly { readonly permissions: readonly string[]; readonly scope: Record<string, unknown> }[]) =>
    parseMe({ object: 'principal', kind: 'management_key', id: 'mk_people', permissions: [...new Set(grants.flatMap((grant) => grant.permissions))], grants });
  const master = parseMe({ object: 'principal', kind: 'master', permissions: [], grants: null });
  const role = (workspaceId: string, expiresAt: string | null = null) => ({ id: `rol_${workspaceId}`, role: 'workspace_developer', scope: { workspaceId }, source: 'manual', providerId: null, expiresAt, manageable: false });
  const dana = (assignments: readonly ReturnType<typeof role>[] = [role(WS)]) => ({ id: DANA, assignments }) as unknown as Pick<UserView, 'id' | 'assignments'>;

  it('shows them across every workspace to the org\'s readers, and in the chosen workspace to its readers, each written where the gateway allows', () => {
    const places = (me: ReturnType<typeof parseMe>, scopeId: string | null, person = dana()) => personBudgetPlaces(me, person, scopeId, 'Support', NOW).map((place) => [place.workspaceId, place.heading, place.writable]);
    assert.deepEqual(places(master, WS), [[null, 'Across every workspace', true], [WS, 'In Support', true]]);
    assert.deepEqual(places(master, null), [[null, 'Across every workspace', true]], 'All workspaces shows the one across them');
    const workspaceAdmin = reader([{ permissions: ['budgets.read', 'budgets.manage', 'spend.read'], scope: { workspaceIds: [WS] } }]);
    assert.deepEqual(places(workspaceAdmin, WS), [[WS, 'In Support', true]], 'a workspace admin sets them in their workspace alone');
    assert.deepEqual(places(workspaceAdmin, OTHER), [], 'and sees none elsewhere');
    // The gateway asks whether their grant reaches the person: someone with no live role in a workspace they run is out of reach.
    assert.deepEqual(places(workspaceAdmin, WS, dana([role(OTHER)])), [[WS, 'In Support', false]]);
    assert.deepEqual(places(workspaceAdmin, WS, dana([role(WS, '2026-10-01T00:00:00.000Z')])), [[WS, 'In Support', false]], 'nor through a role that has ended');
    const orgViewer = reader([{ permissions: ['budgets.read'], scope: {} }]);
    assert.deepEqual(places(orgViewer, WS), [[null, 'Across every workspace', false], [WS, 'In Support', false]]);
    // A reader of a workspace's budgets but only of their own spend there (a developer) reads only their own.
    const developer = parseMe({ object: 'principal', kind: 'user', id: DANA, permissions: ['budgets.read', 'spend.read'], grants: [
      { permissions: ['budgets.read'], scope: { workspaceIds: [WS] } },
      { permissions: ['spend.read'], scope: { workspaceIds: [WS], self: true } },
    ] });
    assert.deepEqual(places(developer, WS), [[WS, 'In Support', false]]);
    assert.deepEqual(places(developer, WS, { id: 'usr_01J9ZX0000000000000000OTH1', assignments: [] }), [], 'never a colleague\'s, which the gateway leaves out');
  });

});

describe("a key's own budgets", () => {
  const own = ownKeyBudgets(parseBudgetList(RECORDED.keyBudgets.reply), 'ik_agent');
  const [day, month] = own as [BudgetView, BudgetView];
  const spent = (budget: BudgetView, amount: string | null): BudgetView => ({ ...budget, progress: { ...budget.progress!, spent: amount === null ? null : { amount } } });
  const total: BudgetView = {
    ...month,
    id: 'bud_total',
    window: 'total',
    counting: 'since_creation',
    countsFrom: '2026-10-03T09:30:00.000Z',
    progress: { spent: { amount: '12.300000' }, state: 'ok', windowStart: '1970-01-01T00:00:00.000Z', resetsAt: null },
  };
  const manager = (scope: Record<string, unknown>) => parseMe({ object: 'principal', kind: 'management_key', id: 'mk_budgets', permissions: ['budgets.manage', 'budgets.read'], grants: [{ permissions: ['budgets.manage', 'budgets.read'], scope }] });
  const master = parseMe({ object: 'principal', kind: 'master', permissions: [], grants: null });



  it('offers them only to whoever writes a budget as the install, on an API key not revoked', () => {
    const key = (status: KeyView['status'], type: KeyType = 'inference') => ({ type, status, owner: { kind: 'personal' as const, userId: 'usr_01J9ZX0000000000000000DAN1', workspaceId: 'ws_search' } });
    const budget = (me: MeView | null, status: KeyView['status'] = 'active', type: KeyType = 'inference') => keyDrawerActions(me, key(status, type)).budget;
    const bob = recordedMe('orgAdmin');
    assert.deepEqual([budget(bob), budget(bob, 'expired'), budget(bob, 'disabled'), budget(bob, 'awaiting_pickup')], [true, true, true, true]);
    assert.equal(budget(bob, 'revoked'), false, 'a revoked key takes no budget');
    assert.equal(budget(bob, 'active', 'management'), false, 'an admin key spends nothing');
    assert.deepEqual(['workspaceAdmin', 'developer', 'orgViewer', 'member'].map((reader) => budget(recordedMe(reader))), [false, false, false, false], 'a workspace admin manages the key, and the developer holds it, but neither writes its budget');
    assert.equal(budget(master), true);
    assert.equal(budget(null), false, 'nobody read yet');
    assert.equal(budget(manager({ workspaceIds: ['ws_support'] })), false, 'budgets.manage in one workspace writes no key\'s budget');
    assert.equal(budget(manager({})), true);
    // The editor lists the key's own budgets first, and a read narrower than the install's lists fewer rather than refusing.
    const narrowReader = parseMe({ object: 'principal', kind: 'management_key', id: 'mk_budgets', permissions: ['budgets.manage', 'budgets.read'], grants: [{ permissions: ['budgets.manage'], scope: {} }, { permissions: ['budgets.read'], scope: { workspaceIds: ['ws_support'] } }] });
    assert.equal(budget(narrowReader), false, 'budgets.read in one workspace');
    assert.equal(setsKeyBudgets(narrowReader), true, 'it still writes one at mint');
    const readers: readonly (MeView | null)[] = [bob, recordedMe('workspaceAdmin'), recordedMe('developer'), recordedMe('orgViewer'), recordedMe('member'), master, null, manager({ workspaceIds: ['ws_support'] }), manager({})];
    assert.deepEqual(readers.map(setsKeyBudgets), [true, false, false, false, false, true, false, false, true]);
  });

  it('says what a budget is, and what setting, raising, removing or resetting it does', () => {
    assert.equal(keyBudgetText(day), '$5.00 a day · $0.00 spent');
    assert.equal(keyBudgetText(total), '$500.00 in total · $12.30 spent since Oct 3, 2026');
    assert.equal(keyBudgetText({ ...day, limit: null, progress: null }), 'A daily budget');
    assert.deepEqual((['day', 'week', 'month', 'total'] as const).map(keyBudgetWindowHint), [
      'Counts from 00:00 UTC each day.',
      'Counts from 00:00 UTC each Monday.',
      'Counts from 00:00 UTC on the 1st of each month.',
      'Counts from when it is set, and never starts afresh.',
    ]);
    assert.equal(keyBudgetReplaces('week'), "Set here, it replaces any per-key default for a weekly budget on this key, and no per-key cap holds it. Its workspace's and the organisation's budgets still apply.");
    assert.equal(keyBudgetRaiseNote(month, '40.00'), null, 'lowering keeps it beside the defaults');
    assert.equal(keyBudgetRaiseNote(day, '9.00'), null, 'it replaces them already');
    assert.equal(keyBudgetRaiseNote(month, '600.00'), 'Raising it makes it replace any per-key default for a monthly budget on this key.');
    assert.equal(keyBudgetRemoveText(day), "The spend it counted stays. Without it, only the budgets above this key hold it: any per-key default for a daily budget, its workspace's and the organisation's. Set again later, it counts today's spend again: removing it resets nothing.");
    assert.equal(keyBudgetRemoveText(total), "The spend it counted stays. Without it, only the budgets above this key hold it: any per-key default for a lifetime budget, its workspace's and the organisation's. Set again later, a lifetime budget counts from then.");
    assert.equal(budgetSetAgainText('month'), "Set again later, it counts this month's spend again: removing it resets nothing.");
    assert.equal(budgetSetAgainText('total'), 'Set again later, a lifetime budget counts from then.', 'a budget in total starts over, so the drawer must not say removing it resets nothing');
    assert.equal(keyBudgetResetText(spent(day, '12.30')), "Give back the $12.30 this key has spent today, so its daily budget starts again from $0.00. Its workspace's and the organisation's budgets still count it; a daily per-key default on this key counts it given back too. The Spend report shows it given back.");
    assert.equal(keyBudgetResetText(spent(month, '12.30')), "Give back the $12.30 this key has spent this month, so its monthly budget starts again from $0.00. Its workspace's and the organisation's budgets still count it; a monthly per-key default on this key counts it given back too.");
    assert.match(keyBudgetResetText(total), /has spent since it was set, so its lifetime budget starts again/);
    assert.equal(keyBudgetWindowEndedText(spent(day, '12.30')), 'Its daily window ended at Sep 30, 2026 00:00 UTC, so $12.30 is no longer what it counts. Close this and reset it again to give back what the new window has counted.');
    const texts = [
      KEY_BUDGETS_INTRO,
      ...(['day', 'week', 'month', 'total'] as const).map(keyBudgetReplaces),
      keyBudgetRemoveText(day),
      keyBudgetRemoveText(total),
      keyBudgetResetText(spent(day, '1')),
      keyBudgetResetText(total),
      keyBudgetWindowEndedText(spent(day, '1')),
      KEY_BUDGET_TRIED_AFTER_END,
      ...ADJUSTMENT_REASONS.flatMap(([, label, hint]) => [label, hint]),
    ];
    assert.deepEqual(texts.flatMap(soloVocabularyViolations), [], 'the drawer is the same on a solo install');
  });

  it('gives back exactly what a budget has counted, in the window it counted it, once however often it is sent', () => {
    assert.equal(keyBudgetCredit(spent(day, '12.30')), '-12.30');
    assert.equal(keyBudgetCredit(day), null, 'nothing counted');
    assert.equal(keyBudgetCredit(spent(day, null)), null, 'an amount hidden from the reader');
    assert.equal(newIdempotencyKey((bytes) => bytes.fill(0xab)), `dash-${'ab'.repeat(16)}`);
    assert.match(newIdempotencyKey(), /^dash-[0-9a-f]{32}$/);
    assert.notEqual(newIdempotencyKey(), newIdempotencyKey());
    const reset = keyBudgetReset(spent(day, '12.30'), 'grant', 'dash-1')!;
    assert.deepEqual([reset.method, reset.url, JSON.parse(reset.body!)], ['POST', '/control/v1/budgets/bud_day/adjustments', { amount: '-12.30', reasonCode: 'grant', windowStart: '2026-09-29T00:00:00.000Z' }]);
    assert.deepEqual(reset.headers, { 'Content-Type': 'application/json', 'Idempotency-Key': 'dash-1' });
    assert.equal(reset.sessionOnly, undefined, 'any writer of the budget may script it');
    const curl = controlCurl(reset, 'http://gw.test');
    assert.match(curl, /-H 'Idempotency-Key: dash-1'/);
    assert.match(curl, /"windowStart":"2026-09-29T00:00:00.000Z"/, 'a copied reset names its window too');
    assert.equal(keyBudgetReset(day, 'grant', 'dash-1'), null, 'nothing to give back');
    assert.deepEqual(JSON.parse(keyBudgetReset(total, 'refund', 'dash-2')!.body!), { amount: '-12.300000', reasonCode: 'refund', windowStart: '1970-01-01T00:00:00.000Z' });
    assert.deepEqual(JSON.parse(controlRequests.adjustBudget('bud_1', { amount: '-1.00', reasonCode: 'grant', windowStart: null }, 'dash-3').body!), { amount: '-1.00', reasonCode: 'grant' });
  });

});

describe('key filters', () => {
  const address = (params: Readonly<Record<string, string>>) => (name: string) => params[name] ?? '';
  const ALL_OFFERED = { outsideLimits: true, mine: true, people: true } as const;
  const NONE_OFFERED = { outsideLimits: false, mine: false, people: false } as const;


  it('reads a value it does not know as unset', () => {
    assert.deepEqual(keyFiltersOf(address({ status: 'bogus', idle: '7d', expiring: '30d', outsideLimits: 'yes' })), NO_KEY_FILTERS);
    assert.equal(keyFiltersOf(address({ status: 'all' })).status, 'all');
    assert.equal(keyFiltersOf(address({ heldBy: 'self' })).holder, 'self');
  });


  it('sends whose keys only as the page offers: Mine as the owner, a person as whose session saw the secret', () => {
    const mine = { ...NO_KEY_FILTERS, holder: 'self' };
    const dana = { ...NO_KEY_FILTERS, holder: 'usr_dana' };
    assert.equal(keyListFiltersOf(mine, ALL_OFFERED).owner, 'self');
    assert.equal(keyListFiltersOf(mine, { ...ALL_OFFERED, mine: false }).owner, undefined);
    assert.equal(keyListFiltersOf(mine, ALL_OFFERED).heldBy, undefined);
    assert.equal(keyListFiltersOf(dana, ALL_OFFERED).heldBy, 'usr_dana');
    assert.equal(keyListFiltersOf(dana, { ...ALL_OFFERED, people: false }).heldBy, undefined);
    assert.equal(keyListFiltersOf(dana, ALL_OFFERED).owner, undefined);
    // What the reader holds themselves is theirs to ask, though the people are not offered.
    const own = { ...NONE_OFFERED, selfId: 'usr_dana' };
    assert.equal(keyListFiltersOf(dana, own).heldBy, 'usr_dana');
    assert.equal(keyFiltersSet(dana, own), true);
    assert.equal(keyListFiltersOf({ ...dana, holder: 'usr_noor' }, own).heldBy, undefined);
    assert.equal(keyFiltersSet({ ...dana, holder: 'usr_noor' }, own), false);
  });

});

describe('key status', () => {
  const soon = new Date(NOW + 3 * 86_400_000).toISOString();
  const grace = { generation: 0, state: 'grace' as const, createdAt: null, notAfter: new Date(NOW + 3_600_000).toISOString(), lastUsedAt: null };
  const cases: readonly (readonly [string, Partial<KeyView>, { suspended?: boolean }, string])[] = [
    ['revoked beats everything', { status: 'revoked', expiresAt: new Date(NOW - 1).toISOString(), revokedAt: new Date(NOW).toISOString() }, { suspended: true }, 'revoked'],
    ['expired by the clock, before the server says so', { expiresAt: new Date(NOW - 1).toISOString() }, {}, 'expired'],
    ['disabled beats suspended', { status: 'disabled' }, { suspended: true }, 'disabled'],
    ['suspended beats awaiting pickup', { status: 'awaiting_pickup' }, { suspended: true }, 'suspended'],
    ['awaiting pickup beats grace', { status: 'awaiting_pickup', secrets: [grace] }, {}, 'awaiting_pickup'],
    ['grace beats expiring soon', { expiresAt: soon, secrets: [grace] }, {}, 'in_grace'],
    ['expiring within seven days', { expiresAt: soon }, {}, 'expiring_soon'],
    ['active', { expiresAt: new Date(NOW + 30 * 86_400_000).toISOString() }, {}, 'active'],
  ];
  for (const [name, overrides, options, expected] of cases) {
    it(name, () => {
      const display = deriveKeyDisplayStatus(key(overrides), NOW, options);
      assert.equal(display.status, expected);
      // Never colour alone: every status has words and an absolute detail.
      assert.ok(display.label.length > 0 && display.detail.length > 0);
    });
  }

  it('parses a key view and a mint without keeping anything but the one token', () => {
    const view = { object: 'inference_key', id: KEY_ID, name: 'ci', preview: `tokedex_ik_${KEY_ID}_…`, status: 'active', owner: { kind: 'personal', userId: 'usr_x', workspaceId: null }, allowedModels: ['fast'], limits: { rpm: 60 }, tags: [], secrets: [{ generation: 1, state: 'current' }] };
    assert.equal(parseKey(view).rpm, 60);
    assert.deepEqual(parseKey({ ...view, allowedModels: null }).allowedModels, null);
    // The gateway's KeyAdjustment, as `tx.adjustments` carries it on a mint reply.
    const clamp = { field: 'expiresAt', from: null, to: '2026-11-12T00:00:00.000Z', reason: 'keys in Acme live at most 30 days (set by guardrail)' };
    const minted = parseMintedKey({ ...view, token: 'tokedex_ik_x', shownOnce: 'once', adjustments: [clamp] });
    assert.equal(minted.token, 'tokedex_ik_x');
    assert.deepEqual(minted.adjustments, [clamp]);
    assert.deepEqual(parseMintedKey({ ...view, token: 'tokedex_ik_x' }).adjustments, []);
    assert.throws(() => parseKey({}));
  });

  it('tells the person who made an API key when it expires, or that it never does and to revoke it when done', () => {
    assert.equal(revealExpiryNote({ type: 'inference', expiresAt: null }), 'Never expires: revoke it under API keys when you\'re done.');
    assert.equal(revealExpiryNote({ type: 'inference', expiresAt: '2027-01-01T00:00:00.000Z' }), 'Expires Jan 1, 2027 00:00 UTC.');
    assert.equal(revealExpiryNote({ type: 'management', expiresAt: null }), null);
  });

  it('keeps where a new key was stored as its note, and says so when that is refused', async () => {
    const sent: RequestSpec[] = [];
    const gateway = async (spec: RequestSpec) => {
      sent.push(spec);
      return {};
    };
    const minted = { type: 'inference', id: KEY_ID, description: 'nightly build' } as const;
    assert.equal(await saveStoredIn(gateway, minted, '  1Password  '), null);
    assert.deepEqual(
      sent.map((spec) => [spec.method, spec.url, JSON.parse(spec.body ?? 'null')]),
      [['PATCH', `/control/v1/inference-keys/${KEY_ID}`, { description: 'nightly build · Stored in: 1Password' }]],
    );
    // Nothing typed, nothing sent.
    assert.equal(await saveStoredIn(gateway, minted, '   '), null);
    assert.equal(sent.length, 1);
    // A refusal (a reader who may reveal the key but not change it, a session that ended, an outage) is said, never swallowed.
    const refused = async (): Promise<unknown> => {
      throw new Error('this principal lacks the permission this route requires');
    };
    assert.equal(
      await saveStoredIn(refused, { ...minted, description: null }, 'CI secret'),
      'The note was not saved (this principal lacks the permission this route requires). Try again, or clear it to close without one.',
    );
  });

});

describe('expiry and rotation', () => {
  it('offers the presets, disables those past a maximum lifetime and warns on never', () => {
    const presets = expiryPresets(NOW);
    assert.deepEqual(presets.map((preset) => preset.id), ['1d', '7d', '30d', '90d', '1y', 'never', 'custom']);
    assert.equal(presets.find((preset) => preset.id === '30d')?.endsAt, new Date(NOW + 30 * 86_400_000).toISOString());
    assert.match(presets.find((preset) => preset.id === 'never')?.warning ?? '', /never expires/);
    const capped = expiryPresets(NOW, 30);
    assert.deepEqual(capped.filter((preset) => preset.disabled).map((preset) => preset.id), ['90d', '1y', 'never']);
  });

  it('takes a custom date only in the future and within the maximum', () => {
    assert.deepEqual(customExpiry('2026-10-01T00:00:00Z', NOW), { ok: true, choice: { expiresAt: '2026-10-01T00:00:00.000Z' } });
    assert.equal(customExpiry('2026-09-01T00:00:00Z', NOW).ok, false);
    assert.equal(customExpiry('2027-09-01T00:00:00Z', NOW, 90).ok, false);
    assert.equal(customExpiry('not a date', NOW).ok, false);
  });


});

describe('snippets', () => {
  const token = formatAccessToken('ik', KEY_ID, SECRET);
  const base = { origin: 'http://127.0.0.1:4000/', token, models: { chat: 'fixture-chat', messages: 'fixture-messages', responses: 'fixture-responses' }, keyType: 'inference' as const };

  it('puts the secret in the shell env line only', () => {
    const snippets = buildKeySnippets(base);
    assert.deepEqual(snippets.map((snippet) => snippet.id), ['env', 'curl', 'openai', 'anthropic', 'claude-code', 'codex', 'opencode', 'cursor']);
    for (const snippet of snippets) assert.equal(snippet.text.includes(token), snippet.id === 'env', snippet.id);
    assert.ok(snippets.every((snippet) => snippet.containsSecret === (snippet.id === 'env')));
  });


  it('points Claude Code at the gateway with its base URL, token and a model', () => {
    const claude = buildKeySnippets(base).find((snippet) => snippet.id === 'claude-code')!.text;
    assert.match(claude, /"ANTHROPIC_BASE_URL":\s*"http:\/\/127\.0\.0\.1:4000"/);
    assert.match(claude, /claude --settings/);
    assert.match(claude, /^export ANTHROPIC_AUTH_TOKEN="\$TOKEDEX_API_KEY"$/m);
    assert.match(claude, /"ANTHROPIC_MODEL":\s*"fixture-messages"/);
  });






  it('preserves advertised client profiles without inventing missing limits or fidelity modes', () => {
    const profile = {
      providerDialectIds: ['test.native-responses', false],
      reasoningEfforts: ['low', 7, 'high'], fidelityModes: ['strict', 'unknown', 'best_effort'],
      reasoningModes: ['adaptive', false],
      reasoningSummaries: ['auto', false, 'detailed'],
      toolNamespaceModes: ['strict', 'unknown', 'best_effort'],
      toolSearch: true, maxToolDefinitions: 1,
      contextWindowTokens: 32000, maxOutputTokens: -1,
    };
    const models = parseCatalogueModels({ data: [{
      id: 'fixture-profile', clientDialects: ['openai.responses'], kind: 'group',
      clientProfiles: { 'openai.responses': { ...profile, functionTools: false, requiresExplicitToolChoice: true } },
    }, { id: 'fixture-custom', clientDialects: ['openai.responses'], kind: 'custom' }, {
      id: 'fixture-single', clientDialects: ['openai.responses'], kind: 'group',
      clientProfiles: { 'openai.responses': profile },
    }, {
      id: 'fixture-automatic', clientDialects: ['openai.responses'], kind: 'group', codexSearch: 'translated',
      clientProfiles: { 'openai.responses': { ...profile, maxToolDefinitions: 32 } },
    }] });
    assert.deepEqual(models[0]?.clientProfiles, { 'openai.responses': {
      providerDialectIds: ['test.native-responses'],
      reasoningEfforts: ['low', 'high'], fidelityModes: ['strict', 'best_effort'], contextWindowTokens: 32000,
      reasoningModes: ['adaptive'],
      reasoningSummaries: ['auto', 'detailed'],
      toolNamespaceModes: ['strict', 'best_effort'],
      toolSearch: true, maxToolDefinitions: 1, functionTools: false, requiresExplicitToolChoice: true,
    } });
    assert.equal(models[1]?.clientProfiles, undefined);
    const snippets = buildKeySnippets({ ...base, models: snippetModels(models, null), catalogue: models });
    const codex = snippets.find((snippet) => snippet.id === 'codex');
    assert.match(codex?.text ?? '', /fixture-automatic/);
    assert.match(codex?.text ?? '', /public web.*fees/);
    assert.match(codex?.text ?? '', /model_reasoning_effort/);
    assert.match(codex?.text ?? '', /x-tokedex-fidelity-policy/);
  });

  it('names a model the agent supports in its key snippet, not the generic one it refuses', () => {
    const profile = (namespaces: object) => ({ 'openai.responses': { providerDialectIds: ['openai.responses'], reasoningEfforts: [], reasoningModes: [], fidelityModes: ['strict'], ...namespaces } });
    const models = parseCatalogueModels({ data: [
      { id: 'aa/fixture-mix', kind: 'model-group', clientDialects: ['openai.responses', 'openai.chat-completions'], clientProfiles: profile({}) },
      { id: 'fixture-responses', kind: 'group', codexSearch: 'native', clientDialects: ['openai.responses'], clientProfiles: profile({ toolNamespaceModes: ['strict'] }) },
    ] });
    const generic = snippetModels(models, null);
    assert.equal(generic.responses, 'aa/fixture-mix');
    const snippets = buildKeySnippets({ ...base, models: generic, catalogue: models });
    assert.match(snippets.find((snippet) => snippet.id === 'codex')!.text, /fixture-responses/);
    assert.match(snippets.find((snippet) => snippet.id === 'curl')!.text, /"model": "aa\/fixture-mix"/);
    const scoped = buildKeySnippets({ ...base, models: snippetModels(models, ['aa/fixture-mix']), catalogue: models, allowedModels: ['aa/fixture-mix'] });
    const refusal = scoped.find((snippet) => snippet.id === 'codex')!.text;
    assert.match(refusal, /^Codex calls OpenAI Responses, and this key may call no model there that Codex supports\. Allow this key a model on OpenAI Responses, or choose another agent/);
    assert.doesNotMatch(refusal, /model_provider|codex -c|<model>/);
  });

  it('explains automatic selection only when the key permits the explicit-only route', () => {
    const dialect = 'openai.responses';
    const catalogue = parseCatalogueModels({ data: [
      { id: 'fixture-named', kind: 'group', clientDialects: [dialect], clientProfiles: { [dialect]: {
        providerDialectIds: [dialect], reasoningEfforts: [], reasoningModes: [], fidelityModes: ['strict'],
        toolNamespaceModes: ['strict'], requiresExplicitToolChoice: true,
      } } },
    ] });
    const snippet = (allowedModels: string[]) => buildKeySnippets({
      ...base, models: snippetModels(catalogue, allowedModels), catalogue, allowedModels,
    }).find((entry) => entry.id === 'codex')!.text;
    assert.match(snippet(['fixture-named']), /Codex needs automatic tool selection/);
    assert.match(snippet([]), /Allow this key a model on OpenAI Responses/);
  });

  // The Connect tab builds its setup from agentSetupModels over the same rows and grant.
  const connectSetup = (id: 'opencode', catalogue: ReturnType<typeof parseCatalogueModels>, allowed: readonly string[]) =>
    agentSetup(id, { origin: base.origin, models: agentSetupModels(id, catalogue, allowed), catalogue, token: null });
  const firstKeySnippet = (id: 'opencode', catalogue: ReturnType<typeof parseCatalogueModels>, allowed: readonly string[]) =>
    buildKeySnippets({ ...base, models: snippetModels(catalogue, allowed), catalogue, allowedModels: allowed }).find((snippet) => snippet.id === id)!.text;
  const profile = (providerDialectIds: string[]) => ({ providerDialectIds, reasoningEfforts: [], reasoningModes: [], fidelityModes: ['strict'] });


  it('runs OpenCode on the default it can run when its valid models are split across APIs, the same in the new key dialog as on Connect', () => {
    const catalogue = parseCatalogueModels({ data: [
      { id: 'fixture-maker/chat-only', kind: 'group', clientDialects: ['openai.chat-completions'], clientProfiles: { 'openai.chat-completions': profile(['openai.chat-completions']) } },
      { id: 'aa/cheapest', kind: 'model-group', clientDialects: ['openai.responses'], clientProfiles: { 'openai.responses': profile(['openai.responses']) } },
    ] });
    const allowed = ['fixture-maker/chat-only', 'aa/cheapest'];
    const connect = connectSetup('opencode', catalogue, allowed);
    // aa/cheapest is the default, on the one API where the key may call it.
    assert.equal(connect.api, 'responses');
    const config = connect.methods.find((method) => method.kind === 'config')!.text;
    assert.match(config, /"modelID": "aa\/cheapest"/);
    assert.match(config, /openai-compatible\/responses/);
    assert.equal(firstKeySnippet('opencode', catalogue, allowed), config);
  });


});

describe('a pasted token', () => {
  it('keeps only the key id of a well-formed key and says what anything else is', () => {
    const token = formatAccessToken('mk', KEY_ID, SECRET);
    const found = pastedTokenLookup(classifyAccessToken(token), parseAccessToken(token, ['ik', 'mk']));
    assert.deepEqual(found, { kind: 'key', type: 'management', keyId: KEY_ID });
    assert.ok(!JSON.stringify(found).includes(SECRET));
    const typo = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;
    assert.equal(pastedTokenLookup(classifyAccessToken(typo), parseAccessToken(typo, ['ik', 'mk'])).kind, 'not_a_key');
    const session = formatAccessToken('ss', KEY_ID, SECRET);
    assert.match((pastedTokenLookup(classifyAccessToken(session), parseAccessToken(session, ['ik', 'mk'])) as { message: string }).message, /not an API key/);
    assert.deepEqual(pastedTokenLookup('other', null), { kind: 'not_a_key', message: 'That is not a Tokedex key.' });
  });

});

describe('sign-in', () => {

  it('reads a first run only from an explicit true, and drops it once a person has signed in here', () => {
    const config = (firstRun: unknown) => parseAuthConfig({ object: 'auth_config', methods: [], firstRun })!;
    assert.equal(config(true).firstRun, true);
    assert.equal(config(undefined).firstRun, false);
    assert.equal(config('true').firstRun, false);
    assert.equal(withPersonSeen(config(true), true).firstRun, false);
    assert.equal(withPersonSeen(config(true), false).firstRun, true);
    const settled = config(false);
    assert.equal(withPersonSeen(settled, true), settled, 'an unchanged document keeps its identity');
  });

  it('counts the keys that outlive a sign-out, never an access token, and links to where each can be revoked', () => {
    const personal = (userId: string) => ({ kind: 'personal' as const, userId, workspaceId: null });
    const own = { type: 'inference' as const, owner: personal('usr_a') };
    const token = { type: 'management' as const, owner: personal('usr_a') };
    const adminKey = { type: 'management' as const, owner: { kind: 'none' as const, userId: null, workspaceId: 'wsp_a' } };

    assert.equal(keysStillWorkingText([], true), null);
    assert.equal(keysStillWorkingText([token], true), null, 'an access token ends with the sessions');
    assert.equal(keysStillWorkingText([own, token], true), '1 key you hold keeps working. If someone else may have had access, revoke it.');
    assert.equal(keysStillWorkingText([own, adminKey], false), '2 keys they hold keep working. If someone else may have had access, revoke them.');
    assert.equal(keysStillWorkingText([own, adminKey], true, true), 'At least 2 keys you hold keep working. If someone else may have had access, revoke them.', 'a list that goes on is not counted exactly');

    assert.equal(keysStillWorkingHref([own, token], 'usr_a', true), '/account/?tab=keys');
    assert.equal(keysStillWorkingHref([own, adminKey], 'usr_a', true), '/api-keys/?ws=all&heldBy=usr_a', 'the account lists only a person\'s own keys');
    assert.equal(keysStillWorkingHref([own], 'usr_a', false), '/api-keys/?ws=all&heldBy=usr_a', 'only the person themselves has that account page');
  });


  it('flags an invite link only the inviter\'s machine opens', () => {
    for (const url of ['http://localhost:4000/#invite=tokedex_iv_x', 'http://127.0.0.1:4000/#invite=tokedex_iv_x', 'http://[::1]:4000/#invite=tokedex_iv_x', 'http://gateway.localhost/#invite=tokedex_iv_x']) assert.equal(loopbackLink(url), true, url);
    for (const url of ['https://gateway.example.test/#invite=tokedex_iv_x', 'not a url']) assert.equal(loopbackLink(url), false, url);
  });

  it('counts a password as the gateway does, so a short one is caught before it is sent', () => {
    const config = parseAuthConfig({ object: 'auth_config', methods: [{ type: 'password', minLength: 8 }] })!;
    assert.equal(passwordTooShort(config, 'bluefox'), true);
    assert.equal(passwordTooShort(config, 'blue fox'), false);
    // NFKC first: one ligature is two letters to the gateway, and an astral character is one.
    assert.equal(passwordLength('\uFB01\uFB01\uFB01\uFB01'), 8);
    assert.equal(passwordTooShort(config, '\uFB01\uFB01\uFB01\uFB01'), false);
    assert.equal(passwordLength('\u{1F511}'.repeat(4)), 4);
    assert.equal(passwordTooShort(parseAuthConfig({ object: 'auth_config', methods: [] })!, 'x'), false, 'no minimum known, nothing refused here');
  });

  it('reads only a 404 as no user management, and anything else unreadable as a gateway it cannot tell', () => {
    const document = { object: 'auth_config', methods: [{ type: 'password' }] };
    assert.equal(readAuthConfigProbe(200, document).state, 'user-management');
    // The Python and Rust gateways have no such route: a text or empty 404.
    assert.deepEqual(readAuthConfigProbe(404, undefined), { state: 'absent' });
    assert.deepEqual(readAuthConfigProbe(404, { error: { message: 'not found' } }), { state: 'absent' });
    // A user-management gateway that is down or failing never reads as one without it.
    for (const [status, json] of [
      [null, undefined],
      [500, { error: { code: 'internal_error' } }],
      [503, undefined],
      [429, { error: { code: 'too_many_attempts' } }],
      [401, undefined],
      [200, undefined],
      [200, { object: 'features' }],
      [500, document],
    ] as const) {
      assert.deepEqual(readAuthConfigProbe(status, json), { state: 'unreachable' }, `${status} ${JSON.stringify(json)}`);
    }
  });

  it('reads invite, reset and error fragments, and refuses anything else', () => {
    assert.deepEqual(parseAuthFragment('#invite=tokedex_iv_abc'), { kind: 'invite', token: 'tokedex_iv_abc' });
    assert.deepEqual(parseAuthFragment('#reset=tokedex_rs_abc'), { kind: 'reset', token: 'tokedex_rs_abc' });
    assert.deepEqual(parseAuthFragment('#auth_error=sso_no_role'), { kind: 'auth_error', code: 'sso_no_role' });
    assert.equal(parseAuthFragment('#auth_error=<script>'), null);
    // A step-up round trip that confirmed it is the person comes back with one fixed marker.
    assert.deepEqual(parseAuthFragment('#step_up=confirmed'), { kind: 'step_up_confirmed' });
    for (const other of ['#step_up=yes', '#step_up=confirmed&x=1', '#step_up=']) assert.equal(parseAuthFragment(other), null, other);
    assert.equal(parseAuthFragment('#page-home'), null);
    assert.equal(parseAuthFragment(''), null);
  });



  it('has words of its own for every reason the gateway refuses a sign-in with', () => {
    const generic = signInErrorMessage('something_new');
    // An `#auth_error=` names no provider, so each line reads without one too.
    const contexts: readonly { readonly provider?: string }[] = [{}, { provider: 'Okta' }];
    for (const code of SIGN_IN_ERROR_CODES) {
      for (const context of contexts) {
        const text = signInErrorMessage(code, context);
        assert.notEqual(text, generic, code);
        assert.ok(!text.includes(code), `${code} is shown in words, not as the code`);
        assert.doesNotMatch(text, /\b(?:your|that|a|the) your identity provider\b|your identity provider account/i, `${code}: ${text}`);
      }
    }
    // Trying again cannot help an offboarded person, unread groups or the wrong account.
    for (const code of ['sso_deprovisioned', 'sso_groups_overage', 'sso_groups_missing', 'reauth_identity_mismatch']) assert.doesNotMatch(signInErrorMessage(code), /try again\./i, code);
    assert.match(signInErrorMessage('sso_groups_overage', { provider: 'Microsoft Entra ID' }), /too many groups for Microsoft Entra ID to list/);
    assert.match(signInErrorMessage('sso_groups_missing', { provider: 'Okta' }), /Okta did not say which groups you belong to/);
    assert.equal(signInErrorMessage('throttled', { retryAfterSeconds: 30 }), 'Too many attempts. Try again in 1 minute.');
    // A provider that never says when the person signed in cannot be fixed by trying again; one whose sign-in is old can.
    assert.match(signInErrorMessage('reauth_auth_time_missing', { provider: 'Okta' }), /Okta did not say when you last signed in/);
    assert.doesNotMatch(signInErrorMessage('reauth_auth_time_missing'), /try again\./i);
    assert.match(signInErrorMessage('reauth_auth_time_stale', { provider: 'Okta' }), /Sign out of Okta, sign in there again/);
    assert.notEqual(signInErrorMessage('reauth_auth_time_missing'), signInErrorMessage('reauth_auth_time_stale'));
    // A leaf the gateway re-exports as is, as it does the token grammar.
    assert.doesNotMatch(readFileSync(new URL('../sign-in-error-codes.ts', import.meta.url), 'utf8'), /^\s*import\b|\bfrom\s+['"]/m);
  });


  it('puts a control-plane refusal in plain words only where the gateway gave its generic one, and says the status of any other reply', () => {
    const refused = (code: string, message: string) => ({ error: { code, message } });
    assert.equal(controlErrorText(403, refused('permission_denied', 'this principal lacks the permission this route requires')), "You don't have permission to do this here. Ask an administrator if you need to.");
    assert.equal(controlErrorText(403, refused('grant_not_permitted', 'acting on this user needs every grant they hold')), "You can't act on this person: they hold access you don't.");
    assert.equal(controlErrorText(403, refused('session_required', 'this route needs a signed-in session, not a bearer credential')), "Only a person signed in with their own account can do this. A key can't, even one signed in to the dashboard.");
    assert.equal(controlErrorText(404, refused('not_found', 'not found')), 'Not found: it may have been removed, or it is outside what you can see.');
    assert.equal(controlErrorText(503, refused('access_store_unavailable', 'the access store could not be read or written')), 'The gateway could not reach its access store. Try again in a moment.');
    // A specific sentence under a generic code, one under a code with no words, and another gateway's, stay as written.
    assert.equal(controlErrorText(403, refused('permission_denied', 'this account may hold at most 25 keys of its own; revoke one first')), 'this account may hold at most 25 keys of its own; revoke one first');
    assert.equal(controlErrorText(409, refused('workspace_paused', 'Initech is paused: no key is created or rotated there until it is resumed')), 'Initech is paused: no key is created or rotated there until it is resumed');
    assert.equal(controlErrorText(400, { error: { message: 'unknown provider', type: 'invalid_request_error' } }), 'unknown provider');
    // The generic sentence of one code is not another's.
    assert.equal(controlErrorText(404, refused('invalid_link', 'not found')), 'not found');
    // A proxy's page, an empty body, or an envelope with no message: the status, not a bare "request failed".
    for (const [status, body] of [[502, '<html><title>502 Bad Gateway</title></html>'], [503, ''], [504, 'upstream request timeout'], [500, '{"error":{"code":"internal"}}']] as const) {
      assert.equal(controlErrorText(status, parseReply(body).json), `The request failed (${status}) and no reason came back. Try again in a moment.`);
    }
  });

  it('needs a CSRF token in every reply that establishes a session', () => {
    assert.equal(parseSessionEstablished({ object: 'session', principal: { kind: 'master', id: null, name: 'Master key' }, csrfToken: 't' }).principal?.kind, 'master');
    assert.equal(parseSessionEstablished({ object: 'session', user: { id: 'usr_a', displayName: 'Ada' }, csrfToken: 't' }).principal?.name, 'Ada');
    assert.throws(() => parseSessionEstablished({ object: 'session' }));
  });


  it('refuses a features document without a workspaces block that has a stage, instead of reading it as empty', () => {
    for (const workspaces of [undefined, null, [], 'team', {}, { flag: true }, { stage: 3 }]) {
      assert.throws(() => parseFeatures({ object: 'features', identityTier: 'team', workspaces }), UserManagementShapeError, JSON.stringify(workspaces));
    }
  });

  it('reads the access store a reader without status.read is not sent as a placeholder', () => {
    assert.deepEqual(parseFeatures({ object: 'features', identityTier: 'solo', workspaces: { stage: 'solo' } }).accessStore, { backend: '', replicated: false, propagationBoundMs: null, snapshotAgeMs: 0 });
    const store = { backend: 'postgres', revision: 7, replicated: true, propagationBoundMs: 5000, snapshotAgeMs: 120 };
    assert.deepEqual(parseFeatures({ object: 'features', identityTier: 'solo', workspaces: { stage: 'solo' }, accessStore: store }).accessStore, { backend: 'postgres', replicated: true, propagationBoundMs: 5000, snapshotAgeMs: 120 });
  });


  it('offers each preset where the principal holds all of it, as the gateway lets a key hold no grant its minter lacks', () => {
    // The gateway's own presets and scopable flags, as /control/v1/permissions serves them.
    const catalog = parsePermissionCatalog({
      object: 'permissions',
      permissions: [
        ...['status.read', 'catalogue.read', 'pricing.read', 'playground.use'].map((name) => ({ name, scopable: false })),
        ...['workspaces.read', 'workspace_rules.manage', 'inference_keys.read', 'inference_keys.manage', 'management_keys.read', 'management_keys.manage', 'budgets.read', 'spend.read', 'usage.read', 'audit.read'].map((name) => ({ name, scopable: true })),
      ],
      presets: [
        { id: 'key-manager', label: 'Key manager', description: '', permissions: ['inference_keys.read', 'inference_keys.manage', 'budgets.read', 'spend.read', 'usage.read'] },
        { id: 'viewer', label: 'Viewer', description: '', permissions: ['status.read', 'catalogue.read', 'inference_keys.read', 'management_keys.read', 'budgets.read', 'spend.read', 'usage.read'] },
        { id: 'finance', label: 'Finance', description: '', permissions: ['workspaces.read', 'usage.read', 'spend.read', 'budgets.read', 'pricing.read'] },
        { id: 'workspace-admin', label: 'Workspace admin', description: '', permissions: ['workspaces.read', 'workspace_rules.manage', 'inference_keys.read', 'inference_keys.manage', 'management_keys.read', 'management_keys.manage', 'budgets.read', 'spend.read', 'usage.read', 'audit.read'], requiredScope: 'workspaceIds' },
        { id: 'workspace-key-manager', label: 'Workspace key manager', description: '', permissions: ['inference_keys.read', 'inference_keys.manage', 'budgets.read', 'spend.read', 'usage.read'], requiredScope: 'workspaceIds' },
        { id: 'workspace-viewer', label: 'Workspace viewer', description: '', permissions: ['workspaces.read', 'inference_keys.read', 'budgets.read', 'spend.read', 'usage.read'], requiredScope: 'workspaceIds' },
      ],
    });
    assert.equal(catalog.scopable.has('inference_keys.manage') && !catalog.scopable.has('status.read'), true);
    // Each role's grants as the gateway confers them (roles.ts), and /me's install-wide permissions, the baseline catalogue.read among them.
    const PLAYGROUND = { permissions: ['playground.use'], scope: {} };
    const OWN_TOKENS = { permissions: ['management_keys.read', 'management_keys.manage'], scope: { self: true } };
    const person = (grants: readonly { permissions: readonly string[]; scope: Record<string, unknown> }[]) => ({
      kind: 'user' as const, id: 'usr_me', grants,
      installPermissions: [...new Set(['catalogue.read', ...grants.filter((statement) => Object.keys(statement.scope).length === 0).flatMap((statement) => statement.permissions)])],
    });
    const fitted = (me: Parameters<typeof fitPresets>[0], personal = true) => fitPresets(me, catalog, personal).map((entry) => [entry.preset.id, entry.scope]);
    const developer = [{ permissions: ['workspaces.read', 'budgets.read'], scope: { workspaceIds: ['ws_search'] } }, { permissions: ['inference_keys.read', 'usage.read', 'spend.read', 'inference_keys.manage'], scope: { workspaceIds: ['ws_search'], self: true } }];
    const admin = [{ permissions: ['workspaces.read', 'workspace_rules.manage', 'users.read', 'users.manage', 'invites.create', 'inference_keys.read', 'inference_keys.manage', 'management_keys.read', 'management_keys.manage', 'usage.read', 'spend.read', 'budgets.read', 'audit.read'], scope: { workspaceIds: ['ws_support'] } }];
    const viewer = [{ permissions: ['status.read', 'catalogue.read', 'workspaces.read', 'inference_keys.read', 'management_keys.read', 'usage.read', 'spend.read', 'budgets.read', 'audit.read', 'users.read', 'pricing.read'], scope: {} }];
    assert.deepEqual(fitted(person([PLAYGROUND, OWN_TOKENS])), [], 'a member with no role in a workspace holds no preset');
    assert.deepEqual(fitted(person([PLAYGROUND, OWN_TOKENS, ...developer])), [
      ['workspace-key-manager', { workspaceIds: ['ws_search'], userIds: ['usr_me'] }],
      ['workspace-viewer', { workspaceIds: ['ws_search'], userIds: ['usr_me'] }],
    ], 'a developer: their own keys in Search');
    // What a developer holds for the whole workspace (the workspace itself, its budgets) stays workspace-wide; the rest is theirs only.
    assert.deepEqual(fitPresets(person([PLAYGROUND, OWN_TOKENS, ...developer]), catalog, true).map((entry) => entry.grants), [
      [
        { permissions: ['budgets.read'], scope: { workspaceIds: ['ws_search'] } },
        { permissions: ['inference_keys.read', 'inference_keys.manage', 'spend.read', 'usage.read'], scope: { workspaceIds: ['ws_search'], userIds: ['usr_me'] } },
      ],
      [
        { permissions: ['workspaces.read', 'budgets.read'], scope: { workspaceIds: ['ws_search'] } },
        { permissions: ['inference_keys.read', 'spend.read', 'usage.read'], scope: { workspaceIds: ['ws_search'], userIds: ['usr_me'] } },
      ],
    ]);
    // At most 64 workspaces to a choice, as the gateway reads a key's scope.
    const many = Array.from({ length: 65 }, (_, index) => `ws_${String(index).padStart(3, '0')}`);
    const viewerIn = person([{ permissions: ['workspaces.read', 'inference_keys.read', 'usage.read', 'spend.read', 'budgets.read', 'audit.read'], scope: { workspaceIds: many } }]);
    assert.deepEqual(fitPresets(viewerIn, catalog, true).map((entry) => entry.scope.workspaceIds?.length), [64, 1]);
    assert.deepEqual(fitted(person([PLAYGROUND, OWN_TOKENS, ...admin])), [
      ['workspace-admin', { workspaceIds: ['ws_support'] }],
      ['workspace-key-manager', { workspaceIds: ['ws_support'] }],
      ['workspace-viewer', { workspaceIds: ['ws_support'] }],
    ], 'a workspace admin: all of Support');
    assert.deepEqual(fitted(person([PLAYGROUND, OWN_TOKENS, ...admin, ...developer])).map(([id, scope]) => `${String(id)} ${JSON.stringify(scope)}`), [
      'workspace-admin {"workspaceIds":["ws_support"]}',
      'workspace-key-manager {"workspaceIds":["ws_support"]}',
      'workspace-key-manager {"workspaceIds":["ws_search"],"userIds":["usr_me"]}',
      'workspace-viewer {"workspaceIds":["ws_support"]}',
      'workspace-viewer {"workspaceIds":["ws_search"],"userIds":["usr_me"]}',
    ], 'one choice where they run it all, another where they hold their own keys');
    assert.deepEqual(fitted(person([PLAYGROUND, OWN_TOKENS, ...viewer])), [['viewer', {}], ['finance', {}]], 'an org viewer: install-wide reads');
    assert.deepEqual(fitted(person([PLAYGROUND, OWN_TOKENS, ...viewer]), false), [['viewer', {}], ['finance', {}]]);
    assert.deepEqual(fitted(person([PLAYGROUND, OWN_TOKENS, ...admin]), false), [], 'a key nobody holds carries install-wide presets only');
    assert.equal(fitPresets({ kind: 'master', id: null, grants: null, installPermissions: [] }, catalog, false).length, 3, 'the master key holds every install-wide preset');
    assert.deepEqual(fitPresets(null, catalog, true), []);
    // A drawer starts on the least: Viewer, else Workspace viewer, else what manages fewest.
    assert.equal(leastPreset(fitPresets(person([PLAYGROUND, OWN_TOKENS, ...admin]), catalog, true))?.preset.id, 'workspace-viewer', 'not Workspace admin, though it comes first');
    assert.equal(leastPreset(fitPresets({ kind: 'master', id: null, grants: null, installPermissions: [] }, catalog, false))?.preset.id, 'viewer');
    const keyManagers = fitPresets({ kind: 'master', id: null, grants: null, installPermissions: [] }, { ...catalog, presets: catalog.presets.filter((preset) => preset.id === 'key-manager' || preset.id === 'finance') }, false);
    assert.equal(leastPreset(keyManagers)?.preset.id, 'finance', 'nothing to manage before keys to manage');
    assert.equal(leastPreset([]), undefined);
    // Where each reaches, in words.
    const names = (workspaceId: string) => ({ ws_search: 'Search', ws_support: 'Support' })[workspaceId] ?? workspaceId;
    assert.equal(presetReachText({}, names), 'Everywhere');
    assert.equal(presetReachText({ workspaceIds: ['ws_support'] }, names), 'In Support');
    assert.equal(presetReachText({ workspaceIds: ['ws_search', 'ws_support', 'ws_x'], userIds: ['usr_me'] }, names), 'Yours only, in Search, Support and ws_x');
  });

  it('judges a permission over one key or person as the gateway does, not by whether it is held anywhere', () => {
    const me = (kind: string, grants: unknown) => parseMe({ object: 'principal', kind, id: kind === 'user' ? 'usr_dev' : 'mk_1', permissions: [], grants });
    // A developer in Search: their own keys there, nobody else's, and nothing elsewhere.
    const developer = me('user', [{ permissions: ['inference_keys.read', 'inference_keys.manage'], scope: { workspaceIds: ['ws_search'], self: true } }]);
    assert.equal(meAllows(developer, 'inference_keys.manage', { workspaceId: 'ws_search', userId: 'usr_dev' }), true, 'their own key');
    assert.equal(meAllows(developer, 'inference_keys.manage', { workspaceId: 'ws_search', userId: 'usr_other' }), false, 'a teammate\'s key');
    assert.equal(meAllows(developer, 'inference_keys.manage', { workspaceId: 'ws_search', userId: null }), false, 'a workspace key');
    assert.equal(meAllows(developer, 'inference_keys.manage', { workspaceId: 'ws_support', userId: 'usr_dev' }), false, 'another workspace');
    // An org viewer manages their own access tokens, which reaches no admin key.
    const viewer = me('user', [{ permissions: ['management_keys.read'], scope: {} }, { permissions: ['management_keys.read', 'management_keys.manage'], scope: { self: true } }]);
    assert.equal(meAllows(viewer, 'management_keys.manage', { workspaceId: null, userId: null }), false, 'an org admin key');
    assert.equal(meAllows(viewer, 'management_keys.manage', { workspaceId: null, userId: 'usr_dev' }), true, 'their own token');
    assert.equal(meAllows(viewer, 'management_keys.read', {}), true);
    // A workspace admin manages people in their workspace, never a person install-wide.
    const admin = me('user', [{ permissions: ['users.manage', 'management_keys.manage'], scope: { workspaceIds: ['ws_support'] } }]);
    assert.equal(meAllows(admin, 'users.manage', {}), false);
    assert.equal(meAllows(admin, 'management_keys.manage', { workspaceId: 'ws_support' }), true);
    assert.equal(meAllows(admin, 'management_keys.manage', { workspaceId: 'ws_search' }), false);
    // Named people; the master key over everything; an admin key's `self` names no one /me reveals; an unread principal nothing.
    const named = me('user', [{ permissions: ['inference_keys.manage'], scope: { userIds: ['usr_a', 'usr_dev'], self: true } }]);
    assert.deepEqual([meAllows(named, 'inference_keys.manage', { userId: 'usr_dev' }), meAllows(named, 'inference_keys.manage', { userId: 'usr_a' })], [true, false], '`self` narrows the named people to the principal');
    assert.equal(meAllows(parseMe({ object: 'principal', kind: 'master', permissions: [], grants: null }), 'users.manage', {}), true);
    assert.equal(meAllows(me('management_key', [{ permissions: ['management_keys.manage'], scope: { self: true } }]), 'management_keys.manage', { userId: 'usr_dev' }), false);
    assert.equal(meAllows(null, 'catalogue.read', {}), false);
  });

  it('turns a refused read or a reply it cannot read into the error the page shows, keeping what did read', async () => {
    const features = { object: 'features', identityTier: 'team', workspaces: { stage: 'team' } };
    const me = { object: 'me', kind: 'user', id: 'usr_a', name: 'Ada', permissions: [] };
    const reads = (replies: Readonly<Record<string, unknown>>) => readSessionContext(async (spec) => {
      const reply = replies[spec.url];
      if (reply instanceof Error) throw reply;
      return reply;
    });
    const both = await reads({ '/control/v1/features': features, '/control/v1/me': me });
    assert.deepEqual([both.features?.identityTier, both.me?.name, both.error], ['team', 'Ada', '']);
    const drifted = await reads({ '/control/v1/features': { ...features, workspaces: undefined }, '/control/v1/me': me });
    assert.deepEqual([drifted.features, drifted.me?.name, drifted.error], [null, 'Ada', 'unexpected /control/v1/features response shape']);
    const refused = await reads({ '/control/v1/features': features, '/control/v1/me': new Error('the gateway is unavailable') });
    assert.deepEqual([refused.features?.identityTier, refused.me, refused.error], ['team', null, 'the gateway is unavailable']);
  });
});

describe('money, meters and charts', () => {




  it('reads the calls served with no price by provider model ID, and what pricing them did', () => {
    const usage = parseUnpricedUsage({
      object: 'list', retentionDays: 400,
      data: [
        { provider: 'acme', model: 'acme/beta-1', models: ['team/beta'], deploymentIds: ['d1'], calls: 12, estimatedCalls: 2,
          usage: { inputTokens: 3_000_000, outputTokens: 1_000_000, cachedInputTokens: 1_000_000 }, firstSeenAt: '2026-11-02T10:00:00.000Z', lastSeenAt: '2026-11-30T10:00:00.000Z', price: null },
        { provider: 'acme', model: 'alpha-1', models: [], calls: 1, estimatedCalls: 0, usage: {}, firstSeenAt: null, lastSeenAt: null, price: { source: 'override', free: false } },
      ],
    });
    assert.equal(usage.retentionDays, 400);
    assert.deepEqual(usage.data.map((row) => [unpricedModelName(row), row.calls, row.estimatedCalls, row.price]), [
      ['team/beta', 12, 2, null],
      ['alpha-1', 1, 0, { source: 'override', free: false }],
    ]);
    assert.equal(unpricedOf(usage, 'acme', 'alpha-1')?.calls, 1);
    assert.equal(unpricedOf(usage, 'other', 'alpha-1'), undefined);
    assert.equal(unpricedOf(null, 'acme', 'alpha-1'), undefined);
    assert.equal(unpricedPriceHref(usage.data[0]!), '/pricing/?unpriced=acme%3Aacme%2Fbeta-1');
    // 2M uncached input at $1, 1M cached at the input rate, 1M output at $2.
    assert.equal(estimateUnpricedCost(usage.data[0]!, { input: '1', output: '2' }), 5);
    assert.equal(estimateUnpricedCost(usage.data[0]!, { input: '1', output: '2', cachedInput: '0.1' }), 4.1);
    // Of 3M input: 1M read at $0.10 and 0.5M written at $1.25, the rest at $1; 1M out at $2.
    assert.equal(estimateUnpricedCost({ ...usage.data[0]!, cacheCreationInputTokens: 500_000 }, { input: '1', output: '2', cachedInput: '0.1', cacheWrite: '1.25' }), 1.5 + 0.1 + 0.625 + 2);
    assert.equal(ratesInWords({ input: '3', output: '15', cachedInput: '0.30', cacheWriteLong: '6' }), 'USD 3 input / 15 output / 0.30 cached input / 6 1-hour cache write per million tokens');
    assert.equal(ratesInWords({ input: '1', output: '2' }), 'USD 1 input / 2 output per million tokens');
    assert.deepEqual(parseReprice({ calls: 3, estimatedCalls: 1, unpricedCalls: 0, cost: { amount: '6.000000', currency: 'USD' }, workspaceIds: ['ws_1'] }),
      { calls: 3, estimatedCalls: 1, unpricedCalls: 0, cost: '6.000000', workspaceIds: ['ws_1'] });
    assert.equal(parseReprice({ calls: 3, estimatedCalls: 0, unpricedCalls: 0, cost: null, workspaceIds: [] }).cost, null, 'a reader who may not see money sees none');
    assert.deepEqual(['0.000043', 0.004, '0', '6.000000'].map(spendInWords), ['less than $0.01', 'less than $0.01', '$0.00', '$6.00']);
    assert.deepEqual([estimatedCallsText(0, 'present'), estimatedCallsText(1, 'present'), estimatedCallsText(2, 'past'), estimatedCallsText(1, 'past')], [
      '', ' 1 had no usage report and is priced from an estimate.', ' 2 had no usage report and were priced from an estimate.', ' 1 had no usage report and was priced from an estimate.',
    ]);
  });


  it('prices a model\'s earlier calls with its override only when asked, and asks the gateway to price or preview them', () => {
    const body = (spec: RequestSpec) => JSON.parse(String(spec.body)) as unknown;
    assert.deepEqual(body(controlRequests.setPrice('acme', 'beta-1', { input: '1', output: '2' })), { provider: 'acme', model: 'beta-1', price: { input: '1', output: '2' } });
    assert.deepEqual(body(controlRequests.setPrice('acme', 'beta-1', { input: '1', output: '2' }, undefined, true)), { provider: 'acme', model: 'beta-1', price: { input: '1', output: '2' }, applyToUnpriced: true });
    assert.deepEqual([controlRequests.unpricedUsage().method, controlRequests.unpricedUsage().url], ['GET', '/control/v1/pricing/unpriced']);
    const preview = controlRequests.repriceUnpriced('acme', 'beta-1', true);
    assert.deepEqual([preview.method, preview.url, body(preview)], ['POST', '/control/v1/pricing/unpriced/reprice', { provider: 'acme', model: 'beta-1', dryRun: true }]);
    assert.deepEqual(body(controlRequests.repriceUnpriced('acme', 'beta-1', false)), { provider: 'acme', model: 'beta-1' });
  });



  it('turns a meter amber at 75% and red at its limit', () => {
    const at = (spent: string) => budgetMeter({ amount: spent }, { amount: '50' }, 'month');
    assert.deepEqual(at('12.40'), { percent: 25, tone: 'ok', text: '$12.40 of $50.00 this month' });
    assert.equal(at('40')?.tone, 'warn');
    assert.deepEqual([at('75')?.tone, at('75')?.percent], ['err', 100]);
    assert.equal(budgetMeter(null, { amount: '1' }, 'day'), null);
    assert.deepEqual([meterTone(74.9), meterTone(75), meterTone(99.9), meterTone(100), meterTone(140)], ['ok', 'warn', 'warn', 'err', 'err']);
  });

  it('says when a parent budget is the one that binds', () => {
    const limits: SubjectLimitsView = {
      spend: { day: null, week: null, month: null, total: null },
      rateLimits: [],
      budgets: [
        { budgetId: 'bud_a', scope: { kind: 'key', id: KEY_ID }, window: 'month', appliesVia: 'explicit', limit: { amount: '50' }, spent: null, remaining: { amount: '40' }, resetsAt: null, exceeded: false, constraining: false },
        { budgetId: 'bud_b', scope: { kind: 'org', id: 'org_default' }, window: 'month', appliesVia: 'explicit', limit: { amount: '500' }, spent: null, remaining: { amount: '5' }, resetsAt: null, exceeded: false, constraining: true },
      ],
    };
    assert.equal(effectiveLimitProvenance(limits, 'key'), "Capped by the gateway's $500.00 monthly budget");
    assert.equal(primaryBudget(limits, 'key')?.budgetId, 'bud_b', 'the meter shows the binding parent, not the key budget that still has room');
    const workspace = { ...limits.budgets[1]!, scope: { kind: 'workspace' as const, id: 'ws_acme' } };
    assert.equal(effectiveLimitProvenance({ ...limits, budgets: [limits.budgets[0]!, workspace] }, 'key'), "Capped by the workspace's $500.00 monthly budget");
    assert.equal(effectiveLimitProvenance({ ...limits, budgets: [limits.budgets[0]!, { ...workspace, window: 'total' }] }, 'key'), "Capped by the workspace's $500.00 lifetime budget");
    assert.equal(effectiveLimitProvenance({ ...limits, budgets: [{ ...limits.budgets[0]!, constraining: true }] }, 'key'), null);
    const holder = parseSubjectLimits({ budgets: [{ budgetId: 'bud_dana', scope: { kind: 'member', id: 'ws_support:usr_dana' }, window: 'week', appliesVia: 'explicit', limit: { amount: '25.000000', currency: 'USD' }, constraining: true }], spend: {} });
    assert.equal(effectiveLimitProvenance(holder, 'key'), "Capped by its holder's $25.00 weekly budget", 'a person\'s budget in the key\'s workspace');
  });

  it('shows an exhausted per-key default even when a template budget has room on the same counter', () => {
    const template = { budgetId: 'bud_template', scope: { kind: 'key', id: KEY_ID }, window: 'month', appliesVia: 'explicit', limit: { amount: '50' }, spent: { amount: '0.012' }, remaining: { amount: '49.988' }, exceeded: false, constraining: false };
    const inherited = { ...template, budgetId: 'bud_default', appliesVia: 'default', limit: { amount: '0.01' }, remaining: { amount: '0' }, exceeded: true, constraining: true };
    for (const budgets of [[template, inherited], [inherited, template]]) {
      const limits = parseSubjectLimits({ budgets, spend: {} });
      const shown = primaryBudget(limits, 'key')!;
      assert.equal(shown.budgetId, 'bud_default');
      assert.equal(shown.exceeded, true);
      assert.deepEqual(budgetMeter(shown.spent, shown.limit, shown.window), { percent: 100, tone: 'err', text: '$0.01 of $0.01 this month' });
      assert.equal(effectiveLimitProvenance(limits, 'key'), 'Capped by the $0.01 monthly per-key default');
    }
    const hidden = parseSubjectLimits({ budgets: [{ ...inherited, limit: null, spent: null, remaining: null }, template], spend: {} });
    assert.equal(primaryBudget(hidden, 'key')?.limit, null, 'a hidden binding amount is not replaced with the nonbinding template amount');
    assert.equal(effectiveLimitProvenance(hidden, 'key'), 'Capped by the monthly per-key default');
  });


  it('stacks series by rank, folds the rest and keeps hidden series in the legend', () => {
    const point = (bucket: string, calls: number) => ({ bucket, calls, totalTokens: calls * 10, costUsd: calls / 10, inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, nonCachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, usageReported: calls, costReported: calls, errored: 0, rejected: 0 });
    const series = (name: string, values: readonly number[]) => ({ name, totals: point('', values.reduce((sum, value) => sum + value, 0)), points: values.map((value, index) => point(`b${index}`, value)) });
    const response = { buckets: ['b0', 'b1'], series: [series('big', [3, 1]), series('small', [1, 1]), series('__other__', [0, 2])] };
    const model = seriesChartModel(response, 'calls');
    assert.equal(model.max, 4);
    assert.deepEqual(model.legend.map((entry) => [entry.series, entry.colour]), [['big', 1], ['small', 2], ['__other__', 0]]);
    assert.deepEqual(model.columns[0]!.segments.map((segment) => [segment.series, segment.from, segment.height]), [['big', 0, 0.75], ['small', 0.75, 0.25]]);
    const hidden = seriesChartModel(response, 'calls', new Set(['big']));
    assert.equal(hidden.max, 3);
    assert.equal(hidden.legend[0]!.hidden, true);
    assert.deepEqual(seriesWindowFor('7d', NOW), { interval: 'hour', since: new Date(NOW - 7 * 86_400_000).toISOString() });
    assert.equal(seriesWindowFor('all', NOW).interval, 'day');
  });

});

describe('scripts', () => {

  it('marks what only a signed-in session may send, so it is never copied as a script', () => {
    const USER = 'usr_a';
    const marked = [
      controlRequests.updateIdentitySettings({ sessionIdleMinutes: 45 }),
      controlRequests.signOutEveryone(),
      controlRequests.createManagementKey({ name: 'cli', personal: true, preset: 'viewer', expiry: { expiresIn: '30d' } }),
      controlRequests.rotateKey({ type: 'management', id: 'mk_1', owner: { kind: 'personal', userId: USER, workspaceId: null } }, 'now'),
      controlRequests.deprovision(USER, { planDigest: 'sha256:abc', keys: {} }),
      controlRequests.resetLink(USER),
      controlRequests.signUserOutEverywhere(USER),
      controlRequests.endUserSession(USER, 'ses_1'),
      controlRequests.unlinkIdentity(USER, 'idn_1'),
      controlRequests.clearProvisioning('okta', 'scu_1'),
      controlRequests.pickupKey('ik_1'),
      controlRequests.mintPlaygroundKey('ws_search'),
      controlRequests.endOtherSessions(),
      controlRequests.changePassword({ newPassword: 'saffron lantern harbour kettle' }),
    ];
    for (const spec of marked) assert.equal(spec.sessionOnly, true, `${spec.method} ${spec.url}`);
    const open = [
      // A person's own API key: their own access token, which acts as them, makes or rotates it from a script too.
      controlRequests.rotateKey({ type: 'inference', id: 'ik_1', owner: { kind: 'personal', userId: USER, workspaceId: 'ws_search' } }, 'now'),
      controlRequests.createInferenceKey({ name: 'mine', allowedModels: null, expiry: { expiresIn: '30d' }, owner: { kind: 'personal', userId: USER, workspaceId: 'ws_search' } }),
      controlRequests.createManagementKey({ name: 'ci', personal: false, preset: 'viewer', expiry: { expiresIn: '30d' } }),
      controlRequests.rotateKey({ type: 'management', id: 'mk_1', owner: { kind: 'none', userId: null, workspaceId: null } }, 'now'),
      controlRequests.rotateKey({ type: 'inference', id: 'ik_1', owner: { kind: 'service', userId: null, workspaceId: 'ws_search' } }, 'now'),
      controlRequests.createInferenceKey({ name: 'ci', allowedModels: null, expiry: { expiresIn: '30d' } }),
      controlRequests.createInferenceKey({ name: 'offered', allowedModels: null, expiry: { expiresIn: '30d' }, owner: { kind: 'personal', userId: USER, workspaceId: null }, secretless: true }),
      controlRequests.renameUser(USER, 'x'),
      controlRequests.setAssignments(USER, { assignments: [{ role: 'member' }] }),
    ];
    for (const spec of open) assert.equal(spec.sessionOnly, undefined, `${spec.method} ${spec.url}`);
    // What the target decides, the caller marks: handing out or acting on administrative authority.
    assert.equal(sessionOnly(controlRequests.renameUser(USER, 'x'), false).sessionOnly, undefined);
    assert.equal(sessionOnly(controlRequests.renameUser(USER, 'x'), true).sessionOnly, true);
    assert.deepEqual(['owner', 'admin', 'workspace_admin'].map((role) => assignmentsAdminGrade([{ role }])), [true, true, true]);
    assert.deepEqual(['viewer', 'member', 'workspace_developer', 'workspace_viewer'].map((role) => assignmentsAdminGrade([{ role }])), [false, false, false, false]);
    assert.equal(assignmentsAdminGrade([{ role: 'member' }, { role: 'workspace_admin' }]), true);
  });
});

describe('the selected workspace on list reads, and the playground key', () => {
  it('narrows people, invites, budgets and keys to one workspace, url-encoded, and to none with no workspace named', () => {
    assert.equal(controlRequests.users({ status: 'active', workspaceId: 'ws_a/b', limit: 50 }).url, '/control/v1/users?status=active&workspaceId=ws_a%2Fb&limit=50');
    assert.equal(controlRequests.users({ status: 'active' }).url, '/control/v1/users?status=active');
    assert.equal(controlRequests.invites('pending', 'ws_a').url, '/control/v1/invites?status=pending&workspaceId=ws_a');
    assert.equal(controlRequests.invites(undefined, 'ws_a').url, '/control/v1/invites?workspaceId=ws_a');
    assert.equal(controlRequests.invites('pending').url, '/control/v1/invites?status=pending');
    assert.deepEqual(controlRequests.budgetsIn('ws_a/b'), { url: '/control/v1/budgets?workspaceId=ws_a%2Fb', method: 'GET', headers: {} });
    assert.equal(controlRequests.keys('inference', { status: 'active', workspaceId: 'ws_a', limit: 50 }).url, '/control/v1/inference-keys?status=active&workspaceId=ws_a&limit=50');
    assert.equal(controlRequests.keys('management', { workspaceId: 'ws_a' }).url, '/control/v1/management-keys?workspaceId=ws_a');
    assert.equal(controlRequests.keys('inference', { status: 'active' }).url, '/control/v1/inference-keys?status=active');
  });

});

describe('offboarding', () => {
  const base = { lastUsedAt: null, graces: ['now', '1h', '24h'] as const, defaultGrace: 'now' as const, holdsSecret: true, via: null, holder: null };
  const plan: OffboardingPlanView = {
    userId: 'usr_grace',
    planDigest: 'sha256:abc',
    sessions: 2,
    personalKeys: [{ ...base, keyId: 'K1', name: 'laptop', type: 'inference', actions: ['revoke', 'transfer'], defaultAction: 'revoke' }],
    personalTokens: [{ ...base, keyId: 'K2', name: 'cli', type: 'management', actions: ['revoke'], defaultAction: 'revoke', graces: [], defaultGrace: 'now' }],
    automationKeys: [
      { ...base, keyId: 'K3', name: 'support-bot', type: 'inference', actions: ['rotate', 'revoke', 'keep'], defaultAction: 'rotate', holdsSecret: false, defaultGrace: '24h' },
      { ...base, keyId: 'K4', name: 'ci-admin', type: 'management', actions: ['rotate', 'revoke'], defaultAction: 'rotate', graces: ['now'], via: 'K5' },
    ],
    othersKeys: [{ ...base, keyId: 'K6', name: 'for mo', type: 'inference', actions: ['keep', 'revoke'], defaultAction: 'keep', holdsSecret: false, holder: 'usr_mo' }],
    pendingInvites: 1,
    transferTargets: [],
    roles: [],
    notes: [],
  };
  const SEARCH_KEY = { kind: 'service', userId: null, workspaceId: 'ws_search' } as const;

  it('holds the new secrets an offboarding reveals until each is copied, and is never closed while it is applied', () => {
    const revealed = [
      { keyId: 'K3', name: 'support-bot', token: 'tokedex_ik_one', warning: null },
      { keyId: 'K4', name: 'ci-admin', token: 'tokedex_mk_two', warning: null },
    ];
    assert.deepEqual(offboardingUncopied(revealed, new Set()), ['support-bot', 'ci-admin']);
    assert.deepEqual(offboardingUncopied(revealed, new Set(['K3'])), ['ci-admin'], 'one of two copied is not enough');
    assert.deepEqual(offboardingUncopied(revealed, new Set(['K3', 'K4'])), []);
    assert.deepEqual(offboardingUncopied([], new Set()), []);
    // Escape, the backdrop or ×: ask while a secret is uncopied, close once none is, and do nothing mid-apply.
    assert.equal(offboardingClose({ pending: false, uncopied: ['ci-admin'] }), 'ask');
    assert.equal(offboardingClose({ pending: false, uncopied: [] }), 'close');
    assert.equal(offboardingClose({ pending: true, uncopied: [] }), 'ignore');
  });

  it('starts every key at the action and grace the gateway proposes, and submits the plan it reviewed', () => {
    const choices = defaultOffboardingChoices(plan);
    assert.deepEqual(deprovisionDecision(plan, choices), {
      planDigest: 'sha256:abc',
      keys: { K1: { action: 'revoke' }, K2: { action: 'revoke' }, K3: { action: 'rotate', grace: '24h' }, K4: { action: 'rotate', grace: 'now' }, K6: { action: 'keep' } },
    });
    const transfer = { ...choices, K1: { action: 'transfer' as const, grace: '1h' as const } };
    assert.deepEqual(offboardingIncomplete(plan, transfer), ['laptop']);
    assert.deepEqual(deprovisionDecision(plan, { ...transfer, K1: { ...transfer.K1, to: SEARCH_KEY } }).keys['K1'], { action: 'transfer', grace: '1h', to: SEARCH_KEY });
  });


  it('refuses a plan without its transfer targets, roles or notes, which would otherwise offer no transfer or hide a role', () => {
    const shapes: readonly Record<string, unknown>[] = [
      { planDigest: undefined },
      { transferTargets: undefined },
      { transferTargets: null },
      { transferTargets: {} },
      { roles: undefined },
      { roles: { roles: [] } },
      { notes: undefined },
      { notes: 'none' },
      // The nested block the plan no longer has is not read in place of them.
      { transferTargets: undefined, roles: undefined, notes: undefined, workspaces: { transferTargets: [], notes: [], details: { roles: [] } } },
      // A target is sent back as the owner it names: one without an owner is not understood.
      { transferTargets: [{ label: 'Workspace key in Search' }] },
      { transferTargets: [{ to: SEARCH_KEY, label: 'Workspace key in Search' }] },
      { transferTargets: [{ owner: 'ws_search', label: 'Workspace key in Search' }] },
      { transferTargets: ['ws_search'] },
    ];
    for (const shape of shapes) assert.throws(() => parseOffboardingPlan({ ...plan, ...shape }), UserManagementShapeError, JSON.stringify(shape));
  });


});

describe('the shared first key within its caller\'s bounds', () => {
  const catalogue = ['fast', 'big', 'vision'];
  const DAY = 86_400_000;


  it('names only the models the caller may, and stops at their access end, as that instant', () => {
    const accessEnd = new Date(NOW + 7 * DAY).toISOString();
    const draft = firstKeyDraft({ name: 'Claude Code', now: NOW, shape: { models: catalogue, latestExpiresAt: accessEnd } });
    assert.deepEqual([draft.allowedModels, draft.expiry], [catalogue, { expiresAt: accessEnd }]);
    // Nothing ends it (no template lifetime, policy or access end): the one-click 30 days, never no expiry.
    const later = firstKeyDraft({ name: 'k', now: NOW, shape: { models: null, latestExpiresAt: null } });
    assert.deepEqual([later.allowedModels, later.expiry], [null, { expiresIn: '30d' }]);
    assert.deepEqual(firstKeyDraft({ name: 'k', now: NOW }).expiry, { expiresIn: '30d' }, 'a key with no preview');
  });

  it('keeps a template lifetime longer than the one-click 30 days', () => {
    const templateEnd = new Date(NOW + 90 * DAY).toISOString();
    assert.deepEqual(firstKeyDraft({ name: 'k', now: NOW, shape: { latestExpiresAt: templateEnd } }).expiry, { expiresAt: templateEnd });
  });

  it('says so up front when nothing would be allowed, instead of asking to be refused', () => {
    assert.throws(() => firstKeyDraft({ name: 'k', now: NOW, shape: { models: [] } }), FirstKeyUnavailable);
    assert.throws(() => firstKeyDraft({ name: 'k', now: NOW, shape: { latestExpiresAt: new Date(NOW - 1).toISOString() } }), /access here has ended/);
  });
});
