// The Members page's decisions (`members-view.ts`) without a browser, read
// from the gateway's own recorded replies: the tabs a reader gets, the row of
// workspaces above the people and when it shows, when Invite teammate is
// offered, and who is offered a member's role and what changing it sends.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'vitest';
import { meHolds, parseMe, parseUser } from '../../../src/user-management/shared.js';
import type { MeView, UserView } from '../../../src/user-management/shared-dto.js';
import { DEFAULT_WORKSPACE_ID, membersOf, parseWorkspace, type WorkspaceView } from '../../../src/user-management/workspaces.js';
import { existingMemberAccessHref, managesMembers, memberWorkspaces, membersAsked, narrowedWorkspace, offersInvite, offersRoleSelect, workspaceToAdd } from './members-view.js';

const RECORDED = JSON.parse(readFileSync(new URL('../../../src/user-management/recorded-replies.json', import.meta.url), 'utf8')) as {
  readonly workspaceAccess: Readonly<Record<string, { readonly access: unknown }>>;
  readonly me: Readonly<Record<string, { readonly reply: unknown }>>;
  readonly users: Readonly<Record<string, { readonly subject: string; readonly assignments: unknown }>>;
};

const NOW = Date.UTC(2026, 8, 29, 12);
const SUPPORT = 'ws_support';
const SEARCH = 'ws_search';
const EVERY_MODEL = { mode: 'all', listed: null, restricted: 0, providersOff: 0 } as const;

/** `/me` as the gateway sends it to one recorded reader. */
function recordedMe(reader: string): MeView {
  const recorded = RECORDED.me[reader];
  assert.ok(recorded !== undefined, reader);
  return parseMe(recorded.reply);
}

/** Support as one recorded reader reads it. */
function support(reader: string, status = 'active'): WorkspaceView {
  const recorded = RECORDED.workspaceAccess[reader];
  assert.ok(recorded !== undefined, reader);
  return parseWorkspace({ id: SUPPORT, name: 'Support', status, effective: {}, access: recorded.access, modelAccess: EVERY_MODEL });
}

/** A person as one recorded reader reads them. */
function recordedUser(name: string): UserView {
  const recorded = RECORDED.users[name];
  assert.ok(recorded !== undefined, name);
  return parseUser({ object: 'user', id: recorded.subject, displayName: 'Someone', status: 'active', assignments: recorded.assignments });
}

const holds = (me: MeView | null) => (permission: string) => meHolds(me, permission);

