// The workspace the sidebar's selector has chosen, which every workspace page
// follows. The provider is `WorkspaceScopeProvider` (`workspaces/data.tsx`);
// this module holds only its context, so the navigation and the pages read
// it without importing the workspaces screens.

import { createContext, useContext } from 'react';
import type { WorkspaceDisclosure, WorkspaceFlags, WorkspaceView, WorkspaceWords } from '../../../src/user-management/workspaces.js';
import type { Loaded } from './use-loaded.js';

export interface WorkspacesData {
  readonly flags: WorkspaceFlags;
  readonly disclosure: WorkspaceDisclosure;
  readonly words: WorkspaceWords;
  /** Every workspace the reader can see, open ones first, the Default one first of all. */
  readonly workspaces: readonly WorkspaceView[] | null;
  readonly names: ReadonlyMap<string, string>;
  readonly error: string;
  reload(): void;
}

export interface WorkspaceScope {
  /** The workspaces the reader sees, and the stage's words: read once for every page. */
  readonly data: WorkspacesData;
  /** Whether the choice is made (`scopeSettled`): a null `id` then means the reader works in no workspace. */
  readonly settled: boolean;
  /** A workspace id, `all` (`ALL_WORKSPACES`) for every workspace, or null until one can be chosen. */
  readonly id: string | null;
  /** Whether every workspace is chosen: the organisation's totals. */
  readonly all: boolean;
  /** The chosen workspace as its own detail endpoint reads it (what the reader may do there); null for All workspaces or until read. */
  readonly workspace: WorkspaceView | null;
  /** That read, for its error and a reload after a change. */
  readonly detail: Loaded<WorkspaceView>;
  /** The chosen workspace's name as soon as the list names it, before its detail is read. */
  readonly name: string;
  /** Whether the reader may choose All workspaces: an org Owner or Admin, or the master key. */
  readonly orgAdmin: boolean;
  /** Opens the same page, or `pathname`, in another workspace, leaving what was open in this one. */
  select(id: string, pathname?: string): void;
}

export const WorkspaceScopeContext = createContext<WorkspaceScope | null>(null);

/** The selected workspace; null outside the session shell (a gateway without user management, and tests). */
export function useWorkspaceScope(): WorkspaceScope | null {
  return useContext(WorkspaceScopeContext);
}
