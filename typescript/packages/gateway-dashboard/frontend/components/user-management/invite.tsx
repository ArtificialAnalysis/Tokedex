// Inviting a teammate: a link to share, no email server needed. Where the
// invitee will work and what they may do there is chosen from the targets
// the principal may hand out. The link carries its token in the URL fragment
// and is shown once. The master key, before anyone has an account, makes its
// own account first: an invitee who accepted would otherwise leave the
// install with people but no Owner, and the master key's sessions short.

import { useEffect, useId, useState } from 'react';
import Link from 'next/link';
import { controlRequests, loopbackLink, parseInvite, parseInviteTargets, sessionOnly } from '../../../src/user-management/shared.js';
import type { InviteTargetView, InviteView } from '../../../src/user-management/shared-dto.js';
import { Drawer, ErrorMessage, Field } from '../common.js';
import { HttpError, useGateway } from '../gateway.js';
import { CopyAsCurl } from './copy-as-curl.js';
import { CopyButton } from './copy-button.js';
import { CreateAccountForm } from './create-account.js';
import { useRequiredUserManagement } from './features.js';
import { WorkspaceInvitePicker } from './workspaces/access.js';
import { existingMemberAccessHref } from './members-view.js';
import { useWorkspaceScope } from './workspace-scope.js';

const EXPIRY_HOURS: readonly (readonly [number, string])[] = [
  [24, '1 day'],
  [72, '3 days'],
  [168, '7 days'],
];

/**
 * Home's team action, at every stage, for whoever may invite. The same drawer
 * handles the first teammate and later invitations.
 */
export function InviteButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="home-card-link" onClick={() => setOpen(true)}>
        Invite teammate <span aria-hidden="true">+</span>
      </button>
      {open && <InviteDrawer onClose={() => setOpen(false)} />}
    </>
  );
}

/** The link to share, once: after this it can only be regenerated. */
export function InviteLink({ invite }: { invite: InviteView }) {
  if (invite.url === null) return null;
  return (
    <div className="stack-tight">
      <p className="secret-warning">
        This link is shown once. Send it to {invite.email ?? 'the person you are inviting'}; it works once, until {new Date(invite.expiresAt ?? '').toLocaleString()}.
      </p>
      <span className="secret-field">
        <input className="input" readOnly value={invite.url} aria-label="Invite link" onFocus={(event) => event.currentTarget.select()} />
        <CopyButton text={invite.url} label="Copy link" className="btn btn-primary" />
      </span>
      {loopbackLink(invite.url) && (
        <p className="um-banner warn" role="status">
          This link points at {new URL(invite.url).host}, so it only opens on this machine. Set TOKEDEX_PUBLIC_URL to the address your teammate uses to reach the gateway, then make a new link.
        </p>
      )}
    </div>
  );
}

/**
 * Invite a teammate. The master key's session on an install with no account
 * yet is asked to make its own account first, and goes straight on to the
 * invite as that account, the install's Owner.
 */
export function InviteDrawer({ onClose, onCreated }: { onClose: () => void; onCreated?: (invite: InviteView) => void }) {
  const um = useRequiredUserManagement();
  const [accountFirst] = useState(() => needsAccountFirst(um.session.principal));
  if (needsAccountFirst(um.session.principal)) return <AccountFirst onClose={onClose} />;
  return <InviteForm onClose={onClose} accountFirst={accountFirst} {...(onCreated === undefined ? {} : { onCreated })} />;
}

/** Whether this session must make its own account before inviting anyone: the master key's, while nobody has one. */
export function needsAccountFirst(principal: { readonly kind: string; readonly breakGlass: boolean }): boolean {
  return principal.kind === 'master' && !principal.breakGlass;
}

/** The master key's own account, the Owner, made in the invite drawer before the invite. */
export function AccountFirst({ onClose }: { onClose: () => void }) {
  const um = useRequiredUserManagement();
  return (
    <Drawer
      title="Invite teammate"
      subtitle="Step 1 of 2: Create your own account."
      onClose={onClose}
      footer={
        <button type="button" className="btn btn-secondary" onClick={onClose}>
          Cancel
        </button>
      }
    >
      <div className="stack">
        <p>
          You're signed in with the master key. Make your own account before anyone joins: you become the Owner, and the master key is kept for recovery, with short sessions, once others have accounts.
        </p>
        <CreateAccountForm config={um.config} submitLabel="Create account and continue" onCreated={(session) => um.session.adopt(session)} autoFocus />
      </div>
    </Drawer>
  );
}

/** Recover from an existing account without issuing another invite or changing any roles on the person's behalf. */
export function InviteExistingMember({ error, workspaceId, onClose }: { error: HttpError | null; workspaceId: string | null; onClose: () => void }) {
  const um = useRequiredUserManagement();
  const href = error?.status === 409 && error.code === 'email_taken' ? existingMemberAccessHref(error.extra['userId'], workspaceId, um.me) : null;
  if (href === null) return null;
  return (
    <p className="notice">
      No new account is needed.{' '}
      <Link className="doc-link" href={href} onClick={onClose}>Open member’s access</Link>{' '}
      to add a workspace or change their role.
    </p>
  );
}

