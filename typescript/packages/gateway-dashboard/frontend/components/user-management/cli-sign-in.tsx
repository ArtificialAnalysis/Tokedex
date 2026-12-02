// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import { useState } from 'react';
import { HttpError, useGateway } from '../gateway.js';
import { useRequiredUserManagement } from './features.js';

/** A sign-in request as the approval page shows it, read from `/auth/v1/cli-sign-in/lookup`. */
export interface CliSignInRequestView {
  readonly userCode: string;
  /** What the CLI calls itself: its own claim, never verified. */
  readonly name: string;
  readonly startedAt: string;
  /** The network the CLI asked from (a /24 or /48), when the gateway could tell. */
  readonly startedFrom: string | null;
  /** Whether that is this browser's network; null when either is unknown. */
  readonly sameNetwork: boolean | null;
  readonly tokenLifetimeDays: number;
  /** Why it cannot be approved, when it cannot: the gateway's own words. */
  readonly refusal: { readonly code: string; readonly message: string } | null;
}

const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The lookup reply, or null when it is not one. */
export function parseCliSignInRequest(value: unknown): CliSignInRequestView | null {
  if (!record(value) || value['object'] !== 'cli_sign_in_request') return null;
  const { userCode, name, startedAt, startedFrom, sameNetwork, tokenLifetimeDays, refusal } = value;
  if (typeof userCode !== 'string' || typeof name !== 'string' || typeof startedAt !== 'string' || typeof tokenLifetimeDays !== 'number') return null;
  if (startedFrom !== null && typeof startedFrom !== 'string') return null;
  if (sameNetwork !== null && typeof sameNetwork !== 'boolean') return null;
  if (refusal !== null && !(record(refusal) && typeof refusal['code'] === 'string' && typeof refusal['message'] === 'string')) return null;
  return { userCode, name, startedAt, startedFrom, sameNetwork, tokenLifetimeDays, refusal: refusal === null ? null : { code: refusal['code'] as string, message: refusal['message'] as string } };
}

/** What a person types, as the gateway reads it: eight letters, the dash and case optional. */
export function cliSignInCodeComplete(raw: string): boolean {
  return /^[BCDFGHJKLMNPQRSTVWXZ]{8}$/u.test(raw.replace(/[\s-]/gu, '').toUpperCase());
}

function minutesAgo(iso: string, now: number): string {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  return minutes === 0 ? 'just now' : minutes === 1 ? 'a minute ago' : `${minutes} minutes ago`;
}

/** The request the person is about to approve: who asks, from where, and what they would get. */
export function CliSignInRequestCard({ request, who, now, busy, onApprove, onDeny }: {
  readonly request: CliSignInRequestView;
  readonly who: string;
  readonly now: number;
  readonly busy: boolean;
  readonly onApprove: () => void;
  readonly onDeny: () => void;
}) {
  const days = request.tokenLifetimeDays === 1 ? '1 day' : `${request.tokenLifetimeDays} days`;
  return <div className="stack cli-sign-in-request">
    <dl className="cli-sign-in-facts">
      <dt>Code</dt><dd className="mono">{request.userCode}</dd>
      <dt>The CLI calls itself</dt><dd>{request.name}</dd>
      <dt>Asked</dt><dd>{minutesAgo(request.startedAt, now)}{request.startedFrom === null ? '' : `, from ${request.startedFrom}`}</dd>
      <dt>Signs in as</dt><dd>{who}</dd>
      <dt>Lasts</dt><dd>{days}</dd>
    </dl>
    {request.sameNetwork === false && <p className="notice">This request came from a different network from this browser&apos;s. That is expected over SSH or a VPN; if you did not start it, deny it.</p>}
    <p className="field-hint">The CLI gets an access token that can do what you can do, except what only the dashboard does. It appears under Account → Access tokens, where you can revoke it, and ends when you sign out everywhere or change your password.</p>
    {request.refusal !== null && <p className="form-error" role="alert">{request.refusal.message}</p>}
    <div className="row">
      <button type="button" className="btn btn-primary" onClick={onApprove} disabled={busy || request.refusal !== null}>{busy ? 'Working…' : 'Approve'}</button>
      <button type="button" className="btn" onClick={onDeny} disabled={busy}>Deny</button>
    </div>
  </div>;
}

