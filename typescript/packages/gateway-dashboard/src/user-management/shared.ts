// The user-management foundation's pure dashboard logic: request builders
// and parsers for `/auth/v1` and `/control/v1`, and every rule the shared UI
// kit renders (navigation, progressive disclosure, key status, the key
// lists' filters, expiry and rotation choices, key snippets, meters, a key's
// own budgets, chart geometry). The components in
// `frontend/components/user-management/` hold the DOM and the fetches; every
// decision they show is made here, so it is unit tested without a browser.
//
// PURE, like `client.ts`: no DOM, no fetch, no Node modules. Its runtime
// imports are `../client-kit.ts`, the leaf of request and narrowing
// primitives it shares with `client.ts`, `../model-choice.ts`, the leaf that
// picks a default model, and `../agent-configs.ts`, the leaf that writes a
// coding agent's setup, and the local Node upgrade contract; every other import is type-only (erased at compile
// time). `workspaces.ts` beside it imports from those two at runtime,
// and nothing else.

import type { RequestSpec } from '../client.js';
import { JSON_HEADERS, get, num, numOrNull, passiveRead, queryString, stableGatewayVersion, str, strOrNull, strings } from '../client-kit.js';
import { ROUTER_PREFIX, preferredCatalogueModel, type CodexSearch } from '../model-choice.js';
import { MODEL_PLACEHOLDER, agentSetup, agentSetupModels, shellQuote, type SetupMethodKind } from '../agent-configs.js';
import type { SignInErrorCode } from '../sign-in-error-codes.js';
import type { DocumentationSlug } from '../documentation.js';
import type {
  AttributionDirectoryView,
  AttributionEntityRef,
  UsageCoverage,
  UsageGroupBy,
  UsageSeriesInterval,
} from '../observability-dto.js';
import type {
  AdjustmentReason,
  AuthConfigView,
  AuthMethodView,
  BudgetAlertRecipient,
  BudgetView,
  BudgetWindow,
  CatalogueModelView,
  FeaturesView,
  GrantStatementView,
  IdentitySettingsView,
  IdentityTier,
  InviteInspectView,
  InviteState,
  InviteTargetView,
  InviteView,
  KeyAdjustmentView,
  KeyListView,
  KeyOwnerView,
  KeySecretView,
  KeyServerStatus,
  KeyType,
  KeyView,
  MeView,
  MintedKeyView,
  MoneyView,
  OffboardingAction,
  OffboardingGrace,
  OffboardingPlanView,
  OffboardingRowView,
  PermissionPresetView,
  PriceRatesView,
  PricingRowView,
  PricingView,
  RepriceView,
  UnpricedModelView,
  UnpricedUsageView,
  PrincipalKind,
  PrincipalSummary,
  ProfileView,
  ReleaseUpdateView,
  ReleaseView,
  ResetInspectView,
  ResetLinkView,
  RevealedTokenView,
  RoleAssignmentView,
  SelfServeMode,
  SessionEstablished,
  SessionView,
  SpendScopeView,
  SsoProviderView,
  SubjectBudgetView,
  SubjectLimitsView,
  UserIdentityView,
  UserListView,
  UserStatus,
  UserView,
  ManagedByView,
} from './shared-dto.js';

// ── Narrowing helpers (`workspaces.ts` reads its replies with these too) ─────

export type Json = Record<string, unknown>;

export function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function obj(value: unknown): Json {
  return isObject(value) ? value : {};
}

export function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

export function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

/** A parser's refusal: the reply is not the shape the route answers with. */
export class UserManagementShapeError extends Error {
  constructor(what: string) {
    super(`unexpected ${what} response shape`);
    this.name = 'UserManagementShapeError';
  }
}

export function expectObject(json: unknown, what: string): Json {
  if (!isObject(json)) throw new UserManagementShapeError(what);
  return json;
}

// ── Request builders ─────────────────────────────────────────────────────────

export function send(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, body?: unknown): RequestSpec {
  return body === undefined ? { url, method, headers: {} } : { url, method, headers: JSON_HEADERS, body: JSON.stringify(body) };
}

/**
 * A request the gateway takes only from a signed-in session (`sessionOnly`):
 * every request to a session-only route; a personal access token minted or
 * rotated, which only its owner's own session may do; and,
 * `when` its caller knows it, one that grants or acts on administrative
 * authority, which the gateway refuses to every key (`assignmentsAdminGrade`).
 */
export function sessionOnly(spec: RequestSpec, when = true): RequestSpec {
  return when ? { ...spec, sessionOnly: true } : spec;
}

/**
 * The roles that confer administrative authority (`users.manage` and more):
 * the org Owner and Admin, and a workspace's admin. The gateway lets no key
 * hand one out, nor rename, re-role, disable or invite someone into one.
 */
const ADMIN_GRADE_ROLES: ReadonlySet<string> = new Set(['owner', 'admin', 'workspace_admin']);

/**
 * Whether any of these role assignments is administrative: a person's (as an
 * install-wide reader, who is shown every one, sees them), or those a change
 * hands out. A role that has ended counts too, so the answer errs toward
 * needing a session.
 */
export function assignmentsAdminGrade(assignments: readonly { readonly role: string }[]): boolean {
  return assignments.some((assignment) => ADMIN_GRADE_ROLES.has(assignment.role));
}

export const segment = encodeURIComponent;
export const V1 = '/control/v1';

// The public sign-in plane. Every POST is JSON (the gateway refuses anything
// else there) and carries the page's own Origin, which the browser adds.
export const authRequests = {
  config: (): RequestSpec => get('/auth/v1/config'),
  session: (): RequestSpec => get('/auth/v1/session'),
  exchange: (credential: string): RequestSpec => send('POST', '/auth/v1/session', { credential }),
  logout: (): RequestSpec => send('POST', '/auth/v1/logout', {}),
  passwordLogin: (email: string, password: string): RequestSpec => send('POST', '/auth/v1/password/login', { email, password }),
  passwordReauth: (password: string): RequestSpec => send('POST', '/auth/v1/password/reauth', { password }),
  oidcStart: (providerId: string, intent: OidcIntent, options: { readonly returnTo?: string; readonly inviteToken?: string } = {}): RequestSpec =>
    send('POST', `/auth/v1/oidc/${segment(providerId)}/start`, { intent, ...options }),
  inviteInspect: (token: string): RequestSpec => send('POST', '/auth/v1/invites/inspect', { token }),
  inviteAccept: (form: { readonly token: string; readonly displayName: string; readonly password: string; readonly email?: string }): RequestSpec =>
    send('POST', '/auth/v1/invites/accept', form),
  resetInspect: (token: string): RequestSpec => send('POST', '/auth/v1/reset/inspect', { token }),
  resetComplete: (token: string, password: string): RequestSpec => send('POST', '/auth/v1/reset/complete', { token, password }),
} as const;

export type OidcIntent = 'login' | 'invite' | 'bootstrap' | 'reauth' | 'link' | 'test';

export interface KeyListFilters {
  readonly status?: string;
  /** `self`, or a person's id: the holder. */
  readonly owner?: string;
  readonly heldBy?: string;
  readonly q?: string;
  /** A window such as `7d`: live keys that expire within it. */
  readonly expiring?: string;
  /** A window such as `30d`: keys never used, or not since. */
  readonly idle?: string;
  readonly includePlayground?: boolean;
  /** Only keys carrying this tag. */
  readonly tag?: string;
  /** Only keys in this workspace. */
  readonly workspaceId?: string;
  readonly cursor?: string;
  readonly limit?: number;
}

/** A key list's filters as a page offers and links them; the address carries them on the workspaces pages. */
export interface KeyFilters {
  /** '' live (active, disabled, awaiting pickup), 'all', 'revoked' or 'expired'. */
  readonly status: '' | 'all' | 'revoked' | 'expired';
  /** Unused 30 days. */
  readonly idle: boolean;
  /** Expiring in 7 days. */
  readonly expiring: boolean;
  /** Outside the policy: a workspace's longest key life. */
  readonly outsideLimits: boolean;
  /** '' anyone's, 'self' the reader's own (owner), or a person's id (whose session the secret was shown to). */
  readonly holder: string;
}

export const NO_KEY_FILTERS: KeyFilters = { status: '', idle: false, expiring: false, outsideLimits: false, holder: '' };


const KEY_FILTER_STATUSES = ['all', 'revoked', 'expired'] as const;

/** The key filters an address names; a value it does not know reads as unset. */
export function keyFiltersOf(get: (name: string) => string): KeyFilters {
  return {
    status: KEY_FILTER_STATUSES.find((status) => status === get('status')) ?? '',
    idle: get('idle') === '30d',
    expiring: get('expiring') === '7d',
    outsideLimits: get('outsideLimits') === 'true',
    holder: get('heldBy'),
  };
}

/** The address parameters for key filters, the inverse of `keyFiltersOf`: an unset one is '', which removes it. */
export function keyFilterParams(filters: KeyFilters): Readonly<Record<string, string>> {
  return {
    status: filters.status,
    idle: filters.idle ? '30d' : '',
    expiring: filters.expiring ? '7d' : '',
    outsideLimits: filters.outsideLimits ? 'true' : '',
    heldBy: filters.holder,
  };
}

/**
 * Whether any key filter the page offers is set: an empty list then says
 * nothing matched, not that there are no keys. One the address names but the
 * page does not offer is neither shown nor sent, so it does not count.
 */
export function keyFiltersSet(filters: KeyFilters, offers: KeyFilterOffers): boolean {
  const holder = filters.holder === 'self' ? offers.mine : filters.holder !== '' && heldByOffered(filters.holder, offers);
  return filters.status !== '' || filters.idle || filters.expiring || (offers.outsideLimits && filters.outsideLimits) || holder;
}

/** Which of the optional key filters a page offers its reader. */
export interface KeyFilterOffers {
  /** Outside the policy: only where a workspace limits how long a key lives. */
  readonly outsideLimits: boolean;
  /** Mine: a signed-in person's own keys. */
  readonly mine: boolean;
  /** Held by a person: a reader of the people. */
  readonly people: boolean;
  /** The reader's own id: they may always ask what they hold, though the people are not offered. */
  readonly selfId?: string | null;
}

/** Whether a page sends Held by this person: a reader of the people, or the reader themselves. */
export function heldByOffered(holder: string, offers: KeyFilterOffers): boolean {
  return offers.people || holder === offers.selfId;
}

/** The list filters the API takes, from the page's: a choice the page does not offer is dropped. */
export function keyListFiltersOf(filters: KeyFilters, offers: KeyFilterOffers): Pick<KeyListFilters, 'status' | 'owner' | 'heldBy' | 'idle' | 'expiring'> {
  const holder = filters.holder;
  return {
    ...(filters.status === '' ? { status: 'active,disabled,awaiting_pickup' } : filters.status === 'all' ? {} : { status: filters.status }),
    ...(filters.idle ? { idle: '30d' } : {}),
    ...(filters.expiring ? { expiring: '7d' } : {}),
    ...(holder === 'self' && offers.mine ? { owner: 'self' } : {}),
    ...(holder !== '' && holder !== 'self' && heldByOffered(holder, offers) ? { heldBy: holder } : {}),
  };
}

/** The keys a person's sessions ending leaves running: not an access token, which ends with them. */
function keysThatOutliveSessions(keys: readonly Pick<KeyView, 'type' | 'owner'>[]): readonly Pick<KeyView, 'type' | 'owner'>[] {
  return keys.filter((key) => key.type === 'inference' || key.owner.kind !== 'personal');
}

/**
 * What a sign-out or a new password leaves running, in a sentence; null when
 * nothing is. `more`: the lists go on past the page read, so the count is only
 * where they start.
 */
export function keysStillWorkingText(keys: readonly Pick<KeyView, 'type' | 'owner'>[], self: boolean, more = false): string | null {
  const count = keysThatOutliveSessions(keys).length;
  if (count === 0) return null;
  const one = count === 1 && !more;
  const held = `${more ? 'At least ' : ''}${String(count)} ${one ? 'key' : 'keys'} ${self ? 'you' : 'they'} hold ${one ? 'keeps' : 'keep'} working.`;
  return `${held} If someone else may have had access, revoke ${one ? 'it' : 'them'}.`;
}

/**
 * Where to revoke them: a person's own keys are on their account, and
 * anything else only in the list of every key, across every workspace (an
 * org administrator's view; anyone else's selector keeps their own).
 */
export function keysStillWorkingHref(keys: readonly Pick<KeyView, 'type' | 'owner'>[], holder: string, self: boolean): string {
  const ownOnly = keysThatOutliveSessions(keys).every((key) => key.type === 'inference' && key.owner.kind === 'personal' && key.owner.userId === holder);
  return self && ownOnly ? '/account/?tab=keys' : `/api-keys/?ws=all&heldBy=${encodeURIComponent(holder)}`;
}

export type ExpiresInPreset = '1d' | '7d' | '30d' | '90d' | '1y' | 'never';

/** How a new key's expiry travels: a preset window, or a chosen instant. */
export type ExpiryChoice = { readonly expiresIn: ExpiresInPreset } | { readonly expiresAt: string };

export interface InferenceKeyDraft {
  readonly name: string;
  readonly description?: string | null;
  /** Null: every model, an explicit choice. */
  readonly allowedModels: readonly string[] | null;
  readonly allowedProviders?: readonly string[] | null;
  readonly expiry: ExpiryChoice;
  readonly owner?: KeyOwnerView;
  readonly rpm?: number | null;
  readonly secretless?: boolean;
  readonly extension?: unknown;
  /** Labels a later read can find the key by (`KeyListFilters.tag`). */
  readonly tags?: readonly string[];
}

export interface ManagementKeyDraft {
  readonly name: string;
  readonly description?: string | null;
  /** A personal access token: its owner is the caller, never named. */
  readonly personal: boolean;
  readonly preset?: string;
  /** Where a preset is held; omitted or empty, install-wide. */
  readonly scope?: PresetScope;
  readonly grants?: readonly GrantStatementView[];
  readonly expiry: ExpiryChoice;
}

export type RotationGraceChoice = 'now' | '1h' | '24h' | '7d';

/** What `GET /control/v1/spend/subject` reads: one key, person or workspace, or the organisation (`scopeKind: 'org'`). */
export type SpendSubject = { readonly keyId: string } | { readonly userId: string } | { readonly workspaceId: string } | { readonly scopeKind: 'org' };

/** What a budget binds: one key or workspace, or the whole install. */
export type BudgetTargetDraft =
  | { readonly kind: 'key' | 'workspace'; readonly id: string }
  | { readonly kind: 'org' }
  /** A person's, or a model's (its public id): across the organisation, or `within` one workspace. */
  | { readonly kind: 'user' | 'model'; readonly id: string; readonly within?: { readonly kind: 'workspace'; readonly id: string } };

/** What a budget write may say besides its limit; left out, the gateway keeps (or defaults) each. */
export interface BudgetWriteOptions {
  readonly onLimit?: 'refuse' | 'alert';
  readonly alertThresholds?: readonly number[];
  readonly alertRecipients?: readonly BudgetAlertRecipient[];
}

/** One role assignment as `PUT /users/:id/role-assignments` takes it. */
export interface AssignmentBody {
  readonly role: string;
  readonly scope?: Readonly<Record<string, string>>;
  readonly expiresAt?: string | null;
}

/** The most `assignments`, and the most `places`, `PUT /users/:id/role-assignments` takes in one body. */
export const ROLE_ASSIGNMENTS_LIMIT = 64;

/** The most `expected` entries `PUT /users/:id/role-assignments` takes in one body. */
export const ROLE_EXPECTED_LIMIT = 256;

/**
 * The body of `PUT /users/:id/role-assignments`. The route replaces the
 * caller's roles in each of `places` (`{}` the organisation, or
 * `{ workspaceId }`), or everywhere it manages without them, with
 * `assignments`; with `expected` (those roles as the caller read them, by id
 * and end) it refuses with `write_conflict` when they have changed since.
 */
export interface RoleAssignmentsBody {
  readonly assignments: readonly AssignmentBody[];
  readonly places?: readonly Readonly<Record<string, string>>[];
  readonly expected?: readonly { readonly id: string; readonly expiresAt: string | null }[];
}

function keyBase(type: KeyType): string {
  return `${V1}/${type === 'inference' ? 'inference-keys' : 'management-keys'}`;
}

