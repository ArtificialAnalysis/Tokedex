// `/account/`: the signed-in person's own profile and sign-in methods, their
// keys and access tokens, their sessions and their usage. A master-key
// session sees the first-account offer, or (once accounts exist) what the
// master key is for and, on a one-person install, how to set that person's
// password.

import { useId, useState } from 'react';
import {
  MASTER_KEY_EXPLAINER,
  authRequests,
  controlRequests,
  formatUtc,
  parseIdentityList,
  parseProfile,
  parseSessionEstablished,
  parseSessionList,
  parseUserList,
  passwordTooShort,
  relativeTime,
} from '../../../src/user-management/shared.js';
import type { ProfileView, SessionView, UserView } from '../../../src/user-management/shared-dto.js';
import { ErrorMessage, Field, PageHead } from '../common.js';
import { DocumentationLink } from '../documentation-link.js';
import { HttpError, useGateway } from '../gateway.js';
import { KeyValues } from '../observability/parts.js';
import { authFetch } from './auth-fetch.js';
import { DataTable, type Column } from './data-table.js';
import { useRequiredUserManagement } from './features.js';
import { KeyList } from './key-list.js';
import { KeysStillWorking } from './keys-still-working.js';
import { NewPasswordField, PasswordInput, sentence } from './password-field.js';
import { QueryTabs, UserManagementPage } from './page.js';
import { useAction, useLoaded } from './use-loaded.js';
import { UsagePanel } from './usage-panel.js';

export function AccountPage() {
  return (
    <UserManagementPage id="account" title="Account">
      <Account />
    </UserManagementPage>
  );
}

function Account() {
  const um = useRequiredUserManagement();
  const profile = useLoaded(controlRequests.profile(), parseProfile, `${um.principal.kind}:${um.principal.id ?? ''}`);
  const person = profile.value?.kind === 'user' ? profile.value : null;
  const tabs = [
    { id: 'profile', label: 'Profile & sign-in', content: () => <ProfileTab profile={profile.value} reload={profile.reload} /> },
    ...(person !== null
      ? [
          { id: 'keys', label: 'Personal keys', content: () => <KeyList type="inference" filters={{ owner: 'self' }} personal createLabel="Create a key" emptyTitle="You have no keys yet" /> },
          { id: 'tokens', label: 'Access tokens', content: () => <KeyList type="management" filters={{ owner: 'self' }} personal createLabel="Create access token" emptyTitle="You have no access tokens" /> },
        ]
      : []),
    ...(um.principal.kind !== 'management_key' ? [{ id: 'sessions', label: 'Sessions', content: () => <SessionsTab /> }] : []),
    ...(person !== null ? [{ id: 'usage', label: 'Usage', content: () => <UsagePanel subject={{ userId: person.user.id }} /> }] : []),
  ];
  return (
    <div id="page-account" className="page">
      <PageHead title="Account" workspaceContext="gateway" actions={<DocumentationLink slug="single-sign-on" anchor="link-an-existing-account">Account guide</DocumentationLink>}>{person !== null ? `Signed in as ${person.user.displayName}.` : um.principal.kind === 'master' ? 'Signed in with the master key.' : `Signed in with the admin key ${um.principal.name}.`}</PageHead>
      <ErrorMessage error={profile.error} retry={profile.reload} />
      <QueryTabs tabs={tabs} />
    </div>
  );
}

function ProfileTab({ profile, reload }: { profile: ProfileView | null; reload: () => void }) {
  if (profile === null) return <p className="notice">Loading…</p>;
  if (profile.kind === 'master') return <MasterProfile profile={profile} />;
  if (profile.kind === 'management_key') {
    return <p className="notice">This session uses an admin key. It has no profile of its own; the key's owner manages it under Workspaces.</p>;
  }
  return <PersonProfile profile={profile} reload={reload} />;
}

function MasterProfile({ profile }: { profile: Extract<ProfileView, { kind: 'master' }> }) {
  const um = useRequiredUserManagement();
  const people = useLoaded(profile.accountsExist ? controlRequests.users({ limit: 2 }) : null, parseUserList);
  if (!profile.accountsExist) {
    return (
      <section className="um-card">
        <h3>Create your account</h3>
        <p>{MASTER_KEY_EXPLAINER}</p>
        <p>Sign in with a password from now on, and invite others when you want to. The master key stays your way back in.</p>
        <span>
          <button type="button" className="btn btn-primary" onClick={um.session.createAccount}>
            Create your account
          </button>
        </span>
      </section>
    );
  }
  const active = (people.value?.data ?? []).filter((person) => person.status !== 'deprovisioned');
  return (
    <div className="stack">
      <section className="um-card">
        <h3>Using master key</h3>
        <p>{MASTER_KEY_EXPLAINER}</p>
        <p>Accounts exist, so keep it for recovering access: its sessions are short. Sign in with your account for everyday work.</p>
        {um.can('users.read') && active.length > 1 && <p>To help someone back in, open Users and give them a reset link, or enable them again.</p>}
      </section>
      {active.length === 1 && active[0] !== undefined && <SoloPassword person={active[0]} />}
    </div>
  );
}

