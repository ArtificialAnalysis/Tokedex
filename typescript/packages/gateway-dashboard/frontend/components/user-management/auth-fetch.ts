// Calls to the sign-in plane (`/auth/v1`). They sit outside the shell's
// session handling on purpose: most happen before anyone is signed in, and a
// refused sign-in is an answer to show, never a session that expired.

import type { RequestSpec } from '../../../src/client.js';
import { CSRF_HEADER } from '../../../src/client.js';
import { authRequests, parseReply, signInErrorMessage, type ApiErrorView, type OidcIntent } from '../../../src/user-management/shared.js';

export interface AuthReply {
  readonly ok: boolean;
  readonly status: number;
  readonly json: unknown;
  readonly error: ApiErrorView;
}

/**
 * One `/auth/v1` request. The browser sends the session cookie and this
 * page's Origin; a signed-in caller adds its CSRF token, which the plane
 * requires of every unsafe request that rides a cookie.
 */
export async function authFetch(spec: RequestSpec, csrfToken?: string): Promise<AuthReply> {
  const headers: Record<string, string> = { ...spec.headers };
  if (csrfToken !== undefined && spec.method !== 'GET') headers[CSRF_HEADER] = csrfToken;
  const response = await fetch(spec.url, { method: spec.method, headers, ...(spec.body === undefined ? {} : { body: spec.body }), credentials: 'same-origin' });
  // A body that cannot be read is answered as an empty one.
  const { json, error } = parseReply(await response.text().catch(() => ''));
  return { ok: response.ok, status: response.status, json, error };
}

/**
 * Sign out on the gateway. Only the gateway can end the session: the cookie
 * is HttpOnly, so until it answers, the next page load signs the same person
 * back in (and the session's playground keys still work). Resolves to null
 * once the session is over, a 401 included (it names no live session), or to
 * what to tell the person, who is still signed in.
 */
export async function endSession(csrfToken: string): Promise<string | null> {
  let reply: AuthReply;
  try {
    reply = await authFetch(authRequests.logout(), csrfToken);
  } catch {
    return 'Sign-out did not reach the gateway, so you are still signed in. Check that it is running.';
  }
  if (reply.ok || reply.status === 401) return null;
  return `The gateway did not sign you out (${reply.status}: ${reply.error.message}), so you are still signed in.`;
}

/**
 * Hand the browser to an identity provider. The gateway answers with the
 * provider's authorize URL and keeps the transaction in a sealed cookie; the
 * provider brings the browser back to the gateway's callback, which lands on
 * `returnTo` (or `#auth_error=` with a code). Resolves to an error message
 * only when the round trip could not start.
 */
export async function startSso(
  providerId: string,
  intent: OidcIntent,
  options: { readonly csrfToken?: string; readonly returnTo?: string; readonly inviteToken?: string } = {},
): Promise<string | null> {
  try {
    const reply = await authFetch(
      authRequests.oidcStart(providerId, intent, {
        ...(options.returnTo === undefined ? {} : { returnTo: options.returnTo }),
        ...(options.inviteToken === undefined ? {} : { inviteToken: options.inviteToken }),
      }),
      options.csrfToken,
    );
    const url = (reply.json as { authorizeUrl?: unknown } | null)?.authorizeUrl;
    if (!reply.ok || typeof url !== 'string') return signInErrorMessage(reply.error.code);
    window.location.assign(url);
    return null;
  } catch {
    return 'The gateway could not be reached. Check that it is running, then try again.';
  }
}
