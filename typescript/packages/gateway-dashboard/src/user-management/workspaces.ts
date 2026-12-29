// The workspaces model's pure dashboard logic: the request builders for its
// `/control/v1/{workspaces,policy,templates}` routes, the parsers that
// narrow their replies, and every rule its pages render: which disclosure
// stage the reader is in and which words it may read there, the review
// dialog's sections, provenance, the Spend report, invite sentences, the
// role-assignment edits a member change sends, a change to when a member's
// access ends, and the Keys tab's filters with the Overview figures that
// open them.
// The components in `frontend/components/user-management/workspaces/` hold
// the DOM and the fetches; every decision they show is made here.
//
// PURE, like `client.ts` and `shared.ts`: no DOM, no fetch, no Node modules,
// and runtime imports from those pure modules alone.

import type { RequestSpec } from '../client.js';
import { get, num, numOrNull, queryString, str, strOrNull, strings } from '../client-kit.js';
import { ROUTER_PREFIX } from '../model-choice.js';
import {
  BUDGET_WINDOWS,
  FirstKeyUnavailable,
  GROUP_OTHER,
  UserManagementShapeError,
  MONTH_NAMES,
  ONE_CLICK_KEY_EXPIRY,
  V1,
  assignmentsAdminGrade,
  budgetAdjective,
  controlRequests,
  expiryTermText,
  expectObject,
  formatLocal,
  expiryPresets,
  formatUsd,
  formatUtc,
  parsePriceRates,
  isObject,
  keyListFiltersOf,
  list,
  meAllows,
  meHolds,
  ROLE_ASSIGNMENTS_LIMIT,
  ROLE_EXPECTED_LIMIT,
  obj,
  oneOf,
  ownKeyReach,
  parseAdjustment,
  segment,
  send,
  sessionOnly,
  unownedKeyReach,
  type AssignmentBody,
  type ChartSeriesInput,
  type RoleAssignmentsBody,
  type ExpiryChoice,
  type FirstKeyShape,
  type KeyFilterOffers,
  type KeyFilters,
  usdInput,
} from './shared.js';
import type { BudgetView, FeaturesView, GrantStatementView, IdentityTier, KeyAdjustmentView, KeyOwnerView, KeyType, MeView, OffboardingRoleView, PriceRatesView, PricingView, PrincipalKind, RoleAssignmentView, UserView } from './shared-dto.js';

// ── Narrowing ────────────────────────────────────────────────────────────────

type Fields = Readonly<Record<string, unknown>>;

const flagOf = (value: unknown): boolean => value === true;

// ── Constants the server also holds ──────────────────────────────────────────

export const DEFAULT_WORKSPACE_ID = 'ws_default';
/** The Default workspace's name until someone renames it. */
export const DEFAULT_WORKSPACE_NAME = 'Default';

/** The seeded key templates are code constants on the server, with these fixed ids. */
export const TEMPLATE_IDS = {
  codingAgent: 'tpl_00000000000000000000000001',
  productionService: 'tpl_00000000000000000000000002',
  contractor: 'tpl_00000000000000000000000003',
} as const;

export const WORKSPACE_PURPOSES = ['project', 'team', 'app', 'environment', 'sandbox'] as const;
export type WorkspacePurpose = (typeof WORKSPACE_PURPOSES)[number];

/** What the New workspace form starts on. */
export const DEFAULT_PURPOSE: WorkspacePurpose = 'project';

export const WORKSPACE_ROLES = ['admin', 'developer', 'viewer'] as const;
export type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

/** How the foundation stores each workspace role: a role assignment scoped to the workspace. */
export const WORKSPACE_ROLE_IDS: Readonly<Record<WorkspaceRole, string>> = {
  admin: 'workspace_admin',
  developer: 'workspace_developer',
  viewer: 'workspace_viewer',
};

export const ORG_ROLES = ['owner', 'admin', 'viewer', 'member'] as const;
export type OrgRole = (typeof ORG_ROLES)[number];

const ROLE_RANK: Readonly<Record<WorkspaceRole, number>> = { admin: 3, developer: 2, viewer: 1 };

export function workspaceRoleOf(roleId: string): WorkspaceRole | null {
  return WORKSPACE_ROLES.find((role) => WORKSPACE_ROLE_IDS[role] === roleId) ?? null;
}

// ── Disclosure: the stage, and the words it allows ───────────────────────────

export type WorkspaceStage = 'solo' | 'multi' | 'team' | 'scoped';

/** The workspace flags in `GET /control/v1/features`, one hook's answer (the server's `features.ts`). */
export interface WorkspaceFlags {
  readonly stage: WorkspaceStage;
  /** The Default workspace's name: "Default" until renamed. */
  readonly defaultName: string;
  readonly switcher: boolean;
  readonly people: boolean;
  readonly roles: boolean;
  readonly policies: boolean;
  readonly delegated: boolean;
  readonly idpBindings: boolean;
  readonly lockIdpBindings: boolean;
  readonly workspaceCount: number;
  /** A person who works in exactly one workspace: its id, locked. */
  readonly lockedWorkspaceId: string | null;
  readonly mintsOwnKeys: boolean;
}

const STAGES: readonly WorkspaceStage[] = ['solo', 'multi', 'team', 'scoped'];

/** An unknown or missing stage discloses the least: solo. */
export function parseWorkspaceFlags(raw: FeaturesView['workspaces'] | null | undefined): WorkspaceFlags {
  const flags = raw ?? {};
  const stage = oneOf(flags['stage'], STAGES, 'solo');
  const locked = str(flags['lockedWorkspaceId']);
  return {
    stage,
    defaultName: str(flags['defaultName'], DEFAULT_WORKSPACE_NAME),
    switcher: flagOf(flags['switcher']),
    people: flagOf(flags['people']),
    roles: flagOf(flags['roles']),
    policies: flagOf(flags['policies']),
    delegated: flagOf(flags['delegated']),
    idpBindings: flagOf(flags['idpBindings']),
    lockIdpBindings: flagOf(flags['lockIdpBindings']),
    workspaceCount: num(flags['workspaceCount'], 1),
    lockedWorkspaceId: locked === '' ? null : locked,
    mintsOwnKeys: flagOf(flags['mintsOwnKeys']),
  };
}

/** What the workspaces pages show a reader, from the workspaces stage and the identity tier. */
export interface WorkspaceDisclosure {
  readonly stage: WorkspaceStage;
  /**
   * One person, no invite and no identity provider: no organisation word may
   * reach the page (role, policy, scope and the rest). Workspaces are called
   * workspaces at every stage.
   */
  readonly soloWords: boolean;
  /** More than one place to be: the switcher and the all-workspaces overview. */
  readonly switcher: boolean;
  /** The reader works across the organisation, not inside some workspaces. */
  readonly orgContext: boolean;
  readonly people: boolean;
  readonly policies: boolean;
  readonly sso: boolean;
}

/**
 * The stage the pages disclose. The workspaces stage counts active people;
 * the identity tier also counts a pending invite and a configured provider,
 * so an install whose tier has left solo is shown the team stage even while
 * its second person has not accepted yet.
 */
export function workspaceDisclosure(flags: WorkspaceFlags, tier: IdentityTier): WorkspaceDisclosure {
  const soloWords = tier === 'solo';
  const stage: WorkspaceStage = flags.stage === 'scoped' ? 'scoped' : soloWords ? (flags.stage === 'team' ? 'multi' : flags.stage) : 'team';
  return {
    stage,
    soloWords,
    switcher: stage === 'scoped' ? flags.switcher : stage !== 'solo',
    orgContext: stage !== 'scoped',
    // A scoped reader is always someone's second person: people exist.
    people: stage === 'team' || stage === 'scoped',
    policies: stage === 'team',
    sso: stage === 'team' && tier === 'enterprise',
  };
}

/** The policy nouns a stage reads. A solo reader never meets "policy" or "organization". */
export interface WorkspaceWords {
  /** `policy`, or `limits` while the words are solo. */
  readonly limits: string;
  readonly Limits: string;
  /** "Organization", as a provenance chip names the top layer. */
  readonly org: string;
}