describe('the Members page', () => {

  describe('the row of workspaces above the people', () => {
    const workspaces = [{ id: DEFAULT_WORKSPACE_ID }, { id: SUPPORT }, { id: SEARCH }];
    const ids = (offered: readonly { readonly id: string }[]) => offered.map((workspace) => workspace.id);

    it('offers an org reader every workspace, and a workspace admin only the ones they run, not those they only work in', () => {
      assert.deepEqual(ids(memberWorkspaces(workspaces, recordedMe('orgAdmin'))), [DEFAULT_WORKSPACE_ID, SUPPORT, SEARCH]);
      assert.deepEqual(ids(memberWorkspaces(workspaces, recordedMe('orgViewer'))), [DEFAULT_WORKSPACE_ID, SUPPORT, SEARCH]);
      assert.deepEqual(ids(memberWorkspaces(workspaces, recordedMe('workspaceAdmin'))), [SUPPORT]);
      assert.deepEqual(ids(memberWorkspaces(workspaces, recordedMe('developerAndViewer'))), [], 'a developer and viewer reads nobody');
      assert.deepEqual(ids(memberWorkspaces(workspaces, null)), [], '/me not read');
      assert.deepEqual(ids(memberWorkspaces(workspaces, parseMe({ object: 'principal', kind: 'master', permissions: [], grants: null }))), [DEFAULT_WORKSPACE_ID, SUPPORT, SEARCH]);
    });


    it('narrows the people to a workspace the row offers, and shows everyone for one it does not', () => {
      const run = memberWorkspaces(workspaces, recordedMe('workspaceAdmin'));
      assert.equal(narrowedWorkspace(run, SUPPORT), SUPPORT);
      assert.equal(narrowedWorkspace(run, SEARCH), '', 'a link to a workspace they only work in');
      assert.equal(narrowedWorkspace(run, ''), '');
    });

  });

  it('offers Invite teammate in the workspace the people are narrowed to while the reader may invite there, and with everyone to whoever may invite', () => {
    assert.equal(offersInvite(support('workspaceAdmin'), false), true, 'the workspace\'s own invite, without the organisation\'s');
    assert.equal(offersInvite(support('owner', 'paused'), false), true, 'a paused workspace still takes people');
    assert.equal(offersInvite(support('owner', 'archived'), true), false, 'never into an archived one');
    assert.equal(offersInvite(support('viewerWhoAdministersAnother'), true), false, 'a viewer there, whatever they may do elsewhere');
    assert.equal(offersInvite(null, true), true, 'everyone: the organisation\'s invite');
    assert.equal(offersInvite(null, false), false);
  });

  it('hands an existing member to their access editor across workspace filtering, only for an organisation reader', () => {
    const href = existingMemberAccessHref('usr_existing', SUPPORT, recordedMe('orgAdmin'));
    assert.ok(href !== null);
    const url = new URL(href, 'http://dashboard.test');
    assert.equal(url.pathname, '/members/');
    assert.deepEqual(Object.fromEntries(url.searchParams), { workspace: 'all', user: 'usr_existing', userTab: 'access', ws: SUPPORT, addWorkspace: SUPPORT });
    assert.equal(membersAsked(url.searchParams.get('workspace')!, SUPPORT, true, true), '', 'the person opens even though they are not a member of the selected workspace');
    for (const reader of ['workspaceAdmin', 'developer']) {
      assert.equal(existingMemberAccessHref('usr_existing', SUPPORT, recordedMe(reader)), null, reader);
    }
    assert.equal(existingMemberAccessHref('usr_existing', SUPPORT, null), null);
    for (const absent of [undefined, null, '', 42]) assert.equal(existingMemberAccessHref(absent, SUPPORT, recordedMe('orgAdmin')), null);
    const org = new URL(existingMemberAccessHref('usr_existing', 'all', recordedMe('orgAdmin'))!, 'http://dashboard.test');
    assert.equal(org.searchParams.has('addWorkspace'), false, 'an organisation invite invents no workspace');
  });

  it('suggests only an available workspace the existing member does not already hold, without adding a role', () => {
    const offered = [{ id: SUPPORT, status: 'active' }, { id: SEARCH, status: 'archived' }] as const;
    const entries = [{ workspaceId: DEFAULT_WORKSPACE_ID }];
    assert.equal(workspaceToAdd(SUPPORT, offered, entries), SUPPORT);
    assert.equal(workspaceToAdd(SUPPORT, offered, [...entries, { workspaceId: SUPPORT }]), '');
    assert.equal(workspaceToAdd(SEARCH, offered, entries), '', 'archived');
    assert.equal(workspaceToAdd('ws_hidden', offered, entries), '', 'not offered');
    assert.equal(workspaceToAdd(SUPPORT, [], entries), '', 'not loaded');
    assert.deepEqual(entries, [{ workspaceId: DEFAULT_WORKSPACE_ID }], 'the suggestion preserves the existing assignments');
  });

  describe("a member's role in the narrowed workspace", () => {
    const tariq = recordedMe('workspaceAdmin');
    const grace = recordedUser('workspaceAdminReadsDeveloperOfTwo');
    const row = membersOf([grace], SUPPORT, NOW)[0]!;

    it('is managed by an org manager of workspaces or whoever edits the workspace\'s rules, with users.manage', () => {
      assert.equal(managesMembers(holds(tariq), support('workspaceAdmin').detail?.access), true);
      assert.equal(managesMembers(holds(recordedMe('orgAdmin')), undefined), true);
      assert.equal(managesMembers(holds(tariq), support('viewerWhoAdministersAnother').detail?.access), false, 'an admin of another workspace who views this one');
      assert.equal(managesMembers(holds(recordedMe('orgViewer')), support('orgViewer').detail?.access), false);
    });

    it('is a select only where the reader manages the workspace\'s people and the gateway says they may change that role', () => {
      assert.equal(offersRoleSelect(row, true, tariq), true);
      assert.equal(offersRoleSelect(row, false, tariq), false, 'their role in words');
      assert.equal(offersRoleSelect({ ...row, idp: true }, true, tariq), false, 'an identity provider\'s role');
      assert.equal(offersRoleSelect(row, true, { ...tariq, id: grace.id }), false, 'their own');
      assert.equal(offersRoleSelect(row, true, null), false, '/me not read');
    });


  });
});
