// The wire shapes the dashboard reads from the user-management foundation
// routes (`/auth/v1/*`, `/control/v1/*`), as the pure parsers in `shared.ts`
// narrow them. Types only: nothing here reaches the browser as code.
//
// These are the dashboard's view of the gateway's replies, not a second
// contract. Fields the dashboard does not read are left out, and every parser
// tolerates additive fields, so the gateway may grow a reply without breaking
// an older dashboard build.
//
// The closed vocabularies both sides name (the identity tier, user status,
// secret and invite states) are defined here once, and the gateway imports
// them through `@tokedex/gateway-dashboard/user-management`, as it does the
// control-event and token-grammar types: the gateway depends on this package,
// never the reverse. The sign-in refusal codes, which the gateway also needs
// as values, are `../sign-in-error-codes.ts`, and Add to Slack's are
// `../alert-slack-install-codes.ts`.

import type { SlackInstallSettingsReason } from '../alert-slack-install-codes.js';
import type { CatalogueClientProfile, CodexSearch } from '../model-choice.js';

/** Derived by the gateway from active people, pending invites and runnable identity providers. */
export type IdentityTier = 'solo' | 'team' | 'enterprise';

// ── /auth/v1 ─────────────────────────────────────────────────────────────────

export type AuthMethodView =
  | { readonly type: 'oidc'; readonly id: string; readonly displayName: string }
  /** `minLength`: the install's password minimum, which an Owner can raise. */
  | { readonly type: 'password'; readonly breakGlassOnly: boolean; readonly minLength: number }
  | { readonly type: 'bearer'; readonly accepts: readonly ('management_key' | 'master_key')[] };

/** `GET /auth/v1/config`: what the sign-in card offers. Never a count or an issuer. */
export interface AuthConfigView {
  readonly methods: readonly AuthMethodView[];
  readonly ssoRequired: boolean;
  /** No account has ever been made: the card leads with the master key and locks the password form. */
  readonly firstRun: boolean;
  readonly csrfHeader: string;
}

export type PrincipalKind = 'master' | 'management_key' | 'user';

export interface PrincipalSummary {
  readonly kind: PrincipalKind;
  readonly id: string | null;
  readonly name: string;
  readonly breakGlass: boolean;
}

export interface SessionView {
  readonly id: string;
  readonly kind: PrincipalKind;
  readonly method: string;
  readonly createdAt: string;
  readonly authenticatedAt: string;
  readonly lastSeenAt: string;
  readonly idleExpiresAt: string;
  readonly absoluteExpiresAt: string;
  readonly stepUpUntil: string | null;
  readonly client: { readonly agent: string | null; readonly ipPrefix: string | null };
  /** Only on `GET /control/v1/sessions`: the session this page rides. */
  readonly current: boolean;
}

/** A sign-in, an exchange, a step-up or a password change: the session and its CSRF token. */
export interface SessionEstablished {
  readonly principal: PrincipalSummary | null;
  readonly session: SessionView | null;
  readonly csrfToken: string;
}

export interface InviteInspectView {
  readonly inviter: string;
  readonly targetLabel: string;
  readonly email: string | null;
  readonly emailLocked: boolean;
  readonly expiresAt: string;
  readonly password: boolean;
  readonly providers: readonly { readonly id: string; readonly displayName: string }[];
}

export interface ResetInspectView {
  readonly emailMasked: string;
  readonly expiresAt: string;
}

// ── /control/v1: who am I, what is on ────────────────────────────────────────

export type SelfServeMode = 'direct' | 'none';

export interface MeView {
  readonly kind: PrincipalKind;
  readonly id: string | null;
  readonly name: string;
  readonly breakGlass: boolean;
  readonly via: string;
  /** Every permission this principal holds somewhere; the master key holds them all. */
  readonly permissions: readonly string[];
  /** Those it holds install-wide: a list served only to unscoped readers (the audit log, the trace list) asks for one. */
  readonly installPermissions: readonly string[];
  /** Where it holds them, statement by statement; null for the master key, which holds every one everywhere. */
  readonly grants: readonly GrantStatementView[] | null;
  readonly csrfToken: string | null;
  readonly stepUpUntil: string | null;
  readonly selfServe: SelfServeMode | null;
}

