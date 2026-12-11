// The single authorization gate for `/control` and `/observability`.
//
// It is registered on the standalone ROOT, once per plane and before any
// sub-app is mounted, so it runs first for every request under its prefix
// whatever order the sub-apps are mounted in; no sub-app registers a gate of
// its own. Each request is matched against the one route table, and then:
//
//   1. the principal is resolved once and cached for the request: an explicit
//      `Authorization` header always wins; only without one is the session
//      cookie asked, and it counts only on this gateway's host and, for an
//      unsafe method, from its own page;
//   2. the matched row's guard is chosen (a body discriminator picks a case);
//   3. who is calling is checked: principal kind, then session, then an
//      `always` step-up;
//   4. the resource is extracted and the permission requirement evaluated
//      against it. An entity the principal may not see is the 404 an unknown
//      one is, and a principal that holds the permission nowhere is refused
//      before the entity is looked up, so no refusal tells whether an id
//      exists;
//   5. only then, a step-up that depends on the target (`admin_grade_target`),
//      so its answer never describes a target the principal cannot reach;
//   6. a row that reveals a secret is answered `no-store`.
//
// The principal is bound to how it is judged again (`bindRequestAuthority`):
// a mutation it asks for that would be planned on a later model than the one
// it was resolved on goes through steps 1 to 5 again on that model first,
// inside the access serialiser, so it keeps its turn.
//
// A body is read no further than `CONTROL_MAX_BODY_BYTES`, and only once the
// principal is known: a guard that needs it reads it then, and every other
// request with one has it measured before its handler runs, so no handler
// under the gate ever buffers more than that, whoever calls.
//
// A request no row matches is refused with 403 once it is authenticated, so a
// handler added without a row is unreachable rather than open. The gate
// answers every refusal itself, in the control API's error shape, because it
// runs as root middleware where no sub-app's error handler applies.

import type { Context, MiddlewareHandler } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { GatewayError, isGatewayError, type EnvSource } from '@tokedex/engine';
import { parseGatewayBearerAuthorization } from '@tokedex/ports/gateway-credentials';
import { classifyAccessToken, matchKeySecret } from '../auth/access-token.js';
import { keyUsable } from '../auth/access-types.js';
import { verifyMasterKey } from '../auth/master-key.js';
import { constantTimeEquals } from '../auth/credential-verifier.js';
import {
  AccessApiError,
  AUTH_DENIED_REASON_CODES,
  FOUNDATION_BODY_DISCRIMINATORS,
  guardFor,
  guardPrincipalDecision,
  isFilterExtractor,
  principalUserId,
  requirementAllows,
  RESOURCE_EXTRACTORS,
  scopeFilterFor,
  withBaseline,
  matchRoute,
  PASSIVE_REQUEST_HEADER,
  type AdminGradeClassifier,
  type AuthDeniedReasonCode,
  type AuthzResource,
  type ControlPrincipal,
  type FilterExtractor,
  type GrantStatement,
  type GuardSelection,
  type KeyUsageRecorder,
  type PermissionRequirement,
  type ResourceExtractor,
  type ResourceExtractorTraits,
  type RouteGuard,
  type RouteRow,
  type ScopeFilterResult,
  type SnapshotKey,
} from './contract/index.js';
import { readBoundedBody } from '../bounded-body.js';
import { accessErrorReply } from './http-errors.js';
import { activeUsersExist } from './identity/sessions.js';
import { QUALIFICATION_DEVICE_HEADER } from './identity/qualification-device.js';
import { managementKeyAuthority } from './principal-grants.js';
import { ROUTE_TABLE } from './route-table.js';
import type { AccessModel } from './snapshot-builder.js';
import { bindRequestAuthority, type AccessService } from './service.js';

/** What a resource extractor sees: the matched row, its path parameters and, when a guard needed it, the parsed body. */
export interface GateRequest {
  readonly row: RouteRow;
  readonly caseName: string | null;
  readonly params: Readonly<Record<string, string>>;
  readonly query: URLSearchParams;
  readonly body: unknown;
  readonly principal: ControlPrincipal;
  readonly model: AccessModel;
}

