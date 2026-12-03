// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */

// The sign-in card with user management on, driven by `GET /auth/v1/config`:
// identity providers, the password form, and the admin or master key under a
// disclosure. On a first run, before any account exists, the card is the
// master key, with a tooltip saying where an install keeps it; continuing with it
// opens the dashboard, which offers a user account from there. Invites and
// reset links arrive in the URL fragment and get their own cards; the fragment
// is read and stripped before any request, so their tokens never reach a
// server as part of a URL.

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import {
  authRequests,
  parseInviteInspect,
  parseResetInspect,
  parseSessionEstablished,
  passwordTooShort,
  signInErrorMessage,
} from '../../../src/user-management/shared.js';
import type { AuthConfigView, InviteInspectView, ResetInspectView, SessionEstablished } from '../../../src/user-management/shared-dto.js';
import { classifyAccessToken } from '../../../src/access-token-grammar.js';
import { DocumentationLink } from '../documentation-link.js';
import { authFetch, startSso, type AuthReply } from './auth-fetch.js';
import { NewPasswordField, PasswordInput, sentence } from './password-field.js';

const UNREACHABLE = 'The gateway could not be reached. Check that it is running, then try again.';

function replyError(reply: AuthReply, fallback?: string): string {
  // These say exactly what to change, in the gateway's own words.
  if ((reply.error.code === 'validation_failed' || reply.error.code === 'weak_password') && reply.error.message) return sentence(reply.error.message);
  if (reply.error.code === null && fallback !== undefined) return fallback;
  return signInErrorMessage(reply.error.code, { retryAfterSeconds: reply.error.retryAfterSeconds });
}

function CardHead({ title, children }: { title: string; children?: ReactNode }) {
  const host = typeof window === 'undefined' ? '' : window.location.host;
  return (
    <>
      <div className="login-brand">
        <span className="sb-brand-name">Tokedex</span>
      </div>
      <h1>{title}</h1>
      {host && <span className="login-host">{host}</span>}
      {children}
    </>
  );
}

/**
 * "Where do I find it?": a tooltip beside the first run's Master key label,
 * naming where each way of installing keeps the key. It shows while the
 * pointer rests on it or keyboard focus reaches it, and a tap opens it on a
 * touch screen; moving away, Escape, or a tap elsewhere closes it. Its text
 * also describes the button, for a screen reader.
 */
function MasterKeyTip({ id }: { id: string }) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const wrapper = useRef<HTMLDivElement>(null);
  const leaving = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const open = hovered || focused;
  useEffect(() => () => clearTimeout(leaving.current), []);
  useEffect(() => {
    if (!open) return;
    function close() {
      clearTimeout(leaving.current);
      setHovered(false);
      setFocused(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') close();
    }
    function onPointer(event: PointerEvent) {
      if (!wrapper.current?.contains(event.target as Node)) close();
    }
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointer);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointer);
    };
  }, [open]);
  return (
    <div
      ref={wrapper}
      className="login-key-tip-wrap"
      onMouseEnter={() => {
        clearTimeout(leaving.current);
        setHovered(true);
      }}
      // A moment's grace, so the pointer can cross from the button into the tip.
      onMouseLeave={() => {
        leaving.current = setTimeout(() => setHovered(false), 150);
      }}
      onFocus={(event) => {
        if ((event.target as Element).matches(':focus-visible')) setFocused(true);
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
      }}
    >
      <button type="button" className="login-key-tip-toggle" aria-describedby={id} onClick={() => setHovered(true)}>
        <span className="info-icon" aria-hidden="true">
          i
        </span>
        Where do I find it?
      </button>
      <div id={id} role="tooltip" className="login-key-tip" hidden={!open}>
        <ul>
          <li>
            <strong>Quick start</strong> (Docker with <code>docker compose up --no-build</code> or Node with <code>pnpm start</code>):
            <ul>
              <li>Printed in the terminal you ran it in, once the gateway is up.</li>
              <li>For Node, it is also copied to your clipboard when a clipboard tool is available.</li>
              <li>
                For Docker, run <code>docker compose logs gateway</code> to see the startup notice again.
              </li>
              <li>
                The saved key is the <code>master-key</code> file in the gateway state directory, normally <code>~/.tokedex</code> for Node. A supplied <code>TOKEDEX_MASTER_KEY</code> takes precedence.
              </li>
            </ul>
          </li>
          <li>
            <strong>Your own Docker, Compose or Kubernetes setup</strong>: the <code>TOKEDEX_MASTER_KEY</code> value you gave the gateway. The gateway never prints it in its logs.
          </li>
        </ul>
        <DocumentationLink slug="quickstart">Setup guide</DocumentationLink>
      </div>
    </div>
  );
}

