// Cookie sessions: the dashboard's ambient credential while user management
// is on.
//
// A session is an ephemeral record (`identity/session`, parented by its
// principal: `master`, a management key's id or a `usr_` id) holding the
// `hmac1` verifier of a `tokedex_ss_` token, never the token. The cookie carries
// the token; the record's id is the token's ULID and its public handle
// `ses_<ULID>`. Every request re-proves it: the verifier in constant time,
// the idle and absolute timeouts for the principal it names, the install's
// session epoch, and the credential it came from.
//
// That last check is what makes rotation end sessions. A master session
// is bound to a digest of the master verifier and to the epoch recorded for
// that digest, which boot advances whenever the verifier changes, so
// `master-key rotate` and a restart end every master session, and rotating
// back to an old key cannot revive one. A management-key session is bound to
// the key, the generation it was exchanged with and the key record's revision
// then, and is live only while that generation is the key's newest live one
// and the record has not been written since: rotating, retiring, disabling or
// revoking the key, or any other change to it, ends it at once, even while
// the old secret is still in its grace window as a bearer, and enabling the
// key again never brings it back. A user session is bound to the user's
// `authEpoch` as its sign-in proved it, never as it is when the session is
// written: read, once the replica has caught up with the store, before the
// credential a password sign-in checked is read again and found unchanged
// (or by the commit that upgrades that credential's hash, while it is still
// the one checked), written by the commit that set the credential (a reset, an
// invite, a password change), as the commit that synchronises a linked
// person's roles at an SSO sign-in reads them, or, for a sign-in a session
// asks for (a step-up, signing everyone out), as that session is bound. A
// password reset, a sign-out everywhere or a disable that commits after
// that point, while the sign-in is still in flight, leaves its session dead
// on arrival, so it is refused.
//
// A request that presents a session's id with the wrong secret is simply
// unknown: only the holder of a session's secret can end it.
//
// Ending one is permanent, so it is done only on the store's word. A replica
// can be a poll behind: it may not have seen the key a session was exchanged
// for, the enable that made it usable, or the epoch it was issued under. So a
// session this replica's model does not hold is judged again against the
// store before it is deleted, and one that cannot be judged is refused and
// left alone. A change to what a session is bound to ends it at that commit,
// whatever happens next; deleting its record after the commit is only
// tidiness. A key suspended for its holder or its workspace is not written at
// all, so for its sessions that deletion is what keeps them from coming back
// when the key is usable again.

import { createHash, randomBytes } from 'node:crypto';
import type { Context } from 'hono';
import type { EnvSource } from '@tokedex/engine';
import { entityRecordId, type AccessJson, type EphemeralDraft, type EphemeralRecord, type EphemeralStore } from '@tokedex/ports';
import type { ControlAuthSucceededMethod } from '@tokedex/gateway-dashboard/control-events';
import { mintAccessToken, parseAccessToken } from '../../auth/access-token.js';
import { keyUsable } from '../../auth/access-types.js';
import { computeVerifier, constantTimeEquals } from '../../auth/credential-verifier.js';
import {
  AccessApiError,
  PRINCIPAL_CAPS,
  STEP_UP_WINDOW_MS,
  describeError,
  isEntityId,
  isRecord,
  iso,
  managementKeySessionLive,
  type ControlPrincipal,
  type EntityId,
  type KeyUsageRecorder,
  type SessionCredentialBinding,
  type SessionVia,
  type SnapshotKey,
} from '../contract/index.js';
import { userGrants } from '../principal-grants.js';
import type { AccessService } from '../service.js';
import type { AccessModel } from '../snapshot-builder.js';
import { addressPrefix, clientAddress, socketPeer, type TrustedProxies } from './client-address.js';
import type { HttpGuards } from './http-guards.js';
import { settingsFromBody } from './records.js';
import { revokeEndedSessionPlaygroundKeys, type EndedSession } from '../playground-keys.js';

export const SESSION_NAMESPACE = 'identity';
export const SESSION_KIND = 'session';
/** The parent of every master-key session: there is one master key. */
export const MASTER_SESSION_PARENT = 'master';
/** The master credential each boot found, and the epoch its sessions are bound to. */
export const MASTER_BINDING_KIND = 'master_binding';
const MASTER_BINDING_ID = 'current';
/** The binding record never expires: losing it would only start a new epoch. */
const NEVER = '9999-12-31T23:59:59.999Z';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** A master session once anyone has an account: the key is then break-glass. */
export const BREAK_GLASS_IDLE_MS = 15 * MINUTE_MS;
export const BREAK_GLASS_ABSOLUTE_MS = HOUR_MS;
export const MANAGEMENT_KEY_IDLE_MS = HOUR_MS;
export const MANAGEMENT_KEY_ABSOLUTE_MS = 12 * HOUR_MS;
/** `lastSeenAt` is written at most this often. */
export const SESSION_TOUCH_INTERVAL_MS = MINUTE_MS;

/** Every refused sign-in says this, so none tells a stranger which part was wrong. */
export const INVALID_SIGN_IN = 'invalid credentials';

/**
 * Who a session signs in, with what was proved: a management key's
 * generation, or a person's `authEpoch` as their sign-in proved it (the
 * header above lists where each sign-in takes it from).
 */