function InviteForm({ onClose, onCreated, accountFirst }: { onClose: () => void; onCreated?: (invite: InviteView) => void; accountFirst: boolean }) {
  const id = useId();
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const scope = useWorkspaceScope();
  const [targets, setTargets] = useState<readonly InviteTargetView[] | null>(null);
  const [target, setTarget] = useState<unknown>(undefined);
  const [adminGrade, setAdminGrade] = useState(false);
  const [email, setEmail] = useState('');
  const [hours, setHours] = useState(72);
  const [error, setError] = useState('');
  const [refusal, setRefusal] = useState<HttpError | null>(null);
  const [pending, setPending] = useState(false);
  const [created, setCreated] = useState<InviteView | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    request(controlRequests.inviteTargets(), abort.signal).then(
      (json) => {
        const loaded = parseInviteTargets(json);
        setTargets(loaded);
        // A developer holds keys of their own and has no say over anyone
        // else's: what a teammate usually needs, and nothing administrative.
        const developer = loaded.find((option) => !option.adminGrade && (option.target as { readonly role?: string } | null)?.role === 'developer');
        const first = developer ?? [...loaded].reverse().find((option) => !option.adminGrade) ?? loaded[0];
        if (first !== undefined) {
          setTarget(first.target);
          setAdminGrade(first.adminGrade);
        }
      },
      (e: unknown) => !abort.signal.aborted && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => abort.abort();
  }, [request]);
  // A pending invite can make a solo install a team, which changes the sidebar
  // and tabs. The tier is read again on close, not on create, so the link
  // stays in front of the inviter until they are done with it.
  const close = () => {
    if (created !== null) um.refresh();
    onClose();
  };
  const effectiveHours = adminGrade ? Math.min(hours, 24) : hours;
  // An invite into administrative authority is created only from a session.
  const spec = target === undefined ? null : sessionOnly(controlRequests.createInvite({ target, email: email.trim() || null, expiresInHours: effectiveHours }), adminGrade);
  async function create() {
    if (spec === null || pending) return;
    if (adminGrade && email.trim() === '') {
      setError('An invite that gives administrative access names the address it is for.');
      return;
    }
    setPending(true);
    setError('');
    setRefusal(null);
    try {
      const invite = parseInvite(await um.withStepUp(() => request(spec)));
      setCreated(invite);
      onCreated?.(invite);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setRefusal(e instanceof HttpError ? e : null);
    } finally {
      setPending(false);
    }
  }
  return (
    <Drawer
      title="Invite teammate"
      subtitle={<>{accountFirst && <>Step 2 of 2: Invite your teammate. Your account is ready. </>}{um.disclosure.sso ? 'They choose a password, or sign in with your identity provider, when they open the link.' : 'They choose a password when they open the link.'}</>}
      onClose={close}
      footer={
        created !== null ? (
          <button type="button" className="btn btn-primary" onClick={close}>
            Done
          </button>
        ) : (
          <>
            <CopyAsCurl spec={spec} />
            <button type="button" className="btn btn-secondary" onClick={close}>
              Cancel
            </button>
            <button type="button" className="btn btn-primary" disabled={spec === null || pending} onClick={() => void create()}>
              {pending ? 'Creating…' : 'Create invite link'}
            </button>
          </>
        )
      }
    >
      {created !== null ? (
        <InviteLink invite={created} />
      ) : (
        <form
          className="drawer-form"
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <Field label="Their email (optional)" hint="Bind the link to one address, so nobody else can use it.">
            <input className="input" type="email" value={email} disabled={pending} onChange={(event) => { setEmail(event.target.value); setRefusal(null); }} />
          </Field>
          {targets === null ? (
            <p className="notice">Loading…</p>
          ) : (
            <WorkspaceInvitePicker
              targets={targets}
              value={target}
              onChange={(next, grade) => {
                setTarget(next);
                setAdminGrade(grade);
              }}
            />
          )}
          <fieldset className="field">
            <legend className="field-label">Link works for</legend>
            <div className="choice-list">
              {EXPIRY_HOURS.map(([value, label]) => (
                <label className="choice" key={value}>
                  <input type="radio" name={`${id}-hours`} checked={effectiveHours === value} disabled={adminGrade && value > 24} onChange={() => setHours(value)} />
                  {label}
                </label>
              ))}
            </div>
            {adminGrade && <span className="field-hint">Links that give administrative access expire within a day.</span>}
          </fieldset>
          <ErrorMessage error={error} />
          <InviteExistingMember error={refusal} workspaceId={(target as { readonly workspaceId?: string } | undefined)?.workspaceId ?? scope?.id ?? null} onClose={close} />
        </form>
      )}
    </Drawer>
  );
}