/**
 * Resolves the resource a row authorizes against, before the handler runs.
 * `undefined` answers 404: the record does not exist, or (for an extractor
 * that decides visibility itself) the principal may not know it does. A
 * record kept out of the snapshot (an invite) is read from the store, so a
 * resolver may be asynchronous.
 */
export type GateResourceResolver = (request: GateRequest) => AuthzResource | undefined | Promise<AuthzResource | undefined>;

/** The extractors the gate resolves itself, needing nothing from the gateway. */
type BuiltInExtractor = 'install' | 'self' | 'event';

/** The extractors the gateway resolves: every one that is neither a filter nor built in. */
export type GatewayResolvedExtractor = Exclude<ResourceExtractor, FilterExtractor | BuiltInExtractor>;

/** Resolvers for some of the gateway's extractors; the gate is handed one for each. */
export type GateResourceResolvers<E extends GatewayResolvedExtractor> = Readonly<Record<E, GateResourceResolver>>;

/** Whether a request's target is admin-grade; undefined when it cannot say (treated as admin-grade). */
export type AdminGradeResolver = (request: GateRequest) => boolean | undefined | Promise<boolean | undefined>;

/**
 * The cookie session, consulted only when the request carries no
 * `Authorization` header. `fresh` asks for it to be judged again rather than
 * answered from the request's cache. `settled` says `model` is the store as
 * it is, read inside the access serialiser: a session dead on it is refused
 * there and then, with nothing read or written to make sure.
 */
export type AmbientPrincipalResolver = (c: Context, model: AccessModel, fresh: boolean, settled: boolean) => Promise<ControlPrincipal | undefined>;

/**
 * What a request riding an ambient credential must prove: that its Host is
 * this gateway's (DNS rebinding) and, for an unsafe method, that it came from
 * this gateway's own page (exact Origin, `Sec-Fetch-Site` absent or
 * `same-origin`). `identity/http-guards.ts` provides it.
 */
export interface BrowserGuards {
  hostAllowed(url: URL): boolean;
  sameOrigin(c: Context): boolean;
}

export interface AmbientCredentials {
  readonly session: AmbientPrincipalResolver;
  readonly guards: BrowserGuards;
}

/** What the gate decided for a request; handlers read it instead of re-deriving anything. */
export interface GateDecision {
  readonly principal: ControlPrincipal;
  readonly row: RouteRow;
  readonly caseName: string | null;
  readonly params: Readonly<Record<string, string>>;
  /** The resource the permission was checked against; null for a list or a trace. */
  readonly resource: AuthzResource | null;
  /**
   * The row filter a list route applies, or the span filter a trace route
   * applies; null for anything else.
   */
  readonly listFilter: ScopeFilterResult | null;
  /** The parsed body, when a guard or extractor needed it; otherwise undefined. */
  readonly body: unknown;
}

export interface ControlGateOptions {
  readonly service: AccessService;
  /** The stored master-key verifier, captured at boot. */
  readonly masterKeyVerifier: string;
  /** The env the verifier root resolves under: the same one the gateway authenticates with. */
  readonly env: EnvSource;
  /** Notes a management key's use, as the request path notes an inference key's. */
  readonly usage?: KeyUsageRecorder;
  /** A resolver for every extractor the gate does not answer itself (`inference_key`, `key_body`, `workspace`, …). */
  readonly resources: GateResourceResolvers<GatewayResolvedExtractor>;
  /** The session cookie and the browser checks every request riding one must pass. */
  readonly ambient: AmbientCredentials;
  /** Explicit, non-ambient human approval, restricted here to qualification routes. */
  readonly qualificationDevice?: (c: Context, model: AccessModel, settled: boolean) => Promise<ControlPrincipal | undefined>;
  /**
   * Whether an `admin_grade_target` row's action grants or touches admin-grade
   * authority, by the classifier its guard names (`adminGradeOf`). Asked only
   * once the row's resource is authorized. A row with no classifier, or no
   * answer, is treated as admin-grade, so a route added without one is held
   * to the strictest step-up rather than none.
   */
  readonly adminGrade: Readonly<Record<AdminGradeClassifier, AdminGradeResolver>>;
  /**
   * Journals a refusal of a matched row (coalesced by the coordinator); never
   * awaited. `principal` is who was refused, when a credential resolved to
   * one before the refusal; undefined when the caller is not known.
   */
  readonly recordDenial?: (routeTemplate: string, reasonCode: AuthDeniedReasonCode, principal: ControlPrincipal | undefined) => void;
  /**
   * Whether a person's access token still works: an IdP-linked person's
   * tokens stop once their last sign-in through an authoritative provider is
   * older than the freshness window, so removing them at the provider ends
   * their tokens too.
   */
  readonly personalTokenFresh: (userId: string, model: AccessModel) => Promise<boolean>;
  /**
   * With a store other replicas write: brings the model up to the store (a
   * replication poll that reads it after this call) once a request that may
   * write has a principal, before its route is authorized; the principal is
   * then resolved again on the model, unless that is the one it was resolved
   * on. So who is asking, the change's review and the caps it is held to are
   * judged on what the store holds rather than on a snapshot up to a poll
   * old. The commit's revision precondition keeps a write correct either way;
   * this keeps a reviewed change from being refused as stale only because
   * this replica had not polled yet, and a credential revoked elsewhere from
   * writing here. Resolves whether or not the poll succeeds.
   */
  readonly catchUp?: () => Promise<void>;
  /** The operator log: where a fault's detail goes instead of the reply. */
  readonly warn?: (message: string) => void;
  readonly now?: () => number;
  /** Test seam: called exactly once for every request the gate saw. */
  readonly onDecision?: (event: GateEvent) => void;
}

