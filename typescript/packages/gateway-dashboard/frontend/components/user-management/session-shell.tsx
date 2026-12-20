// The dashboard with user management on: a session cookie instead of a
// stored key. The cookie is HttpOnly, so this page never holds a credential;
// it holds the session's CSRF token, which it sends on every unsafe request,
// and it learns who is signed in from the gateway.
//
// A refused request reads as "Your session expired", and signing in again
// from that dialog keeps the page when the same principal returns. A
// master-key session says so in a banner: once accounts exist it is for
// recovering access, and on a fresh install it opens the dashboard at once,
// with creating the first account a choice the banner and the Account page
// offer.

import { useRouter } from 'next/router';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import * as client from '../../../src/client.js';
import { quickStartSession } from '../../../src/quick-start.js';
import { createSessionGuard, type DashboardSession } from '../../../src/session-guard.js';
import { badgeLabel, badgeText } from '../../../src/user-management/alerts.js';
import {
  authRequests,
  controlRequests,
  initials,
  navGroups,
  parseProfile,
  parseRelease,
  parseReply,
  parseSessionEstablished,
  principalLabel,
  signInErrorMessage,
  withPersonSeen,
  type AuthFragment,
} from '../../../src/user-management/shared.js';
import type { AuthConfigView, PrincipalSummary, SessionEstablished } from '../../../src/user-management/shared-dto.js';
import { orgAdminOf, workspaceSwatch } from '../../../src/user-management/workspaces.js';
import { Frame, type ThemeState } from '../frame.js';
import { Gateway, controlRefusal, type GatewayContext, type UserManagementSession } from '../gateway.js';
import { accountDetail } from './account-detail.js';
import { AlertsUnreadProvider, useAlertsUnread } from './alerts-provider.js';
import { authFetch, endSession } from './auth-fetch.js';
import { CreateAccountCard } from './create-account.js';
import { UserManagementProvider, useNavEntries, useRequiredUserManagement } from './features.js';
import { KeysStillWorking } from './keys-still-working.js';
import { InviteAcceptCard, LoginCard, ResetPasswordCard } from './login-card.js';
import { Modal } from './modal.js';
import { PlaygroundKeysProvider } from './playground-keys.js';
import { QuickStartTokenProvider } from './quick-start.js';
import { createSignOut } from './sign-out.js';
import { returnNoticeAfter, returnNoticeFrom, ReturnNoticeBanner, samePrincipal, type ReturnNotice } from './return-notice.js';
import { clearStepUpPending, takeStepUpPending, type PendingStepUp } from './step-up.js';
import { forgetBindingDraft } from './workspaces/binding-draft.js';
import { SignOutFailedBanner } from './sign-out-failed.js';
import { useCapabilityRead } from './use-loaded.js';
import { useWorkspaceScope } from './workspace-scope.js';
import { ScopeSelector } from './scope-selector.js';
import { WorkspaceScopeProvider } from './workspaces/data.js';
import { CatalogueReportBanner } from '../catalogue-report-banner.js';
import { UpdateBanner } from '../update-banner.js';

const SESSION_MARKER = 'cookie';
const SOLO_BANNER_KEY = 'tokedex-um-solo-banner-dismissed';

type Phase =
  | { readonly kind: 'restoring' }
  | { readonly kind: 'signed-out'; readonly error: string }
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'invite'; readonly token: string }
  | { readonly kind: 'reset'; readonly token: string }
  | { readonly kind: 'signed-in' };

function readFlag(name: string): boolean {
  try {
    return localStorage.getItem(name) === '1';
  } catch {
    return false;
  }
}

function writeFlag(name: string): void {
  try {
    localStorage.setItem(name, '1');
  } catch {
    /* A preference; the page works without it. */
  }
}

