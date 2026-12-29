// How the people screens show a person's workspaces: the Users table's org
// role and workspaces columns, the access editor in a person's drawer on
// `/members/` (their org role and their role in each workspace, with an end
// date, which can be changed), the target picker the "Invite teammate"
// drawer shows (where they will work and what they can do there), and what
// an offboarding review lists about their workspaces.

import { Fragment, useEffect, useId, useMemo, useState } from 'react';
import { assignmentsAdminGrade, controlRequests, parseUser, sessionOnly } from '../../../../src/user-management/shared.js';
import type { InviteTargetView, OffboardingPlanView, RoleAssignmentView, UserView } from '../../../../src/user-management/shared-dto.js';
import {
  ACCESS_EDIT_PROVIDED,
  ACCESS_EDIT_TOO_LARGE,
  ORG_ROLES,
  WORKSPACE_ROLES,
  accessEditBody,
  accessEditOf,
  accessEditPlan,
  accessEditUnsaved,
  accessEditable,
  accessEndDay,
  accessEndOfEntry,
  accessEndTitle,
  accessEndsAt,
  accessEntryOffers,
  accessOrgRoleOffered,
  endedRolesCleared,
  endedRolesNotice,
  keepAccessEdits,
  managesAssignment,
  offboardingRoleText,
  orgRoleOf,
  roleChangeFits,
  parseWorkspaceFlags,
  workspaceDisclosure,
  workspaceInviteTarget,
  workspaceAccessSummary,
  workspaceWords,
  type AccessEndsChoice,
  type AccessEntry,
  type OrgRole,
  type WorkspaceRole,
} from '../../../../src/user-management/workspaces.js';
import { ErrorMessage } from '../../common.js';
import { useGateway } from '../../gateway.js';
import { CopyAsCurl } from '../copy-as-curl.js';
import type { Column } from '../data-table.js';
import { useRequiredUserManagement } from '../features.js';
import { useQueryState } from '../page.js';
import { useDraft } from '../use-draft.js';
import { useAction } from '../use-loaded.js';
import { AccessEndDialog } from './access-end.js';
import { displayName, useWorkspacesData } from './data.js';
import { RoleCardPicker } from './members.js';
import { workspaceToAdd } from '../members-view.js';

const ORG_ROLE_WORDS: Readonly<Record<OrgRole, { readonly label: string; readonly solo: string; readonly team: string }>> = {
  owner: { label: 'Owner', solo: 'Everything, including sign-in settings.', team: 'Everything, including sign-in settings and ownership.' },
  admin: { label: 'Admin', solo: 'Everything except sign-in settings.', team: 'Everything except sign-in settings; admin of every workspace.' },
  viewer: { label: 'Viewer', solo: 'Reads every key, budget and report; spends nothing.', team: 'Reads every workspace, key, budget and report, and the audit log; spends nothing without a workspace role.' },
  member: { label: 'Member', solo: 'Signs in, and nothing else yet.', team: 'Signs in; everything else, the playground included, comes from workspace roles.' },
};

const ROLE_WORDS: Readonly<Record<WorkspaceRole, string>> = { admin: 'Admin', developer: 'Developer', viewer: 'Viewer' };

/** The Users table's columns after the shared ones: each person's org role and workspaces. */
/** How many of a person's workspaces the Users table names before it counts the rest. */
const WORKSPACES_SHOWN = 2;

/**
 * The Users table's role columns: the org role, and each workspace by name
 * with the role there, the first few named and the rest counted, every one
 * in the cell's tooltip. `nameOf` is null until the workspaces are read, so
 * no workspace id stands in for a name meanwhile. A one-person install calls
 * the org role "Access", in no organisation words.
 */