/** What the gate did with one request. */
export interface GateEvent {
  /** Undefined when no row matched. */
  readonly row: RouteRow | undefined;
  /** `passed`: a self-authenticating or public row the gate does not authorize. */
  readonly outcome: 'passed' | 'allowed' | 'refused';
  /** The refusal's status. */
  readonly status: number | null;
}

export interface ControlGate {
  readonly middleware: MiddlewareHandler;
  /**
   * Whether a request the gate allowed would still be allowed now: its
   * credential resolved again (a session judged afresh) and its row
   * authorized again against the live model. A response that outlives its
   * request, the event stream, asks this periodically and ends on a no.
   */
  stillAuthorized(c: Context): Promise<boolean>;
}

const DECISIONS = new WeakMap<Request, GateDecision>();

/**
 * The largest body any `/control` or `/observability` route accepts. The
 * largest record a route writes is 64 KiB, so this leaves room for a bulk
 * call's envelope while a principal that may call nothing still cannot make
 * the gateway hold more than this per request.
 */
export const CONTROL_MAX_BODY_BYTES = 1024 * 1024;

/** Each request's body text, once the gate has measured it. */
const BODIES = new WeakMap<Request, string>();

/** The gate's decision for this request; a handler behind the gate always has one. */
/** Whether the access gate authorized this request for a principal. */
export function hasGateDecision(c: Context): boolean {
  return DECISIONS.has(c.req.raw);
}

export function gateDecision(c: Context): GateDecision {
  const decision = DECISIONS.get(c.req.raw);
  if (decision === undefined) throw new Error(`no gate decision for ${c.req.method} ${c.req.path}: the route is not behind the access gate`);
  return decision;
}

export const INFERENCE_KEY_ON_CONTROL = 'inference keys are not accepted on the control plane';
export const INVALID_CONTROL_CREDENTIAL = 'invalid control credential';
export const MISDIRECTED_REQUEST = 'a session cookie is accepted only at this gateway\'s public URL, or at localhost while TOKEDEX_PUBLIC_URL is unset';
const SESSION_REQUIRED = 'this route needs a signed-in session, not a bearer credential';
const PERMISSION_LACKED = 'this principal lacks the permission this route requires';

const UNSAFE_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** A method that changes something, which a request riding a cookie must prove it meant to send. */
export function isUnsafeMethod(method: string): boolean {
  return UNSAFE_METHODS.has(method.toUpperCase());
}

/** Whether a session presented its CSRF token; a credential that is not a session has none to present. */
export function csrfTokenPresented(c: Context, principal: ControlPrincipal): boolean {
  return principal.via.method !== 'session' || constantTimeEquals(c.req.header('x-tokedex-csrf') ?? '', principal.via.csrfToken);
}

/**
 * Refuses a principal a guard's who-check turns away: its kind, `sessionOnly`
 * or a step-up. `sessionRequired` is each plane's wording for a key where a
 * signed-in session is needed.
 */
