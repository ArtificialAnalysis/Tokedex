// `/members/`: the organisation's people, invites and sign-in settings, with
// each person's org role and workspaces in the table and their access editor
// in the drawer. A row of workspaces narrows the people to one workspace,
// where their role there is changed and invites go there; its identity
// provider groups are in its Settings. What a principal sees is what the
// gateway lets it read: a workspace admin, the people of the workspaces they
// run. The page's decisions are in `members-view.ts`.

import Link from 'next/link';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  assignmentsAdminGrade,
  controlRequests,
  formatUtc,
  parseIdentitySettings,
  parseInvite,
  parseInviteList,
  parseResetLink,
  parseSessionEstablished,
  parseSessionList,
  parseSsoProviders,
  parseUser,
  parseUserList,
  relativeTime,
  sessionOnly,
  statusAction,
  userDrawerActions,
  userDrawerInitialTab,
  userDrawerTabs,
  valueReadFor,
} from '../../../src/user-management/shared.js';
import type { InviteView, ManagedByView, ResetLinkView, SessionView, UserView } from '../../../src/user-management/shared-dto.js';
import { Drawer, ErrorMessage, Field, PageHead, Tabs } from '../common.js';
import { DocumentationLink } from '../documentation-link.js';
import { useGateway } from '../gateway.js';
import { KeyValues } from '../observability/parts.js';
import { startSso } from './auth-fetch.js';
import { ConfirmDialog } from './confirm-dialog.js';
import { CopyAsCurl } from './copy-as-curl.js';
import { CopyButton } from './copy-button.js';
import { DataTable, type Column } from './data-table.js';
import { EmptyState } from './empty-state.js';
import { useRequiredUserManagement } from './features.js';
import { InviteDrawer, InviteLink } from './invite.js';
import { KeysStillWorking } from './keys-still-working.js';
import { memberWorkspaces, membersAsked, membersTabs, narrowedWorkspace, offersInvite, showsWorkspaceChips, type MembersTab } from './members-view.js';
import { OffboardWizard } from './offboard-wizard.js';
import { QueryTabs, UserManagementPage, useQueryState } from './page.js';
import { useDraft } from './use-draft.js';
import { useAction, useCapabilityRead, useLoaded, usePages } from './use-loaded.js';
import { WorkspaceAccessEditor, workspaceUserColumns } from './workspaces/access.js';
import { displayName, useWorkspacesData, workspaceNameOf } from './workspaces/data.js';
import { WorkspaceInviteDrawer, WorkspaceMembers } from './workspaces/members.js';
import { ALL_WORKSPACES, parseWorkspace, workspacesRequests } from '../../../src/user-management/workspaces.js';
import { PersonBudgets, usePersonBudgetPlaces } from './person-budgets.js';
import { useWorkspaceScope } from './workspace-scope.js';

const STATUS_TONES: Readonly<Record<string, string>> = { active: 'chip-ok', disabled: 'chip-neutral', deprovisioned: 'chip-err', pending: 'chip-accent', used: 'chip-ok', expired: 'chip-neutral', revoked: 'chip-err' };

function StatusChip({ status }: { status: string }) {
  return <span className={`chip ${STATUS_TONES[status] ?? 'chip-neutral'}`}>{status}</span>;
}

export function MembersPage() {
  return (
    <UserManagementPage id="members" title="Members">
      <Members />
    </UserManagementPage>
  );
}

const MEMBERS_TABS: Readonly<Record<MembersTab, { readonly label: string; readonly content: () => ReactNode }>> = {
  people: { label: 'Members', content: () => <PeopleTab /> },
  invites: { label: 'Invites', content: () => <InvitesTab /> },
  'sign-in': { label: 'Sign-in', content: () => <SignInTab /> },
};

function Members() {
  const um = useRequiredUserManagement();
  const tabs = membersTabs(um.can).map((id) => ({ id, ...MEMBERS_TABS[id] }));
  const query = useQueryState();
  const active = tabs.find((tab) => tab.id === query.get('tab'))?.id ?? tabs[0]?.id;
  const place = useMembersPlace(active === 'people');
  return (
    <div id="page-members" className="page">
      <PageHead
        title="Members"
        workspaceContext={active === 'sign-in' ? 'gateway' : place.settled ? { id: place.shown || ALL_WORKSPACES } : undefined}
        actions={<DocumentationLink slug="people-and-workspaces" anchor="roles">Members guide</DocumentationLink>}
      >
        Everyone who signs in to this gateway: {um.disclosure.people ? 'their organization role, ' : ''}the workspaces they work in, the invites waiting for them, and how everyone signs in.
      </PageHead>
      <QueryTabs tabs={tabs} />
    </div>
  );
}

