// The people of a workspace: who holds which workspace role, from where (an
// invite, a person's hand, or an identity-provider group, which only the
// provider changes), until when, and a change to that end; and inviting
// someone into it with a role card and an end date. The groups that bring
// people in at sign-in are in the workspace's Settings (`idp-bindings.tsx`).
// Roles are the foundation's role assignments scoped to the workspace, so
// every change here is `PUT /control/v1/users/:id/role-assignments`.

import Link from 'next/link';
import { useId, useMemo, useState } from 'react';
import { SCOPE_PARAM, controlRequests, formatUtc, parseInvite, parseUser, parseUserList, relativeTime, sessionOnly } from '../../../../src/user-management/shared.js';
import type { InviteView, RoleAssignmentView, UserView } from '../../../../src/user-management/shared-dto.js';
import {
  WORKSPACE_ROLES,
  accessEndTitle,
  accessEndsAt,
  assignmentsAfter,
  bindingGroupsFor,
  endedRolesCleared,
  endedRolesNotice,
  inviteSentence,
  managesAssignment,
  memberChangeOffer,
  membersOf,
  orgRoleOf,
  roleCards,
  showsIdpBindings,
  workspaceInviteTarget,
  workspaceRolesText,
  type AccessEndsChoice,
  type MemberRow,
  type WorkspaceRole,
  type WorkspaceView,
  type WorkspaceWords,
} from '../../../../src/user-management/workspaces.js';
import { Drawer, ErrorMessage, Field } from '../../common.js';
import { HttpError, useGateway } from '../../gateway.js';
import { ConfirmDialog } from '../confirm-dialog.js';
import { CopyAsCurl } from '../copy-as-curl.js';
import { DataTable, type Column } from '../data-table.js';
import { EmptyState } from '../empty-state.js';
import { useRequiredUserManagement } from '../features.js';
import { AccountFirst, InviteDrawer, InviteExistingMember, InviteLink, needsAccountFirst } from '../invite.js';
import { managesMembers, memberRoleChange, offersInvite, offersRoleSelect } from '../members-view.js';
import { useAction, useCapabilityRead, useLoaded } from '../use-loaded.js';
import { AccessEndDialog, AccessEndsFieldset } from './access-end.js';
import { displayName, type WorkspacesData } from './data.js';

export const ROLE_WORDS: Readonly<Record<WorkspaceRole, string>> = { admin: 'Admin', developer: 'Developer', viewer: 'Viewer' };

function providerName(providerId: string | null, config: { readonly methods: readonly { readonly type: string; readonly id?: string; readonly displayName?: string }[] }): string {
  const provider = config.methods.find((method) => method.type === 'oidc' && method.id === providerId);
  return provider?.displayName ?? providerId ?? 'your identity provider';
}