export function UserManagementShell({
  config: discovered,
  fragment,
  theme,
  onRediscover,
  children,
}: {
  config: AuthConfigView;
  fragment: AuthFragment | null;
  theme: ThemeState;
  /** Reads `GET /auth/v1/config` again, for an account made since the page loaded. */
  onRediscover: () => Promise<unknown>;
  children: ReactNode;
}) {
  const router = useRouter();
  const [guard] = useState(() => createSessionGuard());
  const [authSession, setAuthSession] = useState<DashboardSession>(() => guard.current());
  const [principal, setPrincipal] = useState<PrincipalSummary | null>(null);
  const [phase, setPhase] = useState<Phase>(() =>
    fragment?.kind === 'invite' ? { kind: 'invite', token: fragment.token } : fragment?.kind === 'reset' ? { kind: 'reset', token: fragment.token } : { kind: 'restoring' },
  );
  const [expired, setExpired] = useState(false);
  const [quickStart, setQuickStart] = useState(() => ({ id: 0, ...quickStartSession(authSession.controller.signal) }));
  const [reentryOpen, setReentryOpen] = useState(false);
  // The master key chose to make the first account: its form shows in place of the dashboard.
  const [creatingAccount, setCreatingAccount] = useState(false);
  // Discovery is read again only when a sign-in card is about to show, so
  // once a person has signed in here (the first account was just made, or an
  // invite accepted) it is no longer a first run, whatever the last read said.
  const [personSeen, setPersonSeen] = useState(false);
  const config = useMemo(() => withPersonSeen(discovered, personSeen), [discovered, personSeen]);
  // How many times this session was re-issued in place (a step-up, a new password).
  const [generation, setGeneration] = useState(0);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutFailure, setSignOutFailure] = useState<string | null>(null);
  const [passwordReset, setPasswordReset] = useState(false);
  const csrf = useRef('');
  const initialError = fragment?.kind === 'auth_error' ? signInErrorMessage(fragment.code) : '';
  const [returnNotice, setReturnNotice] = useState<ReturnNotice | null>(null);
  // What this page load arrived with, for the session the load restores and
  // no other: undefined until it is read, null once that restore used it.
  const arrival = useRef<{ readonly fragment: AuthFragment | null; readonly pending: PendingStepUp | null } | null | undefined>(undefined);

  /** A sign-in, step-up or re-entry answered: make its session the live one. */
  const establish = useCallback(
    async (established: SessionEstablished, keepPage: boolean) => {
      // What a reset ended is said to the session it opened, never to a later one.
      setPasswordReset(false);
      let who = established.principal;
      csrf.current = established.csrfToken;
      if (who === null) {
        // A reply that names no principal hands over only the CSRF token; ask who it is.
        const reply = await authFetch(authRequests.session());
        who = reply.ok ? parseSessionEstablished(reply.json).principal : null;
      }
      const previous = principal;
      if (who?.kind === 'user') setPersonSeen(true);
      const session = guard.adopt(SESSION_MARKER);
      setAuthSession(session);
      setQuickStart((previous) => ({ id: previous.id + 1, ...quickStartSession(session.controller.signal) }));
      setPrincipal(who);
      setExpired(false);
      setSignOutFailure(null);
      setReentryOpen(false);
      setCreatingAccount(false);
      setPhase({ kind: 'signed-in' });
      setReturnNotice((notice) => returnNoticeAfter(notice, { kind: 'established', sessionId: established.session?.id ?? null }));
      if (keepPage && !samePrincipal(previous, who)) void router.push('/');
    },
    [guard, principal, router],
  );

  /** `rediscover`: read discovery again before the sign-in card shows, unless it was read just now, at load. */
  const restore = useCallback(
    async (rediscover = true) => {
      setPhase({ kind: 'restoring' });
      const arrived = arrival.current ?? null;
      arrival.current = null;
      try {
        const reply = await authFetch(authRequests.session());
        if (reply.ok) {
          const restored = parseSessionEstablished(reply.json);
          await establish(restored, false);
          if (arrived !== null) setReturnNotice(returnNoticeFrom(arrived.fragment, arrived.pending, restored, Date.now()));
        } else if (reply.status === 401) {
          // Signed out, the sign-in card says what came back.
          setReturnNotice((notice) => returnNoticeAfter(notice, { kind: 'ended' }));
          if (rediscover) await onRediscover();
          setPhase({ kind: 'signed-out', error: initialError });
        } else setPhase({ kind: 'unreachable' });
      } catch {
        setPhase({ kind: 'unreachable' });
      }
    },
    [establish, initialError, onRediscover],
  );

  useEffect(() => {
    // Forgotten at every load, whatever the page arrived with.
    if (arrival.current === undefined) arrival.current = { fragment, pending: takeStepUpPending() };
    if (phase.kind === 'restoring') void restore(false);
  }, []);

  // Signed out only once the gateway says so (`createSignOut`).
  const signOut = useMemo(() => {
    const run = createSignOut(guard, () => endSession(csrf.current), {
      pending: setSigningOut,
      failed: setSignOutFailure,
      signedOut() {
        guard.clear();
        csrf.current = '';
        setAuthSession(guard.current());
        setPrincipal(null);
        setExpired(false);
        setReentryOpen(false);
        setCreatingAccount(false);
        setReturnNotice((notice) => returnNoticeAfter(notice, { kind: 'ended' }));
        clearStepUpPending();
        forgetBindingDraft();
        setPhase({ kind: 'signed-out', error: '' });
        // An account may have been made elsewhere since the page loaded. The
        // card shows at once, and is mounted afresh if the answer differs.
        void onRediscover();
      },
    });
    return () => void run();
  }, [guard, onRediscover]);

  const send = useCallback(
    async (spec: client.RequestSpec, signal?: AbortSignal) => {
      const session = authSession;
      if (!session.key || !guard.isCurrent(session)) throw new DOMException('Authentication session ended', 'AbortError');
      const authed = client.withCsrf(spec, csrf.current);
      const requestSignal = guard.signalFor(session, signal);
      const response = await fetch(authed.url, {
        method: authed.method,
        headers: authed.headers,
        ...(authed.body === undefined ? {} : { body: authed.body }),
        signal: requestSignal,
        credentials: 'same-origin',
      });
      const decision = guard.completeResponse(session, response.status, requestSignal);
      if (decision === 'obsolete') throw new DOMException('Authentication session ended', 'AbortError');
      // A model call never rides the session: its refusal is that key's, not this session's.
      if (decision === 'rejected' && !spec.url.startsWith('/v1/')) {
        quickStart.expire();
        setExpired(true);
        setReturnNotice((notice) => returnNoticeAfter(notice, { kind: 'ended' }));
        clearStepUpPending();
      }
      return response;
    },
    [authSession, guard, quickStart],
  );

  const request = useCallback(
    async (spec: client.RequestSpec, signal?: AbortSignal) => {
      const session = authSession;
      if (!guard.isCurrent(session)) throw new DOMException('Authentication session ended', 'AbortError');
      const response = await send(spec, signal);
      const text = await response.text();
      if (!guard.completeBody(session, signal)) throw new DOMException('Authentication session ended', 'AbortError');
      if (!response.ok) throw controlRefusal(response.status, text);
      return parseReply(text).json;
    },
    [authSession, guard, send],
  );

  const sendInference = useCallback(
    async (spec: client.RequestSpec, token: string, signal?: AbortSignal) => {
      const session = authSession;
      if (!guard.isCurrent(session)) throw new DOMException('Authentication session ended', 'AbortError');
      const authed = client.withBearer(spec, token);
      return fetch(authed.url, {
        method: authed.method,
        headers: authed.headers,
        ...(authed.body === undefined ? {} : { body: authed.body }),
        signal: guard.signalFor(session, signal),
        credentials: 'omit',
      });
    },
    [authSession, guard],
  );

  const sessionView = useMemo<UserManagementSession | null>(
    () =>
      principal === null
        ? null
        : {
            config,
            principal,
            csrfToken: () => csrf.current,
            adopt(established) {
              csrf.current = established.csrfToken;
              setGeneration((value) => value + 1);
              if (established.principal !== null) setPrincipal(established.principal);
              setReturnNotice((notice) => returnNoticeAfter(notice, { kind: 'adopted', principal: established.principal }));
              // The master key made the first account in place (inviting someone): it is no longer a first run.
              if (established.principal?.kind === 'user') setPersonSeen(true);
            },
            signOut,
            createAccount: () => setCreatingAccount(true),
            rediscover: () => void onRediscover(),
          },
    [config, principal, signOut, onRediscover],
  );

  const gateway = useMemo<GatewayContext>(
    () => ({ sessionKey: authSession.key, authSignal: authSession.controller.signal, ready: phase.kind === 'signed-in', send, request, sendInference, userManagement: sessionView }),
    [authSession, phase.kind, send, request, sendInference, sessionView],
  );

  const page = (content: ReactNode) => (
    <div id="app">
      <main id="app-root" className={`login-page theme-${theme.theme}`}>
        {content}
      </main>
    </div>
  );

  if (phase.kind === 'invite' || phase.kind === 'reset') {
    const Card = phase.kind === 'invite' ? InviteAcceptCard : ResetPasswordCard;
    return page(
      <Card
        config={config}
        token={phase.token}
        onSignedIn={(session) => void establish(session, false).then(() => setPasswordReset(phase.kind === 'reset'))}
        onDone={() => void restore()}
      />,
    );
  }
  if (phase.kind === 'restoring' || phase.kind === 'unreachable') {
    return page(
      <div className="login-card um-login">
        <div className="login-brand">
          <span className="sb-brand-name">Tokedex</span>
        </div>
        <h1>Sign in</h1>
        <p role={phase.kind === 'unreachable' ? 'alert' : 'status'} aria-live="polite" className="login-status">
          {phase.kind === 'restoring' ? 'Checking the gateway…' : 'The gateway could not be reached. Check that it is running, then try again.'}
        </p>
        {phase.kind === 'unreachable' && (
          <button type="button" className="btn btn-primary" onClick={() => void restore()}>
            Try again
          </button>
        )}
      </div>,
    );
  }
  if (phase.kind === 'signed-out' || sessionView === null) {
    // Keyed on the first run, so a discovery that changes under it mounts a fresh card (its focus and open sections).
    return page(
      <LoginCard
        key={config.firstRun ? 'first-run' : 'sign-in'}
        config={config}
        initialError={phase.kind === 'signed-out' ? phase.error : ''}
        onSignedIn={(session) => void establish(session, false)}
      />,
    );
  }
  return (
    <Gateway.Provider value={gateway}>
      {creatingAccount && sessionView.principal.kind === 'master' ? (
        page(<CreateAccountCard config={config} csrfToken={() => csrf.current} onCreated={(session) => void establish(session, false)} onCancel={() => setCreatingAccount(false)} />)
      ) : (
        <UserManagementProvider session={sessionView} theme={theme.theme}>
          <WorkspaceScopeProvider>
          <PlaygroundKeysProvider generation={generation}>
            <QuickStartTokenProvider session={expired ? null : quickStart}>
            <AlertsUnreadProvider>
              <SessionFrame
                theme={theme}
                expired={expired}
                signingOut={signingOut}
                signOutFailure={signOutFailure}
                reentryOpen={reentryOpen}
                onReenter={() => {
                  setReentryOpen(true);
                  // An account made elsewhere is what ends a master session early.
                  void onRediscover();
                }}
                onCancelReentry={() => setReentryOpen(false)}
                onReentered={(session) => void establish(session, true)}
                onCreateAccount={() => setCreatingAccount(true)}
                passwordReset={passwordReset}
                onPasswordResetSeen={() => setPasswordReset(false)}
                returnNotice={returnNotice}
                onReturnNoticeSeen={() => setReturnNotice((notice) => returnNoticeAfter(notice, { kind: 'dismissed' }))}
              >
                {!expired && !signingOut && <CatalogueReportBanner />}
                {children}
              </SessionFrame>
            </AlertsUnreadProvider>
            </QuickStartTokenProvider>
          </PlaygroundKeysProvider>
          </WorkspaceScopeProvider>
        </UserManagementProvider>
      )}
    </Gateway.Provider>
  );
}