export interface FeaturesView {
  readonly identityTier: IdentityTier;
  /** The workspaces pages' stage and switches, which `parseWorkspaceFlags` reads. */
  readonly workspaces: Readonly<Record<string, boolean | number | string>>;
  /**
   * The gateway sends its store's status only to an install-scope
   * `status.read` reader; for anyone else `parseFeatures` fills a placeholder
   * (an empty backend, not replicated, no bound, age 0) that nothing renders.
   */
  readonly accessStore: {
    readonly backend: string;
    readonly replicated: boolean;
    readonly propagationBoundMs: number | null;
    readonly snapshotAgeMs: number;
  };
}

export interface CatalogueModelView {
  readonly codexSearch?: CodexSearch;
  readonly id: string;
  /** The client dialects the Group serves. */
  readonly clientDialects: readonly string[];
  /** What serves it; absent from a gateway that does not say. */
  readonly kind?: 'group' | 'model-group' | 'custom';
  readonly clientProfiles?: Readonly<Record<string, CatalogueClientProfile>>;
}

export interface PermissionPresetView {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly permissions: readonly string[];
  /** A preset that only makes sense confined to one scope (one owner, one workspace). */
  readonly requiredScope: string | null;
}

// ── Keys ─────────────────────────────────────────────────────────────────────

export type KeyType = 'inference' | 'management';
export type KeyServerStatus = 'active' | 'disabled' | 'revoked' | 'expired' | 'awaiting_pickup';
export type SecretState = 'current' | 'grace' | 'retired';

export interface KeySecretView {
  readonly generation: number;
  readonly state: SecretState;
  readonly createdAt: string | null;
  /** Set on a superseded secret: when its grace ends. */
  readonly notAfter: string | null;
  readonly lastUsedAt: string | null;
}

export interface KeyOwnerView {
  readonly kind: 'personal' | 'service' | 'none';
  readonly userId: string | null;
  readonly workspaceId: string | null;
}

export interface GrantStatementView {
  readonly permissions: readonly string[];
  readonly scope: Readonly<Record<string, unknown>>;
}

export interface KeyView {
  readonly type: KeyType;
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  /** `tokedex_ik_<keyId>_…`: names the key and discloses nothing. */
  readonly preview: string;
  readonly status: KeyServerStatus;
  readonly owner: KeyOwnerView;
  /** Inference keys: null is every model. */
  readonly allowedModels: readonly string[] | null;
  readonly allowedProviders: readonly string[] | null;
  /** Management keys. */
  readonly grants: readonly GrantStatementView[] | null;
  readonly preset: string | null;
  readonly rpm: number | null;
  readonly tags: readonly string[];
  readonly heldBy: { readonly userId: string | null; readonly label: string | null } | null;
  readonly createdAt: string | null;
  readonly createdBy: { readonly kind: string; readonly id: string | null } | null;
  readonly expiresAt: string | null;
  readonly disabledAt: string | null;
  readonly revokedAt: string | null;
  readonly revokedReason: string | null;
  readonly lastUsedAt: string | null;
  readonly secrets: readonly KeySecretView[];
}

/** One change the gateway made so a key fits where it lives: an expiry, its models, its rate. */
export interface KeyAdjustmentView {
  readonly field: string;
  readonly from: unknown;
  readonly to: unknown;
  readonly reason: string;
}

/** A mint, rotate or pickup: the view plus its token, exactly once. */
export interface MintedKeyView extends KeyView {
  /** Null for a secretless offer, which its holder picks up. */
  readonly token: string | null;
  readonly shownOnce: string | null;
  /** What the mint changed from what was asked, as a key preview reports it. */
  readonly adjustments: readonly KeyAdjustmentView[];
}

export interface KeyListView {
  readonly data: readonly KeyView[];
  readonly next: string | null;
}

// ── People ───────────────────────────────────────────────────────────────────

export type UserStatus = 'active' | 'disabled' | 'deprovisioned';

export interface RoleAssignmentView {
  readonly id: string;
  readonly role: string;
  readonly scope: Readonly<Record<string, string>>;
  readonly source: string;
  readonly providerId: string | null;
  readonly expiresAt: string | null;
  /**
   * Whether the reader may change when this role ends, or remove it, as
   * `PUT /users/:id/role-assignments` would allow. False unless the gateway
   * says so.
   */
  readonly changeable: boolean;
}

