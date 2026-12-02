import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { extensionProblems, grantShapedPaths } from './entities.js';
import { firstAccountExists, identityTier, identityUnlinkDecision, liveAssignments, noRoleBoundary, roleScopeProblem, type RoleAssignment, type UserStatus } from './identity.js';

describe('progressive disclosure', () => {
  it('derives the tier from facts, never from a setting', () => {
    assert.equal(identityTier({ activeUsers: 0, pendingInvites: 0, ssoProviders: 0 }), 'solo');
    assert.equal(identityTier({ activeUsers: 1, pendingInvites: 0, ssoProviders: 0 }), 'solo');
    assert.equal(identityTier({ activeUsers: 1, pendingInvites: 1, ssoProviders: 0 }), 'team');
    assert.equal(identityTier({ activeUsers: 2, pendingInvites: 0, ssoProviders: 0 }), 'team');
    assert.equal(identityTier({ activeUsers: 1, pendingInvites: 0, ssoProviders: 1 }), 'enterprise');
  });
});

const ULID = '01J9ZX0000000000000000ABCD';

describe('role assignments', () => {

  it('are scoped only to a workspace id, and only where the role allows it', () => {
    const viewer = { id: 'viewer', scopeKinds: ['install', 'workspace'] as const };
    assert.equal(roleScopeProblem(viewer, {}), undefined);
    assert.equal(roleScopeProblem(viewer, { workspaceId: `ws_${ULID}` }), undefined);
    assert.equal(roleScopeProblem(viewer, { workspaceId: 'ws_default' }), undefined, 'the default workspace');
    assert.match(roleScopeProblem(viewer, { workspaceId: `usr_${ULID}` }) ?? '', /workspace id/);
    assert.match(roleScopeProblem({ id: 'owner', scopeKinds: ['install'] }, { workspaceId: `ws_${ULID}` }) ?? '', /cannot be assigned at workspace scope/);
  });

  it('stop granting at their access end', () => {
    const base: Omit<RoleAssignment, 'id' | 'expiresAt'> = {
      userId: 'usr_01J9ZX0000000000000000EEE1',
      role: 'member',
      scope: {},
      source: 'invite',
      providerId: null,
      createdAt: 0,
      createdBy: { kind: 'master_key', id: null },
    };
    const assignments: RoleAssignment[] = [
      { ...base, id: 'rol_01J9ZX0000000000000000EEE1', expiresAt: null },
      { ...base, id: 'rol_01J9ZX0000000000000000EEE2', expiresAt: 100 },
    ];
    assert.equal(liveAssignments(assignments, 99).length, 2);
    assert.equal(liveAssignments(assignments, 100).length, 1);
  });

  it('end the holder\'s access only when the last one ends: a permanent role elsewhere keeps it open', () => {
    const at = (id: string, expiresAt: number | null): RoleAssignment => ({
      id: `rol_01J9ZX0000000000000000EEE${id}`,
      userId: 'usr_01J9ZX0000000000000000EEE1',
      role: 'workspace_developer',
      scope: { workspaceId: 'ws_default' },
      source: 'invite',
      providerId: null,
      expiresAt,
      createdAt: 0,
      createdBy: { kind: 'master_key', id: null },
    });
    assert.equal(noRoleBoundary([at('1', 100)], 0), 100);
    assert.equal(noRoleBoundary([at('1', 100), at('2', 200)], 0), 200, 'the latest, not the earliest');
    assert.equal(noRoleBoundary([at('1', 100), at('2', null)], 0), null, 'an open-ended role keeps the holder in');
    assert.equal(noRoleBoundary([at('1', 100)], 100), null, 'no live role: the no_role suspension covers it');
  });

  it('say the first account exists only while someone not deprovisioned holds the super role, live and install-wide', () => {
    const owner = (userId: string, scope: RoleAssignment['scope'], expiresAt: number | null): RoleAssignment => ({
      id: `rol_01J9ZX0000000000000000EEF${userId.slice(-1)}`,
      userId: userId as RoleAssignment['userId'],
      role: 'owner',
      scope,
      source: 'manual',
      providerId: null,
      expiresAt,
      createdAt: 0,
      createdBy: { kind: 'master_key', id: null },
    });
    const exists = (people: readonly { readonly status: UserStatus; readonly role: RoleAssignment }[], now: number) =>
      firstAccountExists(people.map((person) => ({ id: person.role.userId, status: person.status })), (userId) => people.filter((person) => person.role.userId === userId).map((person) => person.role), 'owner', now);
    const lasting = owner('usr_01J9ZX0000000000000000EEF1', {}, null);
    const ending = owner('usr_01J9ZX0000000000000000EEF2', {}, 100);
    assert.equal(exists([{ status: 'active', role: lasting }], 0), true);
    assert.equal(exists([{ status: 'disabled', role: lasting }], 0), true, 'a disabled Owner is still an account the master key recovers');
    assert.equal(exists([{ status: 'deprovisioned', role: lasting }], 0), false);
    assert.equal(exists([{ status: 'active', role: ending }], 99), true, 'an Owner role that ends counts until it ends');
    assert.equal(exists([{ status: 'active', role: ending }], 100), false, 'and not after: the master key may then make a new first Owner');
    assert.equal(exists([{ status: 'active', role: owner('usr_01J9ZX0000000000000000EEF3', { workspaceId: 'ws_default' }, null) }], 0), false, 'only at install scope');
    assert.equal(exists([], 0), false);
  });
});