export function workspaceUserColumns(nameOf: ((workspaceId: string) => string) | null, orgHeader: string): readonly Column<UserView>[] {
  return [
    {
      id: 'org-role',
      header: orgHeader,
      cell: (user) => {
        const role = orgRoleOf(user, Date.now());
        return role === null ? '—' : role.charAt(0).toUpperCase() + role.slice(1);
      },
      sort: (user) => orgRoleOf(user, Date.now()) ?? '',
    },
    {
      id: 'workspaces',
      header: 'Workspaces',
      cell: (user) => {
        // An org Owner or Admin is admin of every workspace, whatever roles they hold in some.
        const org = orgRoleOf(user, Date.now());
        if (org === 'owner' || org === 'admin') return 'All workspaces';
        if (nameOf === null) return <span className="muted">…</span>;
        const held = workspaceAccessSummary(user, nameOf, Date.now());
        if (held.length === 0) return <span className="muted">—</span>;
        const rest = held.length - WORKSPACES_SHOWN;
        return (
          <span title={held.join('\n')}>
            {held.slice(0, WORKSPACES_SHOWN).join(', ')}
            {rest > 0 && <span className="muted"> +{rest} more</span>}
          </span>
        );
      },
    },
  ];
}

function useWords() {
  const um = useRequiredUserManagement();
  return useMemo(() => {
    const flags = parseWorkspaceFlags(um.features?.workspaces);
    const disclosure = workspaceDisclosure(flags, um.tier);
    return { flags, disclosure, words: workspaceWords(disclosure) };
  }, [um.features, um.tier]);
}

/**
 * The Access tab of a person's drawer: their org role and their role in
 * each workspace, until when. An org administrator edits it here; the roles
 * a provider's groups give are shown, and changed only by the provider.
 * Whoever the gateway says may change when a workspace role ends (its
 * `changeable`) is offered that change on its own, saved at once, while no
 * other edit is pending.
 */