export const controlRequests = {
  me: (): RequestSpec => get(`${V1}/me`),
  features: (): RequestSpec => get(`${V1}/features`),
  release: (): RequestSpec => get(`${V1}/release`),
  verifyRelease: (): RequestSpec => get(`${V1}/release?verify=1`),
  checkRelease: (): RequestSpec => sessionOnly(send('POST', `${V1}/release/check`, {})),
  upgradeRelease: (ticket: string): RequestSpec => sessionOnly(send('POST', `${V1}/release/upgrade`, { ticket })),
  permissions: (): RequestSpec => get(`${V1}/permissions`),
  catalogueModels: (): RequestSpec => get(`${V1}/catalogue/models`),
  catalogueProviders: (): RequestSpec => get(`${V1}/catalogue/providers`),
  catalogueGroups: (): RequestSpec => get(`${V1}/catalogue/groups`),
  catalogueCustomModels: (): RequestSpec => get(`${V1}/catalogue/custom-models`),
  keySetupEfforts: (keyId: string): RequestSpec => get(`${keyBase('inference')}/${segment(keyId)}/setup-efforts`),

  profile: (): RequestSpec => get(`${V1}/profile`),
  createAccount: (form: { readonly displayName: string; readonly email: string; readonly password: string }): RequestSpec => sessionOnly(send('POST', `${V1}/profile`, form)),
  renameSelf: (displayName: string): RequestSpec => sessionOnly(send('PATCH', `${V1}/profile`, { displayName })),
  changePassword: (form: { readonly currentPassword?: string; readonly newPassword: string }): RequestSpec => sessionOnly(send('POST', `${V1}/profile/password`, form)),
  ownIdentities: (): RequestSpec => get(`${V1}/profile/identities`),
  sessions: (): RequestSpec => sessionOnly(get(`${V1}/sessions`)),
  endSession: (sessionId: string): RequestSpec => sessionOnly(send('DELETE', `${V1}/sessions/${segment(sessionId)}`)),
  endOtherSessions: (): RequestSpec => sessionOnly(send('DELETE', `${V1}/sessions`)),

  keys: (type: KeyType, filters: KeyListFilters = {}): RequestSpec =>
    get(keyBase(type) + queryString({
      status: filters.status,
      owner: filters.owner,
      heldBy: filters.heldBy,
      q: filters.q,
      expiring: filters.expiring,
      idle: filters.idle,
      includePlayground: filters.includePlayground === true ? 'true' : undefined,
      tag: filters.tag,
      workspaceId: filters.workspaceId,
      cursor: filters.cursor,
      limit: filters.limit === undefined ? undefined : String(filters.limit),
    })),
  key: (type: KeyType, keyId: string): RequestSpec => get(`${keyBase(type)}/${segment(keyId)}`),
  /**
   * A person's key with its secret is minted only by that person: in their
   * own session, or from a script with their own access token, which acts as
   * them. Anyone else offers it secretless.
   */
  createInferenceKey: (draft: InferenceKeyDraft): RequestSpec =>
    send('POST', keyBase('inference'), {
      name: draft.name,
      ...(draft.description ? { description: draft.description } : {}),
      allowedModels: draft.allowedModels === null ? null : [...draft.allowedModels],
      ...(draft.allowedProviders === undefined ? {} : { allowedProviders: draft.allowedProviders === null ? null : [...draft.allowedProviders] }),
      ...draft.expiry,
      ...(draft.owner === undefined ? {} : { owner: ownerBody(draft.owner) }),
      ...(draft.rpm === undefined || draft.rpm === null ? {} : { limits: { rpm: draft.rpm } }),
      ...(draft.secretless === true ? { secretless: true } : {}),
      ...(draft.extension === undefined ? {} : { extension: draft.extension }),
      ...(draft.tags === undefined || draft.tags.length === 0 ? {} : { tags: [...draft.tags] }),
    }),
  /** A personal access token is minted only in its owner's own session. */
  createManagementKey: (draft: ManagementKeyDraft): RequestSpec =>
    sessionOnly(
      send('POST', keyBase('management'), {
        name: draft.name,
        ...(draft.description ? { description: draft.description } : {}),
        ...(draft.personal ? { personal: true } : {}),
        ...(draft.grants !== undefined ? { grants: draft.grants } : { preset: draft.preset }),
        ...(draft.grants === undefined && draft.scope !== undefined && Object.keys(draft.scope).length > 0 ? { scope: draft.scope } : {}),
        ...draft.expiry,
      }),
      draft.personal,
    ),
  updateKey: (type: KeyType, keyId: string, patch: Readonly<Record<string, unknown>>): RequestSpec => send('PATCH', `${keyBase(type)}/${segment(keyId)}`, patch),
  disableKey: (type: KeyType, keyId: string): RequestSpec => send('POST', `${keyBase(type)}/${segment(keyId)}/disable`, {}),
  enableKey: (type: KeyType, keyId: string): RequestSpec => send('POST', `${keyBase(type)}/${segment(keyId)}/enable`, {}),
  /**
   * A personal access token is rotated only in its owner's own session, like
   * its mint; a person's own API key only by that person, in a session or
   * with their own access token.
   */
  rotateKey: (key: Pick<KeyView, 'type' | 'id' | 'owner'>, grace: RotationGraceChoice, endPreviousGrace = false): RequestSpec =>
    sessionOnly(send('POST', `${keyBase(key.type)}/${segment(key.id)}/rotate`, { grace, ...(endPreviousGrace ? { endPreviousGrace: true } : {}) }), key.type === 'management' && key.owner.kind === 'personal'),
  retireSecret: (type: KeyType, keyId: string, generation: number): RequestSpec => send('POST', `${keyBase(type)}/${segment(keyId)}/secrets/${generation}/retire`, {}),
  revokeKey: (type: KeyType, keyId: string, reason: 'operator' | 'compromised' = 'operator'): RequestSpec => send('POST', `${keyBase(type)}/${segment(keyId)}/revoke`, { reason }),
  purgeKey: (type: KeyType, keyId: string): RequestSpec => send('DELETE', `${keyBase(type)}/${segment(keyId)}`),
  pickupKey: (keyId: string): RequestSpec => sessionOnly(send('POST', `${keyBase('inference')}/${segment(keyId)}/pickup`, {})),
  /** Names no models: the gateway then names every model it knows, so a provider connected later needs no new key. */
  /** A key for the Playground in one workspace: it calls what that workspace allows, and its spend counts there. */
  mintPlaygroundKey: (workspaceId: string, ttlSeconds = 3600): RequestSpec => sessionOnly(send('POST', `${V1}/playground-keys`, { workspaceId, ttlSeconds })),

  pricing: (): RequestSpec => get(`${V1}/pricing`),
  markFree: (provider: string, model: string): RequestSpec => send('POST', `${V1}/pricing/overrides`, { provider, model, free: true }),
  /** `applyToUnpriced`: also price the calls the model already served with no price. */
  setPrice: (provider: string, model: string, price: PriceRatesView, note?: string, applyToUnpriced?: boolean): RequestSpec =>
    send('POST', `${V1}/pricing/overrides`, { provider, model, price, ...(note ? { note } : {}), ...(applyToUnpriced === true ? { applyToUnpriced: true } : {}) }),
  /** Calls recorded with no price, by provider model ID. */
  unpricedUsage: (): RequestSpec => get(`${V1}/pricing/unpriced`),
  /** Prices a model's calls recorded with no price at the price that covers it now; `dryRun` only says what that would do. */
  repriceUnpriced: (provider: string, model: string, dryRun: boolean): RequestSpec => send('POST', `${V1}/pricing/unpriced/reprice`, { provider, model, ...(dryRun ? { dryRun: true } : {}) }),
  removePriceOverride: (overrideId: string): RequestSpec => send('DELETE', `${V1}/pricing/overrides/${segment(overrideId)}`),
  budgets: (target: { readonly kind: string; readonly id?: string }): RequestSpec => get(`${V1}/budgets${queryString({ targetKind: target.kind, targetId: target.id })}`),
  /** Every budget that applies in a workspace: the organisation's, the workspace's and its keys'. */
  budgetsIn: (workspaceId: string): RequestSpec => get(`${V1}/budgets${queryString({ workspaceId })}`),
  /** Every budget the reader may read, wherever it binds. */
  allBudgets: (): RequestSpec => get(`${V1}/budgets`),
  createBudget: (target: BudgetTargetDraft, window: string, limit: string, options: BudgetWriteOptions = {}): RequestSpec => send('POST', `${V1}/budgets`, { target, window, limit, ...options }),
  updateBudget: (budgetId: string, limit: string, options: BudgetWriteOptions = {}): RequestSpec => send('PATCH', `${V1}/budgets/${segment(budgetId)}`, { limit, ...options }),
  deleteBudget: (budgetId: string): RequestSpec => send('DELETE', `${V1}/budgets/${segment(budgetId)}`),
  /**
   * A signed correction to the counter a budget reads (a credit is negative),
   * for the window it was worked out in (`windowStart`): once that window has
   * ended the gateway adjusts nothing, rather than the window after it. The
   * `Idempotency-Key` travels with it, into Copy as curl too, so sending it
   * again applies it once, and is answered again after the window ends.
   */
  adjustBudget: (budgetId: string, adjustment: { readonly amount: string; readonly reasonCode: AdjustmentReason; readonly windowStart: string | null }, idempotencyKey: string): RequestSpec => ({
    ...send('POST', `${V1}/budgets/${segment(budgetId)}/adjustments`, {
      amount: adjustment.amount,
      reasonCode: adjustment.reasonCode,
      ...(adjustment.windowStart === null ? {} : { windowStart: adjustment.windowStart }),
    }),
    headers: { ...JSON_HEADERS, 'Idempotency-Key': idempotencyKey },
  }),
  spendSubject: (scope: SpendSubject): RequestSpec => get(`${V1}/spend/subject${queryString(scope)}`),

  /** `workspaceId`: the people who work there, a role there or an org role that reaches every workspace. */
  users: (filters: { readonly status?: string; readonly q?: string; readonly after?: string; readonly limit?: number; readonly workspaceId?: string } = {}): RequestSpec =>
    get(`${V1}/users${queryString({ status: filters.status, q: filters.q, workspaceId: filters.workspaceId, after: filters.after, limit: filters.limit === undefined ? undefined : String(filters.limit) })}`),
  user: (userId: string): RequestSpec => get(`${V1}/users/${segment(userId)}`),
  renameUser: (userId: string, displayName: string): RequestSpec => send('PATCH', `${V1}/users/${segment(userId)}`, { displayName }),
  setAssignments: (userId: string, body: RoleAssignmentsBody): RequestSpec => send('PUT', `${V1}/users/${segment(userId)}/role-assignments`, body),
  disableUser: (userId: string): RequestSpec => send('POST', `${V1}/users/${segment(userId)}/disable`, {}),
  enableUser: (userId: string): RequestSpec => send('POST', `${V1}/users/${segment(userId)}/enable`, {}),
  offboardingPlan: (userId: string): RequestSpec => get(`${V1}/users/${segment(userId)}/offboarding`),
  deprovision: (userId: string, decision: DeprovisionDecision): RequestSpec => sessionOnly(send('POST', `${V1}/users/${segment(userId)}/deprovision`, decision)),
  resetLink: (userId: string, expiresInMinutes?: number): RequestSpec =>
    sessionOnly(send('POST', `${V1}/users/${segment(userId)}/password-reset`, expiresInMinutes === undefined ? {} : { expiresInMinutes })),
  setSoloPassword: (userId: string, password: string): RequestSpec => sessionOnly(send('POST', `${V1}/users/${segment(userId)}/password-reset`, { password })),
  userSessions: (userId: string): RequestSpec => get(`${V1}/users/${segment(userId)}/sessions`),
  signUserOutEverywhere: (userId: string): RequestSpec => sessionOnly(send('DELETE', `${V1}/users/${segment(userId)}/sessions`)),
  endUserSession: (userId: string, sessionId: string): RequestSpec => sessionOnly(send('DELETE', `${V1}/users/${segment(userId)}/sessions/${segment(sessionId)}`)),
  unlinkIdentity: (userId: string, identityId: string): RequestSpec => sessionOnly(send('DELETE', `${V1}/users/${segment(userId)}/identities/${segment(identityId)}`)),
  clearProvisioning: (providerId: string, recordId: string): RequestSpec => sessionOnly(send('DELETE', `${V1}/sso-providers/${segment(providerId)}/scim-users/${segment(recordId)}`)),

  invites: (status?: InviteState, workspaceId?: string): RequestSpec => get(`${V1}/invites${queryString({ status, workspaceId })}`),
  inviteTargets: (): RequestSpec => get(`${V1}/invites/targets`),
  createInvite: (form: { readonly target: unknown; readonly email?: string | null; readonly expiresInHours?: number }): RequestSpec =>
    send('POST', `${V1}/invites`, {
      target: form.target,
      ...(form.email ? { email: form.email } : {}),
      ...(form.expiresInHours === undefined ? {} : { expiresInHours: form.expiresInHours }),
    }),
  regenerateInvite: (inviteId: string): RequestSpec => send('POST', `${V1}/invites/${segment(inviteId)}/regenerate`, {}),
  revokeInvite: (inviteId: string): RequestSpec => send('DELETE', `${V1}/invites/${segment(inviteId)}`),

  ssoProviders: (): RequestSpec => get(`${V1}/sso-providers`),
  checkSsoProvider: (providerId: string): RequestSpec => send('POST', `${V1}/sso-providers/${segment(providerId)}/check`, {}),
  identitySettings: (): RequestSpec => get(`${V1}/identity-settings`),
  updateIdentitySettings: (patch: Partial<Omit<IdentitySettingsView, 'providers' | 'warnings'>>): RequestSpec => sessionOnly(send('PUT', `${V1}/identity-settings`, patch)),
  signOutEveryone: (): RequestSpec => sessionOnly(send('POST', `${V1}/identity-settings/sign-out-everyone`, {})),
} as const;

function ownerBody(owner: KeyOwnerView): Json {
  return { kind: owner.kind, userId: owner.userId, workspaceId: owner.workspaceId };
}

export interface DeprovisionDecision {
  readonly planDigest: string;
  readonly keys: Readonly<Record<string, { readonly action: OffboardingAction; readonly to?: KeyOwnerView; readonly grace?: 'now' | '1h' | '24h' }>>;
}

// ── Errors ───────────────────────────────────────────────────────────────────

export interface ApiErrorView {
  readonly code: string | null;
  readonly message: string;
  readonly param: string | null;
  readonly retryAfterSeconds: number | null;
  /** The envelope's other fields, which a refusal carries for a page to act on. */
  readonly extra: Readonly<Record<string, unknown>>;
}

/** What `extra` leaves out: the fields the gateway's envelope reserves, and `retryAfterSeconds`, which has its own. */
const ERROR_FIELDS: ReadonlySet<string> = new Set(['message', 'type', 'code', 'param', 'permission', 'retryAfterSeconds']);

/** The control and auth planes' error envelope: `{ error: { code, message, param?, ...extra } }`. */
export function parseApiError(json: unknown): ApiErrorView {
  const error = obj(obj(json)['error']);
  return {
    code: strOrNull(error['code']),
    message: str(error['message'], 'request failed'),
    param: strOrNull(error['param']),
    retryAfterSeconds: numOrNull(error['retryAfterSeconds']),
    extra: Object.fromEntries(Object.entries(error).filter(([key]) => !ERROR_FIELDS.has(key))),
  };
}

/**
 * Plain words for the control plane's generic refusals, by code and then by
 * the gateway's own generic sentence for it. Only those sentences are
 * replaced: a refusal that already says something specific under the same
 * code (a cap reached, a workspace paused, a model not allowed) is shown as
 * the gateway words it.
 */
export const CONTROL_COPY: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  permission_denied: {
    'this principal lacks the permission this route requires': "You don't have permission to do this here. Ask an administrator if you need to.",
    'this principal may not read this list': "You don't have permission to see this list.",
    'this principal kind may not use this route': 'Only a person signed in to their own account can do this.',
  },
  grant_not_permitted: {
    'acting on this user needs every grant they hold': "You can't act on this person: they hold access you don't.",
    'only a principal holding every grant of a management key can change it': "You can't change this admin key: it can do things you can't.",
    'a management key cannot hold grants its minter lacks': "An admin key can't be given more than you can do yourself.",
    'this invite would hand out authority this principal does not hold': "You can't invite someone into access you don't hold yourself.",
  },
  session_required: {
    'this route needs a signed-in session, not a bearer credential': "Only a person signed in with their own account can do this. A key can't, even one signed in to the dashboard.",
  },
  not_found: { 'not found': 'Not found: it may have been removed, or it is outside what you can see.' },
  review_stale: { 'something changed since this review; check the refreshed review and acknowledge it': 'Something changed since you reviewed this. Check the refreshed review, then confirm it again.' },
  plan_stale: { 'what this person holds changed since the plan was reviewed; review it again': 'What this person holds changed since you reviewed the plan. Review it again.' },
  budget_window_ended: {
    'the window this adjustment names has ended, so nothing was adjusted; read the budget again and send it for the window it counts now':
      'Its window ended before this reached the gateway, so nothing was given back. Close this and reset it again to give back what the new window has counted.',
  },
  access_store_unavailable: { 'the access store could not be read or written': 'The gateway could not reach its access store. Try again in a moment.' },
  rate_limited: { 'request rate limited': 'Too many requests. Wait a moment and try again.' },
};

/**
 * What a person reads when the control plane refuses a request: plain words
 * for the gateway's generic refusals (`CONTROL_COPY`), the gateway's own
 * sentence for every other, and, for a reply that is not the gateway's (a
 * proxy's error page, an empty body), the status it came back with. The
 * error's code travels beside it, so a page still acts on that.
 */
export function controlErrorText(status: number, json: unknown): string {
  const error = obj(obj(json)['error']);
  const message = typeof error['message'] === 'string' && error['message'].trim() !== '' ? error['message'] : null;
  if (message === null) return `The request failed (${status}) and no reason came back. Try again in a moment.`;
  const code = strOrNull(error['code']);
  const words = code !== null && Object.hasOwn(CONTROL_COPY, code) ? CONTROL_COPY[code]! : {};
  return Object.hasOwn(words, message) ? words[message]! : message;
}

/**
 * A reply's body read tolerantly: its JSON, or null when it is empty or not
 * JSON (error bodies need not be), and the error envelope that JSON carries.
 */
export function parseReply(text: string): { readonly json: unknown; readonly error: ApiErrorView } {
  let json: unknown = null;
  try {
    json = text === '' ? null : JSON.parse(text);
  } catch {
    json = null;
  }
  return { json, error: parseApiError(json) };
}

/**
 * The refusals a sign-in plane reply carries that the `#auth_error=`
 * vocabulary does not: the plane's own, and an invite or reset link's.
 */
type SignInReplyCode = 'too_many_attempts' | 'link_expired' | 'invite_revoked' | 'email_taken' | 'insecure_transport' | 'personal_token_not_accepted' | 'csrf_failed' | 'sso_unavailable';

interface SignInCopyContext {
  readonly provider: string;
  readonly retryAfterSeconds: number | null;
}

function tooManyAttempts({ retryAfterSeconds }: SignInCopyContext): string {
  const minutes = retryAfterSeconds === null ? null : Math.max(1, Math.ceil(retryAfterSeconds / 60));
  return minutes === null ? 'Too many attempts. Wait a little and try again.' : `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`;
}

/**
 * Words for every refusal. Keyed by the gateway's whole vocabulary, so a code
 * it adds does not compile here until it has words of its own. A reader is
 * told to try again only where that can work, and each line reads with or
 * without the provider's name: an `#auth_error=` arrives without one.
 */
const SIGN_IN_COPY: { readonly [code in SignInErrorCode | SignInReplyCode]: string | ((context: SignInCopyContext) => string) } = {
  invalid_credentials: "That email and password don't match an account.",
  throttled: tooManyAttempts,
  too_many_attempts: tooManyAttempts,
  sso_required: 'Sign in through your identity provider instead.',
  user_disabled: 'This account is disabled. Ask an administrator to enable it.',
  sso_email_unverified: ({ provider }) => `${provider} did not send a verified email address for the account you used, so it cannot sign in here. Ask an administrator to check what ${provider} sends here.`,
  sso_domain_not_allowed: ({ provider }) => `The organisation or email domain of the account you used at ${provider} is not allowed to sign in here.`,
  sso_no_role: ({ provider }) => `You signed in with ${provider}, but none of your groups grant access to this gateway. Ask an administrator to add you.`,
  sso_account_exists: ({ provider }) => `Sign in with your password, then connect ${provider} from Account → Profile & sign-in.`,
  sso_no_account: 'There is no account for that sign-in yet. Ask an administrator for an invite.',
  sso_deprovisioned: 'Your access to this gateway was removed. Ask an administrator if you need it back.',
  sso_groups_overage: ({ provider }) =>
    `You belong to too many groups for ${provider} to list them at sign-in, so this gateway cannot work out your access. Ask an administrator to limit the groups ${provider} sends here, or to invite you.`,
  sso_groups_missing: ({ provider }) =>
    `${provider} did not say which groups you belong to, so this gateway cannot work out your access. Ask an administrator to check the groups ${provider} sends here.`,
  sso_failed: 'Single sign-on did not complete. Try again, or use another way to sign in.',
  sso_unavailable: 'Single sign-on did not complete. Try again, or use another way to sign in.',
  invalid_link: 'This link has expired or was already used. Ask for a new one.',
  link_expired: 'This link has expired or was already used. Ask for a new one.',
  // A used link is refused as revoked too, so the words cover both.
  invite_revoked: 'This invite was withdrawn or already used. Ask for a new one.',
  email_taken: 'An account already uses this email address. Sign in with it instead, or ask for an invite to another address.',
  reauth_identity_mismatch: ({ provider }) => `The account you used at ${provider} is not the one linked to you. Sign in there as yourself, then confirm it's you again.`,
  reauth_auth_time_missing: ({ provider }) => `${provider} did not say when you last signed in, or gave a time ahead of this gateway's clock, so this gateway cannot confirm it's you. Ask an administrator to set ${provider} up to say so, and to check both clocks.`,
  reauth_auth_time_stale: ({ provider }) => `${provider} says you last signed in there too long ago. Sign out of ${provider}, sign in there again, then confirm it's you again.`,
  insecure_transport: 'Passwords are only accepted over https. Open this gateway at its https address.',
  personal_token_not_accepted: 'A personal access token is for scripts. Sign in as yourself instead.',
  csrf_failed: 'This page could not prove where it came from. Reload it and try again.',
};

/**
 * Microcopy for the sign-in refusals the card shows, whether they arrive as a
 * reply or as `#auth_error=` from an identity provider's round trip. A code
 * this build does not know (a newer gateway's) gets a generic line, never the
 * raw code.
 */
export function signInErrorMessage(code: string | null, context: { readonly provider?: string; readonly retryAfterSeconds?: number | null } = {}): string {
  const copy = code !== null && Object.hasOwn(SIGN_IN_COPY, code) ? SIGN_IN_COPY[code as keyof typeof SIGN_IN_COPY] : undefined;
  if (copy === undefined) return 'Sign-in did not work. Try again.';
  return typeof copy === 'string' ? copy : copy({ provider: context.provider ?? 'your identity provider', retryAfterSeconds: context.retryAfterSeconds ?? null });
}

// ── URL fragments ────────────────────────────────────────────────────────────

export type AuthFragment =
  | { readonly kind: 'invite'; readonly token: string }
  | { readonly kind: 'reset'; readonly token: string }
  | { readonly kind: 'auth_error'; readonly code: string }
  | { readonly kind: 'step_up_confirmed' };

/**
 * An invite, reset link, sign-in error or confirmed step-up arrives in the
 * URL fragment, which a browser never sends to a server. The page reads it
 * once and strips it from the address bar before it makes any request.
 */
export function parseAuthFragment(hash: string): AuthFragment | null {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  const eq = raw.indexOf('=');
  if (eq <= 0) return null;
  const name = raw.slice(0, eq);
  let value: string;
  try {
    value = decodeURIComponent(raw.slice(eq + 1));
  } catch {
    return null;
  }
  if (value === '' || value.length > 512) return null;
  if (name === 'invite') return { kind: 'invite', token: value };
  if (name === 'reset') return { kind: 'reset', token: value };
  if (name === 'auth_error') return /^[a-z][a-z0-9_]{0,63}$/.test(value) ? { kind: 'auth_error', code: value } : null;
  if (name === 'step_up') return value === 'confirmed' ? { kind: 'step_up_confirmed' } : null;
  return null;
}

// ── Parsers ──────────────────────────────────────────────────────────────────

const PRINCIPAL_KINDS: readonly PrincipalKind[] = ['master', 'management_key', 'user'];

/** The gateway's own password minimum until an Owner raises it. */
const DEFAULT_MIN_PASSWORD_LENGTH = 8;

function parseMethod(value: unknown): AuthMethodView | null {
  const o = obj(value);
  if (o['type'] === 'oidc' && typeof o['id'] === 'string') return { type: 'oidc', id: o['id'], displayName: str(o['displayName'], o['id']) };
  if (o['type'] === 'password') return { type: 'password', breakGlassOnly: o['breakGlassOnly'] === true, minLength: num(o['minLength'], DEFAULT_MIN_PASSWORD_LENGTH) };
  if (o['type'] === 'bearer') {
    const accepts = strings(o['accepts']).filter((entry): entry is 'management_key' | 'master_key' => entry === 'management_key' || entry === 'master_key');
    return { type: 'bearer', accepts };
  }
  return null;
}

/** The sign-in discovery document, or null for anything else. */
export function parseAuthConfig(json: unknown): AuthConfigView | null {
  if (!isObject(json) || json['object'] !== 'auth_config') return null;
  const methods = list(json['methods']).map(parseMethod).filter((method): method is AuthMethodView => method !== null);
  return {
    methods,
    ssoRequired: json['ssoRequired'] === true,
    firstRun: json['firstRun'] === true,
    csrfHeader: str(obj(json['session'])['csrfHeader'], 'X-TOKEDEX-CSRF'),
  };
}

/**
 * The discovery document as this page knows it now. Discovery is read again
 * only when a sign-in card is about to show, so once a person has signed in
 * here (the first account was just made, or an invite accepted) it is no
 * longer a first run, whatever the last read said.
 */
export function withPersonSeen(config: AuthConfigView, seen: boolean): AuthConfigView {
  return seen && config.firstRun ? { ...config, firstRun: false } : config;
}

/**
 * The install's password minimum, from the password method the sign-in plane
 * offers, since that is the length the gateway refuses below and an Owner can
 * raise it. Null with no password sign-in offered: the minimum is not known
 * here then, and nothing should name a wrong one.
 */