export type SessionSubject =
  | { readonly kind: 'master' }
  | { readonly kind: 'management_key'; readonly keyId: string; readonly generation: number }
  | { readonly kind: 'user'; readonly userId: EntityId<'usr'>; readonly authEpoch: number };

/**
 * The `authEpoch` the session `principal` came through is bound to: what a
 * request that session asked for may prove no more than. -1, no one's epoch,
 * for anything but a person's session.
 */
export function boundAuthEpoch(principal: ControlPrincipal): number {
  return principal.via.method === 'session' && principal.via.credentialBinding.kind === 'user' ? principal.via.credentialBinding.authEpoch : -1;
}

export type SessionMethod = ControlAuthSucceededMethod;

type StoredSubject = { readonly kind: 'master' } | { readonly kind: 'management_key'; readonly keyId: string } | { readonly kind: 'user'; readonly userId: EntityId<'usr'> };

interface SessionBody {
  readonly verifier: string;
  readonly csrf: string;
  readonly subject: StoredSubject;
  readonly binding: SessionCredentialBinding;
  /**
   * A management-key session's key record revision at the exchange; null for
   * any other. Disable and enable leave the generation alone, so this is what
   * keeps an enable from reviving a session the disable ended.
   */
  readonly keyRevision: number | null;
  readonly method: SessionMethod;
  readonly sessionEpoch: number;
  readonly createdAt: number;
  readonly authenticatedAt: number;
  /** As `SessionVia.login`; null when no provider login with an `auth_time` proved it. */
  readonly login: string | null;
  readonly lastSeenAt: number;
  readonly client: { readonly agent: string | null; readonly ipPrefix: string | null };
}

// ── Install settings the sessions read ──────────────────────────────────────

export interface SessionSettings {
  readonly idleMs: number;
  readonly absoluteMs: number;
  /** Advanced to sign everyone out; a session made under another is dead. */
  readonly sessionEpoch: number;
  readonly ssoRequired: boolean;
}

/** The install's identity settings (`identity/settings/set_default`), or the defaults while there are none. */
export function identitySettings(model: Pick<AccessModel, 'entities'>): SessionSettings {
  const settings = settingsFromBody(model.entities.get(entityRecordId({ namespace: 'identity', kind: 'settings', id: 'set_default' }))?.body);
  return {
    idleMs: settings.sessionIdleMinutes * MINUTE_MS,
    absoluteMs: settings.sessionAbsoluteHours * HOUR_MS,
    sessionEpoch: settings.sessionEpoch,
    ssoRequired: settings.ssoRequired,
  };
}

export interface SessionLimits {
  readonly idleMs: number;
  readonly absoluteMs: number;
}

/**
 * How long a session may idle and live. A master session keeps the user
 * timeouts while nobody has an account (a solo install signs in with it
 * every day), and falls to break-glass timeouts the moment anyone does, for
 * sessions already open too, because this is judged per request.
 */
export function sessionLimits(kind: SessionSubject['kind'], facts: { readonly usersExist: boolean; readonly settings: SessionSettings }): SessionLimits {
  switch (kind) {
    case 'master':
      return facts.usersExist ? { idleMs: BREAK_GLASS_IDLE_MS, absoluteMs: BREAK_GLASS_ABSOLUTE_MS } : { idleMs: facts.settings.idleMs, absoluteMs: facts.settings.absoluteMs };
    case 'management_key':
      return { idleMs: MANAGEMENT_KEY_IDLE_MS, absoluteMs: MANAGEMENT_KEY_ABSOLUTE_MS };
    case 'user':
      return { idleMs: facts.settings.idleMs, absoluteMs: facts.settings.absoluteMs };
  }
}

/** Anyone holding an active account: from then on the master key is break-glass. */
export function activeUsersExist(model: Pick<AccessModel, 'identity'>): boolean {
  for (const user of model.identity.users.values()) if (user.status === 'active') return true;
  return false;
}

// ── Names and digests ────────────────────────────────────────────────────────

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/**
 * The instance's cookie name. Cookies ignore ports, so gateways side by side
 * on 127.0.0.1 would otherwise read each other's; the tag comes from the
 * access store's id, which no two instances share. `__Host-` (Secure, no
 * Domain, Path=/) when the public URL is https.
 */
export function sessionCookieName(storeId: string, hostPrefixed: boolean): string {
  const digest = createHash('sha256').update(`tokedex/cookie/v1|${storeId}`).digest();
  let bits = 0;
  let value = 0;
  let tag = '';
  for (const byte of digest) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5 && tag.length < 8) {
      tag += BASE32.charAt((value >>> (bits - 5)) & 31);
      bits -= 5;
    }
    if (tag.length === 8) break;
    value &= (1 << bits) - 1;
  }
  return `${hostPrefixed ? '__Host-' : ''}tokedex_s_${tag}`;
}

/** What a master session is bound to: the stored verifier, digested again so the record holds nothing reusable. */
export function masterVerifierDigest(masterKeyVerifier: string): string {
  return createHash('sha256').update(`tokedex/master-session/v1|${masterKeyVerifier}`).digest('hex');
}