export interface UserIdentityView {
  readonly id: string;
  readonly providerId: string;
  readonly displayName: string | null;
  readonly issuerHost: string;
  readonly linkedAt: string | null;
  readonly status: string;
  readonly authoritative: boolean | null;
}

export interface UserView {
  readonly id: string;
  readonly email: string;
  readonly emailVerified: boolean;
  readonly displayName: string;
  readonly status: UserStatus;
  readonly breakGlass: boolean;
  readonly via: string;
  readonly createdAt: string | null;
  readonly assignments: readonly RoleAssignmentView[];
  /** Install-scope readers and the person themself only. */
  readonly identities: readonly UserIdentityView[] | null;
  readonly lastSignInAt: string | null;
  readonly lastSignInMethod: string | null;
  /**
   * Whether the reader may rename, disable and enable this person. False
   * unless the gateway says so.
   */
  readonly manageable: boolean;
  /**
   * Whether the reader may also create them a reset link, end their
   * sessions, unlink their identities and offboard them: only a person's
   * session may, never a key signed in to the dashboard. False unless the
   * gateway says so.
   */
  readonly signInManageable: boolean;
  /** The identity provider that provisions them over SCIM; null when none does. */
  readonly managedBy: ManagedByView | null;
}

/**
 * Who provisions a person over SCIM. `idpActive` is what the provider says;
 * `localHold` is an administrator's Disable, which the provider's "active"
 * does not undo; `removed` is that the provider deleted them.
 */
export interface ManagedByView {
  readonly providerId: string;
  /** The record's id, which an administrator clears once the provider deleted it. */
  readonly recordId: string;
  readonly idpActive: boolean;
  readonly localHold: boolean;
  readonly removed: boolean;
}

export interface UserListView {
  readonly data: readonly UserView[];
  readonly next: string | null;
}

/** `GET /control/v1/release`, as Help shows it. */
export interface ReleaseView {
  /** `X.Y.Z`, or `source` for a build that is not an exact release. */
  readonly version: string;
  /** The catalogue this replica serves; null when the gateway runs without one. */
  readonly catalogueRevision: string | null;
  /** Whether that catalogue is the one this release ships. */
  readonly isReleaseCatalogue: boolean;
  /** The digest shipped by the running release. Only compare with an explicitly reported active digest. */
  readonly releaseRevision: string | null;
  /** Available only when the local Node launcher has connected to this gateway. */
  readonly launcher?: { readonly cliVersion: string; readonly previous?: 'upgraded' };
  /** The gateway's daily check for a newer release. */
  readonly update: ReleaseUpdateView;
}

export interface ReleaseUpdateView {
  /** When the gateway last received this result, in milliseconds since the epoch. */
  readonly checkedAt: number | null;
  /** `available`, `current`, `unknown` (not checked yet, or GitHub unreachable), `off` or `source`. */
  readonly state: string;
  readonly latest: string | null;
  /** The release notes, only ever Tokedex's own release page. */
  readonly url: string | null;
  /** `known` when the new release upgrades this gateway's catalogue; `check` when its change needs a check first. */
  readonly catalogue: 'known' | 'check' | null;
}

export type ProfileView =
  | { readonly kind: 'master'; readonly accountsExist: boolean; readonly breakGlass: boolean }
  | { readonly kind: 'management_key'; readonly id: string }
  | {
      readonly kind: 'user';
      readonly user: UserView;
      readonly hasPassword: boolean;
      readonly mayHoldPassword: boolean;
      /** Whether a password can confirm it is them now: they hold one, and may sign in with it. */
      readonly stepUpByPassword: boolean;
      readonly stepUpUntil: string | null;
    };

export type InviteState = 'pending' | 'used' | 'expired' | 'revoked';

export interface InviteView {
  readonly id: string;
  readonly email: string | null;
  readonly targetLabel: string;
  readonly adminGrade: boolean;
  readonly status: InviteState;
  readonly createdAt: string | null;
  readonly expiresAt: string | null;
  readonly consumedBy: string | null;
  /** Only in the reply that created or regenerated it: the link, once. */
  readonly url: string | null;
}

export interface InviteTargetView {
  readonly target: unknown;
  readonly label: string;
  readonly description: string | null;
  readonly adminGrade: boolean;
}