export function minPasswordLength(config: Pick<AuthConfigView, 'methods'>): number | null {
  const method = config.methods.find((entry) => entry.type === 'password');
  return method === undefined ? null : method.minLength;
}

/** A password's length as the gateway counts it: code points, after NFKC. */
export function passwordLength(password: string): number {
  return [...password.normalize('NFKC')].length;
}

/** Whether a new password is still shorter than the install's minimum, the one rule the dashboard can check as the gateway does. */
export function passwordTooShort(config: Pick<AuthConfigView, 'methods'>, password: string): boolean {
  const min = minPasswordLength(config);
  return min !== null && passwordLength(password) < min;
}

/**
 * The hint under a field that asks for a new password, with `more` after it:
 * every rule the gateway holds a new password to, before anyone types one,
 * so a refusal is never the first anyone hears of a rule.
 */
export function passwordHint(config: Pick<AuthConfigView, 'methods'>, more = ''): string {
  const min = minPasswordLength(config);
  const rules = min === null ? 'Not a common password, your name or your email.' : `At least ${min} characters, and not a common password, your name or your email.`;
  return [rules, more].filter((part) => part !== '').join(' ');
}

/** A link that only opens on the machine that made it: no `TOKEDEX_PUBLIC_URL`, and the dashboard open at a loopback address. */
export function loopbackLink(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '[::1]';
  } catch {
    return false;
  }
}

/** What `GET /auth/v1/config` says about the gateway serving the dashboard. */
export type AuthConfigProbe =
  | { readonly state: 'user-management'; readonly config: AuthConfigView }
  | { readonly state: 'absent' }
  | { readonly state: 'unreachable' };

/**
 * A gateway without user management (the Python and Rust gateways) has no
 * such route and answers 404: today's master-key sign-in. Anything else that
 * is not the discovery document (no reply, a 5xx, a refusal, a body that is
 * not JSON) says nothing either way, so it is never read as "no user
 * management": the dashboard does not send the master key on it.
 *
 * `status` is null when no reply came; `json` is undefined when the body is not JSON.
 */
export function readAuthConfigProbe(status: number | null, json: unknown): AuthConfigProbe {
  if (status === 404) return { state: 'absent' };
  const config = status !== null && status >= 200 && status < 300 ? parseAuthConfig(json) : null;
  return config === null ? { state: 'unreachable' } : { state: 'user-management', config };
}

function parsePrincipal(value: unknown): PrincipalSummary | null {
  if (!isObject(value)) return null;
  return {
    kind: oneOf(value['kind'], PRINCIPAL_KINDS, 'user'),
    id: strOrNull(value['id']),
    name: str(value['name']),
    breakGlass: value['breakGlass'] === true,
  };
}

export function parseSession(value: unknown): SessionView {
  const o = obj(value);
  const client = obj(o['client']);
  return {
    id: str(o['id']),
    kind: oneOf(o['kind'], PRINCIPAL_KINDS, 'user'),
    method: str(o['method']),
    createdAt: str(o['createdAt']),
    authenticatedAt: str(o['authenticatedAt']),
    lastSeenAt: str(o['lastSeenAt']),
    idleExpiresAt: str(o['idleExpiresAt']),
    absoluteExpiresAt: str(o['absoluteExpiresAt']),
    stepUpUntil: strOrNull(o['stepUpUntil']),
    client: { agent: strOrNull(client['agent']), ipPrefix: strOrNull(client['ipPrefix']) },
    current: o['current'] === true,
  };
}

/** Any reply that starts, rotates or reads a session carries its CSRF token. */
export function parseSessionEstablished(json: unknown): SessionEstablished {
  const o = expectObject(json, 'session');
  const csrfToken = o['csrfToken'];
  if (typeof csrfToken !== 'string' || csrfToken === '') throw new UserManagementShapeError('session');
  return {
    principal: parsePrincipal(o['principal']) ?? (isObject(o['user']) ? userPrincipal(o['user']) : null),
    session: isObject(o['session']) ? parseSession(o['session']) : null,
    csrfToken,
  };
}

function userPrincipal(user: Json): PrincipalSummary {
  return { kind: 'user', id: strOrNull(user['id']), name: str(user['displayName']), breakGlass: user['breakGlass'] === true };
}

export function parseSessionList(json: unknown): readonly SessionView[] {
  return list(expectObject(json, 'session list')['data']).map(parseSession);
}

export function parseMe(json: unknown): MeView {
  const o = expectObject(json, '/control/v1/me');
  const selfServe = o['selfServe'];
  return {
    kind: oneOf(o['kind'], PRINCIPAL_KINDS, 'user'),
    id: strOrNull(o['id']),
    name: str(o['name']),
    breakGlass: o['breakGlass'] === true,
    via: str(o['via']),
    permissions: strings(o['permissions']),
    installPermissions: strings(o['installPermissions']),
    grants: parseGrants(o['grants']),
    csrfToken: strOrNull(o['csrfToken']),
    stepUpUntil: strOrNull(o['stepUpUntil']),
    selfServe: selfServe === 'direct' || selfServe === 'none' ? selfServe : null,
  };
}

/**
 * Whether the principal holds a permission somewhere, or with `install`
 * install-wide: what a page that reads a list served only to unscoped
 * readers (the audit log, the trace list) asks before it links there. The
 * master key holds every one everywhere; an unread principal holds none.
 */
export function meHolds(me: Pick<MeView, 'kind' | 'permissions' | 'installPermissions'> | null, permission: string, where: 'anywhere' | 'install' = 'anywhere'): boolean {
  if (me === null) return false;
  return me.kind === 'master' || (where === 'install' ? me.installPermissions : me.permissions).includes(permission);
}

/** What a permission is held over: a key's workspace and holder, or a person. Neither is the install itself. */
export interface PermissionResource {
  readonly workspaceId?: string | null;
  readonly userId?: string | null;
}

/**
 * Whether the principal holds a permission over one resource, as the
 * gateway's gate judges it: a statement covers the resource when the
 * statement's workspaces include the resource's, and its people (`userIds`,
 * narrowed to the principal by `self`) include the resource's. So a developer
 * manages their own keys and nobody else's, a workspace admin reaches only
 * their workspace, and an org viewer's grant over their own access tokens
 * reaches no admin key. `self` names a person: `/me` does not say whose an
 * admin key is, so a key principal's `self` statements cover nothing here.
 */
export function meAllows(me: Pick<MeView, 'kind' | 'id' | 'grants'> | null, permission: string, resource: PermissionResource): boolean {
  if (me === null) return false;
  if (me.kind === 'master') return true;
  const self = me.kind === 'user' ? me.id : null;
  return (me.grants ?? []).some((statement) => {
    if (!statement.permissions.includes(permission)) return false;
    const scope = statement.scope;
    if (scope['workspaceIds'] !== undefined && (resource.workspaceId == null || !strings(scope['workspaceIds']).includes(resource.workspaceId))) return false;
    let people = scope['userIds'] === undefined ? undefined : strings(scope['userIds']);
    if (scope['self'] === true) {
      if (self === null) return false;
      people = people === undefined ? [self] : people.filter((id) => id === self);
    }
    return people === undefined || (resource.userId != null && people.includes(resource.userId));
  });
}

/**
 * Who the principal is and what `/me` says they hold, as one string that
 * changes when their grants do; empty before `/me` is read. Its CSRF token
 * and step-up deadline grant nothing, so confirming it is them changes
 * nothing here.
 */
export function grantsDigest(me: Pick<MeView, 'kind' | 'id' | 'permissions' | 'installPermissions' | 'grants'> | null): string {
  return me === null ? '' : JSON.stringify([me.kind, me.id, me.permissions, me.installPermissions, me.grants]);
}

/**
 * What a read whose reply says what the reader may do is keyed by: what it
 * reads, and the grants (`grantsDigest`) it is read under, so it is read
 * again when either changes.
 */
export function capabilityReadKey(url: string, grants: string): string {
  return `${grants}\n${url}`;
}

/**
 * What `useLoaded` reads under: `key`, or nothing while there is no request,
 * so a request that appears under a key that has not changed (one naming the
 * page, not whether it may be read yet) is read when it appears.
 */
export function loadedReadKey(spec: { readonly url: string } | null, key: string): string | null {
  return spec === null ? null : key;
}

/**
 * A read's value when it was read for `spec`, else null. A read for a new
 * request keeps the last one's value until its own lands; that value is never
 * this request's, so another workspace's reply is not shown as the selected
 * one's, nor kept as it when the selected one's read fails.
 */
export function valueReadFor<T>(spec: { readonly url: string } | null, read: { readonly value: T | null; readonly valueKey: string | null }): T | null {
  return spec !== null && read.valueKey === spec.url ? read.value : null;
}

/**
 * The key a read a page repeats on its own is made under: its URL, and how
 * many times it was read again of its own accord (an inbox at each of the
 * badge's checks, a delivery history while a send is under way), so each
 * repeat is a read of its own.
 */
export function recheckReadKey(url: string, checks: number): string {
  return `${checks}\n${url}`;
}

/** Whether a read under `key` (`recheckReadKey`) is of `url`, at whichever check. */
export function isReadOf(key: string | null, url: string): boolean {
  return key !== null && key.slice(key.indexOf('\n') + 1) === url;
}

/**
 * What a read under `key` sends, after one under `previous`: a repeat of the
 * same read, only the check moved on, says so (`passiveRead`), so a page
 * left open still signs out when idle; the first read, another page, and a
 * read asked for again (a reload, under the same key) are the reader's own.
 */
export function recheckRequest(spec: RequestSpec, key: string, previous: string | null): RequestSpec {
  return previous !== null && previous !== key && isReadOf(previous, spec.url) ? passiveRead(spec) : spec;
}

/**
 * A read whose reply says what the reader may do (a workspace's `access`, a
 * person's `manageable`), as far as a page may offer controls from it: the
 * value read under `key` (`capabilityReadKey`), while the latest read that
 * completed did not fail (`failed`, which a Retry under way keeps until it
 * succeeds); else nothing. A value read for something else, or before the
 * reader's grants changed, or kept from before a read that was refused,
 * offers no control, since the gateway may now refuse what those controls do.
 * One read before the page knew the reader's grants still holds when they
 * arrive, for the gateway judged it by the same ones: withheld, it would take
 * away what the person had begun with it.
 */
export function capabilityValue<T>(read: { readonly value: T | null; readonly valueKey: string | null; readonly failed: boolean }, key: string): T | null {
  const beforeGrants = capabilityReadKey(key.slice(key.indexOf('\n') + 1), grantsDigest(null));
  return !read.failed && (read.valueKey === key || read.valueKey === beforeGrants) ? read.value : null;
}

const TIERS: readonly IdentityTier[] = ['solo', 'team', 'enterprise'];

export function parseFeatures(json: unknown): FeaturesView {
  const o = expectObject(json, '/control/v1/features');
  const block = o['workspaces'];
  // Every page reads its stage from the workspaces block: one that is missing
  // or has no stage is a reply this dashboard does not understand.
  if (o['object'] !== 'features' || !isObject(block) || typeof block['stage'] !== 'string') throw new UserManagementShapeError('/control/v1/features');
  const workspaces: Record<string, boolean | number | string> = {};
  for (const [name, value] of Object.entries(block)) {
    if (typeof value === 'boolean' || typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) workspaces[name] = value;
  }
  const store = obj(o['accessStore']);
  return {
    // An unknown tier discloses the least: solo.
    identityTier: oneOf(o['identityTier'], TIERS, 'solo'),
    workspaces,
    accessStore: {
      backend: str(store['backend']),
      replicated: store['replicated'] === true,
      propagationBoundMs: numOrNull(store['propagationBoundMs']),
      snapshotAgeMs: num(store['snapshotAgeMs']),
    },
  };
}

/** The features document and the principal, as a signed-in page reads them. */
export interface SessionReads {
  /** Null when it could not be read. */
  readonly features: FeaturesView | null;
  readonly me: MeView | null;
  /** Why either could not be read, or empty. */
  readonly error: string;
}

/**
 * Reads both together. Neither a refused request nor a reply of the wrong
 * shape escapes: it becomes the error the page shows with a retry, instead
 * of a page that waits for them forever.
 */
export async function readSessionContext(request: (spec: RequestSpec) => Promise<unknown>): Promise<SessionReads> {
  const [features, me] = await Promise.allSettled([
    request(controlRequests.features()).then(parseFeatures),
    request(controlRequests.me()).then(parseMe),
  ]);
  const failed = [features, me].find((read): read is PromiseRejectedResult => read.status === 'rejected');
  return {
    features: features.status === 'fulfilled' ? features.value : null,
    me: me.status === 'fulfilled' ? me.value : null,
    error: failed === undefined ? '' : failed.reason instanceof Error ? failed.reason.message : String(failed.reason),
  };
}

function fidelityModes(value: unknown): readonly ('strict' | 'best_effort')[] {
  return strings(value).filter((mode): mode is 'strict' | 'best_effort' => mode === 'strict' || mode === 'best_effort');
}

function searchCapability(value: unknown) {
  return value === 'native' || value === 'translated' || value === 'cached' || value === 'cached-translated' || value === 'disabled' || value === 'incompatible'
    ? { codexSearch: value } as const : {};
}

export function parseCatalogueModels(json: unknown): readonly CatalogueModelView[] {
  return list(expectObject(json, '/control/v1/catalogue/models')['data'])
    .map(obj)
    .filter((model) => typeof model['id'] === 'string')
    .map((model) => {
      const kind = model['kind'];
      const profiles = model['clientProfiles'];
      return {
        id: str(model['id']),
        ...searchCapability(model['codexSearch']),
        clientDialects: strings(model['clientDialects']),
        ...(kind === 'group' || kind === 'model-group' || kind === 'custom' ? { kind } : {}),
        ...(profiles === undefined ? {} : { clientProfiles: Object.fromEntries(Object.entries(obj(profiles)).map(([dialect, value]) => {
          const profile = obj(value);
          return [dialect, {
            providerDialectIds: strings(profile['providerDialectIds']),
            ...(profile['inputModalities'] === undefined ? {} : { inputModalities: strings(profile['inputModalities']).filter((kind) => kind === 'image' || kind === 'file') }),
            reasoningEfforts: strings(profile['reasoningEfforts']),
            ...(profile['sharedReasoningEfforts'] === undefined ? {} : { sharedReasoningEfforts: strings(profile['sharedReasoningEfforts']) }),
            reasoningModes: strings(profile['reasoningModes']),
            ...(profile['reasoningSummaries'] === undefined ? {} : { reasoningSummaries: strings(profile['reasoningSummaries']) }),
            ...(profile['toolNamespaceModes'] === undefined ? {} : { toolNamespaceModes: fidelityModes(profile['toolNamespaceModes']) }),
            ...(profile['supportsScopedChatCaching'] === true ? { supportsScopedChatCaching: true as const } : {}),
            ...(typeof profile['maxToolDefinitions'] === 'number' && Number.isSafeInteger(profile['maxToolDefinitions']) && profile['maxToolDefinitions'] > 0 ? { maxToolDefinitions: profile['maxToolDefinitions'] } : {}),
            ...(profile['functionTools'] === false ? { functionTools: false as const } : {}),
            ...(profile['requiresExplicitToolChoice'] === true ? { requiresExplicitToolChoice: true as const } : {}),
            ...(profile['toolSearch'] === true ? { toolSearch: true as const } : {}),
            fidelityModes: fidelityModes(profile['fidelityModes']),
            ...(typeof profile['contextWindowTokens'] === 'number' && profile['contextWindowTokens'] > 0 ? { contextWindowTokens: profile['contextWindowTokens'] } : {}),
            ...(typeof profile['maxOutputTokens'] === 'number' && profile['maxOutputTokens'] > 0 ? { maxOutputTokens: profile['maxOutputTokens'] } : {}),
          }];
        })) }),
      };
    });
}

/** One model's setup efforts on one client dialect, as one key's calls reach its Group. */
export interface KeySetupEffortsView {
  readonly id: string;
  readonly clientDialect: string;
  readonly setupReasoningEfforts?: readonly string[];
  readonly codexSearch?: CodexSearch;
}

export function parseKeySetupEfforts(json: unknown): readonly KeySetupEffortsView[] {
  return list(expectObject(json, '/control/v1/inference-keys/:keyId/setup-efforts')['data'])
    .map(obj)
    .filter((row) => typeof row['id'] === 'string' && typeof row['clientDialect'] === 'string')
    .map((row) => ({
      id: str(row['id']), clientDialect: str(row['clientDialect']), ...searchCapability(row['codexSearch']),
      ...(row['setupReasoningEfforts'] === undefined ? {} : { setupReasoningEfforts: strings(row['setupReasoningEfforts']) }),
    }));
}

/**
 * The catalogue as one key's setups read it. The catalogue alone names only
 * the efforts every member shares; a key's own reach adds what its setups
 * may default from instead (`agentSetupEfforts`).
 */
export function withKeySetupEfforts(rows: readonly CatalogueModelView[], efforts: readonly KeySetupEffortsView[] | null): readonly CatalogueModelView[] {
  // A failed read leaves the key unverified. A successful read with no
  // Responses entry for a reviewed model means the key cannot reach it.
  if (efforts === null) return withoutKeySetupEfforts(rows);
  return rows.map(({ codexSearch: globalSearch, ...row }) => {
    const keyed = efforts.filter((effort) => effort.id === row.id);
    if (row.clientProfiles === undefined) return row;
    const profiles = { ...row.clientProfiles };
    for (const { clientDialect, setupReasoningEfforts } of keyed) {
      const profile = profiles[clientDialect];
      if (profile !== undefined && setupReasoningEfforts !== undefined) profiles[clientDialect] = { ...profile, setupReasoningEfforts };
    }
    const codexSearch = keyed.find((entry) => entry.clientDialect === 'openai.responses')?.codexSearch
      ?? (globalSearch === undefined ? undefined : 'incompatible');
    return { ...row, clientProfiles: profiles, ...(codexSearch === undefined ? {} : { codexSearch }) };
  });
}

/** The catalogue as it is without any key's setup efforts: what every member of each route shares. */
export function withoutKeySetupEfforts(rows: readonly CatalogueModelView[]): readonly CatalogueModelView[] {
  return rows.map(({ codexSearch: _previous, ...row }) => row.clientProfiles === undefined ? row : {
    ...row,
    clientProfiles: Object.fromEntries(Object.entries(row.clientProfiles).map(([dialect, { setupReasoningEfforts: _keyed, ...profile }]) => [dialect, profile])),
  });
}

/** What `/control/v1/permissions` says: the presets, and which permissions a grant may hold inside a scope. */
export interface PermissionCatalogView {
  readonly presets: readonly PermissionPresetView[];
  readonly scopable: ReadonlySet<string>;
}

export function parsePermissionCatalog(json: unknown): PermissionCatalogView {
  const o = expectObject(json, '/control/v1/permissions');
  const presets = list(o['presets']).map((value) => {
    const preset = obj(value);
    return { id: str(preset['id']), label: str(preset['label'], str(preset['id'])), description: str(preset['description']), permissions: strings(preset['permissions']), requiredScope: strOrNull(preset['requiredScope']) };
  });
  const scopable = new Set(list(o['permissions']).map(obj).filter((spec) => spec['scopable'] === true).map((spec) => str(spec['name'])));
  return { presets, scopable };
}

/** Where a key holds a preset: install-wide (`{}`), in some workspaces, or for some people there. */
export interface PresetScope {
  readonly workspaceIds?: readonly string[];
  readonly userIds?: readonly string[];
}

/** A preset as a principal may put it in a key, and where the key holds it. */
export interface FittedPreset {
  readonly preset: PermissionPresetView;
  /** Where the key holds it, as the choice says. */
  readonly scope: PresetScope;
  /**
   * The grants to send in place of the preset, when one scope cannot say what
   * the person holds: where a developer holds part of it for their own keys
   * only, the rest (the workspace itself, its budgets) stays workspace-wide.
   */
  readonly grants?: readonly GrantStatementView[];
}

/** The most ids one grant scope may name: the gateway refuses a key holding a longer list. */
const MAX_SCOPE_IDS = 64;

function inChunks<T>(items: readonly T[], size: number): readonly (readonly T[])[] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
  return out;
}

/**
 * The presets a principal may mint a management key from, each where the
 * principal holds every permission it names: the gateway refuses a key that
 * holds a grant its minter lacks. An install-wide preset is offered where it
 * is held install-wide. A personal access token can also carry a workspace
 * preset, in the workspaces where its person holds all of it, or, in those
 * where they hold some of it for their own keys only (a developer), confined
 * to them there: one choice for each, at most 64 workspaces to a choice. A
 * key nobody holds carries install-wide presets only.
 */