/** The record id behind a public `ses_<ULID>` handle, or undefined. */
export function sessionRecordId(publicId: string): string | undefined {
  return isEntityId('ses', publicId) ? publicId.slice('ses_'.length) : undefined;
}

function agentFamily(agent: string | undefined): string | null {
  if (agent === undefined || agent === '') return null;
  const families: readonly (readonly [RegExp, string])[] = [
    [/\bEdg\//, 'Edge'],
    [/\bOPR\//, 'Opera'],
    [/\bFirefox\//, 'Firefox'],
    [/\bChrome\//, 'Chrome'],
    [/\bSafari\//, 'Safari'],
    [/^curl\//, 'curl'],
  ];
  return families.find(([pattern]) => pattern.test(agent))?.[1] ?? 'Other';
}

// ── Stored shape ─────────────────────────────────────────────────────────────

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseBinding(raw: unknown): SessionCredentialBinding | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw['kind'] === 'master' && typeof raw['verifierDigest'] === 'string' && isCount(raw['bootEpoch'])) return { kind: 'master', verifierDigest: raw['verifierDigest'], bootEpoch: raw['bootEpoch'] };
  if (raw['kind'] === 'management_key' && typeof raw['keyId'] === 'string' && isCount(raw['generation'])) return { kind: 'management_key', keyId: raw['keyId'], generation: raw['generation'] };
  if (raw['kind'] === 'user' && isCount(raw['authEpoch'])) return { kind: 'user', authEpoch: raw['authEpoch'] };
  return undefined;
}

function parseSubject(raw: unknown): StoredSubject | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw['kind'] === 'master') return { kind: 'master' };
  if (raw['kind'] === 'management_key' && typeof raw['keyId'] === 'string') return { kind: 'management_key', keyId: raw['keyId'] };
  if (raw['kind'] === 'user' && typeof raw['userId'] === 'string' && raw['userId'].startsWith('usr_')) return { kind: 'user', userId: raw['userId'] as EntityId<'usr'> };
  return undefined;
}

/** A record some other writer mangled is no session at all. */
function parseSessionBody(raw: Readonly<Record<string, AccessJson>>): SessionBody | undefined {
  const subject = parseSubject(raw['subject']);
  const binding = parseBinding(raw['binding']);
  const client = raw['client'];
  if (subject === undefined || binding === undefined || binding.kind !== subject.kind || !isRecord(client)) return undefined;
  const { verifier, csrf, method, sessionEpoch, createdAt, authenticatedAt, login, lastSeenAt, keyRevision } = raw;
  if (typeof verifier !== 'string' || typeof csrf !== 'string' || csrf === '' || typeof method !== 'string') return undefined;
  if (!isCount(sessionEpoch) || !isCount(createdAt) || !isCount(authenticatedAt) || !isCount(lastSeenAt)) return undefined;
  if (subject.kind === 'management_key' ? !isCount(keyRevision) : keyRevision !== null) return undefined;
  const agent = client['agent'];
  const ipPrefix = client['ipPrefix'];
  return {
    verifier,
    csrf,
    subject,
    binding,
    keyRevision: isCount(keyRevision) ? keyRevision : null,
    method: method as SessionMethod,
    sessionEpoch,
    createdAt,
    authenticatedAt,
    login: typeof login === 'string' ? login : null,
    lastSeenAt,
    client: { agent: typeof agent === 'string' ? agent : null, ipPrefix: typeof ipPrefix === 'string' ? ipPrefix : null },
  };
}

function bodyJson(body: SessionBody): Readonly<Record<string, AccessJson>> {
  return body as unknown as Readonly<Record<string, AccessJson>>;
}

// ── The manager ──────────────────────────────────────────────────────────────

export interface SessionView {
  readonly object: 'session';
  readonly id: EntityId<'ses'>;
  readonly kind: SessionSubject['kind'];
  readonly method: SessionMethod;
  readonly createdAt: string;
  readonly authenticatedAt: string;
  readonly lastSeenAt: string;
  readonly idleExpiresAt: string;
  readonly absoluteExpiresAt: string;
  /** Until when a step-up route accepts this session; null for a management-key session, which never steps up. */
  readonly stepUpUntil: string | null;
  readonly client: { readonly agent: string | null; readonly ipPrefix: string | null };
}

export interface ResolvedSession {
  readonly principal: ControlPrincipal;
  readonly sessionId: EntityId<'ses'>;
  /** `master`, a management key's id, or a user's id. */
  readonly parentId: string;
  readonly view: SessionView;
}

/** When a new session counts as proven, and the provider login that proved it (as `SessionVia`). */
export interface SessionStamp {
  readonly authenticatedAt?: number;
  readonly login?: string;
}

export interface IssuedSession extends ResolvedSession {
  readonly csrfToken: string;
  /** The `Set-Cookie` value that carries the token. The token itself is in nothing else. */
  readonly setCookie: string;
}

/** Who a session is, for the login card and the account menu. */
export function principalSummary(principal: ControlPrincipal, model: AccessModel) {
  switch (principal.kind) {
    case 'master':
      return { kind: 'master' as const, id: null, name: 'Master key', breakGlass: principal.breakGlass };
    case 'management_key':
      return { kind: 'management_key' as const, id: principal.keyId, name: model.records.get(principal.keyId)?.name ?? principal.keyId, breakGlass: false };
    case 'user':
      return { kind: 'user' as const, id: principal.userId, name: principal.displayName, breakGlass: false };
  }
}

export interface SessionManager {
  readonly cookieName: string;
  /** The epoch master sessions made by this process are bound to. */
  readonly masterEpoch: number;
  /**
   * Sign in: a fresh session for `subject`. The request's own live session,
   * if it has one, is replaced, so the incoming cookie never carries over
   * (fixation) and a re-exchange is also the step-up that rotates it. A
   * subject whose credential no longer holds (a person whose `authEpoch`
   * moved or who is no longer active) is refused `invalid_credentials`.
   */
  issue(c: Context, subject: SessionSubject, method: SessionMethod, options?: SessionStamp): Promise<IssuedSession>;
  /**
   * The request's live session from its cookie alone, never a header; cached
   * per request unless `fresh`, which judges it again (a long-lived stream
   * re-checking the session it opened with). A fresh judgement is not
   * activity: it never moves the idle deadline. `settled` (fresh too) says
   * `model` is the store as it is, read inside the access serialiser: a
   * session dead on it is refused without reading the store again or ending
   * it, either of which would wait on that serialiser.
   */
  resolve(c: Context, model?: AccessModel, options?: { readonly fresh?: boolean; readonly settled?: boolean }): Promise<ResolvedSession | undefined>;
  /** The live sessions of one principal, oldest first. */
  list(parentId: string): Promise<readonly SessionView[]>;
  /** End one session of `parentId`, and its playground keys; false when it is not one of theirs or already gone. */
  revoke(parentId: string, sessionId: EntityId<'ses'>): Promise<boolean>;
  /** End every session of `parentId` but `keep`, and their playground keys; the ids ended. */
  revokeOthers(parentId: string, keep: EntityId<'ses'> | null): Promise<readonly EntityId<'ses'>[]>;
  /** A `Set-Cookie` value that removes the cookie. */
  clearCookie(c: Context): string;
  /** The attributes the session cookie is set with (path, `HttpOnly`, `SameSite`, `Secure`), for a cookie that must match them. */
  cookieAttributes(c: Context): string;
  /**
   * A live session by its public id, judged against the model without its
   * secret. Only for a request that proved the session some other way: an
   * SSO callback returns without the Strict cookie, and its single-use
   * transaction record is what the session started.
   */
  inspect(sessionId: string, model?: AccessModel, options?: { readonly settled?: boolean }): Promise<ResolvedSession | undefined>;
  /**
   * Re-authentication without a new session: the same session, its
   * `authenticatedAt` moved to `at` and its `login` to `login`. False when the
   * session is gone.
   */
  restamp(sessionId: string, at: number, login?: string): Promise<boolean>;
}

export interface SessionManagerOptions {
  readonly service: AccessService;
  /** The env the verifier root resolves under, as for every other verifier. */
  readonly env: EnvSource;
  /** The stored master verifier this process accepts. */
  readonly masterKeyVerifier: string;
  readonly guards: HttpGuards;
  readonly trusted: TrustedProxies;
  readonly usage?: KeyUsageRecorder;
  /** Whether the master key is break-glass now; defaults to any active account. */
  readonly usersExist?: (model: AccessModel) => boolean;
  readonly now?: () => number;
  readonly warn?: (message: string) => void;
  /** The socket peer; defaults to what `@hono/node-server` provides. */
  readonly peer?: (c: Context) => string | undefined;
}

async function claimMasterEpoch(ephemeral: EphemeralStore, digest: string, now: number): Promise<{ readonly epoch: number; readonly ended: readonly EndedSession[] }> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const current = await ephemeral.get(SESSION_NAMESPACE, MASTER_BINDING_KIND, MASTER_BINDING_ID, iso(now));
    const previousDigest = current?.body.verifierDigest;
    const previousEpoch = current?.body.epoch;
    if (current !== undefined && previousDigest === digest && isCount(previousEpoch)) return { epoch: previousEpoch, ended: [] };
    // A later epoch than any before it, even when the record was lost, so a
    // key rotated away and back never revives a session of its first term.
    const epoch = Math.max((isCount(previousEpoch) ? previousEpoch : 0) + 1, now);
    const draft: EphemeralDraft = { namespace: SESSION_NAMESPACE, kind: MASTER_BINDING_KIND, id: MASTER_BINDING_ID, parentId: null, body: { verifierDigest: digest, epoch }, expiresAt: NEVER };
    const written = current === undefined
      ? (await ephemeral.putIfAbsent(draft)) !== undefined
      : await ephemeral.compareAndSet(SESSION_NAMESPACE, MASTER_BINDING_KIND, MASTER_BINDING_ID, current.version, draft);
    if (written) {
      // Every master session belonged to the credential before this one, and
      // their playground keys end with them.
      const sessions = await ephemeral.listByParent(SESSION_NAMESPACE, SESSION_KIND, MASTER_SESSION_PARENT, iso(now), 1000);
      await ephemeral.deleteByParent(SESSION_NAMESPACE, SESSION_KIND, MASTER_SESSION_PARENT);
      return { epoch, ended: sessions.map((record) => ({ parentId: MASTER_SESSION_PARENT, sessionId: `ses_${record.id}` as const })) };
    }
    // Another replica booting with the same key got there first: read its epoch.
  }
  throw new Error('the master-key session binding could not be recorded: it kept changing under this boot');
}

