// The `/auth/v1` sign-in flows: password, invite, reset and SSO.
//
// Every route here sits behind the auth plane's gate, which has already
// checked the Host, the exact Origin and the JSON content type of every POST,
// read the body (bounded), counted the attempt against the per-address limit,
// and, for a row or body case that needs one, resolved the session from the
// cookie alone and checked its CSRF token. A handler reads those decisions
// and never re-derives them.
//
// Failures that could tell a stranger something are uniform: a wrong
// password, an unknown address, a disabled account and a password-less one
// are all the same 401 after the same one hash; a link that does not verify
// is the same 404 whether or not it exists. Every sign-in failure is
// journaled as a coalesced denial under its route template, never with the
// address that was tried.
//
// A password proof is good only for the credential it was checked against:
// the session it opens is bound to an `authEpoch` no newer than that
// credential (sessions.ts lists where each sign-in takes it from), so a reset
// that commits while the hash runs refuses the sign-in with the same 401.

import { calculatePKCECodeChallenge, generateRandomCodeVerifier, generateRandomNonce, generateRandomState } from 'oauth4webapi';
import type { Context, Hono } from 'hono';
import {
  AccessApiError,
  describeError,
  invalid,
  onlyFields,
  type SignInErrorCode,
  type UserId,
  type UserRecord,
} from '../contract/index.js';
import type { CoordinatorActor } from '../../control-plane/mutation-coordinator.js';
import type { ResolvedSession } from './sessions.js';
import { credentialRef, inviteRef, type IdentityContext } from './context.js';
import { assertInviteUsable, inviteIdOfToken, inviterMayStillIssue, userIdOfResetToken, verifiedInvite, verifiedReset } from './invites.js';
import { normalizeClaims } from './oidc/claims.js';
import { OidcCallbackError } from './oidc/client.js';
import { errorTarget, hopPage, HOP_PAGE_HEADERS, safeReturnTo } from './oidc/hop-page.js';
import { provision } from './oidc/provision.js';
import { OIDC_TX_COOKIE_PATH, OIDC_TX_TTL_MS, openTransactionCookie, sealTransactionCookie, type OidcIntent } from './oidc/transaction.js';
import { assertPasswordAcceptable } from './password-policy.js';
import { maskEmail, normalizeDisplayName, normalizeEmail, type StoredCredential, type StoredInvite } from './records.js';
import { completeSignIn, type CompletedSignIn } from './sign-in.js';
import { INVALID_SIGN_IN, boundAuthEpoch, principalSummary, readCookie, sessionCookieName } from './sessions.js';

const ROUTES = {
  login: '/auth/v1/password/login',
  reauth: '/auth/v1/password/reauth',
  inviteInspect: '/auth/v1/invites/inspect',
  inviteAccept: '/auth/v1/invites/accept',
  resetInspect: '/auth/v1/reset/inspect',
  resetComplete: '/auth/v1/reset/complete',
  oidcStart: '/auth/v1/oidc/:providerId/start',
  oidcCallback: '/auth/v1/oidc/:providerId/callback',
} as const;

/** What the auth gate decided for a request, as the flows read it. */
export interface SignInRequest {
  /** The JSON body the gate read; an object, or the handler refuses it. */
  body(c: Context): Record<string, unknown>;
  /** The session the gate resolved for a cookie row or a session-bound body case. */
  session(c: Context): ResolvedSession | undefined;
}

function secretField(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== 'string' || value === '' || value.length > 1024) throw invalid(field, `${field} is required`);
  return value;
}

function passwordLoginBody(body: Record<string, unknown>) {
  onlyFields(body, ['email', 'password']);
  const password = secretField(body, 'password');
  // Email normalization deliberately remains in the handler: malformed or
  // absent addresses get the same credential refusal, not a validation error.
  return { password, ...(body['email'] === undefined ? {} : { email: body['email'] }) };
}

/** The transaction cookie's name: this store's tag, `__Secure-` on https. */
export function transactionCookieName(storeId: string, secure: boolean): string {
  return `${secure ? '__Secure-' : ''}${sessionCookieName(storeId, false).replace('tokedex_s_', 'tokedex_tx_')}`;
}