export function fitPresets(me: Pick<MeView, 'kind' | 'id' | 'grants' | 'installPermissions'> | null, catalog: PermissionCatalogView, personal: boolean): readonly FittedPreset[] {
  if (me === null) return [];
  const self = me.kind === 'user' ? me.id : null;
  const holds = (permission: string, resource: PermissionResource) => me.kind === 'master' || me.installPermissions.includes(permission) || meAllows(me, permission, resource);
  const workspaces = [...new Set((me.grants ?? []).flatMap((statement) => strings(statement.scope['workspaceIds'])))];
  const fitted: FittedPreset[] = [];
  for (const preset of catalog.presets) {
    if (preset.requiredScope === null) {
      if (preset.permissions.every((permission) => holds(permission, {}))) fitted.push({ preset, scope: {} });
      continue;
    }
    if (!personal || preset.requiredScope !== 'workspaceIds' || !preset.permissions.every((permission) => catalog.scopable.has(permission))) continue;
    const whole = workspaces.filter((workspaceId) => preset.permissions.every((permission) => holds(permission, { workspaceId })));
    for (const workspaceIds of inChunks(whole, MAX_SCOPE_IDS)) fitted.push({ preset, scope: { workspaceIds } });
    if (self === null) continue;
    const own = workspaces.filter((workspaceId) => !whole.includes(workspaceId) && preset.permissions.every((permission) => holds(permission, { workspaceId, userId: self })));
    for (const workspaceIds of inChunks(own, MAX_SCOPE_IDS)) {
      // What they hold across all these workspaces stays workspace-wide; the rest is theirs only.
      const wide = preset.permissions.filter((permission) => workspaceIds.every((workspaceId) => holds(permission, { workspaceId })));
      const narrow = preset.permissions.filter((permission) => !wide.includes(permission));
      const scope = { workspaceIds, userIds: [self] };
      fitted.push({ preset, scope, grants: [...(wide.length === 0 ? [] : [{ permissions: wide, scope: { workspaceIds } }]), { permissions: narrow, scope }] });
    }
  }
  return fitted;
}

/**
 * The choice a drawer starts on, the least a key from these may do: Viewer,
 * else Workspace viewer, else the one that manages fewest things.
 */
export function leastPreset(fitted: readonly FittedPreset[]): FittedPreset | undefined {
  const manages = (entry: FittedPreset) => entry.preset.permissions.filter((permission) => permission.endsWith('.manage')).length;
  return (
    fitted.find((entry) => entry.preset.id === 'viewer') ??
    fitted.find((entry) => entry.preset.id === 'workspace-viewer') ??
    [...fitted].sort((left, right) => manages(left) - manages(right) || left.preset.permissions.length - right.preset.permissions.length)[0]
  );
}

/** Where a fitted preset reaches, in words: "Everywhere", "In Search and Support", "Yours only, in Search". */
export function presetReachText(scope: PresetScope, workspaceName: (workspaceId: string) => string): string {
  const places = scope.workspaceIds ?? [];
  if (places.length === 0) return 'Everywhere';
  const named = places.map(workspaceName);
  const where = named.length === 1 ? named[0]! : `${named.slice(0, -1).join(', ')} and ${named.at(-1)!}`;
  return scope.userIds !== undefined ? `Yours only, in ${where}` : `In ${where}`;
}

const KEY_STATUSES: readonly KeyServerStatus[] = ['active', 'disabled', 'revoked', 'expired', 'awaiting_pickup'];

function parseOwner(value: unknown): KeyOwnerView {
  const o = obj(value);
  return {
    kind: oneOf(o['kind'], ['personal', 'service', 'none'] as const, 'none'),
    userId: strOrNull(o['userId']),
    workspaceId: strOrNull(o['workspaceId']),
  };
}

function parseSecret(value: unknown): KeySecretView {
  const o = obj(value);
  return {
    generation: num(o['generation']),
    state: oneOf(o['state'], ['current', 'grace', 'retired'] as const, 'retired'),
    createdAt: strOrNull(o['createdAt']),
    notAfter: strOrNull(o['notAfter']),
    lastUsedAt: strOrNull(o['lastUsedAt']),
  };
}

/** A grant list as the gateway sends it (a management key's, the principal's own); null when there is none. */
function parseGrants(value: unknown): readonly GrantStatementView[] | null {
  return Array.isArray(value) ? value.map((grant) => ({ permissions: strings(obj(grant)['permissions']), scope: obj(obj(grant)['scope']) })) : null;
}

export function parseKey(value: unknown): KeyView {
  const o = expectObject(value, 'key');
  if (typeof o['id'] !== 'string') throw new UserManagementShapeError('key');
  const heldBy = isObject(o['heldBy']) ? { userId: strOrNull(o['heldBy']['userId']), label: strOrNull(o['heldBy']['label']) } : null;
  const createdBy = isObject(o['createdBy']) ? { kind: str(o['createdBy']['kind']), id: strOrNull(o['createdBy']['id']) } : null;
  return {
    type: o['object'] === 'management_key' ? 'management' : 'inference',
    id: o['id'],
    name: str(o['name']),
    description: strOrNull(o['description']),
    preview: str(o['preview']),
    status: oneOf(o['status'], KEY_STATUSES, 'active'),
    owner: parseOwner(o['owner']),
    allowedModels: Array.isArray(o['allowedModels']) ? strings(o['allowedModels']) : null,
    allowedProviders: Array.isArray(o['allowedProviders']) ? strings(o['allowedProviders']) : null,
    grants: parseGrants(o['grants']),
    preset: strOrNull(o['preset']),
    rpm: numOrNull(obj(o['limits'])['rpm']),
    tags: strings(o['tags']),
    heldBy,
    createdAt: strOrNull(o['createdAt']),
    createdBy,
    expiresAt: strOrNull(o['expiresAt']),
    disabledAt: strOrNull(o['disabledAt']),
    revokedAt: strOrNull(o['revokedAt']),
    revokedReason: strOrNull(o['revokedReason']),
    lastUsedAt: strOrNull(o['lastUsedAt']),
    secrets: list(o['secrets']).map(parseSecret),
  };
}

export function parseKeyList(json: unknown): KeyListView {
  const o = expectObject(json, 'key list');
  return { data: list(o['data']).map(parseKey), next: strOrNull(obj(o['page'])['next']) };
}

/** One adjustment, as a mint and a key preview both report it. */
export function parseAdjustment(value: unknown): KeyAdjustmentView {
  const entry = obj(value);
  return { field: str(entry['field']), from: entry['from'] ?? null, to: entry['to'] ?? null, reason: str(entry['reason']) };
}

/** A mint, rotation or pickup. The token is carried in memory only by whoever shows it. */
export function parseMintedKey(json: unknown): MintedKeyView {
  const o = expectObject(json, 'minted key');
  return {
    ...parseKey(o),
    token: strOrNull(o['token']),
    shownOnce: strOrNull(o['shownOnce']),
    adjustments: list(o['adjustments']).map(parseAdjustment),
  };
}

function parseAssignment(value: unknown): RoleAssignmentView {
  const o = obj(value);
  const scope: Record<string, string> = {};
  for (const [name, entry] of Object.entries(obj(o['scope']))) if (typeof entry === 'string') scope[name] = entry;
  return { id: str(o['id']), role: str(o['role']), scope, source: str(o['source']), providerId: strOrNull(o['providerId']), expiresAt: strOrNull(o['expiresAt']), changeable: o['changeable'] === true };
}

function parseIdentity(value: unknown): UserIdentityView {
  const o = obj(value);
  return {
    id: str(o['id']),
    providerId: str(o['providerId']),
    displayName: strOrNull(o['displayName']),
    issuerHost: str(o['issuerHost']),
    linkedAt: strOrNull(o['linkedAt']),
    status: str(o['status'], 'linked'),
    authoritative: typeof o['authoritative'] === 'boolean' ? o['authoritative'] : null,
  };
}

const USER_STATUSES: readonly UserStatus[] = ['active', 'disabled', 'deprovisioned'];

export function parseUser(value: unknown): UserView {
  const o = expectObject(value, 'user');
  if (typeof o['id'] !== 'string') throw new UserManagementShapeError('user');
  return {
    id: o['id'],
    email: str(o['email']),
    emailVerified: o['emailVerified'] === true,
    displayName: str(o['displayName']),
    status: oneOf(o['status'], USER_STATUSES, 'active'),
    breakGlass: o['breakGlass'] === true,
    via: str(o['via']),
    createdAt: strOrNull(o['createdAt']),
    assignments: list(o['assignments']).map(parseAssignment),
    identities: Array.isArray(o['identities']) ? o['identities'].map(parseIdentity) : null,
    lastSignInAt: strOrNull(o['lastSignInAt']),
    lastSignInMethod: strOrNull(o['lastSignInMethod']),
    manageable: o['manageable'] === true,
    signInManageable: o['signInManageable'] === true,
    managedBy: parseManagedBy(o['managedBy']),
  };
}

function parseManagedBy(value: unknown): ManagedByView | null {
  if (!isObject(value) || typeof value['providerId'] !== 'string') return null;
  return { providerId: value['providerId'], recordId: str(value['recordId']), idpActive: value['idpActive'] === true, localHold: value['localHold'] === true, removed: value['removed'] === true };
}

/** Whether a provider provisions this person over SCIM now: their name and address are changed there. */
export function provisioned(user: Pick<UserView, 'managedBy'>): boolean {
  return user.managedBy !== null && !user.managedBy.removed;
}

export function parseUserList(json: unknown): UserListView {
  const o = expectObject(json, 'user list');
  return { data: list(o['data']).map(parseUser), next: strOrNull(obj(o['page'])['next']) };
}

export function parseIdentityList(json: unknown): readonly UserIdentityView[] {
  return list(expectObject(json, 'identity list')['data']).map(parseIdentity);
}

export function parseRelease(json: unknown): ReleaseView {
  const o = expectObject(json, '/control/v1/release');
  if (o['object'] !== 'release' || typeof o['version'] !== 'string') throw new UserManagementShapeError('/control/v1/release');
  const catalogue = o['catalogue'];
  const launcher = o['launcher'];
  const cliVersion = isObject(launcher) ? launcher['cliVersion'] : undefined;
  const previous = isObject(launcher) ? launcher['previous'] : undefined;
  const managed = stableGatewayVersion(cliVersion) && stableGatewayVersion(o['version'])
    && (previous === undefined || previous === 'upgraded');
  return {
    version: o['version'],
    ...(managed ? { launcher: { cliVersion, ...(previous === undefined ? {} : { previous }) } } : {}),
    catalogueRevision: isObject(catalogue) ? strOrNull(catalogue['revision']) : null,
    releaseRevision: isObject(catalogue) ? strOrNull(catalogue['releaseRevision']) : null,
    isReleaseCatalogue: isObject(catalogue) && catalogue['isReleaseCatalogue'] === true,
    update: parseReleaseUpdate(o['update']),
  };
}

const RELEASE_PAGE = 'https://github.com/ArtificialAnalysis/Tokedex/releases/tag/v';

/** Anything but a whole, named newer release reads as not known, so the page never shows a link it was not meant to. */
function parseReleaseUpdate(value: unknown): ReleaseUpdateView {
  const unknown = { state: 'unknown', latest: null, url: null, catalogue: null, checkedAt: null } as const;
  if (!isObject(value) || typeof value['state'] !== 'string') return unknown;
  const stamp = value['checkedAt'];
  const checkedAt = typeof stamp === 'number' && Number.isSafeInteger(stamp) && stamp > 0 && Number.isFinite(new Date(stamp).getTime()) ? stamp : null;
  if (value['state'] === 'current') return { ...unknown, state: 'current', checkedAt };
  if (value['state'] !== 'available') return { ...unknown, state: value['state'] };
  const latest = value['latest'];
  if (typeof latest !== 'string' || !/^\d+\.\d+\.\d+$/u.test(latest) || value['url'] !== `${RELEASE_PAGE}${latest}`) return unknown;
  return { state: 'available', latest, checkedAt, url: `${RELEASE_PAGE}${latest}`, catalogue: value['catalogue'] === 'known' ? 'known' : 'check' };
}

export function parseProfile(json: unknown): ProfileView {
  const o = expectObject(json, '/control/v1/profile');
  if (o['kind'] === 'master') return { kind: 'master', accountsExist: o['accountsExist'] !== false, breakGlass: o['breakGlass'] === true };
  if (o['kind'] === 'management_key') return { kind: 'management_key', id: str(o['id']) };
  return {
    kind: 'user',
    user: parseUser(o['user']),
    hasPassword: o['hasPassword'] === true,
    mayHoldPassword: o['mayHoldPassword'] === true,
    stepUpByPassword: o['stepUpByPassword'] === true,
    stepUpUntil: strOrNull(o['stepUpUntil']),
  };
}

const INVITE_STATES: readonly InviteState[] = ['pending', 'used', 'expired', 'revoked'];

export function parseInvite(value: unknown): InviteView {
  const o = expectObject(value, 'invite');
  return {
    id: str(o['id']),
    email: strOrNull(o['email']),
    targetLabel: str(o['targetLabel']),
    adminGrade: o['adminGrade'] === true,
    status: oneOf(o['status'], INVITE_STATES, 'pending'),
    createdAt: strOrNull(o['createdAt']),
    expiresAt: strOrNull(o['expiresAt']),
    consumedBy: strOrNull(o['consumedBy']),
    url: strOrNull(o['url']),
  };
}

export function parseInviteList(json: unknown): readonly InviteView[] {
  return list(expectObject(json, 'invite list')['data']).map(parseInvite);
}

export function parseInviteTargets(json: unknown): readonly InviteTargetView[] {
  return list(expectObject(json, 'invite targets')['data']).map((value) => {
    const o = obj(value);
    return { target: o['target'], label: str(o['label']), description: strOrNull(o['description']), adminGrade: o['adminGrade'] === true };
  });
}

export function parseInviteInspect(json: unknown): InviteInspectView {
  const o = expectObject(json, 'invite');
  const methods = obj(o['methods']);
  return {
    inviter: str(o['inviter'], 'An administrator'),
    targetLabel: str(o['targetLabel']),
    email: strOrNull(o['email']),
    emailLocked: o['emailLocked'] === true,
    expiresAt: str(o['expiresAt']),
    password: methods['password'] === true,
    providers: list(methods['providers']).map(obj).map((provider) => ({ id: str(provider['id']), displayName: str(provider['displayName'], str(provider['id'])) })),
  };
}

export function parseResetInspect(json: unknown): ResetInspectView {
  const o = expectObject(json, 'reset link');
  return { emailMasked: str(o['emailMasked']), expiresAt: str(o['expiresAt']) };
}

export function parseResetLink(json: unknown): ResetLinkView {
  const o = expectObject(json, 'reset link');
  if (typeof o['url'] !== 'string') throw new UserManagementShapeError('reset link');
  return { url: o['url'], expiresAt: strOrNull(o['expiresAt']) };
}

const OFFBOARDING_ACTIONS: readonly OffboardingAction[] = ['revoke', 'transfer', 'rotate', 'keep'];
const OFFBOARDING_GRACES: readonly OffboardingGrace[] = ['now', '1h', '24h'];

function parseOffboardingRow(value: unknown): OffboardingRowView {
  const o = obj(value);
  const actions = strings(o['actions']).filter((action): action is OffboardingAction => (OFFBOARDING_ACTIONS as readonly string[]).includes(action));
  const graces = strings(o['graces']).filter((grace): grace is OffboardingGrace => (OFFBOARDING_GRACES as readonly string[]).includes(grace));
  // An old secret ends at once unless the gateway offers longer.
  const offered = graces.length === 0 ? (['now'] as const) : graces;
  return {
    keyId: str(o['keyId']),
    name: str(o['name']),
    type: o['type'] === 'management' ? 'management' : 'inference',
    lastUsedAt: strOrNull(o['lastUsedAt']),
    actions,
    defaultAction: oneOf(o['defaultAction'], OFFBOARDING_ACTIONS, actions[0] ?? 'revoke'),
    graces: offered,
    defaultGrace: oneOf(o['defaultGrace'], offered, 'now'),
    holdsSecret: o['holdsSecret'] === true,
    via: strOrNull(o['via']),
    holder: strOrNull(o['holder']),
  };
}

export function parseOffboardingPlan(json: unknown): OffboardingPlanView {
  const o = expectObject(json, 'offboarding plan');
  const targets = o['transferTargets'];
  // A plan missing its targets, roles or notes would offer no transfer, or
  // hide a role, rather than say the reply was not understood; and a target
  // is sent back as the key owner it names, so one without an owner is too.
  if (
    typeof o['planDigest'] !== 'string' ||
    !Array.isArray(targets) ||
    !Array.isArray(o['roles']) ||
    !Array.isArray(o['notes']) ||
    !targets.every((target) => isObject(target) && isObject(target['owner']))
  ) {
    throw new UserManagementShapeError('offboarding plan');
  }
  return {
    userId: str(o['userId']),
    planDigest: o['planDigest'],
    sessions: num(o['sessions']),
    personalKeys: list(o['personalKeys']).map(parseOffboardingRow),
    personalTokens: list(o['personalTokens']).map(parseOffboardingRow),
    automationKeys: list(o['automationKeys']).map(parseOffboardingRow),
    othersKeys: list(o['othersKeys']).map(parseOffboardingRow),
    pendingInvites: num(o['pendingInvites']),
    // The plan names a target's key owner `owner`; `to` is what the deprovision body sends back.
    transferTargets: targets.map(obj).map((target) => ({ label: str(target['label'], 'Transfer target'), to: parseOwner(target['owner']) })),
    roles: list(o['roles']).map(obj).map((entry) => ({
      role: str(entry['role']),
      workspaceName: strOrNull(entry['workspaceName']),
      source: str(entry['source'], 'manual'),
      providerId: strOrNull(entry['providerId']),
      expiresAt: strOrNull(entry['expiresAt']),
    })),
    notes: strings(o['notes']),
  };
}

export function parseRevealed(json: unknown): readonly RevealedTokenView[] {
  return list(obj(json)['revealed']).map(obj).filter((entry) => typeof entry['token'] === 'string').map((entry) => ({
    keyId: str(entry['keyId']),
    name: str(entry['name']),
    token: str(entry['token']),
    warning: strOrNull(entry['warning']),
  }));
}

export function parseSsoProviders(json: unknown): readonly SsoProviderView[] {
  return list(expectObject(json, 'identity providers')['data']).map(obj).map((o) => ({
    id: str(o['id']),
    displayName: str(o['displayName'], str(o['id'])),
    issuerHost: str(o['issuerHost']),
    enabled: o['enabled'] === true,
    jit: o['jit'] === true,
    authoritative: o['authoritative'] === true,
    allowedEmailDomains: strings(o['allowedEmailDomains']),
    redirectUri: strOrNull(o['redirectUri']),
    discoveryState: str(obj(o['discovery'])['state'], 'unknown'),
    scim: parseProviderScim(o['scim']),
  }));
}

function parseProviderScim(value: unknown): SsoProviderView['scim'] {
  if (!isObject(value)) return null;
  const removed = Array.isArray(value['removedUnjoined']) ? value['removedUnjoined'].filter(isObject).map((entry) => ({ id: str(entry['id']), userName: str(entry['userName']) })) : [];
  return { path: str(value['path']), waiting: num(value['waiting'], 0), conflicts: num(value['conflicts'], 0), removedUnjoined: removed };
}

export function parseIdentitySettings(json: unknown): IdentitySettingsView {
  const o = expectObject(json, 'identity settings');
  return {
    passwordLogin: o['passwordLogin'] !== false,
    ssoRequired: o['ssoRequired'] === true,
    minPasswordLength: num(o['minPasswordLength'], DEFAULT_MIN_PASSWORD_LENGTH),
    sessionIdleMinutes: num(o['sessionIdleMinutes'], 480),
    sessionAbsoluteHours: num(o['sessionAbsoluteHours'], 168),
    allowLocalPasswordForSsoUsers: o['allowLocalPasswordForSsoUsers'] === true,
    providers: num(o['providers']),
    warnings: strings(o['warnings']),
  };
}

function parseMoney(value: unknown): MoneyView | null {
  if (!isObject(value) || typeof value['amount'] !== 'string') return null;
  return { amount: value['amount'] };
}

const SCOPE_KINDS = ['key', 'member', 'user', 'workspace', 'org', 'model'] as const;
export const BUDGET_WINDOWS: readonly BudgetWindow[] = ['day', 'week', 'month', 'total'];

/** Who a budget may tell of its alerts, in the order the gateway lists them. */
export const BUDGET_ALERT_RECIPIENTS: readonly BudgetAlertRecipient[] = ['admins', 'person'];

function parseScope(value: unknown): SpendScopeView {
  const o = obj(value);
  return { kind: oneOf(o['kind'], SCOPE_KINDS, 'org'), id: str(o['id']) };
}

export function parseSubjectLimits(json: unknown): SubjectLimitsView {
  const o = expectObject(json, 'spend subject');
  const spend = obj(o['spend']);
  return {
    budgets: list(o['budgets']).map((value): SubjectBudgetView => {
      const b = obj(value);
      return {
        budgetId: str(b['budgetId']),
        scope: parseScope(b['scope']),
        window: oneOf(b['window'], BUDGET_WINDOWS, 'month'),
        appliesVia: str(b['appliesVia']),
        limit: parseMoney(b['limit']),
        spent: parseMoney(b['spent']),
        remaining: parseMoney(b['remaining']),
        resetsAt: strOrNull(b['resetsAt']),
        exceeded: b['exceeded'] === true,
        constraining: b['constraining'] === true,
      };
    }),
    spend: { day: parseMoney(spend['day']), week: parseMoney(spend['week']), month: parseMoney(spend['month']), total: parseMoney(spend['total']) },
    rateLimits: list(o['rateLimits']).map(obj).map((rule) => ({ perMinute: num(rule['perMinute']), burst: num(rule['burst']) })),
  };
}

/** A price card's rates per million tokens, as `GET /pricing` and a workspace's availability give them; null when it is not one. */
export function parsePriceRates(value: unknown): PricingRowView['price'] {
  if (!isObject(value) || typeof value['input'] !== 'string' || typeof value['output'] !== 'string') return null;
  return {
    input: value['input'],
    output: value['output'],
    ...(typeof value['cachedInput'] === 'string' ? { cachedInput: value['cachedInput'] } : {}),
    ...(typeof value['cacheWrite'] === 'string' ? { cacheWrite: value['cacheWrite'] } : {}),
    ...(typeof value['cacheWriteLong'] === 'string' ? { cacheWriteLong: value['cacheWriteLong'] } : {}),
  };
}

