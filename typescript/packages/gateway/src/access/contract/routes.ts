// One route table for every gated plane.
//
// There is one gate at `/control`, one at `/observability` and one at
// `/auth/v1`, each driven by these rows: a sub-app never registers its
// own `use('*')`, because a mounted sub-app's middleware becomes the parent's
// and authorization would then depend on mount order. A request no row matches
// is never served: `/control` and `/observability` refuse it (403) once the
// caller is authenticated, and `/auth/v1`, where nobody is known yet, answers
// 404. A coverage test enumerates every registered route against the table so
// a new handler without a row fails CI.

import { PERMISSION_REGISTRY, allows, withBaseline, type AuthzResource, type GrantStatement, type PermissionName } from './permissions.js';
import { isRecord } from './http.js';
import { isInteractiveSession, principalUserId, stepUpDecision, type ControlPrincipal, type ControlPrincipalKind, type StepUpRule } from './principals.js';

export type RoutePlane = 'control' | 'observability' | 'auth';

export type RouteMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * `public`: no principal (the `/auth/v1` gate still applies Host, Origin and
 * JSON checks); a body case that does require one resolves it from the
 * session cookie only, never from a bearer header. `ingest`: authenticates
 * itself with the observability ingest token, before the principal gate.
 * `cookie`: a session cookie only, never a bearer. `principal`: a bearer
 * credential or a session cookie.
 */
export type RouteAccess = 'public' | 'ingest' | 'cookie' | 'principal';

/**
 * A permission, or: `authenticated` (any principal, no permission), `self`
 * (the path's `:userId` is the principal), or a combination.
 */
export type PermissionRequirement =
  | PermissionName
  | 'authenticated'
  | 'self'
  | { readonly anyOf: readonly PermissionRequirement[] }
  | { readonly allOf: readonly PermissionRequirement[] };

/**
 * How the gate finds the resource a permission is checked against. Entity
 * extractors load the record named by the path; one outside the principal's
 * scope answers 404, so a scoped principal cannot probe for ids.
 */
export type ResourceExtractor =
  /** Install-level: only an unscoped grant matches. */
  | 'install'
  /**
   * A collection, answered with the principal's row filter and never 404:
   * served to a scoped reader only on a row that `filtersRows`.
   */
  | 'list'
  /**
   * A create, authorized where the body places it: a key's owner (or the
   * caller's default); a key preview's key, where its draft would land (the
   * workspace its path names, held by the caller or by that workspace); a
   * budget's target; or what an invite's target places the invitee in.
   */
  | 'key_body'
  | 'key_preview_body'
  | 'budget_body'
  | 'invite_body'
  /** Reads naming their subject in the query (`keyId`, `userId`, `workspaceId`). */
  | 'query'
  /** The principal itself. */
  | 'self'
  | 'inference_key'
  /** A secretless offer's key: in scope for its holder alone, not there for anyone else. */
  | 'inference_key_offer'
  | 'management_key'
  | 'user'
  | 'invite'
  /**
   * A budget as it is written: the workspace it binds, or the install. A
   * per-key default's members are read so too, as the two agree for a default.
   */
  | 'budget'
  /**
   * A budget as it is read: a single key's as the key, to a reader who may
   * read that key's spend; every other as `budget`.
   */
  | 'budget_read'
  | 'price_override'
  | 'event'
  /**
   * A trace: in scope when any of its spans is. A principal without
   * install-scope `traces.read` gets only its in-scope spans and events, with
   * totals recomputed, and never captured text; out of scope is 404.
   */
  | 'trace'
  /** The workspace the path's `:workspaceId` names, authorized as itself. */
  | 'workspace'
  /**
   * That workspace's spend, authorized as the principal's own spend there,
   * so a reader of only their own keys' spend in it (a developer) reaches it.
   */
  | 'workspace_spend';

/** How the gate treats a row by its extractor, beyond resolving the resource. */
export type ResourceExtractorKind =
  /** A list or a trace: the gate hands the handler the principal's row or span filter in place of a resource. */
  | 'filter'
  /**
   * A create, resolved from its body, which the gate reads for it. A refusal
   * is a plain 403: the principal named the target itself, so there is
   * nothing to hide.
   */
  | 'create'
  /** Nothing whose existence a refusal could reveal (the install, the principal itself): a refusal is a plain 403. */
  | 'plain'
  /**
   * A record the path or query names. One the principal may not reach is the
   * 404 an unknown one is; a principal that holds the permission nowhere is
   * refused 403 before the record is looked up. Neither refusal tells whether
   * the record exists.
   */
  | 'entity';

export interface ResourceExtractorTraits {
  readonly kind: ResourceExtractorKind;
  /** The gate parses the body before any permission is judged, so a malformed one is refused before its handler runs. */
  readonly parsesBody?: true;
}

/** Every extractor's traits, so how the gate treats a new extractor is declared here rather than in the gate. */
export const RESOURCE_EXTRACTORS = {
  install: { kind: 'plain' },
  list: { kind: 'filter' },
  key_body: { kind: 'create' },
  key_preview_body: { kind: 'create' },
  budget_body: { kind: 'create' },
  invite_body: { kind: 'create' },
  query: { kind: 'entity' },
  self: { kind: 'plain' },
  inference_key: { kind: 'entity' },
  inference_key_offer: { kind: 'entity' },
  management_key: { kind: 'entity' },
  user: { kind: 'entity' },
  invite: { kind: 'entity' },
  budget: { kind: 'entity' },
  budget_read: { kind: 'entity' },
  price_override: { kind: 'entity' },
  event: { kind: 'entity' },
  trace: { kind: 'filter' },
  workspace: { kind: 'entity', parsesBody: true },
  workspace_spend: { kind: 'entity' },
} as const satisfies Readonly<Record<ResourceExtractor, ResourceExtractorTraits>>;

/** The extractors the gate answers with the principal's row or span filter, never with a resource. */
export type FilterExtractor = { [E in ResourceExtractor]: (typeof RESOURCE_EXTRACTORS)[E]['kind'] extends 'filter' ? E : never }[ResourceExtractor];

export function isFilterExtractor(resource: ResourceExtractor): resource is FilterExtractor {
  return RESOURCE_EXTRACTORS[resource].kind === 'filter';
}