export type OffboardingAction = 'revoke' | 'transfer' | 'rotate' | 'keep';

export type OffboardingGrace = 'now' | '1h' | '24h';

export interface OffboardingRowView {
  readonly keyId: string;
  readonly name: string;
  readonly type: KeyType;
  readonly lastUsedAt: string | null;
  readonly actions: readonly OffboardingAction[];
  readonly defaultAction: OffboardingAction;
  /** How long an old secret may keep working after a rotate or transfer; a management key offers only `now`. */
  readonly graces: readonly OffboardingGrace[];
  readonly defaultGrace: OffboardingGrace;
  /** Whether the person leaving could hold the current secret. */
  readonly holdsSecret: boolean;
  /** The key of theirs this one was minted or revealed through. */
  readonly via: string | null;
  /** Whose personal key this is, for another person's key. */
  readonly holder: string | null;
}

export interface OffboardingPlanView {
  readonly userId: string;
  readonly planDigest: string;
  readonly sessions: number;
  readonly personalKeys: readonly OffboardingRowView[];
  readonly personalTokens: readonly OffboardingRowView[];
  readonly automationKeys: readonly OffboardingRowView[];
  /** Other people's keys the person created or offered: kept or revoked, never rotated. */
  readonly othersKeys: readonly OffboardingRowView[];
  readonly pendingInvites: number;
  /** Where a personal key may move: a workspace key in the open workspace it is in. */
  readonly transferTargets: readonly { readonly label: string; readonly to: KeyOwnerView }[];
  /** The organisation and workspace roles the person holds, and where each came from. */
  readonly roles: readonly OffboardingRoleView[];
  readonly notes: readonly string[];
}

/** One role an offboarding review lists: an organisation role when `workspaceName` is null. */
export interface OffboardingRoleView {
  readonly role: string;
  readonly workspaceName: string | null;
  /** `manual`, `invite` or `idp`. */
  readonly source: string;
  readonly providerId: string | null;
  readonly expiresAt: string | null;
}

export interface RevealedTokenView {
  readonly keyId: string;
  readonly name: string;
  readonly token: string;
  readonly warning: string | null;
}

export interface ResetLinkView {
  readonly url: string;
  readonly expiresAt: string | null;
}

export interface SsoProviderView {
  readonly id: string;
  readonly displayName: string;
  readonly issuerHost: string;
  readonly enabled: boolean;
  readonly jit: boolean;
  readonly authoritative: boolean;
  readonly allowedEmailDomains: readonly string[];
  readonly redirectUri: string | null;
  readonly discoveryState: string;
  /** The path the provider pushes to over SCIM, and its records waiting for a person's sign-in; null when SCIM is off. */
  /**
   * Where the provider pushes over SCIM. `conflicts`: records whose identity
   * another person proved, refused status changes until reconciled.
   * `removedUnjoined`: deleted records joined to nobody, cleared here.
   */
  readonly scim: {
    readonly path: string;
    readonly waiting: number;
    readonly conflicts: number;
    readonly removedUnjoined: readonly { readonly id: string; readonly userName: string }[];
  } | null;
}

export interface IdentitySettingsView {
  readonly passwordLogin: boolean;
  readonly ssoRequired: boolean;
  readonly minPasswordLength: number;
  readonly sessionIdleMinutes: number;
  readonly sessionAbsoluteHours: number;
  readonly allowLocalPasswordForSsoUsers: boolean;
  readonly providers: number;
  readonly warnings: readonly string[];
}

// ── Money: budgets, pricing, spend ───────────────────────────────────────────

export interface MoneyView {
  /** A USD decimal string. */
  readonly amount: string;
}

export type BudgetWindow = 'day' | 'week' | 'month' | 'total';

/**
 * `member`: one person's spend in one workspace, which a person's budget there
 * reads. `model`: one model's spend in a workspace (`<workspace id>:<model>`)
 * or across the organisation (`org_default:<model>`).
 */
export interface SpendScopeView {
  readonly kind: 'key' | 'member' | 'user' | 'workspace' | 'org' | 'model';
  readonly id: string;
}

