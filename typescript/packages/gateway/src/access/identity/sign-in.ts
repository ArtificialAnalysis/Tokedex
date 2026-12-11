// The last step every sign-in shares: a fresh session, the activity record,
// and the journal. A sign-in the journal cannot record (`local-required`) is
// ended and refused, so no one is ever signed in without a trace. The
// session is bound to the person as the sign-in proved them (sessions.ts says
// how), so a reset or anything else that moved their `authEpoch` since
// refuses it.

import type { Context } from 'hono';
import type { ControlAuthSucceededMethod } from '@tokedex/gateway-dashboard/control-events';
import type { UserRecord } from '../contract/index.js';
import type { IdentityContext } from './context.js';
import type { IssuedSession, SessionStamp, SessionSubject } from './sessions.js';

export interface CompletedSignIn {
  readonly issued: IssuedSession;
  /** Failed password attempts since the previous sign-in, shown once. */
  readonly failedSinceLastSignIn: number;
  /**
   * For a sign-in that proved the password (or set it with a single-use
   * link): the `Set-Cookie` value that makes this browser a known device for
   * the person's password sign-ins, so strangers guessing at the same address
   * never slow them (`SignInThrottle`). Null for any other sign-in.
   */
  readonly knownDevice: string | null;
}

const PASSWORD_METHODS: ReadonlySet<ControlAuthSucceededMethod> = new Set(['password', 'invite', 'reset']);

/**
 * A fresh session, journaled as a sign-in: one the journal cannot record is
 * ended and the error rethrown. The session exchange and the first account
 * sign in with this alone; a person's other sign-ins through `completeSignIn`.
 */
export async function issueJournaledSession(
  ctx: IdentityContext,
  c: Context,
  subject: SessionSubject,
  method: ControlAuthSucceededMethod,
  options: { readonly providerId?: string } & SessionStamp = {},
): Promise<IssuedSession> {
  const issued = await ctx.sessions.issue(c, subject, method, {
    ...(options.authenticatedAt === undefined ? {} : { authenticatedAt: options.authenticatedAt }),
    ...(options.login === undefined ? {} : { login: options.login }),
  });
  try {
    await ctx.signedIn(issued.principal, method, options.providerId);
  } catch (error) {
    await ctx.sessions.revoke(issued.parentId, issued.sessionId);
    throw error;
  }
  return issued;
}

export async function completeSignIn(
  ctx: IdentityContext,
  c: Context,
  user: Pick<UserRecord, 'id' | 'authEpoch'>,
  method: ControlAuthSucceededMethod,
  options: { readonly providerId?: string; readonly authoritativeSso?: boolean; readonly identity?: string } & SessionStamp = {},
): Promise<CompletedSignIn> {
  const userId = user.id;
  const issued = await issueJournaledSession(ctx, c, { kind: 'user', userId, authEpoch: user.authEpoch }, method, options);
  const failedSinceLastSignIn = await ctx.activity.signedIn(userId, method, { authoritativeSso: options.authoritativeSso === true, ...(options.identity === undefined ? {} : { identity: options.identity }) }).catch((error: unknown) => {
    ctx.warn(`[tokedex] a sign-in could not be noted in the activity record: ${error instanceof Error ? error.message : String(error)}`);
    return 0;
  });
  const email = ctx.user(userId)?.email;
  const knownDevice = PASSWORD_METHODS.has(method) && email !== undefined ? ctx.throttle.knownDeviceCookie(c, email) : null;
  return { issued, failedSinceLastSignIn, knownDevice };
}