/**
 * How an `admin_grade_target` step-up judges its target: the person the path
 * names (`target_user`), that person or the roles a role-assignment PUT hands
 * out (`role_assignments`), what an invite's body target grants
 * (`invite_target`), or a stored invite (`invite`).
 */
export type AdminGradeClassifier = 'target_user' | 'role_assignments' | 'invite_target' | 'invite';

export interface RouteGuard {
  readonly permission: PermissionRequirement;
  readonly resource: ResourceExtractor;
  /**
   * Only a master or user session (`isInteractiveSession`): refused for every
   * bearer credential, the master key included, and for a management key
   * exchanged for a session, which is still a bearer credential in a cookie.
   * The master key reaches these by signing in, so a key in a script or a
   * leaked header can never perform them.
   */
  readonly sessionOnly?: true;
  readonly stepUp?: StepUpRule;
  /**
   * Only with an `admin_grade_target` step-up: how its target is judged.
   * Without one the target is treated as admin-grade, so a row added without
   * it is held to the strictest step-up rather than none.
   */
  readonly adminGradeOf?: AdminGradeClassifier;
  /** Principal kinds allowed at all, e.g. account bootstrap is master-only. */
  readonly principalKinds?: readonly ControlPrincipalKind[];
}

/**
 * A guard chosen by a pure function of the parsed JSON body, for routes whose
 * authority depends on what is asked (a request versus an offer, a provider
 * that binds a credential). A case of `public` needs no principal and is only
 * valid on a public row.
 */
export interface BodyGuard {
  readonly byBody: {
    readonly discriminator: string;
    readonly cases: Readonly<Record<string, RouteGuard | 'public'>>;
  };
}

export interface RouteRow {
  readonly plane: RoutePlane;
  readonly method: RouteMethod;
  /** Absolute, Hono-style (`/control/v1/users/:userId`). */
  readonly pattern: string;
  readonly access: RouteAccess;
  /** Absent only for `ingest` and fully public rows. */
  readonly guard?: RouteGuard | BodyGuard;
  /**
   * The response carries a secret shown once (a key token, an invite or a
   * reset link). The gate answers it `Cache-Control: no-store`, the canary
   * lane registers it, and a workspaces route that returns a token from
   * `AccessTx.keys` must declare it.
   */
  readonly reveals?: true;
  /**
   * The handler applies the gate's `listFilter` row by row (a list) or span
   * by span (a trace), so the gate serves the row to a scoped reader. A
   * `list` or `trace` row without it is answered only to a principal whose
   * authority is unscoped, so a handler that cannot filter never shows a
   * scoped reader rows it may not see. A bulk action (a POST over a list)
   * may declare it too: it acts only on the rows its filter admits.
   */
  readonly filtersRows?: true;
  /**
   * A read the dashboard makes on its own, on a timer (a badge's count), not
   * one a person asked for. The gate judges the session as freshly as any
   * other request but leaves its idle deadline where it was, so a tab left
   * open still signs out when its idle timeout says. A GET on a row the
   * control gate resolves a principal for, and nothing else: a write, or a
   * read someone clicked for, is activity. Its handler reads the principal
   * from the gate's decision and never resolves the session itself, which
   * would count as activity again.
   *
   * `'when-asked'` is a page a person opens and the dashboard then reads
   * again on its own (the inbox at each of the badge's re-checks, a delivery
   * history while a send is under way): only a request that says so
   * (`PASSIVE_REQUEST_HEADER: 1`) is passive, so the person's own read of it
   * is still activity.
   */
  readonly passive?: true | 'when-asked';
}

/** What a read the dashboard repeats on its own says, on a `passive: 'when-asked'` row. */
export const PASSIVE_REQUEST_HEADER = 'x-tokedex-passive';

/** Returns a case name, or undefined when the body fits no case (refused). */
export type BodyDiscriminator = (body: unknown) => string | undefined;

export const FOUNDATION_BODY_DISCRIMINATORS: Readonly<Record<string, BodyDiscriminator>> = {
  // Toggling break-glass hands out a password-only super-role path; renaming
  // someone does not.
  user_patch: (body) => {
    if (!isRecord(body)) return undefined;
    return 'breakGlass' in body ? 'break_glass' : 'profile';
  },
  // A personal access token is `{ personal: true }` with no owner: the owner is
  // the calling user. A body that names a personal owner any other way would
  // be a token minted for someone else, and fits no case.
  management_key_holder: (body) => {
    if (!isRecord(body)) return undefined;
    const personal = body['personal'];
    if (personal !== undefined && typeof personal !== 'boolean') return undefined;
    if (personal === true) return 'owner' in body ? undefined : 'personal';
    const owner = body['owner'];
    return isRecord(owner) && owner['kind'] === 'personal' ? undefined : 'service';
  },
  oidc_intent: (body) => {
    if (!isRecord(body) || typeof body['intent'] !== 'string') return undefined;
    return ['login', 'invite', 'bootstrap', 'reauth', 'link', 'test'].includes(body['intent']) ? body['intent'] : undefined;
  },
};

// ── Foundation rows ──────────────────────────────────────────────────────────

type RowInput = Omit<RouteRow, 'plane'>;

function rows(plane: RoutePlane, entries: readonly RowInput[]): readonly RouteRow[] {
  return entries.map((entry) => ({ ...entry, plane }));
}

const gated = (method: RouteMethod, pattern: string, permission: PermissionRequirement, resource: ResourceExtractor, extra: Omit<RouteGuard, 'permission' | 'resource'> = {}): RowInput => ({
  method,
  pattern,
  access: 'principal',
  guard: { permission, resource, ...extra },
});

const revealing = (row: RowInput): RowInput => ({ ...row, reveals: true });

/** A step-up that applies only when the target, judged by `of`, is admin-grade. */
const adminGradeTarget = (of: AdminGradeClassifier) => ({ stepUp: 'admin_grade_target', adminGradeOf: of }) as const;

/** Marks a row whose handler filters with the gate's list filter (`RouteRow.filtersRows`). */
export const filteringRows = <Row extends Pick<RouteRow, 'method' | 'pattern'>>(row: Row): Row & { readonly filtersRows: true } => ({ ...row, filtersRows: true });

