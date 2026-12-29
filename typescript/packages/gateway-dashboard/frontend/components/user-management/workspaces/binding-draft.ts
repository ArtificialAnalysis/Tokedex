// The group bindings a person is editing: what stays theirs once the groups are
// read again, and the edit they were saving when the page was left, kept for
// this tab. Confirming it's you through an identity provider is a full page
// load, which would otherwise drop the edit they were asked to confirm.

import { parseBindings, type IdpBindingView } from '../../../../src/user-management/workspaces.js';
import { keepListEdits } from '../use-draft.js';

/** What the groups card shows and edits. */
export interface BindingEdit {
  readonly bindings: readonly IdpBindingView[];
}

/** The groups once they are read again: a group bound or removed here stays so, beside what changed elsewhere. */
export function keepBindingEdits(shown: BindingEdit, from: BindingEdit, read: BindingEdit): BindingEdit {
  return { bindings: keepListEdits(shown.bindings, from.bindings, read.bindings, (binding) => JSON.stringify([binding.providerId, binding.group])) };
}

export const BINDING_DRAFT_KEY = 'tokedex-idp-bindings-draft';

export type BindingDraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

interface StoredDraft {
  readonly principalId: string | null;
  readonly workspaceId: string;
  /** The saved bindings the draft was made from. */
  readonly base: string;
  readonly draft: readonly IdpBindingView[];
}

function tabStorage(): BindingDraftStorage | undefined {
  try {
    return sessionStorage;
  } catch {
    return undefined;
  }
}

/** What a draft is made from: the bindings themselves, not what the provider has pushed since. */
function baseOf(saved: readonly IdpBindingView[]): string {
  return JSON.stringify(saved.map(({ providerId, group, role, budget }) => ({ providerId, group, role, budget })));
}

/** Note the draft a save is under way with, for the page that comes back. */
export function rememberBindingDraft(principalId: string | null, workspaceId: string, saved: readonly IdpBindingView[], draft: readonly IdpBindingView[], storage = tabStorage()): void {
  const stored: StoredDraft = { principalId, workspaceId, base: baseOf(saved), draft };
  try {
    storage?.setItem(BINDING_DRAFT_KEY, JSON.stringify(stored));
  } catch {
    // Unnoted, the edit is lost as it always was; the save itself goes on.
  }
}

export function forgetBindingDraft(storage = tabStorage()): void {
  try {
    storage?.removeItem(BINDING_DRAFT_KEY);
  } catch {
    // Nothing was noted.
  }
}

/**
 * The draft this person left `workspaceId` with, while the bindings it was
 * made from are still the saved ones; otherwise null, since a draft of
 * bindings that have changed since would undo someone else's change.
 */
export function savedBindingDraft(principalId: string | null, workspaceId: string, saved: readonly IdpBindingView[], storage = tabStorage()): readonly IdpBindingView[] | null {
  let stored: StoredDraft;
  try {
    const raw = storage?.getItem(BINDING_DRAFT_KEY);
    if (raw === null || raw === undefined) return null;
    stored = JSON.parse(raw) as StoredDraft;
  } catch {
    return null;
  }
  if (stored === null || typeof stored !== 'object' || stored.principalId !== principalId || stored.workspaceId !== workspaceId || stored.base !== baseOf(saved) || !Array.isArray(stored.draft)) return null;
  // Read as the gateway's reply is. A draft with an entry of another shape is no draft: restoring the rest would
  // drop that binding, and an empty one would remove every group.
  const draft = parseBindings(stored.draft);
  return draft.length === stored.draft.length ? draft : null;
}