function capital(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

export function workspaceWords(disclosure: Pick<WorkspaceDisclosure, 'soloWords'>): WorkspaceWords {
  const limits = disclosure.soloWords ? 'limits' : 'policy';
  return {
    limits,
    Limits: capital(limits),
    org: disclosure.soloWords ? 'Everything' : 'Organization',
  };
}

// ── What a reader may do in a workspace ──────────────────────────────────────

/**
 * What a reader may do in one workspace, as `GET /workspaces/:id` says
 * (`access`): asked of that workspace, never "held somewhere", so a role in
 * another workspace offers nothing here. A flag the gateway does not send is
 * false: a control it gates stays hidden.
 */
export interface WorkspaceAccessView {
  readonly manage: boolean;
  readonly editRules: boolean;
  readonly editBindings: boolean;
  /** Mints and changes the workspace's own keys, and anyone's here: its admins. */
  readonly mintKeys: boolean;
  /** Mints and changes keys of their own here: a developer, while the workspace lets developers hold keys. */
  readonly mintOwnKeys: boolean;
  /** Reads every key here, not only their own: everyone but a developer. */
  readonly readKeys: boolean;
  /** Reads its people: the Members tab. */
  readonly readPeople: boolean;
  /** Invites someone into it. */
  readonly invite: boolean;
  /** Reads spend there, its Spend tab: the workspace's, or a developer's own keys' alone. */
  readonly readSpend: boolean;
  /** Reads the workspace's own spend, which a developer does not: its budget meter. */
  readonly readWorkspaceSpend: boolean;
}

/** A workspace whose detail is not read yet: nothing is offered. */
export const NO_WORKSPACE_ACCESS: WorkspaceAccessView = {
  manage: false,
  editRules: false,
  editBindings: false,
  mintKeys: false,
  mintOwnKeys: false,
  readKeys: false,
  readPeople: false,
  invite: false,
  readSpend: false,
  readWorkspaceSpend: false,
};

/**
 * Whether the reader reads a whole workspace: all its keys and its policy.
 * Its administrators and viewers do, and anyone who reads the whole
 * organisation; a developer, who mints keys there and runs nothing, reads
 * their own keys only. Its spend the gateway answers for itself (`readSpend`).
 */
export function readsWholeWorkspace(disclosure: Pick<WorkspaceDisclosure, 'stage'>, access: WorkspaceAccessView): boolean {
  return disclosure.stage !== 'scoped' || access.readKeys;
}

/**
 * Whether the reader may create a key from a workspace's Keys tab: one of the
 * workspace's own, or, a person, one of their own there. A paused or
 * archived workspace takes no new key.
 */
export function mintsKeysIn(workspace: Pick<WorkspaceView, 'status' | 'detail'>, principal: PrincipalKind): boolean {
  const access = workspace.detail?.access ?? NO_WORKSPACE_ACCESS;
  return workspace.status === 'active' && (access.mintKeys || (principal === 'user' && access.mintOwnKeys));
}

/** Whether the reader may invite someone into a workspace from its pages: never into an archived one. */
export function invitesInto(workspace: Pick<WorkspaceView, 'status' | 'detail'>): boolean {
  return workspace.status !== 'archived' && workspace.detail?.access.invite === true;
}

/**
 * A workspace's spend this month in words, for its row and its overview:
 * "$8.00 of $10.00", or what was spent when there is no monthly budget. A
 * reader who does not read the workspace's own spend gets its budget's
 * percentage, and without a budget no figure.
 */
export function workspaceSpendText(spend: WorkspaceSpendView | null): { readonly percent: number | null; readonly text: string } {
  if (spend === null) return { percent: null, text: '—' };
  if (spend.limit !== null) {
    const of = `of ${formatUsd(spend.limit)}`;
    return { percent: spend.percent, text: spend.spent !== null ? `${formatUsd(spend.spent)} ${of}` : spend.percent === null ? of : `${spend.percent}% ${of}` };
  }
  return { percent: null, text: formatUsd(spend.spent) };
}

/**
 * Whether a workspace's budgeted spend is shown with the budget meter, which
 * reads the workspace's own spend: to whoever reads that. A developer, whose
 * Spend tab is their own keys', sees the budget's percentage instead.
 */
export function showsWorkspaceBudgetMeter(access: WorkspaceAccessView | undefined): boolean {
  return access?.readWorkspaceSpend === true;
}

/**
 * The key filters a Keys tab offers beyond status, unused and expiring.
 * Outside the policy, only in a workspace whose policy limits how long a key
 * lives (never on the organisation's tab, where each key's own workspace
 * would judge it). Mine, to a signed-in person not already listing only their
 * own. Held by, at the team stage to a reader of the workspace's people (on
 * the organisation's tab, of everyone's).
 */
export function workspaceKeyFilterOffers(options: {
  readonly workspace: Pick<WorkspaceView, 'detail'> | null;
  readonly mine: boolean;
  readonly principal: PrincipalKind;
  readonly disclosure: Pick<WorkspaceDisclosure, 'people'>;
  /** Reads people install-wide (`users.read`). */
  readonly installPeople: boolean;
}): KeyFilterOffers {
  const { workspace, mine } = options;
  return {
    outsideLimits: workspace?.detail?.effective.maxKeyLifetimeDays.value != null,
    mine: !mine && options.principal === 'user',
    people: !mine && options.disclosure.people && (workspace === null ? options.installPeople : workspace.detail?.access.readPeople === true),
  };
}

/** A Keys tab's list request: its filters as offered, a developer's own keys only, in one workspace or all of them. */
export function workspaceKeyQuery(filters: KeyFilters, offers: KeyFilterOffers, options: { readonly workspaceId: string | null; readonly mine: boolean; readonly cursor?: string; readonly limit: number }): KeyListQuery {
  return {
    type: 'inference',
    ...keyListFiltersOf(filters, offers),
    ...(options.mine ? { owner: 'self' } : {}),
    ...(offers.outsideLimits && filters.outsideLimits ? { outsideLimits: true } : {}),
    ...(options.workspaceId === null ? {} : { workspaceId: options.workspaceId }),
    ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
    limit: options.limit,
  };
}

// ── Wire shapes ──────────────────────────────────────────────────────────────

export type PolicySource = 'org' | 'guardrail' | 'rules';

export interface SourcedView<T> {
  readonly value: T;
  readonly source: PolicySource | null;
}

export interface BudgetCapView {
  readonly window: string;
  readonly limit: string;
}

/** One policy layer as responses show it: an absent field does not restrict. */
export interface PolicyLayerView {
  readonly models?: readonly string[];
  readonly providers?: readonly string[];
  readonly maxKeyLifetimeDays?: number;
  readonly keyRpmMax?: number;
  readonly keyBudgetMax?: BudgetCapView;
}

export interface EffectivePolicyView {
  readonly models: SourcedView<readonly string[] | 'all'>;
  readonly providers: SourcedView<readonly string[] | 'all'>;
  readonly maxKeyLifetimeDays: SourcedView<number | null>;
  readonly keyRpmMax: SourcedView<number | null>;
  readonly keyBudgetMax: readonly SourcedView<BudgetCapView>[];
}

/** A workspace's spend this month, sent only to a reader who may see its cost. */
export interface WorkspaceSpendView {
  /** Null, with `calls`, for a reader of its budget who does not read its own spend: a developer, whose spend there is their own keys'. */
  readonly spent: string | null;
  readonly calls: number | null;
  /** Null without a monthly budget. */
  readonly limit: string | null;
  readonly percent: number | null;
}

export type WorkspaceStatus = 'active' | 'paused' | 'archived';

export interface WorkspaceView {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly purpose: WorkspacePurpose | null;
  readonly tags: readonly string[];
  readonly status: WorkspaceStatus;
  readonly statusChangedAt: string | null;
  readonly statusReason: string | null;
  readonly isDefault: boolean;
  readonly policyRevision: number;
  /** `activeKeys` counts the stored API keys the key list shows. */
  readonly counts: { readonly activeKeys: number; readonly people: number; readonly nonCompliant: number; readonly expiringSoon: number };
  readonly delegatedTo: readonly string[];
  readonly spend: WorkspaceSpendView | null;
  readonly modelAccess: WorkspaceModelAccessSummary;
  /** Present on `GET /workspaces/:id` (and a create), absent from the list. */
  readonly detail: WorkspaceDetailView | null;
}

/** What a workspace's keys may call, in counts, on every workspace row (list and detail). */
export interface WorkspaceModelAccessSummary {
  /** Every model the organisation connects, or only the ones its effective list names. */
  readonly mode: 'all' | 'listed';
  /** The effective list's length; null with every model. */
  readonly listed: number | null;
  /** Served models the organisation restricts to other workspaces. */
  readonly restricted: number;
  /** Providers turned off in the workspace. */
  readonly providersOff: number;
}

export interface IdpBindingView {
  readonly providerId: string;
  readonly group: string;
  readonly role: WorkspaceRole;
  /** Each member's default budget here while the provider pushes the group over SCIM, in USD. */
  readonly budget?: { readonly window: string; readonly limit: string };
  /**
   * Whether the provider pushed a group this binding names, when its pushed
   * groups decide roles; absent otherwise. False marks a binding that gives
   * nobody anything, as after a rename at the provider.
   */
  readonly pushed?: boolean;
  /** The pushed group's current name, when the provider pushed it; for an id-keyed binding, what people know it by. */
  readonly groupName?: string;
}

/** A binding budget's window as a sentence ends it: "$50.00 a month". */
export const BUDGET_WINDOW_WORDS: Readonly<Record<string, string>> = { day: 'a day', week: 'a week', month: 'a month', total: 'in total' };

export interface WorkspaceDetailView {
  readonly guardrail: PolicyLayerView;
  readonly rules: PolicyLayerView;
  readonly effective: EffectivePolicyView;
  /** What the organisation's policy and the guardrail allow: the models the workspace's own list chooses from; null when the gateway does not say. */
  readonly modelsAboveRules: readonly string[] | 'all' | null;
  readonly providersAboveRules: readonly string[] | 'all' | null;
  readonly budget: BudgetCapView | null;
  readonly keyBudgetDefault: BudgetCapView | null;
  /** The organisation's per-key default, which the workspace's keys have while it sets none of its own. */
  readonly orgKeyBudgetDefault: BudgetCapView | null;
  /** Null when the reader may not see them. */
  readonly idpBindings: readonly IdpBindingView[] | null;
  readonly access: WorkspaceAccessView;
}

function parseCap(value: unknown): BudgetCapView | null {
  if (!isObject(value) || typeof value['window'] !== 'string' || typeof value['limit'] !== 'string') return null;
  return { window: value['window'], limit: value['limit'] };
}

export function parsePolicyLayerView(value: unknown): PolicyLayerView {
  const layer = obj(value);
  const cap = parseCap(layer['keyBudgetMax']);
  return {
    ...(Array.isArray(layer['models']) ? { models: strings(layer['models']) } : {}),
    ...(Array.isArray(layer['providers']) ? { providers: strings(layer['providers']) } : {}),
    ...(numOrNull(layer['maxKeyLifetimeDays']) === null ? {} : { maxKeyLifetimeDays: num(layer['maxKeyLifetimeDays']) }),
    ...(numOrNull(layer['keyRpmMax']) === null ? {} : { keyRpmMax: num(layer['keyRpmMax']) }),
    ...(cap === null ? {} : { keyBudgetMax: cap }),
  };
}

const SOURCES: readonly (PolicySource | 'none')[] = ['org', 'guardrail', 'rules', 'none'];

function sourceOf(value: unknown): PolicySource | null {
  const source = oneOf(value, SOURCES, 'none');
  return source === 'none' ? null : source;
}

function sourced<T>(value: unknown, read: (raw: unknown) => T): SourcedView<T> {
  const field = obj(value);
  return { value: read(field['value']), source: sourceOf(field['source']) };
}

export function parseEffectivePolicy(value: unknown): EffectivePolicyView {
  const effective = obj(value);
  return {
    models: sourced(effective['models'], (raw) => (raw === 'all' || !Array.isArray(raw) ? 'all' : strings(raw))),
    providers: sourced(effective['providers'], (raw) => (raw === 'all' || !Array.isArray(raw) ? 'all' : strings(raw))),
    maxKeyLifetimeDays: sourced(effective['maxKeyLifetimeDays'], numOrNull),
    keyRpmMax: sourced(effective['keyRpmMax'], numOrNull),
    keyBudgetMax: list(effective['keyBudgetMax'])
      .map((entry) => sourced(entry, parseCap))
      .filter((entry): entry is SourcedView<BudgetCapView> => entry.value !== null),
  };
}

function parseSpend(value: unknown): WorkspaceSpendView | null {
  if (!isObject(value)) return null;
  const unread = value['spent'] === null;
  return { spent: unread ? null : str(value['spent'], '0.00'), calls: unread ? null : num(value['calls']), limit: strOrNull(value['limit']), percent: numOrNull(value['percent']) };
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;

/** Refused rather than defaulted: a row read as "Every model" when the gateway did not say so would mislead. */
function parseModelAccessSummary(value: unknown): WorkspaceModelAccessSummary {
  const { mode, listed, restricted, providersOff } = obj(value);
  if (isCount(restricted) && isCount(providersOff)) {
    if (mode === 'listed' && isCount(listed)) return { mode, listed, restricted, providersOff };
    if (mode === 'all' && listed === null) return { mode, listed: null, restricted, providersOff };
  }
  throw new UserManagementShapeError('workspace model access');
}

export function parseBindings(value: unknown): readonly IdpBindingView[] {
  return list(value)
    .map(obj)
    .filter((binding) => typeof binding['group'] === 'string')
    .map((binding) => {
      const budget = obj(binding['budget']);
      return {
        providerId: str(binding['providerId']),
        group: str(binding['group']),
        role: oneOf(binding['role'], WORKSPACE_ROLES, 'viewer'),
        ...(typeof budget['window'] === 'string' && typeof budget['limit'] === 'string' ? { budget: { window: budget['window'], limit: budget['limit'] } } : {}),
        ...(typeof binding['pushed'] === 'boolean' ? { pushed: binding['pushed'] } : {}),
        ...(typeof binding['groupName'] === 'string' ? { groupName: binding['groupName'] } : {}),
      };
    });
}

/** One workspace, from the list (a summary) or `GET /workspaces/:id` (with its policy and what the reader may do). */
export function parseWorkspace(json: unknown): WorkspaceView {
  const raw = expectObject(json, 'workspace');
  if (typeof raw['id'] !== 'string') throw new UserManagementShapeError('workspace');
  const counts = obj(raw['counts']);
  const detailed = isObject(raw['effective']);
  const access = obj(raw['access']);
  return {
    id: raw['id'],
    slug: str(raw['slug']),
    name: str(raw['name'], raw['id']),
    purpose: WORKSPACE_PURPOSES.find((purpose) => purpose === raw['purpose']) ?? null,
    tags: strings(raw['tags']),
    status: oneOf(raw['status'], ['active', 'paused', 'archived'] as const, 'active'),
    statusChangedAt: strOrNull(raw['statusChangedAt']),
    statusReason: strOrNull(raw['statusReason']),
    isDefault: flagOf(raw['isDefault']) || raw['id'] === DEFAULT_WORKSPACE_ID,
    policyRevision: num(raw['policyRevision']),
    counts: {
      activeKeys: num(counts['activeKeys']),
      people: num(counts['people']),
      nonCompliant: num(counts['nonCompliant']),
      expiringSoon: num(counts['expiringSoon']),
    },
    delegatedTo: strings(raw['delegatedTo']),
    spend: parseSpend(raw['spend']),
    modelAccess: parseModelAccessSummary(raw['modelAccess']),
    detail: detailed
      ? {
          guardrail: parsePolicyLayerView(raw['guardrail']),
          rules: parsePolicyLayerView(raw['rules']),
          effective: parseEffectivePolicy(raw['effective']),
          modelsAboveRules: raw['modelsAboveRules'] === 'all' ? 'all' : Array.isArray(raw['modelsAboveRules']) ? strings(raw['modelsAboveRules']) : null,
          providersAboveRules: raw['providersAboveRules'] === 'all' ? 'all' : Array.isArray(raw['providersAboveRules']) ? strings(raw['providersAboveRules']) : null,
          budget: parseCap(raw['budget']),
          keyBudgetDefault: parseCap(raw['keyBudgetDefault']),
          orgKeyBudgetDefault: parseCap(raw['orgKeyBudgetDefault']),
          idpBindings: Array.isArray(raw['idpBindings']) ? parseBindings(raw['idpBindings']) : null,
          access: {
            manage: flagOf(access['manage']),
            editRules: flagOf(access['editRules']),
            editBindings: flagOf(access['editBindings']),
            mintKeys: flagOf(access['mintKeys']),
            mintOwnKeys: flagOf(access['mintOwnKeys']),
            readKeys: flagOf(access['readKeys']),
            readPeople: flagOf(access['readPeople']),
            invite: flagOf(access['invite']),
            readSpend: flagOf(access['readSpend']),
            readWorkspaceSpend: flagOf(access['readWorkspaceSpend']),
          },
        }
      : null,
  };
}

export function parseWorkspaceList(json: unknown): readonly WorkspaceView[] {
  return list(expectObject(json, 'workspace list')['data']).map(parseWorkspace);
}

/** The first key a new workspace answers with: the foundation's own mint, one more call. */
export interface FirstKeyRequest {
  readonly path: string;
  readonly body: Fields;
}

export function parseCreatedWorkspace(json: unknown): { readonly workspace: WorkspaceView; readonly firstKey: FirstKeyRequest | null } {
  const raw = expectObject(json, 'created workspace');
  const first = obj(raw['firstKey']);
  return {
    workspace: parseWorkspace(raw),
    firstKey: typeof first['path'] === 'string' && isObject(first['body']) ? { path: first['path'], body: first['body'] } : null,
  };
}

// ── The review ───────────────────────────────────────────────────────────────

export interface ReviewChange {
  readonly op: '+' | '~' | '-';
  readonly path: string;
  readonly before: unknown;
  readonly after: unknown;
}

export interface ReviewedKey {
  readonly keyId: string;
  readonly name: string;
  readonly workspaceId: string | null;
  /** Every other field the server put on the entry (models before and after, reasons, dates). */
  readonly extra: Fields;
}

/** One provider newly turned off in one workspace, and what that does to the models it served there. */
export interface ProviderNarrowedView {
  readonly path: string;
  readonly providerId: string;
  /** The workspace's slug. */
  readonly workspace: string;
  /** Models callable there before that no ready provider can serve now. */
  readonly unreachable: readonly string[];
  /** Models it served there that other ready providers still serve. */
  readonly rerouted: readonly string[];
}

export interface AccessReviewView {
  readonly kind: string;
  readonly target: string;
  readonly changes: readonly ReviewChange[];
  readonly providersNarrowed: readonly ProviderNarrowedView[];
  readonly keysLosingModels: readonly ReviewedKey[];
  readonly keysSuspended: readonly ReviewedKey[];
  readonly limitsLowered: readonly ReviewedKey[];
  readonly budgetsLowered: readonly Fields[];
  readonly nonCompliant: readonly ReviewedKey[];
  readonly newlyNonCompliant: readonly string[];
  readonly remediation: { readonly clampExpiryDays: number } | null;
  readonly remediationEffects: readonly ReviewedKey[];
  readonly widening: readonly Fields[];
  readonly bindingsNarrowed: readonly Fields[];
  readonly details: Fields | null;
  readonly requiresAcknowledgment: boolean;
  readonly digest: string;
}

function parseReviewedKey(value: unknown): ReviewedKey {
  const entry = obj(value);
  const { keyId, name, workspaceId, ...extra } = entry;
  return { keyId: str(keyId), name: str(name, str(keyId)), workspaceId: strOrNull(workspaceId), extra };
}

export function parseAccessReview(value: unknown): AccessReviewView {
  const review = expectObject(value, 'access review');
  if (typeof review['digest'] !== 'string') throw new UserManagementShapeError('access review');
  const remediation = obj(review['remediation']);
  return {
    kind: str(review['kind']),
    target: str(review['target']),
    changes: list(review['changes']).map(obj).map((change) => ({ op: oneOf(change['op'], ['+', '~', '-'] as const, '~'), path: str(change['path']), before: change['before'] ?? null, after: change['after'] ?? null })),
    providersNarrowed: list(review['providersNarrowed']).map(obj).map((entry) => ({
      path: str(entry['path']),
      providerId: str(entry['providerId']),
      workspace: str(entry['workspace']),
      unreachable: strings(entry['unreachable']),
      rerouted: strings(entry['rerouted']),
    })),
    keysLosingModels: list(review['keysLosingModels']).map(parseReviewedKey),
    keysSuspended: list(review['keysSuspended']).map(parseReviewedKey),
    limitsLowered: list(review['limitsLowered']).map(parseReviewedKey),
    budgetsLowered: list(review['budgetsLowered']).map(obj),
    nonCompliant: list(review['nonCompliant']).map(parseReviewedKey),
    newlyNonCompliant: strings(review['newlyNonCompliant']),
    remediation: typeof remediation['clampExpiryDays'] === 'number' ? { clampExpiryDays: remediation['clampExpiryDays'] } : null,
    remediationEffects: list(review['remediationEffects']).map(parseReviewedKey),
    widening: list(review['widening']).map(obj),
    bindingsNarrowed: list(review['bindingsNarrowed']).map(obj),
    details: isObject(review['details']) ? review['details'] : null,
    requiresAcknowledgment: flagOf(review['requiresAcknowledgment']),
    digest: review['digest'],
  };
}

/**
 * The review a route answered with: a dry run's `{ review }`, a change's
 * `{ workspace, review }` or `{ policy, review }`, or a plan's `{ review }`.
 * Null when the change needed none (resuming, pausing what is paused).
 */
export function reviewOfReply(json: unknown): AccessReviewView | null {
  const review = obj(json)['review'];
  return isObject(review) ? parseAccessReview(review) : null;
}

/**
 * Whether a refused change is checked again and its fresh review shown: the
 * review moved after it was read, so an acknowledged digest went stale, or a
 * change sent without one, as its dry run reduced nothing, now reduces access.
 */
export function rechecksReview(code: string | null): boolean {
  return code === 'review_stale' || code === 'review_required';
}

export interface ReviewLine {
  readonly text: string;
  /** The key it is about, for a link to it. */
  readonly keyId?: string;
}

export interface ReviewSections {
  readonly changes: readonly ReviewLine[];
  /** Providers turned off in a workspace: the models no provider serves there any more, and those others serve instead. */
  readonly providers: readonly ReviewLine[];
  /** Keys that lose a model or stop working. */
  readonly losing: readonly ReviewLine[];
  /** Rates and budgets that go down. */
  readonly lowered: readonly ReviewLine[];
  /** Keys that won't meet the new rules; they keep working unless the reviewer shortens them. */
  readonly nonCompliant: readonly ReviewLine[];
  readonly warnings: readonly ReviewLine[];
  /** Access goes away: the Apply button is a danger button. */
  readonly removesAccess: boolean;
  /** `sha256:9f2c…`, for the Details disclosure. */
  readonly shortDigest: string;
}

function shown(value: unknown): string {
  if (value === null || value === undefined) return 'none';
  if (typeof value === 'string') return value;
  // A long list reads by its first few: a review names what changes, not every model.
  if (Array.isArray(value)) return value.length > 4 ? `${value.slice(0, 3).map(shown).join(', ')} and ${value.length - 3} more` : value.map(shown).join(', ') || 'none';
  if (isObject(value)) {
    if (typeof value['limit'] === 'string' && typeof value['window'] === 'string') return `$${value['limit']} a ${value['window'] === 'total' ? 'lifetime' : value['window']}`;
    return Object.entries(value).map(([name, entry]) => `${spoken(name)}: ${shown(entry)}`).join('; ') || 'none';
  }
  return String(value);
}

/** A field name as words: `maxKeyLifetimeDays` reads "max key lifetime days". */
function spoken(name: string): string {
  return name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
}

/** A document path as a reader says it: `workspaces.acme.guardrail.models` reads "acme · guardrail · models". */
export function changePathText(path: string, words: Pick<WorkspaceWords, 'limits'>): string {
  const solo = words.limits === 'limits';
  const parts = path.split('.').filter((part) => part !== 'workspaces');
  const named = parts.map((part) => {
    if (part === 'org') return solo ? 'every key' : 'organisation';
    if (part === 'guardrail') return solo ? 'limits' : 'guardrail';
    if (part === 'policy') return words.limits;
    return spoken(part);
  });
  return named.join(' · ');
}

export function changeLine(change: ReviewChange, words: Pick<WorkspaceWords, 'limits'>): string {
  const path = changePathText(change.path, words);
  if (change.op === '+') return `+ ${path}: ${shown(change.after)}`;
  if (change.op === '-') return `- ${path} (was ${shown(change.before)})`;
  return `~ ${path}: ${shown(change.before)} → ${shown(change.after)}`;
}

function isBudgetShaped(value: Fields): boolean {
  return typeof value['limit'] === 'string' && typeof value['window'] === 'string';
}

/**
 * A change as the lines a reader follows: a changed layer (a workspace's
 * rules, the organisation's policy) reads field by field, "+ models", "~ max
 * key lifetime days: 180 → 90", rather than as the whole layer twice.
 */
export function changeLines(change: ReviewChange, words: Pick<WorkspaceWords, 'limits'>): readonly string[] {
  const { before, after } = change;
  if (change.op !== '~' || !isObject(before) || !isObject(after) || isBudgetShaped(before) || isBudgetShaped(after)) return [changeLine(change, words)];
  const lines: string[] = [];
  for (const field of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const left = before[field];
    const right = after[field];
    if (JSON.stringify(left) === JSON.stringify(right)) continue;
    const op = left === undefined || left === null ? '+' : right === undefined || right === null ? '-' : '~';
    lines.push(changeLine({ op, path: `${change.path}.${field}`, before: left ?? null, after: right ?? null }, words));
  }
  return lines.length === 0 ? [changeLine(change, words)] : lines;
}

function lostModels(entry: ReviewedKey): string {
  // A model the organisation restricted to other workspaces, or one every provider of which is now off in the key's.
  const restricted = strings(entry.extra['restricted']);
  const providerOff = strings(entry.extra['providerOff']);
  if (restricted.length > 0 || providerOff.length > 0) {
    const off = providerOff.length === 0 ? [] : [`${providerOff.join(', ')} (${providerOff.length === 1 ? 'its providers' : 'their providers'} turned off)`];
    return [...(restricted.length === 0 ? [] : [restricted.join(', ')]), ...off].join('; ');
  }
  const before = entry.extra['before'];
  const after = strings(entry.extra['after']);
  if (before === 'all') return after.length === 0 ? 'every model' : `every model but the ${after.length === 1 ? 'one' : after.length} it keeps (${shown(after)})`;
  const lost = strings(before).filter((model) => !after.includes(model));
  return lost.join(', ') || 'a model';
}

/** The review dialog's sections, in the words the stage allows. */
export function reviewSections(review: AccessReviewView, words: Pick<WorkspaceWords, 'limits'>): ReviewSections {
  const losing: ReviewLine[] = [
    ...review.keysSuspended.map((entry) => ({ text: `${entry.name} stops working`, keyId: entry.keyId })),
    ...review.keysLosingModels.map((entry) => ({ text: `${entry.name} loses ${lostModels(entry)}`, keyId: entry.keyId })),
  ];
  const lowered: ReviewLine[] = [
    ...review.limitsLowered.map((entry) => ({ text: `${entry.name}: ${shown(entry.extra['before'])} → ${shown(entry.extra['after'])} requests a minute`, keyId: entry.keyId })),
    ...review.budgetsLowered.map((entry) => ({ text: `${changePathText(str(entry['path']), words)}: ${shown(entry['before'])} → ${shown(entry['after'])}` })),
  ];
  const reasons: Readonly<Record<string, string>> = { lifetime: 'lives longer than allowed', models: 'names a model no longer allowed', rpm: 'allows more requests a minute' };
  const nonCompliant: ReviewLine[] = review.nonCompliant.map((entry) => {
    const why = strings(entry.extra['reasons']).map((reason) => reasons[reason] ?? reason).join(', ');
    const shortened = review.remediationEffects.find((effect) => effect.keyId === entry.keyId);
    const tail = shortened === undefined ? ' · keeps working' : ` · shortened to ${str(shortened.extra['shortenedTo']).slice(0, 10)}`;
    return { text: `${entry.name} ${why}${review.newlyNonCompliant.includes(entry.keyId) ? ' (new)' : ''}${tail}`, keyId: entry.keyId };
  });
  const providers: ReviewLine[] = review.providersNarrowed.map((entry) => {
    const effects = [
      ...(entry.unreachable.length === 0 ? [] : [`${shown(entry.unreachable)} ${entry.unreachable.length === 1 ? 'is' : 'are'} no longer available there`]),
      ...(entry.rerouted.length === 0 ? [] : [`${shown(entry.rerouted)} ${entry.rerouted.length === 1 ? 'moves' : 'move'} to other providers`]),
    ];
    return { text: `${entry.providerId} off in ${entry.workspace}${effects.length === 0 ? '' : `: ${effects.join('; ')}`}` };
  });
  const warnings: ReviewLine[] = [
    ...review.widening.map((entry) => {
      const reason = str(entry['reason'], 'widens access');
      const group = typeof entry['group'] === 'string' ? ` ${entry['group']} → ${str(entry['role'])}` : '';
      // Models or providers allowed again name which.
      const named = Array.isArray(entry['providers']) ? strings(entry['providers']) : strings(entry['models']);
      return { text: `${capital(reason)}${group}: ${changePathText(str(entry['path']), words)}${named.length === 0 ? '' : ` (${shown(named)})`}` };
    }),
    ...review.bindingsNarrowed.map((entry) => ({
      text: typeof entry['group'] === 'string'
        ? `Group ${entry['group']}: ${str(entry['before'])} → ${strOrNull(entry['after']) ?? 'nothing'}, ${str(entry['takesEffect'], 'next sign-in') === 'next sign-in' ? 'at their next sign-in' : `takes effect ${str(entry['takesEffect'])}`}`
        : `${changePathText(str(entry['path']), words)} takes effect ${str(entry['takesEffect'], 'now')}`,
    })),
  ];
  const details = review.details;
  if (details !== null) {
    for (const person of list(details['peopleLosingAccess']).map(obj)) losing.push({ text: `${str(person['name'])} loses access to this workspace` });
    for (const key of list(details['adminKeysRevoked']).map(obj)) losing.push({ text: `Admin key ${str(key['name'])} is revoked`, keyId: str(key['keyId']) });
    for (const invite of list(details['invitesRevoked']).map(obj)) {
      const email = strOrNull(invite['email']);
      losing.push({ text: `The invite ${email === null ? '' : `for ${email} `}to join as ${str(invite['targetLabel'])} is revoked` });
    }
  }
  return {
    changes: review.changes.flatMap((change) => changeLines(change, words).map((text) => ({ text }))),
    providers,
    losing,
    lowered,
    nonCompliant,
    warnings,
    removesAccess: providers.length > 0 || losing.length > 0 || lowered.length > 0 || review.remediationEffects.length > 0,
    shortDigest: `${review.digest.slice(0, 'sha256:'.length + 8)}…`,
  };
}

/** The remediation choices the review offers keys that outlive a new lifetime. */
export const CLAMP_DAYS = [1, 7, 30] as const;

// ── Key preview and minting ──────────────────────────────────────────────────

export interface KeyPreviewView {
  readonly allowed: boolean;
  readonly refusal: { readonly code: string; readonly message: string } | null;
  readonly effective: EffectivePolicyView;
  readonly adjustments: readonly KeyAdjustmentView[];
  /** What `POST /control/v1/inference-keys` would mint. */
  readonly draft: Fields | null;
  readonly holderAccessEndsAt: string | null;
}

export function parseKeyPreview(json: unknown): KeyPreviewView {
  const raw = expectObject(json, 'key preview');
  const refusal = obj(raw['refusal']);
  return {
    allowed: raw['allowed'] !== false,
    refusal: raw['allowed'] === false ? { code: str(refusal['code']), message: str(refusal['message'], 'This key is not allowed here.') } : null,
    effective: parseEffectivePolicy(raw['effective']),
    adjustments: list(raw['adjustments']).map(parseAdjustment),
    draft: isObject(raw['draft']) ? raw['draft'] : null,
    holderAccessEndsAt: strOrNull(raw['holderAccessEndsAt']),
  };
}

function lifetimeText(value: unknown): string {
  if (value === null || value === undefined) return 'never';
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return value.slice(0, 10);
  return shown(value);
}

/**
 * The live clamp banner: "Adjusted to fit Acme: expiry never → 2026-12-28
 * (set by the organisation) · requests a minute 1000 → 600". Null when the
 * key fits as asked.
 */
export function adjustmentsBanner(adjustments: readonly KeyAdjustmentView[], workspaceName: string): string | null {
  if (adjustments.length === 0) return null;
  return `Adjusted to fit ${workspaceName}: ${adjustments.map(adjustmentChange).join(' · ')}`;
}

/** "expiry never → 2026-12-28": what one adjustment changed. */
function adjustmentChange(adjustment: KeyAdjustmentView): string {
  const what = adjustment.field === 'expiresAt' ? 'expiry' : adjustment.field === 'allowedModels' ? 'models' : adjustment.field === 'limits.rpm' ? 'requests a minute' : adjustment.field;
  const from = adjustment.field === 'expiresAt' ? lifetimeText(adjustment.from) : shown(adjustment.from);
  const to = adjustment.field === 'expiresAt' ? lifetimeText(adjustment.to) : shown(adjustment.to);
  return `${what} ${from} → ${to}`;
}

/**
 * The line beside a key the mint adjusted, which outlasts the drawer's
 * banner: "ci: expiry never → 2026-11-12, because keys in Acme live at most
 * 30 days (set by guardrail)". Empty when it was minted as asked.
 */
export function mintAdjustedNote(keyName: string, adjustments: readonly KeyAdjustmentView[]): string {
  if (adjustments.length === 0) return '';
  const parts = adjustments.map((adjustment) => (adjustment.reason === '' ? adjustmentChange(adjustment) : `${adjustmentChange(adjustment)}, because ${adjustment.reason}`));
  return `${keyName}: ${parts.join(' · ')}`;
}

/**
 * The create drawer's banner from its preview: a preview that could not be
 * read (the key's clamps are then unseen), a refusal, or the clamps. Null
 * when the key fits as asked.
 */
export function keyPreviewNotice(preview: KeyPreviewView | null, failure: string | null, place: string, limits: string): { readonly tone: 'err' | 'warn'; readonly text: string } | null {
  if (failure !== null) return { tone: 'err', text: `Could not check this key against ${place}'s ${limits}: ${failure}` };
  if (preview === null) return null;
  if (preview.refusal !== null) return { tone: 'err', text: preview.refusal.message };
  const adjusted = adjustmentsBanner(preview.adjustments, place);
  return adjusted === null ? null : { tone: 'warn', text: adjusted };
}

export type KeyOwnerChoice = 'personal' | 'workspace';

export interface WorkspaceKeyForm {
  readonly name: string;
  readonly description: string;
  readonly workspaceId: string;
  readonly owner: KeyOwnerChoice;
  /** The signed-in person, for a personal key; null for the master key. */
  readonly userId: string | null;
  readonly templateId: string | null;
  /** Null: every model the workspace allows. */
  readonly allowedModels: readonly string[] | null;
  readonly allowedProviders?: readonly string[] | null;
  readonly expiry: { readonly expiresIn: string } | { readonly expiresAt: string };
  readonly rpm: number | null;
  /** "Held by" for a key someone carries without signing in. */
  readonly heldBy: string;
}

/** A key's mint body: the foundation's route, with its workspace and template. */
export function workspaceKeyBody(form: WorkspaceKeyForm): Fields {
  const owner: Fields = form.owner === 'personal' && form.userId !== null
    ? { kind: 'personal', userId: form.userId, workspaceId: form.workspaceId }
    : { kind: 'service', workspaceId: form.workspaceId };
  return {
    name: form.name.trim(),
    ...(form.description.trim() === '' ? {} : { description: form.description.trim() }),
    allowedModels: form.allowedModels === null ? null : [...form.allowedModels],
    ...(form.allowedProviders === undefined ? {} : { allowedProviders: form.allowedProviders === null ? null : [...form.allowedProviders] }),
    ...form.expiry,
    owner,
    ...(form.rpm === null ? {} : { limits: { rpm: form.rpm } }),
    ...(form.templateId === null ? {} : { extension: { templateId: form.templateId } }),
    ...(form.heldBy.trim() === '' || form.owner === 'personal' ? {} : { heldByLabel: form.heldBy.trim() }),
  };
}

/** The preview route takes a preset window only; a custom date is checked at mint. */
/** The shared first key as the workspace's own preview would mint it: its models and expiry after every clamp, and a refusal said up front. */
export function firstKeyShapeFromPreview(preview: KeyPreviewView): FirstKeyShape {
  if (!preview.allowed) throw new FirstKeyUnavailable(preview.refusal?.message ?? 'This key is not allowed here.');
  const draft = preview.draft ?? {};
  const models = Array.isArray(draft['allowedModels']) ? draft['allowedModels'].filter((model): model is string => typeof model === 'string') : null;
  return { models, latestExpiresAt: typeof draft['expiresAt'] === 'string' ? draft['expiresAt'] : null };
}

export function keyPreviewBody(form: WorkspaceKeyForm): Fields | null {
  if (!('expiresIn' in form.expiry)) return null;
  return {
    ...(form.templateId === null ? {} : { templateId: form.templateId }),
    owner: form.owner === 'personal' && form.userId !== null ? 'personal' : 'workspace',
    allowedModels: form.allowedModels === null ? null : [...form.allowedModels],
    ...(form.allowedProviders === undefined ? {} : { allowedProviders: form.allowedProviders === null ? null : [...form.allowedProviders] }),
    expiresIn: form.expiry.expiresIn,
    ...(form.rpm === null ? {} : { rpm: form.rpm }),
  };
}

export interface TemplateView {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly kind: 'personal' | 'workspace';
  readonly lifetimeDays: number | null;
  readonly budget: { readonly window: string; readonly limit: string } | null;
  readonly rpm: number | null;
  readonly asksHeldBy: boolean;
  readonly usedBy: number;
}

export function parseTemplates(json: unknown): readonly TemplateView[] {
  return list(expectObject(json, 'template list')['data']).map(obj).filter((entry) => typeof entry['id'] === 'string').map((entry) => {
    const budget = obj(entry['budget']);
    return {
      id: str(entry['id']),
      slug: str(entry['slug']),
      name: str(entry['name']),
      description: str(entry['description']),
      kind: entry['kind'] === 'workspace' ? 'workspace' : 'personal',
      lifetimeDays: numOrNull(entry['lifetimeDays']),
      budget: typeof budget['limit'] === 'string' ? { window: str(budget['window'], 'month'), limit: budget['limit'] } : null,
      rpm: numOrNull(entry['rpm']),
      asksHeldBy: flagOf(entry['asksHeldBy']),
      usedBy: num(entry['usedBy']),
    };
  });
}

/**
 * The seeded templates, as the drawer offers them before the list arrives
 * (and for a reader who cannot list them). The server's are the same
 * constants; `GET /templates` adds how many keys use each.
 */
export const SEEDED_TEMPLATES: readonly TemplateView[] = [
  { id: TEMPLATE_IDS.codingAgent, slug: 'coding-agent', name: 'Coding agent', description: 'Your own key for Claude Code, Cursor or any SDK: 30 days, $500 a month.', kind: 'personal', lifetimeDays: 30, budget: { window: 'month', limit: '500.00' }, rpm: null, asksHeldBy: false, usedBy: 0 },
  { id: TEMPLATE_IDS.productionService, slug: 'production-service', name: 'Production service', description: 'For an app or service: it keeps working when people leave. 600 requests a minute.', kind: 'workspace', lifetimeDays: null, budget: null, rpm: 600, asksHeldBy: false, usedBy: 0 },
  { id: TEMPLATE_IDS.contractor, slug: 'contractor', name: 'Contractor', description: 'For someone who never signs in: 30 days and $500 in total.', kind: 'workspace', lifetimeDays: 30, budget: { window: 'total', limit: '500.00' }, rpm: null, asksHeldBy: true, usedBy: 0 },
];

export function templateName(templateId: string | null | undefined): string | null {
  return SEEDED_TEMPLATES.find((template) => template.id === templateId || template.slug === templateId)?.name ?? null;
}

/** Who is creating a key, as far as which templates they may start from. */
export interface TemplateReader {
  readonly principal: PrincipalKind;
  /** The master key once accounts exist, kept for recovery. */
  readonly breakGlass: boolean;
  /** Whether they make the workspace's own keys, not only keys of their own. */
  readonly mintsWorkspaceKeys: boolean;
  readonly place: string;
}

/**
 * Why the create-key drawer cannot start from this template for this reader,
 * or null when it can. A personal template makes a person's own key, which the
 * gateway gives only to a signed-in person; `createAccount` is set when making
 * one is the way forward (the master key before anyone has an account).
 */
export function templateUnavailable(template: Pick<TemplateView, 'kind'>, reader: TemplateReader): { readonly reason: string; readonly createAccount: boolean } | null {
  if (template.kind === 'personal') {
    if (reader.principal === 'user') return null;
    if (reader.principal === 'master') {
      return reader.breakGlass
        ? { reason: 'Needs your own account: sign in with it instead of the master key.', createAccount: false }
        : { reason: 'Needs your own account: the master key isn’t a person.', createAccount: true };
    }
    return { reason: 'Needs a person: an admin key can’t hold a key of its own.', createAccount: false };
  }
  return reader.mintsWorkspaceKeys ? null : { reason: `Only an admin of ${reader.place} makes workspace keys.`, createAccount: false };
}

/** A template's lifetime as the expiry picker's preset, when it has one. */
export function templateExpiry(template: Pick<TemplateView, 'lifetimeDays'>): '1d' | '7d' | '30d' | '90d' | '1y' | 'never' {
  const days = template.lifetimeDays;
  if (days === null) return 'never';
  return days <= 1 ? '1d' : days <= 7 ? '7d' : days <= 30 ? '30d' : days <= 90 ? '90d' : '1y';
}

/** "$500.00 a month", "$500.00 in total": a template's budget, or null when it has none. */
export function templateBudgetText(budget: TemplateView['budget']): string | null {
  return budget === null ? null : `${formatUsd(budget.limit)} ${WINDOW_TEXT[budget.window] ?? budget.window}`;
}

/**
 * "All permitted models, expires Jan 6, 2027, and the Coding agent budget of
 * $500.00 a month": what the one-click first key is given, its expiry as its
 * preview gives it (`firstKeyExpiry`), and none said until that is read.
 */
export function firstKeyTermsText(template: Pick<TemplateView, 'name' | 'budget'> | undefined, expiry: ExpiryChoice | undefined): string {
  const budget = template === undefined ? null : templateBudgetText(template.budget);
  const terms = `All permitted models${expiry === undefined ? '' : `, ${expiryTermText(expiry)},`}`;
  if (template === undefined || budget === null) return terms.replace(/,$/, '');
  return `${terms} and the ${template.name} budget of ${budget}`;
}

/** The Advanced line while it is closed: "Advanced · never expires · no request limit · no budget". */
export function advancedSummary(expiry: { readonly expiresIn: string } | { readonly expiresAt: string } | null, rpm: string, budgetAmount: string, budgetWindow: string): string {
  const ends = expiry === null
    ? 'choose when it expires'
    : 'expiresAt' in expiry
      ? `expires ${formatUtc(expiry.expiresAt)}`
      : expiry.expiresIn === 'never'
        ? 'never expires'
        : `expires in ${expiryPresets(Date.now()).find((preset) => preset.id === expiry.expiresIn)?.label.toLowerCase() ?? expiry.expiresIn}`;
  const limit = rpm === '' ? 'no request limit' : `${rpm} requests a minute`;
  const amount = budgetAmount.trim() === '' ? null : usdInput(budgetAmount);
  const budget = amount === null ? 'no budget' : `a budget of ${formatUsd(amount)} ${budgetWindow === 'total' ? 'in total' : `a ${budgetWindow}`}`;
  return `Advanced · ${ends} · ${limit} · ${budget}`;
}

/**
 * What the create-key drawer says of the budget its key gets: it names no
 * template, so the mint gives it none of its own, and only the budgets set
 * above it hold it.
 */
export function untemplatedBudgetText(soloWords: boolean): string {
  return soloWords
    ? 'It gets no budget of its own: only the budgets set for every key or for its workspace.'
    : 'It gets no budget of its own: only the budgets the organization or its workspace sets.';
}

/** How All providers remains bounded, in the reader's existing vocabulary. */
export function providerScopeText(disclosure: Pick<WorkspaceDisclosure, 'soloWords'>): string {
  return disclosure.soloWords
    ? 'No additional provider restriction here. Existing limits still apply, including to providers added later.'
    : 'No additional restriction here. Organization and workspace policy still apply, including to providers added later.';
}

/**
 * The budget a template gives its keys, as the drawer tells someone who
 * cannot set budgets: the mint applies it, and only an organisation admin
 * changes it afterwards. Null for a template without one.
 */
export function templateBudgetLine(template: Pick<TemplateView, 'name' | 'budget'> | null): string | null {
  const text = template === null ? null : templateBudgetText(template.budget);
  return template === null || text === null ? null : `Budget: ${text}, from the ${template.name} template. Requests stop there; only an organization admin can change it.`;
}

/**
 * What the key drawer's budget box asks of the writes after a mint, for a
 * reader who may set budgets. The mint itself gives a key its template's
 * budget, so an empty box, or the template's own amount, asks for nothing
 * more. Another amount changes that budget; without a template budget it
 * sets the key's own, a month at a time. Null when what was typed is not an
 * amount.
 */
export type KeyBudgetFollowUp = { readonly kind: 'none' } | { readonly kind: 'change' | 'create'; readonly window: string; readonly limit: string };

export function keyBudgetFollowUp(template: Pick<TemplateView, 'budget'> | null, typed: string): KeyBudgetFollowUp | null {
  if (typed.trim() === '') return { kind: 'none' };
  const limit = usdInput(typed);
  if (limit === null) return null;
  const given = template?.budget ?? null;
  if (given === null) return { kind: 'create', window: 'month', limit };
  return usdInput(given.limit) === limit ? { kind: 'none' } : { kind: 'change', window: given.window, limit };
}

/** A key's own budget in one window, from a `GET /budgets?targetKind=key&targetId=` reply: its id, or null. */
export function keyBudgetId(json: unknown, keyId: string, window: string): string | null {
  const found = list(obj(json)['data']).map(obj).find((budget) => {
    const target = obj(budget['target']);
    return target['kind'] === 'key' && target['id'] === keyId && budget['window'] === window && typeof budget['id'] === 'string';
  });
  return found === undefined ? null : str(found['id']);
}

/**
 * The write after a mint: the new limit of the budget its template gave the
 * key (found in `budgets`, the key's budget list), or a budget of its own. A
 * key its template's budget never reached is given the one asked for.
 */
export function keyBudgetWrite(followUp: Exclude<KeyBudgetFollowUp, { readonly kind: 'none' }>, keyId: string, budgets: unknown): RequestSpec {
  const existing = followUp.kind === 'change' ? keyBudgetId(budgets, keyId, followUp.window) : null;
  return existing === null ? controlRequests.createBudget({ kind: 'key', id: keyId }, followUp.window, followUp.limit) : controlRequests.updateBudget(existing, followUp.limit);
}

export interface AuditLink {
  readonly href: string;
  readonly text: string;
}

/**
 * Where the audit log says who set a key's own budget. A write to it is the
 * budget's own event; a template's budget is set by the mint, whose event is
 * the key's creation (`budgetLimit` among its changed fields), so a key from
 * a template with a budget in that window links to its creation too.
 */
export function keyBudgetAuditLinks(keyId: string, budget: { readonly id: string; readonly window: string }, templateId: string | null): readonly AuditLink[] {
  const given = SEEDED_TEMPLATES.find((template) => template.id === templateId || template.slug === templateId)?.budget ?? null;
  return [
    ...(given !== null && given.window === budget.window ? [{ href: `/events/?resourceId=${encodeURIComponent(keyId)}&action=inference_key.create`, text: 'Who gave it its budget' }] : []),
    { href: `/events/?resourceId=${encodeURIComponent(budget.id)}`, text: 'Who changed its budget' },
  ];
}

/** What the page says beside a new key whose budget write failed: the key exists, with what its template gave it. */
export function keyBudgetNote(keyName: string, template: Pick<TemplateView, 'name' | 'budget'> | null, followUp: Exclude<KeyBudgetFollowUp, { readonly kind: 'none' }>, reason: string): string {
  const given = template === null ? null : templateBudgetText(template.budget);
  const kept = template === null || given === null ? 'no budget' : `the ${template.name} template's ${given} budget`;
  return `${keyName} was created with ${kept}; the ${formatUsd(followUp.limit)} ${WINDOW_TEXT[followUp.window] ?? followUp.window} budget was not applied: ${reason}`;
}

// ── Keys in a workspace ──────────────────────────────────────────────────────

/** What the key views carry that the shared parser does not read: its workspace stamp. */
export interface WorkspaceKeyStamp {
  readonly workspaceId: string;
  readonly templateId: string | null;
  /** The role it was minted under: `owner`, `admin`, `workspace_admin`, `workspace_developer`, `master`, `automation`. */
  readonly authority: string | null;
  readonly heldByLabel: string | null;
  readonly createdBy: { readonly kind: string; readonly id: string | null } | null;
}

/** An inference key with no workspace of its own (a legacy key) lives in the Default one. */
export function keyWorkspaceId(owner: Pick<KeyOwnerView, 'workspaceId'>): string {
  return owner.workspaceId ?? DEFAULT_WORKSPACE_ID;
}

/** The stamps of a key list reply, by key id. */
export function parseKeyStamps(json: unknown): ReadonlyMap<string, WorkspaceKeyStamp> {
  const stamps = new Map<string, WorkspaceKeyStamp>();
  for (const entry of list(obj(json)['data']).map(obj)) {
    if (typeof entry['id'] !== 'string') continue;
    const owner = obj(entry['owner']);
    const stamp = obj(obj(entry['extensions'])['workspaces']);
    const held = obj(entry['heldBy']);
    const creator = obj(entry['createdBy']);
    stamps.set(entry['id'], {
      workspaceId: str(owner['workspaceId'], DEFAULT_WORKSPACE_ID),
      templateId: strOrNull(stamp['templateId']),
      authority: strOrNull(stamp['authority']),
      heldByLabel: strOrNull(held['label']),
      createdBy: typeof creator['kind'] === 'string' ? { kind: creator['kind'], id: strOrNull(creator['id']) } : null,
    });
  }
  return stamps;
}

const AUTHORITY_WORDS: Readonly<Record<string, string>> = {
  owner: 'an Owner',
  admin: 'an Admin',
  workspace_admin: 'a Workspace admin',
  workspace_developer: 'a Developer',
  master: 'the master key',
  automation: 'an admin key',
};

/** "Coding agent · by a Developer": what authorized a key. */
export function authorityText(stamp: Pick<WorkspaceKeyStamp, 'templateId' | 'authority'>, soloWords: boolean): string {
  const template = templateName(stamp.templateId);
  // A solo install's keys were all minted by its one person: the template is the story.
  const by = soloWords || stamp.authority === null ? null : `by ${AUTHORITY_WORDS[stamp.authority] ?? stamp.authority}`;
  return [template, by].filter((part): part is string => part !== null).join(' · ') || '—';
}

export interface ProvenanceView {
  readonly keyId: string;
  readonly name: string;
  readonly createdAt: string | null;
  readonly createdBy: { readonly kind: string; readonly id: string | null; readonly name: string | null };
  readonly authority: string | null;
  readonly template: { readonly id: string; readonly slug: string; readonly name: string } | null;
  readonly rulesRevision: { readonly org: number | null; readonly workspace: number | null };
  readonly currentRulesRevision: { readonly org: number; readonly workspace: number };
  readonly policyChangedSince: boolean;
}

export function parseProvenance(json: unknown): ProvenanceView {
  const raw = expectObject(json, 'key provenance');
  const creator = obj(raw['createdBy']);
  const template = obj(raw['template']);
  const minted = obj(raw['rulesRevision']);
  const current = obj(raw['currentRulesRevision']);
  return {
    keyId: str(raw['keyId']),
    name: str(raw['name']),
    createdAt: strOrNull(raw['createdAt']),
    createdBy: { kind: str(creator['kind'], 'system'), id: strOrNull(creator['id']), name: strOrNull(creator['name']) },
    authority: strOrNull(raw['authority']),
    template: typeof template['id'] === 'string' ? { id: template['id'], slug: str(template['slug']), name: str(template['name']) } : null,
    rulesRevision: { org: numOrNull(minted['org']), workspace: numOrNull(minted['workspace']) },
    currentRulesRevision: { org: num(current['org']), workspace: num(current['workspace']) },
    policyChangedSince: flagOf(raw['policyChangedSince']),
  };
}

/** The provenance in sentences: who minted it, as what, from which template, under which rules. */
export function provenanceLines(provenance: ProvenanceView, words: Pick<WorkspaceWords, 'limits'>): readonly string[] {
  const who = provenance.createdBy.name ?? (provenance.createdBy.kind === 'master' ? 'the master key' : provenance.createdBy.kind === 'management_key' ? 'an admin key' : provenance.createdBy.id ?? 'the system');
  const as = provenance.authority === null ? '' : ` as ${AUTHORITY_WORDS[provenance.authority] ?? provenance.authority}`;
  const lines = [`Created by ${who}${as}${provenance.createdAt === null ? '' : ` on ${provenance.createdAt.slice(0, 10)}`}.`];
  lines.push(provenance.template === null ? 'No template: every setting was chosen by hand.' : `From the ${provenance.template.name} template.`);
  const minted = provenance.rulesRevision;
  const top = words.limits === 'limits' ? 'the limits for every key' : `the organisation's ${words.limits}`;
  lines.push(`Minted under revision ${minted.org ?? 0} of ${top} and revision ${minted.workspace ?? 0} of this workspace's.`);
  lines.push(provenance.policyChangedSince ? `The ${words.limits} changed since; the review of that change said what it did to this key.` : `The ${words.limits} has not changed since.`);
  return lines;
}

// ── Policy forms ─────────────────────────────────────────────────────────────

/** A policy layer as a form holds it: text boxes, empty meaning "no limit here". */
export interface PolicyLayerForm {
  /** Null: this layer does not restrict models. */
  readonly models: readonly string[] | null;
  readonly providers?: readonly string[] | null;
  readonly maxKeyLifetimeDays: string;
  readonly keyRpmMax: string;
  readonly keyBudgetMax: BudgetForm;
}

export function policyLayerForm(layer: PolicyLayerView): PolicyLayerForm {
  return {
    models: layer.models === undefined ? null : [...layer.models],
    providers: layer.providers === undefined ? null : [...layer.providers],
    maxKeyLifetimeDays: layer.maxKeyLifetimeDays === undefined ? '' : String(layer.maxKeyLifetimeDays),
    keyRpmMax: layer.keyRpmMax === undefined ? '' : String(layer.keyRpmMax),
    keyBudgetMax: budgetForm(layer.keyBudgetMax ?? null),
  };
}

// `usdInput` lives in shared.ts, where the Set budget drawer's rules read it too.
export { usdInput };

function wholeNumber(value: string, min: number, max: number): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const number = Number(trimmed);
  return number >= min && number <= max ? number : null;
}

/** The problems that keep a policy form from saving, in words, by field. */
export function policyLayerProblems(form: PolicyLayerForm): Readonly<Record<string, string>> {
  const problems: Record<string, string> = {};
  if (form.models !== null && form.models.length === 0) problems['models'] = 'Choose at least one model, or allow every model.';
  if (form.providers !== undefined && form.providers !== null && form.providers.length === 0) problems['providers'] = 'Choose at least one provider, or allow every provider.';
  if (form.maxKeyLifetimeDays.trim() !== '' && wholeNumber(form.maxKeyLifetimeDays, 1, 3650) === null) problems['maxKeyLifetimeDays'] = 'A number of days from 1 to 3650.';
  if (form.keyRpmMax.trim() !== '' && wholeNumber(form.keyRpmMax, 1, 1_000_000) === null) problems['keyRpmMax'] = 'A whole number of requests a minute.';
  if (form.keyBudgetMax.amount.trim() !== '' && usdInput(form.keyBudgetMax.amount) === null) problems['keyBudgetMax'] = 'A dollar amount such as 50 or 12.50.';
  return problems;
}

/**
 * A policy change as a string to compare: keys in order and model lists
 * sorted, so a form put back the way it opened (a model unticked and ticked
 * again) compares equal to it, and Save has nothing to save.
 */
export function policyChangeSnapshot(body: unknown): string {
  return JSON.stringify(body, (key, value: unknown) => {
    if ((key === 'models' || key === 'providers') && Array.isArray(value)) return [...(value as string[])].sort();
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)));
    return value;
  });
}