export function refuseUnlessGuardAdmits(guard: RouteGuard, principal: ControlPrincipal, adminGradeTarget: boolean, nowMs: number, sessionRequired: string): void {
  const who = guardPrincipalDecision(guard, principal, { adminGradeTarget }, nowMs);
  if (who === 'permission_denied') throw new AccessApiError('permission_denied', 'this principal kind may not use this route');
  if (who === 'session_required') throw new AccessApiError('session_required', sessionRequired);
  if (who === 'reauthentication_required') throw new AccessApiError('reauthentication_required', 'confirm it is you: sign in again to continue');
}

function isBodyGuardRow(row: RouteRow): boolean {
  return row.guard !== undefined && 'byBody' in row.guard;
}

/** Whether any statement holds the requirement at all, whatever the resource. */
function requirementHeldAnywhere(requirement: PermissionRequirement, principal: ControlPrincipal): boolean {
  if (typeof requirement === 'object') {
    return 'anyOf' in requirement
      ? requirement.anyOf.some((part) => requirementHeldAnywhere(part, principal))
      : requirement.allOf.every((part) => requirementHeldAnywhere(part, principal));
  }
  if (requirement === 'authenticated' || requirement === 'self') return true;
  if (principal.kind === 'master') return true;
  return withBaseline(principal.grants).some((statement) => statement.permissions.includes(requirement));
}

/** The first registered permission a requirement needs that the principal holds nowhere, to name in a refusal that looks at no resource. */
function permissionHeldNowhere(requirement: PermissionRequirement, principal: ControlPrincipal): string | undefined {
  if (requirementHeldAnywhere(requirement, principal)) return undefined;
  if (typeof requirement === 'string') return requirement;
  for (const part of 'anyOf' in requirement ? requirement.anyOf : requirement.allOf) {
    const missing = permissionHeldNowhere(part, principal);
    if (missing !== undefined) return missing;
  }
  return undefined;
}

/**
 * Refuses a principal that holds a requirement nowhere, before anything the
 * request names is looked up, so the refusal is the same whether it exists or not.
 */
function refuseUnlessHeldAnywhere(requirement: PermissionRequirement, principal: ControlPrincipal, message: string): void {
  if (requirementHeldAnywhere(requirement, principal)) return;
  const missing = permissionHeldNowhere(requirement, principal);
  throw new AccessApiError('permission_denied', message, missing === undefined ? {} : { permission: missing });
}

/** The first registered permission a refused requirement lacks, to name in the refusal. */
function missingPermission(requirement: PermissionRequirement, context: Parameters<typeof requirementAllows>[1]): string | undefined {
  if (requirementAllows(requirement, context)) return undefined;
  if (typeof requirement === 'string') return requirement === 'authenticated' || requirement === 'self' ? undefined : requirement;
  const parts = 'anyOf' in requirement ? requirement.anyOf : requirement.allOf;
  for (const part of parts) {
    const missing = missingPermission(part, context);
    if (missing !== undefined) return missing;
  }
  return undefined;
}

const ALL_ROWS: ScopeFilterResult = { kind: 'all' };
const NO_ROWS: ScopeFilterResult = { kind: 'none' };

/**
 * The rows a requirement admits: `scopeFilterFor` of a permission, and of
 * `anyOf` the union of its parts' filters. An `allOf` is admitted only
 * where every part is unscoped, since no filter here can express the
 * intersection of two scopes; no list or trace row asks for one.
 */
function requirementFilter(requirement: PermissionRequirement, grants: readonly GrantStatement[], userId: string | null): ScopeFilterResult {
  if (typeof requirement === 'string') {
    if (requirement === 'authenticated') return ALL_ROWS;
    if (requirement === 'self') return NO_ROWS;
    return scopeFilterFor(grants, requirement, userId);
  }
  const parts = ('anyOf' in requirement ? requirement.anyOf : requirement.allOf).map((part) => requirementFilter(part, grants, userId));
  if ('allOf' in requirement) return parts.every((part) => part.kind === 'all') ? ALL_ROWS : NO_ROWS;
  if (parts.some((part) => part.kind === 'all')) return ALL_ROWS;
  const filters = parts.flatMap((part) => (part.kind === 'some' ? part.filters : []));
  return filters.length === 0 ? NO_ROWS : { kind: 'some', filters };
}