/** The prompt-cache rates a price may carry beside input and output. */
export type CacheRate = 'cachedInput' | 'cacheWrite' | 'cacheWriteLong';
export const CACHE_RATE_NAMES: readonly CacheRate[] = ['cachedInput', 'cacheWrite', 'cacheWriteLong'];

/** A price's rates in words, cache rates included where it sets them. */
export function ratesInWords(rates: PriceRatesView): string {
  const cache = ([['cachedInput', 'cached input'], ['cacheWrite', 'cache write'], ['cacheWriteLong', '1-hour cache write']] as const)
    .flatMap(([rate, words]) => (rates[rate] === undefined ? [] : [`${rates[rate]} ${words}`]));
  return `USD ${[`${rates.input} input`, `${rates.output} output`, ...cache].join(' / ')} per million tokens`;
}

// `rates` is reviewed when the catalogue reads an offering's list price from the provider's own page.
const REVIEWED_PRICE_FACTS = ['rates', 'cacheWriteLong', 'toolCalls', 'free'] as const;

export function parsePricing(json: unknown): PricingView {
  const o = expectObject(json, '/control/v1/pricing');
  const coverage = obj(o['coverage']);
  const month = obj(o['month']);
  return {
    catalogueRevision: strOrNull(o['catalogueRevision']),
    deployments: num(coverage['deployments']),
    priced: num(coverage['priced']),
    unpriced: strings(coverage['unpriced']),
    month: { windowStart: strOrNull(month['windowStart']), calls: num(month['calls']), unpricedCalls: num(month['unpricedCalls']), estimatedCalls: num(month['estimatedCalls']) },
    data: list(o['data']).map(obj).map((row) => {
      const override = isObject(row['override']) ? row['override'] : null;
      return {
        deploymentId: str(row['deploymentId']),
        provider: str(row['provider']),
        model: str(row['model']),
        source: strOrNull(row['source']),
        price: parsePriceRates(row['price']),
        free: row['free'] === true,
        catalogueCapturedAt: strOrNull(obj(obj(obj(row['catalogue'])['sources'])['rates'])['capturedAt']),
        catalogueReviewed: REVIEWED_PRICE_FACTS.flatMap((fact) => {
          const source = obj(obj(obj(row['catalogue'])['sources'])[fact]);
          const documentation = strOrNull(source['documentation']);
          const retrievedAt = strOrNull(source['retrievedAt']);
          return source['kind'] === 'reviewed' && documentation !== null && retrievedAt !== null ? [{ fact, documentation, retrievedAt }] : [];
        }),
        override: override === null ? null : { id: str(override['id']), free: override['free'] === true, note: strOrNull(override['note']) },
      };
    }),
    models: list(o['models'])
      .map(obj)
      .filter((model) => typeof model['id'] === 'string')
      .map((model) => ({ id: str(model['id']), kind: str(model['kind']), deploymentIds: strings(model['deploymentIds']) })),
  };
}

export function parseUnpricedUsage(json: unknown): UnpricedUsageView {
  const o = expectObject(json, '/control/v1/pricing/unpriced');
  return {
    retentionDays: num(o['retentionDays']),
    data: list(o['data']).map(obj).map((row) => {
      const usage = obj(row['usage']);
      const price = isObject(row['price']) ? row['price'] : null;
      return {
        provider: str(row['provider']),
        model: str(row['model']),
        models: strings(row['models']),
        calls: num(row['calls']),
        estimatedCalls: num(row['estimatedCalls']),
        inputTokens: num(usage['inputTokens']),
        outputTokens: num(usage['outputTokens']),
        cachedInputTokens: num(usage['cachedInputTokens']),
        cacheCreationInputTokens: num(usage['cacheCreationInputTokens']),
        cacheCreationLongInputTokens: num(usage['cacheCreationLongInputTokens']),
        firstSeenAt: strOrNull(row['firstSeenAt']),
        lastSeenAt: strOrNull(row['lastSeenAt']),
        price: price === null ? null : { source: str(price['source']), free: price['free'] === true },
        // A reply that does not say counts every call as uncovered while no price covers any.
        uncoveredCalls: typeof row['uncoveredCalls'] === 'number' ? num(row['uncoveredCalls']) : price === null ? num(row['calls']) : 0,
      };
    }),
  };
}

/** A reprice reply, or the `repriced` an override set with `applyToUnpriced` carries. */
export function parseReprice(json: unknown): RepriceView {
  const o = expectObject(json, 'calls priced');
  const cost = isObject(o['cost']) ? strOrNull(o['cost']['amount']) : null;
  return { calls: num(o['calls']), estimatedCalls: num(o['estimatedCalls']), unpricedCalls: num(o['unpricedCalls']), cost, workspaceIds: strings(o['workspaceIds']) };
}

/**
 * What a model's unpriced calls would cost at these rates, from their token
 * sums: cache reads and writes at their own rates where given, else at the
 * input rate, as a price card charges them. A guide for the person setting a
 * price; the gateway also accounts for per-call tiers and hosted tool usage.
 */
export function estimateUnpricedCost(row: Pick<UnpricedModelView, 'inputTokens' | 'outputTokens' | 'cachedInputTokens' | 'cacheCreationInputTokens' | 'cacheCreationLongInputTokens'>, rates: PriceRatesView): number {
  const rate = (value: string) => Number(value) / 1_000_000;
  const cached = Math.min(row.cachedInputTokens, row.inputTokens);
  const writes = Math.min(row.cacheCreationInputTokens, row.inputTokens - cached);
  const longWrites = Math.min(row.cacheCreationLongInputTokens ?? 0, writes);
  const writeRate = rates.cacheWrite ?? rates.input;
  return (row.inputTokens - cached - writes) * rate(rates.input) + cached * rate(rates.cachedInput ?? rates.input)
    + (writes - longWrites) * rate(writeRate) + longWrites * rate(rates.cacheWriteLong ?? writeRate) + row.outputTokens * rate(rates.output);
}

/** Where a model's calls with no price are priced: the Pricing page, its price drawer open. */
export function unpricedPriceHref(row: Pick<UnpricedModelView, 'provider' | 'model'>): string {
  return `/pricing/${queryString({ unpriced: `${row.provider}:${row.model}` })}`;
}

/** What a model serving calls with no price is called: the gateway model ID that served it, else its provider model ID. */
export function unpricedModelName(row: Pick<UnpricedModelView, 'models' | 'model'>): string {
  return row.models.length === 1 ? row.models[0]! : row.model;
}

/** An amount of spend in a sentence: a tiny cost reads as less than a cent rather than as $0.0000. */
export function spendInWords(amount: string | number): string {
  const value = typeof amount === 'number' ? amount : Number(amount);
  return Number.isFinite(value) && value > 0 && value < 0.01 ? 'less than $0.01' : formatUsd(value);
}

/** The sentence for calls priced from an estimate: `tense` is whether they are being, or were, priced. */
export function estimatedCallsText(calls: number, tense: 'present' | 'past'): string {
  if (calls <= 0) return '';
  const verb = tense === 'past' ? (calls === 1 ? 'was' : 'were') : (calls === 1 ? 'is' : 'are');
  return ` ${calls.toLocaleString('en-US')} had no usage report and ${verb} priced from an estimate.`;
}

/** The calls of `provider`'s `model` recorded with no price, if any. */
export function unpricedOf(usage: UnpricedUsageView | null, provider: string, model: string): UnpricedModelView | undefined {
  return usage?.data.find((row) => row.provider === provider && row.model === model);
}

// ── Navigation ───────────────────────────────────────────────────────────────

export type IconName =
  | 'home'
  | 'models'
  | 'routing'
  | 'credentials'
  | 'keys'
  | 'playground'
  | 'observability'
  | 'usage'
  | 'spend'
  | 'audit'
  | 'people'
  | 'pricing'
  | 'alerts'
  | 'settings'
  | 'workspaces'
  | 'book'
  | 'sign-out';

/**
 * Where an entry sits in the sidebar with user management on: Home, the
 * selected workspace's pages, the Gateway shared by every workspace, and the
 * Organization's, which no workspace filters.
 */
export type NavSection = 'home' | 'workspace' | 'gateway' | 'org' | 'help';

/** Where an entry sits in the master-key dashboard of a gateway without user management, which has no workspaces. */
export type LegacyNavSection = 'gateway' | 'observe' | 'access';

/**
 * One sidebar entry. The same descriptor drives the Home cards, so a card's
 * icon and words can never drift from its nav entry again.
 */
export interface NavEntryDescriptor {
  readonly id: string;
  readonly href: string;
  readonly label: string;
  readonly icon: IconName;
  readonly section: NavSection;
  /** Its group without user management; an entry without one is not shown there. */
  readonly legacy?: LegacyNavSection;
  /** Any-of: shown when the principal holds one. Ignored with user management off. */
  readonly requires?: readonly string[];
  /** `requires` held install-wide: the page reads a list the gateway serves only to unscoped readers. */
  readonly installWide?: true;
  /** `requires` held in the selected workspace: the page shows that workspace. */
  readonly scoped?: true;
  /** Also shown, read-only, to whoever holds one of these in the selected workspace: the page then shows that workspace's view of it. */
  readonly readOnlyIn?: readonly string[];
  readonly onlyWhenUserManagement?: true;
  readonly hiddenWhenUserManagement?: true;
  /** Only a person has an account page of their own; a key does not. */
  readonly principals?: readonly PrincipalKind[];
  /** Its Home card on a gateway without user management; with it on, Home shows `HOME_FEATURES`. */
  readonly home?: { readonly text: string };
}

/** Who reads requests, each within its reach: Observability, finding a request and `/calls`. */
export const REQUEST_READ_PERMISSIONS: readonly string[] = ['traces.read', 'usage.read'];

/** The foundation's entries, in sidebar order; without user management also the Home cards' order. */
export const FOUNDATION_NAV: readonly NavEntryDescriptor[] = [
  { id: 'home', href: '/', label: 'Home', icon: 'home', section: 'home' },
  // The selected workspace's pages. Every reader of requests sees those in its reach there, and may find one by its id.
  { id: 'observability', href: '/observability/', label: 'Observability', icon: 'observability', section: 'workspace', legacy: 'observe', scoped: true, requires: REQUEST_READ_PERMISSIONS },
  { id: 'usage', href: '/usage/', label: 'Usage', icon: 'usage', section: 'workspace', legacy: 'observe', scoped: true, requires: ['usage.read'] },
  { id: 'spend', href: '/spend/', label: 'Spend & budgets', icon: 'spend', section: 'workspace', scoped: true, onlyWhenUserManagement: true, requires: ['spend.read'] },
  { id: 'api-keys', href: '/api-keys/', label: 'API keys', icon: 'keys', section: 'workspace', scoped: true, onlyWhenUserManagement: true, requires: ['inference_keys.read'] },
  {
    id: 'playground',
    href: '/playground/',
    label: 'Playground',
    icon: 'playground',
    section: 'workspace',
    legacy: 'gateway',
    scoped: true,
    requires: ['playground.use'],
    home: { text: 'Send a request through the gateway and inspect the response.' },
  },
  // Budgets that reached a threshold; the gateway shows each reader only the alerts whose money they may see.
  { id: 'alerts', href: '/alerts/', label: 'Alerts', icon: 'alerts', section: 'workspace', scoped: true, onlyWhenUserManagement: true, requires: ['budgets.read'] },
  { id: 'settings', href: '/settings/', label: 'Settings', icon: 'settings', section: 'workspace', scoped: true, onlyWhenUserManagement: true, requires: ['workspaces.read'] },
  // Shared by every workspace.
  {
    id: 'credentials',
    href: '/providers/',
    label: 'Providers',
    icon: 'credentials',
    section: 'gateway',
    legacy: 'gateway',
    requires: ['credentials.read'],
    // Which providers the selected workspace's keys can reach, without a credential's name or source.
    readOnlyIn: ['workspaces.read'],
    home: { text: 'Store the API keys that authenticate the gateway to each upstream provider, by env-var name.' },
  },
  {
    id: 'models',
    href: '/models/',
    label: 'Models & Routing',
    icon: 'models',
    section: 'gateway',
    legacy: 'gateway',
    requires: ['catalogue.read'],
    home: { text: 'Choose which reviewed models clients can call: enable or list them, give them other public model ids, re-point an id to another model, and add your own unreviewed custom models.' },
  },
  { id: 'pricing', href: '/pricing/', label: 'Pricing', icon: 'pricing', section: 'gateway', onlyWhenUserManagement: true, requires: ['pricing.read'] },
  {
    // A gateway without user management's keys; with it, `/vkeys/` leads to API keys.
    id: 'virtual-keys',
    href: '/vkeys/',
    label: 'Virtual keys',
    icon: 'keys',
    section: 'gateway',
    legacy: 'access',
    hiddenWhenUserManagement: true,
    home: { text: 'Create keys to hand to clients. Scope each to specific models, or allow all.' },
  },
  // The organisation's, whichever workspace is selected.
  { id: 'workspaces', href: '/workspaces/', label: 'Workspaces', icon: 'workspaces', section: 'org', onlyWhenUserManagement: true, requires: ['workspaces.read'], installWide: true },
  { id: 'people', href: '/members/', label: 'Members', icon: 'people', section: 'org', onlyWhenUserManagement: true, requires: ['users.read'] },
  { id: 'audit', href: '/events/', label: 'Audit log', icon: 'audit', section: 'org', legacy: 'observe', requires: ['audit.read'], installWide: true },
  { id: 'docs', href: '/docs/', label: 'Gateway documentation', icon: 'book', section: 'help' },
];

// ── Home features ────────────────────────────────────────────────────────────

/** A page a Home feature card links to: a nav entry, at an address of its own when it opens a view. */
export interface HomeFeatureLink {
  readonly label: string;
  readonly entry: string;
  readonly href?: string;
}

/** One thing the gateway does, as Home introduces it. */
export interface HomeFeature {
  readonly id: string;
  readonly title: string;
  readonly icon: IconName;
  readonly text: string;
  readonly links: readonly HomeFeatureLink[];
  readonly docs: { readonly slug: DocumentationSlug; readonly anchor?: string };
}

/** The detailed explanation above the Models page filtered to routers. */
export const ROUTERS_TEXT = `Models whose id starts with ${ROUTER_PREFIX} choose for you: some rank their members by Artificial Analysis Intelligence Index, some by price and some by current load, and some are one reviewed model per provider. They use only the providers you have connected.`;

/** What Home introduces with user management on, under the quick start, in this order. */
export const HOME_FEATURES: readonly HomeFeature[] = [
  {
    id: 'unified-api',
    title: 'One API for every provider',
    icon: 'models',
    text: 'One endpoint for every connected provider, in the API format your client already uses.',
    links: [{ label: 'Models', entry: 'models' }, { label: 'Playground', entry: 'playground' }],
    docs: { slug: 'connect-your-app' },
  },
  {
    id: 'routing',
    title: 'Benchmark-based routing',
    icon: 'routing',
    text: 'Routers choose a provider for each request by Artificial Analysis benchmarks, price or load.',
    links: [{ label: 'Routers', entry: 'models', href: `/models/?q=${encodeURIComponent(ROUTER_PREFIX)}` }],
    docs: { slug: 'router', anchor: 'built-in-routers' },
  },
  {
    id: 'observability',
    title: 'Observability',
    icon: 'observability',
    text: 'Every request, with its tokens, cost, latency and the provider that answered.',
    links: [{ label: 'Observability', entry: 'observability' }],
    docs: { slug: 'requests-and-sessions' },
  },
  {
    id: 'cost',
    title: 'Cost management',
    icon: 'pricing',
    text: 'Spend by key, person and model, with budgets and alerts before a limit is reached.',
    links: [{ label: 'Spend & budgets', entry: 'spend' }, { label: 'Pricing', entry: 'pricing' }, { label: 'Alerts', entry: 'alerts' }],
    docs: { slug: 'budgets' },
  },
  {
    id: 'people',
    title: 'Users & access',
    icon: 'people',
    text: 'Who can sign in, and what each person can do.',
    links: [{ label: 'Members', entry: 'people' }],
    docs: { slug: 'people-and-workspaces' },
  },
  {
    id: 'workspaces',
    title: 'Workspaces & keys',
    icon: 'keys',
    text: 'A separate place for each project, with its own keys and limits.',
    links: [{ label: 'Workspaces', entry: 'workspaces' }, { label: 'API keys', entry: 'api-keys' }],
    docs: { slug: 'people-and-workspaces' },
  },
];

/**
 * The Home features a principal sees: each link only where its nav entry is
 * (`navFor` decides, so a card and the sidebar never disagree), and a card
 * only while it keeps a link or offers the permitted team invitation action.
 */
export function homeFeaturesFor(entries: readonly Pick<NavEntryDescriptor, 'id' | 'href'>[], canInvite = false): readonly (Omit<HomeFeature, 'links'> & { readonly links: readonly Required<HomeFeatureLink>[] })[] {
  const visible = new Map(entries.map((entry) => [entry.id, entry.href]));
  return HOME_FEATURES.flatMap((feature) => {
    const links = feature.links.flatMap((link) => {
      const href = visible.get(link.entry);
      return href === undefined ? [] : [{ ...link, href: link.href ?? href }];
    });
    return links.length === 0 && !(feature.id === 'people' && canInvite) ? [] : [{ ...feature, links }];
  });
}

/** The workspace the selector has chosen, as the sidebar's entries are judged and linked by it. */
export interface NavScope {
  /** A workspace id, `all` for every workspace, or null while none is chosen. */
  readonly id: string | null;
  /** Whether the principal holds a permission in the chosen workspace; for `all`, anywhere. */
  allowsHere(permission: string): boolean;
}

export interface NavContext {
  /** Null with user management off: the master-key sidebar, whoever signs in. */
  readonly userManagement: {
    readonly principal: PrincipalKind;
    /** Every permission the principal holds somewhere; `all` for the master key. */
    readonly permissions: ReadonlySet<string> | 'all';
    /** Those it holds install-wide, which an `installWide` entry asks for; `all` for the master key. */
    readonly installPermissions: ReadonlySet<string> | 'all';
    /** The workspace selected; null before one is. */
    readonly scope: NavScope | null;
  } | null;
}

const TIER_RANK: Readonly<Record<IdentityTier, number>> = { solo: 0, team: 1, enterprise: 2 };

export function tierAtLeast(tier: IdentityTier, minimum: IdentityTier): boolean {
  return TIER_RANK[tier] >= TIER_RANK[minimum];
}

/** The query parameter every page carries the selected workspace in. */
export const SCOPE_PARAM = 'ws';

/** An address with the selected workspace in its query, so a link, a bookmark and a reload keep it. */
export function scopedHref(href: string, scopeId: string | null): string {
  if (scopeId === null || href.startsWith('http')) return href;
  const [path, query = ''] = href.split('?') as [string, string?];
  const params = new URLSearchParams(query);
  params.set(SCOPE_PARAM, scopeId);
  return `${path}?${params.toString()}`;
}

/**
 * A request in Observability, in the workspace it was sent in when that is
 * known: the lookup there is narrowed to the selected workspace, so a link to
 * a request names its own.
 */
export function requestHref(requestId: string, workspaceId: string | null): string {
  return scopedHref(`/observability/?${new URLSearchParams({ request: requestId }).toString()}`, workspaceId);
}

/** The master-key dashboard's entries in its own order, which is its Home cards'. */
const LEGACY_ORDER: readonly string[] = ['home', 'credentials', 'models', 'virtual-keys', 'playground', 'docs', 'observability', 'usage', 'audit'];

/** The entries this principal sees, in order; with a workspace chosen, linked to it. */
export function navFor(context: NavContext): readonly NavEntryDescriptor[] {
  const um = context.userManagement;
  if (um === null) {
    return LEGACY_ORDER.flatMap((id) => FOUNDATION_NAV.filter((entry) => entry.id === id && entry.onlyWhenUserManagement !== true));
  }
  const scope = um.scope;
  return FOUNDATION_NAV
    .filter((entry) => entry.hiddenWhenUserManagement !== true)
    .filter((entry) => {
      if (entry.requires === undefined) return true;
      if (entry.scoped === true && scope !== null) return entry.requires.some((permission) => scope.allowsHere(permission));
      const held = entry.installWide === true ? um.installPermissions : um.permissions;
      if (held === 'all' || entry.requires.some((permission) => held.has(permission))) return true;
      return scope !== null && (entry.readOnlyIn ?? []).some((permission) => scope.allowsHere(permission));
    })
    .filter((entry) => entry.principals === undefined || entry.principals.includes(um.principal))
    .map((entry) => (entry.section === 'help' ? entry : { ...entry, href: scopedHref(entry.href, scope?.id ?? null) }));
}

/** One labelled group of the sidebar. */
export interface NavGroup {
  readonly id: string;
  /** Null for Home's, which has no heading. */
  readonly label: string | null;
  /** The selected workspace's colour (`workspaceSwatch`), beside its name. */
  readonly swatch?: number;
  readonly entries: readonly NavEntryDescriptor[];
}

const LEGACY_GROUPS: readonly { readonly id: LegacyNavSection; readonly label: string }[] = [
  { id: 'gateway', label: 'Configure' },
  { id: 'observe', label: 'Observe' },
  { id: 'access', label: 'Access' },
];