/** The layer body the policy routes take, from a form with no problems. */
export function policyLayerBody(form: PolicyLayerForm): Fields {
  const days = wholeNumber(form.maxKeyLifetimeDays, 1, 3650);
  const rpm = wholeNumber(form.keyRpmMax, 1, 1_000_000);
  const cap = budgetBody(form.keyBudgetMax);
  return {
    ...(form.models === null ? {} : { models: [...form.models] }),
    ...(form.providers === undefined || form.providers === null ? {} : { providers: [...form.providers] }),
    ...(days === null ? {} : { maxKeyLifetimeDays: days }),
    ...(rpm === null ? {} : { keyRpmMax: rpm }),
    ...(cap === null ? {} : { keyBudgetMax: cap }),
  };
}

/** A budget as a policy form holds it: the amount typed, empty meaning none, and the window it counts in. */
export interface BudgetForm {
  readonly amount: string;
  readonly window: string;
}

/**
 * A budget's form as it opens. It keeps the budget's own window whether or
 * not its field offers one, so a save that changes something else sends the
 * budget back as it was; a form with no budget starts on a month.
 */
export function budgetForm(cap: BudgetCapView | null): BudgetForm {
  return { amount: cap?.limit ?? '', window: cap?.window ?? 'month' };
}

/** A budget as the policy routes take it, in its form's window: `{ window, limit }`, or null to remove it. */
export function budgetBody(form: BudgetForm): Fields | null {
  const amount = usdInput(form.amount);
  return amount === null ? null : { window: form.window, limit: amount };
}

/** A policy form's budget field: its label and hint, and whether it offers a window beside the amount. */
export interface BudgetFieldWords {
  readonly label: string;
  readonly hint: string;
  readonly windows: boolean;
}

/**
 * A workspace's own budget field on its Settings tab, its form holding
 * `window`. A new budget, or a monthly one, is an amount a month and nothing
 * more: the dashboard makes monthly ones, and the workspace list and overview
 * measure this month's spend against them. One the API or a policy file set
 * in another window shows that window too, so the field reads as what it is
 * and the window changes only when someone changes it (the review then asks
 * them to acknowledge it).
 */
export function workspaceBudgetField(place: string, cap: BudgetCapView | null, window: string, now: number): BudgetFieldWords {
  const windows = cap !== null && cap.window !== 'month';
  const often = window === 'total' ? '' : ` each ${window}`;
  return {
    label: windows ? `${place}'s budget` : `${place}'s monthly budget`,
    hint: `Requests stop at this amount${often}; running requests finish. ${budgetResetText(window, now)}`,
    windows,
  };
}

/** A workspace's own budget as its Settings tab states it: "Atlas's own monthly budget: $10.00. …", and when it starts afresh. */
export function workspaceBudgetNotice(place: string, cap: BudgetCapView, now: number): string {
  return `${place}'s own ${budgetAdjective(cap.window)} budget: ${formatUsd(cap.limit)}. Requests stop there; running requests finish. ${budgetResetText(cap.window, now)}`;
}

export interface EffectiveRow {
  readonly field: string;
  readonly label: string;
  readonly value: string;
  /** The provenance chip: which layer sets it, or null when nothing does. */
  readonly source: string | null;
}

const WINDOW_TEXT: Readonly<Record<string, string>> = { day: 'a day', week: 'a week', month: 'a month', total: 'in total' };

/** The provenance chip's words for a layer: who set a value, so a reader knows whom to ask. */
export function sourceLabel(source: PolicySource | null, words: Pick<WorkspaceWords, 'org' | 'limits'>, workspaceName: string): string | null {
  if (source === null) return null;
  if (source === 'org') return words.limits === 'limits' ? 'All keys' : words.org;
  if (source === 'guardrail') return words.limits === 'limits' ? 'Workspace limit' : `Organization, for ${workspaceName}`;
  return words.limits === 'limits' ? `${workspaceName} rules` : `${workspaceName} policies`;
}

/** The effective policy as rows, each with what sets it (the provenance chips of a Policy tab). */
export function effectiveRows(effective: EffectivePolicyView, words: Pick<WorkspaceWords, 'org' | 'limits'>, workspaceName: string): readonly EffectiveRow[] {
  const models = effective.models.value;
  const providers = effective.providers.value;
  const chip = (source: PolicySource | null) => sourceLabel(source, words, workspaceName);
  const caps = effective.keyBudgetMax.map((cap) => ({
    field: 'keyBudgetMax',
    label: 'Most a key may spend',
    value: `$${cap.value.limit} ${WINDOW_TEXT[cap.value.window] ?? cap.value.window}`,
    source: chip(cap.source),
  }));
  return [
    { field: 'models', label: 'Models', value: models === 'all' ? 'Every model' : models.length === 0 ? 'No model' : models.join(', '), source: chip(effective.models.source) },
    { field: 'providers', label: 'Providers', value: providers === 'all' ? 'All providers' : providers.length === 0 ? 'No provider' : providers.join(', '), source: chip(effective.providers.source) },
    { field: 'maxKeyLifetimeDays', label: 'Longest a key lives', value: effective.maxKeyLifetimeDays.value === null ? 'No limit' : `${effective.maxKeyLifetimeDays.value} days`, source: chip(effective.maxKeyLifetimeDays.source) },
    { field: 'keyRpmMax', label: 'Requests a minute per key', value: effective.keyRpmMax.value === null ? 'No limit' : String(effective.keyRpmMax.value), source: chip(effective.keyRpmMax.source) },
    ...(caps.length === 0 ? [{ field: 'keyBudgetMax', label: 'Most a key may spend', value: 'No limit', source: null }] : caps),
  ];
}

/** A setting as a layer above holds it, and who set it: what a layer's form says beside the field that would tighten it. */
export interface InForceHint {
  readonly value: string;
  /** The provenance chip's words for the layer that sets it. */
  readonly source: string;
}

/** The fields a layer's form says what is in force beside. Models are Model access's, which says so itself. */
export type InForceField = 'maxKeyLifetimeDays' | 'keyRpmMax' | 'keyBudgetMax';

const LAYER_ORDER: readonly PolicySource[] = ['org', 'guardrail', 'rules'];

/**
 * Which layers a form says what is in force from: `above` its own (a
 * workspace's policies hear of the organisation and its guardrail), every
 * `other` (a solo owner's one card, with no card for the layer below it), or
 * `all`, its own too, for a field the form does not show.
 */
export type InForceFrom = 'above' | 'others' | 'all';

/** Whether a value `source` sets is said to the form for `own`. */
function said(source: PolicySource | null, own: PolicySource, from: InForceFrom): source is PolicySource {
  if (source === null) return false;
  if (from === 'all') return true;
  return from === 'others' ? source !== own : LAYER_ORDER.indexOf(source) < LAYER_ORDER.indexOf(own);
}

/**
 * What other layers hold a workspace's keys to, by the field of `own`'s form
 * that would tighten it, each with who set it (`from` says which layers). The
 * form says what is in force where it is changed, so no table beside it
 * repeats its fields. A field that `own` itself holds, or that nothing holds,
 * says nothing more: its box shows it.
 */
export function inForceAbove(effective: EffectivePolicyView, words: Pick<WorkspaceWords, 'org' | 'limits'>, place: string, own: PolicySource, from: InForceFrom = 'above'): Readonly<Partial<Record<InForceField, readonly InForceHint[]>>> {
  const hint = (source: PolicySource | null, value: string): InForceHint | null => (said(source, own, from) ? { value, source: sourceLabel(source, words, place) ?? '' } : null);
  const days = effective.maxKeyLifetimeDays.value;
  const rpm = effective.keyRpmMax.value;
  const hints: Record<InForceField, readonly (InForceHint | null)[]> = {
    maxKeyLifetimeDays: [days === null ? null : hint(effective.maxKeyLifetimeDays.source, `${days} days`)],
    keyRpmMax: [rpm === null ? null : hint(effective.keyRpmMax.source, `${rpm} a minute`)],
    keyBudgetMax: effective.keyBudgetMax.map((cap) => hint(cap.source, `${formatUsd(cap.value.limit)} ${WINDOW_TEXT[cap.value.window] ?? cap.value.window}`)),
  };
  const told: Partial<Record<InForceField, readonly InForceHint[]>> = {};
  for (const field of Object.keys(hints) as InForceField[]) {
    const held = hints[field].filter((entry): entry is InForceHint => entry !== null);
    if (held.length > 0) told[field] = held;
  }
  return told;
}

/**
 * The organisation's per-key default, said under a workspace's own default
 * while the workspace sets none: its keys have the organisation's.
 */
export function keyDefaultAbove(detail: Pick<WorkspaceDetailView, 'keyBudgetDefault' | 'orgKeyBudgetDefault'>, words: Pick<WorkspaceWords, 'org' | 'limits'>, place: string): InForceHint | null {
  const org = detail.orgKeyBudgetDefault;
  if (detail.keyBudgetDefault !== null || org === null) return null;
  return { value: `${formatUsd(org.limit)} ${WINDOW_TEXT[org.window] ?? org.window}`, source: sourceLabel('org', words, place) ?? '' };
}

/**
 * The models a workspace's own list may choose from: what the organisation's
 * policy and its guardrail for the workspace allow, as the gateway says
 * (`modelsAboveRules`), or null for every model the catalogue has. A gateway
 * that does not say is read from the effective policy, where the guardrail's
 * list is all that is known once the workspace's own is in force.
 */
export function modelsAboveRules(detail: Pick<WorkspaceDetailView, 'modelsAboveRules' | 'guardrail' | 'effective'>): readonly string[] | null {
  if (detail.modelsAboveRules !== null) return detail.modelsAboveRules === 'all' ? null : detail.modelsAboveRules;
  const { guardrail, effective } = detail;
  const models = effective.models;
  if (models.value !== 'all' && (models.source === 'org' || models.source === 'guardrail')) return models.value;
  return guardrail.models ?? null;
}

/**
 * Whether the organisation's guardrail for a workspace holds a limit besides
 * its models: a key lifetime, a rate or a cap on the keys' default budget. A
 * workspace's Settings sets the guardrail's models (Model access) and budget,
 * not these: it says each one in force at its field, and tells an
 * organisation admin they change in the policy file.
 */
export function guardrailHoldsLimits(guardrail: PolicyLayerView): boolean {
  return guardrail.maxKeyLifetimeDays !== undefined || guardrail.keyRpmMax !== undefined || guardrail.keyBudgetMax !== undefined;
}

// ── New workspace ────────────────────────────────────────────────────────────

export interface NewWorkspaceForm {
  readonly name: string;
  readonly purpose: WorkspacePurpose | null;
  /** Null: every model. */
  readonly models: readonly string[] | null;
  readonly monthlyBudget: string;
  readonly maxKeyLifetimeDays: string;
}

export function newWorkspaceProblems(form: NewWorkspaceForm): Readonly<Record<string, string>> {
  const problems: Record<string, string> = {};
  const name = form.name.trim();
  if (name === '' || name.length > 64) problems['name'] = 'A name of 1 to 64 characters.';
  if (form.models !== null && form.models.length === 0) problems['models'] = 'Choose at least one model, or allow every model.';
  if (form.monthlyBudget.trim() !== '' && usdInput(form.monthlyBudget) === null) problems['monthlyBudget'] = 'A dollar amount such as 10 or 12.50.';
  if (form.maxKeyLifetimeDays.trim() !== '' && wholeNumber(form.maxKeyLifetimeDays, 1, 3650) === null) problems['maxKeyLifetimeDays'] = 'A number of days from 1 to 3650.';
  return problems;
}

/** `POST /control/v1/workspaces`: the workspace, its guardrail and its monthly budget in one commit. */
export function newWorkspaceBody(form: NewWorkspaceForm): Fields {
  const budget = usdInput(form.monthlyBudget);
  const days = wholeNumber(form.maxKeyLifetimeDays, 1, 3650);
  const guardrail: Fields = { ...(form.models === null ? {} : { models: [...form.models] }), ...(days === null ? {} : { maxKeyLifetimeDays: days }) };
  return {
    name: form.name.trim(),
    ...(form.purpose === null ? {} : { purpose: form.purpose }),
    ...(Object.keys(guardrail).length === 0 ? {} : { guardrail }),
    ...(budget === null ? {} : { budget: { window: 'month', limit: budget } }),
  };
}

export interface PurposePreset {
  readonly purpose: WorkspacePurpose;
  readonly label: string;
  readonly description: string;
  /** Whether the form starts with a first key for an app ticked. */
  readonly firstKey: boolean;
  readonly monthlyBudget: string;
  readonly maxKeyLifetimeDays: string;
  /** Sandbox: only its cheap models start ticked (`sandboxModelsStart`), never every model. */
  readonly cheapModels: boolean;
}

