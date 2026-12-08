// Approving a pending catalogue review from the recovery listener: an Owner signs in with the dashboard's own
// sign-in, sees the review and approves exactly it. Nothing else of the control plane is served while the
// gateway is stopped. The sign-in answers loopback Host names only (a port-forward, or the machine running the
// gateway), whatever TOKEDEX_PUBLIC_URL says; the normal server is not relaxed.
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { Hono, type Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { GatewayError, type EnvSource } from '@tokedex/engine';
import { createAccessControlPlane, type AccessControlPlane, type AccessControlPlaneOptions } from '../access/control-plane.js';
import { csrfTokenPresented, refuseUnlessGuardAdmits } from '../access/control-gate.js';
import { AccessApiError } from '../access/contract/errors.js';
import { principalAllows, type RouteGuard } from '../access/contract/routes.js';
import type { ControlPrincipal } from '../access/contract/principals.js';
import type { ResolvedSession } from '../access/identity/sessions.js';
import { coordinatorActorFor } from '../access/coordinator-actor.js';
import { accessErrorReply } from '../access/http-errors.js';
import { misdirectedPage } from '../access/identity/http-guards.js';
import { bootAccessAuthority, startAccessRuntime } from '../access/runtime.js';
import { readBoundedBody } from '../bounded-body.js';
import { applyApprovedCatalogueReview } from '../compiled/admin-command.js';
import { CATALOGUE_ACKNOWLEDGE_ENV, CatalogueApprovalMismatch, recoverySignInEnabled, type CatalogueOutOfSync, type PendingCatalogueReview } from '../config/split-store.js';
import { startCatalogueRecoveryServer, type CatalogueRecoveryListener } from './catalogue-recovery.js';
import { StoreGenerationConflictError } from '../config/store-document.js';
import { AuditDisabledError, type MutationCoordinator } from '../control-plane/mutation-coordinator.js';
import { AUTH_DENIED_REASON_CODES, type AuthDeniedReasonCode } from '../access/contract/audit.js';
import { ROUTE_TEMPLATES } from '../access/route-table.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { suppliedMasterKey } from '../control-plane/master-key-provisioning.js';
import { accessStoresOf, type Backends } from './backends.js';

/**
 * How a person reaches the recovery listener's sign-in, as the stop message prints it. In Kubernetes the stopped pod
 * is outside its Service, so the way in is a port-forward to this exact pod.
 */
export function recoverySignInSteps(port: number, env: EnvSource): readonly string[] {
  if (env['KUBERNETES_SERVICE_HOST'] === undefined) {
    return [
      'Or approve it in a browser, signed in as an Owner (the dashboard\'s own sign-in):',
      `  open http://localhost:${port}/ on the machine running the gateway; from another machine, forward the port first:`,
      `  ssh -L ${port}:localhost:${port} <the gateway's host>`,
    ];
  }
  // The chart sets POD_NAMESPACE from the pod's own metadata; without it, the command uses the current namespace.
  const namespace = env['POD_NAMESPACE']?.trim();
  const pod = env['HOSTNAME']?.trim() || hostname();
  return [
    'Or approve it in a browser, signed in as an Owner (the dashboard\'s own sign-in):',
    `  kubectl port-forward${namespace === undefined || namespace === '' ? '' : ` -n ${namespace}`} pod/${pod} ${port}:${port}`,
    `  then open http://localhost:${port}/`,
  ];
}

/** An Owner, from a signed-in session; approving also needs a recent sign-in. */
const VIEW: RouteGuard = { permission: 'identity.manage', resource: 'install', sessionOnly: true };
const APPROVE: RouteGuard = { ...VIEW, stepUp: 'always' };
/** The sign-in routes recovery serves: no single sign-on, invites or password resets while the gateway is stopped. */
const AUTH_ROUTES = new Set(['GET /auth/v1/config', 'GET /auth/v1/session', 'POST /auth/v1/session', 'POST /auth/v1/logout',
  'POST /auth/v1/password/login', 'POST /auth/v1/password/reauth']);
const APPROVE_MAX_BODY_BYTES = 1024;
/** The bind the guards are composed for: loopback Host names are admitted, for a port-forward. */
const RECOVERY_GUARD_BIND = '127.0.0.1';
/** The paths this listener's sign-in serves; anything else falls through to the recovery listener's own 503. */
const SIGN_IN_PATHS = ['/', '/auth/*', '/recovery/*'] as const;

/**
 * The environment the sign-in is composed under: without TOKEDEX_PUBLIC_URL, so the guards answer loopback Host names
 * only and the session cookie is a plain one a browser keeps on http://localhost. An https public URL would make it a
 * Secure __Host- cookie, which Safari drops on http://localhost (and Firefox and Safari on 127.0.0.1).
 */
function loopbackSignInEnv(env: EnvSource): EnvSource {
  return Object.fromEntries(Object.entries(env).filter(([name]) => name !== 'TOKEDEX_PUBLIC_URL'));
}

export interface CatalogueApprovalOptions {
  readonly backends: Pick<Backends, 'configStore' | 'openAccess' | 'openAccessForReview' | 'contract'>;
  readonly env: EnvSource;
  readonly masterKeyVerifier: string;
  /** The review startup stopped on, with the reasons it gave. */
  readonly pending: PendingCatalogueReview & { readonly reasons: readonly string[] };
  readonly coordinator: MutationCoordinator;
  readonly now?: () => number;
  readonly warn?: (message: string) => void;
  /** Test seams of the sign-in composition. */
  readonly plane?: Pick<AccessControlPlaneOptions, 'peer' | 'identity' | 'alerts'>;
}

export interface CatalogueApproval {
  readonly app: Hono;
  /** The sign-in composed for this listener: its sessions are the dashboard's own. */
  readonly plane: AccessControlPlane;
  /** Settles once startup should run again: the review was approved, or the store moved under it. */
  readonly restart: Promise<'approved' | 'stale'>;
  close(): Promise<void>;
}

export async function createCatalogueApproval(options: CatalogueApprovalOptions): Promise<CatalogueApproval> {
  const clock = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const { backends, env, pending, coordinator } = options;
  const boot = await bootAccessAuthority(await accessStoresOf(backends), clock(), { env, warn });
  let runtime;
  try {
    runtime = await startAccessRuntime(boot, { env, coordinator, shared: backends.contract.configShared === true,
      pollIntervalMs: backends.contract.configPollIntervalMs ?? 0, now: clock, warn });
  } catch (error) {
    await boot.limits.close();
    throw error;
  }
  const accessRuntime = runtime;
  let plane;
  try {
    // The dashboard's own sign-in, composed for this listener alone.
    // Loopback-only is this listener's design, so the guards' notice that TOKEDEX_PUBLIC_URL is unset does not apply.
    const planeWarn = (message: string) => { if (!message.startsWith('[tokedex] TOKEDEX_PUBLIC_URL is unset')) warn(message); };
    plane = await createAccessControlPlane(accessRuntime, { masterKeyVerifier: options.masterKeyVerifier, env: loopbackSignInEnv(env), bindHost: RECOVERY_GUARD_BIND,
      catalogue: () => undefined, coordinator, now: clock, warn: planeWarn, ...options.plane });
  } catch (error) {
    await accessRuntime.close();
    throw error;
  }
  const { guards, sessions, auth, identity } = plane;
  // The approval reads key scopes from the store this process holds open: a read-only copy taken beside it could see
  // the open store's own writes mid-copy and judge the scopes unavailable.
  const opened = await accessStoresOf(backends);
  const approving = { ...backends, openAccessForReview: async () => ({ store: opened.store, close: async () => {} }) };

  let settle: (outcome: 'approved' | 'stale') => void = () => {};
  const restart = new Promise<'approved' | 'stale'>((resolve) => { settle = resolve; });
  let applying = false;
  let settled = false;
  // Let the reply reach the browser before the listener closes.
  const restartSoon = (outcome: 'approved' | 'stale') => { settled = true; setTimeout(() => settle(outcome), 200).unref?.(); };

  // Who each request turned out to be, so a refusal after that is journaled as theirs.
  const seen = new WeakMap<Request, ControlPrincipal>();
  async function owner(c: Context, guard: RouteGuard): Promise<ResolvedSession> {
    let session = await sessions.resolve(c);
    if (session === undefined) throw new GatewayError('Unauthorized', 'sign in as an Owner to review the catalogue upgrade');
    // Before a write, judged on what the store holds: a role or a sign-in another replica ended no longer approves.
    // Only once the caller is known, so a stranger cannot make this replica poll.
    if (c.req.method !== 'GET' && accessRuntime.replication !== undefined) {
      await accessRuntime.replication.catchUp();
      session = await sessions.resolve(c, accessRuntime.service.model(), { fresh: true });
      if (session === undefined) throw new GatewayError('Unauthorized', 'sign in as an Owner to review the catalogue upgrade');
    }
    const { principal } = session;
    seen.set(c.req.raw, principal);
    if (c.req.method !== 'GET' && (!guards.sameOrigin(c) || !csrfTokenPresented(c, principal))) {
      throw new AccessApiError('csrf_failed', 'this request needs this gateway\'s own Origin and the session\'s X-TOKEDEX-CSRF header');
    }
    refuseUnlessGuardAdmits(guard, principal, false, clock(), 'approve from a signed-in session');
    if (!principalAllows(principal, 'identity.manage', {}) || !principalAllows(principal, 'catalogue.manage', {})) {
      throw new AccessApiError('permission_denied', 'only an Owner approves a catalogue upgrade', { permission: 'identity.manage' });
    }
    return session;
  }
  const refuse = (c: Context, error: unknown) => {
    if (error instanceof AuditDisabledError) error = new AccessApiError('audit_disabled', 'auditing is off, so this gateway approves nothing');
    // A refusal of who asked, journaled as the normal server journals its own.
    const code = error instanceof AccessApiError ? error.code : undefined;
    if (code !== undefined && (AUTH_DENIED_REASON_CODES as readonly string[]).includes(code) && ROUTE_TEMPLATES.has(c.req.path)) {
      const principal = seen.get(c.req.raw);
      identity.denied(c.req.path, code as AuthDeniedReasonCode, principal === undefined ? undefined : coordinatorActorFor(principal), 'control');
    }
    const { status, body } = accessErrorReply(error, warn, clock);
    return c.json(body, status as ContentfulStatusCode, { 'cache-control': 'no-store' });
  };

  const app = new Hono();
  for (const path of SIGN_IN_PATHS) {
    app.use(path, async (c, next) => {
      if (!guards.hostAllowed(new URL(c.req.url))) {
        if (ROUTE_TEMPLATES.has(c.req.path)) identity.denied(c.req.path, 'misdirected_request', undefined, 'control');
        return misdirectedPage(PAGE_HEADERS);
      }
      await next();
      return undefined;
    });
  }
  app.use('/auth/*', async (c, next) => {
    if (!AUTH_ROUTES.has(`${c.req.method} ${c.req.path}`)) return refuse(c, new AccessApiError('not_found', 'not served while the gateway is stopped for a catalogue review'));
    await next();
    return undefined;
  });
  app.use('/auth/*', auth.gate);
  app.route('/auth', auth.app);
  app.get('/', () => new Response(PAGE, { headers: PAGE_HEADERS }));
  app.get('/recovery/v1/review', async (c) => {
    try {
      await owner(c, VIEW);
      return c.json({ reviewDigest: pending.reviewDigest, changes: pending.changes, reasons: pending.reasons }, 200, { 'cache-control': 'no-store' });
    } catch (error) { return refuse(c, error); }
  });
  app.post('/recovery/v1/approve', async (c) => {
    try {
      const session = await owner(c, APPROVE);
      const { principal } = session;
      if (!/^application\/json(?:\s*;|$)/iu.test(c.req.header('content-type') ?? '')) {
        throw new AccessApiError('validation_failed', 'approve accepts application/json only', { param: 'content-type' });
      }
      const bytes = await readBoundedBody(c.req.raw, APPROVE_MAX_BODY_BYTES);
      if (bytes === undefined) throw new AccessApiError('payload_too_large', `an approval is at most ${APPROVE_MAX_BODY_BYTES} bytes`, { param: 'body' });
      let digest: unknown;
      try { digest = (JSON.parse(new TextDecoder().decode(bytes)) as { reviewDigest?: unknown } | null)?.reviewDigest; } catch { digest = undefined; }
      if (typeof digest !== 'string') throw new AccessApiError('validation_failed', 'the body must be {"reviewDigest": "<the review digest shown>"}', { param: 'reviewDigest' });
      // The person approves the review they saw; one the gateway did not stop on approves nothing.
      if (digest !== pending.reviewDigest) throw new AccessApiError('plan_stale', 'this is not the review the gateway stopped on; reload the page');
      if (applying || settled) throw new AccessApiError('write_conflict', 'this review is already being applied');
      applying = true;
      try {
        await applyApprovedCatalogueReview(approving, coordinator, digest, coordinatorActorFor(principal));
      } catch (error) {
        applying = false;
        // The store moved since startup reviewed it (another replica applied it, or key scopes changed): nothing was
        // written, and startup reviews it again.
        if (isStale(error)) {
          restartSoon('stale');
          throw new AccessApiError('plan_stale', 'the store changed since this review; the gateway restarts and reviews it again');
        }
        throw error;
      }
      const actor = coordinatorActorFor(principal);
      // The person's user id; for the master key, its fingerprint as the journal records it, never the verifier.
      const approvedBy = actor.publicId ?? (actor.principal === undefined ? actor.kind : coordinator.fingerprint(actor.principal));
      warn(JSON.stringify({ event: 'catalogue_approved', reviewDigest: digest, approvedBy, approvedAs: actor.kind }));
      // The session ends with the approval: its cookie is for localhost, so it would sign in to whatever serves
      // localhost next.
      try {
        await sessions.revoke(session.parentId, session.sessionId);
        await identity.sessionRevoked(principal, session.sessionId, 'self');
      } catch (failure) {
        warn(`[tokedex] the recovery session was not ended (${failure instanceof Error ? failure.message : String(failure)}); sign out of it in the gateway's dashboard.`);
      }
      restartSoon('approved');
      return c.json({ approved: true, restarting: true }, 200, { 'cache-control': 'no-store', 'set-cookie': sessions.clearCookie(c) });
    } catch (error) { return refuse(c, error); }
  });
  return { app, plane, restart, async close() {
    // Reports accepted while stopped are acted on before the store closes, and none is left to retry on a timer.
    await plane.leakReport.settled().catch(() => undefined);
    await accessRuntime.close();
  } };
}

/** A lost publication, changed key scopes (a lost publication too), or a review whose digest the store no longer gives. */
function isStale(error: unknown): boolean {
  return error instanceof StoreGenerationConflictError || error instanceof CatalogueApprovalMismatch;
}

// One self-contained page: the sign-in form, the review and the button. Text is set with textContent only.
const SCRIPT = `
const $ = (id) => document.getElementById(id);
let csrf = '';
let master = false;
const show = (id) => { for (const s of ['signin', 'review', 'done']) $(s).hidden = s !== id; };
const say = (text) => { $('message').textContent = text; };
async function call(path, method, body) {
  const headers = { 'content-type': 'application/json' };
  if (csrf) headers['x-tokedex-csrf'] = csrf;
  const response = await fetch(path, { method, headers, credentials: 'same-origin', ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const data = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, data };
}
async function load() {
  // A session this browser already holds (the dashboard's, or one from before a reload) brings its CSRF token and kind.
  const current = await call('/auth/v1/session', 'GET');
  csrf = current.ok ? current.data.csrfToken || '' : '';
  master = current.ok && current.data.principal && current.data.principal.kind === 'master';
  const r = await call('/recovery/v1/review', 'GET');
  if (!r.ok) {
    show('signin');
    if (r.status === 403) say('Only an Owner can approve a catalogue upgrade. Sign out, then sign in as an Owner.');
    $('signout').hidden = !current.ok;
    const config = await call('/auth/v1/config', 'GET');
    $('sso').hidden = !(config.ok && config.data.ssoRequired);
    return;
  }
  $('digest').textContent = r.data.reviewDigest;
  const list = $('changes'); list.replaceChildren();
  for (const line of [...r.data.changes, ...r.data.reasons]) { const li = document.createElement('li'); li.textContent = line; list.append(li); }
  say(''); show('review');
}
async function signIn(event) {
  event.preventDefault();
  const key = $('key').value;
  const r = key ? await call('/auth/v1/session', 'POST', { credential: key })
    : await call('/auth/v1/password/login', 'POST', { email: $('email').value, password: $('password').value });
  if (!r.ok) { say((r.data.error && r.data.error.message) || 'Sign-in failed.'); return; }
  csrf = r.data.csrfToken || ''; master = Boolean(key);
  $('password').value = ''; $('key').value = '';
  await load();
}
async function signOut() {
  await call('/auth/v1/logout', 'POST');
  csrf = ''; master = false; say('');
  await load();
}
async function approve() {
  $('approve').disabled = true;
  try { await approveOnce(); } finally { $('approve').disabled = false; }
}
async function approveOnce() {
  let r = await call('/recovery/v1/approve', 'POST', { reviewDigest: $('digest').textContent });
  if (!r.ok && r.data.error && r.data.error.code === 'reauthentication_required') {
    $('confirm-label').textContent = master ? 'Enter the master key again to confirm.' : 'Enter your password again to confirm.';
    $('confirm').hidden = false;
    const secret = $('secret').value;
    if (!secret) { $('secret').focus(); return; }
    $('secret').value = '';
    const again = master ? await call('/auth/v1/session', 'POST', { credential: secret }) : await call('/auth/v1/password/reauth', 'POST', { password: secret });
    if (!again.ok) { say((again.data.error && again.data.error.message) || 'Confirmation failed.'); return; }
    csrf = again.data.csrfToken || csrf;
    $('confirm').hidden = true;
    r = await call('/recovery/v1/approve', 'POST', { reviewDigest: $('digest').textContent });
  }
  if (r.ok) { show('done'); say(''); return; }
  say((r.data.error && r.data.error.message) || 'Approval failed.');
}
$('form').addEventListener('submit', signIn);
$('approve').addEventListener('click', approve);
for (const id of ['signout', 'signout-review']) $(id).addEventListener('click', signOut);
load();
`;
const STYLE = 'body{font:15px/1.5 system-ui,sans-serif;max-width:46rem;margin:3rem auto;padding:0 1rem}code{word-break:break-all}label{display:block;margin:.5rem 0}input{width:100%;padding:.4rem}button{margin-top:1rem;padding:.5rem 1rem}#message{color:#b00020}';
const sha = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Catalogue review</title><style>${STYLE}</style></head><body>
<h1>The gateway is stopped for a catalogue review</h1>
<p id="message" role="alert"></p>
<section id="signin" hidden><p>Sign in as an Owner to see the review.</p>
<p id="sso" hidden>Single sign-on is not available while the gateway is stopped. Sign in with the master key, or an Owner's break-glass password.</p>
<button id="signout" type="button" hidden>Sign out</button><form id="form">
<label>Email <input id="email" type="email" autocomplete="username"></label>
<label>Password <input id="password" type="password" autocomplete="current-password"></label>
<label>Or the master key <input id="key" type="password" autocomplete="off"></label>
<button type="submit">Sign in</button></form></section>
<section id="review" hidden><h2>What changes</h2><ul id="changes"></ul><p>Review digest: <code id="digest"></code></p>
<p>Approving adopts exactly this review, as <code>catalogue apply --acknowledge</code> would, saves the replaced catalogue as a backup, and starts the gateway.</p>
<p id="confirm" hidden><label><span id="confirm-label"></span> <input id="secret" type="password" autocomplete="current-password"></label></p>
<button id="approve" type="button">Approve and start</button> <button id="signout-review" type="button">Sign out</button></section>
<section id="done" hidden><p>Approved. The gateway is starting with the new catalogue; this page stops answering.</p></section>
<script>${SCRIPT}</script></body></html>`;
const PAGE_HEADERS: Readonly<Record<string, string>> = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'content-security-policy': `default-src 'none'; script-src ${sha(SCRIPT)}; style-src ${sha(STYLE)}; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

/**
 * The master key recovery accepts: the one this deployment sets, as startup adopts it, so a key it replaced signs in
 * to nothing; the stored one when none is set.
 */
export function recoveryMasterKeyVerifier(env: EnvSource, stored: string): string {
  const supplied = suppliedMasterKey(env);
  return supplied === undefined ? stored : computeMasterKeyVerifier(supplied, env);
}

/** The stop message with the way into the recovery sign-in, placed before its details. */
export function withRecoverySignIn(message: string, port: number, env: EnvSource): string {
  const steps = recoverySignInSteps(port, env).join('\n');
  const at = message.lastIndexOf('\nDetails\n');
  return at < 0 ? `${message}\n\n${steps}` : `${message.slice(0, at)}\n${steps}\n${message.slice(at)}`;
}

/**
 * Serve a catalogue refusal on the recovery listener. A pending review, with sign-in on, also gets an Owner's
 * approval; `restart` then settles when startup should run again. Sign-in that cannot be composed (an access store
 * that cannot be read, a missing pepper) leaves the listener health-only and says why.
 */
export async function serveCatalogueRecovery(options: {
  readonly port: number;
  readonly error: CatalogueOutOfSync;
  readonly masterKeyVerifier: string;
  readonly backends: Backends;
  readonly env: EnvSource;
  readonly host?: string;
  readonly openCoordinator: () => MutationCoordinator;
  readonly warn: (message: string) => void;
}): Promise<{ readonly listener: CatalogueRecoveryListener; readonly restart?: Promise<'approved' | 'stale'> }> {
  const { error, backends, env } = options;
  let approval: CatalogueApproval | undefined;
  // Sign-in must not migrate the access store: declining the upgrade has to leave it readable by the earlier release.
  const unavailable = error.pending === undefined || !recoverySignInEnabled(env) ? undefined : await backends.accessMigrationPending();
  if (unavailable !== undefined) {
    options.warn(`[tokedex] the recovery sign-in is off: ${unavailable}, and signing in would migrate it before the upgrade is approved. Approve with ${CATALOGUE_ACKNOWLEDGE_ENV} or catalogue apply instead.`);
  } else if (error.pending !== undefined && recoverySignInEnabled(env)) {
    const coordinator = options.openCoordinator();
    try {
      const created = await createCatalogueApproval({ backends, env, masterKeyVerifier: recoveryMasterKeyVerifier(env, options.masterKeyVerifier),
        pending: { ...error.pending, reasons: error.reasons }, coordinator, warn: options.warn });
      approval = { ...created, close: async () => { try { await created.close(); } finally { await coordinator.close(); } } };
    } catch (failure) {
      await coordinator.close();
      options.warn(`[tokedex] the recovery sign-in is unavailable (${failure instanceof Error ? failure.message : String(failure)}); approve with ${CATALOGUE_ACKNOWLEDGE_ENV} or catalogue apply instead.`);
    }
  }
  const listener = await startCatalogueRecoveryServer(options.port, error.recovery, () => backends.close(), {
    ...(options.host === undefined ? {} : { host: options.host }),
    ...(error.pending === undefined ? {} : { pending: error.pending }),
    ...(approval === undefined ? {} : { approval }),
  });
  return { listener, ...(approval === undefined ? {} : { restart: approval.restart }) };
}