/** A principal-gated control row under `/control/v1`; `path` is relative to it. */
export function controlRow(method: RouteMethod, path: string, permission: PermissionRequirement, resource: ResourceExtractor, extra: Omit<RouteGuard, 'permission' | 'resource'> = {}): RouteRow {
  return {
    plane: 'control',
    method,
    pattern: `/control/v1${path}`,
    access: 'principal',
    guard: { permission, resource, ...extra },
  };
}

/**
 * Who may mint a personal access token: its owner, in their own session,
 * confirmed within the last ten minutes. The Access tokens drawer and a CLI
 * sign-in's redemption are both held to it.
 */
export const PERSONAL_TOKEN_MINT_GUARD = { permission: 'management_keys.manage', resource: 'self', sessionOnly: true, stepUp: 'always', principalKinds: ['user'] } as const satisfies RouteGuard;

const keyRoutes = (base: string, family: 'inference_keys' | 'management_keys', resource: 'inference_key' | 'management_key'): readonly RowInput[] => {
  const read = `${family}.read`;
  const manage = `${family}.manage`;
  const mintStepUp: Omit<RouteGuard, 'permission' | 'resource'> = family === 'management_keys' ? { stepUp: 'always' } : {};
  return [
    filteringRows(gated('GET', base, read, 'list')),
    gated('GET', `${base}/:keyId`, read, resource),
    gated('PATCH', `${base}/:keyId`, manage, resource, mintStepUp),
    gated('POST', `${base}/:keyId/disable`, manage, resource),
    gated('POST', `${base}/:keyId/enable`, manage, resource),
    // Rotating a personal access token needs its owner's own session on top of
    // this row: `assertKeyWrite` refuses anyone else, the master key included.
    revealing(gated('POST', `${base}/:keyId/rotate`, manage, resource, mintStepUp)),
    gated('POST', `${base}/:keyId/secrets/:generation/retire`, manage, resource),
    gated('POST', `${base}/:keyId/revoke`, manage, resource),
    gated('DELETE', `${base}/:keyId`, manage, resource),
  ];
};

/**
 * Today's unversioned control routes, mapped to permissions so the single gate
 * covers them unchanged in shape.
 */
const LEGACY_CONTROL_ROWS: readonly RowInput[] = [
  gated('GET', '/control/status', 'status.read', 'install'),
  gated('GET', '/control/catalogue/reports', 'catalogue.read', 'install'),
  gated('POST', '/control/catalogue/reports/:id/acknowledge', 'catalogue.manage', 'install'),
  gated('PATCH', '/control/compiled/groups/:groupId', 'catalogue.manage', 'install'),
  gated('PATCH', '/control/compiled/toggles', 'catalogue.manage', 'install'),
  gated('GET', '/control/compiled/addresses', 'catalogue.read', 'install'),
  gated('PATCH', '/control/compiled/addresses', 'catalogue.manage', 'install'),
  // A dry run of the edit above: derived like it, never saved.
  gated('POST', '/control/compiled/addresses/preview', 'catalogue.read', 'install'),
  gated('GET', '/control/compiled/capabilities', 'catalogue.read', 'install'),
  gated('GET', '/control/compiled/model-group-strategies', 'catalogue.read', 'install'),
  gated('GET', '/control/compiled/model-group-strategies/:strategyId/explain', 'catalogue.read', 'install'),
  gated('PUT', '/control/compiled/model-group-strategies/:strategyId', 'catalogue.manage', 'install'),
  gated('DELETE', '/control/compiled/model-group-strategies/:strategyId', 'catalogue.manage', 'install'),
  gated('PATCH', '/control/compiled/source-edits/:groupId', 'catalogue.manage', 'install'),
  gated('DELETE', '/control/compiled/source-edits/:groupId', 'catalogue.manage', 'install'),
  // A dry run of the PUT below: checked like it, never saved.
  gated('POST', '/control/compiled/model-groups/preview', 'catalogue.read', 'install'),
  gated('PUT', '/control/compiled/model-groups/:modelGroupId', 'catalogue.manage', 'install'),
  gated('DELETE', '/control/compiled/model-groups/:modelGroupId', 'catalogue.manage', 'install'),
  gated('PATCH', '/control/compiled/model-group-edits/:modelGroupId', 'catalogue.manage', 'install'),
  gated('DELETE', '/control/compiled/model-group-edits/:modelGroupId', 'catalogue.manage', 'install'),
  // A declaration names its own upstream and the credential sent there.
  { ...gated('GET', '/control/compiled/custom-models', { allOf: ['catalogue.read', 'credentials.read'] }, 'install'), passive: 'when-asked' },
  gated('GET', '/control/compiled/custom-model-providers', { allOf: ['catalogue.read', 'credentials.read'] }, 'install'),
  gated('GET', '/control/compiled/custom-model-pools', { allOf: ['catalogue.read', 'credentials.read'] }, 'install'),
  // Complete declaration edits also author, replace or remove endpoint prices.
  // Omission and malformed-entry removal cannot bypass pricing authority.
  gated('POST', '/control/compiled/custom-models', { allOf: ['catalogue.manage', 'credentials.manage', 'pricing.manage'] }, 'install'),
  gated('PUT', '/control/compiled/custom-models/:publicModelId', { allOf: ['catalogue.manage', 'credentials.manage', 'pricing.manage'] }, 'install'),
  gated('PATCH', '/control/compiled/custom-models/:publicModelId', 'catalogue.manage', 'install'),
  gated('DELETE', '/control/compiled/custom-models/:publicModelId', { allOf: ['catalogue.manage', 'pricing.manage'] }, 'install'),
  gated('DELETE', '/control/compiled/custom-model-entries/:index', { allOf: ['catalogue.manage', 'pricing.manage'] }, 'install'),
  gated('POST', '/control/compiled/custom-models/:publicModelId/qualification', { allOf: ['catalogue.manage', 'credentials.manage', 'pricing.manage', 'inference_keys.manage', 'budgets.manage'] }, 'install', { sessionOnly: true, stepUp: 'always' }),
  gated('POST', '/control/compiled/custom-models/:publicModelId/qualification/cancel', { allOf: ['catalogue.manage', 'credentials.manage', 'pricing.manage', 'inference_keys.manage', 'budgets.manage'] }, 'install', { sessionOnly: true, stepUp: 'always' }),
  gated('GET', '/control/keys', 'credentials.read', 'install'),
  gated('PUT', '/control/keys/:name', 'credentials.manage', 'install'),
  gated('DELETE', '/control/keys/:name', 'credentials.manage', 'install'),
  gated('PUT', '/control/observability', 'settings.manage', 'install'),
];