export const PURPOSE_PRESETS: readonly PurposePreset[] = [
  { purpose: 'project', label: 'Project', description: 'A project or piece of work: its own keys, budget and limits.', firstKey: true, monthlyBudget: '', maxKeyLifetimeDays: '', cheapModels: false },
  { purpose: 'team', label: 'Team', description: 'Its people, their keys and the team\'s automation.', firstKey: false, monthlyBudget: '', maxKeyLifetimeDays: '', cheapModels: false },
  { purpose: 'app', label: 'App', description: 'One application and the keys it runs on.', firstKey: true, monthlyBudget: '', maxKeyLifetimeDays: '', cheapModels: false },
  { purpose: 'environment', label: 'Environment', description: 'Staging, production or CI, with its own limits.', firstKey: true, monthlyBudget: '', maxKeyLifetimeDays: '', cheapModels: false },
  { purpose: 'sandbox', label: 'Sandbox', description: 'Cheap models only, 7-day keys and $20 a month.', firstKey: false, monthlyBudget: '20', maxKeyLifetimeDays: '7', cheapModels: true },
];

/** The most a Sandbox's models start out costing: USD per million input tokens. */
export const SANDBOX_INPUT_USD_PER_MTOK = 1;

/**
 * The public ids keys may name (`offered`) that cost under `limit` per
 * million input tokens wherever they are answered: every deployment the
 * price list says answers one (`models[].deploymentIds`) is free or priced
 * under it (`data[]`, by deployment). One with an unpriced or unlisted
 * deployment, or none, is left for the reader to choose.
 */
export function sandboxModelIds(offered: readonly string[], pricing: Pick<PricingView, 'data' | 'models'>, limit: number = SANDBOX_INPUT_USD_PER_MTOK): readonly string[] {
  const rows = new Map(pricing.data.map((row) => [row.deploymentId, row]));
  const deployments = new Map(pricing.models.map((model) => [model.id, model.deploymentIds]));
  const cheap = (id: string): boolean => {
    const answering = deployments.get(id) ?? [];
    return answering.length > 0 && answering.every((deploymentId) => {
      const row = rows.get(deploymentId);
      return row !== undefined && (row.free || (row.price !== null && Number(row.price.input) < limit));
    });
  };
  return [...new Set(offered)].filter(cheap);
}

/**
 * What a Sandbox's model choice starts as: its cheap models, ticked, or none
 * and why, so the reader chooses. Never every model: a Sandbox that could
 * call anything is not one. `pricing` is null when the price list is not
 * the reader's to read; `failed` when reading it failed.
 */
export function sandboxModelsStart(offered: readonly string[], pricing: Pick<PricingView, 'data' | 'models'> | null, failed: boolean): { readonly models: readonly string[]; readonly note: string } {
  const limit = `$${SANDBOX_INPUT_USD_PER_MTOK} per million input tokens`;
  if (failed) return { models: [], note: 'The price list could not be read: choose the models it may call.' };
  if (pricing === null) return { models: [], note: 'Without the price list to read, choose the models it may call.' };
  const models = sandboxModelIds(offered, pricing);
  return models.length === 0
    ? { models, note: `No model costs under ${limit}: choose the models it may call.` }
    : { models, note: `Ticked to start: the models that cost under ${limit}.` };
}

const DAY_MS = 86_400_000;

/**
 * When a budget's window next starts afresh, as the gateway counts windows
 * (in UTC): the next midnight for a day, the next Monday for a week, the
 * first of next month for a month. Null for a lifetime (`total`) budget,
 * which never does.
 */
export function budgetResetsAt(window: string, now: number): string | null {
  const day = Math.floor(now / DAY_MS);
  if (window === 'day') return new Date((day + 1) * DAY_MS).toISOString();
  // 1970-01-01 was a Thursday, three days after a Monday.
  if (window === 'week') return new Date((day - ((day + 3) % 7) + 7) * DAY_MS).toISOString();
  if (window !== 'month') return null;
  const at = new Date(now);
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1)).toISOString();
}

/** "Resets Oct 1, 2026 00:00 UTC (…)": in UTC as budgets count, and in the reader's zone; a lifetime budget never resets. */
export function budgetResetText(window: string, now: number): string {
  const at = budgetResetsAt(window, now);
  return at === null ? 'It never resets.' : `Resets ${formatUtc(at)} (${formatLocal(at)}).`;
}

// ── Spend report ─────────────────────────────────────────────────────────────

export type SpendGroup = 'workspace' | 'key' | 'person' | 'model';

/** One row of a Spend report: a line, the row that closes the gap to the total (`other`), or the total. */
export interface SpendRowView {
  readonly group: string;
  readonly kind: 'line' | 'other' | 'total';
  /** The gateway's label for the row. */
  readonly name: string;
  readonly workspaceId: string | null;
  readonly workspaceSlug: string | null;
  readonly workspaceName: string | null;
  readonly keyId: string | null;
  readonly keyName: string | null;
  readonly keyKind: string | null;
  readonly userId: string | null;
  readonly person: string | null;
  readonly heldBy: string | null;
  readonly model: string | null;
  readonly calls: number;
  /**
   * Null on a model's row, and on the row of calls with no model: the ledger
   * counts a model's calls, not which of them were unpriced or estimated, so
   * only the total (and the coverage) says.
   */
  readonly unpricedCalls: number | null;
  readonly estimatedCalls: number | null;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: string;
  /** Null when the row spent nothing in the window it is compared with, or the report compares with nothing. */
  readonly previousCostUsd: string | null;
  /** The cost of each of the report's `days`. */
  readonly daily: readonly string[];
}

export interface SpendCoverageView {
  readonly calls: number;
  readonly pricedCalls: number;
  readonly unpricedCalls: number;
  readonly estimatedCalls: number;
}

export interface SpendCompareView {
  readonly period: string;
  readonly from: string;
  readonly to: string;
  readonly likeForLike: boolean;
}

export interface SpendReportView {
  readonly period: string;
  /** The period holds today: it runs to date. */
  readonly current: boolean;
  readonly groupBy: SpendGroup;
  /** The key whose models these are, on a drill-down. */
  readonly keyId: string | null;
  /**
   * By model, what the rows name: `public`, the model id requests name (which
   * a model's budget binds), or `billed`, the provider's model a key's or a
   * developer's own calls were billed as. Null for any other grouping.
   */
  readonly modelIds: 'public' | 'billed' | null;
  /** The UTC days covered, `2026-10-01` onwards. */
  readonly days: readonly string[];
  /**
   * What `previousCostUsd` compares with: the same days of the month before,
   * or all of it. Null when that month is older than the gateway keeps a
   * breakdown by day.
   */
  readonly compare: SpendCompareView | null;
  /** The lines, costliest first. */
  readonly rows: readonly SpendRowView[];
  /** What no line names (keys removed or out of sight, spend outside workspaces, calls with no model), so the rows add up to the total. */
  readonly other: SpendRowView | null;
  readonly total: SpendRowView;
  readonly projectedCostUsd: string | null;
  /** The total's coverage, the same in every grouping. */
  readonly coverage: SpendCoverageView;
}

const SPEND_GROUPS: readonly SpendGroup[] = ['workspace', 'key', 'person', 'model'];
const ROW_KINDS: readonly SpendRowView['kind'][] = ['line', 'other', 'total'];

function parseSpendRow(value: unknown, kind?: SpendRowView['kind']): SpendRowView {
  const row = obj(value);
  return {
    group: str(row['group']),
    kind: kind ?? oneOf(row['kind'], ROW_KINDS, 'line'),
    name: str(row['name'], str(row['group'])),
    workspaceId: strOrNull(row['workspaceId']),
    workspaceSlug: strOrNull(row['workspaceSlug']),
    workspaceName: strOrNull(row['workspaceName']),
    keyId: strOrNull(row['keyId']),
    keyName: strOrNull(row['keyName']),
    keyKind: strOrNull(row['keyKind']),
    userId: strOrNull(row['userId']),
    person: strOrNull(row['person']),
    heldBy: strOrNull(row['heldBy']),
    model: strOrNull(row['model']),
    calls: num(row['calls']),
    unpricedCalls: numOrNull(row['unpricedCalls']),
    estimatedCalls: numOrNull(row['estimatedCalls']),
    inputTokens: num(row['inputTokens']),
    cachedInputTokens: num(row['cachedInputTokens']),
    outputTokens: num(row['outputTokens']),
    costUsd: str(row['costUsd'], '0.00'),
    previousCostUsd: strOrNull(row['previousCostUsd']),
    daily: strings(row['daily']),
  };
}

export function parseSpendReport(json: unknown): SpendReportView {
  const raw = expectObject(json, 'spend report');
  const compare = raw['compare'];
  const coverage = obj(raw['coverage']);
  const data = list(raw['data']).map((row) => parseSpendRow(row));
  return {
    period: str(raw['period']),
    current: flagOf(raw['current']),
    groupBy: oneOf(raw['groupBy'], SPEND_GROUPS, 'key'),
    keyId: strOrNull(raw['keyId']),
    modelIds: raw['modelIds'] === 'public' || raw['modelIds'] === 'billed' ? raw['modelIds'] : null,
    days: strings(raw['days']),
    compare: isObject(compare) ? { period: str(compare['period']), from: str(compare['from']), to: str(compare['to']), likeForLike: flagOf(compare['likeForLike']) } : null,
    rows: data.filter((row) => row.kind === 'line'),
    other: data.find((row) => row.kind === 'other') ?? null,
    total: parseSpendRow(raw['total'], 'total'),
    projectedCostUsd: strOrNull(raw['projectedCostUsd']),
    coverage: { calls: num(coverage['calls']), pricedCalls: num(coverage['pricedCalls']), unpricedCalls: num(coverage['unpricedCalls']), estimatedCalls: num(coverage['estimatedCalls']) },
  };
}

export interface PeriodChoice {
  readonly id: string;
  readonly label: string;
}

/**
 * The months a Spend report covers, newest first: this one to date, then the
 * twelve before it, which is as long as the gateway keeps a breakdown by day.
 */
export function spendPeriods(now: number): readonly PeriodChoice[] {
  const at = new Date(now);
  const choices: PeriodChoice[] = [];
  for (let back = 0; back <= 12; back += 1) {
    const month = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() - back, 1));
    const id = `${month.getUTCFullYear()}-${String(month.getUTCMonth() + 1).padStart(2, '0')}`;
    choices.push({ id, label: `${MONTH_NAMES[month.getUTCMonth()]} ${month.getUTCFullYear()}${back === 0 ? ' (to date)' : ''}` });
  }
  return choices;
}

export interface SpendGroupChoice {
  readonly id: SpendGroup;
  readonly label: string;
}

/**
 * The groupings a Spend report offers: by workspace across several (never at
 * the solo stage, which has one), by key, by person once there are people,
 * and by model.
 */
export function spendGroups(disclosure: Pick<WorkspaceDisclosure, 'stage' | 'people'>, single: boolean): readonly SpendGroupChoice[] {
  const groups: SpendGroupChoice[] = [];
  if (!single && disclosure.stage !== 'solo') groups.push({ id: 'workspace', label: 'Workspace' });
  groups.push({ id: 'key', label: 'Key' });
  if (disclosure.people) groups.push({ id: 'person', label: 'Person' });
  groups.push({ id: 'model', label: 'Model' });
  return groups;
}

export interface SpendQuery {
  readonly period: string;
  readonly groupBy: SpendGroup;
  /** A key whose models the report breaks down. */
  readonly keyId: string | null;
}

/**
 * What a Spend tab shows from its query (`month`, `by`, `spendKey`): a month
 * it offers, else this one; a grouping it offers, else its first; and one
 * key's models when the query names a key.
 */
export function spendQuery(params: { readonly month: string; readonly by: string; readonly spendKey: string }, periods: readonly PeriodChoice[], groups: readonly SpendGroupChoice[]): SpendQuery {
  const period = periods.some((choice) => choice.id === params.month) ? params.month : periods[0]?.id ?? '';
  const keyId = params.spendKey === '' ? null : params.spendKey;
  const groupBy = keyId !== null ? 'model' : groups.find((group) => group.id === params.by)?.id ?? groups[0]?.id ?? 'key';
  return { period, groupBy, keyId };
}

/**
 * Whether a report read answers the query on screen. A tab keeps its last
 * report while the next is read, and after that read fails: its figures are
 * then another month's, grouping's or key's, and are not shown.
 */
export function spendReportAnswers(report: Pick<SpendReportView, 'period' | 'groupBy' | 'keyId'>, query: SpendQuery): boolean {
  return report.period === query.period && report.groupBy === query.groupBy && report.keyId === query.keyId;
}

/**
 * A workspace's row whose workspace the reader's list does not hold: one
 * archived since it spent, which keeps its spend in the report but has no
 * page to open. Unknown while the list is unread (`known` null).
 */
function archivedRow(row: Pick<SpendRowView, 'kind' | 'workspaceId'>, groupBy: SpendGroup, known: ReadonlySet<string> | null): boolean {
  return groupBy === 'workspace' && row.kind === 'line' && row.workspaceId !== null && known !== null && !known.has(row.workspaceId);
}

/**
 * A row's name: across workspaces a key's names its workspace too,
 * "claude-code · Platform"; an archived workspace's says so, "Old project
 * (archived)".
 */
export function spendRowLabel(row: Pick<SpendRowView, 'kind' | 'name' | 'workspaceId' | 'workspaceName'>, groupBy: SpendGroup, acrossWorkspaces: boolean, known: ReadonlySet<string> | null): string {
  if (archivedRow(row, groupBy, known)) return `${row.name} (archived)`;
  return acrossWorkspaces && groupBy === 'key' && row.kind === 'line' && row.workspaceName !== null ? `${row.name} · ${row.workspaceName}` : row.name;
}

/**
 * Where a row leads: a workspace's own report for the same month, named
 * even when it is this one (a month that closes while the tab is open stays
 * the month opened), or a key's models. Null for a row that leads nowhere,
 * an archived workspace's among them, and for any workspace's while the
 * reader's list of them is unread.
 */
export function spendRowTarget(
  row: Pick<SpendRowView, 'kind' | 'workspaceId' | 'keyId'>,
  groupBy: SpendGroup,
  period: string,
  known: ReadonlySet<string> | null,
): { readonly workspaceId: string; readonly month: string } | { readonly keyId: string } | null {
  if (row.kind !== 'line') return null;
  if (groupBy === 'workspace' && row.workspaceId !== null && known?.has(row.workspaceId) === true) return { workspaceId: row.workspaceId, month: period };
  if (groupBy === 'key' && row.keyId !== null) return { keyId: row.keyId };
  return null;
}

/** A row's part of the total cost: "42%", "<1%", or "—" when nothing was spent. */
export function spendShare(costUsd: string, totalUsd: string): string {
  const total = Number(totalUsd);
  if (!(total > 0)) return '—';
  const percent = (Number(costUsd) / total) * 100;
  if (percent > 0 && percent < 0.5) return '<1%';
  return `${Math.round(percent)}%`;
}

/** How a cost moved from the one it is compared with: "▲ 14%", "▼ 9%", "No change", "New", or "—" when nothing was spent either time. */
export function spendChange(costUsd: string, previousUsd: string | null): string {
  const cost = Number(costUsd);
  const previous = previousUsd === null ? 0 : Number(previousUsd);
  if (!(previous > 0)) return cost > 0 ? 'New' : '—';
  const change = Math.round(((cost - previous) / previous) * 100);
  return change === 0 ? 'No change' : `${change > 0 ? '▲' : '▼'} ${Math.abs(change)}%`;
}

/** The window a report compares with: "Sep 1–13" for the same days of the month before, "Sep" for all of it. */
export function spendCompareLabel(compare: SpendCompareView): string {
  const month = MONTH_NAMES[Number(compare.period.slice(5, 7)) - 1]?.slice(0, 3) ?? compare.period;
  if (!compare.likeForLike) return month;
  const from = new Date(compare.from);
  const last = new Date(Date.parse(compare.to) - 86_400_000);
  if (Number.isNaN(from.getTime()) || Number.isNaN(last.getTime())) return month;
  return from.getUTCDate() === last.getUTCDate() ? `${month} ${from.getUTCDate()}` : `${month} ${from.getUTCDate()}–${last.getUTCDate()}`;
}

export interface SpendSummaryView {
  readonly spent: string;
  /** "▲ 14% vs Sep 1–13", "No spend in Sep", or "No comparison". */
  readonly change: string;
  /** Why there is no comparison: "older than 13 months". */
  readonly changeNote: string | null;
  /** "~$88.40", for a month still running once the gateway projects one. */
  readonly pace: string | null;
}

/** The strip above a report: what was spent, how that compares, and where the month is heading. */
export function spendSummary(report: Pick<SpendReportView, 'total' | 'compare' | 'current' | 'projectedCostUsd'>): SpendSummaryView {
  const spent = formatUsd(report.total.costUsd);
  const pace = report.current && report.projectedCostUsd !== null ? `~${formatUsd(report.projectedCostUsd)}` : null;
  // The month before is partly gone from the breakdown: any change against it would be made up.
  if (report.compare === null) return { spent, change: 'No comparison', changeNote: 'older than 13 months', pace };
  const label = spendCompareLabel(report.compare);
  const previous = report.total.previousCostUsd;
  return {
    spent,
    change: previous === null || !(Number(previous) > 0) ? `No spend in ${label}` : `${spendChange(report.total.costUsd, previous)} vs ${label}`,
    changeNote: null,
    pace,
  };
}

/** A row's Change column: how it moved, or "—" when the report compares with nothing. */
export function spendRowChange(row: Pick<SpendRowView, 'costUsd' | 'previousCostUsd'>, compare: SpendCompareView | null): string {
  return compare === null ? '—' : spendChange(row.costUsd, row.previousCostUsd);
}

export interface SpendCoverageText {
  readonly known: string;
  /** Names Pricing, where a price is set. */
  readonly unpriced: string | null;
  readonly estimated: string | null;
}

/**
 * "Cost known for 1,204 of 1,210 calls. 6 used models with no price and count
 * as $0 — set a price on Pricing. 12 are estimated." Null before any call.
 */
export function spendCoverageText(coverage: SpendCoverageView): SpendCoverageText | null {
  if (coverage.calls === 0) return null;
  const count = (value: number) => value.toLocaleString('en-US');
  const { unpricedCalls: unpriced, estimatedCalls: estimated } = coverage;
  return {
    known: `Cost known for ${count(coverage.pricedCalls)} of ${count(coverage.calls)} calls.`,
    unpriced: unpriced === 0 ? null : `${count(unpriced)} used ${unpriced === 1 ? 'a model with no price and counts' : 'models with no price and count'} as $0 — set a price on Pricing.`,
    estimated: estimated === 0 ? null : `${count(estimated)} ${estimated === 1 ? 'is' : 'are'} estimated.`,
  };
}

/**
 * The daily chart's series: the `top` rows that cost most, and the rest with
 * what no row names as one "Other", each day's cost from the ledger alone.
 */
export function spendChartSeries(report: Pick<SpendReportView, 'days' | 'rows' | 'other'>, top = 5): ChartSeriesInput & { readonly interval: 'day' } {
  const buckets = report.days.map((day) => `${day}T00:00:00.000Z`);
  const amounts = (row: Pick<SpendRowView, 'daily'>) => report.days.map((_, index) => Number(row.daily[index] ?? 0) || 0);
  const series = (name: string, daily: readonly number[]) => ({
    name,
    totals: { calls: 0, totalTokens: 0, costUsd: daily.reduce((sum, value) => sum + value, 0) },
    points: daily.flatMap((costUsd, index) => (costUsd === 0 ? [] : [{ bucket: buckets[index]!, calls: 0, totalTokens: 0, costUsd }])),
  });
  const ranked = report.rows.filter((row) => Number(row.costUsd) > 0).sort((left, right) => Number(right.costUsd) - Number(left.costUsd));
  const rest = [...ranked.slice(top), ...(report.other === null ? [] : [report.other])].map(amounts);
  const other = report.days.map((_, index) => rest.reduce((sum, daily) => sum + daily[index]!, 0));
  return {
    interval: 'day',
    buckets,
    series: [...ranked.slice(0, top).map((row) => series(row.group, amounts(row))), ...(other.some((value) => value > 0) ? [series(GROUP_OTHER, other)] : [])],
  };
}

/** `spend_acme_2026-10_by-key.csv`, as the gateway names the file, when its header is not readable. */
export function spendCsvFilename(slug: string | null, period: string, groupBy: SpendGroup): string {
  return `spend_${slug ?? 'all-workspaces'}_${period}_by-${groupBy}.csv`;
}

// ── Members and invites ──────────────────────────────────────────────────────

export interface RoleCard {
  readonly role: WorkspaceRole;
  readonly title: string;
  readonly description: string;
}

/** The invite drawer's role cards, in the stage's words. */
export function roleCards(workspaceName: string, words: Pick<WorkspaceWords, 'limits'>): readonly RoleCard[] {
  return [
    { role: 'admin', title: 'Admin', description: `People, keys and automation in ${workspaceName}` },
    { role: 'developer', title: 'Developer', description: `Their own keys within ${workspaceName}'s ${words.limits}` },
    { role: 'viewer', title: 'Viewer', description: `Read-only: ${workspaceName}'s keys, usage, spend and ${words.limits}` },
  ];
}

export type AccessEndsChoice = 'never' | '7d' | '30d' | 'date';

/** When an invited person's access ends, from the drawer's choice, or null for never (or an invalid date). */
export function accessEndsAt(choice: AccessEndsChoice, date: string, now: number): string | null {
  if (choice === 'never') return null;
  if (choice === '7d' || choice === '30d') return new Date(now + (choice === '7d' ? 7 : 30) * 86_400_000).toISOString();
  const at = Date.parse(date);
  return Number.isFinite(at) && at > now ? new Date(at).toISOString() : null;
}

/** An invite target for one workspace, in the shape the gateway's workspaces `parseInviteTarget` reads. */
export function workspaceInviteTarget(workspaceId: string, role: WorkspaceRole, endsAt: string | null): Fields {
  return { workspaceId, role, ...(endsAt === null ? {} : { accessEndsAt: endsAt }) };
}

function dayText(iso: string | null): string {
  if (iso === null) return '';
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? '' : `${at.getUTCDate()} ${MONTH_NAMES[at.getUTCMonth()]!.slice(0, 3)}`;
}

/** "Send this link to Frank. It works once, expires 5 Oct, and lets anyone holding it join Acme as Developer until 28 Oct." */
export function inviteSentence(invite: { readonly email: string | null; readonly expiresAt: string | null }, workspaceName: string, role: WorkspaceRole, endsAt: string | null): string {
  const to = invite.email === null ? 'the person you are inviting' : invite.email;
  const expires = dayText(invite.expiresAt);
  const until = endsAt === null ? '' : ` until ${dayText(endsAt)}`;
  return `Send this link to ${to}. It works once${expires === '' ? '' : `, expires ${expires}`}, and lets anyone holding it join ${workspaceName} as ${capital(role)}${until}.`;
}

export interface MemberRow {
  readonly user: UserView;
  readonly role: WorkspaceRole;
  /** The assignment that gives the role, the highest when there are several. */
  readonly assignment: RoleAssignmentView;
  /** Sources of every live assignment in the workspace: `manual`, `invite`, `idp`. */
  readonly idp: boolean;
  readonly expiresAt: string | null;
}

function live(assignment: RoleAssignmentView, now: number): boolean {
  return assignment.expiresAt === null || Date.parse(assignment.expiresAt) > now;
}

/** The people holding a live role in a workspace, with the highest they hold there. */
export function membersOf(users: readonly UserView[], workspaceId: string, now: number): readonly MemberRow[] {
  const rows: MemberRow[] = [];
  for (const user of users) {
    if (user.status !== 'active') continue;
    const here = user.assignments.filter((assignment) => assignment.scope['workspaceId'] === workspaceId && workspaceRoleOf(assignment.role) !== null && live(assignment, now));
    const best = [...here].sort((left, right) => ROLE_RANK[workspaceRoleOf(right.role)!] - ROLE_RANK[workspaceRoleOf(left.role)!])[0];
    if (best === undefined) continue;
    rows.push({ user, role: workspaceRoleOf(best.role)!, assignment: best, idp: here.some((assignment) => assignment.source === 'idp'), expiresAt: best.expiresAt });
  }
  return rows.sort((left, right) => ROLE_RANK[right.role] - ROLE_RANK[left.role] || left.user.displayName.localeCompare(right.user.displayName));
}

const ORG_ROLE_RANK: Readonly<Record<OrgRole, number>> = { owner: 4, admin: 3, viewer: 2, member: 1 };

/** How a role ranks among those held in the same place: an org role among org roles, a workspace role among that workspace's. */
function rankOf(role: string): number {
  const workspaceRole = workspaceRoleOf(role);
  if (workspaceRole !== null) return ROLE_RANK[workspaceRole];
  const orgRole = ORG_ROLES.find((name) => name === role);
  return orgRole === undefined ? 0 : ORG_ROLE_RANK[orgRole];
}

/** Of these role assignments, the org role that ranks highest: install-scoped. */
function highestOrgRole(assignments: readonly RoleAssignmentView[]): { readonly role: OrgRole; readonly assignment: RoleAssignmentView } | null {
  let best: { readonly role: OrgRole; readonly assignment: RoleAssignmentView } | null = null;
  for (const assignment of assignments) {
    if (Object.keys(assignment.scope).length !== 0) continue;
    const role = ORG_ROLES.find((name) => name === assignment.role);
    if (role !== undefined && (best === null || ORG_ROLE_RANK[role] > ORG_ROLE_RANK[best.role])) best = { role, assignment };
  }
  return best;
}

/**
 * The changes that make `role` someone's highest role given by hand in the
 * place of `shown` (the organisation, or a workspace): it takes the place of
 * `shown`, keeping its end, and each other running role of theirs there given
 * by hand that ranks above it goes, so none left standing undoes the change.
 * One that ranks below it stands.
 */
function roleInPlaceOf(user: Pick<UserView, 'assignments'>, shown: RoleAssignmentView, role: string, now: number, changes: Map<string, AssignmentBody | null>): void {
  changes.set(shown.id, assignmentBody({ role, scope: shown.scope }, shown.expiresAt));
  for (const other of user.assignments) {
    if (other.id === shown.id || other.source === 'idp' || !live(other, now) || other.scope['workspaceId'] !== shown.scope['workspaceId']) continue;
    if (rankOf(other.role) > rankOf(role)) changes.set(other.id, null);
  }
}