function Status({ id, error, idle, errorTitle = 'Unable to continue' }: { id: string; error: string; idle?: string; errorTitle?: string }) {
  return (
    <div id={id} role={error ? 'alert' : 'status'} aria-live="polite" className={error ? 'login-status login-error' : 'login-status notice'}>
      {error ? (
        <>
          <svg className="login-error-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m10.3 3.8-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3.2l-8-14a2 2 0 0 0-3.4 0Z" />
            <path d="M12 9v4m0 4h.01" />
          </svg>
          <div className="login-error-content">
            <strong className="login-error-title">{errorTitle}</strong>
            <p className="login-error-message">{error}</p>
          </div>
        </>
      ) : idle || ''}
    </div>
  );
}

/**
 * The sign-in methods. `onSignedIn` receives the new session (its CSRF token
 * and principal); the cookie itself never passes through this page.
 */
export function LoginCard({
  config,
  onSignedIn,
  initialError = '',
  reentry = false,
  onCancel,
}: {
  config: AuthConfigView;
  onSignedIn: (session: SessionEstablished) => void;
  initialError?: string;
  /** "Your session expired": the same methods, inside a dialog. */
  reentry?: boolean;
  onCancel?: () => void;
}) {
  const id = useId();
  const providers = config.methods.filter((method) => method.type === 'oidc');
  const password = config.methods.find((method) => method.type === 'password');
  const bearer = config.methods.find((method) => method.type === 'bearer');
  // The key field names only the master key. An admin key (`tokedex_mk_…`) is
  // still accepted in it, but the card does not ask for one.
  const firstRun = config.firstRun;
  const [email, setEmail] = useState('');
  const [secret, setSecret] = useState('');
  const [key, setKey] = useState('');
  const [error, setError] = useState(initialError);
  const [pending, setPending] = useState<'' | 'password' | 'key' | 'sso'>('');
  const [keyOpen, setKeyOpen] = useState(providers.length === 0 && password === undefined);
  const keyInput = useRef<HTMLInputElement>(null);
  const firstInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!reentry) (firstRun ? keyInput : firstInput).current?.focus();
  }, [reentry, firstRun]);

  const showKeyTip = firstRun && !reentry;

  async function signIn(kind: 'password' | 'key') {
    if (pending) return;
    if (kind === 'key') {
      const family = classifyAccessToken(key.trim());
      if (family === 'ik' || family === 'vk') {
        setError("That's an API key. API keys call models; sign in with the master key instead.");
        setKey('');
        return;
      }
    }
    setPending(kind);
    setError('');
    try {
      const reply = await authFetch(kind === 'password' ? authRequests.passwordLogin(email.trim(), secret) : authRequests.exchange(key.trim()));
      if (!reply.ok) {
        setError(kind === 'key' && reply.error.code === 'invalid_credentials' ? 'That key was not accepted. Check it and try again.' : replyError(reply));
        if (kind === 'key') setKey('');
        else setSecret('');
        return;
      }
      setSecret('');
      setKey('');
      onSignedIn(parseSessionEstablished(reply.json));
    } catch {
      setError(UNREACHABLE);
    } finally {
      setPending('');
    }
  }

  async function sso(providerId: string) {
    setPending('sso');
    setError('');
    const problem = await startSso(providerId, 'login', { returnTo: window.location.pathname + window.location.search });
    if (problem !== null) {
      setError(problem);
      setPending('');
    }
  }

  const passwordForm = password !== undefined && (
    <form
      className="stack"
      aria-label="Sign in with email and password"
      onSubmit={(event) => {
        event.preventDefault();
        void signIn('password');
      }}
    >
      <label className="field" htmlFor={`${id}-email`}>
        <span className="field-label">Email</span>
        <input ref={firstInput} id={`${id}-email`} className="input" type="email" autoComplete="username" value={email} onChange={(event) => setEmail(event.target.value)} />
      </label>
      <div className="field">
        <label className="field-label" htmlFor={`${id}-password`}>
          Password
        </label>
        <PasswordInput id={`${id}-password`} autoComplete="current-password" value={secret} onChange={setSecret} />
      </div>
      <button className="btn btn-primary" type="submit" disabled={pending !== '' || email.trim() === '' || secret === ''}>
        {pending === 'password' ? 'Signing in…' : 'Sign in'}
      </button>
    </form>
  );

  const keyForm = (
    <form
      className="stack"
      aria-label="Sign in with a key"
      onSubmit={(event) => {
        event.preventDefault();
        void signIn('key');
      }}
    >
      <div className="field">
        <div className="login-key-label">
          <label className="field-label" htmlFor={`${id}-key`}>
            Master key
          </label>
          {showKeyTip && <MasterKeyTip id={`${id}-key-tip`} />}
        </div>
        <input
          ref={keyInput}
          id={`${id}-key`}
          className="input mono"
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={key}
          onChange={(event) => setKey(event.target.value)}
        />
      </div>
      <button className="btn btn-primary" type="submit" disabled={pending !== '' || key.trim() === ''}>
        {pending === 'key' ? 'Checking…' : firstRun ? 'Continue with master key' : 'Sign in with master key'}
      </button>
      <p className="login-recovery notice">
        Lost the master key?{' '}
        <DocumentationLink slug="recover-access" anchor="the-master-key-is-lost-or-mismatched">
          See how to recover access
        </DocumentationLink>
      </p>
    </form>
  );

  const providerButtons = providers.map((provider) => (
    <button key={provider.id} type="button" className="btn btn-secondary" disabled={pending !== ''} onClick={() => void sso(provider.id)}>
      Continue with {provider.displayName}
    </button>
  ));

  return (
    <div className={reentry ? 'login-reentry' : 'login-card um-login'}>
      {!reentry && (
        <CardHead title="Sign in to Tokedex">
          {firstRun && error === '' && <p>Enter the master key from your install.</p>}
        </CardHead>
      )}
      <Status id={`${id}-status`} error={error} errorTitle="Couldn’t sign in" idle={pending === 'sso' ? 'Opening your identity provider…' : ''} />
      {firstRun ? (
        // The master key, nothing in its way. Providers stay open: one that
        // makes accounts at sign-in, or holds an invite for this person, works
        // already. The password form has nobody to sign in yet, so it waits.
        <div className="login-methods">
          {bearer !== undefined && keyForm}
          {providers.length > 0 && <div className="login-divider">or</div>}
          {providerButtons}
        </div>
      ) : (
        <div className="login-methods">
          {providerButtons}
          {providers.length > 0 && password !== undefined && <div className="login-divider">or</div>}
          {password !== undefined && !password.breakGlassOnly && passwordForm}
          {password !== undefined && password.breakGlassOnly && (
            <details className="disclosure">
              <summary>Emergency sign-in with a password</summary>
              {passwordForm}
            </details>
          )}
          {bearer !== undefined && (
            <details
              className="disclosure"
              open={keyOpen}
              onToggle={(event) => {
                const open = (event.currentTarget as HTMLDetailsElement).open;
                setKeyOpen(open);
                if (open) requestAnimationFrame(() => keyInput.current?.focus());
              }}
            >
              <summary>Use the master key</summary>
              <p className="field-hint">Use the master key for administrator access.</p>
              {keyForm}
            </details>
          )}
        </div>
      )}
      {!firstRun && password !== undefined && <p className="login-foot">Forgot your password? Ask an admin or use the master key.</p>}
      {!reentry && (
        <p className="docs-context-links">
          <DocumentationLink slug="quickstart">Setup guide</DocumentationLink>
          <DocumentationLink slug="recover-access">Sign-in help</DocumentationLink>
        </p>
      )}
      {reentry && onCancel !== undefined && (
        <div className="reentry-actions">
          <button type="button" className="btn btn-secondary" onClick={onCancel}>
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}

function useInspected<T>(load: () => Promise<AuthReply>, parse: (json: unknown) => T): { readonly value: T | null; readonly error: string } {
  const [state, setState] = useState<{ value: T | null; error: string }>({ value: null, error: '' });
  useEffect(() => {
    let live = true;
    load().then(
      (reply) => {
        if (!live) return;
        setState(reply.ok ? { value: parse(reply.json), error: '' } : { value: null, error: replyError(reply) });
      },
      () => live && setState({ value: null, error: UNREACHABLE }),
    );
    return () => {
      live = false;
    };
  }, []);
  return state;
}

/** `#invite=`: who invited you, and a way to accept by password or through a provider. */
export function InviteAcceptCard({ config, token, onSignedIn, onDone }: { config: AuthConfigView; token: string; onSignedIn: (session: SessionEstablished) => void; onDone: () => void }) {
  const id = useId();
  const invite = useInspected<InviteInspectView>(() => authFetch(authRequests.inviteInspect(token)), parseInviteInspect);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [secret, setSecret] = useState('');
  const [error, setError] = useState('');
  const [passwordError, setPasswordError] = useState('');
  const [pending, setPending] = useState(false);
  async function accept() {
    if (pending || invite.value === null) return;
    setPending(true);
    setError('');
    setPasswordError('');
    try {
      const reply = await authFetch(authRequests.inviteAccept({ token, displayName: name.trim(), password: secret, ...(invite.value.emailLocked ? {} : { email: email.trim() }) }));
      if (!reply.ok) {
        if (reply.error.param === 'password') setPasswordError(replyError(reply));
        else setError(replyError(reply));
        return;
      }
      onSignedIn(parseSessionEstablished(reply.json));
    } catch {
      setError(UNREACHABLE);
    } finally {
      setPending(false);
    }
  }
  const value = invite.value;
  return (
    <div className="login-card um-login">
      <CardHead title="You're invited">
        {value !== null && (
          <p>
            {value.inviter} invited you to this gateway{value.targetLabel ? ` as ${value.targetLabel}` : ''}. The invite works until {new Date(value.expiresAt).toLocaleString()}.
          </p>
        )}
      </CardHead>
      <Status id={`${id}-status`} error={invite.error || error} idle={value === null && !invite.error ? 'Checking the invite…' : ''} />
      {value !== null && (
        <div className="login-methods">
          {value.providers.map((provider) => (
            <button
              key={provider.id}
              type="button"
              className="btn btn-secondary"
              onClick={() => void startSso(provider.id, 'invite', { inviteToken: token, returnTo: '/' }).then((problem) => problem !== null && setError(problem))}
            >
              Continue with {provider.displayName}
            </button>
          ))}
          {value.providers.length > 0 && value.password && <div className="login-divider">or</div>}
          {value.password && (
            <form
              className="stack"
              onSubmit={(event) => {
                event.preventDefault();
                void accept();
              }}
            >
              <label className="field" htmlFor={`${id}-name`}>
                <span className="field-label">Your name</span>
                <input id={`${id}-name`} className="input" autoComplete="name" value={name} onChange={(event) => setName(event.target.value)} />
              </label>
              <label className="field" htmlFor={`${id}-email`}>
                <span className="field-label">Email</span>
                <input
                  id={`${id}-email`}
                  className="input"
                  type="email"
                  autoComplete="username"
                  value={value.emailLocked ? value.email ?? '' : email}
                  readOnly={value.emailLocked}
                  onChange={(event) => setEmail(event.target.value)}
                />
              </label>
              <NewPasswordField label="Choose a password" config={config} value={secret} onChange={setSecret} more="A few unrelated words make a strong one." error={passwordError} />
              <button className="btn btn-primary" type="submit" disabled={pending || name.trim() === '' || secret === '' || passwordTooShort(config, secret) || (!value.emailLocked && email.trim() === '')}>
                {pending ? 'Creating your account…' : 'Accept and sign in'}
              </button>
            </form>
          )}
        </div>
      )}
      <button type="button" className="link-button" onClick={onDone}>
        Go to the sign-in page instead
      </button>
    </div>
  );
}

/** `#reset=`: set a new password; the link signs the person in and ends every other session. */
export function ResetPasswordCard({ config, token, onSignedIn, onDone }: { config: AuthConfigView; token: string; onSignedIn: (session: SessionEstablished) => void; onDone: () => void }) {
  const id = useId();
  const reset = useInspected<ResetInspectView>(() => authFetch(authRequests.resetInspect(token)), parseResetInspect);
  const [secret, setSecret] = useState('');
  const [repeat, setRepeat] = useState('');
  const [error, setError] = useState('');
  const [passwordError, setPasswordError] = useState('');
  const [pending, setPending] = useState(false);
  async function complete() {
    if (pending) return;
    setError('');
    setPasswordError('');
    if (secret !== repeat) {
      setError('The two passwords do not match.');
      return;
    }
    setPending(true);
    try {
      const reply = await authFetch(authRequests.resetComplete(token, secret));
      if (!reply.ok) {
        if (reply.error.param === 'password') setPasswordError(replyError(reply));
        else setError(replyError(reply));
        return;
      }
      onSignedIn(parseSessionEstablished(reply.json));
    } catch {
      setError(UNREACHABLE);
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="login-card um-login">
      <CardHead title="Set a new password">
        {reset.value !== null && <p>For {reset.value.emailMasked}. Signing in with it ends every other session and access token of this account.</p>}
      </CardHead>
      <Status id={`${id}-status`} error={reset.error || error} idle={reset.value === null && !reset.error ? 'Checking the link…' : ''} />
      {reset.value !== null && (
        <form
          className="stack"
          onSubmit={(event) => {
            event.preventDefault();
            void complete();
          }}
        >
          <NewPasswordField label="New password" config={config} value={secret} onChange={setSecret} more="A few unrelated words make a strong one." error={passwordError} />
          <div className="field">
            <label className="field-label" htmlFor={`${id}-repeat`}>
              The same password again
            </label>
            <PasswordInput id={`${id}-repeat`} autoComplete="new-password" value={repeat} onChange={setRepeat} />
          </div>
          <button className="btn btn-primary" type="submit" disabled={pending || secret === '' || repeat === '' || passwordTooShort(config, secret)}>
            {pending ? 'Saving…' : 'Set password and sign in'}
          </button>
        </form>
      )}
      <button type="button" className="link-button" onClick={onDone}>
        Go to the sign-in page instead
      </button>
    </div>
  );
}