const V1 = '/control/v1';

const VERSIONED_CONTROL_ROWS: readonly RowInput[] = [
  gated('GET', `${V1}/status`, 'status.read', 'install'),
  gated('GET', `${V1}/events`, 'audit.read', 'list'),
  gated('GET', `${V1}/events/stream`, 'audit.read', 'list'),
  gated('GET', `${V1}/events/:eventId`, 'audit.read', 'event'),

  gated('GET', `${V1}/me`, 'authenticated', 'self'),
  // A personal access token ends itself, whatever it may otherwise do: the
  // handler refuses every other kind of principal.
  gated('POST', `${V1}/me/revoke`, 'authenticated', 'self', { principalKinds: ['user'] }),
  gated('GET', `${V1}/features`, 'authenticated', 'self'),
  gated('GET', `${V1}/release`, 'authenticated', 'self'),
  gated('POST', `${V1}/release/check`, { allOf: ['identity.manage', 'catalogue.manage'] }, 'install', { sessionOnly: true, stepUp: 'always' }),
  gated('POST', `${V1}/release/upgrade`, { allOf: ['identity.manage', 'catalogue.manage'] }, 'install', { sessionOnly: true, stepUp: 'always' }),
  gated('GET', `${V1}/permissions`, 'authenticated', 'self'),
  gated('GET', `${V1}/catalogue/models`, 'catalogue.read', 'install'),
  gated('GET', `${V1}/catalogue/providers`, 'catalogue.read', 'install'),
  gated('GET', `${V1}/catalogue/groups`, 'catalogue.read', 'install'),
  { ...gated('GET', `${V1}/catalogue/custom-models`, 'catalogue.read', 'install'), passive: 'when-asked' },

  revealing(gated('POST', `${V1}/inference-keys`, 'inference_keys.manage', 'key_body')),
  ...keyRoutes(`${V1}/inference-keys`, 'inference_keys', 'inference_key'),
  // A secretless offer's first secret is its holder's alone (`assertKeyWrite`),
  // so whoever offered the key never sees it. The holder needs no manage right
  // over their own offer; the extractor answers anyone else with the same 404
  // an unknown key gets. Only the holder's own session picks it up: this row
  // checks no permission a personal access token's grants could narrow, so a
  // token, however narrow, would otherwise claim the offer and its one reveal.
  revealing(gated('POST', `${V1}/inference-keys/:keyId/pickup`, 'authenticated', 'inference_key_offer', { principalKinds: ['user'], sessionOnly: true })),
  // A key's own coding-agent setup efforts: read as the key itself is.
  gated('GET', `${V1}/inference-keys/:keyId/setup-efforts`, 'inference_keys.read', 'inference_key'),
  {
    method: 'POST',
    pattern: `${V1}/management-keys`,
    access: 'principal',
    reveals: true,
    guard: {
      byBody: {
        discriminator: 'management_key_holder',
        cases: {
          // A personal access token is minted only by its owner, in their own
          // session, never by an admin on their behalf. The handler takes the
          // owner from the case, never from the body, and `assertKeyWrite`
          // holds every other path (update, rotate, transfer) to the same rule.
          personal: PERSONAL_TOKEN_MINT_GUARD,
          service: { permission: 'management_keys.manage', resource: 'key_body', stepUp: 'always' },
        },
      },
    },
  },
  ...keyRoutes(`${V1}/management-keys`, 'management_keys', 'management_key'),
  // Dashboard-held and capped per session, so a bearer key can never mint
  // playground keys in a loop.
  revealing(gated('POST', `${V1}/playground-keys`, 'playground.use', 'self', { sessionOnly: true })),

  { ...filteringRows(gated('GET', `${V1}/budgets`, 'budgets.read', 'list')), passive: 'when-asked' },
  gated('POST', `${V1}/budgets`, 'budgets.manage', 'budget_body'),
  gated('GET', `${V1}/budgets/:budgetId`, 'budgets.read', 'budget_read'),
  gated('PATCH', `${V1}/budgets/:budgetId`, 'budgets.manage', 'budget'),
  gated('DELETE', `${V1}/budgets/:budgetId`, 'budgets.manage', 'budget'),
  gated('GET', `${V1}/budgets/:budgetId/members`, 'budgets.read', 'budget'),
  // An adjustment is a signed settlement on the scope's shared counters: a
  // credit would lift every budget on that scope past its ceiling. Install-wide
  // only, so no scoped budget manager can credit spend away.
  gated('POST', `${V1}/budgets/:budgetId/adjustments`, 'budgets.manage', 'install'),
  gated('GET', `${V1}/pricing`, 'pricing.read', 'install'),
  gated('GET', `${V1}/pricing/unpriced`, 'pricing.read', 'install'),
  // Prices calls already recorded, adding to the spend every budget counts: install-wide, as an override is.
  gated('POST', `${V1}/pricing/unpriced/reprice`, 'pricing.manage', 'install'),
  gated('POST', `${V1}/pricing/overrides`, 'pricing.manage', 'install'),
  gated('PATCH', `${V1}/pricing/overrides/:overrideId`, 'pricing.manage', 'price_override'),
  gated('DELETE', `${V1}/pricing/overrides/:overrideId`, 'pricing.manage', 'price_override'),
  { ...gated('GET', `${V1}/spend/subject`, 'spend.read', 'query'), passive: 'when-asked' },
  gated('GET', `${V1}/spend/series`, 'spend.read', 'query'),
  gated('GET', `${V1}/spend/settlements`, 'spend.read', 'query'),

  filteringRows(gated('GET', `${V1}/users`, 'users.read', 'list')),
  gated('GET', `${V1}/users/:userId`, { anyOf: ['users.read', 'self'] }, 'user'),
  {
    method: 'PATCH',
    pattern: `${V1}/users/:userId`,
    access: 'principal',
    guard: {
      byBody: {
        discriminator: 'user_patch',
        cases: {
          // The profile is the person, not a membership: install-wide.
          profile: { permission: 'users.manage', resource: 'install', ...adminGradeTarget('target_user') },
          break_glass: { permission: 'identity.manage', resource: 'install', sessionOnly: true, stepUp: 'always' },
        },
      },
    },
  },
  // The one scoped people-administration route: a scoped actor's PUT replaces
  // only the assignments whose scope it covers (`roleScopeResource`), which is
  // how a scoped admin removes a membership.
  gated('PUT', `${V1}/users/:userId/role-assignments`, 'users.manage', 'user', adminGradeTarget('role_assignments')),
  // Disable and enable act on the person org-wide, so they are install-scope.
  // Enable is held to the same step-up as disable, and its subset check uses
  // `grantsFor` of the user as if active, so a disabled admin can never be
  // revived by a narrower actor.
  gated('POST', `${V1}/users/:userId/disable`, 'users.manage', 'install', adminGradeTarget('target_user')),
  gated('POST', `${V1}/users/:userId/enable`, 'users.manage', 'install', adminGradeTarget('target_user')),
  // Terminal and credential-issuing actions are install-scope, session-only
  // and stepped-up: a scoped admin can remove a membership, never a person.
  gated('GET', `${V1}/users/:userId/offboarding`, 'users.manage', 'install'),
  // Reveals: a personal key transferred, or an automation key rotated, hands
  // its new secret to the administrator once, in this response.
  revealing(gated('POST', `${V1}/users/:userId/deprovision`, 'users.manage', 'install', { sessionOnly: true, stepUp: 'always' })),
  revealing(gated('POST', `${V1}/users/:userId/password-reset`, 'users.manage', 'install', { sessionOnly: true, stepUp: 'always' })),
  gated('GET', `${V1}/users/:userId/sessions`, 'users.read', 'install'),
  // One session at a time is held as all of them at once is, or a key could
  // list someone's sessions and end each in turn. A person ends their own
  // other sessions at `/sessions/:sessionId`, with no step-up.
  gated('DELETE', `${V1}/users/:userId/sessions`, 'users.manage', 'install', { sessionOnly: true, stepUp: 'always' }),
  gated('DELETE', `${V1}/users/:userId/sessions/:sessionId`, 'users.manage', 'install', { sessionOnly: true, stepUp: 'always' }),
  // Self-unlink is refused for an authoritative provider's identity
  // (`identityUnlinkDecision`), so linking a second provider cannot be used to
  // drop the corporate one and escape IdP offboarding.
  gated('DELETE', `${V1}/users/:userId/identities/:identityId`, { anyOf: ['users.manage', 'self'] }, 'install', { sessionOnly: true, stepUp: 'always' }),

  filteringRows(gated('GET', `${V1}/invites`, 'users.read', 'list')),
  filteringRows(gated('GET', `${V1}/invites/targets`, 'invites.create', 'list')),
  // The resource is `parseInviteTarget(raw, actor, vs, now).resource`.
  revealing(gated('POST', `${V1}/invites`, 'invites.create', 'invite_body', adminGradeTarget('invite_target'))),
  revealing(gated('POST', `${V1}/invites/:inviteId/regenerate`, 'invites.create', 'invite', adminGradeTarget('invite'))),
  gated('DELETE', `${V1}/invites/:inviteId`, { anyOf: ['invites.create', 'users.manage'] }, 'invite'),

  gated('GET', `${V1}/sso-providers`, 'identity.read', 'install'),
  gated('POST', `${V1}/sso-providers/:providerId/check`, 'identity.read', 'install'),
  gated('GET', `${V1}/sso-providers/test-results/:resultId`, 'identity.read', 'install'),
  // A SCIM provider's records an operator acts on: those waiting for their person, those it deleted, and its linked people it does not provision.
  gated('GET', `${V1}/sso-providers/:providerId/scim`, 'users.read', 'install'),
  // Clearing a SCIM tombstone lets the provider push, and the identity sign in, again, so a
  // later push can re-enable its person with their grants: a recent interactive session only,
  // as the offboarding it can undo; the handler holds the caller to the person the record binds.
  gated('DELETE', `${V1}/sso-providers/:providerId/scim-users/:recordId`, 'users.manage', 'install', { sessionOnly: true, stepUp: 'always' }),
  gated('GET', `${V1}/identity-settings`, 'identity.read', 'install'),
  gated('PUT', `${V1}/identity-settings`, 'identity.manage', 'install', { sessionOnly: true, stepUp: 'always' }),
  gated('POST', `${V1}/identity-settings/sign-out-everyone`, 'identity.manage', 'install', { sessionOnly: true, stepUp: 'always' }),

  gated('GET', `${V1}/sessions`, 'authenticated', 'self', { sessionOnly: true }),
  gated('DELETE', `${V1}/sessions`, 'authenticated', 'self', { sessionOnly: true }),
  gated('DELETE', `${V1}/sessions/:sessionId`, 'authenticated', 'self', { sessionOnly: true }),
  gated('GET', `${V1}/profile`, 'authenticated', 'self'),
  // Account bootstrap: the master key's own session creates the first user.
  gated('POST', `${V1}/profile`, 'authenticated', 'self', { sessionOnly: true, principalKinds: ['master'] }),
  gated('PATCH', `${V1}/profile`, 'authenticated', 'self', { sessionOnly: true, principalKinds: ['user'] }),
  gated('POST', `${V1}/profile/password`, 'authenticated', 'self', { sessionOnly: true, principalKinds: ['user'] }),
  gated('GET', `${V1}/profile/identities`, 'authenticated', 'self', { principalKinds: ['user'] }),

  // A person's own access token stages; the handler refuses any other caller,
  // and every workspace out of the token's reach. Reading and cancelling are
  // the staging token's, and denying its person's session's: the handler
  // answers anyone else "absent".
  filteringRows(gated('POST', `${V1}/staged-changes`, 'idp_bindings.stage', 'list', { principalKinds: ['user'] })),
  // The person's own changes, from their session. Approving is a recent
  // sign-in's, which the handler also requires to postdate the person's first
  // preview of the change and to have approved nothing else; each handler
  // requires the scope filter to admit every workspace of the batch.
  gated('GET', `${V1}/staged-changes`, 'authenticated', 'self', { sessionOnly: true, principalKinds: ['user'] }),
  filteringRows(gated('POST', `${V1}/staged-changes/:stagedId/preview`, 'idp_bindings.manage', 'list', { sessionOnly: true, principalKinds: ['user'] })),
  filteringRows(gated('POST', `${V1}/staged-changes/:stagedId/approve`, 'idp_bindings.manage', 'list', { sessionOnly: true, stepUp: 'always', principalKinds: ['user'] })),
  gated('GET', `${V1}/staged-changes/:stagedId`, 'authenticated', 'self', { principalKinds: ['user'] }),
  gated('DELETE', `${V1}/staged-changes/:stagedId`, 'authenticated', 'self', { principalKinds: ['user'] }),
];