export interface SubjectBudgetView {
  readonly budgetId: string;
  readonly scope: SpendScopeView;
  readonly window: BudgetWindow;
  readonly appliesVia: string;
  readonly limit: MoneyView | null;
  readonly spent: MoneyView | null;
  readonly remaining: MoneyView | null;
  readonly resetsAt: string | null;
  readonly exceeded: boolean;
  readonly constraining: boolean;
}

/**
 * Who a budget's alerts are told to, shown unread with the badge: `admins`,
 * whoever may change it, and `person`, the person it is about (a key's
 * holder, or the person a person's budget binds). Anyone else who may see the
 * budget finds its alerts already read.
 */
export type BudgetAlertRecipient = 'admins' | 'person';

/** One budget as `GET /control/v1/budgets` lists it; amounts are null where the reader is shown none. */
export interface BudgetView {
  readonly id: string;
  /**
   * `id` is the key's, workspace's or person's, or the model's public id; a
   * per-key default's is the workspace it is within. `within` is the
   * workspace a per-key default, a person's or a model's budget is confined
   * to, null for one across the organisation.
   */
  readonly target: { readonly kind: string; readonly id: string | null; readonly within: string | null };
  readonly window: BudgetWindow;
  readonly limit: MoneyView | null;
  readonly unknownPrice: 'block' | 'allow';
  /** `alert`: once spent it raises its alerts and refuses nothing. */
  readonly onLimit: 'refuse' | 'alert';
  /** Percentages of the limit it alerts at, ascending; none, it raises no alerts. */
  readonly alertThresholds: readonly number[];
  /** Who its alerts are told to; none, they are only found under Alerts. */
  readonly alertRecipients: readonly BudgetAlertRecipient[];
  /** Whether it replaces the per-key defaults for its key and window, rather than applying beside them. */
  readonly overridesDefaults: boolean;
  /** Listed for one workspace (`?workspaceId=`), whether it reaches the workspace from the organisation; null in a list for none. */
  readonly inherited: boolean | null;
  readonly counting: 'window' | 'since_creation' | 'member_lifetime';
  /** A `total` budget on one scope: when it began counting. */
  readonly countsFrom: string | null;
  /** Where it stands in its window: `windowStart` names the window, which `resetsAt` ends (never, for a lifetime budget). */
  readonly progress: { readonly spent: MoneyView | null; readonly state: 'ok' | 'warning' | 'exceeded'; readonly windowStart: string | null; readonly resetsAt: string | null } | null;
}

/** Why a budget's counter is adjusted (`POST /control/v1/budgets/:id/adjustments`). */
export type AdjustmentReason = 'grant' | 'correction' | 'refund';

/** `GET /control/v1/spend/subject`: every budget that binds a subject, and the one that binds first. */
export interface SubjectLimitsView {
  readonly budgets: readonly SubjectBudgetView[];
  readonly spend: Readonly<Record<BudgetWindow, MoneyView | null>>;
  readonly rateLimits: readonly { readonly perMinute: number; readonly burst: number }[];
}

export interface PriceRatesView {
  readonly input: string;
  readonly output: string;
  readonly cachedInput?: string;
  readonly cacheWrite?: string;
  readonly cacheWriteLong?: string;
}

export interface PricingRowView {
  readonly deploymentId: string;
  readonly provider: string;
  readonly model: string;
  /** Where the effective price comes from; null is unpriced. */
  readonly source: string | null;
  readonly price: PriceRatesView | null;
  readonly free: boolean;
  /** The day the catalogue's rates were captured; null when the catalogue does not price it or read them from the provider's page. */
  readonly catalogueCapturedAt: string | null;
  /** The vendor pages the catalogue's reviewed price facts were read from. */
  readonly catalogueReviewed: readonly { readonly fact: 'rates' | 'cacheWriteLong' | 'toolCalls' | 'free'; readonly documentation: string; readonly retrievedAt: string }[];
  readonly override: { readonly id: string; readonly free: boolean; readonly note: string | null } | null;
}

export interface PricingView {
  /** The catalogue's model metadata digest; null when the gateway has no catalogue prices. */
  readonly catalogueRevision: string | null;
  readonly deployments: number;
  readonly priced: number;
  readonly unpriced: readonly string[];
  readonly month: { readonly windowStart: string | null; readonly calls: number; readonly unpricedCalls: number; readonly estimatedCalls: number };
  readonly data: readonly PricingRowView[];
  /** Each public model id a key may name and the deployments (`data[].deploymentId`) that answer it; a router's are its candidates'. */
  readonly models: readonly PricedModelView[];
}