/** A one-person install has nobody to ask for a reset link: the master key sets the password. */
function SoloPassword({ person }: { person: UserView }) {
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const action = useAction();
  const [secret, setSecret] = useState('');
  const [done, setDone] = useState(false);
  return (
    <form
      className="um-card"
      onSubmit={(event) => {
        event.preventDefault();
        void action.run(() => request(controlRequests.setSoloPassword(person.id, secret))).then((ok) => {
          if (ok) {
            setSecret('');
            setDone(true);
          }
        });
      }}
    >
      <h3>Set a new password for {person.displayName}</h3>
      <p>Forgot it? Set a new one here; every session and access token of {person.email} ends.</p>
      <NewPasswordField label="New password" config={um.config} value={secret} onChange={setSecret} error={action.errorParam === 'password' ? action.error : ''} />
      <span>
        <button type="submit" className="btn btn-primary" disabled={action.pending || secret === '' || passwordTooShort(um.config, secret)}>
          Set password
        </button>
      </span>
      {done && (
        <p className="form-ok" role="status">
          Password set. Sign in as {person.displayName} with it.
        </p>
      )}
      <ErrorMessage error={action.errorParam === 'password' ? '' : action.error} />
    </form>
  );
}

function PersonProfile({ profile, reload }: { profile: Extract<ProfileView, { kind: 'user' }>; reload: () => void }) {
  const id = useId();
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const rename = useAction();
  const password = useAction();
  const identities = useLoaded(controlRequests.ownIdentities(), parseIdentityList);
  const link = useAction();
  const [name, setName] = useState(profile.user.displayName);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [changed, setChanged] = useState(false);
  const providers = um.config.methods.filter((method) => method.type === 'oidc');
  const linked = new Set((identities.value ?? []).map((identity) => identity.providerId));
  async function connect(providerId: string) {
    // Linking needs a fresh sign-in: the gateway asks, and the dialog confirms.
    await link.run(async () => {
      const reply = await authFetch(authRequests.oidcStart(providerId, 'link', { returnTo: '/account/' }), um.session.csrfToken());
      const url = (reply.json as { authorizeUrl?: unknown } | null)?.authorizeUrl;
      if (!reply.ok || typeof url !== 'string') throw new HttpError(reply.status, reply.error.message, reply.error.code);
      window.location.assign(url);
    });
  }
  return (
    <div className="stack">
      <KeyValues
        values={[
          ['Email', profile.user.email],
          ['Account', 'Active'],
          ...(profile.user.breakGlass ? ([['Emergency sign-in', 'On: can sign in with a password even when single sign-on is required']] as const) : []),
          ['Last signed in', relativeTime(profile.user.lastSignInAt, Date.now())],
          ['Confirmed you until', profile.stepUpUntil === null ? '—' : formatUtc(profile.stepUpUntil)],
        ]}
      />
      <form
        className="um-card"
        onSubmit={(event) => {
          event.preventDefault();
          void rename.run(() => request(controlRequests.renameSelf(name.trim()))).then((ok) => ok && reload());
        }}
      >
        <h3>Your name</h3>
        <Field label="Name">
          <input className="input" autoComplete="name" value={name} onChange={(event) => setName(event.target.value)} />
        </Field>
        <span>
          <button type="submit" className="btn btn-secondary" disabled={rename.pending || name.trim() === '' || name.trim() === profile.user.displayName}>
            Save
          </button>
        </span>
        <ErrorMessage error={rename.error} />
      </form>
      {profile.mayHoldPassword && (
        <form
          className="um-card"
          onSubmit={(event) => {
            event.preventDefault();
            void password
              .run(async () => {
                const reply = await request(controlRequests.changePassword({ ...(profile.hasPassword ? { currentPassword: current } : {}), newPassword: next }));
                // A new password ends every other session and re-issues this one.
                um.session.adopt(parseSessionEstablished(reply));
              })
              .then((ok) => {
                if (!ok) return;
                setCurrent('');
                setNext('');
                setChanged(true);
              });
          }}
        >
          <h3>{profile.hasPassword ? 'Change your password' : 'Add a password'}</h3>
          {profile.hasPassword && (
            <div className="field">
              <label className="field-label" htmlFor={`${id}-current`}>
                Current password
              </label>
              <PasswordInput
                id={`${id}-current`}
                autoComplete="current-password"
                describedBy={password.errorParam === 'currentPassword' ? `${id}-current-error` : undefined}
                invalid={password.errorParam === 'currentPassword'}
                value={current}
                onChange={setCurrent}
              />
              {password.errorParam === 'currentPassword' && (
                <span id={`${id}-current-error`} className="form-error" role="alert">
                  {sentence(password.error)}
                </span>
              )}
            </div>
          )}
          <NewPasswordField
            label="New password"
            config={um.config}
            value={next}
            onChange={setNext}
            more="Every other session and your access tokens end when it changes."
            error={password.errorParam === 'newPassword' ? password.error : ''}
          />
          <span>
            <button type="submit" className="btn btn-secondary" disabled={password.pending || next === '' || passwordTooShort(um.config, next) || (profile.hasPassword && current === '')}>
              {profile.hasPassword ? 'Change password' : 'Add password'}
            </button>
          </span>
          {changed && (
            <>
              <p className="form-ok" role="status">
                Password changed. Other sessions and your access tokens have ended.
              </p>
              <KeysStillWorking holder={profile.user.id} self />
            </>
          )}
          <ErrorMessage error={password.errorParam === 'currentPassword' || password.errorParam === 'newPassword' ? '' : password.error} />
        </form>
      )}
      {providers.length > 0 && (
        <section className="um-card" aria-labelledby="identities-title">
          <h3 id="identities-title">Sign-in methods</h3>
          <ErrorMessage error={identities.error} />
          {(identities.value ?? []).map((identity) => (
            <div className="row-between" key={identity.id}>
              <span>
                {identity.displayName ?? identity.providerId} <span className="subtle">· {identity.issuerHost} · linked {relativeTime(identity.linkedAt, Date.now())}</span>
              </span>
              {identity.authoritative === true ? (
                <span className="subtle">Managed by your organisation</span>
              ) : (
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={link.pending}
                  onClick={() => void link.run(() => request(controlRequests.unlinkIdentity(profile.user.id, identity.id))).then((ok) => ok && identities.reload())}
                >
                  Unlink
                </button>
              )}
            </div>
          ))}
          {providers
            .filter((provider) => !linked.has(provider.id))
            .map((provider) => (
              <span key={provider.id}>
                <button type="button" className="btn btn-secondary" disabled={link.pending} onClick={() => void connect(provider.id)}>
                  Connect {provider.displayName}
                </button>
              </span>
            ))}
          <ErrorMessage error={link.error} />
        </section>
      )}
    </div>
  );
}

