// The organisation's workspaces: every workspace with its spend against its
// budget, the models its keys may call, who runs it, and whether it is
// paused, or the archived ones, which open to be restored. "New workspace"
// sits in the page head.

import type { ReactNode } from 'react';
import { parseWorkspaceList, workspaceInitial, workspaceModelAccessCell, workspaceSpendText, workspaceSwatch, workspacesRequests, type WorkspaceView } from '../../../../src/user-management/workspaces.js';
import { ErrorMessage } from '../../common.js';
import { Icon } from '../../nav-icon.js';
import { DataTable, type Column } from '../data-table.js';
import { EmptyState } from '../empty-state.js';
import { useRequiredUserManagement } from '../features.js';
import { useQueryState } from '../page.js';
import { useLoaded } from '../use-loaded.js';
import { PercentMeter, displayName, type WorkspacesData } from './data.js';

/**
 * A workspace's state as chips; in a list of workspaces, its purpose too,
 * which its own page names in the subtitle. Its own page leaves out Paused
 * when the paused banner already says so.
 */
function statusChips(workspace: WorkspaceView, data: WorkspacesData, { purpose = false, paused = true }: { purpose?: boolean; paused?: boolean } = {}): readonly ReactNode[] {
  return [
    paused && workspace.status === 'paused' && <span key="paused" className="chip chip-warn">Paused</span>,
    workspace.status === 'archived' && <span key="archived" className="chip chip-neutral">Archived</span>,
    !data.disclosure.soloWords && workspace.delegatedTo.length > 0 && <span key="delegated" className="chip chip-accent">Delegated to {workspace.delegatedTo.join(', ')}</span>,
    purpose && workspace.purpose !== null && <span key="purpose" className="chip chip-neutral">{workspace.purpose}</span>,
  ].filter(Boolean);
}

/**
 * Every workspace the reader sees, as one table: the open ones, or the
 * archived ones, which the list holds only when asked by status and which
 * only an install-wide reader sees (a role in an archived workspace reaches
 * nothing). Which is the `show` query parameter, so the solo page can link
 * to the archived ones.
 */
export function OrgOverview({ data, onOpen }: { data: WorkspacesData; onOpen: (workspaceId: string) => void }) {
  const um = useRequiredUserManagement();
  const query = useQueryState();
  const archives = um.canInstallWide('workspaces.read');
  const shown = archives && query.get('show') === 'archived' ? 'archived' : 'open';
  const archived = useLoaded(shown === 'archived' ? workspacesRequests.list('archived') : null, parseWorkspaceList);
  const rows = shown === 'archived' ? archived.value ?? [] : data.workspaces ?? [];
  const columns: readonly Column<WorkspaceView>[] = [
    {
      id: 'name',
      header: 'Workspace',
      cell: (workspace) => {
        const name = displayName(workspace, data.flags);
        const chips = statusChips(workspace, data, { purpose: true });
        return (
          <span className="workspace-row-identity">
            <span className={`scope-av workspace-row-avatar ws-swatch-${workspaceSwatch(workspace.id)}`} aria-hidden="true">
              {workspaceInitial(name)}
            </span>
            <span className="workspace-row-copy">
              <span className="row-strong workspace-row-name">{name}</span>
              {chips.length > 0 && <span className="row workspace-row-tags">{chips}</span>}
            </span>
            <Icon name="chevron-down" className="workspace-row-chevron" />
          </span>
        );
      },
      sort: (workspace) => displayName(workspace, data.flags).toLowerCase(),
    },
    {
      id: 'spend',
      header: 'Spend this month',
      cell: (workspace) => {
        const spend = workspaceSpendText(workspace.spend);
        return spend.percent === null ? spend.text : <PercentMeter id={`spend-${workspace.id}`} percent={spend.percent} text={spend.text} />;
      },
      sort: (workspace) => Number(workspace.spend?.spent ?? 0),
    },
    { id: 'keys', header: 'Live keys', numeric: true, cell: (workspace) => workspace.counts.activeKeys, sort: (workspace) => workspace.counts.activeKeys },
    {
      id: 'models',
      header: 'Model access',
      cell: (workspace) => {
        const access = workspaceModelAccessCell(workspace.modelAccess);
        return access.detail === null ? access.text : (
          <span className="stack-tight">
            <span>{access.text}</span>
            <span className="muted models-row-note">{access.detail}</span>
          </span>
        );
      },
      sort: (workspace) => workspaceModelAccessCell(workspace.modelAccess).sort,
    },
    ...(data.disclosure.people ? [{ id: 'people', header: 'People', numeric: true, cell: (workspace: WorkspaceView) => workspace.counts.people, sort: (workspace: WorkspaceView) => workspace.counts.people }] : []),
  ];
  return (
    <div className="workspaces-list">
      {shown === 'archived' && <ErrorMessage error={archived.error} retry={archived.reload} />}
      <DataTable
        label="Workspaces"
        rows={rows}
        columns={columns}
        rowKey={(workspace) => workspace.id}
        loading={shown === 'archived' ? archived.value === null && archived.error === '' : data.workspaces === null}
        search={(workspace) => `${workspace.name} ${workspace.slug}`}
        onRowClick={(workspace) => onOpen(workspace.id)}
        filters={
          archives ? (
            <select className="input" aria-label="Which workspaces" value={shown} onChange={(event) => query.set({ show: event.target.value === 'archived' ? 'archived' : '' })}>
              <option value="open">Open</option>
              <option value="archived">Archived</option>
            </select>
          ) : undefined
        }
        empty={
          shown === 'archived' ? (
            <EmptyState title="No archived workspaces">An archived workspace is listed here, to be opened and restored.</EmptyState>
          ) : (
            <EmptyState title="No workspaces yet">Create one: its own keys, budget and limits.</EmptyState>
          )
        }
      />
    </div>
  );
}
