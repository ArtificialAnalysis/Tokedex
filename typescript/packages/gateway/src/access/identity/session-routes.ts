// `/control/v1/sessions`: a signed-in person's own sessions, the list and
// the two ways to end them. Session-only rows, so a key (even one exchanged
// for a session) never reaches them; the gate has already resolved who is
// asking, and a session is always looked up under that principal, so another
// principal's session is the 404 an unknown one is.

import type { Context, Hono } from 'hono';
import { AccessApiError, type ControlPrincipal, type EntityId } from '../contract/index.js';
import { gateDecision } from '../control-gate.js';
import type { IdentityContext } from './context.js';
import { MASTER_SESSION_PARENT, sessionRecordId } from './sessions.js';

/** Whose sessions a principal's are: every master session shares one parent. */
export function sessionParentOf(principal: ControlPrincipal): string {
  switch (principal.kind) {
    case 'master':
      return MASTER_SESSION_PARENT;
    case 'management_key':
      return principal.keyId;
    case 'user':
      return principal.userId;
  }
}

function currentSessionOf(principal: ControlPrincipal): EntityId<'ses'> | null {
  return principal.via.method === 'session' ? principal.via.sessionId : null;
}

/**
 * Registered on the `/control/v1` app, so the paths are relative to it.
 * Ending a session through the session manager also ends its playground keys.
 */
export function registerSessionRoutes(app: Hono, identity: IdentityContext): void {
  const { sessions } = identity;

  function noStore(c: Context): void {
    c.header('Cache-Control', 'no-store');
  }

  app.get('/sessions', async (c) => {
    const { principal } = gateDecision(c);
    const current = currentSessionOf(principal);
    const views = await sessions.list(sessionParentOf(principal));
    noStore(c);
    return c.json({ object: 'list', data: views.map((view) => ({ ...view, current: view.id === current })) });
  });

  // Sign out everywhere else: the session asking stays signed in.
  app.delete('/sessions', async (c) => {
    const { principal } = gateDecision(c);
    const ended = await sessions.revokeOthers(sessionParentOf(principal), currentSessionOf(principal));
    for (const sessionId of ended) await identity.sessionRevoked(principal, sessionId, 'sign_out_all');
    noStore(c);
    return c.json({ object: 'session_revocation', revoked: ended });
  });

  app.delete('/sessions/:sessionId', async (c) => {
    const { principal } = gateDecision(c);
    const sessionId = c.req.param('sessionId');
    if (sessionRecordId(sessionId) === undefined || !(await sessions.revoke(sessionParentOf(principal), sessionId as EntityId<'ses'>))) {
      throw new AccessApiError('not_found', 'no such session');
    }
    await identity.sessionRevoked(principal, sessionId as EntityId<'ses'>, 'self');
    // Ending the session this request rides also removes its cookie.
    if (sessionId === currentSessionOf(principal)) c.header('Set-Cookie', sessions.clearCookie(c));
    noStore(c);
    return c.json({ object: 'session', id: sessionId, deleted: true });
  });
}
