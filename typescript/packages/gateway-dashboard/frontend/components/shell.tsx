import { useRouter } from 'next/router';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import * as client from '../../src/client.js';
import { createSessionGuard } from '../../src/session-guard.js';
import {
  navFor,
  navGroups,
  parseAuthFragment,
  parseReply,
  readAuthConfigProbe,
  type AuthConfigProbe,
  type AuthFragment,
} from '../../src/user-management/shared.js';
import type { AuthConfigView } from '../../src/user-management/shared-dto.js';
import { Frame, HomeCards, useThemePreference, type ThemeState } from './frame.js';
import { DocumentationLink } from './documentation-link.js';
import { Gateway, controlRefusal, useGateway } from './gateway.js';
import { UserManagementHome } from './user-management/home.js';
import { UserManagementShell } from './user-management/session-shell.js';
import { CatalogueReportBanner } from './catalogue-report-banner.js';

/** The master-key dashboard's sidebar: Configure, Observe and Access, with no workspaces. */
const LEGACY_NAV = navFor({ userManagement: null });
const LEGACY_GROUPS = navGroups(LEGACY_NAV, null);

type Probe =
  | { readonly state: 'probing' }
  | { readonly state: 'legacy'; readonly unreachable: boolean }
  | { readonly state: 'user-management'; readonly config: AuthConfigView; readonly fragment: AuthFragment | null };

/** What asking again found: only `absent` lets the master key be sent. */
type Reprobe = AuthConfigProbe['state'];