/**
 * The sidebar's groups: without user management the master-key dashboard's
 * Configure, Observe and Access; with it, the selected workspace's pages under
 * its name, the Gateway's and the Organization's. A group with no entry is
 * left out. Help is drawn apart.
 */
export function navGroups(entries: readonly NavEntryDescriptor[], workspace: { readonly name: string; readonly swatch?: number } | null): readonly NavGroup[] {
  const home: NavGroup = { id: 'home', label: null, entries: entries.filter((entry) => entry.section === 'home') };
  const groups: NavGroup[] = workspace === null
    ? [home, ...LEGACY_GROUPS.map((group) => ({ id: group.id, label: group.label, entries: entries.filter((entry) => entry.legacy === group.id && entry.section !== 'home') }))]
    : [
        home,
        {
          id: 'workspace',
          label: workspace.name,
          ...(workspace.swatch === undefined ? {} : { swatch: workspace.swatch }),
          entries: entries.filter((entry) => entry.section === 'workspace'),
        },
        { id: 'gateway', label: 'Gateway', entries: entries.filter((entry) => entry.section === 'gateway') },
        { id: 'org', label: 'Organization', entries: entries.filter((entry) => entry.section === 'org') },
      ];
  return groups.filter((group) => group.entries.length > 0);
}

/** Whether a nav entry is the page shown: its path, and its `view` when it names one. */
export function navEntryActive(entry: Pick<NavEntryDescriptor, 'href'>, pathname: string): boolean {
  const target = entry.href.split('?')[0] ?? entry.href;
  if (target === '/') return pathname === '/';
  return pathname === target.replace(/\/$/, '') || pathname === target;
}

// ── Progressive disclosure ───────────────────────────────────────────────────

/**
 * Words a solo install never shows: one person on their own laptop should
 * meet no organisation vocabulary. Workspaces are not among them: they are
 * called workspaces from the first run, and Team is a purpose anyone may pick
 * for one. One constant, read by the browser tests too.
 */
export const SOLO_BANNED_WORDS = ['role', 'approve', 'queue', 'SSO', 'scope', 'policy', 'membership'] as const;

function inflections(word: string): string {
  const lower = word.toLowerCase();
  if (lower === 'policy') return 'polic(?:y|ies)';
  if (lower === 'approve') return 'approv(?:e|es|ed|al|als|ing)';
  if (lower === 'queue') return 'queu(?:e|es|ed|ing)';
  if (lower === 'scope') return 'scop(?:e|es|ed|ing)';
  return `${lower}(?:s|es)?`;
}

/**
 * The banned words as whole words in any case, with their plurals and verb
 * forms. An identifier that merely contains one (`role_assignment`) is not a
 * word of the page, so a word boundary never falls inside it.
 */
export const SOLO_VOCABULARY_PATTERN = new RegExp(`(?<![A-Za-z0-9_])(?:${SOLO_BANNED_WORDS.map(inflections).join('|')})(?![A-Za-z0-9_])`, 'gi');

/** Every banned word a solo principal would read in `text`, as it appears there. */
export function soloVocabularyViolations(text: string): readonly string[] {
  return [...text.matchAll(new RegExp(SOLO_VOCABULARY_PATTERN.source, 'gi'))].map((match) => match[0]);
}

/**
 * What the dashboard discloses at an identity tier. Every tier-dependent
 * element asks here, so the disclosure has one definition.
 */
export interface Disclosure {
  /** People administration: the Users page and its words. */
  readonly people: boolean;
  /** Identity providers and single sign-on. */
  readonly sso: boolean;
  /** Offer a key to someone else, picked up by them. */
  readonly offers: boolean;
  /** Usage grouped by person or container. */
  readonly attributionDimensions: boolean;
}

export function disclosureFor(tier: IdentityTier): Disclosure {
  const shared = tierAtLeast(tier, 'team');
  return { people: shared, sso: tier === 'enterprise', offers: shared, attributionDimensions: shared };
}

// ── Key status ───────────────────────────────────────────────────────────────

export type KeyDisplayStatus = 'revoked' | 'expired' | 'disabled' | 'suspended' | 'awaiting_pickup' | 'in_grace' | 'expiring_soon' | 'active';

export type ChipTone = 'ok' | 'warn' | 'err' | 'neutral' | 'accent';

export interface KeyDisplay {
  readonly status: KeyDisplayStatus;
  readonly label: string;
  readonly tone: ChipTone;
  /** Absolute dates for a title and an accessible name: never colour alone. */
  readonly detail: string;
}

export const EXPIRING_SOON_MS = 7 * 86_400_000;

/**
 * One status per key, by precedence: revoked, expired, disabled, suspended,
 * awaiting pickup, in grace, expiring soon, active. `suspended` is not in a
 * key's own record (a disabled holder, a paused owner), so the caller says so.
 */
export function deriveKeyDisplayStatus(
  key: Pick<KeyView, 'status' | 'expiresAt' | 'revokedAt' | 'disabledAt' | 'secrets'>,
  now: number,
  options: { readonly suspended?: boolean } = {},
): KeyDisplay {
  const expiresAt = key.expiresAt === null ? null : Date.parse(key.expiresAt);
  const grace = key.secrets.find((secret) => secret.state === 'grace' && secret.notAfter !== null);
  if (key.status === 'revoked') return { status: 'revoked', label: 'Revoked', tone: 'err', detail: key.revokedAt === null ? 'Revoked' : `Revoked ${formatUtc(key.revokedAt)}` };
  if (key.status === 'expired' || (expiresAt !== null && now >= expiresAt)) return { status: 'expired', label: 'Expired', tone: 'err', detail: key.expiresAt === null ? 'Expired' : `Expired ${formatUtc(key.expiresAt)}` };
  if (key.status === 'disabled') return { status: 'disabled', label: 'Disabled', tone: 'neutral', detail: key.disabledAt === null ? 'Disabled' : `Disabled ${formatUtc(key.disabledAt)}` };
  if (options.suspended === true) return { status: 'suspended', label: 'Suspended', tone: 'neutral', detail: 'Suspended while its holder cannot use it' };
  if (key.status === 'awaiting_pickup') return { status: 'awaiting_pickup', label: 'Awaiting pickup', tone: 'accent', detail: 'Its secret is shown only to the person it was offered to' };
  if (grace !== undefined) return { status: 'in_grace', label: 'In grace', tone: 'warn', detail: `The previous secret works until ${formatUtc(grace.notAfter)}` };
  if (expiresAt !== null && expiresAt - now <= EXPIRING_SOON_MS) return { status: 'expiring_soon', label: 'Expiring soon', tone: 'warn', detail: `Expires ${formatUtc(key.expiresAt)}` };
  return { status: 'active', label: 'Active', tone: 'ok', detail: key.expiresAt === null ? 'Active, never expires' : `Active until ${formatUtc(key.expiresAt)}` };
}

/** The secret in use now and, after a rotation, the one still in grace. */
export function keySecretsSummary(key: Pick<KeyView, 'secrets'>): { readonly current: KeySecretView | null; readonly grace: KeySecretView | null } {
  return {
    current: key.secrets.find((secret) => secret.state === 'current') ?? null,
    grace: key.secrets.find((secret) => secret.state === 'grace') ?? null,
  };
}

/** What a key's drawer offers. */
export interface KeyDrawerActions {
  /** Edit, disable or enable, revoke or delete, end a grace. */
  readonly manage: boolean;
  readonly rotate: boolean;
  /** The holder picks up a key offered to them. */
  readonly pickup: boolean;
  /** Set, change, reset or remove the key's own budgets. */
  readonly budget: boolean;
}

/**
 * What a key's drawer offers the reader, as the gateway judges a change to
 * that key: manage rights over it where it is and whose it is (`meAllows`),
 * so a developer changes the keys they hold and a viewer none, and nothing
 * is offered before `/me` is read. A new secret on a person's key is shown to
 * that person alone, so only they rotate it; anyone else, an administrator or
 * the master key, offers it secretless. An API key's own budgets are the
 * install's to write (`setsKeyBudgets`), whoever manages the key, so a
 * workspace admin manages the key and not its budget. They are offered on
 * any API key that is not revoked, an expired, disabled or unclaimed one
 * included, as the gateway takes them, and only to a writer that also reads
 * budgets install-wide: the editor lists the key's own before it offers a
 * window, and a narrower read lists fewer rather than refusing.
 */
export function keyDrawerActions(me: Pick<MeView, 'kind' | 'id' | 'grants'> | null, key: Pick<KeyView, 'type' | 'status' | 'owner'>): KeyDrawerActions {
  const selfId = me?.kind === 'user' ? me.id : null;
  const manage = meAllows(me, `${key.type}_keys.manage`, { workspaceId: key.owner.workspaceId, userId: key.owner.userId });
  const pickup = key.status === 'awaiting_pickup' && selfId !== null && key.owner.userId === selfId;
  const live = key.status !== 'revoked' && key.status !== 'expired' && key.status !== 'awaiting_pickup';
  const holds = key.owner.kind !== 'personal' || (selfId !== null && key.owner.userId === selfId);
  const budget = key.type === 'inference' && key.status !== 'revoked' && setsKeyBudgets(me) && meAllows(me, 'budgets.read', {});
  return { manage, rotate: manage && live && holds, pickup, budget };
}

// ── Expiry and rotation choices ──────────────────────────────────────────────

export interface ExpiryPreset {
  readonly id: ExpiresInPreset | 'custom';
  readonly label: string;
  /** The instant it would end, or null for never and custom. */
  readonly endsAt: string | null;
  readonly disabled: boolean;
  /** Never: a key that outlives everyone who remembers it. */
  readonly warning: string | null;
}

const DAY_MS = 86_400_000;
const PRESET_DAYS: readonly (readonly [ExpiresInPreset, string, number | null])[] = [
  ['1d', '1 day', 1],
  ['7d', '7 days', 7],
  ['30d', '30 days', 30],
  ['90d', '90 days', 90],
  ['1y', '1 year', 365],
  ['never', 'Never', null],
];

/** A new API key never expires unless someone sets an end under Advanced. */
export const API_KEY_DEFAULT_EXPIRY: ExpiresInPreset = 'never';
/** An admin key or access token manages the gateway, so it ends by default. */
export const ADMIN_KEY_DEFAULT_EXPIRY: ExpiresInPreset = '30d';
/**
 * A key made in one click, where nobody chooses its expiry, and no template
 * gives it a lifetime. The gateway still ends it sooner where workspace
 * policy or its holder's access ends sooner.
 */
export const ONE_CLICK_KEY_EXPIRY: ExpiresInPreset = '30d';

/** "expires in 30 days", "expires Jan 6, 2027" or "no expiry": a one-click key's expiry, as its button says it. */
export function expiryTermText(expiry: ExpiryChoice): string {
  if ('expiresAt' in expiry) return `expires ${shortUtcDate(new Date(expiry.expiresAt))} UTC`;
  const label = PRESET_DAYS.find(([id]) => id === expiry.expiresIn)?.[1];
  return expiry.expiresIn === 'never' || label === undefined ? 'no expiry' : `expires in ${label}`;
}

/** The expiry choices, with those past a policy's maximum lifetime disabled. */
export function expiryPresets(now: number, maxLifetimeDays: number | null = null): readonly ExpiryPreset[] {
  const presets: ExpiryPreset[] = PRESET_DAYS.map(([id, label, days]) => ({
    id,
    label,
    endsAt: days === null ? null : new Date(now + days * DAY_MS).toISOString(),
    disabled: maxLifetimeDays !== null && (days === null || days > maxLifetimeDays),
    warning: days === null ? 'A key that never expires keeps working until someone revokes it.' : null,
  }));
  presets.push({ id: 'custom', label: 'Custom date', endsAt: null, disabled: false, warning: null });
  return presets;
}

/** A custom date as the gateway takes it, or a reason it cannot be one. */
export function customExpiry(value: string, now: number, maxLifetimeDays: number | null = null): { readonly ok: true; readonly choice: ExpiryChoice } | { readonly ok: false; readonly message: string } {
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return { ok: false, message: 'Choose a date and time.' };
  if (at <= now) return { ok: false, message: 'Choose a time in the future.' };
  if (maxLifetimeDays !== null && at > now + maxLifetimeDays * DAY_MS) return { ok: false, message: `Keys here expire within ${maxLifetimeDays} days.` };
  return { ok: true, choice: { expiresAt: new Date(at).toISOString() } };
}

export interface GracePreset {
  readonly id: RotationGraceChoice;
  readonly label: string;
  readonly hint: string;
}

export const ROTATION_GRACE_PRESETS: readonly GracePreset[] = [
  { id: 'now', label: 'End it now', hint: 'The old secret stops working immediately.' },
  { id: '1h', label: '1 hour', hint: 'Enough to redeploy one service.' },
  { id: '24h', label: '24 hours', hint: 'The default: time to update every place it is stored.' },
  { id: '7d', label: '7 days', hint: 'For keys baked into releases you cannot redeploy quickly.' },
];

export const DEFAULT_ROTATION_GRACE: RotationGraceChoice = '24h';

// ── Snippets ─────────────────────────────────────────────────────────────────

export type SnippetId = 'env' | 'curl' | 'openai' | 'anthropic' | 'claude-code' | 'codex' | 'opencode' | 'cursor';

export interface KeySnippet {
  readonly id: SnippetId;
  readonly label: string;
  readonly language: 'shell' | 'python' | 'toml' | 'json' | 'yaml' | 'text';
  readonly text: string;
  /** Only the shell env snippet carries the secret; every other one reads `$TOKEDEX_API_KEY`. */
  readonly containsSecret: boolean;
}

export interface SnippetContext {
  /** The gateway's own origin, as the browser sees it. */
  readonly origin: string;
  readonly token: string;
  /**
   * The model each API's snippets name, from `preferredCatalogueModel`: Chat
   * Completions for curl, the OpenAI SDK, OpenCode and Cursor, Messages for
   * Claude Code, Responses for Codex. Null where the key can call nothing on
   * that API yet.
   */
  readonly models: { readonly chat: string | null; readonly messages: string | null; readonly responses: string | null };
  readonly keyType: KeyType;
  readonly catalogue?: readonly CatalogueModelView[];
  /** The key's model list, or null when it may call every reviewed model. */
  readonly allowedModels?: readonly string[] | null;
}

/** The model ids each API's snippets name for a key that may call `allowed`. */
export function snippetModels(models: readonly CatalogueModelView[], allowed: readonly string[] | null): SnippetContext['models'] {
  return { chat: preferredCatalogueModel(models, 'chat', allowed), messages: preferredCatalogueModel(models, 'messages', allowed), responses: preferredCatalogueModel(models, 'responses', allowed) };
}

const KEY_SNIPPET_AGENTS = ['claude-code', 'codex', 'opencode', 'cursor'] as const;

/** As the agent's Connect tab chooses, from the same authorized models. */
function agentModels(id: (typeof KEY_SNIPPET_AGENTS)[number], context: SnippetContext): SnippetContext['models'] {
  return context.catalogue === undefined ? context.models : agentSetupModels(id, context.catalogue, context.allowedModels ?? null);
}

/** Which of an agent's setups a new key's dialog shows: one that runs as it is, else its file, else what to enter. */
const AGENT_SNIPPET_METHODS: readonly SetupMethodKind[] = ['command', 'config', 'settings'];

/**
 * How to use a new key: the shell env line holds the secret, and every other
 * snippet reads it from there, so copying one never copies the secret twice.
 * A management key gets control-API calls instead of model calls.
 */
export function buildKeySnippets(context: SnippetContext): readonly KeySnippet[] {
  const base = context.origin.replace(/\/+$/, '');
  const model = context.models.chat ?? MODEL_PLACEHOLDER;
  if (context.keyType === 'management') {
    return [
      { id: 'env', label: 'Shell', language: 'shell', text: `export TOKEDEX_ADMIN_KEY=${shellQuote(context.token)}`, containsSecret: true },
      {
        id: 'curl',
        label: 'curl',
        language: 'shell',
        text: `curl ${base}/control/v1/me \\\n  -H "Authorization: Bearer $TOKEDEX_ADMIN_KEY"`,
        containsSecret: false,
      },
    ];
  }
  return [
    { id: 'env', label: 'Shell', language: 'shell', text: `export TOKEDEX_API_KEY=${shellQuote(context.token)}`, containsSecret: true },
    {
      id: 'curl',
      label: 'curl',
      language: 'shell',
      text: `curl ${base}/v1/chat/completions \\\n  -H "Authorization: Bearer $TOKEDEX_API_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model": ${JSON.stringify(model)}, "messages": [{"role": "user", "content": "Hello"}]}'`,
      containsSecret: false,
    },
    {
      id: 'openai',
      label: 'OpenAI SDK',
      language: 'python',
      text: `import os\nfrom openai import OpenAI\n\nclient = OpenAI(\n    base_url="${base}/v1",\n    api_key=os.environ["TOKEDEX_API_KEY"],\n)\nreply = client.chat.completions.create(\n    model=${JSON.stringify(model)},\n    messages=[{"role": "user", "content": "Hello"}],\n)\n`,
      containsSecret: false,
    },
    {
      id: 'anthropic',
      label: 'Anthropic SDK',
      language: 'python',
      text: `import os\nfrom anthropic import Anthropic\n\nclient = Anthropic(\n    base_url="${base}",\n    api_key=os.environ["TOKEDEX_API_KEY"],\n)\n`,
      containsSecret: false,
    },
    // Four coding agents, as the key's Connect tab shows them, reading the key the Shell tab sets: the tab lists the rest.
    ...KEY_SNIPPET_AGENTS.map((id) => {
      const models = agentModels(id, context);
      const setup = agentSetup(id, { origin: context.origin, models, token: null, allowedModels: context.allowedModels ?? null, ...(context.catalogue === undefined ? {} : { catalogue: context.catalogue }) });
      const method = AGENT_SNIPPET_METHODS.map((kind) => setup.methods.find((candidate) => candidate.kind === kind)).find((found) => found !== undefined)!;
      if (id === 'codex' && method.language !== 'text') {
        const search = context.catalogue?.find((row) => row.id === models.responses)?.codexSearch;
        if (search !== 'native' && search !== 'translated') {
          const reason = search === 'cached-translated' ? 'Cached search can send queries to the public web and incur search fees.'
            : search === 'cached' ? 'Only cached search is available.'
            : search === 'disabled' ? 'Web search is unavailable.'
            : search === 'incompatible' ? 'This key cannot use the required Codex tools on this model.'
            : 'Web search compatibility is unverified.';
          return { id, label: setup.label, language: 'text' as const, text: `${reason} Open this key’s Connect tab and choose Codex to review your options before copying a setup.`, containsSecret: false };
        }
        if (search === 'translated') return { id, label: setup.label, language: method.language,
          text: `# Cached search can send queries to the public web and incur search fees.
${method.text}`, containsSecret: false };
      }
      return { id, label: setup.label, language: method.language, text: method.text, containsSecret: false };
    }),
  ];
}

/**
 * Keep where a new key's secret was stored as its note, after the note it
 * has. Resolves to null once it is saved (or there is nothing to keep), or to
 * what to tell the person when it was not: they need it the day the key
 * leaks, so a refusal is said, never dropped.
 */
export async function saveStoredIn(
  request: (spec: RequestSpec) => Promise<unknown>,
  key: Pick<KeyView, 'type' | 'id' | 'description'>,
  storedIn: string,
): Promise<string | null> {
  const where = storedIn.trim();
  if (where === '') return null;
  const description = `${key.description ? `${key.description} · ` : ''}Stored in: ${where}`.slice(0, 500);
  try {
    await request(controlRequests.updateKey(key.type, key.id, { description }));
    return null;
  } catch (error) {
    return `The note was not saved (${error instanceof Error ? error.message : String(error)}). Try again, or clear it to close without one.`;
  }
}

/** The new-key dialog's line for an API key: when it expires, or that it never does and keeps working until revoked. */
export function revealExpiryNote(key: Pick<KeyView, 'type' | 'expiresAt'>): string | null {
  if (key.type !== 'inference') return null;
  return key.expiresAt === null ? 'Never expires: revoke it under API keys when you\'re done.' : `Expires ${formatUtc(key.expiresAt)}.`;
}

/**
 * Done on the dialog that shows a new key once: keep where it was stored
 * (`saveStoredIn`), then let the secret go and close. A note that was not
 * saved keeps the dialog open with the key still shown, and says why: the
 * person can try again or clear the note, where closing would lose both.
 */
export async function closeReveal(
  request: (spec: RequestSpec) => Promise<unknown>,
  key: Pick<KeyView, 'type' | 'id' | 'description'>,
  storedIn: string,
  view: { readonly keepOpen: (message: string) => void; readonly close: () => void },
): Promise<void> {
  const failure = await saveStoredIn(request, key, storedIn);
  if (failure === null) view.close();
  else view.keepOpen(failure);
}

// ── A pasted token ───────────────────────────────────────────────────────────

export type PastedTokenLookup =
  | { readonly kind: 'key'; readonly type: KeyType; readonly keyId: string }
  | { readonly kind: 'not_a_key'; readonly message: string };

/**
 * What a pasted token identifies, from the shared grammar's reading of it
 * (the component parses with `access-token-grammar`, then drops the secret).
 * Only the public key id survives this function.
 */