/** A management key that can be exchanged for a session: an access service or unowned key, never a person's token. */
function sessionCapable(key: SnapshotKey): boolean {
  return key.type === 'management' && key.owner.kind !== 'personal';
}

/** What a management-key session depends on: whether the key authenticates at all, and its newest live generation. */
function sessionStanding(key: SnapshotKey | undefined, now: number): string {
  if (key === undefined) return 'gone';
  return `${keyUsable(key, now) ? 'usable' : 'unusable'}:${key.secrets[0]?.generation ?? 'none'}`;
}

/** Every value a `Cookie` header carries under `name`, trimmed; only its first `maxParts` pairs are read when given. */
export function readCookie(header: string | undefined, name: string, maxParts?: number): readonly string[] {
  if (header === undefined) return [];
  const values: string[] = [];
  for (const part of header.split(';', maxParts)) {
    const eq = part.indexOf('=');
    if (eq < 0 || part.slice(0, eq).trim() !== name) continue;
    values.push(part.slice(eq + 1).trim());
  }
  return values;
}

export async function createSessionManager(options: SessionManagerOptions): Promise<SessionManager> {
  const { service, env, guards } = options;
  const ephemeral = service.store.ephemeral;
  const clock = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const usersExist = options.usersExist ?? activeUsersExist;
  const peerOf = options.peer ?? ((c: Context) => socketPeer(c.env));
  const masterDigest = masterVerifierDigest(options.masterKeyVerifier);
  const claimed = await claimMasterEpoch(ephemeral, masterDigest, clock());
  const masterEpoch = claimed.epoch;
  await revokeEndedSessionPlaygroundKeys(service, claimed.ended, clock(), warn);
  const hostPrefixed = guards.publicUrl?.https === true;
  const cookieName = sessionCookieName(service.model().storeId, hostPrefixed);
  const resolved = new WeakMap<Request, Promise<ResolvedSession | undefined>>();

  function parentOf(subject: StoredSubject): string {
    switch (subject.kind) {
      case 'master':
        return MASTER_SESSION_PARENT;
      case 'management_key':
        return subject.keyId;
      case 'user':
        return subject.userId;
    }
  }

  function limitsFor(kind: SessionSubject['kind'], model: AccessModel): SessionLimits {
    return sessionLimits(kind, { usersExist: usersExist(model), settings: identitySettings(model) });
  }

  function ends(body: SessionBody, limits: SessionLimits, model: AccessModel): { readonly idle: number; readonly absolute: number } {
    let absolute = body.createdAt + limits.absoluteMs;
    // A management-key session never outlives its key.
    if (body.binding.kind === 'management_key') {
      const notAfter = model.snapshot.keys.get(body.binding.keyId)?.notAfterMs ?? null;
      if (notAfter !== null) absolute = Math.min(absolute, notAfter);
    }
    return { idle: Math.min(body.lastSeenAt + limits.idleMs, absolute), absolute };
  }

  function viewOf(id: string, body: SessionBody, model: AccessModel): SessionView {
    const { idle, absolute } = ends(body, limitsFor(body.subject.kind, model), model);
    return {
      object: 'session',
      id: `ses_${id}`,
      kind: body.subject.kind,
      method: body.method,
      createdAt: iso(body.createdAt),
      authenticatedAt: iso(body.authenticatedAt),
      lastSeenAt: iso(body.lastSeenAt),
      idleExpiresAt: iso(idle),
      absoluteExpiresAt: iso(absolute),
      stepUpUntil: body.subject.kind === 'management_key' ? null : iso(body.authenticatedAt + STEP_UP_WINDOW_MS),
      client: body.client,
    };
  }

  function bindingFor(subject: SessionSubject): SessionCredentialBinding {
    switch (subject.kind) {
      case 'master':
        return { kind: 'master', verifierDigest: masterDigest, bootEpoch: masterEpoch };
      case 'management_key':
        return { kind: 'management_key', keyId: subject.keyId, generation: subject.generation };
      case 'user':
        return { kind: 'user', authEpoch: subject.authEpoch };
    }
  }

  /**
   * `foreign`: a master session of another term than this process's, which
   * another replica may still honour (a rolling master-key change), so this
   * one refuses it without ending it. Boot ended every session of a term
   * this process replaced.
   */
  function liveness(body: SessionBody, model: AccessModel, now: number): 'live' | 'dead' | 'foreign' {
    const binding = body.binding;
    if (binding.kind === 'master' && (binding.verifierDigest !== masterDigest || binding.bootEpoch > masterEpoch)) return 'foreign';
    const { idle, absolute } = ends(body, limitsFor(body.subject.kind, model), model);
    const live = now < idle && now < absolute && body.sessionEpoch === identitySettings(model).sessionEpoch && bindingHolds(body, model, now);
    return live ? 'live' : 'dead';
  }

  /** The model as the store has it now, or undefined when the store cannot say. */
  async function storeModel(): Promise<AccessModel | undefined> {
    try {
      await service.serialiser.run(() => service.refreshUnserialized());
      return service.model();
    } catch (error) {
      warn(`[tokedex] a session could not be checked against the access store, so it was refused and kept: ${describeError(error)}`);
      return undefined;
    }
  }

  function bindingHolds(body: SessionBody, model: AccessModel, now: number): boolean {
    const binding = body.binding;
    switch (binding.kind) {
      case 'master':
        return binding.verifierDigest === masterDigest && binding.bootEpoch === masterEpoch;
      case 'management_key': {
        const key = model.snapshot.keys.get(binding.keyId);
        return body.subject.kind === 'management_key' && body.subject.keyId === binding.keyId && key !== undefined && sessionCapable(key) && managementKeySessionLive(binding, key, now)
          && model.records.get(binding.keyId)?.recordRevision === body.keyRevision;
      }
      case 'user': {
        const user = body.subject.kind === 'user' ? model.identity.users.get(body.subject.userId) : undefined;
        return user !== undefined && user.status === 'active' && user.authEpoch === binding.authEpoch;
      }
    }
  }

  function principalOf(id: string, body: SessionBody, model: AccessModel, now: number): ControlPrincipal | undefined {
    const via: SessionVia = { method: 'session', sessionId: `ses_${id}`, csrfToken: body.csrf, authenticatedAt: body.authenticatedAt, ...(body.login === null ? {} : { login: body.login }), credentialBinding: body.binding };
    const subject = body.subject;
    switch (subject.kind) {
      case 'master':
        return { kind: 'master', breakGlass: usersExist(model), credentialFingerprint: options.masterKeyVerifier, via };
      case 'management_key': {
        const key = model.snapshot.keys.get(subject.keyId);
        if (key === undefined || body.binding.kind !== 'management_key') return undefined;
        return { kind: 'management_key', keyId: key.keyId, generation: body.binding.generation, owner: key.owner, grants: key.grants ?? [], via };
      }
      case 'user': {
        const user = model.identity.users.get(subject.userId);
        if (user === undefined) return undefined;
        const grants = userGrants(user, model, now);
        return { kind: 'user', userId: user.id, displayName: user.displayName, grants, via };
      }
    }
  }

  /** A session that ended here takes its playground keys with it. */
  function ended(sessions: readonly EndedSession[]): Promise<void> {
    return revokeEndedSessionPlaygroundKeys(service, sessions, clock(), warn);
  }

  /** Delete a record we read, however often it was touched meanwhile, and end its playground keys. */
  async function remove(id: string, parentId: string | null): Promise<boolean> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const record = await ephemeral.get(SESSION_NAMESPACE, SESSION_KIND, id, iso(clock()));
      if (record === undefined || (parentId !== null && record.parentId !== parentId)) return false;
      if (await ephemeral.compareAndSet(SESSION_NAMESPACE, SESSION_KIND, id, record.version, null)) {
        if (record.parentId !== null) await ended([{ parentId: record.parentId, sessionId: `ses_${id}` }]);
        return true;
      }
    }
    return false;
  }

  /** The request's session record, verified against its secret, whatever its state. */
  async function presented(c: Context, now: number): Promise<{ readonly record: EphemeralRecord; readonly body: SessionBody } | undefined> {
    // A browser sends one cookie of a host-only name; a header stuffed with
    // copies buys a sender no more than a few lookups.
    for (const value of readCookie(c.req.header('cookie'), cookieName).slice(0, 4)) {
      const parsed = parseAccessToken(value, ['ss']);
      if (parsed === null) continue;
      const record = await ephemeral.get(SESSION_NAMESPACE, SESSION_KIND, parsed.keyId, iso(now));
      const body = record === undefined ? undefined : parseSessionBody(record.body);
      if (record === undefined || body === undefined) continue;
      if (constantTimeEquals(computeVerifier(value, env), body.verifier)) return { record, body };
    }
    return undefined;
  }

  async function resolveUncached(c: Context, given: AccessModel, touch: boolean, settled = false): Promise<ResolvedSession | undefined> {
    const now = clock();
    const found = await presented(c, now);
    if (found === undefined) return undefined;
    const { record, body } = found;
    let model = given;
    let verdict = liveness(body, model, now);
    if (verdict === 'dead') {
      if (settled) return undefined;
      // This replica may only be behind. The store decides.
      const stored = await storeModel();
      if (stored === undefined) return undefined;
      model = stored;
      verdict = liveness(body, model, now);
      if (verdict === 'dead') {
        // The caller holds this session's secret, and the session is over:
        // end it now rather than let it wait for its record to expire.
        await remove(record.id, null);
        return undefined;
      }
    }
    const principal = verdict === 'live' ? principalOf(record.id, body, model, now) : undefined;
    if (principal === undefined) return undefined;
    const limits = limitsFor(body.subject.kind, model);
    let current = body;
    if (touch && now - body.lastSeenAt >= SESSION_TOUCH_INTERVAL_MS) {
      const touched: SessionBody = { ...body, lastSeenAt: now };
      const next: EphemeralDraft = {
        namespace: record.namespace,
        kind: record.kind,
        id: record.id,
        parentId: record.parentId,
        body: bodyJson(touched),
        expiresAt: iso(ends(touched, limits, model).idle),
      };
      // A concurrent request may have touched it first; either write will do.
      if (await ephemeral.compareAndSet(SESSION_NAMESPACE, SESSION_KIND, record.id, record.version, next)) current = touched;
    }
    if (body.binding.kind === 'management_key') {
      try {
        options.usage?.record(body.binding.keyId, body.binding.generation, now);
      } catch {
        // A lost last-use note never refuses a request.
      }
    }
    return { principal, sessionId: `ses_${record.id}`, parentId: parentOf(body.subject), view: viewOf(record.id, current, model) };
  }

  function resolve(c: Context, model: AccessModel = service.model(), resolveOptions: { readonly fresh?: boolean; readonly settled?: boolean } = {}): Promise<ResolvedSession | undefined> {
    if (resolveOptions.settled === true) return resolveUncached(c, model, false, true);
    if (resolveOptions.fresh === true) return resolveUncached(c, model, false);
    let pending = resolved.get(c.req.raw);
    if (pending === undefined) {
      pending = resolveUncached(c, model, true);
      resolved.set(c.req.raw, pending);
    }
    return pending;
  }

  function cookieFlags(c: Context): string {
    return `Path=/; HttpOnly; SameSite=Strict${hostPrefixed || guards.secure(new URL(c.req.url)) ? '; Secure' : ''}`;
  }

  async function capSessions(parentId: string, keep: string): Promise<void> {
    const others = (await ephemeral.listByParent(SESSION_NAMESPACE, SESSION_KIND, parentId, iso(clock()), 1000))
      .filter((record) => record.id !== keep)
      .map((record) => ({ id: record.id, createdAt: parseSessionBody(record.body)?.createdAt ?? 0 }))
      // The oldest go first; a ULID's random half only breaks a tie within a millisecond.
      .sort((left, right) => left.createdAt - right.createdAt || (left.id < right.id ? -1 : 1));
    const excess = others.length + 1 - PRINCIPAL_CAPS.sessionsPerUser;
    for (const record of others.slice(0, Math.max(0, excess))) await remove(record.id, parentId);
  }

  async function issue(c: Context, subject: SessionSubject, method: SessionMethod, issueOptions: SessionStamp = {}): Promise<IssuedSession> {
    const model = service.model();
    const now = clock();
    const binding = bindingFor(subject);
    const minted = mintAccessToken('ss', now);
    const stored: StoredSubject = subject.kind === 'management_key' ? { kind: 'management_key', keyId: subject.keyId } : subject.kind === 'user' ? { kind: 'user', userId: subject.userId } : subject;
    const body: SessionBody = {
      verifier: computeVerifier(minted.token, env),
      csrf: randomBytes(32).toString('base64url'),
      subject: stored,
      binding,
      keyRevision: subject.kind === 'management_key' ? model.records.get(subject.keyId)?.recordRevision ?? null : null,
      method,
      sessionEpoch: identitySettings(model).sessionEpoch,
      createdAt: now,
      authenticatedAt: issueOptions.authenticatedAt ?? now,
      login: issueOptions.login ?? null,
      lastSeenAt: now,
      client: {
        agent: agentFamily(c.req.header('user-agent')),
        ipPrefix: addressPrefix(clientAddress(peerOf(c), c.req.header('x-forwarded-for'), options.trusted)),
      },
    };
    // A credential that does not hold now would make a session dead on
    // arrival: a superseded secret still in its grace window, which the
    // sign-in routes refuse first, or a person reset, signed out everywhere
    // or disabled after the sign-in read them, which only this can see. Both
    // are the sign-in's uniform refusal.
    if (!bindingHolds(body, model, now)) throw new AccessApiError('invalid_credentials', INVALID_SIGN_IN);
    const parentId = parentOf(stored);
    const limits = limitsFor(subject.kind, model);
    const draft: EphemeralDraft = { namespace: SESSION_NAMESPACE, kind: SESSION_KIND, id: minted.keyId, parentId, body: bodyJson(body), expiresAt: iso(ends(body, limits, model).idle) };

    const previous = await presented(c, now);
    const swapped = previous !== undefined && await ephemeral.replace(SESSION_NAMESPACE, SESSION_KIND, previous.record.id, previous.record.version, draft);
    // A step-up or a second sign-in replaces the session it arrives with; the
    // replaced one has ended, and so have the playground keys minted in it.
    if (swapped && previous.record.parentId !== null) await ended([{ parentId: previous.record.parentId, sessionId: `ses_${previous.record.id}` }]);
    if (!swapped) {
      if ((await ephemeral.putIfAbsent(draft)) === undefined) throw new Error('a new session id collided with a live one');
      // The old one moved on meanwhile (a concurrent touch): it still ends.
      if (previous !== undefined) await remove(previous.record.id, null);
    }
    resolved.delete(c.req.raw);
    await capSessions(parentId, minted.keyId);

    const principal = principalOf(minted.keyId, body, model, now);
    if (principal === undefined) throw new Error('a session was issued for a principal that does not resolve');
    const maxAge = Math.max(1, Math.floor(limits.absoluteMs / 1000));
    return {
      principal,
      sessionId: `ses_${minted.keyId}`,
      parentId,
      view: viewOf(minted.keyId, body, model),
      csrfToken: body.csrf,
      setCookie: `${cookieName}=${minted.token}; ${cookieFlags(c)}; Max-Age=${maxAge}`,
    };
  }

  // A key whose standing changed at a commit loses its session records, both
  // ways: a disabled, suspended, rotated or revoked key's sessions are over,
  // and when it becomes usable again none from before may come back. For a
  // suspension, which writes no key, this deletion is all that keeps them from
  // coming back when it lifts, so one parent that cannot be deleted never
  // stops the rest, and every one left behind is named.
  //
  // What a commit did not rebuild is shared by the model after it (a key it
  // did not re-project, and the users map when no identity or workspaces
  // record changed), and cannot have changed standing, so it is skipped.
  service.onCommit(async ({ before, after }) => {
    const at = clock();
    const ended: string[] = [];
    for (const [keyId, was] of before.snapshot.keys) {
      const is = after.snapshot.keys.get(keyId);
      if (is === was || !sessionCapable(was) || sessionStanding(was, at) === sessionStanding(is, at)) continue;
      ended.push(keyId);
    }
    // A person whose standing changed (disabled, deprovisioned, signed out
    // everywhere, a password reset) loses every session at the commit.
    if (before.identity.users !== after.identity.users) {
      for (const [userId, was] of before.identity.users) {
        const now = after.identity.users.get(userId);
        if (now !== undefined && now.status === was.status && now.authEpoch === was.authEpoch) continue;
        ended.push(userId);
      }
    }
    const kept: string[] = [];
    let failure: unknown;
    for (const parentId of ended) {
      try {
        await ephemeral.deleteByParent(SESSION_NAMESPACE, SESSION_KIND, parentId);
      } catch (error) {
        kept.push(parentId);
        failure = error;
      }
    }
    if (kept.length > 0) {
      warn(`[tokedex] a change ended the sessions of ${kept.join(', ')}, but their records could not be deleted (${describeError(failure)}); a key among them that was suspended for its holder or its workspace would take them back when it is usable again, so rotate it to end them for good`);
    }
  });

  return {
    cookieName,
    masterEpoch,
    issue,
    resolve,
    async list(parentId) {
      const model = service.model();
      const records = await ephemeral.listByParent(SESSION_NAMESPACE, SESSION_KIND, parentId, iso(clock()), 1000);
      const views: SessionView[] = [];
      for (const record of records) {
        const body = parseSessionBody(record.body);
        if (body !== undefined) views.push(viewOf(record.id, body, model));
      }
      return views;
    },
    async revoke(parentId, sessionId) {
      const id = sessionRecordId(sessionId);
      return id === undefined ? false : remove(id, parentId);
    },
    async revokeOthers(parentId, keep) {
      const keepId = keep === null ? undefined : sessionRecordId(keep);
      const records = await ephemeral.listByParent(SESSION_NAMESPACE, SESSION_KIND, parentId, iso(clock()), 1000);
      const ended: EntityId<'ses'>[] = [];
      for (const record of records) {
        if (record.id !== keepId && await remove(record.id, parentId)) ended.push(`ses_${record.id}`);
      }
      return ended;
    },
    clearCookie: (c) => `${cookieName}=; ${cookieFlags(c)}; Max-Age=0`,
    cookieAttributes: (c) => cookieFlags(c),
    async inspect(sessionId, given, inspectOptions = {}) {
      const id = sessionRecordId(sessionId);
      if (id === undefined) return undefined;
      const now = clock();
      const record = await ephemeral.get(SESSION_NAMESPACE, SESSION_KIND, id, iso(now));
      const body = record === undefined ? undefined : parseSessionBody(record.body);
      if (record === undefined || body === undefined) return undefined;
      let model = given ?? service.model();
      if (liveness(body, model, now) === 'dead') {
        if (inspectOptions.settled === true) return undefined;
        const stored = await storeModel();
        if (stored === undefined || liveness(body, stored, now) !== 'live') return undefined;
        model = stored;
      }
      if (liveness(body, model, now) !== 'live') return undefined;
      const principal = principalOf(record.id, body, model, now);
      return principal === undefined ? undefined : { principal, sessionId: `ses_${record.id}`, parentId: parentOf(body.subject), view: viewOf(record.id, body, model) };
    },
    async restamp(sessionId, at, login) {
      const id = sessionRecordId(sessionId);
      if (id === undefined) return false;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const record = await ephemeral.get(SESSION_NAMESPACE, SESSION_KIND, id, iso(clock()));
        const body = record === undefined ? undefined : parseSessionBody(record.body);
        if (record === undefined || body === undefined) return false;
        const next: EphemeralDraft = { namespace: record.namespace, kind: record.kind, id: record.id, parentId: record.parentId, body: bodyJson({ ...body, authenticatedAt: at, login: login ?? null }), expiresAt: record.expiresAt };
        if (await ephemeral.compareAndSet(SESSION_NAMESPACE, SESSION_KIND, id, record.version, next)) return true;
      }
      return false;
    },
  };
}
