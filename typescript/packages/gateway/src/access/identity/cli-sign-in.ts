// Browser sign-in for the CLI: a device authorization in the shape of RFC 8628.
//
// The CLI starts a request with a secret only it knows, the person approves
// it in the dashboard from their own signed-in session, and the CLI redeems
// the approval for a personal access token:
//
//   - start and redeem are public. They take no ambient credential, cookie or
//     Origin, and a redemption proves possession of the start's secret, which
//     the store holds only as a digest. The user code is public: it names the
//     request, and anyone holding it can only ask the person to approve.
//   - lookup and approve are the person's own session (`cookie` rows), the
//     approval with "Confirm it's you". Approval binds the request to that
//     session until the confirmation's ten minutes run out or the session ends.
//   - the token is minted at redemption, never at approval, through the same
//     path as the Access tokens drawer, with the bound session as the actor.
//     No secret exists until the holder of the proof asks for it, nothing in
//     plain text is stored, and an approval nobody redeems leaves no token.
//
// The token is a personal access token, so every rule for those holds: it
// acts with what its owner may do at each use, ends with their sessions, and
// counts against their cap.

import { createHash, randomBytes, randomInt } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { constantTimeEquals } from '../../auth/credential-verifier.js';
import { readBoundedBody } from '../../bounded-body.js';
import {
  AccessApiError,
  PERSONAL_TOKEN_MINT_GUARD,
  PRINCIPAL_CAPS,
  STEP_UP_WINDOW_MS,
  countHolderKeys,
  isDisplayName,
  isRecord,
  iso,
  principalAllows,
  withoutSessionOnly,
  type ControlPrincipal,
  type GrantStatement,
} from '../contract/index.js';
import { refuseUnlessGuardAdmits } from '../control-gate.js';
import { userGrants } from '../principal-grants.js';
import { bindRequestAuthority } from '../service.js';
import type { AccessModel } from '../snapshot-builder.js';
import type { AuthLimiter } from './auth-limiter.js';
import type { IdentityContext } from './context.js';
import type { ResolvedSession } from './sessions.js';

const NAMESPACE = 'cli_sign_in';
const KIND = 'request';
/** How long a request waits for approval: long enough to sign in and confirm it's you. */
export const CLI_SIGN_IN_PENDING_MS = 10 * 60_000;
/** How often the CLI asks; inside the auth limiter's ten a minute per address. */
export const CLI_SIGN_IN_INTERVAL_SECONDS = 7;
/** RFC 8628's user-code alphabet: no vowels, so no code spells a word. */
const CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ';
const CODE_LENGTH = 8;
const codePattern = new RegExp(`^[${CODE_ALPHABET}]{${CODE_LENGTH}}$`, 'u');
const secretPattern = /^[A-Za-z0-9_-]{43}$/u;
const NAME_MAX = 64;
/** The lifetimes a CLI may ask for; a personal access token lives at most 90 days. */
export const CLI_SIGN_IN_LIFETIMES = { '1d': 1, '7d': 7, '30d': 30, '90d': 90 } as const;
export type CliSignInLifetime = keyof typeof CLI_SIGN_IN_LIFETIMES;
const DAY_MS = 86_400_000;
const START_FIELDS = ['secret', 'name', 'expiresIn'];
const REDEEM_FIELDS = ['userCode', 'secret'];
const MAX_PUBLIC_BODY_BYTES = 1024;

const digest = (secret: string) => createHash('sha256').update(`cli-sign-in/v1|${secret}`).digest('hex');
const absent = () => new AccessApiError('invalid_credentials', 'this sign-in request is absent, expired or already used; run the sign-in again');

/** `WDJB-MJHT`, however it was typed: case and the dash are the person's to get wrong. */
export function normalizeUserCode(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > 16) return undefined;
  const code = raw.replace(/[\s-]/gu, '').toUpperCase();
  return codePattern.test(code) ? code : undefined;
}