/** `GET /auth/v1/config`, read by `readAuthConfigProbe`. */
async function discover(): Promise<AuthConfigProbe> {
  let response: Response;
  try {
    response = await fetch('/auth/v1/config', { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
  } catch {
    return readAuthConfigProbe(null, undefined);
  }
  return readAuthConfigProbe(response.status, await response.json().catch(() => undefined));
}

/**
 * Which dashboard this gateway gets. With user management, the gateway
 * serves a sign-in discovery document and the dashboard signs in with a
 * session cookie. A gateway without user management (the Python and Rust
 * gateways) answers 404 there, and gets today's master-key dashboard,
 * unchanged.
 */
export function DashboardShell({ children }: { children: ReactNode }) {
  const theme = useThemePreference();
  const [probe, setProbe] = useState<Probe>({ state: 'probing' });
  useEffect(() => {
    // An invite, reset link or sign-in error is read from the fragment and
    // stripped from the address bar before any request is made.
    const fragment = parseAuthFragment(window.location.hash);
    if (fragment !== null) window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
    void discover().then((found) => {
      setProbe(found.state === 'user-management' ? { state: 'user-management', config: found.config, fragment } : { state: 'legacy', unreachable: found.state === 'unreachable' });
    });
  }, []);
  // A gateway whose discovery could not be read at load is asked again before
  // the master key is sent to it, and gets it only once it answers that it has
  // no user management: a user-management gateway that is down or failing is
  // never signed in to with the master-key dashboard.
  const reprobe = useCallback(async (): Promise<Reprobe> => {
    const found = await discover();
    if (found.state === 'user-management') setProbe({ state: 'user-management', config: found.config, fragment: null });
    else if (found.state === 'absent') setProbe({ state: 'legacy', unreachable: false });
    return found.state;
  }, []);
  if (probe.state === 'probing')
    return <main id="app-root" className={`login-page theme-${theme.theme}`}><p role="status">Checking sign-in…</p></main>;
  if (probe.state === 'user-management')
    return (
      <UserManagementShell config={probe.config} fragment={probe.fragment} theme={theme} onRediscover={reprobe}>
        {children}
      </UserManagementShell>
    );
  return (
    <MasterKeyShell
      bootReady={probe.state === 'legacy'}
      beforeValidate={probe.state === 'legacy' && probe.unreachable ? reprobe : undefined}
      theme={theme}
    >
      {children}
    </MasterKeyShell>
  );
}

/** The dashboard with user management off: the master key, kept for the browser session. */
function MasterKeyShell({
  children,
  bootReady,
  beforeValidate,
  theme: themeState,
}: {
  children: ReactNode;
  bootReady: boolean;
  beforeValidate: (() => Promise<Reprobe>) | undefined;
  theme: ThemeState;
}) {
  const router = useRouter();
  const theme = themeState.theme;
  const [masterKey, setMasterKey] = useState('');
  const [draft, setDraft] = useState('');
  const [ready, setReady] = useState(false);
  const [authState, setAuthState] = useState<'booting' | 'idle' | 'checking' | 'rejected' | 'connection' | 'authenticated'>('booting');
  const [sessionGuard] = useState(() => createSessionGuard());
  const [authSession, setAuthSession] = useState(() => sessionGuard.current());
  const [masterKeyRejected, setMasterKeyRejected] = useState(false);
  const [reentryOpen, setReentryOpen] = useState(false);
  const [reentryDraft, setReentryDraft] = useState('');
  const [reentryState, setReentryState] = useState<'idle' | 'checking' | 'rejected' | 'connection'>('idle');
  const loginInput = useRef<HTMLInputElement>(null);
  const reentryInput = useRef<HTMLInputElement>(null);
  const reentryDialog = useRef<HTMLFormElement>(null);
  const reentryLink = useRef<HTMLAnchorElement>(null);
  const reentryCancel = useRef<HTMLButtonElement>(null);
  const focusDashboardAfterReentry = useCallback(() => {
    requestAnimationFrame(() => {
      (
        document.querySelector<HTMLElement>(
          '.drawer-body input, .drawer-body textarea, .drawer-body select',
        ) ??
        document.querySelector<HTMLElement>('.page-head .btn-primary') ??
        document.querySelector<HTMLElement>('.sb-link')
      )?.focus();
    });
  }, []);
  const clearStoredKey = useCallback(() => {
    try {
      sessionStorage.removeItem('tokedex-master-key');
    } catch {
      /* Storage is optional; the in-memory login remains usable. */
    }
  }, []);
  const resetDashboard = useCallback(() => {
    setAuthSession(sessionGuard.current());
    setMasterKey('');
    setDraft('');
    setReady(false);
    setAuthState('idle');
    setMasterKeyRejected(false);
    setReentryOpen(false);
    setReentryDraft('');
    setReentryState('idle');
    clearStoredKey();
  }, [clearStoredKey, sessionGuard]);
  const signOut = useCallback(() => {
    sessionGuard.clear();
    resetDashboard();
  }, [resetDashboard, sessionGuard]);
  const validate = useCallback(
    async (candidate: string, reentry = false) => {
      const key = candidate.trim();
      if (!key) {
        if (reentry) {
          setReentryDraft('');
          setReentryState('rejected');
        } else signOut();
        return;
      }
      if (beforeValidate !== undefined && !reentry) {
        const found = await beforeValidate();
        if (found === 'user-management') return;
        if (found === 'unreachable') {
          setAuthState('connection');
          return;
        }
      }

      const attempt = sessionGuard.beginValidation(key);
      if (reentry) setReentryState('checking');
      else {
        setMasterKey('');
        setReady(false);
        setAuthState('checking');
      }
      try {
        const spec = client.withBearer(client.statusRequest(), key);
        const response = await fetch(spec.url, {
          method: spec.method,
          headers: spec.headers,
          signal: attempt.controller.signal,
        });
        const decision = sessionGuard.completeValidation(attempt, response.status);
        if (decision === 'obsolete') return;
        if (decision === 'accepted') {
          try {
            sessionStorage.setItem('tokedex-master-key', key);
          } catch {
            /* Storage is optional; retain this browser-memory session. */
          }
          setAuthSession(sessionGuard.current());
          setMasterKey(key);
          setDraft('');
          setReady(true);
          setAuthState('authenticated');
          setMasterKeyRejected(false);
          setReentryOpen(false);
          setReentryDraft('');
          setReentryState('idle');
          focusDashboardAfterReentry();
        } else if (decision === 'rejected') {
          if (reentry) {
            setReentryDraft('');
            setReentryState('rejected');
          } else {
            clearStoredKey();
            setDraft('');
            setAuthState('rejected');
          }
        } else {
          if (reentry) setReentryState('connection');
          else setAuthState('connection');
        }
      } catch {
        const decision = sessionGuard.completeValidation(attempt);
        if (decision === 'connection') {
          if (reentry) setReentryState('connection');
          else setAuthState('connection');
        }
      }
    },
    [beforeValidate, clearStoredKey, focusDashboardAfterReentry, sessionGuard, signOut],
  );
  const send = useCallback(
    async (spec: client.RequestSpec, signal?: AbortSignal) => {
      const session = authSession;
      if (!session.key || !sessionGuard.isCurrent(session))
        throw new DOMException('Authentication session ended', 'AbortError');
      const authed = client.withBearer(spec, session.key);
      // Keep the session abort attached for the entire response body lifetime:
      // Playground consumes streaming bodies after fetch resolves its headers.
      const requestSignal = sessionGuard.signalFor(session, signal);
      const response = await fetch(authed.url, {
        method: authed.method,
        headers: authed.headers,
        body: authed.body,
        signal: requestSignal,
      });
      const decision = sessionGuard.completeResponse(
        session,
        response.status,
        requestSignal,
      );
      if (decision === 'obsolete')
        throw new DOMException('Authentication session ended', 'AbortError');
      if (decision === 'rejected') setMasterKeyRejected(true);
      return response;
    },
    [authSession, sessionGuard],
  );
  const request = useCallback(
    async (spec: client.RequestSpec, signal?: AbortSignal) => {
      const session = authSession;
      if (!sessionGuard.isCurrent(session))
        throw new DOMException('Authentication session ended', 'AbortError');
      const response = await send(spec, signal);
      const text = await response.text();
      if (!sessionGuard.completeBody(session, signal))
        throw new DOMException('Authentication session ended', 'AbortError');
      if (!response.ok) throw controlRefusal(response.status, text);
      return parseReply(text).json;
    },
    [authSession, send, sessionGuard],
  );
  const sendInference = useCallback(
    async (spec: client.RequestSpec, token: string, signal?: AbortSignal) => {
      const session = authSession;
      if (!sessionGuard.isCurrent(session))
        throw new DOMException('Authentication session ended', 'AbortError');
      const authed = client.withBearer(spec, token);
      return fetch(authed.url, {
        method: authed.method,
        headers: authed.headers,
        body: authed.body,
        signal: sessionGuard.signalFor(session, signal),
      });
    },
    [authSession, sessionGuard],
  );
  useEffect(() => {
    if (!bootReady) return;
    try {
      const stored = sessionStorage.getItem('tokedex-master-key') ?? '';
      if (stored) {
        setDraft(stored);
        void validate(stored);
      }
      else setAuthState(beforeValidate === undefined ? 'idle' : 'connection');
    } catch {
      setAuthState(beforeValidate === undefined ? 'idle' : 'connection');
    }
  }, [bootReady]); // Initial restore validates the stored key before mounting the dashboard.
  useEffect(() => {
    if (authState === 'idle' || authState === 'rejected' || authState === 'connection')
      loginInput.current?.focus();
  }, [authState]);
  const cancelReentry = useCallback(() => {
    sessionGuard.cancelValidation();
    setReentryOpen(false);
    setReentryDraft('');
    setReentryState('idle');
    requestAnimationFrame(() => reentryLink.current?.focus());
  }, [sessionGuard]);
  useEffect(() => {
    if (!reentryOpen) return;
    const main = document.querySelector<HTMLElement>('.dashboard-content');
    const wasInert = main?.inert ?? false;
    if (main && !wasInert) main.inert = true;
    if (reentryState === 'checking') reentryCancel.current?.focus();
    else reentryInput.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      event.stopPropagation();
      if (event.key === 'Escape') {
        event.preventDefault();
        cancelReentry();
        return;
      }
      if (event.key !== 'Tab') return;
      const focusable = reentryDialog.current?.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      if (!focusable?.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!reentryDialog.current?.contains(document.activeElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      if (main && !wasInert) main.inert = false;
    };
  }, [cancelReentry, reentryOpen, reentryState]);
  const loginError =
    authState === 'rejected'
      ? 'The master key was rejected. Enter the current key and try again.'
      : authState === 'connection'
        ? 'The gateway could not be reached. Check that it is running, then try again.'
        : '';
  if (authState !== 'authenticated') {
    return (
      <div id="app">
        <main id="app-root" className={`login-page theme-${theme}`}>
          <form
            className="login-card"
            onSubmit={(event) => {
              event.preventDefault();
              void validate(draft);
            }}
          >
            <div className="login-brand">
              <span className="sb-brand-name">Tokedex</span>
            </div>
            <h1>Sign in</h1>
            <p>Enter the gateway master key.</p>
            <label className="field" htmlFor="master-key-input">
              <span className="field-label">Master key</span>
              <input
                autoFocus
                ref={loginInput}
                id="master-key-input"
                className="input"
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                aria-describedby="login-status"
                disabled={authState === 'booting'}
              />
            </label>
            <p id="login-status" role={loginError ? 'alert' : 'status'} aria-live="polite" className="login-status">
              {authState === 'booting' || authState === 'checking'
                ? 'Checking the gateway…'
                : loginError}
            </p>
            <button className="btn btn-primary" type="submit" disabled={authState === 'booting'}>
              Sign in
            </button>
            <p className="docs-context-links">
              <DocumentationLink slug="quickstart">Setup guide</DocumentationLink>
              <DocumentationLink slug="recover-access">Sign-in help</DocumentationLink>
            </p>
          </form>
        </main>
      </div>
    );
  }
  return (
    <Gateway.Provider
      value={{
        sessionKey: masterKey,
        authSignal: authSession.controller.signal,
        ready,
        send,
        request,
        sendInference,
        userManagement: null,
      }}
    >
      <Frame
        theme={themeState}
        entries={LEGACY_NAV}
        groups={LEGACY_GROUPS}
        pathname={router.pathname}
        onSignOut={signOut}
        status={masterKeyRejected ? 'rejected' : 'signed-in'}
        overlays={
          <>
            {masterKeyRejected && (
              <div className="master-key-banner" role="alert">
                Master key rejected.{' '}
                <a
                  ref={reentryLink}
                  href="#master-key-reentry"
                  onClick={(event) => {
                    event.preventDefault();
                    setReentryDraft('');
                    setReentryState('idle');
                    setReentryOpen(true);
                  }}
                >
                  Re-enter it.
                </a>
              </div>
            )}
            {reentryOpen && (
              <div className="reentry-backdrop">
                <form
                  id="master-key-reentry"
                  ref={reentryDialog}
                  className="login-card reentry-card"
                  role="dialog"
                  aria-modal="true"
                  aria-labelledby="reentry-title"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void validate(reentryDraft, true);
                  }}
                >
                  <h2 id="reentry-title">Re-enter master key</h2>
                  <p>Update this dashboard session without leaving the current page.</p>
                  <label className="field" htmlFor="reentry-master-key-input">
                    <span className="field-label">Master key</span>
                    <input
                      ref={reentryInput}
                      id="reentry-master-key-input"
                      className="input"
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      value={reentryDraft}
                      onChange={(event) => setReentryDraft(event.target.value)}
                      aria-describedby="reentry-status"
                      disabled={reentryState === 'checking'}
                    />
                  </label>
                  <p id="reentry-status" role={reentryState === 'idle' ? 'status' : 'alert'} aria-live="polite" className="login-status">
                    {reentryState === 'checking'
                      ? 'Checking the gateway…'
                      : reentryState === 'rejected'
                        ? 'The master key was rejected. Enter the current key and try again.'
                        : reentryState === 'connection'
                          ? 'The gateway could not be reached. Check that it is running, then try again.'
                          : 'The current page will stay open until you explicitly sign out.'}
                  </p>
                  <div className="reentry-actions">
                    <button className="btn btn-primary" type="submit" disabled={reentryState === 'checking'}>
                      Update key
                    </button>
                    <button ref={reentryCancel} className="btn btn-secondary" type="button" onClick={cancelReentry}>
                      Cancel
                    </button>
                  </div>
                </form>
              </div>
            )}
          </>
        }
      >
        {!masterKeyRejected && <CatalogueReportBanner />}
        {children}
      </Frame>
    </Gateway.Provider>
  );
}

export function Home() {
  const { userManagement } = useGateway();
  if (userManagement !== null) return <UserManagementHome />;
  const entries = LEGACY_NAV;
  return (
    <div id="page-home" className="page">
      <div className="welcome-card">
        <h2>Welcome to Tokedex</h2>
        <p>
          Your self-hostable LLM gateway. One API across providers, with keys,
          virtual keys, and a playground to test.
        </p>
      </div>
      <HomeCards entries={entries} />
    </div>
  );
}