/** Who is in a workspace, their role there and where it comes from. */
export function WorkspaceMembers({ data, workspace, onChanged }: { data: WorkspacesData; workspace: WorkspaceView; onChanged: () => void }) {
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const place = displayName(workspace, data.flags);
  // Each row says which roles the reader may change when they end (`changeable`), so it is read again when their grants change.
  const users = useCapabilityRead(controlRequests.users({ status: 'active', limit: 200 }), parseUserList);
  const [inviting, setInviting] = useState(false);
  const [removing, setRemoving] = useState<MemberRow | null>(null);
  const [ending, setEnding] = useState<MemberRow | null>(null);
  const action = useAction();
  const rows = useMemo(() => membersOf(users.value?.data ?? [], workspace.id, Date.now()), [users.value, workspace.id]);
  const manage = managesMembers(um.can, workspace.detail?.access);
  const manages = (assignment: RoleAssignmentView) => managesAssignment(um.me, assignment);
  const bindings = workspace.detail?.idpBindings ?? null;
  /**
   * The route replaces every role the reader manages and has no revision, so
   * a change reads the person again and refuses when their row here changed.
   */
  async function change(row: MemberRow, role: WorkspaceRole | null) {
    const plan = memberRoleChange(parseUser(await request(controlRequests.user(row.user.id))), row, workspace.id, role, um.me, Date.now());
    if ('problem' in plan) throw new Error(plan.problem);
    await request(controlRequests.setAssignments(row.user.id, plan.body));
  }
  async function setRole(row: MemberRow, role: WorkspaceRole) {
    const ok = await action.run(() => change(row, role));
    users.reload();
    if (ok) onChanged();
  }
  const removingAlso = removing === null ? null : endedRolesNotice(endedRolesCleared(removing.user, assignmentsAfter(removing.user, workspace.id, removing.assignment.id, null, manages, Date.now()), manages, Date.now()), data.names, 'Removing them');
  const columns: readonly Column<MemberRow>[] = [
    { id: 'name', header: 'Name', cell: (row) => <span className="row-strong">{row.user.displayName}</span>, sort: (row) => row.user.displayName.toLowerCase() },
    { id: 'email', header: 'Email', cell: (row) => row.user.email, sort: (row) => row.user.email },
    {
      id: 'role',
      header: 'Access',
      cell: (row) =>
        offersRoleSelect(row, manage, um.me) ? (
          <select className="input input-narrow" aria-label={`${row.user.displayName}'s access in ${place}`} value={row.role} disabled={action.pending} onChange={(event) => void setRole(row, event.target.value as WorkspaceRole)}>
            {WORKSPACE_ROLES.map((role) => (
              <option key={role} value={role}>
                {ROLE_WORDS[role]}
              </option>
            ))}
          </select>
        ) : (
          ROLE_WORDS[row.role]
        ),
      sort: (row) => row.role,
    },
    {
      id: 'from',
      header: 'From',
      cell: (row) => {
        if (!row.idp) return row.assignment.source === 'invite' ? 'Invite' : 'Added by hand';
        const groups = bindingGroupsFor(bindings, row.assignment.providerId, row.role);
        const provider = providerName(row.assignment.providerId, um.config);
        return (
          <span className="chip chip-neutral" title={`Change it in ${provider}`}>
            From {provider} group {groups.join(', ') || '…'} · change it in {provider}
          </span>
        );
      },
    },
    {
      id: 'ends',
      header: 'Access ends',
      cell: (row) => (
        <span className="row">
          {row.expiresAt === null ? 'Never' : <span title={formatUtc(row.expiresAt)}>{relativeTime(row.expiresAt, Date.now())}</span>}
          {memberChangeOffer(row, um.me) && (
            <button type="button" className="link-button" aria-label={accessEndTitle(row.user, row.assignment, place)} onClick={() => setEnding(row)}>
              Change
            </button>
          )}
        </span>
      ),
      sort: (row) => row.expiresAt ?? '9',
    },
    {
      id: 'actions',
      header: '',
      cell: (row) =>
        offersRoleSelect(row, manage, um.me) ? (
          <button type="button" className="btn btn-ghost" onClick={() => setRemoving(row)}>
            Remove
          </button>
        ) : null,
    },
  ];
  return (
    <div className="stack">
      <ErrorMessage error={users.error || action.error} retry={users.reload} />
      <DataTable
        label={`People in ${place}`}
        rows={rows}
        columns={columns}
        rowKey={(row) => row.user.id}
        loading={users.loading && users.value === null}
        search={(row) => `${row.user.displayName} ${row.user.email}`}
        toolbar={
          offersInvite(workspace, false) ? (
            <button type="button" className="btn btn-primary" onClick={() => setInviting(true)}>
              Invite teammate
            </button>
          ) : undefined
        }
        empty={
          <EmptyState title={`Just you here`}>
            Invite a teammate — they'll only see {place}.
          </EmptyState>
        }
      />
      {showsIdpBindings(data.disclosure, bindings) && (
        <p className="notice">
          The identity-provider groups that bring people into {place} are in its{' '}
          <Link href={{ pathname: '/settings/', query: { [SCOPE_PARAM]: workspace.id } }}>Settings</Link>.
        </p>
      )}
      {inviting && <WorkspaceInviteDrawer data={data} workspace={workspace} onClose={() => setInviting(false)} onCreated={users.reload} />}
      {ending !== null && (
        <AccessEndDialog
          user={ending.user}
          assignment={ending.assignment}
          place={place}
          names={data.names}
          onClose={() => setEnding(null)}
          onChanged={() => {
            users.reload();
            onChanged();
          }}
        />
      )}
      {removing !== null && (
        <ConfirmDialog
          title={`Remove ${removing.user.displayName} from ${place}?`}
          body={`They lose access to ${place} now, and the keys they hold here stop working. Nothing is deleted: add them back and their keys work again.${removingAlso === null ? '' : ` ${removingAlso}`}`}
          confirmLabel="Remove"
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            await um.withStepUp(() => change(removing, null));
            users.reload();
            onChanged();
          }}
        />
      )}
    </div>
  );
}

