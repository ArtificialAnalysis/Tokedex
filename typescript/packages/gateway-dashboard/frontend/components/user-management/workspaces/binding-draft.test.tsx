import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { IdpBindingView } from '../../../../src/user-management/workspaces.js';
import { BINDING_DRAFT_KEY, forgetBindingDraft, rememberBindingDraft, savedBindingDraft, type BindingDraftStorage } from './binding-draft.js';

function memoryStorage(): BindingDraftStorage & { readonly entries: Map<string, string> } {
  const entries = new Map<string, string>();
  return {
    entries,
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => void entries.set(key, value),
    removeItem: (key) => void entries.delete(key),
  };
}

const SAVED: readonly IdpBindingView[] = [
  { providerId: 'entra', group: 'grp-eng', role: 'developer', pushed: true, groupName: 'Engineering' },
  { providerId: 'entra', group: 'grp-old', role: 'viewer' },
];
const DRAFT: readonly IdpBindingView[] = [SAVED[0]!];

describe('the group edit kept across a step-up', () => {
  it('comes back only to the same person, in the same workspace, over the same saved bindings, and not once forgotten', () => {
    const storage = memoryStorage();
    rememberBindingDraft('usr_ada', 'ws_eng', SAVED, DRAFT, storage);
    // What the provider pushed since is no change to the bindings the edit was made from.
    const repushed = SAVED.map(({ pushed: _pushed, groupName: _groupName, ...binding }) => binding);
    assert.deepEqual(savedBindingDraft('usr_ada', 'ws_eng', repushed, storage), DRAFT);
    assert.equal(savedBindingDraft('usr_bea', 'ws_eng', SAVED, storage), null, 'another person');
    assert.equal(savedBindingDraft('usr_ada', 'ws_ops', SAVED, storage), null, 'another workspace');
    assert.equal(savedBindingDraft('usr_ada', 'ws_eng', [{ ...SAVED[0]!, role: 'admin' }, SAVED[1]!], storage), null, 'bindings changed since');
    storage.setItem(BINDING_DRAFT_KEY, JSON.stringify({ ...JSON.parse(storage.getItem(BINDING_DRAFT_KEY)!), draft: [SAVED[0], { group: 7 }] }));
    assert.equal(savedBindingDraft('usr_ada', 'ws_eng', SAVED, storage), null, 'a draft with an entry of another shape restores nothing, not the rest of it');
    storage.setItem(BINDING_DRAFT_KEY, JSON.stringify({ ...JSON.parse(storage.getItem(BINDING_DRAFT_KEY)!), draft: [] }));
    assert.deepEqual(savedBindingDraft('usr_ada', 'ws_eng', SAVED, storage), [], 'a draft that removes every group is still one');
    forgetBindingDraft(storage);
    assert.equal(storage.entries.size, 0);
    assert.equal(savedBindingDraft('usr_ada', 'ws_eng', SAVED, storage), null);
  });
});