/**
 * Which workspace Members is narrowed to, as its People and Invites tabs both
 * read it (`membersAsked`): the one the row of workspaces or the sidebar
 * names, or '' for every workspace. `settled` is false until the sidebar's
 * workspace and the workspaces are read, so nothing is listed for a moment as
 * everyone's. A link to a person (`followsPerson`) opens the people over
 * everyone.
 */
function useMembersPlace(followsPerson: boolean) {
  const um = useRequiredUserManagement();
  const query = useQueryState();
  const data = useWorkspacesData();
  const scope = useWorkspaceScope();
  const workspaces = useMemo(() => memberWorkspaces(data.workspaces ?? [], um.me), [data.workspaces, um.me]);
  const chips = showsWorkspaceChips(workspaces.length, data.disclosure.stage);
  const shown = narrowedWorkspace(workspaces, membersAsked(query.get('workspace'), scope?.id ?? null, chips, followsPerson && query.get('user') !== ''));
  return { query, data, scope, workspaces, chips, shown, settled: scope === null || scope.settled };
}

/**
 * The people, with a row of workspaces above them: everyone the reader sees,
 * or the people of one workspace, managed there. It opens on the workspace
 * the sidebar has selected (`membersAsked`); a chip chooses another, which
 * the sidebar then selects, or everyone (`workspace=all`), which it keeps.
 * Until the choice is read only a linked person shows: an invite begun over
 * everyone would be lost as the page moved to the workspace.
 */
function PeopleTab() {
  const place = useMembersPlace(true);
  if (!place.settled && place.query.get('user') === '') return <p className="notice">Loading…</p>;
  return (
    <div className="stack">
      <WorkspaceChips place={place} />
      {place.shown === '' ? <Everyone /> : <InWorkspace key={place.shown} workspaceId={place.shown} />}
    </div>
  );
}

type MembersPlace = ReturnType<typeof useMembersPlace>;

/**
 * The row of workspaces above the people and the invites: one narrows them
 * to it and selects it in the sidebar, keeping the tab; All workspaces
 * (`workspace=all`) widens them, which a reader who cannot choose All
 * workspaces in the sidebar needs to see every invite.
 */
function WorkspaceChips({ place }: { place: MembersPlace }) {
  const { chips, workspaces, shown, query, scope, data } = place;
  if (!chips) return null;
  const choose = (workspaceId: string) => (scope === null ? query.set({ workspace: workspaceId, user: '', userTab: '' }) : scope.select(workspaceId));
  return (
    <span className="groupby" role="group" aria-label="Workspace">
      <button type="button" className="chip" aria-pressed={shown === ''} onClick={() => query.set({ workspace: ALL_WORKSPACES, user: '', userTab: '' })}>
        All workspaces
      </button>
      {workspaces.map((workspace) => (
        <button key={workspace.id} type="button" className="chip" aria-pressed={shown === workspace.id} onClick={() => choose(workspace.id)}>
          {displayName(workspace, data.flags)}
        </button>
      ))}
    </span>
  );
}

/** One workspace's people: their roles there, and invites into it. */
function InWorkspace({ workspaceId }: { workspaceId: string }) {
  const data = useWorkspacesData();
  const workspace = useCapabilityRead(workspacesRequests.get(workspaceId), parseWorkspace);
  if (workspace.value === null) return workspace.error ? <ErrorMessage error={workspace.error} retry={workspace.reload} /> : <p className="notice">Loading…</p>;
  return (
    <WorkspaceMembers
      data={data}
      workspace={workspace.value}
      onChanged={() => {
        workspace.reload();
        data.reload();
      }}
    />
  );
}