/** Who gets what: the role cards of an invite, and when their access ends. */
export function RoleCardPicker({ workspaceName, words, role, onRole, ends, onEnds, date, onDate }: { workspaceName: string; words: WorkspaceWords; role: WorkspaceRole; onRole: (role: WorkspaceRole) => void; ends: AccessEndsChoice; onEnds: (ends: AccessEndsChoice) => void; date: string; onDate: (date: string) => void }) {
  const id = useId();
  return (
    <>
      <fieldset className="field">
        <legend className="field-label">What they can do</legend>
        {roleCards(workspaceName, words).map((card) => (
          <label className="option-row" key={card.role}>
            <input type="radio" name={`${id}-role`} checked={role === card.role} onChange={() => onRole(card.role)} />
            <span>
              {card.title}
              <span className="field-hint">{card.description}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <AccessEndsFieldset ends={ends} onEnds={onEnds} date={date} onDate={onDate} />
    </>
  );
}

/** Invite a teammate into one workspace: a link to share, no email server needed. The master key, while nobody has an account, makes its own first. */
export function WorkspaceInviteDrawer(props: { data: WorkspacesData; workspace: WorkspaceView; initialRole?: WorkspaceRole; onClose: () => void; onCreated?: () => void }) {
  const um = useRequiredUserManagement();
  const [accountFirst] = useState(() => needsAccountFirst(um.session.principal));
  return needsAccountFirst(um.session.principal) ? <AccountFirst onClose={props.onClose} /> : <WorkspaceInviteForm {...props} accountFirst={accountFirst} />;
}

function WorkspaceInviteForm({ data, workspace, initialRole = 'developer', onClose, onCreated, accountFirst }: { data: WorkspacesData; workspace: WorkspaceView; initialRole?: WorkspaceRole; onClose: () => void; onCreated?: () => void; accountFirst: boolean }) {
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const place = displayName(workspace, data.flags);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<WorkspaceRole>(initialRole);
  const [ends, setEnds] = useState<AccessEndsChoice>('never');
  const [date, setDate] = useState('');
  const [created, setCreated] = useState<{ readonly invite: InviteView; readonly endsAt: string | null } | null>(null);
  const [refusal, setRefusal] = useState<HttpError | null>(null);
  const action = useAction();
  const endsAt = accessEndsAt(ends, date, Date.now());
  const admin = role === 'admin';
  // A pending invite can make a solo install a team, which changes the sidebar and tabs.
  const close = () => {
    if (created !== null) um.refresh();
    onClose();
  };
  // An invite as this workspace's admin hands out administrative authority: only from a session.
  const spec = ends === 'date' && endsAt === null ? null : sessionOnly(controlRequests.createInvite({ target: workspaceInviteTarget(workspace.id, role, endsAt), email: email.trim() || null, expiresInHours: admin ? 24 : 72 }), admin);
  return (
    <Drawer
      title={`Invite a teammate to ${place}`}
      subtitle={<>{accountFirst && <>Step 2 of 2: Invite your teammate. Your account is ready. </>}They choose a password when they open the link. They'll only see this.</>}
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
            <button
              type="button"
              className="btn btn-primary"
              disabled={spec === null || action.pending || (admin && email.trim() === '')}
              onClick={() =>
                void action.run(async () => {
                  setRefusal(null);
                  try {
                    const invite = parseInvite(await um.withStepUp(() => request(spec!)));
                    setCreated({ invite, endsAt });
                    onCreated?.();
                  } catch (error) {
                    setRefusal(error instanceof HttpError ? error : null);
                    throw error;
                  }
                })
              }
            >
              {action.pending ? 'Creating…' : 'Create invite link'}
            </button>
          </>
        )
      }
    >
      {created !== null ? (
        <div className="stack">
          <p role="status" aria-live="polite">
            {inviteSentence(created.invite, place, role, created.endsAt)}
          </p>
          <InviteLink invite={created.invite} />
        </div>
      ) : (
        <form className="drawer-form" onSubmit={(event) => event.preventDefault()}>
          <Field label={admin ? 'Their email' : 'Their email (optional)'} hint="Bind the link to one address, so nobody else can use it.">
            <input className="input" type="email" value={email} disabled={action.pending} onChange={(event) => { setEmail(event.target.value); setRefusal(null); }} />
          </Field>
          <RoleCardPicker workspaceName={place} words={data.words} role={role} onRole={setRole} ends={ends} onEnds={setEnds} date={date} onDate={setDate} />
          {admin && <span className="field-hint">An invite that gives admin access names its address and expires within a day.</span>}
          <ErrorMessage error={action.error} />
          <InviteExistingMember error={refusal} workspaceId={workspace.id} onClose={close} />
        </form>
      )}
    </Drawer>
  );
}