const OBSERVABILITY_ROWS: readonly RowInput[] = [
  { method: 'POST', pattern: '/observability/v1/traces', access: 'ingest' },
  gated('GET', '/observability/v1/status', 'status.read', 'install'),
  // A trace can aggregate spans of many principals, so a scoped reader lists
  // only the sessions the gateway grouped by one key (the handler narrows it);
  // its calls are on `/calls`.
  filteringRows(gated('GET', '/observability/v1/traces', { anyOf: ['traces.read', 'usage.read'] }, 'list')),
  // `usage.read` reads a trace's calls but never their captured text: the
  // handler shows text only to install-scope `traces.read`.
  filteringRows(gated('GET', '/observability/v1/traces/:id', { anyOf: ['traces.read', 'usage.read'] }, 'trace')),
  filteringRows(gated('GET', '/observability/v1/usage', 'usage.read', 'list')),
  filteringRows(gated('GET', '/observability/v1/usage/series', 'usage.read', 'list')),
  // A trace reader reads the calls its traces hold, so the Requests view and
  // finding a request by its id work for it too.
  filteringRows(gated('GET', '/observability/v1/calls', { anyOf: ['usage.read', 'traces.read'] }, 'list')),
];

const cookie = (method: RouteMethod, pattern: string, extra: Omit<RouteGuard, 'permission' | 'resource'> & { readonly permission?: PermissionRequirement } = {}): RowInput => ({
  method,
  pattern,
  access: 'cookie',
  guard: { permission: 'authenticated', resource: 'self', ...extra },
});

