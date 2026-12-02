// What the workspace access drawer (`WorkspaceAccessDrawer` in
// `model-access.tsx`) decides for a model or a provider, without React: where
// it starts, what ticking a workspace does, what it sends, and who is offered
// it at all.

import { meHolds } from '../../../src/user-management/shared.js';
import type { MeView } from '../../../src/user-management/shared-dto.js';

/** All workspaces, including ones created later, or only the ones ticked. */
export type AccessMode = 'all' | 'selected';

/**
 * Where the drawer starts: All workspaces for a subject no restriction names;
 * else Selected, with the workspaces it is on in ticked. Choosing Selected
 * from All starts with every workspace ticked, so unticking one is the change.
 */
export function accessDrawerStart(current: { readonly workspaces: readonly { readonly id: string }[] } | undefined, workspaces: readonly { readonly id: string }[]): { readonly mode: AccessMode; readonly chosen: ReadonlySet<string> } {
  if (current === undefined) return { mode: 'all', chosen: new Set(workspaces.map((workspace) => workspace.id)) };
  return { mode: 'selected', chosen: new Set(current.workspaces.map((workspace) => workspace.id)) };
}

/** The workspaces ticked once one more is ticked, or unticked. */
export function tickedWorkspaces(chosen: ReadonlySet<string>, workspaceId: string, ticked: boolean): ReadonlySet<string> {
  const next = new Set(chosen);
  if (ticked) next.add(workspaceId);
  else next.delete(workspaceId);
  return next;
}

/** What the drawer saves: every workspace, or the ones ticked (none ticked turns it off everywhere). */
export function accessDrawerTarget(mode: AccessMode, chosen: ReadonlySet<string>): readonly string[] | 'all' {
  return mode === 'all' ? 'all' : [...chosen];
}

/**
 * The Manage access a Models or Providers row offers, `open`, to whoever
 * holds `workspaces.manage` install-wide, as the gateway's model- and
 * provider-access writes ask: an org Owner or Admin, or the master key.
 * Nobody else is offered a change the gateway refuses them.
 */
export function accessManager<Open>(me: Pick<MeView, 'kind' | 'permissions' | 'installPermissions'> | null, open: Open): Open | undefined {
  return meHolds(me, 'workspaces.manage', 'install') ? open : undefined;
}