export function registerSignInRoutes(app: Hono, ctx: IdentityContext, request: SignInRequest) {
  const { service } = ctx;
  const env = ctx.env;

  /**
   * The candidates a password sign-in could mean; a provider-proven address
   * never shares its account. Each person is read before their credential,
   * so the `authEpoch` the sign-in is bound to is never newer than the
   * password it checks.
   */
  async function loginCandidate(email: string): Promise<{ readonly user: UserRecord; readonly credential: StoredCredential } | undefined> {
    const users = [...service.model().identity.users.values()].filter((user) => user.status !== 'deprovisioned' && user.email === email);
    const withPassword: { user: UserRecord; credential: StoredCredential }[] = [];
    for (const user of users) {
      const credential = await ctx.readCredential(user.id);
      if (credential?.password != null) withPassword.push({ user, credential });
    }
    // Two accounts on one address with a password each cannot be told apart
    // by the address, so neither signs in by it.
    return withPassword.length === 1 ? withPassword[0] : undefined;
  }

  /**
   * The person a password sign-in binds to, once the password has matched.
   * The candidate came from this replica's snapshot, which can be a poll
   * behind the store its credential came from, so the replica first reads
   * the store, as a single sign-on does once its provider has proved the
   * identity, then reads the person again before their credential. While
   * the password checked is still the one stored, the sign-in binds to the
   * person as they are now, so a sign-out everywhere or a reset made on
   * another replica since the last poll does not leave the session dead at
   * the next one. A password replaced meanwhile keeps the older read, which
   * the session then refuses, as it does a person no longer active.
   */
  async function provedPerson(user: UserRecord, phc: string | undefined): Promise<Pick<UserRecord, 'id' | 'authEpoch'>> {
    await ctx.catchUp();
    const now = service.model().identity.users.get(user.id);
    if (phc === undefined || now === undefined || now.status !== 'active') return user;
    const stored = await ctx.readCredential(user.id);
    return stored?.password?.phc === phc ? now : user;
  }

  function sessionReply<const Extra extends Record<string, unknown>, Status extends 200 | 201 = 200>(c: Context, done: CompletedSignIn, extra: Extra, status?: Status) {
    c.header('Set-Cookie', done.issued.setCookie);
    if (done.knownDevice !== null) c.header('Set-Cookie', done.knownDevice, { append: true });
    return c.json({ object: 'session' as const, principal: principalSummary(done.issued.principal, service.model()), session: done.issued.view, csrfToken: done.issued.csrfToken, ...extra }, status ?? 200);
  }

  // ── Password ─────────────────────────────────────────────────────────────

  const passwordLogin = app.post('/v1/password/login', async (c) => {
    ctx.assertSecureTransport(c);
    const body = passwordLoginBody(request.body(c));
    const password = body.password;
    let email: string | null;
    try {
      email = normalizeEmail(body.email);
    } catch {
      email = null;
    }
    // Unknown and malformed addresses are throttled like real ones.
    const subject = email ?? `malformed:${String(body.email).slice(0, 256)}`;
    // A replica that has lost its pepper's binding refuses before the
    // throttle counts the attempt, so its refusals slow nobody elsewhere.
    await ctx.pepper.assertBound();
    const admission = await ctx.throttle.admit(c, subject, ROUTES.login);
    let ok: boolean;
    let candidate: Awaited<ReturnType<typeof loginCandidate>>;
    try {
      candidate = email === null ? undefined : await loginCandidate(email);
      ok = await ctx.hasher.verify(password, candidate?.credential.password?.phc ?? null, { lane: admission.lane });
    } finally {
      admission.release();
    }
    const user = candidate?.user;
    const permitted = ok && user !== undefined && user.status === 'active' && ctx.passwordSignInAllowed(user);
    if (!permitted || user === undefined || candidate === undefined) {
      await ctx.throttle.failed(c, subject, admission);
      if (user !== undefined) {
        await ctx.activity.failed(user.id).catch((error: unknown) => ctx.warn(`[tokedex] a failed password sign-in could not be noted for ${user.id}, so their next sign-in will not tell them of it: ${describeError(error)}`));
      }
      // The plane journals the refusal (coalesced) as it answers it.
      throw new AccessApiError('invalid_credentials', INVALID_SIGN_IN);
    }
    await ctx.throttle.succeeded(c, subject, admission);
    const phc = candidate.credential.password?.phc;
    let proved = await provedPerson(user, phc);
    if (phc !== undefined && ctx.hasher.needsRehash(phc)) {
      // Upgraded in place at the next sign-in: a new pepper or parameters.
      // While the password checked is still the one stored, the sign-in is
      // bound to the person as this commit reads them, which can be newer
      // still: the commit reads the store first.
      const upgraded = await ctx.hasher.hash(password);
      const current = await service.mutate({ kind: 'system' }, {
        action: 'user.password_set',
        resource: { type: 'user', id: user.id },
        changedFields: ['password'],
        reasonCode: 'rehash',
        prefetch: [credentialRef(user.id)],
        plan: (tx) => {
          const stored = tx.users.credential(user.id);
          if (stored?.password?.phc !== phc) return undefined;
          tx.users.setCredential({ ...stored, password: { phc: upgraded.phc, pepperVersion: upgraded.pepperVersion, setAt: tx.now } });
          return tx.users.user(user.id);
        },
      }, { auditActor: { kind: 'user', publicId: user.id, authMethod: 'none' }, skipIfUnchanged: true }).catch((error: unknown) => {
        ctx.warn(`[tokedex] a password hash could not be upgraded: ${describeError(error)}`);
        return undefined;
      });
      if (current !== undefined) proved = current;
    }
    const done = await completeSignIn(ctx, c, proved, 'password');
    return sessionReply(c, done, { failedSinceLastSignIn: done.failedSinceLastSignIn });
  });

  app.post('/v1/password/reauth', async (c) => {
    const session = request.session(c);
    if (session === undefined || session.principal.kind !== 'user') throw new AccessApiError('session_required', 'confirm with a password from your own session');
    ctx.assertSecureTransport(c);
    const body = request.body(c);
    onlyFields(body, ['password']);
    const password = secretField(body, 'password');
    const userId = session.principal.userId;
    const credential = await ctx.readCredential(userId);
    const user = ctx.user(userId);
    // A step-up is a sign-in, held to the rule password sign-in is: a session
    // that predates turning password sign-in off (or requiring SSO) cannot
    // step up by password either, nor can a person with no password. Their
    // profile says so (`stepUpByPassword`), so refusing before any hash, and
    // without counting an attempt, tells nobody anything new.
    if (user !== undefined && !ctx.passwordStepUp(user, credential)) throw new AccessApiError('sso_required', 'this account cannot confirm with a password; confirm it is you through your identity provider');
    await ctx.pepper.assertBound();
    // Bound to the person's own session, so it hashes in the known lane.
    const admission = await ctx.throttle.admit(c, userId, ROUTES.reauth, { known: true });
    const ok = await ctx.hasher.verify(password, credential?.password?.phc ?? null, { lane: admission.lane });
    if (!ok || user === undefined || credential?.password == null) {
      await ctx.throttle.failed(c, userId, admission);
      throw new AccessApiError('invalid_credentials', INVALID_SIGN_IN);
    }
    await ctx.throttle.succeeded(c, userId, admission);
    // Step-up rotates the session, so the cookie that proved it is not the one
    // that keeps it. The new one is bound to the epoch the old one was, so a
    // reset or a sign-out everywhere that ended it meanwhile refuses this.
    const issued = await ctx.sessions.issue(c, { kind: 'user', userId, authEpoch: boundAuthEpoch(session.principal) }, session.view.method);
    c.header('Set-Cookie', issued.setCookie);
    return c.json({ object: 'session', session: issued.view, csrfToken: issued.csrfToken, stepUpUntil: issued.view.stepUpUntil });
  });

  // ── Invites ──────────────────────────────────────────────────────────────

  async function verifiedPendingInvite(token: unknown): Promise<StoredInvite> {
    const invite = verifiedInvite(token, await ctx.readInvite(inviteIdOfToken(token)), env);
    // The invite is read from the store, and what it is judged on is too: a
    // snapshot that does not yet hold a workspace another replica just made
    // would refuse an invite into it as one into an archived workspace. Read
    // once the secret matched, so a stranger cannot make the replica read it.
    await ctx.catchUp();
    assertInviteUsable(invite, service.model().snapshot.workspaces, ctx.now());
    return invite;
  }

  function inviterName(invite: StoredInvite): string {
    if (invite.inviter.kind === 'user') return ctx.user(invite.inviter.userId)?.displayName ?? 'An administrator';
    return 'An administrator';
  }

  app.post('/v1/invites/inspect', async (c) => {
    const body = request.body(c);
    onlyFields(body, ['token']);
    const invite = await verifiedPendingInvite(body['token']);
    // Past its secret, an invite whose inviter can no longer grant it is gone.
    if (invite.inviter.kind !== 'master' && !inviterMayStillIssue(service.model(), invite, 'usr_pending' as UserId, ctx.now())) {
      throw new AccessApiError('invite_revoked', 'whoever sent this invite can no longer grant it');
    }
    const settings = ctx.settings();
    return c.json({
      object: 'invite',
      inviter: inviterName(invite),
      targetLabel: invite.targetLabel,
      email: invite.email,
      emailLocked: invite.email !== null,
      expiresAt: new Date(invite.expiresAt).toISOString(),
      methods: {
        password: invite.methods.password && settings.passwordLogin && !settings.ssoRequired,
        providers: invite.methods.providers.filter((id) => ctx.clients.has(id)).map((id) => ({ id, displayName: ctx.clients.get(id)!.provider.displayName })),
      },
    });
  });

  app.post('/v1/invites/accept', async (c) => {
    ctx.assertSecureTransport(c);
    const body = request.body(c);
    onlyFields(body, ['token', 'displayName', 'password', 'email']);
    const token = body['token'];
    const invite = await verifiedPendingInvite(token);
    const settings = ctx.settings();
    if (!invite.methods.password || !settings.passwordLogin || settings.ssoRequired) {
      throw new AccessApiError('sso_required', 'this invite is accepted through single sign-on');
    }
    const displayName = normalizeDisplayName(body['displayName']);
    // An email-bound invite is accepted as its address; otherwise the person
    // types one. Either way it is unverified: holding a link does not prove a
    // mailbox, so only an identity provider ever marks an address verified.
    let email: string;
    if (invite.email !== null) {
      if (body['email'] !== undefined && normalizeEmail(body['email']) !== invite.email) throw invalid('email', 'this invite is for another address');
      email = invite.email;
    } else {
      email = normalizeEmail(body['email']);
    }
    const password = assertPasswordAcceptable(body['password'], { minLength: settings.minPasswordLength, email, displayName });
    const hashed = await ctx.hasher.hash(password);
    const userId = `usr_${invite.id.slice('inv_'.length)}` as UserId;
    const accepted = await service.mutate({ kind: 'system' }, {
      action: 'invite.accept',
      resource: { type: 'invite', id: invite.id },
      changedFields: ['status'],
      prefetch: [inviteRef(invite.id)],
      plan: (tx) => {
        const current = tx.users.invite(invite.id);
        if (current === undefined) throw new AccessApiError('invalid_link', 'this link is not valid');
        // A second accept racing this one finds the invite used here, and one
        // racing an archive finds its workspace closed.
        assertInviteUsable(current, service.model().snapshot.workspaces, tx.now);
        if (!inviterMayStillIssue(service.model(), current, userId, tx.now)) throw new AccessApiError('invite_revoked', 'whoever sent this invite can no longer grant it');
        const user = tx.users.createUser({ id: userId, email, emailVerified: false, displayName, via: 'invite' });
        tx.users.setCredential({ userId: user.id, password: { phc: hashed.phc, pepperVersion: hashed.pepperVersion, setAt: tx.now }, reset: null });
        for (const intent of current.assignments) tx.users.putAssignment(user.id, intent, { source: 'invite' });
        tx.users.putInvite({ ...current, status: 'accepted', consumedAt: tx.now, consumedBy: user.id });
        return user;
      },
    }, { auditActor: { kind: 'user', publicId: userId, authMethod: 'none' } });
    const done = await completeSignIn(ctx, c, accepted, 'invite');
    return sessionReply(c, done, {}, 201);
  });

  // ── Reset links ──────────────────────────────────────────────────────────

  async function verifiedLiveReset(token: unknown): Promise<{ readonly user: UserRecord; readonly credential: StoredCredential }> {
    const userId = userIdOfResetToken(token);
    const credential = userId === undefined ? undefined : await ctx.readCredential(userId);
    const reset = verifiedReset(token, credential, env);
    const user = userId === undefined ? undefined : ctx.user(userId);
    // Past its secret: an ended epoch (a sign-out everywhere, a newer link) or its time.
    if (user === undefined || user.status !== 'active' || reset.authEpoch !== user.authEpoch || ctx.now() >= reset.expiresAt || credential === undefined) {
      throw new AccessApiError('link_expired', 'this reset link has expired; ask for a new one');
    }
    return { user, credential };
  }

  app.post('/v1/reset/inspect', async (c) => {
    const body = request.body(c);
    onlyFields(body, ['token']);
    const { user, credential } = await verifiedLiveReset(body['token']);
    return c.json({ object: 'password_reset', emailMasked: maskEmail(user.email), expiresAt: new Date(credential.reset!.expiresAt).toISOString() });
  });

  app.post('/v1/reset/complete', async (c) => {
    ctx.assertSecureTransport(c);
    const body = request.body(c);
    onlyFields(body, ['token', 'password']);
    const { user } = await verifiedLiveReset(body['token']);
    const settings = ctx.settings();
    if (settings.ssoRequired && !user.breakGlass) throw new AccessApiError('sso_required', 'single sign-on is required; this account signs in through the identity provider');
    if (!ctx.mayHoldPassword(user)) throw new AccessApiError('sso_required', 'this account signs in through its identity provider');
    const password = assertPasswordAcceptable(body['password'], { minLength: settings.minPasswordLength, email: user.email, displayName: user.displayName });
    const hashed = await ctx.hasher.hash(password);
    const token = body['token'];
    const authEpoch = await service.mutate({ kind: 'system' }, {
      action: 'user.password_set',
      resource: { type: 'user', id: user.id },
      changedFields: ['password', 'authEpoch'],
      prefetch: [credentialRef(user.id)],
      plan: (tx) => {
        const current = tx.users.credential(user.id);
        // Single use: the link that was verified must still be the stored one.
        const reset = verifiedReset(token, current, env);
        const live = tx.users.user(user.id);
        if (current === undefined || live === undefined || reset.authEpoch !== live.authEpoch || tx.now >= reset.expiresAt) throw new AccessApiError('link_expired', 'this reset link has expired; ask for a new one');
        tx.users.setCredential({ ...current, password: { phc: hashed.phc, pepperVersion: hashed.pepperVersion, setAt: tx.now }, reset: null });
        // Every other session, and any other link, ends with the old password.
        return tx.users.bumpAuthEpoch(user.id);
      },
    }, { auditActor: { kind: 'user', publicId: user.id, authMethod: 'none' } });
    const done = await completeSignIn(ctx, c, { id: user.id, authEpoch }, 'reset');
    return sessionReply(c, done, {});
  });

  // ── SSO ──────────────────────────────────────────────────────────────────

  function txCookieName(c: Context): string {
    return transactionCookieName(service.model().storeId, ctx.guards.secure(new URL(c.req.url)));
  }

  function txCookieFlags(c: Context): string {
    return `Path=${OIDC_TX_COOKIE_PATH}; HttpOnly; SameSite=Lax${ctx.guards.secure(new URL(c.req.url)) ? '; Secure' : ''}`;
  }

  app.post('/v1/oidc/:providerId/start', async (c) => {
    const providerId = c.req.param('providerId');
    const configured = ctx.providers.find((provider) => provider.id === providerId);
    if (configured === undefined) throw new AccessApiError('unknown_provider', 'no such identity provider');
    const client = ctx.clients.get(providerId);
    if (client === undefined) throw new AccessApiError('sso_unavailable', 'single sign-on is off until TOKEDEX_PUBLIC_URL is set');
    ctx.assertSecureTransport(c);
    const body = request.body(c);
    onlyFields(body, ['intent', 'returnTo', 'inviteToken']);
    const intent = body['intent'] as OidcIntent;
    const session = request.session(c);
    const now = ctx.now();
    let inviteId: string | null = null;
    if (intent === 'invite') {
      const invite = await verifiedPendingInvite(body['inviteToken']);
      if (!invite.methods.providers.includes(providerId)) throw new AccessApiError('invalid_link', 'this invite is not accepted through this provider');
      inviteId = invite.id;
    } else if (body['inviteToken'] !== undefined) {
      throw invalid('inviteToken', 'inviteToken belongs to the invite intent');
    }
    if (intent === 'bootstrap' && ctx.accountsExist()) throw new AccessApiError('accounts_exist', 'the first account already exists');
    const userId = session?.principal.kind === 'user' ? session.principal.userId : null;
    const state = generateRandomState();
    const nonce = generateRandomNonce();
    const codeVerifier = generateRandomCodeVerifier();
    const authorizeUrl = await client.authorizeUrl({ state, nonce, codeChallenge: await calculatePKCECodeChallenge(codeVerifier), fresh: intent === 'reauth' || intent === 'test' });
    const txId = await ctx.transactions.begin({
      providerId,
      state,
      nonce,
      codeVerifier,
      intent,
      userId,
      sessionId: intent === 'login' || intent === 'invite' ? null : session?.sessionId ?? null,
      inviteId,
      returnTo: safeReturnTo(body['returnTo'] ?? (intent === 'link' || intent === 'reauth' ? '/account/' : '/')),
      startedAt: now,
    }, now);
    const sealed = sealTransactionCookie(ctx.txKey, service.model().storeId, { txId, providerId, exp: now + OIDC_TX_TTL_MS });
    c.header('Set-Cookie', `${txCookieName(c)}=${sealed}; ${txCookieFlags(c)}; Max-Age=${OIDC_TX_TTL_MS / 1000}`);
    return c.json({ object: 'oidc_start', authorizeUrl });
  });

  app.get('/v1/oidc/:providerId/callback', async (c) => {
    const providerId = c.req.param('providerId');
    const cookies = [`${txCookieName(c)}=; ${txCookieFlags(c)}; Max-Age=0`];
    const hop = (target: string): Response => {
      const response = c.body(hopPage(target), 200, HOP_PAGE_HEADERS);
      for (const cookie of cookies) response.headers.append('Set-Cookie', cookie);
      return response;
    };
    // A failure lands on `/`, but a step-up's, once its round trip is
    // consumed, lands back on the page the step-up was asked from.
    let returnTo: string | undefined;
    const fail = (code: SignInErrorCode, detail?: string, actor?: CoordinatorActor): Response => {
      if (detail !== undefined) ctx.warn(`[tokedex] an SSO sign-in through ${providerId} failed: ${detail}`);
      ctx.denied(ROUTES.oidcCallback, code, actor);
      return hop(errorTarget(code, returnTo));
    };
    const client = ctx.clients.get(providerId);
    const now = ctx.now();
    const raw = readCookie(c.req.header('cookie'), txCookieName(c))[0];
    const sealed = raw === undefined ? undefined : openTransactionCookie(ctx.txKey, service.model().storeId, raw, now);
    if (client === undefined || sealed === undefined || sealed.providerId !== providerId) return fail('sso_failed');
    // Single use: a replayed callback finds nothing to consume.
    const transaction = await ctx.transactions.consume(sealed.txId, now);
    if (transaction === undefined || transaction.providerId !== providerId) return fail('sso_failed');
    if (transaction.intent === 'reauth') returnTo = transaction.returnTo;
    let exchanged;
    try {
      exchanged = await client.exchange(new URL(c.req.url), transaction);
    } catch (error) {
      if (error instanceof OidcCallbackError) return fail('sso_failed', error.message);
      if (error instanceof AccessApiError && error.code === 'sso_unavailable') return fail('sso_failed', error.message);
      throw error;
    }
    const view = normalizeClaims(client.provider, exchanged.idToken);
    let outcome;
    try {
      outcome = await provision({ ctx, c, provider: client.provider, view, transaction });
    } catch (error) {
      // A refusal no flow anticipated (a rule the commit enforced, a store
      // that could not be written) still lands the browser on the hop page
      // with an error the sign-in card can show, never on a JSON 500.
      if (error instanceof AccessApiError) return fail('sso_failed', `${error.code}: ${error.message}`);
      throw error;
    }
    // A refusal of an identity whose address was set aside names why, since
    // its code (a domain refusal, or no account) cannot.
    if (outcome.kind === 'refused') return fail(outcome.code, outcome.detail ?? view.emailProblem ?? undefined, outcome.actor);
    if (outcome.kind === 'signed_in') cookies.push(outcome.setCookie);
    return hop(outcome.target);
  });

  return { passwordLogin: { route: passwordLogin, parseBody: passwordLoginBody } };
}