const open = (method: RouteMethod, pattern: string): RowInput => ({ method, pattern, access: 'public' });

const AUTH_ROWS: readonly RowInput[] = [
  open('GET', '/auth/v1/config'),
  // A CLI sign-in: reading the request, and approving (with Confirm it's you,
  // which the handler asks for) or denying it.
  cookie('POST', '/auth/v1/cli-sign-in/lookup', { sessionOnly: true, principalKinds: ['user'] }),
  cookie('POST', '/auth/v1/cli-sign-in/decide', { sessionOnly: true, principalKinds: ['user'] }),
  cookie('POST', '/auth/v1/qualification-device/approve', { sessionOnly: true, principalKinds: ['user'], stepUp: 'always', permission: { allOf: ['catalogue.manage', 'credentials.manage', 'pricing.manage', 'inference_keys.manage', 'budgets.manage'] } }),
  open('POST', '/auth/v1/session'),
  cookie('GET', '/auth/v1/session'),
  cookie('POST', '/auth/v1/logout'),
  open('POST', '/auth/v1/password/login'),
  cookie('POST', '/auth/v1/password/reauth', { sessionOnly: true, principalKinds: ['user'] }),
  {
    method: 'POST',
    pattern: '/auth/v1/oidc/:providerId/start',
    access: 'public',
    guard: {
      byBody: {
        discriminator: 'oidc_intent',
        // Every intent that needs a principal needs an interactive session:
        // the cookie is the only credential these flows re-stamp, extend or
        // attach an identity to, so a bearer PAT can never link an attacker's
        // IdP identity to its user and then sign in as them.
        cases: {
          login: 'public',
          invite: 'public',
          bootstrap: { permission: 'authenticated', resource: 'self', sessionOnly: true, principalKinds: ['master'] },
          reauth: { permission: 'authenticated', resource: 'self', sessionOnly: true, principalKinds: ['user'] },
          link: { permission: 'authenticated', resource: 'self', sessionOnly: true, principalKinds: ['user'], stepUp: 'always' },
          test: { permission: 'identity.read', resource: 'install', sessionOnly: true },
        },
      },
    },
  },
  // Authenticated by the sealed transaction cookie and its single-use record.
  open('GET', '/auth/v1/oidc/:providerId/callback'),
  open('POST', '/auth/v1/invites/inspect'),
  open('POST', '/auth/v1/invites/accept'),
  open('POST', '/auth/v1/reset/inspect'),
  open('POST', '/auth/v1/reset/complete'),
];

export const FOUNDATION_ROUTE_ROWS: readonly RouteRow[] = [
  ...rows('control', LEGACY_CONTROL_ROWS),
  ...rows('control', VERSIONED_CONTROL_ROWS),
  ...rows('observability', OBSERVABILITY_ROWS),
  ...rows('auth', AUTH_ROWS),
];

// ── Matching ─────────────────────────────────────────────────────────────────

const PARAM_SEGMENT = /^:[A-Za-z][A-Za-z0-9]*$/;
const STATIC_SEGMENT = /^[a-z0-9][a-z0-9._-]*$/;

function segments(path: string): readonly string[] {
  return path === '/' ? [] : path.slice(1).split('/');
}

// Each row's pattern, split the first time it is matched rather than on every
// gated request.
const ROW_SEGMENTS = new WeakMap<RouteRow, readonly string[]>();

function rowSegments(row: RouteRow): readonly string[] {
  let split = ROW_SEGMENTS.get(row);
  if (split === undefined) {
    split = segments(row.pattern);
    ROW_SEGMENTS.set(row, split);
  }
  return split;
}