function grantsOf(principal: ControlPrincipal): readonly GrantStatement[] {
  return principal.kind === 'master' ? [] : principal.grants;
}

/**
 * The request's body text, read once and no further than the cap (413 past
 * it). It is read from a clone, so the handler still reads the original, and
 * the two branches carry the same bytes: a body measured here is one the
 * handler reads whole within the cap.
 */
async function measuredBody(c: Context): Promise<string> {
  const measured = BODIES.get(c.req.raw);
  if (measured !== undefined) return measured;
  const tooLarge = () => new AccessApiError('payload_too_large', `a control-plane request body is at most ${CONTROL_MAX_BODY_BYTES} bytes`, { param: 'body' });
  // Refused before the clone, whose branches start pulling the upload.
  const declared = Number(c.req.header('content-length') ?? Number.NaN);
  if (Number.isFinite(declared) && declared > CONTROL_MAX_BODY_BYTES) throw tooLarge();
  const bytes = c.req.raw.body === null ? new Uint8Array(0) : await readBoundedBody(c.req.raw.clone(), CONTROL_MAX_BODY_BYTES);
  if (bytes === undefined) throw tooLarge();
  const text = new TextDecoder().decode(bytes);
  BODIES.set(c.req.raw, text);
  return text;
}

/** The request's JSON body, for a guard or an extractor that needs it. */
async function readBody(c: Context): Promise<unknown> {
  const text = await measuredBody(c);
  if (text === '') return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new AccessApiError('validation_failed', 'request body must be valid JSON');
  }
}

function needsBody(row: RouteRow): boolean {
  if (row.guard === undefined) return false;
  if (isBodyGuardRow(row)) return true;
  const guard = row.guard as RouteGuard;
  const extractor: ResourceExtractorTraits = RESOURCE_EXTRACTORS[guard.resource];
  // Whether an action is admin-grade can depend on what it asks for (the
  // roles a PUT assigns), so the step-up hook sees the body too.
  return extractor.kind === 'create' || extractor.parsesBody === true || guard.stepUp === 'admin_grade_target';
}

function refusalReason(error: unknown): AuthDeniedReasonCode | undefined {
  if (isGatewayError(error) && error.status === 401) return 'invalid_credentials';
  if (error instanceof AccessApiError && (AUTH_DENIED_REASON_CODES as readonly string[]).includes(error.code)) return error.code as AuthDeniedReasonCode;
  return undefined;
}

/**
 * A management key presented as a credential: its snapshot entry, one HMAC
 * against its live generations, and only then its state, so a disabled key
 * and a wrong secret cost the same and fail the same way. Undefined for every
 * failure; the matched generation otherwise.
 */
export function verifyManagementKey(token: string, snapshot: AccessModel['snapshot'], env: EnvSource, nowMs: number): { readonly key: SnapshotKey; readonly generation: number } | undefined {
  const matched = matchKeySecret(token, snapshot.keys, ['mk'], env, nowMs);
  if (matched === undefined || !keyUsable(matched.key, nowMs)) return undefined;
  return { key: matched.key, generation: matched.secret.generation };
}