/** The org role a person holds now: install-scoped, running, the highest. One that has ended grants nothing. */
export function orgRoleOf(user: Pick<UserView, 'assignments'>, now: number): OrgRole | null {
  return highestOrgRole(user.assignments.filter((assignment) => live(assignment, now)))?.role ?? null;
}

/**
 * The body of a change from a workspace's Members tab (`assignmentsChanged`):
 * `role` in place of the role the member's row shows (`MemberRow.assignment`),
 * keeping its end, with any other role of theirs there that ranks above it
 * (`roleInPlaceOf`); or, with null, none of their roles there given by hand.
 * Everything else the reader manages goes as it stands, a second role there
 * that ranks below and an identity provider's roles among it.
 */
export function assignmentsAfter(
  user: Pick<UserView, 'assignments'>,
  workspaceId: string,
  assignmentId: string,
  role: WorkspaceRole | null,
  manages: (assignment: RoleAssignmentView) => boolean,
  now: number,
): RoleAssignmentsBody | null {
  const shown = user.assignments.find((assignment) => assignment.id === assignmentId);
  if (shown === undefined) return null;
  const changes = new Map<string, AssignmentBody | null>();
  if (role !== null) roleInPlaceOf(user, shown, WORKSPACE_ROLE_IDS[role], now, changes);
  else for (const assignment of user.assignments.filter((other) => other.source !== 'idp' && other.scope['workspaceId'] === workspaceId)) changes.set(assignment.id, null);
  return assignmentsChanged(user, changes, [], manages, now);
}

/**
 * Whether a workspace's Members tab offers to change a member's role there,
 * or to remove them: where it offers a change to when that role ends
 * (`accessEndOffer`), which the gateway allows only when the reader's write
 * keeps the person's other roles as it is shown them, so never where it would
 * remove a role the reader is not shown. A row with a role from an identity
 * provider is the provider's.
 */
export function memberChangeOffer(row: Pick<MemberRow, 'user' | 'assignment' | 'idp'>, me: Pick<MeView, 'kind' | 'id' | 'grants'> | null): boolean {
  return !row.idp && accessEndOffer(row.user, row.assignment, me);
}

export const MEMBER_CHANGE_STALE = 'Their access here changed since this page was read, so nothing was saved. Look at it again as it is now.';

/**
 * A change from a workspace's Members tab, planned on the person as just
 * read, as a change to when a role ends is (`accessEndPlan`): their row there
 * must still show the role it showed, with the same end and none from an
 * identity provider, the gateway must still say the reader may change it,
 * and every role of theirs in the workspace must be as the row's read had
 * it (`samePlaced`), since the change may take any of them away.
 */
export function memberChangePlan(
  fresh: UserView,
  row: Pick<MemberRow, 'user' | 'assignment'>,
  workspaceId: string,
  role: WorkspaceRole | null,
  manages: (assignment: RoleAssignmentView) => boolean,
  now: number,
): { readonly body: RoleAssignmentsBody } | { readonly problem: string } {
  const current = membersOf([fresh], workspaceId, now)[0];
  const same = current !== undefined && !current.idp && current.assignment.id === row.assignment.id && current.assignment.role === row.assignment.role && current.expiresAt === row.assignment.expiresAt;
  if (!same || !current.assignment.changeable) return { problem: MEMBER_CHANGE_STALE };
  const body = assignmentsAfter(fresh, workspaceId, row.assignment.id, role, manages, now);
  return body === null || !samePlaced(row.user, fresh, body) ? { problem: MEMBER_CHANGE_STALE } : { body };
}

/**
 * Whether two reads of a person hold the same roles, each with the same end,
 * in the places a change names: its `expected` comes from the later read, so
 * a role that one read did not show there would be taken away unseen.
 */
function samePlaced(read: Pick<UserView, 'assignments'>, fresh: Pick<UserView, 'assignments'>, body: RoleAssignmentsBody): boolean {
  const placed = (user: Pick<UserView, 'assignments'>) =>
    JSON.stringify(user.assignments
      .filter((assignment) => body.places === undefined || body.places.some((place) => (place['workspaceId'] ?? '') === (assignment.scope['workspaceId'] ?? '')))
      .map((assignment) => JSON.stringify([assignment.id, assignment.role, assignment.expiresAt]))
      .sort());
  return placed(read) === placed(fresh);
}

/**
 * Whether a role-assignment change from this reader replaces the assignment,
 * as the route decides: its `users.manage` covers the role's workspace, or
 * the install for an org role.
 */
export function managesAssignment(me: Pick<MeView, 'kind' | 'id' | 'grants'> | null, assignment: Pick<RoleAssignmentView, 'scope'>): boolean {
  const workspaceId = assignment.scope['workspaceId'];
  return meAllows(me, 'users.manage', workspaceId === undefined ? {} : { workspaceId });
}

/**
 * Whether to offer a change to when this role ends: `/me` is read, the
 * gateway says the reader may change the role and the dashboard agrees that
 * the reader's change replaces it, and it is not the reader's own. Before
 * `/me` is read the dashboard cannot tell which roles a change replaces, so
 * it offers none. The route lets someone end their own role sooner but refuses
 * a later end, so nobody is offered a change that may only be refused.
 */
export function accessEndOffer(user: Pick<UserView, 'id'>, assignment: Pick<RoleAssignmentView, 'changeable' | 'scope'>, me: Pick<MeView, 'kind' | 'id' | 'grants'> | null): boolean {
  return me !== null && assignment.changeable && managesAssignment(me, assignment) && user.id !== me.id;
}

/**
 * Whether the access editor holds edits not yet saved. A change to one end
 * is saved at once, from the person as read, so it waits until they are
 * saved or undone.
 */
export function accessEditUnsaved(user: Pick<UserView, 'assignments'>, orgRole: OrgRole | null, entries: readonly AccessEntry[], startedAt: number): boolean {
  return orgRole !== accessOrgRoleOf(user, startedAt) || JSON.stringify(entries) !== JSON.stringify(accessEntriesOf(user));
}

/** The role a row of the access editor started from, when the reader is offered a change to when it ends (`accessEndOffer`). */
export function accessEndOfEntry(user: Pick<UserView, 'id' | 'assignments'>, entry: AccessEntry, me: Pick<MeView, 'kind' | 'id' | 'grants'> | null): RoleAssignmentView | null {
  const assignment = entry.assignmentId === null ? undefined : user.assignments.find((candidate) => candidate.id === entry.assignmentId);
  return assignment !== undefined && accessEndOffer(user, assignment, me) ? assignment : null;
}

/** Where a change to a role's end starts: never for a role with none, its day for one still running, and a day to pick for one that has ended. */
export function accessEndsInitial(expiresAt: string | null, now: number): { readonly choice: AccessEndsChoice; readonly date: string } {
  if (expiresAt === null) return { choice: 'never', date: '' };
  return { choice: 'date', date: Date.parse(expiresAt) > now ? expiresAt.slice(0, 10) : '' };
}

/**
 * The end a choice gives, or null while it gives none: a date that is not a
 * real day after today. A date is 00:00 UTC that day, as for invites, except
 * the day the role ends already (`before`, while it runs), which keeps that
 * end to the minute: a dialog opened and left as it started changes nothing.
 */
export function accessEndChosen(choice: AccessEndsChoice, date: string, now: number, before: string | null): { readonly expiresAt: string | null } | null {
  if (choice !== 'date') return { expiresAt: accessEndsAt(choice, date, now) };
  if (before !== null && Date.parse(before) > now && before.slice(0, 10) === date) return { expiresAt: before };
  const expiresAt = /^\d{4}-\d{2}-\d{2}$/.test(date) ? accessEndsAt('date', date, now) : null;
  return expiresAt === null || expiresAt.slice(0, 10) !== date ? null : { expiresAt };
}

export type AccessEndChange = 'same' | 'earlier' | 'later' | 'renewed';

/** How a new end moves a role's: not at all, sooner, later, or a role that has ended starting again. */
export function accessEndChange(before: string | null, after: string | null, now: number): AccessEndChange {
  const at = (iso: string | null) => (iso === null ? Infinity : Date.parse(iso));
  if (at(before) === at(after)) return 'same';
  if (at(before) <= now) return 'renewed';
  return at(after) > at(before) ? 'later' : 'earlier';
}

/** A role as a change to its end names it: "Admin role", or "org Member role" for one held across the organisation. */
function roleWords(assignment: Pick<RoleAssignmentView, 'role'>): string {
  const role = workspaceRoleOf(assignment.role);
  return role === null ? `org ${capital(assignment.role.replace(/_/g, ' '))} role` : `${capital(role)} role`;
}

/** "Change when Dana's Developer role in Atlas ends": the dialog's title, and the name of the button that opens it. */
export function accessEndTitle(user: Pick<UserView, 'displayName'>, assignment: Pick<RoleAssignmentView, 'role'>, place: string): string {
  return `Change when ${user.displayName}'s ${roleWords(assignment)} in ${place} ends`;
}

/** Whether a role lets its holder use their own keys in a workspace, as the gateway decides (`keyAccess`): an org Owner or Admin role, or an Admin or Developer role there. */
function carriesKeys(assignment: Pick<RoleAssignmentView, 'role' | 'scope'>, workspaceId: string): boolean {
  const role = workspaceRoleOf(assignment.role);
  if (role === null) return Object.keys(assignment.scope).length === 0 && (assignment.role === 'owner' || assignment.role === 'admin');
  return assignment.scope['workspaceId'] === workspaceId && role !== 'viewer';
}

/**
 * Of a person's other roles running now, the one that keeps their own keys
 * in the changed role's workspace working longest, and when it ends (null
 * for never); null when none of those the reader is shown does.
 */
function keysKeptBy(user: Pick<UserView, 'assignments'>, changed: RoleAssignmentView, now: number): { readonly assignment: RoleAssignmentView; readonly endsAt: number | null } | null {
  const workspaceId = changed.scope['workspaceId'];
  if (workspaceId === undefined) return null;
  const at = (assignment: RoleAssignmentView) => (assignment.expiresAt === null ? Infinity : Date.parse(assignment.expiresAt));
  const keepers = user.assignments.filter((assignment) => assignment.id !== changed.id && live(assignment, now) && carriesKeys(assignment, workspaceId));
  const longest = [...keepers].sort((left, right) => at(right) - at(left))[0];
  return longest === undefined ? null : { assignment: longest, endsAt: longest.expiresAt === null ? null : at(longest) };
}

/**
 * What a change to when one of someone's roles ends does, in words, of that
 * role alone: the person may hold another that keeps their own keys in that
 * workspace working (`keyAccess` on the gateway counts every role that
 * allows them, until the last ends), which is named where the reader is
 * shown it. A reader who is not shown every role (`seesEveryRole`) cannot
 * see an org Owner or Admin role, which would keep them too. "Their
 * Developer role in Search ends on Nov 1, 2026 00:00 UTC instead of never.
 * Their own keys there stop then too."
 */
export function accessEndSentence(
  user: Pick<UserView, 'assignments'>,
  assignment: RoleAssignmentView,
  place: string,
  after: string | null,
  options: { readonly now: number; readonly seesEveryRole: boolean },
): string {
  const { now } = options;
  const before = assignment.expiresAt;
  const on = (iso: string | null) => (iso === null ? 'never' : `on ${formatUtc(iso)}`);
  const role = `Their ${roleWords(assignment)} in ${place}`;
  const workspaceId = assignment.scope['workspaceId'];
  const keys = workspaceId !== undefined && carriesKeys(assignment, workspaceId);
  const keeper = keys ? keysKeptBy(user, assignment, now) : null;
  /** "Their Developer role there already keeps their own keys working", or "Their org Admin role keeps their own keys there working until …". */
  const kept = (already: string, until: string) =>
    keeper === null ? '' : workspaceRoleOf(keeper.assignment.role) === null
      ? `Their ${roleWords(keeper.assignment)} ${already}keeps their own keys there working${until}.`
      : `Their ${roleWords(keeper.assignment)} there ${already}keeps their own keys working${until}.`;
  switch (accessEndChange(before, after, now)) {
    case 'same':
      return 'Nothing changes.';
    case 'earlier': {
      const sentence = `${role} ends ${on(after)} instead of ${on(before)}.`;
      if (!keys) return sentence;
      if (keeper !== null && (keeper.endsAt === null || (after !== null && keeper.endsAt > Date.parse(after)))) {
        return `${sentence} ${kept('', keeper.endsAt === null ? '' : ` until ${formatUtc(new Date(keeper.endsAt).toISOString())}`)}`;
      }
      return `${sentence} Their own keys there stop then too${options.seesEveryRole ? '' : ", unless they are an org Owner or Admin, which you can't see"}.`;
    }
    case 'later':
      return `${role} ends ${on(after)} instead of ${on(before)}.${keys ? ' Keys they made while it had an end keep the end they were given.' : ''}`;
    case 'renewed': {
      const sentence = `${role}, ended ${on(before)}, starts again now and ends ${on(after)}.`;
      if (!keys) return sentence;
      if (keeper !== null) return `${sentence} ${kept('already ', '')}`;
      return `${sentence} Their keys there that it stopped work again; keys made while it had an end expired with it.`;
    }
  }
}

/** A role as `PUT …/role-assignments` takes it, ending at `expiresAt`: an org role goes without a scope. */
function assignmentBody(assignment: Pick<RoleAssignmentView, 'role' | 'scope'>, expiresAt: string | null): AssignmentBody {
  return { role: assignment.role, ...(Object.keys(assignment.scope).length === 0 ? {} : { scope: assignment.scope }), expiresAt };
}

/** Where `PUT …/role-assignments` finds a role: by what it is and where. */
function roleSlot(body: Pick<AssignmentBody, 'role' | 'scope'>): string {
  return `${body.role}|${body.scope?.['workspaceId'] ?? ''}`;
}

/** Where a role is held, as `PUT …/role-assignments` names a place: `{}` for the organisation, or `{ workspaceId }`. */
function placeOf(scope: Readonly<Record<string, string>> | undefined): Readonly<Record<string, string>> {
  const workspaceId = scope?.['workspaceId'];
  return workspaceId === undefined ? {} : { workspaceId };
}

/**
 * The body of a change to some of a person's roles that keeps the rest. It
 * names the places the change touches (`places`), where the route replaces
 * the roles its caller manages and nowhere else, and those roles as the
 * reader read them (`expected`), so the route refuses the change if they have
 * changed since. In those places it sends every role the reader manages, as
 * it stands, with each one `changes` names (by id) in its new form, or left
 * out for null, and `added` besides. One that has ended is left out: the
 * route takes no past end, so it removes it, which changes nothing the
 * person may do (`endedRolesCleared` names them). An identity provider's role
 * goes as it stands, so the route keeps it whether or not the provider syncs
 * it at sign-in, unless the body names the same role at the same place
 * otherwise, which keeps it already. The route holds one role of a kind in a
 * place, so two of the reader's hand there go as one, which ends with the
 * later. Null when a role `changes` names is gone or is not the reader's to
 * change, since the body could neither change nor remove it; when it takes
 * away a running role of the reader's hand that a provider's role sent as it
 * stands also names, since the route would keep that one too; and when it
 * gives by hand a role that only a running provider's grant holds in that
 * place, or sends one of the reader's hand whose end only a provider's grant
 * there matches, either of which the route would take for the provider's and
 * leave as it was.
 */
function assignmentsChanged(
  user: Pick<UserView, 'assignments'>,
  changes: ReadonlyMap<string, AssignmentBody | null>,
  added: readonly AssignmentBody[],
  manages: (assignment: RoleAssignmentView) => boolean,
  now: number,
): RoleAssignmentsBody | null {
  for (const id of changes.keys()) {
    const assignment = user.assignments.find((candidate) => candidate.id === id);
    if (assignment === undefined || !manages(assignment)) return null;
  }
  const at = (expiresAt: string | null | undefined) => (expiresAt == null ? Infinity : Date.parse(expiresAt));
  const sent = [
    ...user.assignments.filter((assignment) => manages(assignment)).flatMap((assignment) => {
      const change = changes.get(assignment.id);
      if (change === undefined) return [{ body: assignmentBody(assignment, assignment.expiresAt), provided: assignment.source === 'idp' }];
      return change === null ? [] : [{ body: change, provided: false }];
    }),
    ...added.map((body) => ({ body, provided: false })),
  ].filter((entry) => at(entry.body.expiresAt) > now);
  const byHand = new Set(sent.filter((entry) => !entry.provided).map((entry) => roleSlot(entry.body)));
  const slots = new Map<string, AssignmentBody>();
  const providers = new Set<string>();
  for (const { body, provided } of sent) {
    if (provided && byHand.has(roleSlot(body))) continue;
    if (provided) providers.add(roleSlot(body));
    const held = slots.get(roleSlot(body));
    if (held === undefined || at(body.expiresAt) > at(held.expiresAt)) slots.set(roleSlot(body), held === undefined ? body : { ...held, expiresAt: body.expiresAt ?? null });
  }
  // One that has ended grants nothing, so the provider's grant keeping it beside its own is no matter.
  const takenAway = user.assignments.filter((assignment) => {
    const change = changes.get(assignment.id);
    return assignment.source !== 'idp' && live(assignment, now) && change !== undefined && (change === null || roleSlot(change) !== roleSlot(assignment));
  });
  if (takenAway.some((assignment) => providers.has(roleSlot(assignment)))) return null;
  const inSlot = (slot: string) => user.assignments.filter((assignment) => roleSlot(assignment) === slot);
  const providerOnly = (slot: string) =>
    inSlot(slot).some((assignment) => assignment.source === 'idp' && live(assignment, now)) && !inSlot(slot).some((assignment) => assignment.source !== 'idp' && live(assignment, now));
  if ([...changes.values(), ...added].some((body) => body !== null && providerOnly(roleSlot(body)))) return null;
  // The route skips a role whose place and end it already holds, whoever gave it, so one of the reader's hand that only a provider's grant matches is given nothing.
  const absorbed = (body: AssignmentBody) =>
    inSlot(roleSlot(body)).some((assignment) => assignment.source === 'idp' && at(assignment.expiresAt) === at(body.expiresAt)) &&
    !inSlot(roleSlot(body)).some((assignment) => assignment.source !== 'idp' && at(assignment.expiresAt) === at(body.expiresAt));
  if ([...byHand].some((slot) => slots.has(slot) && absorbed(slots.get(slot)!))) return null;
  const places = new Map<string, Readonly<Record<string, string>>>();
  const touch = (scope: Readonly<Record<string, string>> | undefined) => places.set(placeOf(scope)['workspaceId'] ?? '', placeOf(scope));
  for (const [id, change] of changes) {
    touch(user.assignments.find((assignment) => assignment.id === id)!.scope);
    if (change !== null) touch(change.scope);
  }
  for (const body of added) touch(body.scope);
  const touched = (scope: Readonly<Record<string, string>> | undefined) => places.has(scope?.['workspaceId'] ?? '');
  return {
    assignments: [...slots.values()].filter((body) => touched(body.scope)),
    places: [...places.values()],
    expected: user.assignments.filter((assignment) => manages(assignment) && touched(assignment.scope)).map((assignment) => ({ id: assignment.id, expiresAt: assignment.expiresAt })),
  };
}

/**
 * The body of a change to when one role ends (`assignmentsChanged`): every
 * role the reader manages in that role's place, as it stands, with the new
 * end on the changed one. Null when the body would not carry the changed
 * role (the reader does not manage it, it is gone, or the end has passed),
 * since sending it would remove that role instead.
 */
export function assignmentsWithEnd(user: Pick<UserView, 'assignments'>, assignmentId: string, expiresAt: string | null, manages: (assignment: RoleAssignmentView) => boolean, now: number): RoleAssignmentsBody | null {
  const assignment = user.assignments.find((candidate) => candidate.id === assignmentId);
  if (assignment === undefined || (expiresAt !== null && Date.parse(expiresAt) <= now)) return null;
  return assignmentsChanged(user, new Map([[assignmentId, assignmentBody(assignment, expiresAt)]]), [], manages, now);
}

/**
 * The roles a change also clears: those the reader manages in the places it
 * names that have ended and its body leaves out, unless the body names the
 * same role at the same place (an identity provider's, sent as it stands),
 * since the route keeps every role the body names by what it is and where.
 * None without a body.
 */
export function endedRolesCleared(user: Pick<UserView, 'assignments'>, body: RoleAssignmentsBody | null, manages: (assignment: RoleAssignmentView) => boolean, now: number): readonly RoleAssignmentView[] {
  if (body === null) return [];
  const named = new Set(body.assignments.map(roleSlot));
  const placed = (assignment: RoleAssignmentView) => body.places === undefined || body.places.some((place) => (place['workspaceId'] ?? '') === (assignment.scope['workspaceId'] ?? ''));
  return user.assignments.filter((assignment) => assignment.source !== 'idp' && manages(assignment) && !live(assignment, now) && placed(assignment) && !named.has(roleSlot(assignment)));
}

/** "Saving also clears their roles that have already ended: Viewer of Sandbox (ended 2026-10-03)." Null when it clears none. */
export function endedRolesNotice(roles: readonly RoleAssignmentView[], names: ReadonlyMap<string, string>, doing = 'Saving'): string | null {
  if (roles.length === 0) return null;
  const label = (assignment: RoleAssignmentView) => {
    const role = workspaceRoleOf(assignment.role);
    const workspaceId = assignment.scope['workspaceId'];
    const what = role === null || workspaceId === undefined ? `Org ${assignment.role.replace(/_/g, ' ')}` : `${capital(role)} of ${names.get(workspaceId) ?? 'a workspace'}`;
    return `${what} (ended ${(assignment.expiresAt ?? '').slice(0, 10)})`;
  };
  return `${doing} also clears their roles that have already ended: ${roles.map(label).join(', ')}.`;
}

export const ACCESS_END_STALE = 'Their access here changed since this page was read. Close this and look again.';

/**
 * A change to when one role ends, planned on the person as just read: the
 * route has no revision to refuse a stale body with, so a role that went,
 * stopped being the reader's to change, or got another end since the dialog
 * opened is refused here, and so is a body that would not carry it.
 */
export function accessEndPlan(
  fresh: Pick<UserView, 'assignments'>,
  assignmentId: string,
  before: string | null,
  expiresAt: string | null,
  manages: (assignment: RoleAssignmentView) => boolean,
  now: number,
): { readonly body: RoleAssignmentsBody } | { readonly problem: string } {
  const assignment = fresh.assignments.find((candidate) => candidate.id === assignmentId);
  if (assignment === undefined || !assignment.changeable || assignment.expiresAt !== before) return { problem: ACCESS_END_STALE };
  const body = assignmentsWithEnd(fresh, assignmentId, expiresAt, manages, now);
  return body === null ? { problem: ACCESS_END_STALE } : { body };
}

/**
 * The request a change to when one role ends sends, as Copy as curl shows it,
 * or null with no body to send (`assignmentsWithEnd`). The gateway takes it
 * only from a session when the person or the body holds administrative
 * authority, which a reader that does not see every role (`seesEveryRole`,
 * install-wide `users.read`) cannot rule out, so its copy errs toward a
 * session.
 */
export function accessEndRequest(
  user: Pick<UserView, 'id' | 'assignments'>,
  assignmentId: string,
  expiresAt: string | null,
  options: { readonly manages: (assignment: RoleAssignmentView) => boolean; readonly seesEveryRole: boolean; readonly now: number },
): RequestSpec | null {
  const body = assignmentsWithEnd(user, assignmentId, expiresAt, options.manages, options.now);
  if (body === null) return null;
  return sessionOnly(controlRequests.setAssignments(user.id, body), !options.seesEveryRole || assignmentsAdminGrade([...user.assignments, ...body.assignments]));
}

/** "Admin of Support · Developer of Search", or a count when the names are not known. */
export function workspaceRolesText(user: Pick<UserView, 'assignments'>, names: ReadonlyMap<string, string>, now: number): string {
  const parts = user.assignments
    .filter((assignment) => assignment.scope['workspaceId'] !== undefined && workspaceRoleOf(assignment.role) !== null && live(assignment, now))
    .map((assignment) => `${capital(workspaceRoleOf(assignment.role)!)} of ${names.get(assignment.scope['workspaceId']!) ?? 'a workspace'}`);
  return [...new Set(parts)].join(' · ');
}

/** Which of a workspace's bindings give a member their role: the groups named on their chip. */
export function bindingGroupsFor(bindings: readonly IdpBindingView[] | null, providerId: string | null, role: WorkspaceRole): readonly string[] {
  return (bindings ?? []).filter((binding) => binding.role === role && (providerId === null || binding.providerId === providerId)).map((binding) => binding.group);
}

/** A binding to a provider the providers file dropped, or any while single sign-on is off: its group brings nobody in. */
export function bindingSignsInNobody(binding: Pick<IdpBindingView, 'providerId'>, providerIds: readonly string[]): boolean {
  return !providerIds.includes(binding.providerId);
}

// ── Pause ────────────────────────────────────────────────────────────────────

/** "Pause Acme? Its 3 keys stop working right away. …" from the pause review. */
export function pauseQuestion(name: string, review: AccessReviewView | null, viewers: readonly string[]): { readonly title: string; readonly body: string } {
  const count = review?.keysSuspended.length ?? 0;
  const keys = count === 0 ? 'No key uses it right now' : `Its ${count} key${count === 1 ? '' : 's'} stop${count === 1 ? 's' : ''} working right away`;
  const watchers = viewers.length === 0 ? '' : ` ${viewers.join(', ')} (Viewer${viewers.length === 1 ? '' : 's'}) can still sign in and see ${name} is paused.`;
  return { title: `Pause ${name}?`, body: `${keys}. Running requests finish. Nothing is deleted — resume any time.${watchers}` };
}

