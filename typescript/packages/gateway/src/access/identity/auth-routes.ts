// The public `/auth/v1` plane: the login card's discovery document, the
// session exchange, the current session, sign-out, and the sign-in flows
// (password, invite, reset and SSO, `sign-in-routes.ts`).
//
// Its gate is registered on the standalone root for `/auth/*`, like the
// control gate, and is driven by the `/auth/v1` rows of the one route table:
//
//   - a path no row matches is 404;
//   - the Host must be this gateway's (421), and every POST must carry this
//     gateway's exact Origin and a JSON body, which is what stops login CSRF:
//     a page elsewhere cannot sign a browser in to an attacker's session;
//   - a POST body is read here, before anything else is done with it, and no
//     further than `AUTH_MAX_BODY_BYTES` (413): nobody is known yet, so a
//     stranger's body must never cost more than a sign-in's;
//   - a `cookie` row takes its principal from the session cookie only, never
//     from a bearer header, and an unsafe one needs the session's X-TOKEDEX-CSRF;
//     so does a public row's body case that needs a principal (an SSO round
//     trip that links, re-authenticates or tests), whose guard is checked in
//     full: principal kind, session, step-up and its permission;
//   - every POST but the session exchange counts against the per-address
//     limit. The exchange counts every attempt itself, except a verified
//     master key, which is the recovery path and must not queue behind a
//     flood from a shared address; and a management key's exchanges also
//     count against that key's own window, so no key can flood the journal
//     with sign-ins from wherever it is used.
//
// Every response is `no-store` and varies with the cookie. The session token
// travels in `Set-Cookie` alone; the body carries the CSRF token, which a
// page keeps in memory.

import { Hono, type Context, type MiddlewareHandler } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { classifyAccessToken } from '../../auth/access-token.js';
import { verifyMasterKey } from '../../auth/master-key.js';
import type { CoordinatorActor } from '../../control-plane/mutation-coordinator.js';
import {
  AUTH_DENIED_REASON_CODES,
  AccessApiError,
  FOUNDATION_BODY_DISCRIMINATORS,
  guardFor,
  invalid,
  isRecord,
  managementKeySessionLive,
  matchRoute,
  onlyFields,
  principalAllows,
  type AuthDeniedReasonCode,
  type RouteGuard,
  type RouteRow,
} from '../contract/index.js';
import { readBoundedBody } from '../../bounded-body.js';
import { csrfTokenPresented, isUnsafeMethod, refuseUnlessGuardAdmits, verifyManagementKey, type GateEvent } from '../control-gate.js';
import { coordinatorActorFor } from '../coordinator-actor.js';
import { accessErrorReply } from '../http-errors.js';
import type { AccessModel } from '../snapshot-builder.js';
import type { AuthLimiter } from './auth-limiter.js';
import { createCredentialLimiter } from './credential-limiter.js';
import type { IdentityContext } from './context.js';
import { AUTH_PLANE_HEADERS, MISDIRECTED_MESSAGE } from './http-guards.js';
import { INVALID_SIGN_IN, identitySettings, principalSummary, type ResolvedSession, type SessionSubject } from './sessions.js';
import { registerSignInRoutes } from './sign-in-routes.js';
import { issueJournaledSession } from './sign-in.js';
import type { QualificationDevice } from './qualification-device.js';
import type { CliSignIn } from './cli-sign-in.js';

export const SESSION_EXCHANGE = '/auth/v1/session';

export { INVALID_SIGN_IN };

/** Every `/auth/v1` body is a few short fields; a credential is at most 1024 characters. */
export const AUTH_MAX_BODY_BYTES = 8192;

export interface AuthPlaneOptions {
  readonly limiter: AuthLimiter;
  /** The stored master verifier this process accepts. */
  readonly masterKeyVerifier: string;
  /** The `/auth/v1` rows of the route table. */
  readonly table: readonly RouteRow[];
  /**
   * The sign-in flows' shared state (passwords, throttling, providers), and
   * the service, sessions, guards, env, clock and journal the plane runs on.
   * Without a coordinator (unaudited embeddings) sign-ins and sign-outs are
   * not journaled.
   */
  readonly identity: IdentityContext;
  readonly qualificationDevice?: QualificationDevice;
  readonly cliSignIn?: CliSignIn;
  /** Test seam: what the gate did with each request. */
  readonly onDecision?: (event: GateEvent) => void;
}

export type AuthPlane = ReturnType<typeof createAuthPlane>;

function isJson(contentType: string | undefined): boolean {
  return contentType !== undefined && /^application\/json\s*(?:;|$)/i.test(contentType.trim());
}

