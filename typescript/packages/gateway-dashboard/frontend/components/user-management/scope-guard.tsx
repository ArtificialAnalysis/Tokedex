// What a page that follows the workspace selector shows before the chosen
// workspace is read, or instead of itself when there is none to show (the
// reader works in no workspace, or the one the address names is gone or out
// of reach, which offers the Default workspace), and the banner a paused or
// archived workspace carries above the page. The decision is `scopeState`;
// the Spend, API keys and Settings pages take all of it from `ScopedPage`,
// and Observability, Usage, Alerts and the Playground, which draw their own
// heads, from `ScopeGuard` and `ScopeBanner`.

import Link from 'next/link';
import type { ReactNode } from 'react';
import { SCOPE_PARAM } from '../../../src/user-management/shared.js';
import { DEFAULT_WORKSPACE_ID, scopeState, type ScopeState } from '../../../src/user-management/workspaces.js';
import { ErrorMessage, PageHead } from '../common.js';
import { EmptyState } from './empty-state.js';
import { useWorkspaceScope, type WorkspaceScope } from './workspace-scope.js';

/** The selector's state as a page reads it. */
export function scopeStateOf(scope: WorkspaceScope): ScopeState {
  return scopeState({
    id: scope.id,
    all: scope.all,
    settled: scope.settled,
    workspace: scope.workspace,
    detailError: scope.detail.error,
    name: scope.name,
  });
}

/** What a page shows in place of itself until there is a workspace, or all of them, to show. */
export function ScopeFallback({ scope, state }: { scope: WorkspaceScope | null; state: ScopeState }) {
  if (scope === null || state.kind === 'loading') return <p className="notice">Loading…</p>;
  if (state.kind === 'none') return <EmptyState title="No workspace yet">You don&apos;t work in any workspace yet. Ask an admin to add you to one.</EmptyState>;
  if (state.kind !== 'missing') return null;
  return (
    <div className="stack">
      {/* The gateway's own reason: a workspace gone or out of reach, or a failure worth another try. */}
      <ErrorMessage error={state.error} retry={scope.detail.reload} />
      <span>
        <button type="button" className="btn btn-secondary" onClick={() => scope.select(DEFAULT_WORKSPACE_ID)}>
          Go to {scope.data.flags.defaultName}
        </button>
      </span>
    </div>
  );
}

/**
 * A paused or archived workspace's banner, under the page's head. An
 * archived one is restored from its Settings, which every other page links.
 */
export function ScopeBanner({ settings = false }: { settings?: boolean }) {
  const scope = useWorkspaceScope();
  if (scope === null || scope.id === null) return null;
  const state = scopeStateOf(scope);
  if (state.kind !== 'workspace' || state.banner === null) return null;
  return (
    <div className="um-banner warn" role="status">
      {state.banner.text}
      {state.banner.archived && !settings && (
        <Link className="link-button" href={{ pathname: '/settings/', query: { [SCOPE_PARAM]: scope.id } }}>
          Open Settings
        </Link>
      )}
    </div>
  );
}

/**
 * A page that draws its own head and follows the selector: shown once the
 * chosen workspace is read, or at once for All workspaces; until then, or
 * when there is none to show, its title with the reason. `withoutWorkspace`
 * shows the page itself to a reader who works in no workspace, for a page
 * that works without one (the Playground, with a pasted key). Outside the
 * session shell (a gateway without user management) it is the page alone.
 */
export function ScopeGuard({ id, title, guide, withoutWorkspace = false, children }: { id: string; title: string; guide?: ReactNode; withoutWorkspace?: boolean; children: ReactNode }) {
  const scope = useWorkspaceScope();
  if (scope === null) return <>{children}</>;
  const state = scopeStateOf(scope);
  if (state.kind === 'all' || state.kind === 'workspace' || (state.kind === 'none' && withoutWorkspace)) return <>{children}</>;
  return (
    <div id={`page-${id}`} className="page">
      <PageHead title={title} actions={guide}>
        {null}
      </PageHead>
      <ScopeFallback scope={scope} state={state} />
    </div>
  );
}