/** "Paused 2 Oct · 'security review'". */
export function pausedBanner(workspace: Pick<WorkspaceView, 'status' | 'statusChangedAt' | 'statusReason'>): string | null {
  if (workspace.status !== 'paused') return null;
  const when = dayText(workspace.statusChangedAt);
  return `Paused${when === '' ? '' : ` ${when}`}${workspace.statusReason === null ? '' : ` · '${workspace.statusReason}'`}`;
}

// ── Policy file ──────────────────────────────────────────────────────────────

export interface PolicyPlanView {
  readonly changes: readonly ReviewChange[];
  readonly summary: { readonly create: number; readonly change: number; readonly remove: number };
  readonly review: AccessReviewView;
}

export function parsePolicyPlan(json: unknown): PolicyPlanView {
  const raw = expectObject(json, 'policy plan');
  const summary = obj(raw['summary']);
  const review = parseAccessReview(raw['review']);
  return { changes: review.changes, summary: { create: num(summary['create']), change: num(summary['change']), remove: num(summary['remove']) }, review };
}

/** "Plan: 1 to create, 3 to change, 0 to archive". */
export function planSummaryText(summary: PolicyPlanView['summary']): string {
  return `Plan: ${summary.create} to create, ${summary.change} to change, ${summary.remove} to archive`;
}

export function applyLabel(summary: PolicyPlanView['summary']): string {
  const total = summary.create + summary.change + summary.remove;
  return total === 0 ? 'Nothing to apply' : `Apply ${total} change${total === 1 ? '' : 's'}`;
}

export interface OrgPolicyView {
  readonly policy: PolicyLayerView;
  readonly budget: BudgetCapView | null;
  readonly keyBudgetDefault: BudgetCapView | null;
  readonly lockIdpBindings: boolean;
  readonly policyRevision: number;
}

export function parseOrgPolicy(json: unknown): OrgPolicyView {
  const raw = obj(obj(json)['object'] === 'org_policy' ? json : obj(json)['policy']);
  return {
    policy: parsePolicyLayerView(raw['policy']),
    budget: parseCap(raw['budget']),
    keyBudgetDefault: parseCap(raw['keyBudgetDefault']),
    lockIdpBindings: flagOf(raw['lockIdpBindings']),
    policyRevision: num(raw['policyRevision']),
  };
}

// ── Model availability ───────────────────────────────────────────────────────

/**
 * Why a workspace's keys can or cannot call a model, in the gateway's order:
 * the first that holds. `workspace_paused`: the workspace is paused, so its
 * keys are suspended until it is resumed, whatever else is true.
 */
export type ModelAvailabilityStatus = 'workspace_paused' | 'needs_provider_key' | 'provider_off' | 'restricted' | 'not_listed' | 'available';

const AVAILABILITY_STATUSES: readonly ModelAvailabilityStatus[] = ['workspace_paused', 'needs_provider_key', 'provider_off', 'restricted', 'not_listed', 'available'];

export interface ModelAvailabilityView {
  readonly id: string;
  readonly kind: string;
  /** The providers its deployments call; a router's are its candidates', a custom model's `CUSTOM_ENDPOINTS_PROVIDER` or the provider whose API it calls. */
  readonly providers: readonly string[];
  readonly status: ModelAvailabilityStatus;
  /** Whether the organisation restricts it to other workspaces, even when its status gives a more fundamental reason first. */
  readonly restricted: boolean;
  /** Its providers turned off in the workspace. */
  readonly providersOff: readonly string[];
  /** While it is `available` there, what it costs on each deployment the workspace's keys can reach; absent otherwise. */
  readonly prices?: readonly ModelPriceView[];
}

/** The provider the gateway counts every custom model under that calls no reviewed provider's API: Custom endpoints. */
export const CUSTOM_ENDPOINTS_PROVIDER = 'operator';

/** What a call to a model costs on one deployment a workspace's keys can reach. */
export interface ModelPriceView {
  readonly provider: string;
  /** The upstream model, as spend reports bill it. */
  readonly model: string;
  /** Per million tokens; null when the gateway has no price for it. */
  readonly price: PriceRatesView | null;
  readonly free: boolean;
}

function parseModelPrices(value: unknown, what: string): { readonly prices?: readonly ModelPriceView[] } {
  if (value === undefined) return {};
  return {
    prices: objectList(value, what).map((entry) => {
      const price = entry['price'] === null ? null : parsePriceRates(entry['price']);
      if (typeof entry['provider'] !== 'string' || typeof entry['model'] !== 'string' || (price === null && entry['price'] !== null)) throw new UserManagementShapeError(what);
      return { provider: entry['provider'], model: entry['model'], price, free: flag(entry['free'], what) };
    }),
  };
}

/** The lowest and highest of some prices per million tokens, or the one price when they agree. */
function priceRange(values: readonly string[]): string {
  const sorted = [...values].sort((left, right) => Number(left) - Number(right));
  const low = formatUsd(sorted[0]);
  const high = formatUsd(sorted[sorted.length - 1]);
  return low === high ? low : `${low}–${high}`;
}

/**
 * A model's price per million tokens in and out, as the Models page shows it
 * for a workspace: one price, or the range across the deployments its keys
 * can reach; Free when every one is; null with none to show.
 */
export function modelPriceText(prices: readonly ModelPriceView[] | undefined): string | null {
  if (prices === undefined || prices.length === 0) return null;
  if (prices.every((entry) => entry.free)) return 'Free';
  const priced = prices.flatMap((entry) => (entry.price === null ? [] : [entry.price]));
  if (priced.length === 0) return 'No price';
  return `${priceRange(priced.map((rates) => rates.input))} in · ${priceRange(priced.map((rates) => rates.output))} out`;
}

/** One deployment's price per million tokens, as a model's details list it. */
export function modelPriceLine(entry: ModelPriceView): string {
  if (entry.free) return 'Free';
  if (entry.price === null) return 'No price';
  const cached = entry.price.cachedInput === undefined ? '' : ` · ${formatUsd(entry.price.cachedInput)} cached in`;
  return `${formatUsd(entry.price.input)} in · ${formatUsd(entry.price.output)} out${cached} per 1M tokens`;
}

/** Whether a workspace's keys can reach a provider: turned off there (whatever its credentials), or else connected when one of its deployments is ready. */
export type ProviderAvailabilityStatus = 'connected' | 'not_configured' | 'off';

const PROVIDER_STATUSES: readonly ProviderAvailabilityStatus[] = ['connected', 'not_configured', 'off'];

export interface ProviderAvailabilityView {
  readonly id: string;
  readonly displayName: string;
  readonly status: ProviderAvailabilityStatus;
  /** How many of the models a key may name it serves, callable there or not. */
  readonly models: number;
  /** How many of those the workspace's keys can call through it now: none while it is off there, not configured, or the workspace is paused. */
  readonly callableModels: number;
}

/** `GET /workspaces/:id/availability`. */
export interface WorkspaceAvailabilityView {
  readonly workspaceId: string;
  /** A paused workspace's models all read `workspace_paused`; an archived one's keep their statuses, and its page says it is archived. */
  readonly workspaceStatus: 'active' | 'paused' | 'archived';
  /** Every model the organisation connects, or only the ones listed (`listed`), set by `source`. */
  readonly modelAccess: { readonly mode: 'all' | 'listed'; readonly listed: readonly string[] | null; readonly source: PolicySource | null };
  /** Every enabled, listed model a key may name, served now or not. */
  readonly models: readonly ModelAvailabilityView[];
  /** Every provider the gateway routes to, and any turned off somewhere. */
  readonly providers: readonly ProviderAvailabilityView[];
}

/** One of `allowed`, or the reply is refused: a status the dashboard does not know must not read as another. */
function known<T extends string>(value: unknown, allowed: readonly T[], what: string): T {
  if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) return value as T;
  throw new UserManagementShapeError(what);
}

function stringList(value: unknown, what: string): readonly string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) throw new UserManagementShapeError(what);
  return value;
}

function objectList(value: unknown, what: string): readonly Readonly<Record<string, unknown>>[] {
  if (!Array.isArray(value) || !value.every(isObject)) throw new UserManagementShapeError(what);
  return value;
}

/** Refused, rather than read as the least it could mean, when a status, list or count is not one the gateway sends. */
function flag(value: unknown, what: string): boolean {
  if (typeof value !== 'boolean') throw new UserManagementShapeError(what);
  return value;
}

export function parseWorkspaceAvailability(json: unknown): WorkspaceAvailabilityView {
  const what = 'workspace availability';
  const reply = expectObject(json, what);
  const access = obj(reply['modelAccess']);
  const mode = known(access['mode'], ['all', 'listed'] as const, what);
  const source = access['source'];
  return {
    workspaceId: str(reply['workspaceId']),
    workspaceStatus: known(reply['workspaceStatus'], ['active', 'paused', 'archived'] as const, what),
    modelAccess: {
      mode,
      listed: mode === 'listed' ? stringList(access['listed'], what) : null,
      source: source === 'org' || source === 'guardrail' || source === 'rules' ? source : null,
    },
    models: objectList(reply['models'], what).map((model) => ({
      id: str(model['id']),
      kind: str(model['kind']),
      providers: stringList(model['providers'], what),
      status: known(model['status'], AVAILABILITY_STATUSES, what),
      restricted: flag(model['restricted'], what),
      providersOff: stringList(model['providersOff'], what),
      ...parseModelPrices(model['prices'], what),
    })),
    providers: objectList(reply['providers'], what).map((provider) => {
      const models = provider['models'];
      const callableModels = provider['callableModels'];
      if (typeof provider['id'] !== 'string' || !isCount(models) || !isCount(callableModels)) throw new UserManagementShapeError(what);
      return { id: provider['id'], displayName: str(provider['displayName'], provider['id']), status: known(provider['status'], PROVIDER_STATUSES, what), models, callableModels };
    }),
  };
}

/** A workspace that may use a restricted model or provider, as the access lists name it. */
export interface AccessWorkspaceView {
  readonly id: string;
  readonly name: string | null;
}

function accessWorkspaces(value: unknown): readonly AccessWorkspaceView[] {
  return list(value).map(obj).map((workspace) => ({ id: str(workspace['id']), name: strOrNull(workspace['name']) }));
}

/** One restricted model, as `GET /policy/model-access` names it: the workspaces that may call it. */
export interface ModelAccessView {
  readonly modelId: string;
  readonly workspaces: readonly AccessWorkspaceView[];
}

export function parseModelAccess(json: unknown): readonly ModelAccessView[] {
  return list(expectObject(json, 'model access')['data']).map(obj).map((entry) => ({ modelId: str(entry['modelId']), workspaces: accessWorkspaces(entry['workspaces']) }));
}

/** One restricted provider, as `GET /policy/provider-access` names it: the workspaces where it stays on. */
export interface ProviderAccessView {
  readonly providerId: string;
  readonly workspaces: readonly AccessWorkspaceView[];
}

export function parseProviderAccess(json: unknown): readonly ProviderAccessView[] {
  return list(expectObject(json, 'provider access')['data']).map(obj).map((entry) => ({ providerId: str(entry['providerId']), workspaces: accessWorkspaces(entry['workspaces']) }));
}

const counted = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/** One reason models are kept from a workspace: the words when it is the only one, and when it is one of several. */
interface HiddenReason {
  readonly alone: string;
  readonly among: string;
}

/**
 * How many connected models a workspace's keys cannot call, and the words
 * for why, as the Playground says it: restricted to other workspaces, not on
 * its list, or served only by providers turned off there.
 */
export function availabilitySummary(availability: WorkspaceAvailabilityView, place: string): {
  readonly hidden: number;
  readonly restricted: readonly string[];
  readonly providerOff: readonly string[];
  readonly text: string | null;
} {
  const restricted = availability.models.filter((model) => model.status === 'restricted').map((model) => model.id);
  if (availability.workspaceStatus === 'paused') {
    return { hidden: availability.models.length, restricted, providerOff: [], text: `${place} is paused: its keys are suspended until it is resumed, so they can call no model.` };
  }
  const off = availability.models.filter((model) => model.status === 'provider_off');
  const providerOff = off.map((model) => model.id);
  const unlisted = availability.models.filter((model) => model.status === 'not_listed').length;
  const hidden = restricted.length + providerOff.length + unlisted;
  if (hidden === 0) return { hidden, restricted, providerOff, text: null };
  const one = hidden === 1;
  const offWords = one && off[0]?.providersOff.length === 1 ? 'the provider that serves it is' : `the providers that serve ${one ? 'it' : 'them'} are`;
  const reasons: readonly HiddenReason[] = [
    ...(restricted.length === 0 ? [] : [{ alone: `the organization restricts ${one ? 'it' : 'them'} to other workspaces`, among: 'restricted to other workspaces' }]),
    ...(unlisted === 0 ? [] : [{ alone: 'it allows only the models it lists', among: 'not on its list' }]),
    ...(providerOff.length === 0 ? [] : [{ alone: `${offWords} turned off there`, among: 'served only by providers turned off there' }]),
  ];
  const why = reasons.length === 1 ? reasons[0]!.alone : `${reasons.slice(0, -1).map((reason) => reason.among).join(', ')}, or ${reasons[reasons.length - 1]!.among}`;
  return { hidden, restricted, providerOff, text: `${one ? '1 connected model is' : `${hidden} connected models are`} not available in ${place}: ${why}.` };
}

/**
 * The providers turned off in a workspace, as its Settings names them, and
 * the models that go with them; null when none is.
 */
export function providersOffText(availability: WorkspaceAvailabilityView, place: string): string | null {
  const off = availability.providers.filter((provider) => provider.status === 'off').map((provider) => provider.displayName);
  if (off.length === 0) return null;
  const stranded = availability.models.filter((model) => model.status === 'provider_off').length;
  const affected = availability.models.filter((model) => model.providersOff.length > 0);
  // Rerouting is said only when every model an off provider serves still answers here.
  const effect = stranded > 0
    ? ` ${stranded === 1 ? '1 model is' : `${stranded} models are`} unavailable here, with no other provider to serve ${stranded === 1 ? 'it' : 'them'}.`
    : affected.length > 0 && affected.every((model) => model.status === 'available')
      ? ` Other providers serve ${off.length === 1 ? 'its' : 'their'} models here.`
      : '';
  return `${off.length === 1 ? 'Provider' : 'Providers'} turned off in ${place}: ${off.join(', ')}.${effect}`;
}

/** Who sets the list a workspace's keys are held to, as its Settings says it: "only the models listed by …". */
export function modelListSource(source: PolicySource | null, words: Pick<WorkspaceWords, 'limits'>, place: string): string {
  const solo = words.limits === 'limits';
  if (source === 'org') return solo ? 'the limits every key is held to' : "the organization's policy";
  if (source === 'guardrail') return solo ? `${place}'s limits` : `${place}'s guardrail`;
  if (source === 'rules') return solo ? `${place}'s own rules` : `${place}'s policies`;
  return `${place}'s ${words.limits}`;
}

/**
 * A model's or provider's workspace access in words: every workspace, or how
 * many of the workspaces in use (`listed`, the reader's list, which leaves
 * archived ones out) are on its list. An archived workspace stays on the
 * list, so a restored one has it again, but is neither counted nor named.
 * Null `listed` (the list not read) counts the list as it is.
 */
export function accessText(access: { readonly workspaces: readonly AccessWorkspaceView[] } | undefined, listed: readonly string[] | null): { readonly text: string; readonly detail: string | null } {
  if (access === undefined) return { text: 'All workspaces', detail: null };
  const open = listed === null ? access.workspaces : access.workspaces.filter((workspace) => listed.includes(workspace.id));
  if (open.length === 0) return { text: 'No workspace', detail: 'Turned off everywhere' };
  const names = open.map((workspace) => workspace.name ?? workspace.id);
  return { text: listed === null ? `${open.length} ${open.length === 1 ? 'workspace' : 'workspaces'}` : `${open.length} of ${listed.length} workspaces`, detail: names.join(', ') };
}

/** What a workspace access drawer changes: one model's workspaces, or one provider's. */
export interface AccessSubject {
  readonly kind: 'model' | 'provider';
  readonly id: string;
  /** What the page calls it: a model's id, a provider's display name. */
  readonly label: string;
}

/** A workspace access drawer's words for its subject: what it asks, and what turning it off in a workspace does there. */
export function accessSubjectWords(subject: AccessSubject): { readonly subtitle: string; readonly legend: string; readonly title: string; readonly notice: string } {
  const verb = subject.kind === 'model' ? 'call' : 'use';
  return {
    subtitle: `Which workspaces can ${verb} this ${subject.kind}.`,
    legend: `Workspaces that can ${verb} ${subject.label}`,
    title: `Workspace access for ${subject.label}`,
    notice: subject.kind === 'model'
      ? `A router (${ROUTER_PREFIX}…) chooses among its own candidates: restrict the router itself to keep it from a workspace.`
      : 'Routers and models more than one provider serves route around it in workspaces where it is off; a model only this provider serves becomes unavailable there. A conversation already continuing on it there stops.',
  };
}

/** The change a workspace access drawer makes to its subject: a dry run (`dryRun`) for its review, then applied. */
export function putAccessRequest(subject: Pick<AccessSubject, 'kind' | 'id'>, workspaces: readonly string[] | 'all', review: ReviewedBody = {}, dryRun = false): RequestSpec {
  return subject.kind === 'model'
    ? workspacesRequests.putModelAccess(subject.id, workspaces, review, dryRun)
    : workspacesRequests.putProviderAccess(subject.id, workspaces, review, dryRun);
}

/**
 * A workspace's model access as the Workspaces table shows it: Every model,
 * All but N (restricted to other workspaces) or Only listed (N), and the
 * providers turned off there; `detail` says it in full. `sort` puts the
 * least restrictive first: every model, then fewer models kept away, then
 * longer lists, providers off breaking ties.
 */
export function workspaceModelAccessCell(access: WorkspaceModelAccessSummary): { readonly text: string; readonly detail: string | null; readonly sort: number } {
  const listed = access.mode === 'listed' ? access.listed ?? 0 : null;
  const head = listed !== null ? `Only listed (${listed})` : access.restricted > 0 ? `All but ${access.restricted}` : 'Every model';
  const detail = [
    ...(listed === null ? [] : [`Its list names ${counted(listed, 'model', 'models')}; new models stay off until they are listed.`]),
    ...(access.restricted === 0 ? [] : [`${counted(access.restricted, 'model', 'models')} restricted to other workspaces.`]),
    ...(access.providersOff === 0 ? [] : [`${counted(access.providersOff, 'provider', 'providers')} turned off in this workspace.`]),
  ];
  const cap = (count: number) => Math.min(count, 999_999);
  const tier = listed !== null ? 2e9 + (1e6 - cap(listed)) * 1e3 : access.restricted > 0 ? 1e9 + cap(access.restricted) * 1e3 : 0;
  return {
    text: access.providersOff === 0 ? head : `${head} · ${counted(access.providersOff, 'provider', 'providers')} off`,
    detail: detail.length === 0 ? null : detail.join(' '),
    sort: tier + Math.min(access.providersOff, 999),
  };
}

// ── Request builders ─────────────────────────────────────────────────────────

const ws = (workspaceId: string): string => `${V1}/workspaces/${segment(workspaceId)}`;
const dry = (dryRun: boolean): string => (dryRun ? '?dryRun=true' : '');

export interface ReviewedBody {
  readonly acknowledge?: string;
  readonly remediation?: { readonly clampExpiryDays: number };
}

function reviewed(body: Fields, review: ReviewedBody): Fields {
  return { ...body, ...(review.acknowledge === undefined ? {} : { acknowledge: review.acknowledge }), ...(review.remediation === undefined ? {} : { remediation: review.remediation }) };
}

export interface KeyListQuery {
  readonly type: 'inference' | 'management';
  readonly workspaceId?: string;
  readonly status?: string;
  /** `self` for the reader's own. */
  readonly owner?: string;
  /** A person's id: whose session the key's secret was shown to. */
  readonly heldBy?: string;
  readonly q?: string;
  /** A window such as `30d`: keys never used, or not since. */
  readonly idle?: string;
  /** A window such as `7d`: live keys that expire within it. */
  readonly expiring?: string;
  /** API keys that outlive their workspace's longest key life. */
  readonly outsideLimits?: boolean;
  readonly cursor?: string;
  readonly limit?: number;
}

export const workspacesRequests = {
  list: (status?: 'active' | 'paused' | 'archived' | 'all'): RequestSpec => get(`${V1}/workspaces${queryString({ status })}`),
  get: (workspaceId: string): RequestSpec => get(ws(workspaceId)),
  create: (body: Fields): RequestSpec => send('POST', `${V1}/workspaces`, body),
  update: (workspaceId: string, patch: Fields): RequestSpec => send('PATCH', ws(workspaceId), patch),
  guardrail: (workspaceId: string, body: Fields, review: ReviewedBody = {}, dryRun = false): RequestSpec => send('PUT', `${ws(workspaceId)}/guardrail${dry(dryRun)}`, reviewed(body, review)),
  rules: (workspaceId: string, body: Fields, review: ReviewedBody = {}, dryRun = false): RequestSpec => send('PUT', `${ws(workspaceId)}/rules${dry(dryRun)}`, reviewed(body, review)),
  pause: (workspaceId: string, reason: string | null, review: ReviewedBody = {}, dryRun = false): RequestSpec =>
    send('POST', `${ws(workspaceId)}/pause${dry(dryRun)}`, reviewed(reason === null || reason.trim() === '' ? {} : { reason: reason.trim() }, review)),
  resume: (workspaceId: string): RequestSpec => send('POST', `${ws(workspaceId)}/resume`, {}),
  archive: (workspaceId: string, review: ReviewedBody = {}, dryRun = false): RequestSpec => send('POST', `${ws(workspaceId)}/archive${dry(dryRun)}`, reviewed({}, review)),
  restore: (workspaceId: string): RequestSpec => send('POST', `${ws(workspaceId)}/restore`, {}),
  idpBindings: (workspaceId: string, bindings: readonly IdpBindingView[], review: ReviewedBody = {}, dryRun = false): RequestSpec =>
    sessionOnly(send('PUT', `${ws(workspaceId)}/idp-bindings${dry(dryRun)}`, reviewed({ bindings: bindings.map((binding) => ({ providerId: binding.providerId, group: binding.group, role: binding.role, ...(binding.budget === undefined ? {} : { budget: binding.budget }) })) }, review))),
  keyPreview: (workspaceId: string, body: Fields): RequestSpec => send('POST', `${ws(workspaceId)}/key-preview`, body),
  provenance: (workspaceId: string, keyId: string): RequestSpec => get(`${ws(workspaceId)}/keys/${segment(keyId)}/provenance`),
  spendReport: (query: { readonly period?: string; readonly groupBy?: SpendGroup; readonly keyId?: string | null; readonly format?: 'json' | 'csv' }, workspaceId?: string): RequestSpec =>
    get(`${workspaceId === undefined ? `${V1}/workspaces/spend-report` : `${ws(workspaceId)}/spend-report`}${queryString({ period: query.period, groupBy: query.groupBy, keyId: query.keyId ?? undefined, format: query.format })}`),
  policy: (): RequestSpec => get(`${V1}/policy`),
  /** What a workspace's keys can call: every model the gateway serves, and why each is or is not available there. */
  availability: (workspaceId: string): RequestSpec => get(`${ws(workspaceId)}/availability`),
  /** Every restricted model and the workspaces that may call it. */
  modelAccess: (): RequestSpec => get(`${V1}/policy/model-access`),
  /** Restrict a model to some workspaces (none, for none of them), or let every workspace call it again (`all`). */
  putModelAccess: (modelId: string, workspaces: readonly string[] | 'all', review: ReviewedBody = {}, dryRun = false): RequestSpec =>
    send('PUT', `${V1}/policy/model-access${dry(dryRun)}`, reviewed({ modelId, workspaces: workspaces === 'all' ? 'all' : [...workspaces] }, review)),
  /** Every provider turned off in some workspaces and the workspaces where it stays on. */
  providerAccess: (): RequestSpec => get(`${V1}/policy/provider-access`),
  /** Keep a provider on in some workspaces only (none, for none of them), or on in every workspace again (`all`). */
  putProviderAccess: (providerId: string, workspaces: readonly string[] | 'all', review: ReviewedBody = {}, dryRun = false): RequestSpec =>
    send('PUT', `${V1}/policy/provider-access${dry(dryRun)}`, reviewed({ providerId, workspaces: workspaces === 'all' ? 'all' : [...workspaces] }, review)),
  putPolicy: (body: Fields, review: ReviewedBody = {}, dryRun = false): RequestSpec => send('PUT', `${V1}/policy${dry(dryRun)}`, reviewed(body, review)),
  exportPolicy: (format: 'yaml' | 'json' = 'yaml'): RequestSpec => get(`${V1}/policy/export${queryString({ format })}`),
  planPolicy: (document: string): RequestSpec => sessionOnly(send('POST', `${V1}/policy/plan`, { document })),
  applyPolicy: (document: string, acknowledge: string): RequestSpec => sessionOnly(send('POST', `${V1}/policy/apply`, { document, acknowledge })),
  templates: (): RequestSpec => get(`${V1}/templates`),
  keys: (query: KeyListQuery): RequestSpec =>
    get(`${V1}/${query.type === 'inference' ? 'inference-keys' : 'management-keys'}${queryString({
      workspaceId: query.workspaceId,
      status: query.status,
      owner: query.owner,
      heldBy: query.heldBy,
      q: query.q,
      idle: query.idle,
      expiring: query.expiring,
      outsideLimits: query.outsideLimits === true ? 'true' : undefined,
      cursor: query.cursor,
      limit: query.limit === undefined ? undefined : String(query.limit),
    })}`),
  /** The reader's own key is minted only by them: in their session, or with their own access token. */
  mintKey: (form: WorkspaceKeyForm): RequestSpec => send('POST', `${V1}/inference-keys`, workspaceKeyBody(form)),
  /** The first key a new workspace's reply describes, sent as it is. */
  mintFirstKey: (first: FirstKeyRequest): RequestSpec => send('POST', first.path, first.body),
  /** An admin key a workspace owns: scoped to it alone, and working while whoever holds its secret still holds what it can do. */
  mintAdminKey: (workspaceId: string, form: { readonly name: string; readonly preset: string; readonly expiry: ExpiryChoice }): RequestSpec =>
    send('POST', `${V1}/management-keys`, { name: form.name.trim(), preset: form.preset, scope: { workspaceIds: [workspaceId] }, owner: { kind: 'service', workspaceId }, ...form.expiry }),
} as const;