function SessionFrame({
  theme,
  expired,
  signingOut,
  signOutFailure,
  reentryOpen,
  onReenter,
  onCancelReentry,
  onReentered,
  onCreateAccount,
  passwordReset,
  onPasswordResetSeen,
  returnNotice,
  onReturnNoticeSeen,
  children,
}: {
  theme: ThemeState;
  expired: boolean;
  signingOut: boolean;
  signOutFailure: string | null;
  reentryOpen: boolean;
  onReenter: () => void;
  onCancelReentry: () => void;
  onReentered: (session: SessionEstablished) => void;
  onCreateAccount: () => void;
  /** This session began at a reset link: say what it ended, and what it left running. */
  passwordReset: boolean;
  onPasswordResetSeen: () => void;
  returnNotice: ReturnNotice | null;
  onReturnNoticeSeen: () => void;
  children: ReactNode;
}) {
  const router = useRouter();
  const um = useRequiredUserManagement();
  const [soloBannerDismissed, setSoloBannerDismissed] = useState(true);
  useEffect(() => setSoloBannerDismissed(readFlag(SOLO_BANNER_KEY)), []);
  const entries = useNavEntries();
  const scope = useWorkspaceScope();
  const groups = useMemo(
    () => navGroups(entries, { name: scope === null || scope.id === null ? 'Workspace' : scope.name, ...(scope?.id == null || scope.all ? {} : { swatch: workspaceSwatch(scope.id) }) }),
    [entries, scope],
  );
  const unread = useAlertsUnread();
  const unreadText = badgeText(unread, unread.needsPrice.length);
  const principal = um.principal;
  // The gateway marks a master-key session once accounts exist.
  const masterWithAccounts = principal.kind === 'master' && principal.breakGlass;
  const soloMaster = principal.kind === 'master' && !principal.breakGlass;
  // A master-key session among accounts reads whether an Owner is still live: once none is, it is offered a new first account.
  const profile = useCapabilityRead(principal.kind === 'user' || masterWithAccounts ? controlRequests.profile() : null, parseProfile);
  const ownerLapsed = masterWithAccounts && profile.value?.kind === 'master' && !profile.value.accountsExist;
  // Any signed-in principal may read which release this is; Help shows it, and an issue draft names it.
  const release = useCapabilityRead(controlRequests.release(), parseRelease);
  // A newer release is news for the people who can upgrade: org Owners and Admins, and the master key.
  const newer = release.value?.update.state === 'available' ? release.value.update.latest : null;
  const upgrade = samePrincipal(principal, um.me) && orgAdminOf(principal.kind, um.can) && !expired && !signingOut ? release.value : null;
  const managed = um.canInstallWide('identity.manage') && um.canInstallWide('catalogue.manage');
  const upgradeKey = JSON.stringify([upgrade?.version, newer, upgrade?.catalogueRevision, managed, principal.id]);
  return (
    <Frame
      theme={theme}
      entries={entries}
      groups={groups}
      scope={<ScopeSelector />}
      pathname={router.pathname}
      badges={unreadText === null ? undefined : { alerts: { text: unreadText, label: badgeLabel(unread, unread.needsPrice.length) } }}
      release={release.value}
      upgradeReview={upgrade && <UpdateBanner key={upgradeKey} release={upgrade} managed={managed} help />}
      onSignOut={um.session.signOut}
      status={expired ? 'expired' : signingOut ? 'signing-out' : 'signed-in'}
      account={{
        href: '/account/',
        label: principalLabel({ kind: principal.kind, name: principal.name }),
        // A name with no letters to take gets the icon, as a key does.
        initials: principal.kind === 'user' ? initials(principal.name) || null : null,
        detail: accountDetail(principal, profile.value, Date.now()),
      }}
      overlays={
        <>
          {returnNotice !== null && !expired && signOutFailure === null && <ReturnNoticeBanner notice={returnNotice} onDismiss={onReturnNoticeSeen} />}
          {signOutFailure !== null && <SignOutFailedBanner message={signOutFailure} onRetry={um.session.signOut} />}
          {expired && signOutFailure === null && (
            <div className="master-key-banner" role="alert">
              Your session expired.{' '}
              <a
                href="#session-reentry"
                onClick={(event) => {
                  event.preventDefault();
                  onReenter();
                }}
              >
                Sign in again.
              </a>
            </div>
          )}
          {reentryOpen && (
            <Modal title="Your session expired" subtitle="Sign in again to keep working on this page." onClose={onCancelReentry}>
              <LoginCard key={um.config.firstRun ? 'first-run' : 'sign-in'} config={um.config} reentry onSignedIn={onReentered} onCancel={onCancelReentry} />
            </Modal>
          )}
        </>
      }
    >
      {passwordReset && principal.kind === 'user' && principal.id !== null && (
        <div className="um-banners">
          <div className="um-banner" role="status">
            <span>
              Password set. Your other sessions and access tokens have ended. <KeysStillWorking holder={principal.id} self />
            </span>
            <button type="button" className="btn btn-ghost push-end" onClick={onPasswordResetSeen}>
              Dismiss
            </button>
          </div>
        </div>
      )}
      {router.pathname === '/' && newer !== null && upgrade && (
        <UpdateBanner key={upgradeKey} release={upgrade} managed={managed} />
      )}
      {(masterWithAccounts || (soloMaster && !soloBannerDismissed)) && (
        <div className="um-banners">
          {masterWithAccounts && (
            <div className="um-banner warn" role="status">
              <span>
                <strong>Using master key.</strong> Everything you do is recorded as the master key, not as a person. Use it to recover access, then sign in with your account for everyday work.
                {ownerLapsed && ' No account holds the Owner role any more: create one to make a new Owner.'}
              </span>
              {ownerLapsed && (
                <button type="button" className="btn btn-secondary push-end" onClick={onCreateAccount}>
                  Create account
                </button>
              )}
            </div>
          )}
          {soloMaster && !soloBannerDismissed && (
            <div className="um-banner" role="status">
              <span>
                <strong>Using master key.</strong> It has full access and isn't tied to a person. Create an account to sign in with a password, or to invite others.
              </span>
              <button type="button" className="btn btn-secondary push-end" onClick={onCreateAccount}>
                Create account
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  writeFlag(SOLO_BANNER_KEY);
                  setSoloBannerDismissed(true);
                }}
              >
                Dismiss
              </button>
            </div>
          )}
        </div>
      )}
      {children}
    </Frame>
  );
}
