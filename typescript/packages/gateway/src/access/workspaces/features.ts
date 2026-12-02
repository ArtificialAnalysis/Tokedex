// Progressive disclosure: what the dashboard shows at each stage, from one
// function. `GET /control/v1/features` carries these flags as `workspaces`,
// beside the foundation's `identityTier` (solo, team, enterprise).
//
//   solo      one person and only the Default workspace: its keys, and
//             nothing that names a role, a policy or an organisation.
//   multi     a second workspace exists, still one person: the switcher
//             and pause.
//   team      a second person: people, invites, roles and the org policies.
//   scoped    a person who works only inside workspaces: their own
//             workspaces, locked to one when they have one.
//
// The dashboard calls them workspaces at every stage. A solo install's flags
// are exactly the solo set, so no team or enterprise flag can reach the
// first-run screens through them.

import {
  liveAssignmentsOf,
  type ControlPrincipal,
  type MultiWorkspacesFeatures,
  type SoloWorkspacesFeatures,
  type WorkspacesFeaturesDto,
} from '../contract/index.js';
import { DEFAULT_WORKSPACE_ID, DEFAULT_WORKSPACE_NAME } from './model.js';
import { keyAccess, orgRoleOf, workspaceRolesOf, type WorkspacesState } from './state.js';

export const SOLO_FEATURE_KEYS = ['stage', 'defaultName'] as const satisfies readonly (keyof SoloWorkspacesFeatures)[];

export function features(vs: WorkspacesState, principal: ControlPrincipal, now: number) {
  const open = [...vs.workspaces].filter(([, workspace]) => workspace.status !== 'archived');
  const others = open.filter(([id]) => id !== DEFAULT_WORKSPACE_ID);
  const people = [...vs.users.values()].filter((user) => user.status === 'active').length;
  const defaultName = vs.workspaces.get(DEFAULT_WORKSPACE_ID)?.name ?? DEFAULT_WORKSPACE_NAME;

  if (principal.kind === 'user') {
    const live = liveAssignmentsOf(vs, principal.userId, now);
    const orgRole = orgRoleOf(live);
    if (orgRole === null || orgRole === 'member') {
      const reach = [...workspaceRolesOf(live).keys()].filter((id) => vs.workspaces.get(id)?.status !== 'archived').sort();
      return {
        stage: 'scoped',
        switcher: reach.length > 1,
        lockedWorkspaceId: reach.length === 1 ? reach[0]! : '',
        mintsOwnKeys: reach.some((id) => keyAccess(vs, principal.userId, id, now).allowed),
      } satisfies WorkspacesFeaturesDto;
    }
  }

  if (people < 2 && others.length === 0) return { stage: 'solo', defaultName } satisfies WorkspacesFeaturesDto;

  const multi = {
    defaultName,
    switcher: true,
    pause: true,
    workspaceCount: open.length,
  } satisfies Omit<MultiWorkspacesFeatures, 'stage'>;
  if (people < 2) return { stage: 'multi', ...multi } satisfies WorkspacesFeaturesDto;
  const delegated = [...vs.assignments.values()].some((assignments) => assignments.some((assignment) => assignment.role === 'workspace_admin'));
  return {
    stage: 'team',
    ...multi,
    people: true,
    invites: true,
    roles: true,
    policies: true,
    delegated,
    idpBindings: open.some(([, workspace]) => workspace.idpBindings.length > 0),
    lockIdpBindings: vs.org.lockIdpBindings,
  } satisfies WorkspacesFeaturesDto;
}