export interface PricedModelView {
  readonly id: string;
  readonly kind: string;
  readonly deploymentIds: readonly string[];
}

/** One upstream model's calls recorded with no price, which a price set now can still charge. */
export interface UnpricedModelView {
  readonly provider: string;
  /** The provider's model ID, as overrides name it. */
  readonly model: string;
  /** The gateway model IDs that served them, when the gateway still lists them. */
  readonly models: readonly string[];
  readonly calls: number;
  /** Those whose usage is an estimate: they are priced as estimated. */
  readonly estimatedCalls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationInputTokens: number;
  /** The subset with a recorded cache TTL of one hour or longer, when the report includes it. */
  readonly cacheCreationLongInputTokens?: number;
  readonly firstSeenAt: string | null;
  readonly lastSeenAt: string | null;
  /** The price that covers them now, if any: they can be priced with it. */
  readonly price: { readonly source: string; readonly free: boolean } | null;
  /** Those no price covers yet, such as calls on a deployment the price does not reach: a price is still needed for them. */
  readonly uncoveredCalls: number;
}

export interface UnpricedUsageView {
  /** How long a call with no price is kept to be priced. */
  readonly retentionDays: number;
  readonly data: readonly UnpricedModelView[];
}

/** What pricing a model's unpriced calls did, or (a preview) would do. */
export interface RepriceView {
  readonly calls: number;
  readonly estimatedCalls: number;
  /** Calls still with no price: none covers them. */
  readonly unpricedCalls: number;
  /** Null when the reader may not see money. */
  readonly cost: string | null;
  readonly workspaceIds: readonly string[];
}

// ── Spend alerts ─────────────────────────────────────────────────────────────
//
// The gateway builds these replies to the views below (its own extend them,
// in `access/alerts/routes.ts`, `channel-writer.ts` and `inbox.ts`). The
// channel kinds, delivery states, delivery error codes and mail-server TLS
// modes are also its port's, which cannot depend on this package, so the
// gateway holds the two equal with a compile-time check: a code added on
// either side does not compile until the other names it too.

export type AlertChannelKind = 'email' | 'slack';

export type AlertDeliveryStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'skipped' | 'cancelled';

/**
 * Why a delivery is waiting, or why it ended unsent, as a view shows it.
 * Every way of not reaching a host is one code, `unreachable`, so the
 * dashboard never shows the difference between a refused address and a name
 * that does not resolve.
 */
export type AlertDeliveryErrorCode =
  | 'unreachable'
  | 'aborted'
  | 'redirect_refused'
  | 'http_rejected'
  | 'http_gone'
  | 'http_throttled'
  | 'http_unavailable'
  | 'smtp_auth'
  | 'smtp_rejected'
  | 'smtp_unavailable'
  | 'secret_unavailable'
  | 'not_visible'
  | 'recipient_inactive'
  | 'recipient_removed'
  | 'recipient_invalid'
  | 'channel_disabled'
  | 'channel_deleted'
  | 'filter_changed'
  | 'interrupted'
  | 'expired';

/** How the gateway reaches its mail server: TLS from the first byte, STARTTLS, or neither (with credentials, only to a loopback host). */
export type SmtpTlsMode = 'implicit' | 'starttls' | 'none';

/**
 * A budget's target as an alert stores it: a per-key default (`each`) names
 * the workspace it is confined to, if any, and so do a person's (`user`) and
 * a model's (`model`, its id the public model id).
 */
export type AlertBudgetTargetView =
  | { readonly kind: 'org' }
  | { readonly kind: 'key' | 'workspace'; readonly id: string }
  | { readonly kind: 'user' | 'model'; readonly id: string; readonly within?: { readonly kind: 'workspace'; readonly id: string } }
  | { readonly kind: 'each'; readonly member: 'key'; readonly within?: { readonly kind: 'workspace'; readonly id: string } };