/** The admin-key presets a workspace may own (the server's `WORKSPACE_PRESETS`). */
export const WORKSPACE_ADMIN_PRESETS: readonly { readonly id: string; readonly label: string; readonly description: string }[] = [
  { id: 'workspace-key-manager', label: 'Key manager', description: 'Creates, rotates and revokes keys here; reads their spend and budgets.' },
  { id: 'workspace-admin', label: 'Workspace admin', description: 'Keys, admin keys and local rules here.' },
  { id: 'workspace-viewer', label: 'Viewer', description: 'Reads this workspace, its keys, spend and budgets.' },
];

/**
 * What the Automation tab's admin-key drawer sends: nothing until it has a
 * name and an expiry the picker accepts (null while a Custom date is not a
 * valid one), so Create waits for both rather than sending a default.
 */
export function workspaceAdminKeyRequest(workspaceId: string, form: { readonly name: string; readonly preset: string; readonly expiry: ExpiryChoice | null }): RequestSpec | null {
  if (form.name.trim() === '' || form.expiry === null) return null;
  return workspacesRequests.mintAdminKey(workspaceId, { name: form.name, preset: form.preset, expiry: form.expiry });
}

/** "This key manages keys in Support only. Anything outside Support is not found. Expires 31 Dec." */
export function adminKeyScopeSentence(workspaceName: string, preset: string, expiresAt: string | null): string {
  const what = preset === 'workspace-viewer' ? 'reads' : preset === 'workspace-admin' ? 'runs keys and automation in' : 'manages keys in';
  const expires = dayText(expiresAt);
  return `This key ${what} ${workspaceName} only. Anything outside ${workspaceName} answers "not found".${expires === '' ? '' : ` Expires ${expires}.`}`;
}

// ── The workspace selector ───────────────────────────────────────────────────

/** The selector's choice of every workspace at once: the organisation's totals. */
export const ALL_WORKSPACES = 'all';

/**
 * Whether the reader may choose All workspaces, and sees the Organization's
 * pages that manage workspaces: an org Owner or Admin, or the master key.
 * `workspaces.manage` is held install-wide only, so holding it anywhere is
 * holding it over the organisation.
 */
export function orgAdminOf(principal: PrincipalKind, can: (permission: string) => boolean): boolean {
  return principal === 'master' || can('workspaces.manage');
}

/**
 * Which workspace the pages show: the one the reader is locked to; else the
 * one the address names (All workspaces only for an org administrator), so a
 * link or a reload opens where it was; else the one remembered, while the
 * reader still sees it (All workspaces while they may still choose it); else
 * the Default workspace; else the first they see.
 * A workspace the address names opens whether or not the list has it: an
 * archived one is read by its own detail endpoint, and one that read refuses
 * says so under its own id. Null until there is a workspace to choose.
 */
export function resolveScope(options: { readonly query: string; readonly remembered: string | null; readonly listed: readonly string[]; readonly orgAdmin: boolean; readonly locked: string | null }): string | null {
  const { query, remembered, listed, orgAdmin, locked } = options;
  if (locked !== null) return locked;
  if (query === ALL_WORKSPACES ? orgAdmin : query !== '') return query;
  if (remembered === ALL_WORKSPACES ? orgAdmin : remembered !== null && listed.includes(remembered)) return remembered;
  if (listed.includes(DEFAULT_WORKSPACE_ID)) return DEFAULT_WORKSPACE_ID;
  return listed[0] ?? (orgAdmin ? ALL_WORKSPACES : null);
}

/** One choice in the workspace selector: a workspace, or All workspaces. */
export interface ScopeOption {
  readonly id: string;
  readonly name: string;
  /** Its colour class (`workspaceSwatch`), or `all` for every workspace. */
  readonly swatch: number | 'all';
  readonly initial: string;
  /** "Paused", "Archived": said beside the name. */
  readonly note?: string;
  /** What the row's tooltip says after the name. */
  readonly hint?: string;
}

/** The selector offers a search once the reader has more workspaces than this to choose from. */
export const SCOPE_SEARCH_ABOVE = 8;

/** Whether the selector's menu carries a search: more workspaces than fit its list unsearched (All workspaces is not counted). */
export function scopeSearchable(options: readonly ScopeOption[]): boolean {
  return options.filter((option) => option.swatch !== 'all').length > SCOPE_SEARCH_ABOVE;
}

/** The workspaces whose name holds what the reader typed, in the menu's order, ignoring case and the space around it; All workspaces is left out. */
export function filterScopeOptions(options: readonly ScopeOption[], query: string): readonly ScopeOption[] {
  const needle = query.trim().toLocaleLowerCase();
  return options.filter((option) => option.swatch !== 'all' && option.name.toLocaleLowerCase().includes(needle));
}

/** A workspace as the selector names it: from the list, or its own detail read. */
export type ScopeWorkspace = Pick<WorkspaceView, 'id' | 'name'> & { readonly status?: WorkspaceStatus };

/**
 * The selector's choices, and the one shown chosen: All workspaces first, for
 * an org administrator only, then the workspaces the reader sees, a paused or
 * archived one saying so. One the address names that the list leaves out (an
 * archived one, or one out of reach) is offered as the chosen one, so the
 * selector never names another workspace than the page.
 */
export function scopeOptions(scope: {
  readonly selected: typeof ALL_WORKSPACES | ScopeWorkspace;
  readonly workspaces: readonly ScopeWorkspace[];
  readonly orgAdmin: boolean;
  readonly flags: Pick<WorkspaceFlags, 'defaultName'>;
}): { readonly current: ScopeOption; readonly options: readonly ScopeOption[] } {
  const option = (workspace: ScopeWorkspace): ScopeOption => {
    const name = workspace.id === DEFAULT_WORKSPACE_ID ? workspace.name || scope.flags.defaultName : workspace.name;
    const note = workspace.status === 'paused' ? 'Paused' : workspace.status === 'archived' ? 'Archived' : undefined;
    return { id: workspace.id, name, swatch: workspaceSwatch(workspace.id), initial: workspaceInitial(name), ...(note === undefined ? {} : { note }) };
  };
  const all: ScopeOption = { id: ALL_WORKSPACES, name: 'All workspaces', swatch: 'all', initial: '∗', hint: 'Totals across every workspace' };
  const listed = scope.workspaces.map(option);
  const everyone = scope.orgAdmin ? [all] : [];
  const { selected } = scope;
  if (selected === ALL_WORKSPACES) return { current: all, options: [...everyone, ...listed] };
  const shown = listed.find((candidate) => candidate.id === selected.id);
  if (shown !== undefined) return { current: shown, options: [...everyone, ...listed] };
  const named = option(selected);
  return { current: named, options: [...everyone, named, ...listed] };
}

/**
 * What a page that follows the selector shows: nothing yet while the choice
 * or the chosen workspace is read; that the reader works in no workspace;
 * the gateway's reason when the workspace the address names is gone or out
 * of reach (the page then offers the Default workspace); or the page, for
 * every workspace or for one, with the banner a paused or archived one
 * carries above it.
 */
export type ScopeState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'none' }
  | { readonly kind: 'missing'; readonly error: string }
  | { readonly kind: 'all' }
  | { readonly kind: 'workspace'; readonly banner: ScopeBannerView | null };

/** What a paused or archived workspace's pages say above themselves; an archived one is restored from its Settings. */
export interface ScopeBannerView {
  readonly text: string;
  readonly archived: boolean;
}

/**
 * Whether the selector can choose yet: once the address, the principal and
 * the features are read, and the reader's workspaces are read or their read
 * failed. A reader who may read no workspace (an org Member with no
 * workspace role) has no list to wait for: they work in none.
 */
export function scopeSettled(read: { readonly address: boolean; readonly principal: boolean; readonly features: boolean; readonly readsWorkspaces: boolean; readonly list: boolean }): boolean {
  return read.address && read.principal && read.features && (read.list || !read.readsWorkspaces);
}

/** Where a page that follows the selector stands, from the selector's state. */
export function scopeState(scope: {
  /** The selector's choice, null until there is one. */
  readonly id: string | null;
  readonly all: boolean;
  /** Whether the selector could choose (`scopeSettled`): until then a missing choice is still to come. */
  readonly settled: boolean;
  /** The chosen workspace as its own detail read gave it, null until then. */
  readonly workspace: Pick<WorkspaceView, 'status' | 'statusChangedAt' | 'statusReason'> | null;
  readonly detailError: string;
  readonly name: string;
}): ScopeState {
  if (scope.id === null) return scope.settled ? { kind: 'none' } : { kind: 'loading' };
  if (scope.all) return { kind: 'all' };
  if (scope.workspace === null) return scope.detailError === '' ? { kind: 'loading' } : { kind: 'missing', error: scope.detailError };
  if (scope.workspace.status === 'archived') return { kind: 'workspace', banner: { text: `${scope.name} is archived. Restore it in Settings to use it again.`, archived: true } };
  const paused = pausedBanner(scope.workspace);
  return { kind: 'workspace', banner: paused === null ? null : { text: paused, archived: false } };
}

/** A budget's limit, as the Set budget drawer names one: "$10.00 a month", "$20.00 a lifetime", or a dash where the reader is shown no amount. */
export function budgetLimitText(budget: Pick<BudgetView, 'limit' | 'window'>): string {
  return budget.limit === null ? '—' : `${formatUsd(budget.limit.amount)} a ${budget.window === 'total' ? 'lifetime' : budget.window}`;
}

/** One row of All workspaces' budgets table: a workspace's budget in one window, or the workspace with none. */
export interface WorkspaceBudgetRow {
  readonly workspaceId: string;
  readonly budget: BudgetView | null;
}

/**
 * Every workspace the reader sees, in the list's order, each with its own
 * budgets a window at a time (a day first, a lifetime last), or one row
 * saying it has none. A budget of a workspace the list leaves out (an
 * archived one, whose keys are refused) is not shown.
 */
export function workspaceBudgetRows(workspaces: readonly Pick<WorkspaceView, 'id'>[], budgets: readonly BudgetView[]): readonly WorkspaceBudgetRow[] {
  return workspaces.flatMap((workspace): readonly WorkspaceBudgetRow[] => {
    const own = budgets.filter((budget) => budget.target.kind === 'workspace' && budget.target.id === workspace.id);
    const ordered = BUDGET_WINDOWS.flatMap((window) => own.filter((budget) => budget.window === window));
    return ordered.length === 0 ? [{ workspaceId: workspace.id, budget: null }] : ordered.map((budget) => ({ workspaceId: workspace.id, budget }));
  });
}

/**
 * The workspaces All workspaces' Create key asks between: the open ones,
 * where the reader mints the workspace's keys or, a person, keys of their
 * own. The create-key drawer then reads the one chosen and judges it again
 * (`mintsKeysIn`), so a workspace the reader lost their role in since is
 * refused there.
 */
export function mintableWorkspaces(workspaces: readonly Pick<WorkspaceView, 'id' | 'status'>[], me: Pick<MeView, 'kind' | 'id' | 'grants'> | null): readonly string[] {
  const self = me?.kind === 'user' ? me.id : null;
  const mints = (workspaceId: string) => meAllows(me, 'inference_keys.manage', { workspaceId, userId: null }) || (self !== null && meAllows(me, 'inference_keys.manage', { workspaceId, userId: self }));
  return workspaces.filter((workspace) => workspace.status === 'active' && mints(workspace.id)).map((workspace) => workspace.id);
}

/**
 * Whether a workspace's Settings shows its identity-provider groups, and its
 * Members view points there: once people sign in through a provider, or a
 * group is bound. A reader the gateway withholds the groups from is told
 * whom to ask instead (`idpBindingsWithheld`).
 */
export function showsIdpBindings(disclosure: Pick<WorkspaceDisclosure, 'sso'>, bindings: readonly IdpBindingView[] | null): boolean {
  return disclosure.sso || (bindings !== null && bindings.length > 0);
}

/**
 * What a workspace's Settings says in place of its identity-provider groups
 * to a reader the gateway withholds them from, or null for one it shows them
 * to. The gateway shows them only to whoever may change them: an org admin,
 * or the workspace's admin unless the organisation keeps the groups to
 * itself, which is who a workspace admin is then told to ask.
 */
export function idpBindingsWithheld(bindings: readonly IdpBindingView[] | null, locked: boolean, place: string): string | null {
  if (bindings !== null) return null;
  return locked ? 'The organisation binds groups to roles here. Ask an org Admin.' : `Groups in your identity provider can bring people into ${place} when they sign in. Ask an org Admin or a workspace admin which ones do.`;
}

/**
 * What the Model access card saves: the layer it sets (the organisation's
 * guardrail for the workspace, or the workspace's own rules) as it stands,
 * with its model list replaced, or without one for everything the layers
 * above allow. Its other limits go back unchanged, and no budget is sent, so
 * the gateway keeps them.
 */
export function layerModelsBody(layer: 'guardrail' | 'rules', current: PolicyLayerView, models: readonly string[] | null): Fields {
  return { [layer]: policyLayerBody({ ...policyLayerForm(current), models }) };
}

/**
 * The models the Model access card's list chooses from: the catalogue's, then
 * any the guardrail lists that the catalogue no longer has, so it can be
 * unticked.
 */
export function modelAccessChoices(catalogue: readonly string[], listed: readonly string[] | null): readonly string[] {
  return [...catalogue, ...(listed ?? []).filter((model) => !catalogue.includes(model))];
}

/** Why the Model access card's choice cannot be saved, or null: a list must name a model. `everything` is the card's other choice, in words. */
export function modelListProblem(models: readonly string[] | null, everything = 'everything the organization connects'): string | null {
  return models !== null && models.length === 0 ? `Choose at least one model, or allow ${everything}.` : null;
}

/** How many colours the selector gives workspaces; each is a class, as the page's policy refuses inline styles. */
export const WORKSPACE_SWATCHES = 8;

