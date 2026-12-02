import { useState } from 'react';
import { useGateway } from '../gateway.js';
import { useRequiredUserManagement } from './features.js';

/** An explicit human approval, never a token exchange or a qualification start. */
export function QualificationDeviceApproval({ theme }: { theme: string }) {
  const { request } = useGateway();
  const um = useRequiredUserManagement();
  const [code, setCode] = useState('');
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [approved, setApproved] = useState(false);
  const human = um.principal.kind === 'user';
  async function approve() {
    if (busy || approved || !human || !consent || !/^[a-f0-9]{24}$/u.test(code)) return;
    setBusy(true);
    setMessage('');
    try {
      await um.withStepUp(() => request({ url: '/auth/v1/qualification-device/approve', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, consent: true }) }));
      setMessage('Device approved. Return to your CLI. This grants qualification only and expires with this fresh human sign-in or session.');
      setApproved(true);
    } catch {
      // Never repeat an ambiguous approval. A known step-up refusal alone is retried above.
      setMessage('Approval was not confirmed. Check your CLI before trying again. Expired challenges require a new device login.');
    } finally { setBusy(false); }
  }
  return <main id="app-root" className={`login-page theme-${theme}`}>
    <section className="login-card qualification-device-card" aria-labelledby="qualification-device-title" aria-busy={busy}>
      <h1 id="qualification-device-title">Approve CLI qualification access</h1>
      <p className="notice">Approve only a challenge displayed by a CLI you started on a device you trust. Never approve a code supplied by someone else.</p>
      <p className="notice">This device may qualify custom models for roughly ten minutes after your last sign-in. Each run still requires explicit consent, a workspace and a cap of at most USD 0.10: at most four calls of 128 output tokens, charged through a temporary restricted key. This does not grant general administration access.</p>
      {!human && <p className="form-error" role="alert">A human account is required. Management, inference and master keys cannot approve a device. Sign out and sign in with your password or identity provider.</p>}
      <form className="stack" onSubmit={(event) => { event.preventDefault(); void approve(); }}>
        <div className="field">
          <label className="field-label" htmlFor="qualification-device-code">CLI challenge</label>
          <input id="qualification-device-code" className="input mono" value={code} onChange={(event) => setCode(event.target.value.trim())} autoComplete="off" spellCheck={false} disabled={busy || approved || !human} />
          <span className="field-hint">Enter the 24-character challenge printed by your CLI.</span>
        </div>
        <label className="qualification-device-consent">
          <input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} disabled={busy || approved || !human} />
          <span>I trust this device and approve qualification-only access.</span>
        </label>
        <div className="row">
          <button type="submit" className="btn btn-primary" disabled={busy || approved || !human || !consent || !/^[a-f0-9]{24}$/u.test(code)}>{busy ? 'Approving…' : approved ? 'Device approved' : 'Approve device'}</button>
        </div>
        <p className={approved ? 'form-ok' : 'form-error'} role={message && !approved ? 'alert' : 'status'}>{message}</p>
      </form>
    </section>
  </main>;
}
