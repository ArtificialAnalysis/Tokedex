import assert from 'node:assert/strict';
import { test } from 'vitest';
import { ALL_WORKSPACES } from '../../../src/user-management/workspaces.js';
import { usageDrawerSubject } from './usage-subject.js';

test("a report row's drawer reads that key's or person's usage in the selected workspace, as its row counts it", () => {
  assert.deepEqual(usageDrawerSubject('user', 'usr_fixture', 'ws_fixture'), { userId: 'usr_fixture', workspaceId: 'ws_fixture' });
  assert.deepEqual(usageDrawerSubject('key', 'key_fixture', 'ws_fixture'), { keyId: 'key_fixture', workspaceId: 'ws_fixture' });
  // Every workspace selected, or none chosen yet: theirs everywhere.
  assert.deepEqual(usageDrawerSubject('user', 'usr_fixture', ALL_WORKSPACES), { userId: 'usr_fixture' });
  assert.deepEqual(usageDrawerSubject('key', 'key_fixture', null), { keyId: 'key_fixture' });
  // A workspace's row is that workspace's own, whichever is selected.
  assert.deepEqual(usageDrawerSubject('workspace', 'ws_other', 'ws_fixture'), { workspaceId: 'ws_other' });
});
