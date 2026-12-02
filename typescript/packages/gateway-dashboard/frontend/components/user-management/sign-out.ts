// The shell's sign-out, decided apart from React so a test holds the shell to
// it. The page shows the person signed out only once the gateway has ended
// the session (and with it, its playground keys): a sign-out that did not get
// there leaves them signed in, and says so.

import type { SessionGuard } from '../../../src/session-guard.js';

/** What the shell shows of a sign-out as it goes. */
export interface SignOutView {
  /** One is on its way ("signing out…"), or no longer is. */
  pending(on: boolean): void;
  /** Why the gateway did not sign the person out, who is still signed in; null clears it as another try starts. */
  failed(message: string | null): void;
  /** The gateway ended the session: forget it and show the sign-in card. */
  signedOut(): void;
}

/**
 * One sign-out at a time: a second click while one is on its way does
 * nothing. `end` asks the gateway to end the session (`endSession`). Its
 * answer is dropped when the page has signed in again meanwhile (from the
 * re-entry dialog), since that is a new session, not the one it ended.
 */
export function createSignOut(guard: Pick<SessionGuard, 'current' | 'isCurrent'>, end: () => Promise<string | null>, view: SignOutView): () => Promise<void> {
  let pending = false;
  return async () => {
    if (pending) return;
    pending = true;
    const session = guard.current();
    view.pending(true);
    view.failed(null);
    let failure: string | null;
    try {
      failure = await end();
    } finally {
      pending = false;
      view.pending(false);
    }
    if (!guard.isCurrent(session)) return;
    if (failure === null) view.signedOut();
    else view.failed(failure);
  };
}
