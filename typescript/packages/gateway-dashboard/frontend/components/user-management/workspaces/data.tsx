// What every workspaces screen reads first: the reader's disclosure stage
// and its words, the workspaces they can see, who a new key is for, and a
// few small pieces the screens share (a percentage meter, a provenance chip).
// The rules behind them are in `src/user-management/workspaces.ts`.

import { useRouter } from 'next/router';
import { useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { SCOPE_PARAM, meterTone } from '../../../../src/user-management/shared.js';
import type { FeaturesView, MeView } from '../../../../src/user-management/shared-dto.js';
import {
  ALL_WORKSPACES,
  DEFAULT_WORKSPACE_ID,
  firstKeyDefaultsFor,
  orgAdminOf,
  parseWorkspace,
  parseWorkspaceFlags,
  parseWorkspaceList,
  resolveScope,
  scopeSettled,
  workspaceDisclosure,
  workspaceWords,
  workspacesRequests,
  type FirstKeyDefaults,
  type WorkspaceFlags,
  type WorkspaceView,
} from '../../../../src/user-management/workspaces.js';
import { MeterFill } from '../budget-meter.js';
import { useRequiredUserManagement } from '../features.js';
import { useCapabilityRead, useLoaded } from '../use-loaded.js';
import { WorkspaceScopeContext, type WorkspaceScope, type WorkspacesData } from '../workspace-scope.js';

export type { WorkspacesData } from '../workspace-scope.js';

/** The selector's choice is remembered per browser, so a new tab opens where the last one was. */
export const REMEMBERED_WORKSPACE_KEY = 'tokedex-um-ws';

export function rememberWorkspace(id: string): void {
  try {
    localStorage.setItem(REMEMBERED_WORKSPACE_KEY, id);
  } catch {
    /* A preference; the page works without it. */
  }
}

export function rememberedWorkspace(): string | null {
  try {
    return localStorage.getItem(REMEMBERED_WORKSPACE_KEY);
  } catch {
    return null;
  }
}


/**
 * The features document read as the workspaces stage, and the workspaces the
 * reader reaches: read once by the selector for every page, or here when no
 * selector is mounted.
 */
export function useWorkspacesData(): WorkspacesData {
  const scope = useContext(WorkspaceScopeContext);
  const own = useWorkspacesRead(scope === null);
  return scope?.data ?? own;
}

function useWorkspacesRead(enabled: boolean): WorkspacesData {
  const um = useRequiredUserManagement();
  const flags = useMemo(() => parseWorkspaceFlags(um.features?.workspaces), [um.features]);
  const disclosure = useMemo(() => workspaceDisclosure(flags, um.tier), [flags, um.tier]);
  const words = useMemo(() => workspaceWords(disclosure), [disclosure]);
  const list = useLoaded(enabled && um.can('workspaces.read') ? workspacesRequests.list() : null, parseWorkspaceList);
  const { reload: reloadList } = list;
  const reload = useCallback(() => {
    reloadList();
    // A new workspace or a new person moves the stage; the features follow.
    um.refresh();
  }, [reloadList, um]);
  const names = useMemo(() => new Map((list.value ?? []).map((workspace) => [workspace.id, workspace.name])), [list.value]);
  return { flags, disclosure, words, workspaces: list.value, names, error: list.error, reload };
}

/**
 * The workspace selector's state for every page: which workspace the address
 * names (`?ws=`), else the one remembered, else the Default one
 * (`resolveScope`). It is resolved once the address and the workspace list
 * are read, so a page never shows one workspace and then another; the
 * address then names it, so a link or a reload opens the same place. Only a
 * workspace the reader sees, or All workspaces, is remembered, and what is
 * remembered follows each choice, so a link that names none (a page's own,
 * or a bare address) opens the one chosen last.
 */
export function WorkspaceScopeProvider({ children }: { children: ReactNode }) {
  const um = useRequiredUserManagement();
  const router = useRouter();
  const data = useWorkspacesRead(true);
  const orgAdmin = orgAdminOf(um.principal.kind, um.can);
  const [remembered, setRemembered] = useState(() => rememberedWorkspace());
  const listed = useMemo(() => (data.workspaces ?? []).map((workspace) => workspace.id), [data.workspaces]);
  const raw = router.query[SCOPE_PARAM];
  const query = router.isReady && typeof raw === 'string' ? raw : '';
  const settled = scopeSettled({ address: router.isReady, principal: um.me !== null, features: um.features !== null, readsWorkspaces: um.can('workspaces.read'), list: data.workspaces !== null || data.error !== '' });
  const id = settled ? resolveScope({ query, remembered, listed, orgAdmin, locked: data.flags.lockedWorkspaceId }) : null;
  const all = id === ALL_WORKSPACES;
  const detail = useCapabilityRead(id === null || all ? null : workspacesRequests.get(id), parseWorkspace);

  useEffect(() => {
    if (id === null || !(id === ALL_WORKSPACES || listed.includes(id))) return;
    rememberWorkspace(id);
    setRemembered(id);
  }, [id, listed]);
  // The address change under way: the reader followed a link, or opened a
  // drawer, a tab or a filter the page keeps in its query. Naming the workspace
  // then would undo that: the router drops a route still loading when another
  // change starts, and `router.query` lacks a query it has yet to apply. Once
  // the change lands, the effect below names the workspace beside it.
  //
  // It is held as the object the router gives every event of one change. A
  // change starts before the one it replaces is reported cancelled; were that
  // report taken for its end, naming the workspace would cancel it in turn, and
  // the page would do so for ever.
  const [changing, setChanging] = useState<object | null>(null);
  useEffect(() => {
    const start = (_url: string, change: object) => setChanging(change);
    const end = (change: object) => setChanging((current) => (current === change ? null : current));
    const complete = (_url: string, change: object) => end(change);
    const cancelled = (_error: unknown, _url: string, change: object) => end(change);
    router.events.on('routeChangeStart', start);
    router.events.on('routeChangeComplete', complete);
    router.events.on('routeChangeError', cancelled);
    return () => {
      router.events.off('routeChangeStart', start);
      router.events.off('routeChangeComplete', complete);
      router.events.off('routeChangeError', cancelled);
    };
  }, [router.events]);
  // The address names the workspace shown, whichever way it was chosen.
  useEffect(() => {
    if (id === null || query === id || changing !== null) return;
    void router.replace({ pathname: router.pathname, query: { ...router.query, [SCOPE_PARAM]: id } }, undefined, { shallow: true });
  }, [id, query, router, changing]);

  const select = useCallback(
    (next: string, pathname?: string) => {
      // What was open in the last workspace (a key, a filter, a month) is that workspace's own;
      // the page's tab is not, so it stays while the page does.
      const target = pathname ?? router.pathname;
      const { tab } = router.query;
      void router.push({ pathname: target, query: { [SCOPE_PARAM]: next, ...(target === router.pathname && typeof tab === 'string' ? { tab } : {}) } });
    },
    [router],
  );
  const listedName = id === null ? undefined : data.workspaces?.find((workspace) => workspace.id === id);
  const shown = detail.value !== null && detail.value.id === id ? detail.value : null;
  const name = all ? 'All workspaces' : shown !== null ? displayName(shown, data.flags) : listedName !== undefined ? displayName(listedName, data.flags) : id === DEFAULT_WORKSPACE_ID ? data.flags.defaultName : id ?? '';
  const value = useMemo<WorkspaceScope>(() => ({ data, settled, id, all, workspace: shown, detail, name, orgAdmin, select }), [data, settled, id, all, shown, detail, name, orgAdmin, select]);
  return <WorkspaceScopeContext.Provider value={value}>{children}</WorkspaceScopeContext.Provider>;
}

/**
 * Who a new key is for and what the first-key flow mints it from
 * (`firstKeyDefaultsFor`), with the workspace the person chose when they were
 * asked; undefined until the principal and the features are read.
 */
export function firstKeyDefaults(me: MeView | null, features: FeaturesView | null, chosen: string | null = null, selected: string | null = rememberedWorkspace()): FirstKeyDefaults | undefined {
  if (me === null || features === null) return undefined;
  return firstKeyDefaultsFor(me, parseWorkspaceFlags(features.workspaces), selected, chosen);
}

/**
 * The name of the workspace a key lives in, for its row or its drawer: as the
 * reader's list names it, the Default workspace named even before the list is
 * read, and an id only for a workspace the reader cannot see.
 */
export function workspaceNameOf(data: Pick<WorkspacesData, 'names' | 'flags'>, workspaceId: string): string {
  if (workspaceId === DEFAULT_WORKSPACE_ID) return data.names.get(workspaceId) || data.flags.defaultName;
  return data.names.get(workspaceId) ?? workspaceId;
}

/** The Default workspace's name as this install reads it ("Default" until renamed). */
export function displayName(workspace: Pick<WorkspaceView, 'id' | 'name'>, flags: Pick<WorkspaceFlags, 'defaultName'>): string {
  return workspace.id === DEFAULT_WORKSPACE_ID ? workspace.name || flags.defaultName : workspace.name;
}

/**
 * A budget as a percentage: what every workspace row shows beside its spend.
 * The words carry the number, so the colour is never the only signal.
 */
export function PercentMeter({ id, percent, text }: { id: string; percent: number; text: string }) {
  return (
    <span className="meter">
      <span className="meter-text" id={`${id}-text`}>
        {text}
      </span>
      <span className="meter-track" role="meter" aria-labelledby={`${id}-text`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, percent)} aria-valuetext={text}>
        <MeterFill percent={percent} tone={meterTone(percent)} />
      </span>
    </span>
  );
}

/**
 * Which layer set a value: a chip a person can read, so they know whom to
 * ask. A value no layer sets is "Built-in", never "Default", which beside the
 * Default workspace's own "Default policies" would read as that workspace's.
 */
export function SourceChip({ label }: { label: string | null }) {
  if (label === null) return <span className="chip chip-neutral">Built-in</span>;
  return <span className="chip chip-accent">{label}</span>;
}
