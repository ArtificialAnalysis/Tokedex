// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */

// The unread spend-alert count the sidebar's Alerts badge shows. It is read
// when the session is ready, when the window regains focus or the tab
// becomes visible again, and every minute while the tab is visible; never
// while it is hidden. An open inbox reads its alerts again with each of those
// re-checks, so it never says there is nothing new while the badge does. The
// gateway serves this read on a passive row, so the poll does not keep an
// idle session alive.
//
// Each read has its own AbortController, and a newer one cancels it. A
// replica without the route yet (404) or a principal without the permission
// (403) hides the badge quietly; only a 401 reads as the session expiring,
// which the shell decides for every request alike.

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ALERT_POLL_INTERVAL_MS, alertsRequests, needsPriceOf, parseAlertUnread, shouldPollAlerts, unreadAfterFailure, watchesUnpriced } from '../../../src/user-management/alerts.js';
import { controlRequests, parseUnpricedUsage } from '../../../src/user-management/shared.js';
import type { AlertUnreadView, UnpricedModelView } from '../../../src/user-management/shared-dto.js';
import { HttpError, useGateway } from '../gateway.js';
import { useRequiredUserManagement } from './features.js';
import { useWorkspaceScope } from './workspace-scope.js';
import { ALL_WORKSPACES } from '../../../src/user-management/workspaces.js';

export interface AlertsUnread extends AlertUnreadView {
  /** How many times the count was read again of its own accord (`watchAlertRechecks`); a page listing alerts reads them again with it. */
  readonly checks: number;
  /**
   * The models serving calls no price covers yet, for a reader who can set
   * one: each stays on the badge until it has a price. Install-wide, like
   * prices.
   */
  readonly needsPrice: readonly UnpricedModelView[];
  /** Read the count again now: after marking alerts read, say. */
  refresh(): void;
}

const NONE: AlertsUnread = { count: 0, capped: false, checks: 0, needsPrice: [], refresh: () => undefined };

/** What `watchAlertRechecks` listens to: the window, and the document whose visibility it reads. */
export interface AlertRecheckTargets {
  readonly window: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
  readonly document: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> & { readonly visibilityState: string };
}

/**
 * Calls `recheck` when the window regains focus, when the document is shown
 * again, and every `ALERT_POLL_INTERVAL_MS` while it is visible; never while
 * it is hidden. Answers the function that stops it.
 */
export function watchAlertRechecks(targets: AlertRecheckTargets, recheck: () => void): () => void {
  const onFocus = (): void => recheck();
  const onVisibility = (): void => {
    if (targets.document.visibilityState === 'visible') recheck();
  };
  const timer = setInterval(onVisibility, ALERT_POLL_INTERVAL_MS);
  targets.window.addEventListener('focus', onFocus);
  targets.document.addEventListener('visibilitychange', onVisibility);
  return () => {
    clearInterval(timer);
    targets.window.removeEventListener('focus', onFocus);
    targets.document.removeEventListener('visibilitychange', onVisibility);
  };
}

const Context = createContext<AlertsUnread>(NONE);

/** The unread count; nothing outside the provider (the master-key shell has no alerts). */
export function useAlertsUnread(): AlertsUnread {
  return useContext(Context);
}

export function AlertsUnreadProvider({ children }: { children: ReactNode }) {
  const { request, ready } = useGateway();
  const um = useRequiredUserManagement();
  const poll = ready && shouldPollAlerts(um.me);
  const [unread, setUnread] = useState<AlertUnreadView>({ count: 0, capped: false });
  const [needsPrice, setNeedsPrice] = useState<readonly UnpricedModelView[]>([]);
  const pricing = ready && watchesUnpriced(um.me);
  const [revision, setRevision] = useState(0);
  const [checks, setChecks] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const recheck = useCallback(() => setChecks((value) => value + 1), []);

  // The badge counts the selected workspace's alerts, as its inbox lists them.
  const scope = useWorkspaceScope();
  const scopeReady = scope === null || scope.id !== null;
  const workspaceId = scope === null || scope.id === null || scope.id === ALL_WORKSPACES ? undefined : scope.id;
  useEffect(() => {
    if (!poll || !scopeReady) {
      setUnread({ count: 0, capped: false });
      return;
    }
    const abort = new AbortController();
    request(alertsRequests.unreadCount(workspaceId), abort.signal).then(
      (json) => {
        if (!abort.signal.aborted) setUnread(parseAlertUnread(json));
      },
      (error: unknown) => {
        if (!abort.signal.aborted) setUnread((previous) => unreadAfterFailure(previous, error instanceof HttpError ? error.status : null));
      },
    );
    return () => abort.abort();
  }, [poll, scopeReady, workspaceId, request, revision, checks]);

  // Read with the count; a failed read keeps what was last read, as a price is set rarely.
  useEffect(() => {
    if (!pricing) {
      setNeedsPrice([]);
      return;
    }
    const abort = new AbortController();
    request(controlRequests.unpricedUsage(), abort.signal).then(
      (json) => {
        if (!abort.signal.aborted) setNeedsPrice(needsPriceOf(parseUnpricedUsage(json)));
      },
      () => undefined,
    );
    return () => abort.abort();
  }, [pricing, request, revision, checks]);

  useEffect(() => (poll || pricing ? watchAlertRechecks({ window, document }, recheck) : undefined), [poll, pricing, recheck]);

  const value = useMemo<AlertsUnread>(() => ({ ...unread, checks, needsPrice, refresh }), [unread, checks, needsPrice, refresh]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