/** `GET /control/v1/alerts`: one budget crossing, as this reader may see it. */
export interface AlertView {
  readonly id: string;
  readonly createdAt: string;
  /** When the spend that crossed was seen; later than its period for a crossing noticed after it ended. */
  readonly observedAt: string;
  readonly read: boolean;
  /** The highest threshold the crossing reached, and every one it reached at once. */
  readonly threshold: number;
  readonly crossed: readonly number[];
  /** Of the limit, rounded down, at most 999. */
  readonly percent: number;
  readonly exhausted: boolean;
  readonly spent: MoneyView;
  /** Both null for a lifetime budget. */
  readonly period: { readonly start: string | null; readonly end: string | null };
  readonly budget: {
    readonly id: string;
    readonly window: BudgetWindow;
    readonly target: AlertBudgetTargetView;
    /** `default`: a per-key default applied to the affected key. */
    readonly appliesVia: 'explicit' | 'default';
    readonly limit: MoneyView;
    readonly thresholds: readonly number[];
    /** False once the budget was deleted. */
    readonly exists: boolean;
  };
  /** `person`: a person's spend, across the organisation, or in `workspace` when the budget binds them only there. */
  readonly affected: {
    /** A model's: `id` and `name` are its public model id. */
    readonly kind: 'org' | 'workspace' | 'key' | 'person' | 'model';
    readonly id: string;
    readonly name: string | null;
    readonly workspace: { readonly id: string; readonly name: string | null } | null;
  };
  /** Dashboard paths: the Spend tab when this reader may open it, else the nearest page they may. */
  readonly links: { readonly spend: string | null; readonly fallback: string | null };
}

/** `GET /control/v1/alerts/unread-count`: the badge. `capped`: there may be more than `count`. */
export interface AlertUnreadView {
  readonly count: number;
  readonly capped: boolean;
}

/**
 * `POST /control/v1/alerts/read`: how many alerts it newly marked. `more`
 * (`all: true` only): unread alerts the reader may see may remain past what
 * the call reached; pass `nextCursor` back as `cursor` to go on from there.
 */
export interface AlertReadView {
  readonly marked: number;
  readonly more: boolean;
  readonly nextCursor?: string;
}

export interface AlertChannelFilterView {
  /** A threshold below this is not sent, 1 to 100. */
  readonly minThreshold: number;
  /** Null: every alert, the whole gateway's included. */
  readonly workspaceIds: readonly string[] | null;
  /** Whether alerts a per-key default budget raises are sent too; they always reach the inbox. */
  readonly perKeyDefaults: boolean;
}

export interface AlertChannelPersonView {
  readonly id: string;
  readonly displayName: string | null;
  readonly email: string | null;
  readonly emailVerified: boolean;
  /** Null when no such person exists any more. */
  readonly status: UserStatus | null;
}

/** Who set part of the alert configuration (a person, or the master key); `current` is false once they could no longer change it. */
export interface SetByView {
  readonly kind: string;
  readonly id: string | null;
  readonly displayName: string | null;
  readonly current: boolean;
}

/**
 * Where a channel added or reconnected through Add to Slack posts, as Slack
 * named it when it made the webhook: never anything of the webhook's URL.
 */
export interface AlertChannelSlackView {
  /** Without a leading `#`. */
  readonly channelName: string;
  readonly teamName: string | null;
  /** The Slack app's page where its incoming webhooks are listed and removed; Slack's list of apps when the app's id is unknown. */
  readonly manageUrl: string;
  /** Whether it was added through the Slack app connected now. */
  readonly currentApp: boolean;
}

/**
 * A channel as an administrator sees it. A Slack channel's incoming-webhook
 * URL is its secret and is never shown, not even in part: `email` is null for
 * one, and only a channel added through Add to Slack says where it posts, by
 * the Slack channel and Slack workspace Slack named (`slack`).
 */
