import { useId, useState } from 'react';
import { controlRequests, parseSessionEstablished, passwordTooShort } from '../../../src/user-management/shared.js';
import type { AuthConfigView, SessionEstablished } from '../../../src/user-management/shared-dto.js';
import { HttpError, useGateway } from '../gateway.js';
import { startSso } from './auth-fetch.js';
import { NewPasswordField, sentence } from './password-field.js';

/**
 * The master key chose to make the first account (from the dashboard's banner
 * or the Account page), and none exists yet. Three fields make it (it
 * holds everything, and can always sign in with its password), or an identity
 * provider does, or the master key goes back to the dashboard on its own.
 * There is no setup link in any log.
 */
export function CreateAccountCard({
  config,
  csrfToken,
  onCreated,
  onCancel,
}: {
  config: AuthConfigView;
  csrfToken: () => string;
  onCreated: (session: SessionEstablished) => void;
  onCancel: () => void;
}) {
  const [ssoError, setSsoError] = useState('');
  const providers = config.methods.filter((method) => method.type === 'oidc');
  return (
    <div className="login-card um-login first-run">
      <div className="login-brand">
        <span className="sb-brand-name">Tokedex</span>
      </div>
      <h1>Create your account</h1>
      <p>Sign in with a password from now on, and invite others when you want to. The master key stays your way back in.</p>
      <CreateAccountForm config={config} onCreated={onCreated} autoFocus />
      {ssoError && (
        <p role="alert" className="form-error">
          {ssoError}
        </p>
      )}
      {providers.map((provider) => (
        <button
          key={provider.id}
          type="button"
          className="btn btn-secondary"
          onClick={() => void startSso(provider.id, 'bootstrap', { csrfToken: csrfToken(), returnTo: '/' }).then((problem) => problem !== null && setSsoError(problem))}
        >
          Or continue with {provider.displayName}
        </button>
      ))}
      <button type="button" className="link-button" onClick={onCancel}>
        Go to the dashboard
      </button>
    </div>
  );
}

/**
 * The three fields that make the first account, an Owner, from the master
 * key's session: on the first-run card, and as the first step of inviting
 * someone while no account exists. A refusal of the password is shown under
 * it; anything else under the form.
 */
export function CreateAccountForm({
  config,
  onCreated,
  submitLabel = 'Create account',
  autoFocus = false,
}: {
  config: AuthConfigView;
  onCreated: (session: SessionEstablished) => void;
  submitLabel?: string;
  autoFocus?: boolean;
}) {
  const id = useId();
  const { request } = useGateway();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [secret, setSecret] = useState('');
  const [error, setError] = useState<{ readonly message: string; readonly param: string | null } | null>(null);
  const [pending, setPending] = useState(false);
  async function create() {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      const reply = await request(controlRequests.createAccount({ displayName: name.trim(), email: email.trim(), password: secret }));
      setSecret('');
      onCreated(parseSessionEstablished(reply));
    } catch (e) {
      setError({ message: sentence(e instanceof Error ? e.message : String(e)), param: e instanceof HttpError ? e.param : null });
    } finally {
      setPending(false);
    }
  }
  const formError = error !== null && error.param !== 'password' ? error.message : '';
  return (
    <form
      className="stack"
      onSubmit={(event) => {
        event.preventDefault();
        void create();
      }}
    >
      <label className="field" htmlFor={`${id}-name`}>
        <span className="field-label">Name</span>
        <input id={`${id}-name`} className="input" autoComplete="name" autoFocus={autoFocus} value={name} onChange={(event) => setName(event.target.value)} />
      </label>
      <label className="field" htmlFor={`${id}-email`}>
        <span className="field-label">Email</span>
        <input id={`${id}-email`} className="input" type="email" autoComplete="username" value={email} onChange={(event) => setEmail(event.target.value)} />
      </label>
      <NewPasswordField label="Password" config={config} value={secret} onChange={setSecret} more="A few unrelated words make a strong one." error={error?.param === 'password' ? error.message : ''} />
      <p role={formError ? 'alert' : 'status'} aria-live="polite" className={formError ? 'form-error' : 'notice'}>
        {formError}
      </p>
      <span>
        <button className="btn btn-primary" type="submit" disabled={pending || name.trim() === '' || email.trim() === '' || secret === '' || passwordTooShort(config, secret)}>
          {pending ? 'Creating…' : submitLabel}
        </button>
      </span>
    </form>
  );
}