/** A workspace's colour in the selector and the sidebar: fixed by its id, so it never changes as others come and go. */
export function workspaceSwatch(workspaceId: string): number {
  let hash = 0;
  for (const char of workspaceId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return workspaceId === DEFAULT_WORKSPACE_ID ? 0 : 1 + (hash % (WORKSPACE_SWATCHES - 1));
}

/** The letter a workspace's swatch shows. */
export function workspaceInitial(name: string): string {
  return (name.trim().match(/[\p{L}\p{N}]/u)?.[0] ?? '?').toUpperCase();
}

// ── The user drawer's access editor ──────────────────────────────────────────

export interface AccessEntry {
  readonly workspaceId: string;
  readonly role: WorkspaceRole;
  readonly expiresAt: string | null;
  /** The assignment the entry started from, or null for one added in the editor. */
  readonly assignmentId: string | null;
}

/** A person's manual workspace roles, one per workspace, as the access editor starts. */
export function accessEntriesOf(user: Pick<UserView, 'assignments'>): readonly AccessEntry[] {
  const entries = new Map<string, AccessEntry>();
  for (const assignment of user.assignments) {
    const role = workspaceRoleOf(assignment.role);
    const workspaceId = assignment.scope['workspaceId'];
    if (assignment.source === 'idp' || role === null || workspaceId === undefined) continue;
    const held = entries.get(workspaceId);
    if (held === undefined || ROLE_RANK[role] > ROLE_RANK[held.role]) entries.set(workspaceId, { workspaceId, role, expiresAt: assignment.expiresAt, assignmentId: assignment.id });
  }
  return [...entries.values()];
}

/** What the access editor shows and edits: an org role, each workspace's role, and when the person was read. */
export interface AccessEdit {
  readonly startedAt: number;
  readonly orgRole: OrgRole | null;
  readonly entries: readonly AccessEntry[];
}

/** The access editor as it starts from a person read at `startedAt`. */
export function accessEditOf(user: Pick<UserView, 'assignments'>, startedAt: number): AccessEdit {
  return { startedAt, orgRole: accessOrgRoleOf(user, startedAt), entries: accessEntriesOf(user) };
}

/**
 * What the access editor shows once the person is read again: an org role, or
 * a role in a workspace, changed since `from` (what was last read or saved)
 * stays as edited, and everything else is as just read. A role edited in a
 * workspace the person has since been taken out of goes with it.
 */
export function keepAccessEdits(shown: AccessEdit, from: AccessEdit, read: AccessEdit): AccessEdit {
  const roleIn = (edit: AccessEdit, workspaceId: string) => edit.entries.find((entry) => entry.workspaceId === workspaceId)?.role;
  const edited = (workspaceId: string) => roleIn(shown, workspaceId) !== roleIn(from, workspaceId);
  const kept = read.entries.flatMap((entry) => {
    if (!edited(entry.workspaceId)) return [entry];
    const role = roleIn(shown, entry.workspaceId);
    return role === undefined ? [] : [{ ...entry, role }];
  });
  const added = shown.entries.filter(({ workspaceId }) => roleIn(from, workspaceId) === undefined && roleIn(read, workspaceId) === undefined);
  return { startedAt: read.startedAt, orgRole: shown.orgRole === from.orgRole ? read.orgRole : shown.orgRole, entries: [...kept, ...added] };
}

/** The access editor's Ends cell: "Never", the day a role ends, or "Ended 2026-10-03" for one that has. */
export function accessEndDay(expiresAt: string | null, now: number): string {
  if (expiresAt === null) return 'Never';
  const day = expiresAt.slice(0, 10);
  return Date.parse(expiresAt) > now ? day : `Ended ${day}`;
}

/**
 * The org role the access editor starts from: the highest running one a
 * person holds by hand. An identity provider's is listed beside it, the
 * provider's to change; one that has ended grants nothing, and saving clears
 * it.
 */
function accessOrgAssignmentOf(user: Pick<UserView, 'assignments'>, now: number): RoleAssignmentView | null {
  return highestOrgRole(user.assignments.filter((assignment) => assignment.source !== 'idp' && live(assignment, now)))?.assignment ?? null;
}

/** The org role the access editor starts from (`accessOrgAssignmentOf`). */
export function accessOrgRoleOf(user: Pick<UserView, 'assignments'>, now: number): OrgRole | null {
  const assignment = accessOrgAssignmentOf(user, now);
  return assignment === null ? null : ORG_ROLES.find((role) => role === assignment.role) ?? null;
}

/**
 * Whether the access editor offers another org role: there is none to start
 * from at `startedAt` (when it read the person), or the gateway says the
 * reader may change it (`changeable`, as for a workspace's row in
 * `accessEntryOffers`).
 */
export function accessOrgRoleOffered(user: Pick<UserView, 'assignments'>, startedAt: number): boolean {
  return accessOrgAssignmentOf(user, startedAt)?.changeable ?? true;
}

/**
 * What the access editor offers on a workspace's row: another role, and
 * taking it away. A row added in the editor offers both. One it started from
 * offers them where the gateway says the reader may change that role
 * (`changeable`), which it never does for one an identity provider also
 * grants in the same place: the route finds a role by what it is and where,
 * so the provider's grant would keep it. One that has ended offers no other
 * role, which would end with it: it is given a new end first.
 */
export function accessEntryOffers(user: Pick<UserView, 'assignments'>, entry: AccessEntry, now: number): { readonly role: boolean; readonly remove: boolean } {
  if (entry.assignmentId === null) return { role: true, remove: true };
  const changeable = user.assignments.find((assignment) => assignment.id === entry.assignmentId)?.changeable === true;
  return { role: changeable && (entry.expiresAt === null || Date.parse(entry.expiresAt) > now), remove: changeable };
}

/**
 * Whether a person's access editor is editable. It rewrites their org role
 * and every workspace's, which only an install-wide holder of `users.manage`
 * and `workspaces.manage` may, and keeps the rest as the reader is shown it,
 * so the reader must be shown every role (install-wide `users.read`): the
 * route replaces every role its caller manages, one it hides included.
 */
export function accessEditable(me: Pick<MeView, 'kind' | 'permissions' | 'installPermissions'> | null, user: Pick<UserView, 'status'>): boolean {
  return ['users.manage', 'workspaces.manage', 'users.read'].every((permission) => meHolds(me, permission, 'install')) && user.status !== 'deprovisioned';
}

/**
 * What the access editor saves (`assignmentsChanged`): its org role and each
 * workspace's role in place of the ones it started from (`accessOrgRoleOf`,
 * `accessEntriesOf`), each keeping its end, with any other role of theirs
 * there that ranks above it (`roleInPlaceOf`); for an org role or a
 * workspace taken away, none of the person's roles there given by hand; and
 * each workspace added. It names only the places those touch; in them,
 * everything else goes as it stands: a second role that ranks below, and an
 * identity provider's roles. Its org role is the one running at `startedAt`,
 * when the editor read the person, so one that has ended since is not taken
 * for a change. Its reader manages every role (`accessEditable`), so null
 * when the dashboard does not see it manage each one (`/me` not read).
 */
export function accessEditBody(
  user: Pick<UserView, 'assignments'>,
  orgRole: OrgRole | null,
  entries: readonly AccessEntry[],
  manages: (assignment: RoleAssignmentView) => boolean,
  now: number,
  startedAt: number,
): RoleAssignmentsBody | null {
  if (!user.assignments.every((assignment) => manages(assignment))) return null;
  const changes = new Map<string, AssignmentBody | null>();
  const added: AssignmentBody[] = [];
  const byHand = (workspaceId: string | undefined) => user.assignments.filter((assignment) => assignment.source !== 'idp' && assignment.scope['workspaceId'] === workspaceId);
  const org = accessOrgAssignmentOf(user, startedAt);
  if (orgRole === null) {
    // None takes away the org role it started from; one that has ended grants nothing, and is left be.
    if (org !== null) for (const assignment of byHand(undefined)) changes.set(assignment.id, null);
  } else if (org === null) added.push({ role: orgRole, expiresAt: null });
  else if (org.role !== orgRole) roleInPlaceOf(user, org, orgRole, now, changes);
  for (const start of accessEntriesOf(user)) {
    const entry = entries.find((candidate) => candidate.assignmentId === start.assignmentId);
    const assignment = user.assignments.find((candidate) => candidate.id === start.assignmentId)!;
    if (entry === undefined) for (const other of byHand(start.workspaceId)) changes.set(other.id, null);
    else if (entry.role !== start.role) roleInPlaceOf(user, assignment, WORKSPACE_ROLE_IDS[entry.role], now, changes);
  }
  for (const entry of entries) {
    if (entry.assignmentId === null) added.push({ role: WORKSPACE_ROLE_IDS[entry.role], scope: { workspaceId: entry.workspaceId }, expiresAt: entry.expiresAt });
  }
  return assignmentsChanged(user, changes, added, manages, now);
}

export const ACCESS_EDIT_STALE = 'Their access changed since this was read, so nothing was saved. Close this and look again.';

export const ACCESS_EDIT_PROVIDED = "This can't be saved: it takes away, or gives by hand, a role an identity provider also grants them in the same place, which the gateway can't tell apart from the provider's grant. Change it in the provider.";

export const ACCESS_EDIT_TOO_LARGE = `This is more than one save can carry: at most ${ROLE_ASSIGNMENTS_LIMIT} places (the organisation, and each workspace it changes), ${ROLE_ASSIGNMENTS_LIMIT} roles to keep there and ${ROLE_EXPECTED_LIMIT} they hold there now. Save part of it, then the rest.`;

/** Whether the route takes this body in one write (`ROLE_ASSIGNMENTS_LIMIT`, `ROLE_EXPECTED_LIMIT`). */
export function roleChangeFits(body: RoleAssignmentsBody): boolean {
  return body.assignments.length <= ROLE_ASSIGNMENTS_LIMIT && (body.places?.length ?? 0) <= ROLE_ASSIGNMENTS_LIMIT && (body.expected?.length ?? 0) <= ROLE_EXPECTED_LIMIT;
}

/**
 * The access editor's save, planned on the person as just read, as a change
 * to when a role ends is (`accessEndPlan`): its edits are to the org role and
 * workspace roles it started from on `read` at `startedAt`, so it is refused
 * when those changed since, one that has ended meanwhile among them, or any
 * other role in a place it names (`samePlaced`). Refused too when it would
 * take away or give by hand a role an identity provider's grant holds there
 * (`assignmentsChanged`), and when it is more than one write can carry.
 */
export function accessEditPlan(
  read: Pick<UserView, 'assignments'>,
  fresh: Pick<UserView, 'assignments'>,
  orgRole: OrgRole | null,
  entries: readonly AccessEntry[],
  manages: (assignment: RoleAssignmentView) => boolean,
  now: number,
  startedAt: number,
): { readonly body: RoleAssignmentsBody } | { readonly problem: string } {
  // What the editor shows: its org role, and each workspace's role with whether it still runs, since one that ends takes no other role.
  const start = (user: Pick<UserView, 'assignments'>, at: number) => {
    const org = accessOrgAssignmentOf(user, at);
    const entries = [...accessEntriesOf(user)].sort((left, right) => (left.workspaceId < right.workspaceId ? -1 : 1));
    return JSON.stringify([org === null ? null : [org.id, org.role, org.expiresAt], entries.map((entry) => [entry, entry.expiresAt === null || Date.parse(entry.expiresAt) > at])]);
  };
  if (start(read, startedAt) !== start(fresh, now)) return { problem: ACCESS_EDIT_STALE };
  const body = accessEditBody(fresh, orgRole, entries, manages, now, startedAt);
  if (body === null) return { problem: fresh.assignments.every((assignment) => manages(assignment)) ? ACCESS_EDIT_PROVIDED : ACCESS_EDIT_STALE };
  if (!samePlaced(read, fresh, body)) return { problem: ACCESS_EDIT_STALE };
  return roleChangeFits(body) ? { body } : { problem: ACCESS_EDIT_TOO_LARGE };
}

/**
 * The Users table's Workspaces column: each workspace a person holds a
 * running role in, by name, with their highest role there ("Default · Admin"),
 * the most authority first and then by name. The table shows the first few and
 * a count of the rest, so a person in twenty workspaces stays one line.
 */
export function workspaceAccessSummary(user: Pick<UserView, 'assignments'>, nameOf: (workspaceId: string) => string, now: number): readonly string[] {
  const highest = new Map<string, WorkspaceRole>();
  for (const assignment of user.assignments) {
    const role = workspaceRoleOf(assignment.role);
    const workspaceId = assignment.scope['workspaceId'];
    if (role === null || workspaceId === undefined || !live(assignment, now)) continue;
    const held = highest.get(workspaceId);
    if (held === undefined || WORKSPACE_ROLES.indexOf(role) < WORKSPACE_ROLES.indexOf(held)) highest.set(workspaceId, role);
  }
  return [...highest]
    .map(([workspaceId, role]) => ({ name: nameOf(workspaceId), role }))
    .sort((left, right) => WORKSPACE_ROLES.indexOf(left.role) - WORKSPACE_ROLES.indexOf(right.role) || left.name.localeCompare(right.name))
    .map(({ name, role }) => `${name} · ${capital(role)}`);
}

/** Who is signed in, as the first-key rules read `/me`: an admin key's grants say where it may mint. */
export interface FirstKeyPrincipal {
  readonly kind: string;
  readonly id: string | null;
  readonly grants?: readonly GrantStatementView[] | null;
}

/** A person who may mint keys of their own in several workspaces, none of them theirs by default: the ones to ask them to choose between. */
export interface FirstKeyChoice {
  readonly choose: readonly string[];
}

/**
 * Who the shared first-key flow mints for. A person's own key goes where
 * they may mint one (`ownKeyReach`): the workspace they are locked to, or
 * the one they chose when asked; else the one selected in the sidebar,
 * when they may mint there; else, for someone who may mint in every
 * workspace (an org Owner or Admin), the Default one; else the one
 * workspace in reach. A person who mints in several, none of them those, is
 * asked which (`FirstKeyChoice`), the Default among them when it is one, and
 * never sent to a workspace they may not mint in, where the preview and the
 * mint would be refused. The workspace is always
 * named, never left to the gateway's default, so the key's preview and its
 * mint are authorized against the same place (`firstKeyPreview`). The master
 * key holds no personal key; its first key is one nobody holds, in the
 * selected workspace, else the Default one. An admin key's is one nobody
 * holds as well, in a workspace its grants reach (`unownedKeyReach`): the
 * selected one when they reach it, else the Default one when they do, else
 * the one it is scoped to, where a mint that named none would land in the
 * Default workspace and be refused. `remembered` is the selected workspace:
 * the page's own when it names one, else the one the browser remembers.
 */
export function firstKeyOwner(me: FirstKeyPrincipal, flags: Pick<WorkspaceFlags, 'stage' | 'lockedWorkspaceId'>, remembered: string | null, chosen: string | null = null): KeyOwnerView | FirstKeyChoice | undefined {
  const selected = remembered !== null && remembered !== '' && remembered !== ALL_WORKSPACES ? remembered : null;
  if (me.kind === 'master') return { kind: 'none', userId: null, workspaceId: selected ?? DEFAULT_WORKSPACE_ID };
  if (me.kind === 'management_key') {
    const reach = unownedKeyReach(me.grants ?? null);
    const reaches = (workspaceId: string) => reach === 'anywhere' || reach.includes(workspaceId);
    const workspaceId = selected !== null && reaches(selected) ? selected : reaches(DEFAULT_WORKSPACE_ID) ? DEFAULT_WORKSPACE_ID : reach[0];
    return workspaceId === undefined ? undefined : { kind: 'none', userId: null, workspaceId };
  }
  if (me.kind !== 'user' || me.id === null) return undefined;
  const userId = me.id;
  const own = (workspaceId: string): KeyOwnerView => ({ kind: 'personal', userId, workspaceId });
  const reach = ownKeyReach({ kind: 'user', id: userId, grants: me.grants ?? null });
  const inReach = (workspaceId: string | null): workspaceId is string => workspaceId !== null && workspaceId !== '' && workspaceId !== ALL_WORKSPACES && (reach === 'anywhere' || reach.includes(workspaceId));
  if (flags.lockedWorkspaceId !== null) return own(flags.lockedWorkspaceId);
  if (inReach(chosen)) return own(chosen);
  // The workspace selected in the sidebar, when they may hold keys there.
  if (inReach(remembered)) return own(remembered);
  if (reach === 'anywhere') return own(DEFAULT_WORKSPACE_ID);
  if (reach.length === 1) return own(reach[0]!);
  return { choose: reach };
}

/** Who a key from the first-key flow or the create-key drawer is for, and what the first-key flow's mint adds. */
export interface FirstKeyDefaults {
  readonly owner?: KeyOwnerView;
  /** The template the first-key flow's key is minted from, which gives it its budget. */
  readonly template?: TemplateView;
  /** The workspaces a person chooses between first (`FirstKeyChoice`): no owner is named until they do. */
  readonly choose?: readonly string[];
}

/**
 * A person's first key is a Coding-agent key: their own, 30 days, $500 a
 * month, the workspace's models (the first-key flow shapes it by that
 * workspace's key preview). That template is a person's own, so a first
 * key nobody holds (an admin key's) takes none.
 */
export function firstKeyDefaultsFor(me: FirstKeyPrincipal, flags: Pick<WorkspaceFlags, 'stage' | 'lockedWorkspaceId'>, remembered: string | null, chosen: string | null = null): FirstKeyDefaults {
  const owner = firstKeyOwner(me, flags, remembered, chosen);
  if (owner === undefined) return {};
  if ('kind' in owner && owner.kind !== 'personal') return { owner };
  const template = SEEDED_TEMPLATES.find((entry) => entry.id === TEMPLATE_IDS.codingAgent);
  return { ...('choose' in owner ? { choose: owner.choose } : { owner }), ...(template === undefined ? {} : { template }) };
}

/** Who holds a key the create-key drawer mints: its caller, nobody, or a person it is offered to, who picks it up. */
export type KeyHolderChoice = { readonly kind: 'me' } | { readonly kind: 'nobody' } | { readonly kind: 'offer'; readonly userId: string };

/**
 * The holders the create-key drawer offers: with offers on, the caller (when
 * a person), nobody and a person; otherwise only the one its page implies, a
 * person's own key on their account, else one nobody holds.
 */
export function createKeyHolders(principalKind: string, personal: boolean, offers: boolean): readonly KeyHolderChoice['kind'][] {
  if (!offers) return [principalKind === 'user' && personal ? 'me' : 'nobody'];
  return principalKind === 'user' ? ['me', 'nobody', 'offer'] : ['nobody', 'offer'];
}

/**
 * The owner the create-key drawer sends for a holder. Undefined leaves it to
 * the gateway: a person's own key in the Default workspace. A person still
 * asked which workspace their own key goes in (`FirstKeyDefaults.choose`)
 * has none yet, and the drawer sends nothing until they choose
 * (`inferenceKeyRequest`).
 */
export function createKeyOwner(holder: KeyHolderChoice, principalKind: string, defaults: FirstKeyDefaults | undefined): KeyOwnerView | undefined {
  if (holder.kind === 'offer') return { kind: 'personal', userId: holder.userId, workspaceId: null };
  if (holder.kind === 'nobody' && principalKind === 'user') return { kind: 'none', userId: null, workspaceId: null };
  return defaults?.owner;
}

/** The create-key drawer's API key, as the person has filled it in. */
export interface InferenceKeyForm {
  readonly name: string;
  readonly description: string;
  /** Null: every model, an explicit choice; empty: none chosen yet. */
  readonly allowedModels: readonly string[] | null;
  readonly allowedProviders?: readonly string[] | null;
  /** Null while the expiry picker holds no valid choice. */
  readonly expiry: ExpiryChoice | null;
  /** Requests a minute as typed; empty for no limit. */
  readonly rpm: string;
}

/**
 * What the create-key drawer sends for an API key: nothing until it has a
 * name, a model and a valid expiry, and nothing for a person's own key while
 * they are still asked which workspace it goes in (`FirstKeyDefaults.choose`),
 * since a mint that named none would land in the Default workspace and be
 * refused. Every field is the person's own choice: the key names no
 * template, so it is given no template's budget either.
 */
export function inferenceKeyRequest(form: InferenceKeyForm, holder: KeyHolderChoice, principalKind: string, defaults: FirstKeyDefaults | undefined): RequestSpec | null {
  const owner = createKeyOwner(holder, principalKind, defaults);
  if (owner === undefined && holder.kind === 'me' && defaults?.choose !== undefined) return null;
  if (form.expiry === null || form.name.trim() === '' || (form.allowedModels !== null && form.allowedModels.length === 0)) return null;
  if (form.allowedProviders !== undefined && form.allowedProviders !== null && form.allowedProviders.length === 0) return null;
  const limit = form.rpm.trim() === '' ? null : Number(form.rpm);
  return controlRequests.createInferenceKey({
    name: form.name.trim(),
    description: form.description.trim() || null,
    allowedModels: form.allowedModels,
    ...(form.allowedProviders === undefined ? {} : { allowedProviders: form.allowedProviders }),
    expiry: form.expiry,
    ...(owner === undefined ? {} : { owner }),
    ...(limit !== null && Number.isInteger(limit) && limit > 0 ? { rpm: limit } : {}),
    ...(holder.kind === 'offer' ? { secretless: true } : {}),
  });
}

/**
 * Whether a person may hold a key of their own in a workspace, as the
 * gateway's `keyAccess` judges it: by a live role as an org owner or admin,
 * or as a workspace admin or developer there. A key offered to anyone else is
 * refused, whoever offers it.
 */
export function holdsKeysIn(user: Pick<UserView, 'assignments'>, workspaceId: string, now: number): boolean {
  return user.assignments.some((assignment) => {
    if (!live(assignment, now)) return false;
    if (assignment.scope['workspaceId'] === undefined) return assignment.role === 'owner' || assignment.role === 'admin';
    return assignment.scope['workspaceId'] === workspaceId && (assignment.role === WORKSPACE_ROLE_IDS.admin || assignment.role === WORKSPACE_ROLE_IDS.developer);
  });
}

/**
 * Whether the gateway lets this principal mint what the create-key drawer
 * sends for `holder`, judged as the mint is: against where the key lands and
 * who holds it. An admin key (`personal` false) is held by nobody, outside
 * any workspace; an access token is its person's own. So a page offers to
 * create a key only to someone who may, and its drawer only the holders the
 * gateway allows.
 */
export function mayCreateKey(me: Pick<MeView, 'kind' | 'id' | 'grants'> | null, type: KeyType, personal: boolean, holder: KeyHolderChoice, defaults: FirstKeyDefaults | undefined): boolean {
  if (me === null) return false;
  const permission = `${type}_keys.manage`;
  if (type === 'management') return personal ? me.kind === 'user' && meAllows(me, permission, { userId: me.id }) : meAllows(me, permission, { workspaceId: null, userId: null });
  const owner = createKeyOwner(holder, me.kind, defaults);
  // A person asked which workspace their own key goes in may mint it once they choose one they may mint in.
  if (owner === undefined && holder.kind === 'me' && defaults?.choose !== undefined) return defaults.choose.some((workspaceId) => meAllows(me, permission, { workspaceId, userId: me.id }));
  if (owner === undefined) return meAllows(me, permission, { workspaceId: DEFAULT_WORKSPACE_ID, userId: holder.kind === 'me' ? me.id : null });
  return meAllows(me, permission, { workspaceId: keyWorkspaceId(owner), userId: owner.userId });
}

/**
 * The shared first key's preview, asked of the workspace its mint names, so
 * the preview is refused exactly where the mint would be and its clamps are
 * the ones the mint makes. A person's is a Coding agent key of their own,
 * with the template's lifetime. A key nobody holds is previewed as a
 * workspace key, which the gateway holds to the same policy, with the
 * one-click lifetime. Null for any other owner.
 */
export function firstKeyPreview(owner: Pick<KeyOwnerView, 'kind' | 'workspaceId'>): RequestSpec | null {
  if (owner.kind === 'personal') return workspacesRequests.keyPreview(keyWorkspaceId(owner), { templateId: TEMPLATE_IDS.codingAgent, owner: 'personal', allowedModels: null });
  if (owner.kind === 'none') return workspacesRequests.keyPreview(keyWorkspaceId(owner), { owner: 'workspace', allowedModels: null, expiresIn: ONE_CLICK_KEY_EXPIRY });
  return null;
}

/** "Admin of Support (manual)", "Developer of Search (dex group)", "Org member (invite)". */
export function offboardingRoleText(role: OffboardingRoleView): string {
  const from = role.source === 'idp' ? `${role.providerId ?? 'identity provider'} group` : role.source;
  return role.workspaceName === null ? `Org ${role.role} (${from})` : `${capital(role.role)} of ${role.workspaceName} (${from})`;
}

// ── Staged changes ───────────────────────────────────────────────────────────

// Staged changes as the `/approve` page reads them: a person's own access
// token stages identity-provider binding edits, and the person approves or
// denies them here. The list never carries a code; the preview needs the code
// the person types from their terminal.

const STAGED = `${V1}/staged-changes`;

export const stagedChangeRequests = {
  list: (): RequestSpec => sessionOnly(get(STAGED)),
  preview: (id: string, userCode: string): RequestSpec => sessionOnly(send('POST', `${STAGED}/${segment(id)}/preview`, { userCode })),
  approve: (id: string, userCode: string, reviewDigest: string): RequestSpec => sessionOnly(send('POST', `${STAGED}/${segment(id)}/approve`, { userCode, reviewDigest })),
  deny: (id: string): RequestSpec => sessionOnly(send('DELETE', `${STAGED}/${segment(id)}`)),
} as const;

/** One waiting change, as the list shows it. */
export interface StagedChangeSummary {
  readonly id: string;
  readonly editCount: number;
  readonly workspaces: readonly { readonly id: string; readonly name: string }[];
  readonly tokenId: string;
  readonly tokenName: string | null;
  readonly stagedAt: string;
  /** The network it was staged from (a /24 or /48), when the gateway could tell. */
  readonly startedFrom: string | null;
  /** Whether that is this browser's network; null when either is unknown. */
  readonly sameNetwork: boolean | null;
  readonly expiresAt: string;
}

function parseToken(value: unknown): { readonly tokenId: string; readonly tokenName: string | null } {
  const token = obj(value);
  return { tokenId: str(token['id']), tokenName: strOrNull(token['name']) };
}

export function parseStagedChangeList(json: unknown): readonly StagedChangeSummary[] {
  return list(expectObject(json, 'staged change list')['data']).map(obj).map((entry) => ({
    id: str(entry['id']),
    editCount: num(entry['editCount']),
    workspaces: list(entry['workspaces']).map(obj).map((workspace) => ({ id: str(workspace['id']), name: str(workspace['name'], str(workspace['id'])) })),
    ...parseToken(entry['token']),
    stagedAt: str(entry['stagedAt']),
    startedFrom: strOrNull(entry['startedFrom']),
    sameNetwork: typeof entry['sameNetwork'] === 'boolean' ? entry['sameNetwork'] : null,
    expiresAt: str(entry['expiresAt']),
  }));
}

/** One workspace of a previewed batch: what it holds now (null when the person may not read it) and what it would hold. */
export interface StagedWorkspaceEdit {
  readonly workspaceId: string;
  readonly name: string;
  readonly slug: string | null;
  readonly before: readonly IdpBindingView[] | null;
  readonly after: readonly IdpBindingView[];
}

export interface StagedChangePreview {
  readonly id: string;
  readonly editCount: number;
  readonly edits: readonly StagedWorkspaceEdit[];
  readonly tokenId: string;
  readonly tokenName: string | null;
  readonly stagedAt: string;
  readonly expiresAt: string;
  /** The gateway's review of the whole batch for this session; null with a refusal. */
  readonly review: AccessReviewView | null;
  /** Why it cannot be approved, in the gateway's words; approve stays off while there is one. */
  readonly refusal: { readonly code: string; readonly message: string; readonly workspaces: readonly string[] } | null;
}

export function parseStagedChangePreview(json: unknown): StagedChangePreview {
  const raw = expectObject(json, 'staged change preview');
  const refusal = raw['refusal'];
  return {
    id: str(raw['id']),
    editCount: num(raw['editCount']),
    edits: list(raw['edits']).map(obj).map((edit) => ({
      workspaceId: str(edit['workspaceId']),
      name: str(edit['name'], str(edit['workspaceId'])),
      slug: strOrNull(edit['slug']),
      before: Array.isArray(edit['before']) ? parseBindings(edit['before']) : null,
      after: parseBindings(edit['bindings']),
    })),
    ...parseToken(raw['token']),
    stagedAt: str(raw['stagedAt']),
    expiresAt: str(raw['expiresAt']),
    review: isObject(raw['review']) ? parseAccessReview(raw['review']) : null,
    refusal: isObject(refusal) ? { code: str(refusal['code']), message: str(refusal['message'], 'This change cannot be approved.'), workspaces: strings(refusal['workspaces']) } : null,
  };
}

// ── The batch as the page lays it out ───────────────────────────────────────

/** A binding row: `unknown` when the person may not read what the workspace holds now, so only the list it would hold is shown. */
export type BindingRowKind = 'added' | 'changed' | 'removed' | 'unchanged' | 'unknown';

export interface BindingRow {
  readonly kind: BindingRowKind;
  readonly providerId: string;
  readonly group: string;
  readonly before: IdpBindingView | null;
  readonly after: IdpBindingView | null;
}

export interface WorkspaceSection {
  readonly workspaceId: string;
  readonly name: string;
  readonly slug: string | null;
  /** Added, then changed, then removed, then unchanged, each by group. */
  readonly rows: readonly BindingRow[];
  readonly counts: { readonly added: number; readonly changed: number; readonly removed: number };
  readonly lastBindingRemoved: boolean;
  readonly widening: number;
  readonly flagged: boolean;
}

export type BatchWarningKind = 'last_binding' | 'widening' | 'not_pushed' | 'flagged_name';

export interface BatchWarning {
  readonly kind: BatchWarningKind;
  readonly workspaceId: string;
  readonly text: string;
}

export interface BatchView {
  readonly sections: readonly WorkspaceSection[];
  readonly counts: { readonly changes: number; readonly workspaces: number; readonly added: number; readonly changed: number; readonly removed: number; readonly widening: number };
  readonly warnings: readonly BatchWarning[];
}

/** A group name with anything outside printable ASCII, which can hide a look-alike. */
export function flaggedGroupName(group: string): boolean {
  return /[^\x20-\x7e]/u.test(group);
}

/** A group name with every character outside printable ASCII written as `\u{…}`. */
export function escapedGroupName(group: string): string {
  return [...group].map((char) => (/[\x20-\x7e]/u.test(char) ? char : `\\u{${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}}`)).join('');
}

const ROLE_NAMES: Readonly<Record<string, string>> = { admin: 'Admin', developer: 'Developer', viewer: 'Viewer' };

export function roleName(role: string): string {
  return ROLE_NAMES[role] ?? role;
}

/** "$50.00 a month", or "no budget". */
export function bindingBudgetText(binding: Pick<IdpBindingView, 'budget'> | null): string {
  if (binding?.budget === undefined) return 'no budget';
  return `$${binding.budget.limit} ${BUDGET_WINDOW_WORDS[binding.budget.window] ?? binding.budget.window}`;
}

const keyOf = (binding: Pick<IdpBindingView, 'providerId' | 'group'>) => `${binding.providerId}\u0000${binding.group}`;
const same = (left: IdpBindingView, right: IdpBindingView) => left.role === right.role && bindingBudgetText(left) === bindingBudgetText(right);
const KIND_ORDER: Readonly<Record<BindingRowKind, number>> = { added: 0, changed: 1, removed: 2, unknown: 3, unchanged: 4 };

function rowsOf(edit: StagedWorkspaceEdit): readonly BindingRow[] {
  const row = (kind: BindingRowKind, before: IdpBindingView | null, after: IdpBindingView | null): BindingRow => ({ kind, providerId: (after ?? before)!.providerId, group: (after ?? before)!.group, before, after });
  if (edit.before === null) return edit.after.map((binding) => row('unknown', null, binding));
  const held = new Map(edit.before.map((binding) => [keyOf(binding), binding]));
  const rows: BindingRow[] = [];
  for (const binding of edit.after) {
    const previous = held.get(keyOf(binding));
    held.delete(keyOf(binding));
    rows.push(previous === undefined ? row('added', null, binding) : row(same(previous, binding) ? 'unchanged' : 'changed', previous, binding));
  }
  for (const removed of held.values()) rows.push(row('removed', removed, null));
  return rows.sort((left, right) => KIND_ORDER[left.kind] - KIND_ORDER[right.kind] || left.group.localeCompare(right.group));
}

/** The review's widening entries for one workspace's bindings: a group bound, a role raised, a member budget raised or removed. */
function wideningIn(review: AccessReviewView | null, slug: string | null): readonly Record<string, unknown>[] {
  if (review === null || slug === null) return [];
  const at = `workspaces.${slug}.idpBindings`;
  return review.widening.filter((entry) => {
    const path = str(entry['path']);
    return path === at || path.startsWith(`${at}.`);
  });
}

function wideningText(entry: Record<string, unknown>, slug: string, name: string): string {
  const reason = str(entry['reason']);
  const path = str(entry['path']);
  const budgetOf = path.slice(`workspaces.${slug}.idpBindings.`.length, -'.budget'.length);
  const group = escapedGroupName(typeof entry['group'] === 'string' ? entry['group'] : budgetOf.slice(budgetOf.indexOf('/') + 1));
  if (reason === 'group bound to a role') return `Group ${group} gives ${roleName(str(entry['role']))} in ${name}.`;
  if (reason === 'group bound to a higher role') return `Group ${group} gives a higher role, ${roleName(str(entry['role']))}, in ${name}.`;
  if (reason === 'budget raised') return `Group ${group} raises its members' budget in ${name}.`;
  if (reason === 'budget removed') return `Group ${group} removes its members' budget in ${name}.`;
  return `${name}: ${reason}.`;
}

/**
 * The batch as the page shows it: counts for the summary, warnings for the
 * whole batch, and one section per workspace. A workspace with a widening, a
 * last-binding removal or a flagged group name comes first; the rest follow
 * by name.
 */
export function stagedBatchView(preview: StagedChangePreview, providerName: (providerId: string) => string): BatchView {
  const warnings: BatchWarning[] = [];
  const sections = preview.edits.map((edit): WorkspaceSection => {
    const rows = rowsOf(edit);
    const changed = rows.filter((row) => row.kind !== 'unchanged');
    const widening = wideningIn(preview.review, edit.slug);
    const lastBindingRemoved = edit.before !== null && edit.before.length > 0 && edit.after.length === 0;
    const flagged = changed.some((row) => flaggedGroupName(row.group));
    if (lastBindingRemoved) warnings.push({ kind: 'last_binding', workspaceId: edit.workspaceId, text: `${edit.name} loses its last group. After this, no group brings anyone into ${edit.name} at sign-in.` });
    for (const entry of widening) warnings.push({ kind: 'widening', workspaceId: edit.workspaceId, text: wideningText(entry, edit.slug!, edit.name) });
    for (const row of changed) {
      if (row.after?.pushed === false) {
        warnings.push({ kind: 'not_pushed', workspaceId: edit.workspaceId, text: `${providerName(row.providerId)} has pushed no group ${escapedGroupName(row.group)}, so this binding in ${edit.name} gives nobody anything yet.` });
      }
      if (flaggedGroupName(row.group)) {
        warnings.push({ kind: 'flagged_name', workspaceId: edit.workspaceId, text: `Group ${escapedGroupName(row.group)} in ${edit.name} has characters outside ASCII. Check that it is the group you expect.` });
      }
    }
    return {
      workspaceId: edit.workspaceId,
      name: edit.name,
      slug: edit.slug,
      rows,
      counts: {
        added: rows.filter((row) => row.kind === 'added').length,
        changed: rows.filter((row) => row.kind === 'changed').length,
        removed: rows.filter((row) => row.kind === 'removed').length,
      },
      lastBindingRemoved,
      widening: widening.length,
      flagged,
    };
  });
  const loud = (section: WorkspaceSection) => section.widening > 0 || section.lastBindingRemoved || section.flagged;
  const ordered = [...sections].sort((left, right) => Number(loud(right)) - Number(loud(left)) || left.name.localeCompare(right.name));
  const order = new Map(ordered.map((section, index) => [section.workspaceId, index]));
  const total = (field: 'added' | 'changed' | 'removed') => sections.reduce((sum, section) => sum + section.counts[field], 0);
  return {
    sections: ordered,
    counts: { changes: preview.editCount, workspaces: sections.length, added: total('added'), changed: total('changed'), removed: total('removed'), widening: sections.reduce((sum, section) => sum + section.widening, 0) },
    warnings: warnings.sort((left, right) => order.get(left.workspaceId)! - order.get(right.workspaceId)!),
  };
}

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** "14 changes in 3 workspaces". */
export function batchSize(counts: Pick<BatchView['counts'], 'changes' | 'workspaces'>): string {
  return `${plural(counts.changes, 'change')} in ${plural(counts.workspaces, 'workspace')}`;
}

/** "14 changes in 3 workspaces: 9 added, 3 changed, 2 removed. 4 give access." */
export function batchSummary(counts: BatchView['counts']): string {
  const parts = [`${counts.added} added`, `${counts.changed} changed`, `${counts.removed} removed`].filter((part) => !part.startsWith('0 '));
  const widening = counts.widening === 0 ? '' : ` ${counts.widening} ${counts.widening === 1 ? 'gives' : 'give'} access.`;
  return `${batchSize(counts)}${parts.length === 0 ? '' : `: ${parts.join(', ')}`}.${widening}`;
}

/** What a binding's budget is, said once above the sections. */
export const BINDING_BUDGET_LABEL = "Budgets are each member's own default, USD per month (or day, or week); the most generous wins; an administrator's budget replaces it.";