export function createControlGate(options: ControlGateOptions): ControlGate {
  const { service, env, ambient } = options;
  const clock = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.warn(message));

  function invalid(): never {
    throw new GatewayError('Unauthorized', INVALID_CONTROL_CREDENTIAL);
  }

  function managementKeyPrincipal(token: string, model: AccessModel): ControlPrincipal {
    const nowMs = clock();
    const verified = verifyManagementKey(token, model.snapshot, env, nowMs);
    if (verified === undefined) invalid();
    const { key, generation } = verified;
    try {
      options.usage?.record(key.keyId, generation, nowMs);
    } catch {
      // A lost last-use note never refuses a request.
    }
    // A personal token whose owner can no longer act is the same 401.
    const authority = managementKeyAuthority(key, model, nowMs);
    if (authority === undefined) invalid();
    const { grants, holder } = authority;
    if (holder === null) {
      return { kind: 'management_key', keyId: key.keyId, generation, owner: key.owner, grants, via: { method: 'bearer' } };
    }
    return { kind: 'user', userId: holder.id, displayName: holder.displayName, grants, via: { method: 'pat', keyId: key.keyId, generation } };
  }

  function bearerPrincipal(header: string, model: AccessModel): ControlPrincipal {
    const token = parseGatewayBearerAuthorization(header);
    if (token === undefined || token === '') throw new GatewayError('Unauthorized', 'Authorization header must be of the form "Bearer <key>"');
    switch (classifyAccessToken(token)) {
      // Routed by prefix alone, before any HMAC: the hint names the plane, not
      // whether the key exists.
      case 'ik':
        throw new GatewayError('Unauthorized', INFERENCE_KEY_ON_CONTROL);
      case 'mk':
        return managementKeyPrincipal(token, model);
      case 'other':
        break;
      default:
        // Session, invite and reset secrets are never bearer credentials.
        invalid();
    }
    if (!verifyMasterKey(token, options.masterKeyVerifier, env)) invalid();
    return {
      kind: 'master',
      // Break-glass once anyone has an account: the live model decides, so the
      // first account turns every later master request into break-glass.
      breakGlass: activeUsersExist(model),
      credentialFingerprint: options.masterKeyVerifier,
      via: { method: 'bearer' },
    };
  }

  /** `seen` learns the principal as soon as a credential resolves, so a refusal after that can name it. */
  async function resolvePrincipal(c: Context, model: AccessModel, fresh = false, seen: { principal?: ControlPrincipal } = {}, settled = false): Promise<ControlPrincipal> {
    if (c.req.header(QUALIFICATION_DEVICE_HEADER) !== undefined) {
      const allowed = (c.req.method === 'GET' && c.req.path === '/control/compiled/custom-models')
        || (c.req.method === 'POST' && /^\/control\/compiled\/custom-models\/[^/]+\/qualification(?:\/cancel)?$/u.test(c.req.path));
      if (!allowed || c.req.header('authorization') !== undefined || c.req.header('cookie') !== undefined || c.req.header('origin') !== undefined) invalid();
      const principal = await options.qualificationDevice?.(c, model, settled);
      if (principal === undefined) invalid();
      seen.principal = principal;
      return principal;
    }
    const header = c.req.header('authorization');
    if (header !== undefined) {
      const principal = bearerPrincipal(header, model);
      // A stale token is the same 401 as a wrong one, judged after its HMAC.
      if (principal.kind === 'user' && principal.via.method === 'pat' && !(await options.personalTokenFresh(principal.userId, model))) invalid();
      seen.principal = principal;
      return principal;
    }
    const principal = await ambient.session(c, model, fresh, settled);
    if (principal === undefined) throw new GatewayError('Unauthorized', 'missing Authorization header');
    seen.principal = principal;
    if (!ambient.guards.hostAllowed(new URL(c.req.url))) throw new AccessApiError('misdirected_request', MISDIRECTED_REQUEST);
    // An ambient credential rides along with every request the browser
    // makes, so an unsafe method must also prove it came from this
    // gateway's own page: its exact Origin (a sibling port is "same site"
    // to SameSite, never to this) and the session's CSRF token.
    if (isUnsafeMethod(c.req.method) && principal.via.method === 'session' && (!ambient.guards.sameOrigin(c) || !csrfTokenPresented(c, principal))) {
      throw new AccessApiError('csrf_failed', 'this request needs this gateway\'s own Origin and the session\'s X-TOKEDEX-CSRF header');
    }
    return principal;
  }

  const builtIn: Readonly<Record<BuiltInExtractor, GateResourceResolver>> = {
    install: () => ({}),
    self: ({ principal }) => {
      const userId = principalUserId(principal);
      return userId === null ? {} : { userId };
    },
    // Until events carry a scope a reader can be held to, an event is
    // install-level: a scoped auditor sees none, as 404s.
    event: () => ({}),
  };
  const resolvers: Readonly<Record<Exclude<ResourceExtractor, FilterExtractor>, GateResourceResolver>> = { ...builtIn, ...options.resources };

  function listFilterFor(guard: RouteGuard, principal: ControlPrincipal, row: RouteRow): ScopeFilterResult {
    refuseUnlessHeldAnywhere(guard.permission, principal, guard.resource === 'list' ? 'this principal may not read this list' : PERMISSION_LACKED);
    const filter = principal.kind === 'master' ? ALL_ROWS : requirementFilter(guard.permission, withBaseline(principal.grants), principalUserId(principal));
    if (filter.kind !== 'all' && row.filtersRows !== true) {
      throw new AccessApiError('permission_denied', 'this list is served only to unscoped readers for now', typeof guard.permission === 'string' ? { permission: guard.permission } : {});
    }
    return filter;
  }

  /**
   * `settled`: `resolvedWith` is the store as it is, and the caller holds the
   * access serialiser, as a mutation judging its principal again does. It is
   * then neither caught up nor read again for a session.
   */
  async function authorize(c: Context, row: RouteRow, params: Readonly<Record<string, string>>, resolvedWith: AccessModel, fresh = false, seen: { principal?: ControlPrincipal } = {}, settled = false): Promise<GateDecision> {
    let principal = await resolvePrincipal(c, resolvedWith, fresh, seen, settled);
    let judgedOn = resolvedWith;
    // Once the caller is known, so a stranger cannot make the replica poll.
    if (!settled && isUnsafeMethod(c.req.method) && options.catchUp !== undefined) {
      await options.catchUp();
      // The caller too is judged on what the store holds: a credential or a
      // role another replica ended since this one's last poll no longer acts
      // here. Judged afresh, so the session is not touched a second time.
      const caughtUp = service.model();
      if (caughtUp !== resolvedWith) {
        principal = await resolvePrincipal(c, caughtUp, true, seen);
        judgedOn = caughtUp;
      }
    }
    bindRequestAuthority(principal, { judgedOn, recheckOnMutation: principal.via.method === 'session', reauthorize: (model) => reauthorize(c, row, params, model) });
    // Resolving a session, or catching up, may have moved this replica on:
    // judge the resource against what the principal was judged against, or later.
    const model = service.model();
    const body = needsBody(row) ? await readBody(c) : undefined;
    const selection: GuardSelection | undefined = guardFor(row, body, FOUNDATION_BODY_DISCRIMINATORS);
    if (selection === undefined) throw new AccessApiError('validation_failed', 'the request body fits none of the shapes this route accepts');
    const decisionBase = { principal, row, caseName: selection.caseName, params, body };
    // A public case needs no principal; with one resolved it is served as is.
    if (selection.guard === 'public') return { ...decisionBase, resource: null, listFilter: null };
    const guard = selection.guard;
    const request: GateRequest = { row, caseName: selection.caseName, params, query: new URL(c.req.url).searchParams, body, principal, model };

    // What the principal must be whatever the target: its kind, a session,
    // and an `always` step-up.
    refuseUnlessGuardAdmits(guard, principal, false, clock(), SESSION_REQUIRED);
    // Whether the target is admin-grade is asked only once the principal is
    // known to reach it: asked first, a step-up refusal for a target out of
    // scope and a 404 for a missing one would tell which people and invites
    // exist and which of them hold administrative authority.
    const stepUpForTarget = async (): Promise<void> => {
      if (guard.stepUp !== 'admin_grade_target') return;
      const classify = guard.adminGradeOf === undefined ? undefined : options.adminGrade[guard.adminGradeOf];
      refuseUnlessGuardAdmits(guard, principal, (await classify?.(request)) ?? true, clock(), SESSION_REQUIRED);
    };

    // A trace is in a reader's scope span by span: another principal's calls
    // can share its trajectory id, which the caller chooses. So the gate
    // hands the handler the reader's span filter, as it hands a list its row
    // filter, and the handler shows only the spans it admits (404 when none).
    if (isFilterExtractor(guard.resource)) {
      const listFilter = listFilterFor(guard, principal, row);
      await stepUpForTarget();
      return { ...decisionBase, resource: null, listFilter };
    }

    const entity = RESOURCE_EXTRACTORS[guard.resource].kind === 'entity';
    // A principal that holds the permission nowhere is refused before the
    // entity is looked up: refused after, its 403 would answer only for an id
    // that exists, and the 404 below only for one that does not.
    if (entity) refuseUnlessHeldAnywhere(guard.permission, principal, PERMISSION_LACKED);
    const resource = await resolvers[guard.resource](request);
    const context = {
      grants: grantsOf(principal),
      principalUserId: principalUserId(principal),
      ...(params['userId'] === undefined ? {} : { pathUserId: params['userId'] }),
      unrestricted: principal.kind === 'master',
    };
    if (resource !== undefined && requirementAllows(guard.permission, { ...context, resource })) {
      await stepUpForTarget();
      return { ...decisionBase, resource, listFilter: null };
    }
    // An entity the principal may not reach is indistinguishable from one
    // that does not exist.
    if (entity) throw new AccessApiError('not_found', 'not found');
    // A create or a plain target hides nothing, so its refusal is a plain 403.
    const missing = resource === undefined ? undefined : missingPermission(guard.permission, { ...context, resource });
    throw new AccessApiError('permission_denied', PERMISSION_LACKED, missing === undefined ? {} : { permission: missing });
  }

  /** `authorize` again on a settled model, its refusal recorded as the gate's own are. */
  async function reauthorize(c: Context, row: RouteRow, params: Readonly<Record<string, string>>, model: AccessModel): Promise<ControlPrincipal> {
    const seen: { principal?: ControlPrincipal } = {};
    try {
      return (await authorize(c, row, params, model, true, seen, true)).principal;
    } catch (error) {
      const reason = refusalReason(error);
      if (reason !== undefined) options.recordDenial?.(row.pattern, reason, seen.principal);
      throw error;
    }
  }

  const middleware: MiddlewareHandler = async (c, next) => {
    const match = matchRoute(ROUTE_TABLE, c.req.method, c.req.path);
    // Self-authenticating and wholly public rows pass straight to their handlers.
    if (match !== undefined && (match.row.access === 'ingest' || (match.row.access === 'public' && match.row.guard === undefined))) {
      options.onDecision?.({ row: match.row, outcome: 'passed', status: null });
      await next();
      return;
    }
    const model = service.model();
    const seen: { principal?: ControlPrincipal } = {};
    let decision: GateDecision;
    try {
      if (match === undefined) {
        // Authenticated first, so the table's shape is not a map for strangers.
        await resolvePrincipal(c, model);
        throw new AccessApiError('permission_denied', 'no route matches this request');
      }
      // A passive row's session is judged as `fresh`: against the live model
      // (and the store, when this replica may only be behind) like any other,
      // and a dead one is still ended, but its `lastSeenAt` is never written,
      // so its idle deadline does not move. A bearer credential is unaffected,
      // and a management key's last use is noted either way, since the key
      // was presented. Nothing is cached for the request, so a later resolve
      // in the same request would touch the session after all. A row passive
      // only when asked is so for a request that says it repeats a read on
      // its own; one without the header is a person's read, and activity.
      const passive = match.row.passive === true || (match.row.passive === 'when-asked' && c.req.header(PASSIVE_REQUEST_HEADER) === '1');
      decision = await authorize(c, match.row, match.params, model, passive, seen);
      // Measured before any handler reads it, whether or not a guard did.
      if (c.req.raw.body !== null) await measuredBody(c);
    } catch (error) {
      const reason = match === undefined ? undefined : refusalReason(error);
      if (reason !== undefined && match !== undefined) options.recordDenial?.(match.row.pattern, reason, seen.principal);
      // A fault of the gate's own (a store that cannot be read, a throwing
      // extractor) refuses the request in the control plane's shape too.
      const reply = accessErrorReply(error, warn, clock);
      const refused = c.json(reply.body, reply.status as ContentfulStatusCode);
      options.onDecision?.({ row: match?.row, outcome: 'refused', status: refused.status });
      return refused;
    }
    DECISIONS.set(c.req.raw, decision);
    options.onDecision?.({ row: decision.row, outcome: 'allowed', status: null });
    await next();
    if (decision.row.reveals === true) {
      // A shown-once secret must never be kept by a cache or a proxy.
      c.res.headers.set('Cache-Control', 'no-store');
      c.res.headers.set('Pragma', 'no-cache');
    }
    return undefined;
  };

  async function stillAuthorized(c: Context): Promise<boolean> {
    const decision = DECISIONS.get(c.req.raw);
    if (decision === undefined) return false;
    try {
      await authorize(c, decision.row, decision.params, service.model(), true);
      return true;
    } catch {
      return false;
    }
  }

  return { middleware, stillAuthorized };
}
