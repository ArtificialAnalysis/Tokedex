import { createHash, randomBytes } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { AccessApiError, STEP_UP_WINDOW_MS, iso, isRecord, type ControlPrincipal } from '../contract/index.js';
import { constantTimeEquals } from '../../auth/credential-verifier.js';
import { readBoundedBody } from '../../bounded-body.js';
import { assertQualificationPrincipal } from '../qualification-key.js';
import type { AccessModel } from '../snapshot-builder.js';
import type { IdentityContext } from './context.js';
import type { ResolvedSession } from './sessions.js';
import type { AuthLimiter } from './auth-limiter.js';

export const QUALIFICATION_DEVICE_HEADER = 'X-TOKEDEX-Qualification-Session';
const NAMESPACE = 'qualification_device';
const KIND = 'approval';
const PENDING_MS = 5 * 60_000;
const codePattern = /^[a-f0-9]{24}$/u;
const secretPattern = /^[A-Za-z0-9_-]{43}$/u;
const digest = (secret: string) => createHash('sha256').update(`qualification-device/v1|${secret}`).digest('hex');
const denied = () => new AccessApiError('invalid_credentials', 'qualification device approval is absent, expired or already redeemed; sign in with a human in the dashboard');

/** A device proves possession explicitly; it is never an ambient cookie or a bearer. */
export function createQualificationDevice(identity: IdentityContext, limiter: AuthLimiter) {
  const { service, sessions, now } = identity;
  const store = service.store.ephemeral;
  const read = (code: string) => store.get(NAMESPACE, KIND, code, iso(now()));

  async function approve(session: ResolvedSession, input: unknown): Promise<void> {
    if (!isRecord(input) || Object.keys(input).some((key) => !['code', 'consent'].includes(key)) || input['consent'] !== true
      || typeof input['code'] !== 'string' || !codePattern.test(input['code'])) throw new AccessApiError('validation_failed', 'enter the CLI challenge and explicitly approve qualification access');
    const principal = session.principal;
    if (principal.kind !== 'user' || principal.via.method !== 'session') throw denied();
    assertQualificationPrincipal(principal, now());
    const current = await sessions.inspect(session.sessionId);
    if (current?.principal.kind !== 'user' || current.principal.userId !== principal.userId) throw denied();
    assertQualificationPrincipal(current.principal, now());
    const record = await read(input['code']);
    if (record === undefined || record.body['state'] !== 'pending') throw denied();
    // Bound once to the live session AFTER any same-human password rotation.
    // Later browser activity or reauthentication cannot extend this deadline.
    const authenticatedAt = principal.via.authenticatedAt;
    const expiresAt = Math.min(authenticatedAt + STEP_UP_WINDOW_MS, Date.parse(current.view.idleExpiresAt), Date.parse(current.view.absoluteExpiresAt));
    if (expiresAt <= now()) throw denied();
    const body = { ...record.body, state: 'approved', sessionId: current.sessionId, userId: principal.userId, authenticatedAt, expiresAt };
    if (!await store.compareAndSet(NAMESPACE, KIND, record.id, record.version, { ...record, body, parentId: principal.userId, expiresAt: iso(expiresAt) })) throw denied();
  }

  function register(app: Hono): void {
    for (const action of ['start', 'redeem'] as const) app.post(`/qualification-device/${action}`, async (c) => {
      c.header('Cache-Control', 'no-store');
      if (!identity.guards.hostAllowed(new URL(c.req.url))) throw denied();
      // Public CLI endpoints do not accept ambient credentials or browser requests.
      if (c.req.header('authorization') !== undefined || c.req.header('cookie') !== undefined || c.req.header('origin') !== undefined
        || c.req.header(QUALIFICATION_DEVICE_HEADER) !== undefined) throw denied();
      const limited = limiter.admit(c, `/control/v1/qualification-device/${action}`);
      if (!limited.allowed) throw new AccessApiError('too_many_attempts', 'wait before attempting device approval again');
      const bytes = await readBoundedBody(c.req.raw, 1024);
      let input: unknown;
      try { input = bytes === undefined ? undefined : JSON.parse(new TextDecoder().decode(bytes)); } catch { throw denied(); }
      if (!isRecord(input) || typeof input['secret'] !== 'string' || !secretPattern.test(input['secret'])
        || Object.keys(input).some((key) => !['secret', 'code'].includes(key))) throw denied();
      const verifier = digest(input['secret']);
      if (action === 'start') {
        if (input['code'] !== undefined) throw denied();
        const code = randomBytes(12).toString('hex');
        const expiresAt = iso(now() + PENDING_MS);
        if (await store.putIfAbsent({ namespace: NAMESPACE, kind: KIND, id: code, parentId: null, body: { verifier, state: 'pending' }, expiresAt }) === undefined) throw denied();
        return c.json({ code, expiresAt });
      }
      const code = input['code'];
      if (typeof code !== 'string' || !codePattern.test(code)) throw denied();
      const record = await read(code);
      // A wrong proof never consumes the legitimate device's approval.
      if (record === undefined || typeof record.body['verifier'] !== 'string' || !constantTimeEquals(verifier, record.body['verifier'])) throw denied();
      if (record.body['state'] === 'pending') return c.json({ pending: true });
      if (record.body['state'] !== 'approved') throw denied();
      const bound = await resolveRecord(record.body, service.model(), false);
      if (bound === undefined) throw denied();
      if (!await store.compareAndSet(NAMESPACE, KIND, code, record.version, { ...record, body: { ...record.body, state: 'redeemed' } })) throw denied();
      return c.json({ pending: false, expiresAt: record.expiresAt });
    });
  }

  async function resolveRecord(body: Readonly<Record<string, unknown>>, model: AccessModel, settled: boolean): Promise<ResolvedSession | undefined> {
    if (typeof body['expiresAt'] !== 'number' || now() >= body['expiresAt'] || typeof body['sessionId'] !== 'string') return undefined;
    const session = await sessions.inspect(body['sessionId'], model, { settled });
    if (session?.principal.kind !== 'user' || session.principal.userId !== body['userId'] || session.principal.via.method !== 'session') return undefined;
    if (session.principal.via.authenticatedAt < Number(body['authenticatedAt'])) return undefined;
    // Keep the original sign-in freshness even if the browser is re-stamped.
    return { ...session, principal: { ...session.principal, via: { ...session.principal.via, authenticatedAt: Number(body['authenticatedAt']) } } };
  }

  async function resolve(c: Context, model: AccessModel, settled = false): Promise<ControlPrincipal | undefined> {
    const value = c.req.header(QUALIFICATION_DEVICE_HEADER);
    if (value === undefined || c.req.header('authorization') !== undefined || c.req.header('cookie') !== undefined || c.req.header('origin') !== undefined) return undefined;
    const parts = value.split('.');
    if (parts.length !== 2 || !codePattern.test(parts[0]!) || !secretPattern.test(parts[1]!)) return undefined;
    const record = await read(parts[0]!);
    if (record?.body['state'] !== 'redeemed' || typeof record.body['verifier'] !== 'string' || !constantTimeEquals(digest(parts[1]!), record.body['verifier'])) return undefined;
    return (await resolveRecord(record.body, model, settled))?.principal;
  }

  return { approve, register, resolve,
    async deadline(c: Context): Promise<number | undefined> {
      if (await resolve(c, service.model()) === undefined) return undefined;
      const code = c.req.header(QUALIFICATION_DEVICE_HEADER)!.split('.')[0]!;
      const record = await read(code);
      return record === undefined ? undefined : Date.parse(record.expiresAt);
    },
  };
}

export type QualificationDevice = ReturnType<typeof createQualificationDevice>;