export function isValidRoutePattern(pattern: string): boolean {
  if (!pattern.startsWith('/') || pattern.endsWith('/')) return false;
  return segments(pattern).every((segment) => PARAM_SEGMENT.test(segment) || STATIC_SEGMENT.test(segment));
}

export interface RouteMatch {
  readonly row: RouteRow;
  readonly params: Readonly<Record<string, string>>;
}

function matchSegments(pattern: readonly string[], path: readonly string[]): Record<string, string> | undefined {
  if (pattern.length !== path.length) return undefined;
  const params: Record<string, string> = {};
  for (let index = 0; index < pattern.length; index += 1) {
    const expected = pattern[index] ?? '';
    const actual = path[index] ?? '';
    if (expected.startsWith(':')) {
      if (actual === '') return undefined;
      params[expected.slice(1)] = decodeURIComponent(actual);
    } else if (expected !== actual) {
      return undefined;
    }
  }
  return params;
}

// A static segment outranks a parameter at the first position they differ, so
// `/events/stream` wins over `/events/:eventId` whatever order rows were added.
function moreSpecific(left: readonly string[], right: readonly string[]): boolean {
  for (let index = 0; index < left.length; index += 1) {
    const leftParam = (left[index] ?? '').startsWith(':');
    const rightParam = (right[index] ?? '').startsWith(':');
    if (leftParam !== rightParam) return !leftParam;
  }
  return false;
}

/**
 * The row for a request, independent of table order. HEAD is matched as GET.
 * A path that does not decode matches nothing.
 */
export function matchRoute(table: readonly RouteRow[], method: string, path: string): RouteMatch | undefined {
  const wanted = method.toUpperCase() === 'HEAD' ? 'GET' : method.toUpperCase();
  const requested = segments(path);
  let best: { match: RouteMatch; pattern: readonly string[] } | undefined;
  for (const row of table) {
    if (row.method !== wanted) continue;
    const pattern = rowSegments(row);
    let params: Record<string, string> | undefined;
    try {
      params = matchSegments(pattern, requested);
    } catch {
      return undefined;
    }
    if (params === undefined) continue;
    if (best === undefined || moreSpecific(pattern, best.pattern)) best = { match: { row, params }, pattern };
  }
  return best?.match;
}

/** Hono-style pattern with parameter names erased, for comparing declared and registered routes. */
export function normalizeRoutePattern(pattern: string): string {
  return segments(pattern).map((segment) => (segment.startsWith(':') ? ':' : segment)).join('/');
}

export interface RouteCoverage {
  /** Registered handlers no row covers: the gate would refuse them, or worse, a sub-app gates them. */
  readonly uncovered: readonly string[];
  /** Rows no handler serves yet. */
  readonly unserved: readonly string[];
}

/** Compare a table with the `(method, path)` pairs an assembled app registered. */
export function routeCoverage(table: readonly RouteRow[], registered: readonly { readonly method: string; readonly path: string }[]): RouteCoverage {
  const key = (method: string, pattern: string): string => `${method.toUpperCase()} /${normalizeRoutePattern(pattern)}`;
  const declared = new Set(table.map((row) => key(row.method, row.pattern)));
  const served = new Set(registered.map((route) => key(route.method, route.path)));
  return {
    uncovered: [...served].filter((entry) => !declared.has(entry)).sort(),
    unserved: [...declared].filter((entry) => !served.has(entry)).sort(),
  };
}

// ── Table validation ─────────────────────────────────────────────────────────

const PLANE_PREFIX: Readonly<Record<RoutePlane, string>> = {
  control: '/control/',
  observability: '/observability/',
  auth: '/auth/v1/',
};

function isBodyGuard(guard: RouteGuard | BodyGuard): guard is BodyGuard {
  return 'byBody' in guard;
}

function requirementPermissions(requirement: PermissionRequirement): readonly string[] {
  if (typeof requirement === 'string') return requirement === 'authenticated' || requirement === 'self' ? [] : [requirement];
  const parts = 'anyOf' in requirement ? requirement.anyOf : requirement.allOf;
  return parts.flatMap(requirementPermissions);
}

function requirementUsesSelf(requirement: PermissionRequirement): boolean {
  if (typeof requirement === 'string') return requirement === 'self';
  return ('anyOf' in requirement ? requirement.anyOf : requirement.allOf).some(requirementUsesSelf);
}

/** Permissions that change who someone is or how they sign in. */
const IDENTITY_PERMISSIONS: ReadonlySet<string> = new Set(['identity.manage', 'users.manage']);

function guardProblems(at: string, row: RouteRow, guard: RouteGuard): readonly string[] {
  const problems: string[] = [];
  const permissions = requirementPermissions(guard.permission);
  for (const name of permissions) {
    if (!PERMISSION_REGISTRY.permissions.has(name)) problems.push(`${at} requires unregistered permission ${name}`);
  }
  const usesSelf = requirementUsesSelf(guard.permission);
  if (usesSelf && !row.pattern.includes('/:userId')) {
    problems.push(`${at} uses self without a :userId path parameter`);
  }
  // The auth plane re-stamps, extends or attaches identities to the session it
  // runs in, so it never accepts a bearer credential for any of it.
  if (row.plane === 'auth' && guard.sessionOnly !== true) problems.push(`${at} requires a principal on the auth plane without sessionOnly`);
  // A stepped-up identity change must be proved by a person, not a key.
  if (guard.stepUp === 'always' && guard.sessionOnly !== true && (usesSelf || permissions.some((name) => IDENTITY_PERMISSIONS.has(name)))) {
    problems.push(`${at} steps up an identity change without sessionOnly`);
  }
  if (guard.adminGradeOf !== undefined && guard.stepUp !== 'admin_grade_target') problems.push(`${at} judges an admin-grade target without an admin_grade_target step-up`);
  return problems;
}