export function pastedTokenLookup(family: string, parsed: { readonly type: string; readonly keyId: string } | null): PastedTokenLookup {
  if (family === 'vk') return { kind: 'not_a_key', message: 'That is a virtual key from a gateway configuration file. This gateway uses API keys instead.' };
  if (parsed === null) {
    if (family === 'ik' || family === 'mk') return { kind: 'not_a_key', message: 'That looks like a key but its checksum does not match: a character is missing or changed.' };
    if (family === 'ss' || family === 'iv' || family === 'rs') return { kind: 'not_a_key', message: 'That is a sign-in, invite or reset secret, not an API key.' };
    return { kind: 'not_a_key', message: 'That is not a Tokedex key.' };
  }
  if (parsed.type === 'ik') return { kind: 'key', type: 'inference', keyId: parsed.keyId };
  if (parsed.type === 'mk') return { kind: 'key', type: 'management', keyId: parsed.keyId };
  return { kind: 'not_a_key', message: 'That is a sign-in, invite or reset secret, not an API key.' };
}

/** The file name a `Content-Disposition` header carries, if any. */
export function dispositionFilename(header: string | null): string | null {
  const match = header === null ? null : /filename="([^"]+)"/.exec(header);
  return match?.[1] ?? null;
}

// ── Money, time and meters ───────────────────────────────────────────────────

/** A USD decimal string as a reader expects it: cents, and more places for sub-cent amounts. */
export function formatUsd(amount: string | number | null | undefined): string {
  if (amount === null || amount === undefined || amount === '') return '—';
  const value = typeof amount === 'number' ? amount : Number(amount);
  if (!Number.isFinite(value)) return '—';
  const places = value !== 0 && Math.abs(value) < 0.01 ? 4 : 2;
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: places, maximumFractionDigits: places })}`;
}

export const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MONTHS = MONTH_NAMES.map((name) => name.slice(0, 3));

/** `2026-09` → `September 2026`; anything else as it came. */
export function monthLabel(month: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (match === null) return month;
  return `${MONTH_NAMES[Number(match[2]) - 1] ?? match[2]} ${match[1]}`;
}

/** `Oct 28, 2026`: the UTC day of a valid instant. */
export function shortUtcDate(at: Date): string {
  return `${MONTHS[at.getUTCMonth()]} ${at.getUTCDate()}, ${at.getUTCFullYear()}`;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** `Oct 1, 2026 00:00 UTC`: the same in every time zone, as budgets and expiries are kept. */
export function formatUtc(iso: string | null | undefined): string {
  if (!iso) return '—';
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '—';
  return `${shortUtcDate(at)} ${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())} UTC`;
}

/** The same instant in the reader's own zone, for the line beside the UTC one. */
export function formatLocal(iso: string | null | undefined, timeZone?: string): string {
  if (!iso) return '—';
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '—';
  return at.toLocaleString('en-US', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short', ...(timeZone === undefined ? {} : { timeZone }) });
}

/** `3 hours ago`, `in 2 days`, `just now`. */
export function relativeTime(iso: string | null | undefined, now: number): string {
  if (!iso) return 'never';
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return 'never';
  const delta = at - now;
  const abs = Math.abs(delta);
  if (abs < 60_000) return 'just now';
  const units: readonly (readonly [number, string])[] = [[DAY_MS * 365, 'year'], [DAY_MS * 30, 'month'], [DAY_MS, 'day'], [3_600_000, 'hour'], [60_000, 'minute']];
  const [size, name] = units.find(([unit]) => abs >= unit) ?? [60_000, 'minute'];
  const count = Math.floor(abs / size);
  const text = `${count} ${name}${count === 1 ? '' : 's'}`;
  return delta < 0 ? `${text} ago` : `in ${text}`;
}

export interface MeterState {
  /** 0–100 for `aria-valuenow`, clamped; the text carries anything above. */
  readonly percent: number;
  readonly tone: 'ok' | 'warn' | 'err';
  readonly text: string;
}

const WINDOW_WORDS: Readonly<Record<string, string>> = { day: 'today', week: 'this week', month: 'this month', total: 'in total' };

/** A meter's tone: below 75% ok, to 100% warn, at or past the limit err. */
export function meterTone(percent: number): MeterState['tone'] {
  return percent >= 100 ? 'err' : percent >= 75 ? 'warn' : 'ok';
}

/** A budget's meter, toned by `meterTone`. */
export function budgetMeter(spent: MoneyView | null, limit: MoneyView | null, window: string): MeterState | null {
  if (spent === null || limit === null) return null;
  const used = Number(spent.amount);
  const cap = Number(limit.amount);
  if (!Number.isFinite(used) || !Number.isFinite(cap) || cap <= 0) return null;
  const raw = (used / cap) * 100;
  const percent = Math.max(0, Math.min(100, Math.round(raw)));
  return { percent, tone: meterTone(raw), text: `${formatUsd(spent.amount)} of ${formatUsd(limit.amount)} ${WINDOW_WORDS[window] ?? window}` };
}

/** How a scope reads in a sentence: `this key's`, `the person's`, `the gateway's`. */
export function scopeWords(scope: SpendScopeView, subjectKind: SpendScopeView['kind']): string {
  if (scope.kind === subjectKind) return subjectKind === 'key' ? "this key's" : subjectKind === 'user' ? 'their own' : 'its own';
  if (scope.kind === 'org') return "the gateway's";
  if (scope.kind === 'key') return "the key's";
  // A person's budget, across the organisation or in this workspace: the key holder's.
  if (scope.kind === 'member' || scope.kind === 'user') return subjectKind === 'key' ? "its holder's" : "the person's";
  return `the ${usageDimensionLabel(scope.kind).toLowerCase()}'s`;
}

const WINDOW_ADJECTIVES: Readonly<Record<string, string>> = { day: 'daily', week: 'weekly', month: 'monthly', total: 'lifetime' };

/** A budget's window as the word before "budget": "monthly", or "lifetime" for a `total` one, which never starts afresh. */
export function budgetAdjective(window: string): string {
  return WINDOW_ADJECTIVES[window] ?? window;
}

/**
 * The budget that binds first, and whether it is someone else's: "capped by
 * the gateway's $500.00 monthly budget" when a parent budget is tighter than
 * the subject's own.
 */
export function effectiveLimitProvenance(limits: SubjectLimitsView, subjectKind: SpendScopeView['kind']): string | null {
  const binding = limits.budgets.find((budget) => budget.constraining);
  if (binding === undefined) return null;
  if (binding.appliesVia === 'default') return `Capped by the ${binding.limit === null ? '' : `${formatUsd(binding.limit.amount)} `}${budgetAdjective(binding.window)} per-key default`;
  if (binding.scope.kind === subjectKind) return null;
  return `Capped by ${scopeWords(binding.scope, subjectKind)} ${binding.limit === null ? '' : `${formatUsd(binding.limit.amount)} `}${budgetAdjective(binding.window)} budget`;
}

/** The budget that binds first, including a default on the subject's own counter; otherwise its own budget. */
export function primaryBudget(limits: SubjectLimitsView, subjectKind: SpendScopeView['kind']): SubjectBudgetView | null {
  return limits.budgets.find((budget) => budget.constraining) ?? limits.budgets.find((budget) => budget.scope.kind === subjectKind) ?? null;
}

// ── A key's own budgets ──────────────────────────────────────────────────────

const BUDGET_COUNTINGS = ['window', 'since_creation', 'member_lifetime'] as const;
const BUDGET_STATES = ['ok', 'warning', 'exceeded'] as const;

/**
 * `GET /control/v1/budgets`. A field the reply leaves out reads as the
 * least it could mean: no amount shown, unpriced models refused, beside the
 * per-key defaults, and no progress.
 */
export function parseBudgetList(json: unknown): readonly BudgetView[] {
  return list(expectObject(json, 'budget list')['data']).map((value): BudgetView => {
    const b = obj(value);
    const target = obj(b['target']);
    const progress = b['progress'];
    return {
      id: str(b['id']),
      // A per-key default names the workspace it is within, if any, as its id.
      target: { kind: str(target['kind']), id: strOrNull(target['id']) ?? strOrNull(obj(target['within'])['id']), within: strOrNull(obj(target['within'])['id']) },
      window: oneOf(b['window'], BUDGET_WINDOWS, 'month'),
      limit: parseMoney(b['limit']),
      unknownPrice: b['unknownPrice'] === 'allow' ? 'allow' : 'block',
      onLimit: b['onLimit'] === 'alert' ? 'alert' : 'refuse',
      alertThresholds: Array.isArray(b['alertThresholds']) ? b['alertThresholds'].filter((value): value is number => typeof value === 'number') : [],
      alertRecipients: Array.isArray(b['alertRecipients']) ? BUDGET_ALERT_RECIPIENTS.filter((recipient) => (b['alertRecipients'] as unknown[]).includes(recipient)) : [],
      overridesDefaults: b['overridesDefaults'] === true,
      inherited: typeof b['inherited'] === 'boolean' ? b['inherited'] : null,
      counting: oneOf(b['counting'], BUDGET_COUNTINGS, 'window'),
      countsFrom: strOrNull(b['countsFrom']),
      progress: isObject(progress)
        ? { spent: parseMoney(progress['spent']), state: oneOf(progress['state'], BUDGET_STATES, 'ok'), windowStart: strOrNull(progress['windowStart']), resetsAt: strOrNull(progress['resetsAt']) }
        : null,
    };
  });
}

/**
 * A key's own budgets, one per window in `BUDGET_WINDOWS` order. A per-key
 * default (target `each`) and the playground's pool are never among them, so
 * neither is edited from a key.
 */
export function ownKeyBudgets(budgets: readonly BudgetView[], keyId: string): readonly BudgetView[] {
  const own = budgets.filter((budget) => budget.target.kind === 'key' && budget.target.id === keyId);
  return BUDGET_WINDOWS.flatMap((window) => own.filter((budget) => budget.window === window));
}

/** The windows a key has no budget of its own in: a key holds one budget per window. */
export function freeBudgetWindows(own: readonly BudgetView[]): readonly BudgetWindow[] {
  return BUDGET_WINDOWS.filter((window) => !own.some((budget) => budget.window === window));
}

/** The window a new budget is set in: the one chosen while it is free, else a month, else the first that is; null with none free. */
export function addBudgetWindow(free: readonly BudgetWindow[], chosen: BudgetWindow | null): BudgetWindow | null {
  if (chosen !== null && free.includes(chosen)) return chosen;
  return free.includes('month') ? 'month' : free[0] ?? null;
}

/**
 * Whether this principal writes a key's own budgets. A key's budget is
 * written as the install's, so only install-wide `budgets.manage` writes one:
 * a workspace-scoped grant of it is refused there.
 */
export function setsKeyBudgets(me: Pick<MeView, 'kind' | 'id' | 'grants'> | null): boolean {
  return meAllows(me, 'budgets.manage', {});
}

/** What the drawer says above a key's own budgets. */
export const KEY_BUDGETS_INTRO =
  "A budget set here is this key's own: it replaces any per-key default in the same window, and no per-key cap holds it. Its workspace's and the organisation's budgets still apply.";

const BUDGET_PERIODS: Readonly<Record<BudgetWindow, string>> = { day: 'a day', week: 'a week', month: 'a month', total: 'in total' };
const BUDGET_WINDOW_POSSESSIVES: Readonly<Record<BudgetWindow, string>> = { day: "today's", week: "this week's", month: "this month's", total: '' };

/** `$50.00 a month · $12.30 spent`, `$50.00 in total · $12.30 spent since Oct 3, 2026`, or `A monthly budget` when its amount is hidden. */
export function keyBudgetText(budget: BudgetView): string {
  if (budget.limit === null) return `A ${budgetAdjective(budget.window)} budget`;
  const spent = budget.progress?.spent ?? null;
  const since = budget.window === 'total' && budget.countsFrom !== null && !Number.isNaN(Date.parse(budget.countsFrom)) ? ` since ${shortUtcDate(new Date(budget.countsFrom))}` : '';
  return `${formatUsd(budget.limit.amount)} ${BUDGET_PERIODS[budget.window]}${spent === null ? '' : ` · ${formatUsd(spent.amount)} spent${since}`}`;
}

/** When a new budget in this window counts from. */
export function keyBudgetWindowHint(window: BudgetWindow): string {
  switch (window) {
    case 'day':
      return 'Counts from 00:00 UTC each day.';
    case 'week':
      return 'Counts from 00:00 UTC each Monday.';
    case 'month':
      return 'Counts from 00:00 UTC on the 1st of each month.';
    case 'total':
      return 'Counts from when it is set, and never starts afresh.';
  }
}

/** What a budget set on a key in this window does to the budgets above it. */
export function keyBudgetReplaces(window: BudgetWindow): string {
  return `Set here, it replaces any per-key default for a ${budgetAdjective(window)} budget on this key, and no per-key cap holds it. Its workspace's and the organisation's budgets still apply.`;
}

/**
 * The note above Save when a new limit loosens a budget that applies beside
 * the per-key defaults (its template's): raised by an org Owner or Admin, it
 * replaces them. Null when lowering it, or for one that replaces them already.
 */
export function keyBudgetRaiseNote(budget: BudgetView, limit: string): string | null {
  if (budget.overridesDefaults || budget.limit === null || !(Number(limit) > Number(budget.limit.amount))) return null;
  return `Raising it makes it replace any per-key default for a ${budgetAdjective(budget.window)} budget on this key.`;
}

/**
 * What a removed budget counts when it is set again: a lifetime budget starts
 * from then, the others pick up the current period's spend, so removing one
 * of those resets nothing.
 */
export function budgetSetAgainText(window: BudgetWindow): string {
  return window === 'total'
    ? 'Set again later, a lifetime budget counts from then.'
    : `Set again later, it counts ${BUDGET_WINDOW_POSSESSIVES[window]} spend again: removing it resets nothing.`;
}

/** What removing a key's budget leaves: the spend stays counted, and only the budgets above the key hold it. */
export function keyBudgetRemoveText(budget: BudgetView): string {
  const adjective = budgetAdjective(budget.window);
  return `The spend it counted stays. Without it, only the budgets above this key hold it: any per-key default for a ${adjective} budget, its workspace's and the organisation's. ${budgetSetAgainText(budget.window)}`;
}

// ── A person's budgets ───────────────────────────────────────────────────────

/** Where a person's drawer shows their budgets: across the organisation, or in one workspace. */
export interface PersonBudgetPlace {
  /** Null: across the organisation. */
  readonly workspaceId: string | null;
  readonly heading: string;
  /** Whether this reader sets, changes and removes them there. */
  readonly writable: boolean;
}

/**
 * Where a reader is shown a person's budgets, exactly where the gateway lists
 * them (`budgetReadResource`): across the organisation for a reader of the
 * install's budgets, and in the workspace the sidebar has chosen (`scopeId`,
 * null for All workspaces) for them and for a reader of both the budgets and
 * that person's spend there. They are written where the gateway takes the
 * write: across the organisation by the install's `budgets.manage`, and in a
 * workspace by `budgets.manage` there that also reaches the person, as the
 * install's does everyone and a workspace's admin's those with a live role in
 * a workspace they manage budgets in.
 */
export function personBudgetPlaces(
  me: Pick<MeView, 'kind' | 'id' | 'grants'> | null,
  person: Pick<UserView, 'id' | 'assignments'>,
  scopeId: string | null,
  workspaceName: string,
  now: number = Date.now(),
): readonly PersonBudgetPlace[] {
  const places: PersonBudgetPlace[] = [];
  const installReader = meAllows(me, 'budgets.read', {});
  const installWriter = meAllows(me, 'budgets.manage', {});
  if (installReader) places.push({ workspaceId: null, heading: 'Across every workspace', writable: installWriter });
  const there = { workspaceId: scopeId ?? '', userId: person.id };
  if (scopeId !== null && (installReader || (meAllows(me, 'budgets.read', there) && meAllows(me, 'spend.read', there)))) {
    const reaches = installWriter || person.assignments.some((assignment) => {
      const workspaceId = assignment.scope['workspaceId'];
      const live = assignment.expiresAt === null || Date.parse(assignment.expiresAt) > now;
      return workspaceId !== undefined && live && meAllows(me, 'budgets.manage', { workspaceId });
    });
    places.push({ workspaceId: scopeId, heading: `In ${workspaceName}`, writable: reaches && meAllows(me, 'budgets.manage', { workspaceId: scopeId }) });
  }
  return places;
}

/** A person's own budgets in one place, one per window in `BUDGET_WINDOWS` order. */
export function personBudgets(budgets: readonly BudgetView[], userId: string, workspaceId: string | null): readonly BudgetView[] {
  const own = budgets.filter((budget) => budget.target.kind === 'user' && budget.target.id === userId && budget.target.within === workspaceId);
  return BUDGET_WINDOWS.flatMap((window) => own.filter((budget) => budget.window === window));
}

/** A USD amount a person typed ("10", "$10.5"), as the API takes it ("10.50"), or null. */
export function usdInput(value: string): string | null {
  const trimmed = value.trim().replace(/^\$/, '').replace(/,/g, '');
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(trimmed)) return null;
  const amount = Number(trimmed);
  return amount > 0 ? amount.toFixed(2) : null;
}

/** The target a new budget of this person's is set on. */
export function personBudgetTarget(userId: string, workspaceId: string | null): BudgetTargetDraft {
  return workspaceId === null ? { kind: 'user', id: userId } : { kind: 'user', id: userId, within: { kind: 'workspace', id: workspaceId } };
}

/** What the drawer says above a person's budgets in one place. */
export function personBudgetsIntro(place: Pick<PersonBudgetPlace, 'workspaceId' | 'heading'>): string {
  const where = place.workspaceId === null ? 'in every workspace' : place.heading.replace(/^In /, 'in ');
  return `Caps what this person spends through their own keys ${where}, playground keys included. Each key's own budgets, its workspace's and the organisation's still apply.`;
}

/** What removing a person's budget leaves: the spend stays counted, and only the other budgets hold them. */
export function personBudgetRemoveText(budget: Pick<BudgetView, 'window'>): string {
  return `The spend it counted stays. Without it, only the budgets of their keys, their workspace and the organisation hold them. ${budgetSetAgainText(budget.window)}`;
}

/**
 * The credit that gives back everything a budget has counted in its window,
 * as a signed amount; null when nothing is counted or the amount is hidden.
 * The gateway's amounts never round up, so it never asks back more than was
 * counted.
 */
export function keyBudgetCredit(budget: BudgetView): string | null {
  const spent = budget.progress?.spent ?? null;
  return spent === null || !(Number(spent.amount) > 0) ? null : `-${spent.amount}`;
}

/**
 * The request Reset spend sends: the whole credit (`keyBudgetCredit`), for
 * the window it was counted in, under one `Idempotency-Key`. Null with
 * nothing to give back.
 */
export function keyBudgetReset(budget: BudgetView, reasonCode: AdjustmentReason, idempotencyKey: string): RequestSpec | null {
  const amount = keyBudgetCredit(budget);
  return amount === null ? null : controlRequests.adjustBudget(budget.id, { amount, reasonCode, windowStart: budget.progress?.windowStart ?? null }, idempotencyKey);
}

/**
 * Whether the window a budget was read in has ended by `now`, so what it
 * counted then is not what it counts: a reset worked out from it is out of
 * date. A lifetime budget's never ends.
 */
export function keyBudgetWindowEnded(budget: BudgetView, now: number): boolean {
  const resetsAt = budget.progress?.resetsAt ?? null;
  return resetsAt !== null && now >= Date.parse(resetsAt);
}

/** What Reset spend says once the window it was opened in has ended (`keyBudgetWindowEnded`). */
export function keyBudgetWindowEndedText(budget: BudgetView): string {
  return `Its ${budgetAdjective(budget.window)} window ended at ${formatUtc(budget.progress?.resetsAt)}, so ${formatUsd(budget.progress?.spent?.amount ?? null)} is no longer what it counts. Close this and reset it again to give back what the new window has counted.`;
}

/** What Reset spend says under its reason once tried and its window has ended: the same request again gives back nothing new. */
export const KEY_BUDGET_TRIED_AFTER_END = 'Its window has ended since you tried. Trying again only tells you whether that try went through: it gives back nothing more.';

/** What Reset spend gives back, and which budgets still count it. */
export function keyBudgetResetText(budget: BudgetView): string {
  const adjective = budgetAdjective(budget.window);
  const when = budget.window === 'total' ? 'since it was set' : WINDOW_WORDS[budget.window] ?? budget.window;
  const report = budget.window === 'day' ? ' The Spend report shows it given back.' : '';
  return `Give back the ${formatUsd(budget.progress?.spent?.amount ?? null)} this key has spent ${when}, so its ${adjective} budget starts again from $0.00. Its workspace's and the organisation's budgets still count it; a ${adjective} per-key default on this key counts it given back too.${report}`;
}

/** Why a key's spend is given back: the reason, its label, and its hint. */
export const ADJUSTMENT_REASONS: readonly (readonly [AdjustmentReason, string, string])[] = [
  ['grant', 'Give it room again', "The key needs this window's budget back."],
  ['correction', 'Correct the count', 'The spend was counted wrongly.'],
  ['refund', 'A refund', 'The provider refunded these calls.'],
];

/**
 * A fresh `Idempotency-Key` for one adjustment. `getRandomValues`, since
 * `randomUUID` is missing from a page served over plain HTTP.
 */