/**
 * Where `tdx auth login` sends the person: they type the code their terminal
 * shows, read who is asking, and approve (confirming it's them if their
 * sign-in is older than ten minutes) or deny. The token itself goes to the
 * CLI, never to this page.
 */
export function CliSignInApproval({ theme }: { theme: string }) {
  const { request } = useGateway();
  const um = useRequiredUserManagement();
  const [code, setCode] = useState('');
  const [found, setFound] = useState<CliSignInRequestView | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [outcome, setOutcome] = useState<'approved' | 'denied' | null>(null);
  const person = um.principal.kind === 'user';
  const failure = (error: unknown, fallback: string) => error instanceof HttpError && error.message !== '' ? error.message : fallback;

  async function lookup() {
    if (busy || !person || !cliSignInCodeComplete(code)) return;
    setBusy(true);
    setMessage('');
    try {
      const view = parseCliSignInRequest(await request({ url: '/auth/v1/cli-sign-in/lookup', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userCode: code }) }));
      if (view === null) setMessage('The gateway sent a reply this page cannot read. Reload the page and try again.');
      setFound(view);
    } catch (error) {
      setMessage(failure(error, 'That code is not waiting for approval: it expired or was used. Run the sign-in in your terminal again.'));
    } finally { setBusy(false); }
  }

  async function decide(decision: 'approve' | 'deny') {
    if (busy || found === null) return;
    setBusy(true);
    setMessage('');
    try {
      const send = () => request({ url: '/auth/v1/cli-sign-in/decide', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userCode: found.userCode, decision }) });
      // Only an approval asks the person to confirm it's them.
      await (decision === 'approve' ? um.withStepUp(send) : send());
      setOutcome(decision === 'approve' ? 'approved' : 'denied');
    } catch (error) {
      setMessage(failure(error, 'The decision was not confirmed. Check your terminal before trying again.'));
    } finally { setBusy(false); }
  }

  return <main id="app-root" className={`login-page theme-${theme}`}>
    <section className="login-card cli-sign-in-card" aria-labelledby="cli-sign-in-title" aria-busy={busy}>
      <h1 id="cli-sign-in-title">Sign in the CLI</h1>
      <p className="notice">Approve only a code your own terminal shows you right now. Anyone who gives you a code is asking for access to your account.</p>
      {!person && <p className="form-error" role="alert">Sign in as yourself to approve a CLI sign-in: admin keys and the master key cannot. Sign out, then sign in with your password or identity provider.</p>}
      {outcome === 'approved' && <p className="form-ok" role="status">Signed in. Return to your terminal. The token is listed under <a href="/account/">Account → Access tokens</a>.</p>}
      {outcome === 'denied' && <p className="form-ok" role="status">Denied. Nothing was issued, and the CLI has been told.</p>}
      {outcome === null && found === null && person && <form className="stack" onSubmit={(event) => { event.preventDefault(); void lookup(); }}>
        <div className="field">
          <label className="field-label" htmlFor="cli-sign-in-code">Code from your terminal</label>
          <input id="cli-sign-in-code" className="input mono" value={code} onChange={(event) => setCode(event.target.value.toUpperCase())} placeholder="XXXX-XXXX"
            autoComplete="off" autoCapitalize="characters" spellCheck={false} autoFocus disabled={busy} />
          <span className="field-hint">Eight letters, as <code>tdx auth login</code> printed them.</span>
        </div>
        <div className="row">
          <button type="submit" className="btn btn-primary" disabled={busy || !cliSignInCodeComplete(code)}>{busy ? 'Checking…' : 'Continue'}</button>
        </div>
      </form>}
      {outcome === null && found !== null && <CliSignInRequestCard request={found} who={um.principal.name} now={Date.now()} busy={busy} onApprove={() => void decide('approve')} onDeny={() => void decide('deny')} />}
      <p className="form-error" role={message ? 'alert' : undefined}>{message}</p>
    </section>
  </main>;
}