/** Everything wrong with a table: an empty result is the only acceptable one. */
export function routeTableProblems(table: readonly RouteRow[], discriminators: Readonly<Record<string, BodyDiscriminator>>): readonly string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const row of table) {
    const at = `${row.method} ${row.pattern}`;
    if (!isValidRoutePattern(row.pattern)) problems.push(`${at} is not a valid pattern`);
    if (!row.pattern.startsWith(PLANE_PREFIX[row.plane])) problems.push(`${at} is not under the ${row.plane} plane`);
    const identity = `${row.method} /${normalizeRoutePattern(row.pattern)}`;
    if (seen.has(identity)) problems.push(`${at} is declared twice`);
    seen.add(identity);
    // A shown-once secret is never re-readable, and is never shown to nobody.
    if (row.reveals === true && (row.method === 'GET' || row.access === 'public' || row.access === 'ingest')) {
      problems.push(`${at} reveals a secret on a ${row.method === 'GET' ? 'GET' : row.access} row`);
    }
    // Only a read leaves a session idle, and only the control gate, resolving
    // a principal, honours the flag: anywhere else it would promise nothing.
    if (row.passive !== undefined && (row.method !== 'GET' || row.access !== 'principal' || row.plane === 'auth')) {
      problems.push(`${at} is passive but is not a GET the control gate resolves a principal for`);
    }
    const guard = row.guard;
    // The gate consults `filtersRows` only where it hands out a list filter.
    if (row.filtersRows === true && (guard === undefined || isBodyGuard(guard) || !isFilterExtractor(guard.resource))) {
      problems.push(`${at} filters rows but is not a list or trace row`);
    }
    if (row.access === 'ingest') {
      if (guard !== undefined) problems.push(`${at} authenticates itself and takes no guard`);
      continue;
    }
    if (guard === undefined) {
      if (row.access !== 'public') problems.push(`${at} is gated but has no guard`);
      continue;
    }
    if (!isBodyGuard(guard)) {
      if (row.access === 'public') problems.push(`${at} is public; only a body-discriminated case may require a principal`);
      if (row.plane === 'auth' && row.access === 'cookie') {
        // A cookie row already refuses bearers; its guard needs no sessionOnly.
        problems.push(...guardProblems(at, row, { ...guard, sessionOnly: true }));
        continue;
      }
      problems.push(...guardProblems(at, row, guard));
      continue;
    }
    if (discriminators[guard.byBody.discriminator] === undefined) problems.push(`${at} names unknown discriminator ${guard.byBody.discriminator}`);
    const cases = Object.entries(guard.byBody.cases);
    if (cases.length === 0) problems.push(`${at} has no body cases`);
    for (const [name, choice] of cases) {
      if (choice === 'public') {
        if (row.access !== 'public') problems.push(`${at} case ${name} is public on a gated row`);
        continue;
      }
      problems.push(...guardProblems(`${at} [${name}]`, row, choice));
    }
  }
  return problems;
}

// ── Evaluation ───────────────────────────────────────────────────────────────

export interface RequirementContext {
  readonly grants: readonly GrantStatement[];
  readonly resource: AuthzResource;
  readonly principalUserId: string | null;
  /** The path's `:userId`, for `self`. */
  readonly pathUserId?: string;
  /** Unrestricted authority: the master key holds every permission at install scope. */
  readonly unrestricted: boolean;
}

/** Whether the requirement holds; the baseline is always part of the principal's grants. */
export function requirementAllows(requirement: PermissionRequirement, context: RequirementContext): boolean {
  if (typeof requirement === 'object') {
    return 'anyOf' in requirement
      ? requirement.anyOf.some((part) => requirementAllows(part, context))
      : requirement.allOf.every((part) => requirementAllows(part, context));
  }
  if (requirement === 'authenticated') return true;
  if (requirement === 'self') return context.pathUserId !== undefined && context.principalUserId === context.pathUserId;
  if (context.unrestricted) return true;
  return allows(withBaseline(context.grants), requirement, context.resource, context.principalUserId);
}

/** Whether a principal holds a requirement over a resource, as the gate would judge it; the master key holds every permission. */
export function principalAllows(principal: ControlPrincipal, requirement: PermissionRequirement, resource: AuthzResource): boolean {
  const master = principal.kind === 'master';
  return requirementAllows(requirement, { grants: master ? [] : principal.grants, resource, principalUserId: principalUserId(principal), unrestricted: master });
}

/**
 * The guard a request was held to, and for a body-discriminated row the case
 * that chose it. A handler derives what it builds from `caseName` (a personal
 * token's owner is the caller because the case was `personal`), never by
 * re-reading the body, so it cannot build something the gate did not decide.
 */
export interface GuardSelection {
  readonly caseName: string | null;
  readonly guard: RouteGuard | 'public';
}

/**
 * The guard a request is held to: `public` when it needs no principal (a public
 * or self-authenticating row, or a public body case), undefined when its body
 * fits no declared case and must be refused.
 */
export function guardFor(row: RouteRow, body: unknown, discriminators: Readonly<Record<string, BodyDiscriminator>>): GuardSelection | undefined {
  if (row.guard === undefined) return { caseName: null, guard: 'public' };
  if (!isBodyGuard(row.guard)) return { caseName: null, guard: row.guard };
  const discriminate = discriminators[row.guard.byBody.discriminator];
  const choice = discriminate === undefined ? undefined : discriminate(body);
  if (choice === undefined || !Object.hasOwn(row.guard.byBody.cases, choice)) return undefined;
  const guard = row.guard.byBody.cases[choice];
  return guard === undefined ? undefined : { caseName: choice, guard };
}

export type GuardPrincipalDecision = 'ok' | 'permission_denied' | 'session_required' | 'reauthentication_required';

/**
 * The parts of a guard about WHO is calling, checked before any permission:
 * the principal kind, then `sessionOnly` (a master or user session only),
 * then step-up. `adminGradeTarget` is whether the action grants or touches
 * admin-grade authority (`isAdminGrade` over what it hands out).
 */
export function guardPrincipalDecision(guard: RouteGuard, principal: ControlPrincipal, context: { readonly adminGradeTarget: boolean }, nowMs: number): GuardPrincipalDecision {
  if (guard.principalKinds !== undefined && !guard.principalKinds.includes(principal.kind)) return 'permission_denied';
  if (guard.sessionOnly === true && !isInteractiveSession(principal)) return 'session_required';
  if (guard.stepUp === undefined) return 'ok';
  return stepUpDecision(principal, { rule: guard.stepUp, adminGradeTarget: context.adminGradeTarget }, nowMs);
}