export function newIdempotencyKey(random: (bytes: Uint8Array<ArrayBuffer>) => Uint8Array = (bytes) => crypto.getRandomValues(bytes)): string {
  return `dash-${Array.from(random(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

// ── Usage: dimensions, coverage, series ──────────────────────────────────────

/** The usage group-bys at a tier: people and workspaces only once there is more than one person. */
export function usageDimensions(base: readonly UsageGroupBy[], tier: IdentityTier | null): readonly UsageGroupBy[] {
  if (tier === null || !disclosureFor(tier).attributionDimensions) return base;
  return [...base, 'user', 'workspace'];
}

/**
 * What a usage report calls a dimension: a person and a workspace by name,
 * `agent` by what it holds (the public model id a request named), the rest as
 * they are.
 */
export function usageDimensionLabel(dimension: UsageGroupBy): string {
  return dimension === 'user' ? 'Person' : dimension === 'workspace' ? 'Workspace' : dimension === 'agent' ? 'Model alias' : dimension.charAt(0).toUpperCase() + dimension.slice(1);
}

/** "Cost known for 912 of 1,000 calls · 23 errored calls carry no usage". */
export function coverageLine(coverage: UsageCoverage | undefined): string | null {
  if (coverage === undefined || coverage.calls === 0) return null;
  const parts = [`Cost known for ${coverage.costReported.toLocaleString('en-US')} of ${coverage.calls.toLocaleString('en-US')} calls`];
  if (coverage.errored > 0) parts.push(`${coverage.errored.toLocaleString('en-US')} errored call${coverage.errored === 1 ? '' : 's'} carry no usage`);
  return parts.join(' · ');
}

/** The series a usage range reads: every series is bounded, so "all time" reads the last 30 days. */
export function seriesWindowFor(range: string, now: number): { readonly interval: UsageSeriesInterval; readonly since: string } {
  const hour = 3_600_000;
  const span = range === '1h' ? hour : range === '24h' ? 24 * hour : range === '7d' ? 7 * DAY_MS : 30 * DAY_MS;
  const interval: UsageSeriesInterval = range === '1h' ? 'minute' : range === '24h' || range === '7d' ? 'hour' : 'day';
  return { interval, since: new Date(now - span).toISOString() };
}

export type SeriesMetric = 'costUsd' | 'calls' | 'totalTokens';

export interface ChartSegment {
  readonly series: string;
  readonly colour: number;
  readonly value: number;
  /** Bottom and height of the segment, as fractions of the tallest column. */
  readonly from: number;
  readonly height: number;
}

export interface ChartColumn {
  readonly bucket: string;
  readonly total: number;
  readonly segments: readonly ChartSegment[];
}

export interface ChartModel {
  readonly columns: readonly ChartColumn[];
  readonly max: number;
  /** Each series, its colour slot (1–8, or 0 for the fold of the rest), and whether it is drawn. */
  readonly legend: readonly { readonly series: string; readonly label: string; readonly colour: number; readonly hidden: boolean; readonly total: number }[];
}

export const GROUP_OTHER = '__other__';

interface ChartPointInput {
  readonly calls: number;
  readonly totalTokens: number;
  readonly costUsd?: number;
}

/** What a chart reads of a series: its buckets, and each series' window totals and sparse points. A usage series is one; so is the Spend report's days. */
export interface ChartSeriesInput {
  readonly buckets: readonly string[];
  readonly series: readonly { readonly name: string; readonly totals: ChartPointInput; readonly points: readonly (ChartPointInput & { readonly bucket: string })[] }[];
}

/**
 * Stacked columns from a usage series. Colours follow the series' rank, not
 * its name, so the biggest series is always the first colour; the fold of
 * everything else is its own neutral colour, named `otherLabel`. Hidden
 * series stay in the legend so they can be shown again.
 */
export function seriesChartModel(
  response: ChartSeriesInput,
  metric: SeriesMetric,
  hidden: ReadonlySet<string> = new Set(),
  label: (name: string) => string = (name) => name,
  otherLabel = 'Everything else',
): ChartModel {
  const valueOf = (point: ChartPointInput): number => (metric === 'calls' ? point.calls : metric === 'totalTokens' ? point.totalTokens : point.costUsd ?? 0);
  let slot = 0;
  const legend = response.series.map((series) => ({
    series: series.name,
    label: series.name === GROUP_OTHER ? otherLabel : label(series.name),
    colour: series.name === GROUP_OTHER ? 0 : Math.min(8, (slot += 1)),
    hidden: hidden.has(series.name),
    total: valueOf(series.totals),
  }));
  const shown = response.series.filter((series) => !hidden.has(series.name));
  const byBucket = response.buckets.map((bucket) => {
    const values = shown.map((series) => ({ series: series.name, value: Math.max(0, valueOf(series.points.find((point) => point.bucket === bucket) ?? { calls: 0, totalTokens: 0 })) }));
    return { bucket, values, total: values.reduce((sum, entry) => sum + entry.value, 0) };
  });
  const max = Math.max(0, ...byBucket.map((column) => column.total));
  const columns = byBucket.map((column) => {
    let from = 0;
    const segments: ChartSegment[] = [];
    for (const entry of column.values) {
      if (entry.value <= 0) continue;
      const height = max === 0 ? 0 : entry.value / max;
      segments.push({ series: entry.series, colour: legend.find((item) => item.series === entry.series)?.colour ?? 0, value: entry.value, from, height });
      from += height;
    }
    return { bucket: column.bucket, total: column.total, segments };
  });
  return { columns, max, legend };
}

/** A bucket label short enough for an axis: the hour, or the day. */
export function bucketLabel(bucket: string, interval: UsageSeriesInterval): string {
  const at = new Date(bucket);
  if (Number.isNaN(at.getTime())) return bucket;
  if (interval === 'day') return `${MONTHS[at.getUTCMonth()]} ${at.getUTCDate()}`;
  return `${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())}`;
}

// ── Names ────────────────────────────────────────────────────────────────────

export interface EntityNameView {
  readonly text: string;
  readonly deleted: boolean;
  readonly state: string;
}

const ENTITY_WORDS: Readonly<Record<string, string>> = { key: 'key', user: 'person', workspace: 'workspace', management_key: 'admin key' };

/** A name as a report shows it: the directory's name, or "Deleted key · 01JAB…" once it is gone. */
export function entityName(id: string, ref: AttributionEntityRef | undefined, kind: keyof typeof ENTITY_WORDS | string): EntityNameView {
  const short = id.length > 12 ? `${id.slice(0, 10)}…` : id;
  const word = ENTITY_WORDS[kind] ?? kind;
  if (ref === undefined || ref.state === 'deleted' || ref.name === null) {
    return ref === undefined ? { text: short, deleted: false, state: 'unknown' } : { text: `Deleted ${word} · ${short}`, deleted: true, state: 'deleted' };
  }
  return { text: ref.name, deleted: false, state: ref.state };
}

export function directoryRef(directory: AttributionDirectoryView | undefined, dimension: UsageGroupBy, id: string): AttributionEntityRef | undefined {
  if (directory === undefined) return undefined;
  if (dimension === 'key') return directory.keys[id];
  if (dimension === 'user') return directory.users[id];
  if (dimension === 'workspace') return directory.workspaces[id];
  return undefined;
}

// ── Copy as curl ─────────────────────────────────────────────────────────────

/**
 * A control-plane request as a script would send it: the admin key comes
 * from `$TOKEDEX_ADMIN_KEY`, never from this page, so the command can be
 * pasted into a ticket or a runbook as it is.
 */
export function controlCurl(spec: RequestSpec, origin: string): string {
  const base = origin.replace(/\/+$/, '');
  const parts = [`curl -X ${spec.method} ${shellQuote(base + spec.url)}`, `-H "Authorization: Bearer $TOKEDEX_ADMIN_KEY"`];
  for (const [name, value] of Object.entries(spec.headers)) parts.push(`-H ${shellQuote(`${name}: ${value}`)}`);
  if (spec.body !== undefined) parts.push(`-d ${shellQuote(spec.body)}`);
  return parts.join(' \\\n  ');
}

// ── The first key and who the dashboard is ───────────────────────────────────

/**
 * Whether this principal mints a key for themself, or has an administrator
 * issue it. An admin key's first key is one nobody holds, so it mints one
 * only where its grants reach such a key (`unownedKeyReach`).
 */
export function firstKeyMode(me: Pick<MeView, 'kind' | 'selfServe' | 'grants'>): SelfServeMode {
  if (me.kind === 'master') return 'direct';
  if (me.kind === 'user') return me.selfServe ?? 'none';
  const reach = unownedKeyReach(me.grants);
  return reach === 'anywhere' || reach.length > 0 ? 'direct' : 'none';
}

/**
 * The workspaces an admin key may mint an API key nobody holds in, as the
 * gateway judges that mint: every one (`anywhere`) when a statement holding
 * `inference_keys.manage` names no workspace, else those its statements name.
 * A statement held to people (`userIds`, `self`) reaches no unowned key.
 */
export function unownedKeyReach(grants: readonly GrantStatementView[] | null): 'anywhere' | readonly string[] {
  const reach = new Set<string>();
  for (const statement of grants ?? []) {
    if (!statement.permissions.includes('inference_keys.manage')) continue;
    const scope = statement.scope;
    if (scope['userIds'] !== undefined || scope['self'] === true) continue;
    if (scope['workspaceIds'] === undefined) return 'anywhere';
    for (const workspaceId of strings(scope['workspaceIds'])) reach.add(workspaceId);
  }
  return [...reach];
}

/**
 * The workspaces a person may mint a key of their own in, as the gateway
 * judges that mint (`meAllows`, over a key in that workspace that they
 * hold): every one (`anywhere`) when a statement holding
 * `inference_keys.manage` covers them without naming a workspace (an org
 * Owner's or Admin's), else each workspace a statement names that covers
 * them there, a developer's held to their own keys (`self`) among them. Only
 * a person holds a key of their own.
 */
export function ownKeyReach(me: Pick<MeView, 'kind' | 'id' | 'grants'> | null): 'anywhere' | readonly string[] {
  if (me === null || me.kind !== 'user' || me.id === null) return [];
  const userId = me.id;
  const mints = (workspaceId: string | null) => meAllows(me, 'inference_keys.manage', { workspaceId, userId });
  // A key in no workspace is covered only by a statement that names none, which covers every workspace.
  if (mints(null)) return 'anywhere';
  return [...new Set((me.grants ?? []).flatMap((statement) => strings(statement.scope['workspaceIds'])))].filter(mints);
}

/**
 * What a workspace's key preview says of the bounds its caller mints within,
 * so the first key asks for no more than they may have and is never refused
 * (a contractor whose access ends in a week, a person held to three models):
 * the most the key may name (null: no bound of the workspace's own), and
 * when it would expire: its template's lifetime, ended sooner by the
 * workspace's policy or the holder's access (null: never).
 */
export interface FirstKeyShape {
  readonly models?: readonly string[] | null;
  readonly latestExpiresAt?: string | null;
}

/** Nothing the caller may mint fits: the flow says so instead of asking and being refused. */
export class FirstKeyUnavailable extends Error {}

/**
 * When the first key ends: the instant its preview gives (its template's
 * lifetime, or a bound of the caller's), sent as that instant, which is never
 * past it, whichever clock is ahead; else the one-click default.
 */
export function firstKeyExpiry(shape: FirstKeyShape | undefined): ExpiryChoice {
  const latest = shape?.latestExpiresAt ?? null;
  const latestMs = latest === null ? NaN : Date.parse(latest);
  return Number.isFinite(latestMs) ? { expiresAt: new Date(latestMs).toISOString() } : { expiresIn: ONE_CLICK_KEY_EXPIRY };
}

/**
 * The first key's mint body: every model (including ones added later) unless
 * the caller's shape bounds them to the list the workspace allows, and the
 * end `firstKeyExpiry` gives.
 */
export function firstKeyDraft(input: {
  readonly name: string;
  readonly now: number;
  readonly owner?: KeyOwnerView;
  readonly extension?: unknown;
  readonly shape?: FirstKeyShape;
}): InferenceKeyDraft {
  const models = input.shape?.models ?? null;
  if (models !== null && models.length === 0) throw new FirstKeyUnavailable('No model this gateway serves is open to you yet. Ask an administrator for one.');
  const expiry = firstKeyExpiry(input.shape);
  if ('expiresAt' in expiry && Date.parse(expiry.expiresAt) <= input.now) throw new FirstKeyUnavailable('Your access here has ended, so no new key can be made. Ask an administrator.');
  return {
    name: input.name,
    allowedModels: models === null ? null : [...models],
    expiry,
    ...(input.owner === undefined ? {} : { owner: input.owner }),
    ...(input.extension === undefined ? {} : { extension: input.extension }),
  };
}

/**
 * What the master key is, said the same way wherever the dashboard explains
 * it: the banner, the Account page and the sign-in card. Shown on a
 * one-person install too, so it avoids the words that install hides.
 */
export const MASTER_KEY_EXPLAINER =
  "The master key is this gateway's administrator credential: it can change everything, and what you do with it is recorded as the master key, not as a person. User accounts sign in as themselves, with their own keys and only the access they're given.";

/** What a session's dashboard should call its principal in the corner. */
export function principalLabel(me: Pick<MeView, 'kind' | 'name'>): string {
  if (me.kind === 'master') return 'Master key';
  if (me.kind === 'management_key') return `Admin key · ${me.name}`;
  return me.name;
}

/** An avatar's letters: the first of a name's first and last words. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter((word) => word !== '');
  const picked = words.length > 1 ? [...words.slice(0, 1), ...words.slice(-1)] : words;
  return picked.map((word) => Array.from(word)[0] ?? '').join('').toUpperCase();
}

// ── A person in Users ────────────────────────────────────────────────────────

/**
 * The tabs of a person's drawer: their sessions and identities for whoever
 * the gateway shows them to, and the Danger zone only where it says the
 * reader may act on them (`manageable`), which a workspace admin never may,
 * nor an org Admin on an Owner.
 */
export function userDrawerTabs(user: Pick<UserView, 'identities' | 'manageable' | 'status'>, budgets = false): readonly string[] {
  return ['Profile', 'Access', ...(budgets ? ['Budget'] : []), ...(user.identities !== null ? ['Sessions', 'Identities'] : []), ...(user.manageable && user.status !== 'deprovisioned' ? ['Danger zone'] : [])];
}

/** The drawer tab a link opens (`?userTab=`): one the drawer offers, else its Profile. */
export function userDrawerInitialTab(asked: string, tabs: readonly string[]): string {
  return tabs.find((tab) => tab.toLowerCase() === asked.toLowerCase()) ?? 'Profile';
}

/** What a person's drawer offers to do to them, each where the gateway would take it. */
export interface UserDrawerActions {
  /** The Profile tab's name. */
  readonly rename: boolean;
  /** The Danger zone's Disable, or Enable. */
  readonly disable: boolean;
  /** The Danger zone's reset link, for someone who may sign in. */
  readonly resetLink: boolean;
  /** Sign out everywhere, and each session's Sign out. */
  readonly endSessions: boolean;
  /** Each linked identity's Unlink. */
  readonly unlink: boolean;
  readonly offboard: boolean;
  /** Allow provisioning again, after the provider deleted them or they were offboarded: shown on the Profile tab, which an offboarded person keeps. */
  readonly clearProvisioning: boolean;
}

/**
 * What the Danger zone's status button does. For someone a provider
 * provisions, it follows the administrator's hold, not their status: a person
 * the provider deactivated can still be held, so its later "active" does not
 * enable them, and a hold is released rather than the person enabled.
 */
export function statusAction(user: Pick<UserView, 'status' | 'managedBy'>): { readonly verb: 'disable' | 'enable'; readonly label: string } {
  const managed = user.managedBy !== null && !user.managedBy.removed ? user.managedBy : null;
  if (managed === null) return user.status === 'disabled' ? { verb: 'enable', label: 'Enable' } : { verb: 'disable', label: 'Disable' };
  if (managed.localHold) return { verb: 'enable', label: 'Release hold' };
  return user.status === 'disabled' ? { verb: 'disable', label: 'Hold disabled' } : { verb: 'disable', label: 'Disable' };
}

/**
 * The person actions a drawer offers, as the gateway says this reader may
 * take them (`manageable`, `signInManageable`), on someone not yet
 * offboarded. A person unlinks their own identities whoever else may (the
 * gateway still refuses an authoritative provider's).
 */
export function userDrawerActions(user: Pick<UserView, 'manageable' | 'signInManageable' | 'status' | 'managedBy'>, self: boolean): UserDrawerActions {
  const open = user.status !== 'deprovisioned';
  const signIn = user.signInManageable;
  return {
    // A provider that provisions them over SCIM owns their name.
    rename: user.manageable && open && !provisioned(user),
    disable: user.manageable && open,
    resetLink: signIn && user.status === 'active',
    endSessions: signIn,
    unlink: signIn || self,
    offboard: signIn && open,
    clearProvisioning: signIn && user.managedBy?.removed === true,
  };
}

// ── Offboarding decisions ────────────────────────────────────────────────────

export type OffboardingChoice = { readonly action: OffboardingAction; readonly grace: OffboardingGrace; readonly to?: KeyOwnerView };

/** Every row of a plan, in the order the wizard lists them. */
export function offboardingRows(plan: OffboardingPlanView): readonly OffboardingRowView[] {
  return [...plan.personalKeys, ...plan.personalTokens, ...plan.automationKeys, ...plan.othersKeys];
}

/** A row's defaults: the action and the grace the gateway proposes. */
export function defaultOffboardingChoice(row: OffboardingRowView): OffboardingChoice {
  return { action: row.defaultAction, grace: row.defaultGrace };
}

/** Every planned key with its default action and grace, as the wizard starts. */
export function defaultOffboardingChoices(plan: OffboardingPlanView): Readonly<Record<string, OffboardingChoice>> {
  const choices: Record<string, OffboardingChoice> = {};
  for (const row of offboardingRows(plan)) choices[row.keyId] = defaultOffboardingChoice(row);
  return choices;
}

/** The body `deprovision` takes: the digest of the plan reviewed, and one decision per key. */
export function deprovisionDecision(plan: OffboardingPlanView, choices: Readonly<Record<string, OffboardingChoice>>): DeprovisionDecision {
  const keys: Record<string, { action: OffboardingAction; to?: KeyOwnerView; grace?: OffboardingGrace }> = {};
  for (const row of offboardingRows(plan)) {
    const choice = choices[row.keyId] ?? defaultOffboardingChoice(row);
    keys[row.keyId] = {
      action: choice.action,
      ...(choice.action === 'transfer' || choice.action === 'rotate' ? { grace: choice.grace } : {}),
      ...(choice.action === 'transfer' && choice.to !== undefined ? { to: choice.to } : {}),
    };
  }
  return { planDigest: plan.planDigest, keys };
}

/** What the wizard must still have before it can submit: a target for every transfer. */
export function offboardingIncomplete(plan: OffboardingPlanView, choices: Readonly<Record<string, OffboardingChoice>>): readonly string[] {
  return offboardingRows(plan)
    .filter((row) => choices[row.keyId]?.action === 'transfer' && choices[row.keyId]?.to === undefined)
    .map((row) => row.name);
}

/** The new secrets an offboarding revealed that have not been copied yet: the wizard's Done waits for none. */
export function offboardingUncopied(revealed: readonly Pick<RevealedTokenView, 'keyId' | 'name'>[], copied: ReadonlySet<string>): readonly string[] {
  return revealed.filter((entry) => !copied.has(entry.keyId)).map((entry) => entry.name);
}

/**
 * What a close of the offboarding wizard (Escape, the backdrop, ×) does.
 * Nothing while the offboarding is being applied: closed then, it lands and
 * the new secrets it reveals are never shown. After it, while a new secret
 * is not copied, it asks first, as a revealed key does: each is shown once,
 * and its old secret has already stopped working.
 */
export function offboardingClose(state: { readonly pending: boolean; readonly uncopied: readonly string[] }): 'ignore' | 'ask' | 'close' {
  if (state.pending) return 'ignore';
  return state.uncopied.length > 0 ? 'ask' : 'close';
}

// ── Pricing ──────────────────────────────────────────────────────────────────

const SOURCE_LABELS: Readonly<Record<string, string>> = {
  deployment: 'Endpoint price',
  override: 'Your price',
  catalogue: 'Catalogue',
};

const REVIEWED_FACT_LABELS: Readonly<Record<PricingRowView['catalogueReviewed'][number]['fact'], string>> = {
  rates: 'List price',
  cacheWriteLong: 'Hour-long cache write',
  toolCalls: 'Hosted tool fees',
  free: 'Free of charge',
};

/** A reviewed catalogue price fact as the drawer links it. */
export function reviewedFactLabel(fact: PricingRowView['catalogueReviewed'][number]['fact']): string {
  return REVIEWED_FACT_LABELS[fact];
}

export function priceSourceLabel(source: string | null): string {
  return source === null ? 'No price' : SOURCE_LABELS[source] ?? source;
}

/** Endpoint rates are edited only with their own declaration, never a provider/model override. */
export function endpointPriceEditHref(deploymentId: string, models: PricingView['models'], provider?: string): string {
  const model = models.find((candidate) => candidate.kind === 'custom' && candidate.deploymentIds.includes(deploymentId));
  return model === undefined ? '/models/' : `/models/?q=${encodeURIComponent(model.id)}&editCustom=${encodeURIComponent(model.id)}${provider === undefined ? '' : `&editProvider=${encodeURIComponent(provider)}`}`;
}

/** A USD per million tokens rate a person typed, as the gateway takes it, or null. */
export function normalisePerMillion(value: string): string | null {
  const trimmed = value.trim().replace(/^\$/, '');
  if (!/^(0|[1-9]\d{0,6})(\.\d{1,6})?$/.test(trimmed)) return null;
  return trimmed;
}

/** The pricing rows a budget meter warns about: unpriced models are refused under a budget by default. */
export function unpricedRows(pricing: PricingView): readonly PricingRowView[] {
  return pricing.data.filter((row) => row.source === null);
}