function Everyone() {
  const um = useRequiredUserManagement();
  const query = useQueryState();
  const [status, setStatus] = useState('active');
  const pages = usePages(status);
  const after = pages.cursor;
  const [inviting, setInviting] = useState(false);
  const spec = useMemo(() => controlRequests.users({ ...(status ? { status } : {}), limit: 50, ...(after === undefined ? {} : { after }) }), [status, after]);
  const people = useLoaded(spec, parseUserList, pages.key);
  const listed = pages.listed(people);
  // Workspaces by name, never by id: until they are read the column waits.
  const workspaces = useWorkspacesData();
  const workspaceNames = workspaces.workspaces === null && workspaces.error === '' && um.can('workspaces.read') ? null : (workspaceId: string) => workspaceNameOf(workspaces, workspaceId);
  const columns: readonly Column<UserView>[] = [
    { id: 'name', header: 'Name', cell: (user) => <span className="row-strong">{user.displayName}</span>, sort: (user) => user.displayName.toLowerCase() },
    { id: 'email', header: 'Email', cell: (user) => user.email, sort: (user) => user.email },
    { id: 'status', header: 'Status', cell: (user) => <StatusChip status={user.status} />, sort: (user) => user.status },
    // Users is in the sidebar from the first run; until there are people, the org role is headed "Access", in no organisation words.
    ...workspaceUserColumns(workspaceNames, um.disclosure.people ? 'Org role' : 'Access'),
    { id: 'signin', header: 'Last sign-in', cell: (user) => relativeTime(user.lastSignInAt, Date.now()), sort: (user) => user.lastSignInAt ?? '' },
  ];
  const openId = query.get('user');
  return (
    <div className="stack">
      <ErrorMessage error={people.error} retry={people.reload} />
      <DataTable
        label="Members"
        rows={listed?.data ?? []}
        columns={columns}
        rowKey={(user) => user.id}
        loading={listed === null && people.error === ''}
        search={(user) => `${user.displayName} ${user.email}`}
        onRowClick={(user) => query.set({ user: user.id, userTab: '' })}
        filters={
          <select className="input" aria-label="Status" value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="active">Active</option>
            <option value="disabled">Disabled</option>
            <option value="deprovisioned">Offboarded</option>
            <option value="">Everyone</option>
          </select>
        }
        toolbar={
          offersInvite(null, um.can('invites.create')) ? (
            <button type="button" className="btn btn-primary" onClick={() => setInviting(true)}>
              Invite teammate
            </button>
          ) : undefined
        }
        server={pages.paging(people)}
        empty={
          listed === null ? (
            <EmptyState title="These people could not be read" />
          ) : (
            <EmptyState title="Nobody here yet">Invite a teammate: you get a link to share, no email server needed.</EmptyState>
          )
        }
      />
      {inviting && <InviteDrawer onClose={() => setInviting(false)} onCreated={people.reload} />}
      {openId !== '' && <UserDrawer key={openId} userId={openId} onClose={() => query.set({ user: '', userTab: '' })} onChanged={people.reload} />}
    </div>
  );
}