function denialReason(code: string): AuthDeniedReasonCode | undefined {
  if (code === 'too_many_attempts') return 'throttled';
  return (AUTH_DENIED_REASON_CODES as readonly string[]).includes(code) ? code as AuthDeniedReasonCode : undefined;
}

function applyHeaders(response: Response): void {
  for (const [name, value] of Object.entries(AUTH_PLANE_HEADERS)) response.headers.set(name, value);
}

export function createAuthPlane(options: AuthPlaneOptions) {
  const { limiter, table, identity } = options;
  const { service, sessions, guards, env, now: clock, warn } = identity;
  const decided = new WeakMap<Request, ResolvedSession>();
  // The body the gate read, which the handler parses: the stream is spent.
  const bodies = new WeakMap<Request, string>();
  // Who a request turned out to be, once its session or credential resolved,
  // so a refusal after that names them rather than joining the anonymous count.
  const actors = new WeakMap<Request, CoordinatorActor>();
  // Each management key's own exchange window: see `credential-limiter.ts`.
  const exchanges = createCredentialLimiter({ now: clock });

  function recordDenial(routeTemplate: string, code: string, actor: CoordinatorActor | undefined): void {
    const reasonCode = denialReason(code);
    if (reasonCode !== undefined) identity.denied(routeTemplate, reasonCode, actor);
  }

  function parseJsonBody(text: string): unknown {
    if (text === '') return undefined;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw invalid('body', 'request body must be valid JSON');
    }
  }

  function refuse(c: Context, error: unknown, row: RouteRow | undefined): Response {
    if (error instanceof AccessApiError && row !== undefined) recordDenial(row.pattern, error.code, actors.get(c.req.raw));
    const { status, body } = accessErrorReply(error, warn, clock);
    const response = c.json(body, status as ContentfulStatusCode);
    applyHeaders(response);
    const retryAfter = error instanceof AccessApiError ? error.details.extra?.['retryAfterSeconds'] : undefined;
    if (typeof retryAfter === 'number') response.headers.set('Retry-After', String(retryAfter));
    return response;
  }

  const gate: MiddlewareHandler = async (c, next) => {
    const row = matchRoute(table, c.req.method, c.req.path)?.row;
    try {
      if (row === undefined) throw new AccessApiError('not_found', 'not found');
      if (!guards.hostAllowed(new URL(c.req.url))) throw new AccessApiError('misdirected_request', MISDIRECTED_MESSAGE);
      const unsafe = isUnsafeMethod(c.req.method);
      if (unsafe) {
        if (!guards.sameOrigin(c)) throw new AccessApiError('csrf_failed', 'sign-in requests must come from this gateway\'s own page');
        if (!isJson(c.req.header('content-type'))) throw new AccessApiError('validation_failed', '/auth/v1 accepts application/json only', { param: 'content-type' });
        const bytes = await readBoundedBody(c.req.raw, AUTH_MAX_BODY_BYTES);
        if (bytes === undefined) throw new AccessApiError('payload_too_large', `an /auth/v1 request body is at most ${AUTH_MAX_BODY_BYTES} bytes`, { param: 'body' });
        bodies.set(c.req.raw, new TextDecoder().decode(bytes));
      }
      // The guard a request is held to: a cookie row's own, or the body case
      // a public row's discriminator picks (an SSO start's intent).
      let guard: RouteGuard | undefined;
      if (row.access === 'cookie') guard = row.guard as RouteGuard;
      else if (row.guard !== undefined && 'byBody' in row.guard) {
        const selection = guardFor(row, parseJsonBody(bodies.get(c.req.raw) ?? ''), FOUNDATION_BODY_DISCRIMINATORS);
        if (selection === undefined) throw new AccessApiError('validation_failed', 'the request body fits none of the shapes this route accepts', { param: 'body' });
        if (selection.guard !== 'public') guard = selection.guard;
      }
      if (guard !== undefined) {
        const session = await sessions.resolve(c);
        if (session === undefined) throw new AccessApiError('invalid_credentials', 'no signed-in session: sign in first');
        actors.set(c.req.raw, coordinatorActorFor(session.principal));
        refuseUnlessGuardAdmits(guard, session.principal, true, clock(), 'this route needs a signed-in person, not a key');
        if (unsafe && !csrfTokenPresented(c, session.principal)) throw new AccessApiError('csrf_failed', 'this request needs the session\'s X-TOKEDEX-CSRF header');
        if (!principalAllows(session.principal, guard.permission, {})) {
          throw new AccessApiError('permission_denied', 'this principal lacks the permission this route requires');
        }
        decided.set(c.req.raw, session);
      }
      if (unsafe && `${c.req.method.toUpperCase()} ${row.pattern}` !== `POST ${SESSION_EXCHANGE}`) {
        const limited = limiter.admit(c, row.pattern);
        if (!limited.allowed) throw new AccessApiError('too_many_attempts', 'too many attempts from this address; wait and try again', { extra: { retryAfterSeconds: limited.retryAfterSeconds } });
      }
    } catch (error) {
      const response = refuse(c, error, row);
      options.onDecision?.({ row, outcome: 'refused', status: response.status });
      return response;
    }
    options.onDecision?.({ row, outcome: decided.has(c.req.raw) ? 'allowed' : 'passed', status: null });
    await next();
    applyHeaders(c.res);
    return undefined;
  };

  const app = new Hono();
  app.onError((error, c) => refuse(c, error, matchRoute(table, c.req.method, c.req.path)?.row));

  function sessionOf(c: Context): ResolvedSession {
    const session = decided.get(c.req.raw);
    if (session === undefined) throw new Error(`no session decision for ${c.req.method} ${c.req.path}: the route is not behind the auth gate`);
    return session;
  }

  if (options.qualificationDevice !== undefined) app.post('/v1/qualification-device/approve', async (c) => {
    if (c.req.header('authorization') !== undefined || c.req.header('X-TOKEDEX-Qualification-Session') !== undefined) throw new AccessApiError('invalid_credentials', 'device approval requires only the browser human session');
    await options.qualificationDevice!.approve(sessionOf(c), parseJsonBody(bodies.get(c.req.raw) ?? ''));
    return c.json({ approved: true });
  });

  // A CLI sign-in's approval page: read the request, then approve or deny it
  // from this session. The handler asks for Confirm it's you on an approval.
  function cliSignIn(): CliSignIn {
    if (options.cliSignIn === undefined) throw new AccessApiError('not_found', 'not found');
    return options.cliSignIn;
  }
  const cliSignInLookup = app.post('/v1/cli-sign-in/lookup', async (c) =>
    c.json(await cliSignIn().lookup(sessionOf(c), parseJsonBody(bodies.get(c.req.raw) ?? ''), c), 200));
  const cliSignInDecide = app.post('/v1/cli-sign-in/decide', async (c) =>
    c.json(await cliSignIn().decide(sessionOf(c), parseJsonBody(bodies.get(c.req.raw) ?? '')), 200));

  /** A management key after its one HMAC; every failure is the same 401. */
  function managementKeySubject(token: string, model: AccessModel): { readonly subject: SessionSubject; readonly keyId: string; readonly personal: boolean } {
    const now = clock();
    const verified = verifyManagementKey(token, model.snapshot, env, now);
    if (verified === undefined) throw new AccessApiError('invalid_credentials', INVALID_SIGN_IN);
    const subject = { kind: 'management_key', keyId: verified.key.keyId, generation: verified.generation } as const;
    // A superseded secret still in its grace window works as a bearer, but a
    // session follows the key's newest secret and would be dead on arrival.
    // Refused like any failed sign-in, before anything is issued or journaled.
    if (!managementKeySessionLive(subject, verified.key, now)) throw new AccessApiError('invalid_credentials', INVALID_SIGN_IN);
    return { subject, keyId: subject.keyId, personal: verified.key.owner.kind === 'personal' };
  }

  app.get('/v1/config', (c) => {
    // Only what the login card needs: the methods, the token shapes and
    // whether this is a first run, so a new install leads with the master
    // key. Never a count, who has an account, a version, an issuer or a
    // client id. A user record is never removed, so `firstRun` turns false
    // with the first account and stays false. It opens nothing that was not
    // open: the first account is still made by the master key's session, or
    // by a sign-in through a provider configured to make accounts.
    const settings = identity.settings();
    const oidc = [...identity.clients.values()].map((client) => ({ type: 'oidc', id: client.provider.id, displayName: client.provider.displayName }));
    // With SSO required the password form is break-glass only. Its minimum is
    // the one a new password is refused below, so the forms that ask for one
    // say the install's own number, which an Owner can raise.
    const password = settings.passwordLogin || settings.ssoRequired ? [{ type: 'password', breakGlassOnly: settings.ssoRequired, minLength: settings.minPasswordLength }] : [];
    return c.json({
      object: 'auth_config',
      methods: [...oidc, ...password, { type: 'bearer', accepts: settings.ssoRequired ? ['master_key'] : ['management_key', 'master_key'] }],
      ssoRequired: settings.ssoRequired,
      firstRun: service.model().identity.users.size === 0,
      session: { cookie: true, csrfHeader: 'X-TOKEDEX-CSRF' },
      tokenPrefixes: { inference: 'tokedex_ik_', management: 'tokedex_mk_' },
    });
  });

  app.post('/v1/session', async (c) => {
    const text = bodies.get(c.req.raw);
    if (text === undefined) throw new Error(`no body read for ${c.req.method} ${c.req.path}: the route is not behind the auth gate`);
    let body: unknown;
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      throw invalid('body', 'request body must be valid JSON');
    }
    if (!isRecord(body)) throw invalid('body', 'request body must be a JSON object');
    onlyFields(body, ['credential']);
    const credential = body['credential'];
    if (typeof credential !== 'string' || credential === '' || credential.length > 1024) {
      throw new AccessApiError('validation_failed', 'credential is the master key or an admin key (tokedex_mk_…)', { param: 'credential' });
    }

    const model = service.model();
    const kind = classifyAccessToken(credential);
    const master = kind === 'other' && verifyMasterKey(credential, options.masterKeyVerifier, env);
    if (!master) {
      const limited = limiter.admit(c, SESSION_EXCHANGE);
      if (!limited.allowed) throw new AccessApiError('too_many_attempts', 'too many attempts from this address; wait and try again', { extra: { retryAfterSeconds: limited.retryAfterSeconds } });
    }

    let subject: SessionSubject;
    if (master) {
      subject = { kind: 'master' };
    } else if (kind === 'mk') {
      const resolved = managementKeySubject(credential, model);
      actors.set(c.req.raw, { kind: 'management_key', publicId: resolved.keyId, authMethod: 'bearer' });
      // Judged only after the secret matched, so neither refusal says
      // anything about a key the caller does not hold.
      if (resolved.personal) throw new AccessApiError('personal_token_not_accepted', 'a personal access token is for scripts; sign in to the dashboard as yourself');
      // With SSO required, people sign in through the identity provider, and
      // an admin key stays an API credential: only break-glass signs in here.
      if (identitySettings(model).ssoRequired) throw new AccessApiError('sso_required', 'single sign-on is required; only the master key can sign in here');
      const admitted = exchanges.admit(resolved.keyId);
      if (!admitted.allowed) throw new AccessApiError('too_many_attempts', 'this admin key was exchanged for a session too often; wait and try again', { extra: { retryAfterSeconds: admitted.retryAfterSeconds } });
      subject = resolved.subject;
    } else if (kind === 'ik') {
      throw new AccessApiError('invalid_credentials', 'an API key calls models; sign in with an admin key (tokedex_mk_…) or the master key');
    } else {
      throw new AccessApiError('invalid_credentials', INVALID_SIGN_IN);
    }

    const issued = await issueJournaledSession(identity, c, subject, subject.kind === 'master' ? 'master_key' : 'management_key');
    c.header('Set-Cookie', issued.setCookie);
    return c.json({ object: 'session', principal: principalSummary(issued.principal, model), session: issued.view, csrfToken: issued.csrfToken });
  });

  const session = app.get('/v1/session', (c) => {
    const session = sessionOf(c);
    const via = session.principal.via;
    return c.json({
      object: 'session' as const,
      principal: principalSummary(session.principal, service.model()),
      session: session.view,
      csrfToken: via.method === 'session' ? via.csrfToken : null,
    }, 200);
  });

  const logout = app.post('/v1/logout', async (c) => {
    const session = sessionOf(c);
    await sessions.revoke(session.parentId, session.sessionId);
    // Revoking the session ends its playground keys too (`sessions.revoke`).
    c.header('Set-Cookie', sessions.clearCookie(c));
    await identity.sessionRevoked(session.principal, session.sessionId, 'self');
    return c.body(null, 204);
  });

  const signIn = registerSignInRoutes(app, identity, {
    body(c) {
      const parsed = parseJsonBody(bodies.get(c.req.raw) ?? '');
      if (!isRecord(parsed)) throw invalid('body', 'request body must be a JSON object');
      return parsed;
    },
    session: (c) => decided.get(c.req.raw),
  });

  return {
    app,
    gate,
    httpRoutes: {
      session: { route: session },
      logout: { route: logout },
      ...signIn,
      cliSignInLookup: { route: cliSignInLookup },
      cliSignInDecide: { route: cliSignInDecide },
    },
  };
}
