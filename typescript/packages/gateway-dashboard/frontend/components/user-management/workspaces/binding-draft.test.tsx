import assert from 'node:assert/strict';
import { describe, it, test } from 'vitest';
import type { IdpBindingView } from '../../../../src/user-management/workspaces.js';
import { BINDING_DRAFT_KEY, forgetBindingDraft, keepBindingEdits, rememberBindingDraft, savedBindingDraft, type BindingDraftStorage } from './binding-draft.js';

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

test('groups bound, removed or given another role stay so once the groups are read again', () => {
  const group = (name: string, role: 'viewer' | 'developer' | 'admin', pushed?: boolean) => ({ providerId: 'okta', group: name, role, ...(pushed === undefined ? {} : { pushed }) });
  const from = { bindings: [group('kept', 'viewer'), group('removed', 'viewer'), group('changed', 'viewer'), group('gone', 'viewer')] };
  const shown = { bindings: [group('kept', 'viewer'), group('changed', 'admin'), group('gone', 'admin'), group('added', 'developer')] };
  const read = { bindings: [group('kept', 'viewer', true), group('removed', 'viewer', true), group('changed', 'developer'), group('theirs', 'viewer')] };
  assert.deepEqual(keepBindingEdits(shown, from, read).bindings, [group('kept', 'viewer', true), group('changed', 'admin'), group('theirs', 'viewer'), group('added', 'developer')]);
  assert.deepEqual(keepBindingEdits(shown, shown, read), read, 'saved, so what is stored replaces it');
});