function UserDrawer({ userId, onClose, onChanged }: { userId: string; onClose: () => void; onChanged: () => void }) {
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  // The person as the gateway reads them for this reader, with what the reader may do to them: read again when the reader's grants change.
  const user = useCapabilityRead(controlRequests.user(userId), parseUser);
  // A link may open a tab (`?userTab=budget`, as a person's budget alert does), read
  // once the address is: a tab chosen in the drawer then wins.
  const query = useQueryState();
  const budgetPlaces = usePersonBudgetPlaces(user.value);
  const [chosenTab, setTab] = useState<string | null>(null);
  const draft = useDraft(user.value);
  const name = draft.value?.displayName ?? '';
  const [confirm, setConfirm] = useState<'disable' | 'enable' | 'sign-out' | null>(null);
  const [offboarding, setOffboarding] = useState(false);
  const [resetLink, setResetLink] = useState<ResetLinkView | null>(null);
  const action = useAction();
  const reload = () => {
    user.reload();
    onChanged();
  };
  const value = user.value;
  if (value === null) {
    return (
      <Drawer title="User" onClose={onClose}>
        {user.error ? <ErrorMessage error={user.error} retry={user.reload} /> : <p className="notice">Loading…</p>}
      </Drawer>
    );
  }
  // A person's profile, sign-in and offboarding are install-wide and need every grant they hold, so the gateway answers
  // what this reader may do to them: a workspace admin changes only their access there (the Access tab), an org Admin
  // acts on no Owner, and a key signed in to the dashboard takes no action that needs a person's session.
  const isSelf = um.principal.kind === 'user' && um.principal.id === value.id;
  const actions = userDrawerActions(value, isSelf);
  const tabs = userDrawerTabs(value, budgetPlaces.length > 0);
  const active = userDrawerInitialTab(chosenTab ?? query.get('userTab'), tabs);
  // Renaming someone who holds administrative authority needs a session; the drawer's reader is install-wide, so shown every role they hold.
  const rename = sessionOnly(controlRequests.renameUser(value.id, name.trim()), assignmentsAdminGrade(value.assignments));
  return (
    <>
      <Drawer title={value.displayName} subtitle={value.email} onClose={onClose}>
        <Tabs values={tabs} active={active} onChange={setTab} />
        <ErrorMessage error={action.error} />
        {active === 'Profile' && (
          <>
            <KeyValues
              values={[
                ['Status', <StatusChip key="status" status={value.status} />],
                ['Email', `${value.email}${value.emailVerified ? ' (verified)' : ''}`],
                ['Joined', `${formatUtc(value.createdAt)} · by ${value.via}`],
                ['Last sign-in', `${relativeTime(value.lastSignInAt, Date.now())}${value.lastSignInMethod ? ` · ${value.lastSignInMethod}` : ''}`],
                ['Emergency sign-in', value.breakGlass ? 'On: can sign in with a password even when single sign-on is required' : 'Off'],
                ...(value.managedBy === null ? [] : ([['Provisioned by', provisionedBy(value.managedBy)]] as const)),
                // The audit log is served to install-wide readers only, never to a workspace admin.
                ...(um.canInstallWide('audit.read') ? ([['Activity', <Link key="activity" className="doc-link" href={`/events/?resourceId=${encodeURIComponent(value.id)}`}>Their changes in the audit log</Link>]] as const) : []),
              ]}
            />
            {actions.clearProvisioning && value.managedBy !== null && (
              <div className="row-between">
                <span className="notice">{value.managedBy.providerId} cannot provision them, or sign them in, again until you clear its record here.</span>
                <button type="button" className="btn btn-secondary" disabled={action.pending} onClick={() => void action.run(() => um.withStepUp(() => request(controlRequests.clearProvisioning(value.managedBy!.providerId, value.managedBy!.recordId)))).then((ok) => ok && reload())}>
                  Allow provisioning again
                </button>
              </div>
            )}
            {actions.rename && (
              <form
                className="drawer-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void action.run(() => request(rename)).then((ok) => {
                    if (!ok) return;
                    draft.saved({ displayName: name });
                    reload();
                  });
                }}
              >
                <Field label="Name">
                  <input className="input" value={name} onChange={(event) => draft.change({ displayName: event.target.value })} />
                </Field>
                <span className="row">
                  <button type="submit" className="btn btn-secondary" disabled={action.pending || name.trim() === '' || name.trim() === value.displayName}>
                    Save
                  </button>
                  <CopyAsCurl spec={rename} />
                </span>
              </form>
            )}
          </>
        )}
        {active === 'Access' && <WorkspaceAccessEditor user={value} onChanged={reload} />}
        {active === 'Budget' && <PersonBudgets user={value} />}
        {active === 'Sessions' && <UserSessions user={value} endable={actions.endSessions} />}
        {active === 'Identities' && (
          <div className="stack-tight">
            {(value.identities ?? []).length === 0 && <p className="notice">No linked identity provider accounts.</p>}
            {(value.identities ?? []).map((identity) => (
              <div className="row-between" key={identity.id}>
                <span>
                  {identity.providerId} <span className="subtle">· {identity.issuerHost} · {identity.status}</span>
                </span>
                {actions.unlink && (
                  <button type="button" className="btn btn-ghost" disabled={action.pending} onClick={() => void action.run(() => request(controlRequests.unlinkIdentity(value.id, identity.id))).then((ok) => ok && reload())}>
                    {identity.status === 'linked' ? 'Unlink' : 'Clear'}
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
        {active === 'Danger zone' && (
          <div className="danger-zone">
            <h4>Danger zone</h4>
            <div className="row-between">
              <span className="notice">{disableNotice(value)}</span>
              <button type="button" className="btn btn-danger" disabled={action.pending} onClick={() => setConfirm(statusAction(value).verb)}>
                {statusAction(value).label}
              </button>
            </div>
            {actions.resetLink && (
              <div className="row-between">
                <span className="notice">A one-time link to set a new password, for you to send them.</span>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={action.pending}
                  onClick={() => void action.run(async () => setResetLink(parseResetLink(await request(controlRequests.resetLink(value.id)))))}
                >
                  Create reset link
                </button>
              </div>
            )}
            {resetLink !== null && (
              <div className="stack-tight">
                <p className="secret-warning">Shown once. It works until {formatUtc(resetLink.expiresAt)} and ends their other sessions and access tokens when used.</p>
                <span className="secret-field">
                  <input className="input" readOnly value={resetLink.url} aria-label="Reset link" />
                  <CopyButton text={resetLink.url} label="Copy link" className="btn btn-primary" />
                </span>
              </div>
            )}
            {actions.endSessions && (
              <div className="row-between">
                <span className="notice">Sign them out of every browser now.</span>
                <button type="button" className="btn btn-secondary" disabled={action.pending} onClick={() => setConfirm('sign-out')}>
                  Sign out everywhere
                </button>
              </div>
            )}
            {actions.offboard && (
              <div className="row-between">
                <span className="notice">They are leaving: review their keys, then remove their access for good.</span>
                <button type="button" className="btn btn-danger" onClick={() => setOffboarding(true)}>
                  Offboard…
                </button>
              </div>
            )}
          </div>
        )}
      </Drawer>
      {confirm !== null && (
        <ConfirmDialog
          title={confirm === 'disable' ? `Disable ${value.displayName}?` : confirm === 'enable' ? `Enable ${value.displayName}?` : `Sign ${value.displayName} out everywhere?`}
          body={
            confirm === 'disable'
              ? 'Their sessions end now, and their own keys and access tokens stop working until you enable them again. Nothing is deleted.'
              : confirm === 'enable'
                ? 'They can sign in again, and their keys work as they did before.'
                : (
                    <>
                      Every session they have ends now, with their access tokens and the playground keys those sessions created. They can sign in again.{' '}
                      <KeysStillWorking holder={value.id} self={isSelf} />
                    </>
                  )
          }
          confirmLabel={confirm === 'disable' ? 'Disable' : confirm === 'enable' ? 'Enable' : 'Sign out everywhere'}
          danger={confirm !== 'enable'}
          onClose={() => setConfirm(null)}
          onConfirm={async () => {
            const spec = confirm === 'disable' ? controlRequests.disableUser(value.id) : confirm === 'enable' ? controlRequests.enableUser(value.id) : controlRequests.signUserOutEverywhere(value.id);
            await um.withStepUp(() => request(spec));
            reload();
          }}
        />
      )}
      {offboarding && (
        <OffboardWizard
          user={value}
          onClose={() => setOffboarding(false)}
          onDone={() => {
            setOffboarding(false);
            reload();
          }}
        />
      )}
    </>
  );
}

function UserSessions({ user, endable }: { user: UserView; endable: boolean }) {
  const { request } = useGateway();
  const sessions = useLoaded(controlRequests.userSessions(user.id), parseSessionList);
  const action = useAction();
  const columns: readonly Column<SessionView>[] = [
    { id: 'client', header: 'Browser', cell: (session) => session.client.agent ?? 'Unknown browser' },
    { id: 'method', header: 'Signed in with', cell: (session) => session.method.replace(/_/g, ' ') },
    { id: 'seen', header: 'Last active', cell: (session) => relativeTime(session.lastSeenAt, Date.now()) },
    ...(endable
      ? [
          {
            id: 'end',
            header: '',
            cell: (session: SessionView) => (
              <button type="button" className="btn btn-ghost" disabled={action.pending} onClick={() => void action.run(() => request(controlRequests.endUserSession(user.id, session.id))).then((ok) => ok && sessions.reload())}>
                Sign out
              </button>
            ),
          },
        ]
      : []),
  ];
  return (
    <div className="stack-tight">
      <ErrorMessage error={sessions.error || action.error} />
      <DataTable label={`${user.displayName}'s sessions`} rows={sessions.value ?? []} columns={columns} rowKey={(session) => session.id} loading={sessions.value === null} empty={<p className="notice">No sessions.</p>} />
    </div>
  );
}

/** The invites into the workspace Members is narrowed to, as its people are; every invite with All workspaces. */
function InvitesTab() {
  const place = useMembersPlace(false);
  const [status, setStatus] = useState<'pending' | ''>('pending');
  if (!place.settled) return <p className="notice">Loading…</p>;
  return (
    <div className="stack">
      <WorkspaceChips place={place} />
      {/* A new link or an error shown for one workspace is that workspace's: the list starts afresh in the next. */}
      <Invites key={place.shown} place={place} status={status} onStatus={setStatus} />
    </div>
  );
}

function Invites({ place, status, onStatus }: { place: MembersPlace; status: 'pending' | ''; onStatus: (status: 'pending' | '') => void }) {
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const spec = controlRequests.invites(status === '' ? undefined : status, place.shown === '' ? undefined : place.shown);
  const invites = useLoaded(spec, parseInviteList);
  // Another workspace's invites stay until this one's land; they are not shown as this one's.
  const listed = valueReadFor(spec, invites);
  const action = useAction();
  const [link, setLink] = useState<InviteView | null>(null);
  const [inviting, setInviting] = useState(false);
  const manage = um.can('invites.create');
  // Narrowed to a workspace, Invite teammate invites there, as its people's view does, while the reader may.
  const narrowed = useCapabilityRead(place.shown === '' ? null : workspacesRequests.get(place.shown), parseWorkspace);
  const invitesHere = place.shown === '' ? offersInvite(null, manage) : narrowed.value !== null && offersInvite(narrowed.value, manage);
  const columns: readonly Column<InviteView>[] = [
    { id: 'email', header: 'For', cell: (invite) => invite.email ?? <span className="muted">Anyone with the link</span>, sort: (invite) => invite.email ?? '' },
    { id: 'target', header: 'Access', cell: (invite) => invite.targetLabel },
    { id: 'status', header: 'Status', cell: (invite) => <StatusChip status={invite.status} /> },
    { id: 'expires', header: 'Expires', cell: (invite) => relativeTime(invite.expiresAt, Date.now()), sort: (invite) => invite.expiresAt ?? '' },
    {
      id: 'actions',
      header: '',
      cell: (invite) =>
        manage && (invite.status === 'pending' || invite.status === 'expired') ? (
          <span className="row">
            <button type="button" className="btn btn-ghost" disabled={action.pending} onClick={() => void action.run(async () => setLink(parseInvite(await request(controlRequests.regenerateInvite(invite.id))))).then((ok) => ok && invites.reload())}>
              New link
            </button>
            {invite.status === 'pending' && (
              <button type="button" className="btn btn-ghost" disabled={action.pending} onClick={() => void action.run(() => request(controlRequests.revokeInvite(invite.id))).then((ok) => ok && invites.reload())}>
                Withdraw
              </button>
            )}
          </span>
        ) : null,
    },
  ];
  return (
    <div className="stack">
      <ErrorMessage error={invites.error || action.error} retry={invites.reload} />
      {link !== null && <InviteLink invite={link} />}
      {place.shown !== '' && <p className="muted">Invites into {workspaceNameOf(place.data, place.shown)}.</p>}
      <DataTable
        label="Invites"
        rows={listed ?? []}
        columns={columns}
        rowKey={(invite) => invite.id}
        loading={listed === null && invites.error === ''}
        filters={
          <select className="input" aria-label="Which invites" value={status} onChange={(event) => onStatus(event.target.value as 'pending' | '')}>
            <option value="pending">Waiting</option>
            <option value="">All</option>
          </select>
        }
        toolbar={
          invitesHere ? (
            <button type="button" className="btn btn-primary" onClick={() => setInviting(true)}>
              Invite teammate
            </button>
          ) : undefined
        }
        empty={<EmptyState title="No invites waiting" />}
      />
      {inviting &&
        (place.shown !== '' && narrowed.value !== null ? (
          <WorkspaceInviteDrawer data={place.data} workspace={narrowed.value} onClose={() => setInviting(false)} onCreated={invites.reload} />
        ) : (
          <InviteDrawer onClose={() => setInviting(false)} onCreated={invites.reload} />
        ))}
    </div>
  );
}

function SignInTab() {
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const providers = useLoaded(controlRequests.ssoProviders(), parseSsoProviders);
  const settings = useLoaded(controlRequests.identitySettings(), parseIdentitySettings);
  const action = useAction();
  const form = useDraft(settings.value);
  const draft = form.value;
  const [signOutAll, setSignOutAll] = useState(false);
  const [test, setTest] = useState<Record<string, unknown> | null>(null);
  // A test sign-in comes back to this tab with its result's id in the fragment.
  useEffect(() => {
    const match = /^#sso_test=([A-Za-z0-9_-]{1,64})$/.exec(window.location.hash);
    if (match === null) return;
    window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
    request({ url: `/control/v1/sso-providers/test-results/${match[1]}`, method: 'GET', headers: {} }).then(
      (json) => setTest(json as Record<string, unknown>),
      () => undefined,
    );
  }, [request]);
  const manage = um.can('identity.manage');
  const patch = draft === null || settings.value === null ? null : Object.fromEntries(Object.entries(draft).filter(([name, value]) => name !== 'providers' && name !== 'warnings' && (settings.value as unknown as Record<string, unknown>)[name] !== value));
  const save = patch === null ? null : controlRequests.updateIdentitySettings(patch);
  const manageable = (providers.value ?? []).length > 0;
  return (
    <div className="stack">
      <ErrorMessage error={providers.error || settings.error || action.error} />
      <section className="um-card" aria-labelledby="providers-title">
        <h3 id="providers-title">Identity providers</h3>
        <p>Configured on the gateway host, in the file TOKEDEX_OIDC_PROVIDERS_FILE names. Read-only here.</p>
        {(providers.value ?? []).length === 0 && <p className="notice">None configured.</p>}
        {(providers.value ?? []).map((provider) => (
          <div className="row-between" key={provider.id}>
            <span>
              <strong>{provider.displayName}</strong> <span className="subtle">· {provider.issuerHost} · {provider.enabled ? provider.discoveryState : 'off until TOKEDEX_PUBLIC_URL is set'}</span>
              {provider.scim !== null && (
                <span className="subtle">
                  {' '}· SCIM at <code>{provider.scim.path}</code>
                  {provider.scim.waiting > 0 && ` · ${provider.scim.waiting} waiting`}
                  {provider.scim.conflicts > 0 && ` · ${provider.scim.conflicts} joined to another account than the one they sign in to`}
                </span>
              )}
              {provider.scim !== null && um.can('users.manage') && provider.scim.removedUnjoined.map((record) => (
                <span className="row" key={record.id}>
                  <span className="subtle">{record.userName}, deleted before anyone signed in</span>
                  <button type="button" className="btn btn-ghost" disabled={action.pending} onClick={() => void action.run(() => um.withStepUp(() => request(controlRequests.clearProvisioning(provider.id, record.id)))).then((ok) => ok && providers.reload())}>
                    Allow provisioning again
                  </button>
                </span>
              ))}
            </span>
            <span className="row">
              <button type="button" className="btn btn-ghost" disabled={action.pending} onClick={() => void action.run(() => request(controlRequests.checkSsoProvider(provider.id))).then((ok) => ok && providers.reload())}>
                Check
              </button>
              {provider.enabled && (
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => void startSso(provider.id, 'test', { csrfToken: um.session.csrfToken(), returnTo: '/members/?tab=sign-in' }).then((problem) => problem !== null && action.setError(problem))}
                >
                  Test sign-in
                </button>
              )}
            </span>
          </div>
        ))}
        {test !== null && (
          <div className="stack-tight">
            <h4 className="section-title">Test sign-in result: {String(test['outcome'] ?? 'unknown').replace(/_/g, ' ')}</h4>
            <pre>{JSON.stringify({ claims: test['claims'], assignments: test['assignments'] }, null, 2)}</pre>
            <p className="notice">{String(test['note'] ?? 'Nothing was created.')}</p>
          </div>
        )}
      </section>
      {draft !== null && (
        <form
          className="um-card"
          onSubmit={(event) => {
            event.preventDefault();
            if (save !== null)
              void action.run(() => request(save)).then((ok) => {
                if (!ok) return;
                if (patch !== null) form.saved(patch);
                settings.reload();
                // Every new-password field states the minimum, read from the sign-in plane's discovery.
                if (patch !== null && 'minPasswordLength' in patch) um.session.rediscover();
              });
          }}
        >
          <h3>Sign-in settings</h3>
          {draft.warnings.map((warning) => (
            <p className="um-banner warn" key={warning}>
              {warning}
            </p>
          ))}
          <label className="option-row">
            <input type="checkbox" checked={draft.passwordLogin} disabled={!manage} onChange={(event) => form.change({ passwordLogin: event.target.checked })} />
            <span>Passwords can sign in</span>
          </label>
          <label className="option-row">
            <input type="checkbox" checked={draft.ssoRequired} disabled={!manage || !manageable} onChange={(event) => form.change({ ssoRequired: event.target.checked })} />
            <span>
              Require single sign-on
              <span className="field-hint">Everyone signs in through an identity provider; only accounts with emergency sign-in, and the master key, keep a password.</span>
            </span>
          </label>
          <div className="field-row">
            <Field label="Idle timeout (minutes)">
              <input className="input" inputMode="numeric" value={draft.sessionIdleMinutes} disabled={!manage} onChange={(event) => form.change({ sessionIdleMinutes: Number(event.target.value.replace(/\D/g, '')) || 0 })} />
            </Field>
            <Field label="Longest session (hours)">
              <input className="input" inputMode="numeric" value={draft.sessionAbsoluteHours} disabled={!manage} onChange={(event) => form.change({ sessionAbsoluteHours: Number(event.target.value.replace(/\D/g, '')) || 0 })} />
            </Field>
          </div>
          <Field label="Shortest password (characters)" hint="From 8 to 64. Common passwords are refused at any length.">
            <input
              className="input input-narrow"
              type="number"
              min={8}
              max={64}
              value={draft.minPasswordLength}
              disabled={!manage}
              onChange={(event) => form.change({ minPasswordLength: Number(event.target.value.replace(/\D/g, '')) || 0 })}
            />
          </Field>
          {manage && (
            <span className="row">
              <button type="submit" className="btn btn-primary" disabled={action.pending || save === null || Object.keys(patch ?? {}).length === 0}>
                Save
              </button>
              <CopyAsCurl spec={save} />
              <button type="button" className="btn btn-danger push-end" onClick={() => setSignOutAll(true)}>
                Sign everyone out
              </button>
            </span>
          )}
        </form>
      )}
      {signOutAll && (
        <ConfirmDialog
          title="Sign everyone out?"
          body="Every session ends now, for every person and the master key, with the playground keys they created and everyone's access tokens. Every other key keeps working. You stay signed in."
          confirmLabel="Sign everyone out"
          onClose={() => setSignOutAll(false)}
          onConfirm={async () => {
            const reply = (await um.withStepUp(() => request(controlRequests.signOutEveryone()))) as { csrfToken?: unknown };
            // Whoever asked is signed in again under the new epoch, with a new CSRF token.
            if (typeof reply.csrfToken === 'string') um.session.adopt(parseSessionEstablished(reply));
          }}
        />
      )}
    </div>
  );
}

/** Who provisions a person over SCIM, and what their provider and an administrator say of them. */
function provisionedBy(managedBy: ManagedByView): string {
  if (managedBy.removed) return `${managedBy.providerId} · deleted there`;
  const there = managedBy.idpActive ? 'active there' : 'deactivated there';
  return managedBy.localHold ? `${managedBy.providerId} · ${there} · held disabled here` : `${managedBy.providerId} · ${there} · name and email are set there`;
}

function disableNotice(user: UserView): string {
  const managed = user.managedBy !== null && !user.managedBy.removed ? user.managedBy : null;
  if (managed === null) return user.status === 'disabled' ? 'Let them sign in and use their keys again.' : 'Pause them: sessions end and their keys stop working, and enabling brings everything back.';
  if (managed.localHold) return `Release your hold. They are active again only while ${managed.providerId} says they are.`;
  if (user.status === 'disabled') return `${managed.providerId} has deactivated them. Hold them disabled here, so its later "active" does not enable them.`;
  return `Pause them: sessions end and their keys stop working. They stay disabled, whatever ${managed.providerId} says, until you release the hold.`;
}
