// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */

// What a round trip that began signed in came back with (a step-up confirmed,
// or why it was refused), said on the page it was asked from, and only to
// the session it was asked by.

import { signInErrorMessage, type AuthFragment } from '../../../src/user-management/shared.js';
import type { PrincipalSummary, SessionView } from '../../../src/user-management/shared-dto.js';
import type { PendingStepUp } from './step-up.js';

/** What the page says, and the session it is said to. */
export interface ReturnNotice {
  readonly text: string;
  readonly error: boolean;
  readonly sessionId: string;
  readonly principal: PrincipalSummary;
}

export type ReturnNoticeEvent =
  | { readonly kind: 'dismissed' }
  /** Signed out, or the session refused or ended. */
  | { readonly kind: 'ended' }
  /** A session became the page's: a sign-in, a re-entry, or the restore at load. */
  | { readonly kind: 'established'; readonly sessionId: string | null }
  /** The live session was re-issued in place (a password step-up, a sign-out everywhere). */
  | { readonly kind: 'adopted'; readonly principal: PrincipalSummary | null };

export function samePrincipal(left: PrincipalSummary | null, right: PrincipalSummary | null): boolean {
  return left !== null && right !== null && left.kind === right.kind && left.id === right.id;
}

/**
 * What a page load that restored `restored` says about the fragment it
 * arrived with. Only a step-up round trip this tab started from this very
 * session (`pending`) is spoken of, and a confirmation only when the session
 * really was stepped up meanwhile: the callback steps up the session that
 * started it whatever cookie comes back, so the fragment proves nothing. Any
 * other arrival says nothing, as a signed-in page always did.
 */
export function returnNoticeFrom(
  fragment: AuthFragment | null,
  pending: PendingStepUp | null,
  restored: { readonly principal: PrincipalSummary | null; readonly session: SessionView | null },
  now: number,
): ReturnNotice | null {
  const { principal, session } = restored;
  if (pending === null || principal === null || session === null) return null;
  if (pending.sessionId !== session.id || pending.principalKind !== principal.kind || pending.principalId !== principal.id) return null;
  const bound = { sessionId: session.id, principal };
  if (fragment?.kind === 'step_up_confirmed') {
    const until = session.stepUpUntil === null ? NaN : Date.parse(session.stepUpUntil);
    const before = pending.stepUpUntil === null ? -Infinity : Date.parse(pending.stepUpUntil);
    return until > now && until > before ? { text: "Confirmed it's you. Make the change again.", error: false, ...bound } : null;
  }
  if (fragment?.kind !== 'auth_error') return null;
  const named = fragment.code.startsWith('reauth_') ? { provider: pending.provider } : {};
  return { text: signInErrorMessage(fragment.code, named), error: true, ...bound };
}

/** The notice once `event` happened: it is only ever said to the session it belongs to. */
export function returnNoticeAfter(notice: ReturnNotice | null, event: ReturnNoticeEvent): ReturnNotice | null {
  if (notice === null) return null;
  if (event.kind === 'established') return event.sessionId === notice.sessionId ? notice : null;
  if (event.kind === 'adopted') return event.principal === null || samePrincipal(event.principal, notice.principal) ? notice : null;
  return null;
}

/** Above any drawer or dialog, as the session-expired banner is, so it stays readable and can be dismissed. */
export function ReturnNoticeBanner({ notice, onDismiss }: { notice: ReturnNotice; onDismiss: () => void }) {
  return (
    <div className={`master-key-banner${notice.error ? '' : ' ok'}`} role={notice.error ? 'alert' : 'status'}>
      {notice.text}{' '}
      <button type="button" className="link-button" onClick={onDismiss}>
        Dismiss
      </button>
    </div>
  );
}