/** The code as the CLI prints it and the page shows it. */
export function displayUserCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export function newUserCode(): string {
  let code = '';
  for (let index = 0; index < CODE_LENGTH; index += 1) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}

interface PendingBody {
  readonly verifier: string;
  readonly state: 'pending' | 'approved' | 'denied' | 'redeemed';
  readonly name: string;
  readonly lifetimeDays: number;
  readonly startedAt: number;
  readonly startedFrom: string | null;
}

interface ApprovedBody extends PendingBody {
  readonly state: 'approved' | 'redeemed';
  readonly sessionId: string;
  readonly userId: string;
  readonly authenticatedAt: number;
  readonly deadline: number;
}

function parseBody(raw: Readonly<Record<string, unknown>>): PendingBody | undefined {
  const { verifier, state, name, lifetimeDays, startedAt, startedFrom } = raw;
  if (typeof verifier !== 'string' || typeof name !== 'string' || typeof lifetimeDays !== 'number' || typeof startedAt !== 'number') return undefined;
  if (state !== 'pending' && state !== 'approved' && state !== 'denied' && state !== 'redeemed') return undefined;
  if (startedFrom !== null && typeof startedFrom !== 'string') return undefined;
  return { verifier, state, name, lifetimeDays, startedAt, startedFrom };
}

function approvedBody(body: PendingBody, raw: Readonly<Record<string, unknown>>): ApprovedBody | undefined {
  const { sessionId, userId, authenticatedAt, deadline } = raw;
  if (body.state !== 'approved' && body.state !== 'redeemed') return undefined;
  if (typeof sessionId !== 'string' || typeof userId !== 'string' || typeof authenticatedAt !== 'number' || typeof deadline !== 'number') return undefined;
  return { ...body, state: body.state, sessionId, userId, authenticatedAt, deadline };
}

/** What a minted token is: its id, its one secret and when it ends. */
export interface MintedPersonalToken {
  readonly keyId: string;
  readonly token: string;
  readonly expiresAt: string | null;
}

export interface CliSignInOptions {
  /** Mints a personal access token as `principal`, as the Access tokens drawer does. */
  readonly mint: (principal: ControlPrincipal, draft: { readonly name: string; readonly description: string; readonly grants: readonly GrantStatement[]; readonly expiresAt: number }) => Promise<MintedPersonalToken>;
  /** The client's network as the session list shows it (a /24 or /48), never the address. */
  readonly clientNetwork: (c: Context) => string | null;
}