export interface AlertChannelView {
  readonly id: string;
  readonly kind: AlertChannelKind;
  readonly name: string;
  readonly enabled: boolean;
  readonly filter: AlertChannelFilterView;
  readonly email: { readonly people: readonly AlertChannelPersonView[]; readonly addresses: readonly string[] } | null;
  /** Null for an email channel, and for a Slack channel whose URL was pasted, which could point anywhere. */
  readonly slack: AlertChannelSlackView | null;
  /** Who last set where it sends. */
  readonly destinationSetBy: SetByView;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type AlertRecipientView =
  | { readonly kind: 'user'; readonly id: string; readonly displayName: string | null }
  /** Null once the address left the channel: only its digest is kept. */
  | { readonly kind: 'address'; readonly address: string | null }
  /** A Slack channel's incoming webhook. */
  | { readonly kind: 'endpoint' };

export interface AlertDeliveryView {
  readonly id: string;
  readonly alertId: string;
  readonly channelId: string;
  readonly channelKind: AlertChannelKind;
  readonly recipient: AlertRecipientView;
  readonly status: AlertDeliveryStatus;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly lastError: AlertDeliveryErrorCode | null;
  /** The last reply's class (`2xx`, `4xx`, `5xx`), never its code. */
  readonly lastStatus: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly nextAttemptAt: string | null;
  readonly finishedAt: string | null;
}

/** One recipient of a test send, as coarse as a delivery. */
export interface AlertTestResultView {
  readonly recipient: AlertRecipientView;
  readonly outcome: 'sent' | 'failed' | 'skipped';
  readonly error: AlertDeliveryErrorCode | null;
  readonly status: string | null;
}

export interface AlertChannelTestView {
  readonly channelId: string;
  /** The channel as the test went through it: as the gateway read it then, each person's address and status included. */
  readonly channel: AlertChannelView;
  readonly results: readonly AlertTestResultView[];
}

/** The Slack app this install adds Slack channels through. Its Client Secret goes in and is never shown, not even in part. */
export interface AlertSlackAppView {
  readonly clientId: string;
  /**
   * The Redirect URL the app in Slack is known to list: the one in force when
   * it was connected or given another Client ID, or a later one a channel was
   * added or reconnected through since; null when the public URL was not
   * https then and none has been since.
   */
  readonly redirectUrl: string | null;
  /** Whether that is the Redirect URL the replica that answered has, so the app's list in Slack names it. */
  readonly redirectCurrent: boolean;
  /** Who last set its credentials. */
  readonly connectedBy: SetByView;
  readonly updatedAt: string;
  /** The app's id and Slack workspace, as Slack named them for the channel added through it that changed last; null before one is. */
  readonly seenAs: { readonly appId: string | null; readonly teamName: string | null } | null;
}

/** Whether the replica that answered can run Add to Slack, and why not when it cannot. */
export type AlertSlackInstallAvailability =
  | { readonly available: true }
  | { readonly available: false; readonly reason: SlackInstallSettingsReason };

/**
 * `POST /control/v1/alert-slack/installs`: where to send the browser, and
 * the round trip's state and completion key, which only the tab that started
 * it keeps.
 */
export interface AlertSlackInstallView {
  readonly authorizeUrl: string;
  readonly state: string;
  readonly completionKey: string;
}

/**
 * Slack's part of the delivery settings: whether Add to Slack runs, the
 * links that make a Slack app, and the one this install connected.
 */
export interface AlertSlackSettingsView {
  /** Judged by the replica that answered; whether the page asking is at its public URL is the page's to judge. */
  readonly install: AlertSlackInstallAvailability;
  /** `<public URL>/alerts/slack/`, when the public URL is https; null otherwise. */
  readonly redirectUrl: string | null;
  /** Makes a Slack app listing that Redirect URL, filled in on Slack's side; null without one. */
  readonly createAppUrl: string | null;
  /** Makes a Slack app with incoming webhooks and nothing else, filled in on Slack's side: where a pasted URL can come from. */
  readonly createWebhookAppUrl: string;
  /** Null until one is connected. */
  readonly app: AlertSlackAppView | null;
}

/** `GET /control/v1/alert-settings`: what the replica that answered runs with, from its environment. */
export interface AlertSettingsView {
  readonly email:
    | { readonly configured: false }
    | { readonly configured: true; readonly server: string; readonly tls: SmtpTlsMode; readonly from: { readonly name: string | null; readonly address: string } };
  /** Whether `TOKEDEX_PUBLIC_URL` is set, so emails and Slack messages can link here. */
  readonly publicUrl: boolean;
  readonly evaluation: { readonly enabled: boolean; readonly intervalMs: number };
  readonly delivery: { readonly enabled: boolean; readonly intervalMs: number };
  readonly limits: { readonly channels: number; readonly people: number; readonly addresses: number; readonly workspaces: number };
  /** Whether Add to Slack runs, its Redirect URL and links come from the replica that answered; the app is the install's. */
  readonly slack: AlertSlackSettingsView;
}
