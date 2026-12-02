// Whose usage a usage panel reads, kept apart from the components that read it so tests need no Next.js.

import { ALL_WORKSPACES } from '../../../src/user-management/workspaces.js';

/** Whose usage: a key's or a person's, within a workspace when one is selected, or a workspace's. */
export type UsageSubject = { readonly keyId: string; readonly workspaceId?: string } | { readonly userId: string; readonly workspaceId?: string } | { readonly workspaceId: string };

/** Whose usage a report row's drawer reads: a key's or a person's within the selected workspace, or a workspace's own. */
export function usageDrawerSubject(groupBy: 'key' | 'user' | 'workspace', id: string, scopeId: string | null): UsageSubject {
  const within = scopeId === null || scopeId === ALL_WORKSPACES ? {} : { workspaceId: scopeId };
  return groupBy === 'key' ? { keyId: id, ...within } : groupBy === 'user' ? { userId: id, ...within } : { workspaceId: id };
}