export function createCliSignIn(identity: IdentityContext, limiter: AuthLimiter, options: CliSignInOptions) {
  const { service, sessions, now } = identity;
  const store = service.store.ephemeral;

  async function read(code: string) {
    const record = await store.get(NAMESPACE, KIND, code, iso(now()));
    const body = record === undefined ? undefined : parseBody(record.body);
    return record === undefined || body === undefined ? undefined : { record, body };
  }

  /**
   * What the token would carry for this person now: everything they hold,
   * less what no key may hold. Refused when it cannot be one token, or when
   * they are at their cap, so the page says so before anyone approves.
   */
  function grantsFor(principal: Extract<ControlPrincipal, { kind: 'user' }>, model: AccessModel): readonly GrantStatement[] {
    const user = model.identity.users.get(principal.userId);
    if (user === undefined || user.status !== 'active') throw new AccessApiError('permission_denied', 'no active account backs this session');
    const grants = withoutSessionOnly(userGrants(user, model, now()));
    if (grants.length === 0) throw new AccessApiError('permission_denied', 'you hold nothing an access token can carry; ask an administrator for a role');
    const held = countHolderKeys(model.records.values(), { keyId: '', type: 'management', owner: { kind: 'personal', userId: principal.userId, workspaceId: null } }, now());
    if (held >= PRINCIPAL_CAPS.personalTokensPerUser) {
      throw new AccessApiError('permission_denied', `you hold ${PRINCIPAL_CAPS.personalTokensPerUser} access tokens, the most a person may; revoke one under Account → Access tokens first`);
    }
    return grants;
  }

  /** The person's own session, held to the mint's guard: a person, interactive, confirmed recently. */
  function assertMayMint(principal: ControlPrincipal): asserts principal is Extract<ControlPrincipal, { kind: 'user' }> {
    refuseUnlessGuardAdmits(PERSONAL_TOKEN_MINT_GUARD, principal, false, now(), 'sign the CLI in from your own dashboard session');
    if (principal.kind !== 'user' || !principalAllows(principal, 'management_keys.manage', { userId: principal.userId })) {
      throw new AccessApiError('permission_denied', 'your role does not let you hold access tokens');
    }
  }

  function requestView(code: string, body: PendingBody, expiresAt: string, c: Context, principal: Extract<ControlPrincipal, { kind: 'user' }>) {
    const network = options.clientNetwork(c);
    // What would stop the approval is shown with the request, so the person
    // reads why before they confirm it's them.
    let grants: readonly GrantStatement[] = [];
    let refusal: { readonly code: string; readonly message: string } | null = null;
    try {
      grants = grantsFor(principal, service.model());
    } catch (error) {
      if (!(error instanceof AccessApiError)) throw error;
      refusal = { code: error.code, message: error.message };
    }
    return {
      object: 'cli_sign_in_request' as const,
      userCode: displayUserCode(code),
      name: body.name,
      startedAt: new Date(body.startedAt).toISOString(),
      expiresAt,
      startedFrom: body.startedFrom,
      sameNetwork: body.startedFrom === null || network === null ? null : body.startedFrom === network,
      tokenLifetimeDays: body.lifetimeDays,
      grants,
      refusal,
    };
  }

  /** The approval page reads the request it was given the code of. */
  async function lookup(session: ResolvedSession, input: unknown, c: Context) {
    if (!isRecord(input) || Object.keys(input).some((key) => key !== 'userCode')) throw new AccessApiError('validation_failed', 'send the code your terminal shows', { param: 'userCode' });
    const code = normalizeUserCode(input['userCode']);
    if (code === undefined) throw new AccessApiError('validation_failed', `the code is ${CODE_LENGTH} letters, as your terminal shows it`, { param: 'userCode' });
    const principal = session.principal;
    if (principal.kind !== 'user') throw new AccessApiError('permission_denied', 'sign in as yourself to approve a CLI sign-in');
    const found = await read(code);
    if (found === undefined || found.body.state !== 'pending') throw absent();
    return requestView(code, found.body, found.record.expiresAt, c, principal);
  }

  /** Approve or deny: the person's session, confirmed within the last ten minutes for an approval. */
  async function decide(session: ResolvedSession, input: unknown) {
    if (!isRecord(input) || Object.keys(input).some((key) => key !== 'userCode' && key !== 'decision')) throw new AccessApiError('validation_failed', 'send the code and approve or deny');
    const code = normalizeUserCode(input['userCode']);
    if (code === undefined) throw new AccessApiError('validation_failed', `the code is ${CODE_LENGTH} letters, as your terminal shows it`, { param: 'userCode' });
    const decision = input['decision'];
    if (decision !== 'approve' && decision !== 'deny') throw new AccessApiError('validation_failed', 'decision is approve or deny', { param: 'decision' });
    const principal = session.principal;
    if (principal.kind !== 'user' || principal.via.method !== 'session') throw new AccessApiError('permission_denied', 'sign in as yourself to approve a CLI sign-in');
    // The sign-in the gate judged: the approval is bound to its confirmation.
    const authenticatedAt = principal.via.authenticatedAt;
    const found = await read(code);
    if (found === undefined || found.body.state !== 'pending') throw absent();
    const { record, body } = found;
    if (decision === 'deny') {
      if (!await store.compareAndSet(NAMESPACE, KIND, record.id, record.version, { ...record, body: { ...body, state: 'denied' } })) throw absent();
      return { object: 'cli_sign_in_decision' as const, decision: 'deny' as const };
    }
    assertMayMint(principal);
    // Judged on the session as the store holds it now, not the one the gate
    // read a moment ago: a sign-out or a reset since refuses the approval.
    const current = await sessions.inspect(session.sessionId);
    if (current?.principal.kind !== 'user' || current.principal.userId !== principal.userId) throw absent();
    assertMayMint(current.principal);
    grantsFor(current.principal, service.model());
    // Bound once to this confirmation. Later browser activity, or confirming
    // again, never extends it.
    const deadline = Math.min(authenticatedAt + STEP_UP_WINDOW_MS, Date.parse(current.view.idleExpiresAt), Date.parse(current.view.absoluteExpiresAt), Date.parse(record.expiresAt));
    if (deadline <= now()) throw new AccessApiError('reauthentication_required', 'confirm it is you: sign in again to continue');
    const approved = { ...body, state: 'approved', sessionId: current.sessionId, userId: principal.userId, authenticatedAt, deadline };
    if (!await store.compareAndSet(NAMESPACE, KIND, record.id, record.version, { ...record, body: approved, parentId: principal.userId })) throw absent();
    return { object: 'cli_sign_in_decision' as const, decision: 'approve' as const };
  }

  /** The session an approval is bound to, as it stands on `model`; undefined once it no longer holds. */
  async function boundPrincipal(body: ApprovedBody, model: AccessModel, settled: boolean): Promise<ControlPrincipal | undefined> {
    if (now() >= body.deadline) return undefined;
    const session = await sessions.inspect(body.sessionId, model, { settled });
    const principal = session?.principal;
    if (principal?.kind !== 'user' || principal.userId !== body.userId || principal.via.method !== 'session') return undefined;
    // A sign-in older than the one approved is not the approver's.
    if (principal.via.authenticatedAt < body.authenticatedAt) return undefined;
    return principal;
  }

  /** Binds the approver's session to the mutation, so a sign-out that commits meanwhile refuses the mint. */
  function bind(principal: ControlPrincipal, body: ApprovedBody, judgedOn: AccessModel): void {
    bindRequestAuthority(principal, {
      judgedOn,
      recheckOnMutation: true,
      reauthorize: async (model) => {
        const again = await boundPrincipal(body, model, true);
        if (again === undefined) throw absent();
        assertMayMint(again);
        bind(again, body, model);
        return again;
      },
    });
  }

  async function parsePublic(c: Context, fields: readonly string[]): Promise<Record<string, unknown>> {
    const bytes = await readBoundedBody(c.req.raw, MAX_PUBLIC_BODY_BYTES);
    let input: unknown;
    try { input = bytes === undefined ? undefined : JSON.parse(new TextDecoder().decode(bytes)); } catch { throw absent(); }
    if (!isRecord(input) || Object.keys(input).some((key) => !fields.includes(key))) throw absent();
    if (typeof input['secret'] !== 'string' || !secretPattern.test(input['secret'])) throw absent();
    return input;
  }

  function register(app: Hono) {
    const guard = async (c: Context, action: 'start' | 'redeem') => {
      c.header('Cache-Control', 'no-store');
      if (!identity.guards.hostAllowed(new URL(c.req.url))) throw absent();
      // Public CLI endpoints take no ambient credential and no browser request.
      if (c.req.header('authorization') !== undefined || c.req.header('cookie') !== undefined || c.req.header('origin') !== undefined) throw absent();
      const limited = limiter.admit(c, `/control/v1/cli-sign-in/${action}`);
      if (!limited.allowed) throw new AccessApiError('too_many_attempts', 'too many sign-in attempts from this address; wait and try again', { extra: { retryAfterSeconds: limited.retryAfterSeconds } });
    };

    const start = app.post('/cli-sign-in/start', async (c) => {
      await guard(c, 'start');
      const input = await parsePublic(c, START_FIELDS);
      const name = input['name'];
      if (!isDisplayName(name, NAME_MAX)) throw new AccessApiError('validation_failed', `name is 1 to ${NAME_MAX} characters with no control characters or surrounding spaces`, { param: 'name' });
      const expiresIn = input['expiresIn'] ?? '30d';
      if (typeof expiresIn !== 'string' || !Object.hasOwn(CLI_SIGN_IN_LIFETIMES, expiresIn)) {
        throw new AccessApiError('validation_failed', `expiresIn is one of ${Object.keys(CLI_SIGN_IN_LIFETIMES).join(', ')}`, { param: 'expiresIn' });
      }
      const startedAt = now();
      const expiresAt = iso(startedAt + CLI_SIGN_IN_PENDING_MS);
      const body: PendingBody = { verifier: digest(input['secret'] as string), state: 'pending', name, lifetimeDays: CLI_SIGN_IN_LIFETIMES[expiresIn as CliSignInLifetime], startedAt, startedFrom: options.clientNetwork(c) };
      // 20^8 codes: a clash is rare, and a fresh draw settles it.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const code = newUserCode();
        if (await store.putIfAbsent({ namespace: NAMESPACE, kind: KIND, id: code, parentId: null, body: { ...body }, expiresAt }) !== undefined) {
          // expiresIn as well as expiresAt: the CLI times its wait on its own
          // clock, which need not agree with this one. The page is on the
          // public URL, not whatever address the CLI used: single sign-on
          // comes back to the public URL, and a sign-in begun elsewhere
          // (127.0.0.1 for localhost) cannot finish there.
          return c.json({ object: 'cli_sign_in_start' as const, userCode: displayUserCode(code), verificationUri: `${identity.origin(c)}/cli-sign-in`, expiresAt, expiresIn: CLI_SIGN_IN_PENDING_MS / 1000, interval: CLI_SIGN_IN_INTERVAL_SECONDS }, 200);
        }
      }
      throw new AccessApiError('access_store_unavailable', 'could not record the sign-in request; try again');
    });

    const redeem = app.post('/cli-sign-in/redeem', async (c) => {
      await guard(c, 'redeem');
      const input = await parsePublic(c, REDEEM_FIELDS);
      const code = normalizeUserCode(input['userCode']);
      if (code === undefined) throw absent();
      const found = await read(code);
      // A wrong proof never consumes, or learns anything of, the real request.
      if (found === undefined || !constantTimeEquals(digest(input['secret'] as string), found.body.verifier)) throw absent();
      const { record, body } = found;
      if (body.state === 'pending') return c.json({ object: 'cli_sign_in_redemption' as const, status: 'pending' as const }, 200);
      if (body.state === 'denied') return c.json({ object: 'cli_sign_in_redemption' as const, status: 'denied' as const }, 200);
      const approved = approvedBody(body, record.body);
      if (approved === undefined || approved.state !== 'approved') throw absent();
      await identity.catchUp();
      const model = service.model();
      const principal = await boundPrincipal(approved, model, false);
      if (principal === undefined) throw absent();
      assertMayMint(principal);
      const grants = grantsFor(principal, model);
      // Single use, before anything is minted: a lost reply is never redeemed twice.
      if (!await store.compareAndSet(NAMESPACE, KIND, record.id, record.version, { ...record, body: { ...record.body, state: 'redeemed' } })) throw absent();
      bind(principal, approved, model);
      const minted = await options.mint(principal, {
        name: approved.name,
        description: `Issued by CLI sign-in${approved.startedFrom === null ? '' : ` from ${approved.startedFrom}`}`,
        grants,
        expiresAt: now() + approved.lifetimeDays * DAY_MS,
      });
      return c.json({ object: 'cli_sign_in_redemption' as const, status: 'approved' as const, token: minted.token, id: minted.keyId, name: approved.name, expiresAt: minted.expiresAt }, 200);
    });

    return { cliSignInStart: { route: start }, cliSignInRedeem: { route: redeem } };
  }

  return { register, lookup, decide };
}

export type CliSignIn = ReturnType<typeof createCliSignIn>;
