import assert from 'node:assert/strict';
import { test } from 'vitest';
import { parseProfile } from '../../../src/user-management/shared.js';
import { accountDetail } from './account-detail.js';

const now = Date.parse('2026-01-01T00:00:00Z');
const person = { kind: 'user', id: 'user-a', breakGlass: false } as const;

function profile(assignments: readonly { role: string; scope?: Record<string, string>; expiresAt?: string | null }[], id = person.id) {
  return parseProfile({ kind: 'user', user: { id, assignments } });
}

test('the account subtitle names its highest active assignment with its scope intact', () => {
  assert.equal(accountDetail(person, profile([{ role: 'owner' }]), now), 'Owner');
  assert.equal(accountDetail(person, profile([{ role: 'admin' }]), now), 'Admin');
  for (const [role, label] of [
    ['workspace_admin', 'Workspace admin'],
    ['workspace_developer', 'Workspace developer'],
    ['workspace_viewer', 'Workspace viewer'],
  ] as const) {
    assert.equal(accountDetail(person, profile([{ role, scope: { workspaceId: 'workspace-a' } }]), now), label);
  }
  const assignments = [{ role: 'member' }, { role: 'workspace_admin', scope: { workspaceId: 'workspace-a' } }, { role: 'viewer' }];
  assert.equal(accountDetail(person, profile(assignments), now), 'Workspace admin');
  assert.equal(accountDetail(person, profile([...assignments].reverse()), now), 'Workspace admin');
  assert.equal(accountDetail(person, profile([...assignments, { role: 'owner' }]), now), 'Owner');
});

test('an expired, unknown or incorrectly scoped assignment never supplies a subtitle', () => {
  for (const expiresAt of ['2025-12-31T23:59:59Z', '2026-01-01T00:00:00Z', 'invalid']) {
    assert.equal(accountDetail(person, profile([{ role: 'owner', expiresAt }, { role: 'member' }]), now), 'Member');
  }
  assert.equal(accountDetail(person, profile([{ role: 'owner', expiresAt: '2026-01-01T00:00:01Z' }]), now), 'Owner');
  for (const assignment of [
    { role: 'custom' },
    { role: 'owner', scope: { workspaceId: 'workspace-a' } },
    { role: 'workspace_admin' },
    { role: 'workspace_admin', scope: { workspaceId: '' } },
  ]) {
    assert.equal(accountDetail(person, profile([assignment]), now), 'Account');
  }
});

test('an unavailable profile or another person cannot imply account authority', () => {
  assert.equal(accountDetail(person, null, now), 'Account');
  assert.equal(accountDetail(person, profile([], person.id), now), 'Account');
  assert.equal(accountDetail({ ...person, id: 'user-b' }, profile([{ role: 'owner' }]), now), 'Account');
});