function SessionsTab() {
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const sessions = useLoaded(controlRequests.sessions(), parseSessionList);
  const action = useAction();
  const columns: readonly Column<SessionView>[] = [
    { id: 'client', header: 'Browser', cell: (session) => `${session.client.agent ?? 'Unknown browser'}${session.current ? ' (this one)' : ''}` },
    { id: 'from', header: 'From', cell: (session) => session.client.ipPrefix ?? '—' },
    { id: 'method', header: 'Signed in with', cell: (session) => session.method.replace(/_/g, ' ') },
    { id: 'seen', header: 'Last active', cell: (session) => relativeTime(session.lastSeenAt, Date.now()), sort: (session) => session.lastSeenAt },
    { id: 'ends', header: 'Ends', cell: (session) => <span title={formatUtc(session.absoluteExpiresAt)}>{relativeTime(session.idleExpiresAt, Date.now())}</span> },
    {
      id: 'end',
      header: '',
      cell: (session) => (
        <button
          type="button"
          className="btn btn-ghost"
          disabled={action.pending}
          onClick={() => {
            if (session.current) um.session.signOut();
            else void action.run(() => request(controlRequests.endSession(session.id))).then((ok) => ok && sessions.reload());
          }}
        >
          Sign out
        </button>
      ),
    },
  ];
  const others = (sessions.value ?? []).filter((session) => !session.current).length;
  return (
    <div className="stack">
      <ErrorMessage error={sessions.error || action.error} retry={sessions.reload} />
      <DataTable
        label="Sessions"
        rows={sessions.value ?? []}
        columns={columns}
        rowKey={(session) => session.id}
        loading={sessions.loading && sessions.value === null}
        empty={<p className="notice">No sessions.</p>}
        toolbar={
          <button type="button" className="btn btn-secondary" disabled={action.pending || others === 0} onClick={() => void action.run(() => request(controlRequests.endOtherSessions())).then((ok) => ok && sessions.reload())}>
            Sign out other sessions{others > 0 ? ` (${others})` : ''}
          </button>
        }
      />
      <p className="notice">Signing a session out also revokes the playground keys it created. Your access tokens and keys keep working.</p>
    </div>
  );
}
