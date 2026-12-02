// The workspace selector for the signed-in reader, connected to the selected
// workspace (`WorkspaceScopeProvider`) and the router.

import { useRouter } from 'next/router';
import { ALL_WORKSPACES, scopeOptions } from '../../../src/user-management/workspaces.js';
import { useRequiredUserManagement } from './features.js';
import { useWorkspaceScope } from './workspace-scope.js';
import { WorkspaceSelector } from './workspace-selector.js';

/** The selector for the signed-in reader, with the choices `scopeOptions` gives them. */
export function ScopeSelector() {
  const um = useRequiredUserManagement();
  const scope = useWorkspaceScope();
  const router = useRouter();
  if (scope === null || scope.id === null) return null;
  const { current, options } = scopeOptions({
    selected: scope.all ? ALL_WORKSPACES : scope.workspace ?? { id: scope.id, name: scope.name },
    workspaces: scope.data.workspaces ?? [],
    orgAdmin: scope.orgAdmin,
    flags: scope.data.flags,
  });
  const onNew = um.can('workspaces.manage') ? () => void router.push({ pathname: '/workspaces/', query: { ws: ALL_WORKSPACES, new: '1' } }) : undefined;
  const onManage = um.canInstallWide('workspaces.read') ? () => void router.push({ pathname: '/workspaces/', query: { ws: scope.id } }) : undefined;
  return <WorkspaceSelector current={current} options={options} onSelect={scope.select} {...(onNew === undefined ? {} : { onNew })} {...(onManage === undefined ? {} : { onManage })} />;
}