describe('identity links', () => {
  it('keep an authoritative provider\'s identity from being self-unlinked, and the last method from anyone', () => {
    assert.equal(identityUnlinkDecision({ bySelf: true, providerAuthoritative: true, remainingMethods: 1 }), 'identity_link_locked');
    assert.equal(identityUnlinkDecision({ bySelf: true, providerAuthoritative: false, remainingMethods: 1 }), 'ok');
    assert.equal(identityUnlinkDecision({ bySelf: false, providerAuthoritative: true, remainingMethods: 1 }), 'ok');
    assert.equal(identityUnlinkDecision({ bySelf: false, providerAuthoritative: false, remainingMethods: 0 }), 'last_sign_in_method');
  });
});

describe('entities', () => {


  it('find a person paired with a role at any depth, whatever the fields are called', () => {
    const roles = ['admin', 'member', 'viewer'];
    const user = `usr_${ULID}`;
    assert.deepEqual(grantShapedPaths({ access: [{ userId: user, role: 'admin' }] }, roles), ['access[0]']);
    assert.deepEqual(grantShapedPaths({ level: { who: user, as: 'viewer' } }, roles), ['level']);
    assert.deepEqual(grantShapedPaths({ people: [user], kind: 'member' }, roles), ['$']);
    // A group-to-role binding and a mint-time provenance name no person.
    assert.deepEqual(grantShapedPaths({ idpGroups: [{ providerId: 'okta', group: 'eng', role: 'member' }] }, roles), []);
    assert.deepEqual(grantShapedPaths({ templateId: `tpl_${ULID}`, authority: 'member' }, roles), []);
  });

  it('hold extension blobs to their declared fields and to the single grant source', () => {
    assert.deepEqual(extensionProblems({ templateId: `tpl_${ULID}` }, ['templateId'], ['admin']), []);
    assert.deepEqual(extensionProblems({ workspaceAdminOf: [`ws_${ULID}`] }, ['templateId'], ['admin']), ['extension field workspaceAdminOf is not declared']);
    assert.deepEqual(extensionProblems({ templateId: { userId: `usr_${ULID}`, role: 'admin' } }, ['templateId'], ['admin']), [
      'extension templateId pairs a person with a role; roles live only in role assignments',
    ]);
    assert.deepEqual(extensionProblems(['not', 'an', 'object'], [], []), ['an extension is a JSON object']);
  });
});