export function WorkspaceAccessEditor({ user, onChanged }: { user: UserView; onChanged: () => void }) {
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const id = useId();
  const { words } = useWords();
  const query = useQueryState();
  const data = useWorkspacesData();
  const { names } = data;
  // What the editor starts from, and when it read the person: the org role is the one running then (`accessEditBody`).
  const read = useMemo(() => accessEditOf(user, Date.now()), [user]);
  const draft = useDraft(read, { start: read, keep: keepAccessEdits });
  const { startedAt, orgRole, entries } = draft.value ?? read;
  const setEntries = (changed: readonly AccessEntry[]) => draft.change({ entries: changed });
  const [adding, setAdding] = useState(() => query.get('addWorkspace'));
  // The role a workspace is added with, chosen beside it as among a workspace's people; still changeable in its row before saving.
  const [addingRole, setAddingRole] = useState<WorkspaceRole>('developer');
  const [ending, setEnding] = useState<{ readonly assignment: RoleAssignmentView; readonly place: string } | null>(null);
  const action = useAction();
  // Said under Save once a save went through, until the next edit.
  const [saved, setSaved] = useState(false);
  // A workspace admin changes the roles in their workspaces among its people on Members.
  const editable = accessEditable(um.me, user);
  const provided = user.assignments.filter((assignment) => assignment.source === 'idp');
  const manages = (assignment: RoleAssignmentView) => managesAssignment(um.me, assignment);
  const now = Date.now();
  const body = editable ? accessEditBody(user, orgRole, entries, manages, now, startedAt) : null;
  // A change that hands out administrative authority, or touches someone who holds it, needs a session (an editor is shown every role).
  const spec = body === null ? null : sessionOnly(controlRequests.setAssignments(user.id, body), assignmentsAdminGrade([...user.assignments, ...body.assignments]));
  const cleared = endedRolesNotice(endedRolesCleared(user, body, manages, now), names);
  // With /me read, the reader manages every role, so a body it cannot send takes away one a provider's grant keeps.
  const unsendable = editable && um.me !== null && body === null;
  const tooLarge = body !== null && !roleChangeFits(body);
  const open = (data.workspaces ?? []).filter((workspace) => !entries.some((entry) => entry.workspaceId === workspace.id));
  const chosenWorkspace = workspaceToAdd(adding, open, entries);
  // Where a workspace admin changes this person's access: the people of each workspace of theirs the person is in.
  const runs = (data.workspaces ?? []).filter((workspace) => entries.some((entry) => entry.workspaceId === workspace.id) && managesAssignment(um.me, { scope: { workspaceId: workspace.id } }));
  const unsaved = accessEditUnsaved(user, orgRole, entries, startedAt);
  useEffect(() => {
    if (unsaved) setSaved(false);
  }, [unsaved]);
  const endsOf = (entry: AccessEntry) => accessEndOfEntry(user, entry, um.me);
  /** The route replaces every role the reader manages and has no revision, so saving reads the person again and refuses when what this started from changed. */
  async function save() {
    const plan = accessEditPlan(user, parseUser(await request(controlRequests.user(user.id))), orgRole, entries, manages, Date.now(), startedAt);
    if ('problem' in plan) throw new Error(plan.problem);
    await request(controlRequests.setAssignments(user.id, plan.body));
  }
  return (
    <div className="stack">
      <div className="field">
        {/* Members is in the sidebar from the first run; until there are people, the org role is "Access", in no organisation words. */}
        <label className="field-label" htmlFor={`${id}-org`}>
          {um.disclosure.people ? 'Org role' : 'Access'}
        </label>
        {editable ? (
          <select id={`${id}-org`} className="input input-narrow" value={orgRole ?? ''} disabled={!accessOrgRoleOffered(user, startedAt)} onChange={(event) => draft.change({ orgRole: (event.target.value || null) as OrgRole | null })}>
            <option value="">None</option>
            {ORG_ROLES.map((role) => (
              <option key={role} value={role}>
                {ORG_ROLE_WORDS[role].label}
              </option>
            ))}
          </select>
        ) : (
          <span>{orgRole === null ? 'None' : ORG_ROLE_WORDS[orgRole].label}</span>
        )}
        {orgRole !== null && <span className="field-hint">{words.limits === 'limits' ? ORG_ROLE_WORDS[orgRole].solo : ORG_ROLE_WORDS[orgRole].team}</span>}
      </div>
      <div className="tbl-scroll">
        <table className="tbl access-table" aria-label={`${user.displayName}'s workspaces`}>
          <thead>
            <tr>
              <th>Workspace</th>
              <th>Access</th>
              <th>Ends</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {entries.map((entry) => (
              <tr key={entry.workspaceId}>
                <td>{names.get(entry.workspaceId) ?? entry.workspaceId}</td>
                <td>
                  {editable ? (
                    <select className="input input-narrow" aria-label={`Access in ${names.get(entry.workspaceId) ?? entry.workspaceId}`} value={entry.role} disabled={!accessEntryOffers(user, entry, now).role} onChange={(event) => setEntries(entries.map((other) => (other === entry ? { ...other, role: event.target.value as WorkspaceRole } : other)))}>
                      {WORKSPACE_ROLES.map((role) => (
                        <option key={role} value={role}>
                          {ROLE_WORDS[role]}
                        </option>
                      ))}
                    </select>
                  ) : (
                    ROLE_WORDS[entry.role]
                  )}
                </td>
                <td>
                  <span className="row">
                    {accessEndDay(entry.expiresAt, now)}
                    {endsOf(entry) !== null && (
                      <button
                        type="button"
                        className="link-button"
                        aria-label={accessEndTitle(user, endsOf(entry)!, names.get(entry.workspaceId) ?? entry.workspaceId)}
                        disabled={unsaved}
                        title={unsaved ? 'Save or undo your other changes first' : undefined}
                        onClick={() => setEnding({ assignment: endsOf(entry)!, place: names.get(entry.workspaceId) ?? entry.workspaceId })}
                      >
                        Change
                      </button>
                    )}
                  </span>
                </td>
                <td>
                  {editable && accessEntryOffers(user, entry, now).remove && (
                    <button type="button" className="btn btn-ghost" onClick={() => setEntries(entries.filter((other) => other !== entry))}>
                      Remove
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {provided.map((assignment) => (
              <tr key={assignment.id}>
                <td>{assignment.scope['workspaceId'] === undefined ? 'Organization' : names.get(assignment.scope['workspaceId']) ?? assignment.scope['workspaceId']}</td>
                <td>{assignment.role.replace(/^workspace_/, '').replace(/^./, (first) => first.toUpperCase())}</td>
                <td>{assignment.expiresAt === null ? 'Never' : assignment.expiresAt.slice(0, 10)}</td>
                <td>
                  <span className="chip chip-neutral">From {assignment.providerId ?? 'the identity provider'} · change it there</span>
                </td>
              </tr>
            ))}
            {entries.length === 0 && provided.length === 0 && (
              <tr>
                <td colSpan={4} className="notice">
                  No workspace yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {editable && open.length > 0 && (
        <span className="row">
          <select className="input input-narrow" aria-label="Add to a workspace" value={chosenWorkspace} onChange={(event) => setAdding(event.target.value)}>
            <option value="">Add to a workspace…</option>
            {open.map((workspace) => (
              <option key={workspace.id} value={workspace.id}>
                {displayName(workspace, data.flags)}
              </option>
            ))}
          </select>
          <select className="input input-narrow access-add-role" aria-label="Their access there" value={addingRole} onChange={(event) => setAddingRole(event.target.value as WorkspaceRole)}>
            {WORKSPACE_ROLES.map((role) => (
              <option key={role} value={role}>
                {ROLE_WORDS[role]}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={chosenWorkspace === ''}
            onClick={() => {
              setEntries([...entries, { workspaceId: chosenWorkspace, role: addingRole, expiresAt: null, assignmentId: null }]);
              setAdding('');
              setAddingRole('developer');
            }}
          >
            Add
          </button>
        </span>
      )}
      {editable ? (
        <div className="stack-tight">
          <span className="row">
            {/* Nothing to save until something changes: an enabled Save that saves nothing reads as a save that did nothing. */}
            <button
              type="button"
              className="btn btn-primary"
              disabled={action.pending || !unsaved || spec === null || tooLarge}
              onClick={() =>
                void action.run(save).then((ok) => {
                  if (!ok) return;
                  setSaved(true);
                  draft.saved({ orgRole, entries });
                  onChanged();
                })
              }
            >
              {action.pending ? 'Saving…' : 'Save access'}
            </button>
            {unsaved && <CopyAsCurl spec={spec} />}
          </span>
          {unsaved && !action.pending && <p className="notice">You have unsaved changes.</p>}
          {saved && !unsaved && (
            <p className="form-ok" role="status">
              Access saved.
            </p>
          )}
        </div>
      ) : (
        <p className="notice">
          {!um.can('users.manage') ? (
            'Ask an org Admin to change their access.'
          ) : runs.length === 0 ? (
            'Change their access in a workspace from its people: choose the workspace above the list.'
          ) : (
            <>
              Change their access in a workspace from its people:{' '}
              {runs.map((workspace, index) => (
                <Fragment key={workspace.id}>
                  {index > 0 && ', '}
                  <button type="button" className="link-button" onClick={() => query.set({ workspace: workspace.id, user: '', userTab: '' })}>
                    {displayName(workspace, data.flags)}
                  </button>
                </Fragment>
              ))}
              .
            </>
          )}
        </p>
      )}
      {cleared !== null && <p className="notice">{cleared}</p>}
      {unsendable && <p className="form-error">{ACCESS_EDIT_PROVIDED}</p>}
      {tooLarge && <p className="form-error">{ACCESS_EDIT_TOO_LARGE}</p>}
      <ErrorMessage error={action.error || data.error} />
      {ending !== null && <AccessEndDialog user={user} assignment={ending.assignment} place={ending.place} names={names} onClose={() => setEnding(null)} onChanged={onChanged} />}
    </div>
  );
}

/**
 * Where an invited person will work and what they can do there. A solo
 * install offers its workspaces and plain descriptions; a team also offers the
 * whole organisation's roles. Each choice is one of the gateway's invite
 * targets, so the subset rule has already filtered what the inviter may give.
 */
export function WorkspaceInvitePicker({
  targets,
  value,
  onChange,
}: {
  targets: readonly InviteTargetView[];
  value: unknown;
  onChange: (target: unknown, adminGrade: boolean) => void;
}) {
  const id = useId();
  const { disclosure, words, flags } = useWords();
  const places = useMemo(() => {
    const seen = new Map<string, string>();
    for (const option of targets) {
      const target = option.target as { readonly workspaceId?: string } | null;
      if (target?.workspaceId !== undefined && !seen.has(target.workspaceId)) {
        // "Developer of Acme": the label names the workspace after its role.
        seen.set(target.workspaceId, option.label.replace(/^\w+ of /, ''));
      }
    }
    return [...seen];
  }, [targets]);
  const orgTargets = targets.filter((option) => (option.target as { readonly workspaceId?: string } | null)?.workspaceId === undefined);
  const current = value as { readonly workspaceId?: string; readonly role?: string; readonly accessEndsAt?: string } | undefined;
  const firstOther = places.find(([workspaceId]) => workspaceId !== 'ws_default')?.[0] ?? places[0]?.[0] ?? 'org';
  const [place, setPlace] = useState<string>(current?.workspaceId ?? firstOther);
  const [role, setRole] = useState<WorkspaceRole>((WORKSPACE_ROLES as readonly string[]).includes(current?.role ?? '') ? (current!.role as WorkspaceRole) : 'developer');
  const [orgRole, setOrgRole] = useState<string>((orgTargets.find((option) => !option.adminGrade)?.target as { readonly role?: string } | undefined)?.role ?? 'member');
  const [ends, setEnds] = useState<AccessEndsChoice>('never');
  const [date, setDate] = useState('');
  const placeName = places.find(([workspaceId]) => workspaceId === place)?.[1] ?? (place === 'ws_default' ? flags.defaultName : place);
  useEffect(() => {
    if (place === 'org') {
      const option = orgTargets.find((entry) => (entry.target as { readonly role?: string }).role === orgRole);
      if (option !== undefined) onChange(option.target, option.adminGrade);
      return;
    }
    const option = targets.find((entry) => {
      const target = entry.target as { readonly workspaceId?: string; readonly role?: string };
      return target.workspaceId === place && target.role === role;
    });
    const endsAt = accessEndsAt(ends, date, Date.now());
    onChange(workspaceInviteTarget(place, role, endsAt), option?.adminGrade ?? role === 'admin');
  }, [place, role, orgRole, ends, date]);
  return (
    <div className="stack">
      <fieldset className="field">
        <legend className="field-label">Where they will work</legend>
        <select className="input" aria-label="Where they will work" value={place} onChange={(event) => setPlace(event.target.value)}>
          {!disclosure.soloWords && orgTargets.length > 0 && <option value="org">The whole organisation</option>}
          {places.map(([workspaceId, name]) => (
            <option key={workspaceId} value={workspaceId}>
              {workspaceId === 'ws_default' ? flags.defaultName : name}
            </option>
          ))}
        </select>
        {place === 'ws_default' && places.length === 1 && (
          <span className="field-hint">
            They join {flags.defaultName}, the workspace every install has, so there's nothing to set up first. Add workspaces later to keep teams' keys and budgets apart.
          </span>
        )}
      </fieldset>
      {place === 'org' ? (
        <fieldset className="field">
          <legend className="field-label">What they can do</legend>
          {orgTargets.map((option) => {
            const name = (option.target as { readonly role?: string }).role ?? '';
            const known = ORG_ROLE_WORDS[name as OrgRole];
            return (
              <label className="option-row" key={name}>
                <input type="radio" name={`${id}-org`} checked={orgRole === name} onChange={() => setOrgRole(name)} />
                <span>
                  {known?.label ?? option.label}
                  <span className="field-hint">{known === undefined ? option.description ?? '' : disclosure.soloWords ? known.solo : known.team}</span>
                </span>
              </label>
            );
          })}
        </fieldset>
      ) : (
        <RoleCardPicker workspaceName={placeName} words={words} role={role} onRole={setRole} ends={ends} onEnds={setEnds} date={date} onDate={setDate} />
      )}
    </div>
  );
}

/** What an offboarding review lists about the person's workspaces, beside the decisions on their keys. */
export function WorkspacesOffboarding({ plan }: { plan: OffboardingPlanView }) {
  const roles = plan.roles;
  if (roles.length === 0 && plan.transferTargets.length === 0) return null;
  return (
    <section className="stack-tight" aria-label="Their workspaces">
      <h4 className="section-title">Their workspaces</h4>
      {roles.length > 0 && (
        <ul>
          {roles.map((role, index) => (
            <li key={index}>{offboardingRoleText(role)}</li>
          ))}
        </ul>
      )}
      <p className="notice">
        Their personal keys stop when they are offboarded, or the moment they are disabled. A personal key moved to its workspace keeps its id and history, with a new secret. A workspace's own API keys keep working unless rotated or revoked here, but an admin key whose secret they hold stops with them: rotate it to keep it working, or revoke it.
      </p>
    </section>
  );
}
