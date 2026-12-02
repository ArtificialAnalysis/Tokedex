// The identity transaction's own rules, through the service with no gateway:
// the last-admin rule counting only open-ended super assignments, break-glass
// needing a password it can see, deprovisioning ending break-glass in its one
// allowed write, roles and new invites only in a workspace left open, and a
// role someone gives themselves lasting no longer than they can vouch for it.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'vitest';
import { createInMemoryAccessStore } from '@tokedex/ports';
import { MASTER, workspacesService } from '../access.fixtures.js';
import { ADMIN_USER, MEMBER_USER, PROJECT_WORKSPACE, T0, seedIdentity, workspaceEntity } from '../control-plane.fixtures.js';
import { AccessApiError, type ControlPrincipal, type GrantStatement, type RoleAssignmentIntent, type RoleScope, type UserId } from '../contract/index.js';
import { userGrants } from '../principal-grants.js';
import type { AccessService } from '../service.js';
import { DEFAULT_WORKSPACE_ID } from '../workspaces/index.js';
import { credentialRef } from './context.js';
import type { StoredInvite } from './records.js';

const PASSWORD = { phc: '$scrypt$ln=4,r=8,p=1$c2FsdA$aGFzaA', pepperVersion: 1, setAt: T0 };

function refusedWith(code: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof AccessApiError && error.code === code;
}

/** A person acting from a fresh session with exactly these grants. */
function person(userId: UserId, grants: readonly GrantStatement[]): ControlPrincipal {
  return {
    kind: 'user',
    userId,
    displayName: 'Actor',
    grants,
    via: { method: 'session', sessionId: 'ses_01J9ZX0000000000000000SES1', csrfToken: 'csrf', authenticatedAt: T0, credentialBinding: { kind: 'user', authEpoch: 0 } },
  };
}

/** What a seeded person holds now. */
function grantsOf(service: AccessService, userId: string): readonly GrantStatement[] {
  const model = service.model();
  return userGrants(model.identity.users.get(userId)!, model, T0);
}

/** The seeded people over the workspaces model. */
async function seeded(): Promise<AccessService> {
  const store = createInMemoryAccessStore({ now: () => T0 });
  await seedIdentity(store);
  return (await workspacesService({ store, now: () => T0 })).service;
}

describe('the identity transaction', () => {
  it('refuses invitation writes in a transaction left ownerless regardless of staging order, but still permits revocation', async () => {
    const invite: StoredInvite = {
      id: 'inv_01J9ZX0000000000000000ATT1',
      verifier: 'hmac1:v1:0000000000000000000000000000000000000000000000000000000000000000',
      email: null, target: { role: 'member' }, targetLabel: 'Member',
      assignments: [{ role: 'member', scope: {}, expiresAt: null }], resource: {}, adminGrade: false,
      methods: { password: true, providers: [] }, status: 'pending', inviter: { kind: 'master' },
      createdAt: T0, createdBy: { kind: 'master_key', id: null }, expiresAt: T0 + 3_600_000,
      consumedAt: null, consumedBy: null,
    };
    for (const operation of ['issue', 'accept', 'settle'] as const) {
      for (const removeFirst of [false, true]) {
        const service = await seeded();
        const revision = service.model().revision;
        await assert.rejects(service.mutate(MASTER, {
          action: operation === 'issue' ? 'invite.create' : 'invite.accept',
          resource: { type: 'invite', id: invite.id },
          plan: (tx) => {
            const removeOwner = () => tx.users.removeAssignment(tx.users.assignments(ADMIN_USER).find((assignment) => assignment.role === 'owner')!.id);
            if (removeFirst) removeOwner();
            if (operation === 'issue') tx.users.putInvite(invite);
            else if (operation === 'settle') tx.users.putInvite({ ...invite, status: 'accepted', consumedAt: tx.now, consumedBy: MEMBER_USER });
            else {
              const user = tx.users.createUser({ email: 'invited@example.test', emailVerified: false, displayName: 'Invitee', via: 'invite' });
              tx.users.putAssignment(user.id, { role: 'member', scope: {} }, { source: 'invite' });
              tx.users.putInvite({ ...invite, status: 'accepted', consumedAt: tx.now, consumedBy: user.id });
            }
            if (!removeFirst) removeOwner();
          },
        }), refusedWith('first_account_required'), `${operation}, removeFirst=${removeFirst}`);
        assert.equal(service.model().revision, revision);
        assert.equal(await service.store.getEntity('identity', 'invite', invite.id), undefined);
        assert.equal(service.model().identity.users.size, 3);
      }
    }
    const service = await seeded();
    await service.mutate(MASTER, {
      action: 'invite.revoke', resource: { type: 'invite', id: invite.id },
      plan: (tx) => {
        tx.users.removeAssignment(tx.users.assignments(ADMIN_USER)[0]!.id);
        tx.users.putInvite({ ...invite, status: 'revoked' });
      },
    });
    assert.equal((await service.store.getEntity('identity', 'invite', invite.id))?.status, 'revoked');
    const revision = service.model().revision;
    await assert.rejects(service.mutate(MASTER, {
      action: 'invite.accept', resource: { type: 'invite', id: invite.id },
      plan: (tx) => {
        const user = tx.users.createUser({ email: 'not-bootstrap@example.test', emailVerified: false, displayName: 'Not a bootstrap', via: 'invite' });
        tx.users.putAssignment(user.id, { role: 'owner', scope: {} }, { source: 'invite' });
      },
    }), refusedWith('first_account_required'), 'an invitee cannot supply their own prerequisite Owner');
    assert.equal(service.model().revision, revision);
  });

  it('counts only an open-ended super role toward the last admin', async () => {
    const service = await seeded();
    const ada = person(ADMIN_USER, grantsOf(service, ADMIN_USER));
    const endOwner = (actor: ControlPrincipal, userId: UserId) => service.mutate(actor, {
      action: 'user.roles_set',
      resource: { type: 'user', id: userId },
      plan: (tx) => {
        tx.users.putAssignment(userId, { role: 'owner', scope: {}, expiresAt: T0 + 60_000 }, { source: 'manual' });
      },
    });
    // The only holder cannot give their role an end a minute out.
    await assert.rejects(endOwner(ada, ADMIN_USER), refusedWith('last_admin'));
    // Someone who holds it with no end makes it possible.
    await service.mutate(MASTER, { action: 'user.roles_set', resource: { type: 'user', id: MEMBER_USER }, plan: (tx) => tx.users.putAssignment(MEMBER_USER, { role: 'owner', scope: {} }, { source: 'manual' }) });
    await endOwner(ada, ADMIN_USER);
    // And an expiring holder does not count for the one left.
    await assert.rejects(service.mutate(person(MEMBER_USER, grantsOf(service, MEMBER_USER)), {
      action: 'user.roles_set',
      resource: { type: 'user', id: MEMBER_USER },
      plan: (tx) => {
        const held = tx.users.assignments(MEMBER_USER).find((assignment) => assignment.role === 'owner');
        tx.users.removeAssignment(held!.id);
      },
    }), refusedWith('last_admin'));
  });

  it('turns break-glass on only for a password it can see, and never leaves it on a deprovisioned record', async () => {
    const service = await seeded();
    const breakGlass = (plan: Parameters<typeof service.mutate>[1]['plan']) => service.mutate(MASTER, {
      action: 'user.update',
      resource: { type: 'user', id: ADMIN_USER },
      prefetch: [credentialRef(ADMIN_USER)],
      plan,
    });
    // No credential at all is no password.
    await assert.rejects(breakGlass((tx) => {
      tx.users.updateUser(ADMIN_USER, (user) => ({ ...user, breakGlass: true }));
    }), refusedWith('validation_failed'));
    await breakGlass((tx) => {
      tx.users.setCredential({ userId: ADMIN_USER, password: PASSWORD, reset: null });
      tx.users.updateUser(ADMIN_USER, (user) => ({ ...user, breakGlass: true }));
    });
    assert.equal(service.model().identity.users.get(ADMIN_USER)?.breakGlass, true);
    // A later write that never read the credential is not refused for it.
    await service.mutate(MASTER, { action: 'user.update', resource: { type: 'user', id: ADMIN_USER }, plan: (tx) => tx.users.updateUser(ADMIN_USER, (user) => ({ ...user, displayName: 'Platform admin' })) });
    // Deprovisioning ends break-glass in the same write that makes the record terminal.
    await service.mutate(MASTER, {
      action: 'user.deprovision',
      resource: { type: 'user', id: ADMIN_USER },
      plan: (tx) => {
        tx.users.setStatus(ADMIN_USER, 'deprovisioned');
        tx.users.clearForDeprovision(ADMIN_USER);
      },
    });
    const user = service.model().identity.users.get(ADMIN_USER);
    assert.deepEqual([user?.status, user?.breakGlass], ['deprovisioned', false]);
  });

  describe('a role someone gives themselves', () => {
    const DAY = 86_400_000;
    const ENDS = T0 + 30 * DAY;
    const scope = { workspaceId: PROJECT_WORKSPACE };
    const give = (service: AccessService, actor: ControlPrincipal, userId: UserId, intent: RoleAssignmentIntent) => service.mutate(actor, {
      action: 'user.roles_set',
      resource: { type: 'user', id: userId },
      plan: (tx) => tx.users.putAssignment(userId, intent, { source: 'manual' }),
    });
    const endOf = (service: AccessService, userId: UserId, role: string, where: RoleScope = scope) => service.model().identity.assignments.get(userId)?.find((held) => held.role === role && held.scope.workspaceId === where.workspaceId)?.expiresAt;
    /** Someone holding this role until `ENDS`, and the principal they act as. */
    async function holding(role: string, roleScope: RoleScope): Promise<{ readonly service: AccessService; readonly actor: ControlPrincipal }> {
      const service = await seeded();
      await give(service, MASTER, MEMBER_USER, { role, scope: roleScope, expiresAt: ENDS });
      return { service, actor: person(MEMBER_USER, grantsOf(service, MEMBER_USER)) };
    }

    it('cannot outlast the end of the role that lets them give it', async () => {
      const { service, actor } = await holding('workspace_admin', scope);
      for (const expiresAt of [undefined, null, ENDS + 1, ENDS + DAY]) {
        await assert.rejects(give(service, actor, MEMBER_USER, { role: 'workspace_admin', scope, ...(expiresAt === undefined ? {} : { expiresAt }) }), refusedWith('grant_not_permitted'), String(expiresAt));
      }
      assert.equal(endOf(service, MEMBER_USER, 'workspace_admin'), ENDS);
    });


    it('cannot keep access through a different role that lasts longer', async () => {
      const { service, actor } = await holding('workspace_admin', scope);
      for (const expiresAt of [null, ENDS + 1]) {
        await assert.rejects(give(service, actor, MEMBER_USER, { role: 'workspace_developer', scope, expiresAt }), refusedWith('grant_not_permitted'), String(expiresAt));
      }
      assert.equal(endOf(service, MEMBER_USER, 'workspace_developer'), undefined);
    });

    it('may end sooner, or add a role within that end, and cannot then move back', async () => {
      const { service, actor } = await holding('workspace_admin', scope);
      await give(service, actor, MEMBER_USER, { role: 'workspace_developer', scope, expiresAt: ENDS });
      assert.equal(endOf(service, MEMBER_USER, 'workspace_developer'), ENDS);
      await give(service, actor, MEMBER_USER, { role: 'workspace_admin', scope, expiresAt: ENDS - DAY });
      assert.equal(endOf(service, MEMBER_USER, 'workspace_admin'), ENDS - DAY);
      // The developer role lasts longer now, but confers less than an admin's, so it vouches for none of this.
      await assert.rejects(give(service, actor, MEMBER_USER, { role: 'workspace_admin', scope, expiresAt: ENDS }), refusedWith('grant_not_permitted'));
    });


    it('judges against what they held when the write began, so stepping down in one write passes and a role removed in it still counts', async () => {
      const service = await seeded();
      await give(service, MASTER, MEMBER_USER, { role: 'owner', scope: {} });
      const actor = person(MEMBER_USER, grantsOf(service, MEMBER_USER));
      await service.mutate(actor, {
        action: 'user.roles_set',
        resource: { type: 'user', id: MEMBER_USER },
        plan: (tx) => {
          const owner = tx.users.assignments(MEMBER_USER).find((held) => held.role === 'owner');
          tx.users.removeAssignment(owner!.id);
          tx.users.putAssignment(MEMBER_USER, { role: 'admin', scope: {} }, { source: 'manual' });
        },
      });
      assert.equal(endOf(service, MEMBER_USER, 'owner', {}), undefined);
      assert.equal(endOf(service, MEMBER_USER, 'admin', {}), null);
    });

    it('does not limit moving someone else\'s end, by the master key or an Owner', async () => {
      const { service } = await holding('workspace_admin', scope);
      await give(service, person(ADMIN_USER, grantsOf(service, ADMIN_USER)), MEMBER_USER, { role: 'workspace_admin', scope, expiresAt: ENDS + DAY });
      assert.equal(endOf(service, MEMBER_USER, 'workspace_admin'), ENDS + DAY);
      await give(service, MASTER, MEMBER_USER, { role: 'workspace_admin', scope });
      assert.equal(endOf(service, MEMBER_USER, 'workspace_admin'), null);
    });
  });

  it('gives a role, or a new invite, only in a workspace it leaves open, whoever acts', async () => {
    const ATTIC = 'ws_01J9ZX0000000000000000ATT1';
    const store = createInMemoryAccessStore({ now: () => T0 });
    await seedIdentity(store);
    await store.commit(randomUUID(), [{ op: 'put_entity', entity: workspaceEntity(ATTIC, 'Attic', { status: 'archived' }), expectedRevision: null }]);
    const service = (await workspacesService({ store, now: () => T0 })).service;
    const assign = (workspaceId: string) => service.mutate(MASTER, {
      action: 'user.roles_set',
      resource: { type: 'user', id: MEMBER_USER },
      plan: (tx) => tx.users.putAssignment(MEMBER_USER, { role: 'workspace_viewer', scope: { workspaceId } }, { source: 'manual' }),
    });
    // Even the master key: a role there would grant nothing until a restore brought it to life unreviewed.
    await assert.rejects(assign(ATTIC), refusedWith('workspace_archived'));
    await assert.rejects(assign('ws_01J9ZX000000000000000N0NE1'), refusedWith('unknown_workspace'));
    // An open workspace, and the Default one, which exists whether or not anyone has written it.
    await assign(PROJECT_WORKSPACE);
    await assign(DEFAULT_WORKSPACE_ID);

    const invite: StoredInvite = {
      id: 'inv_01J9ZX0000000000000000ATT1',
      verifier: 'hmac1:v1:0000000000000000000000000000000000000000000000000000000000000000',
      email: null,
      target: { workspaceId: ATTIC, role: 'developer' },
      targetLabel: 'Developer of Attic',
      assignments: [{ role: 'workspace_developer', scope: { workspaceId: ATTIC }, expiresAt: null }],
      resource: { workspaceId: ATTIC },
      adminGrade: false,
      methods: { password: true, providers: [] },
      status: 'pending',
      inviter: { kind: 'master' },
      createdAt: T0,
      createdBy: { kind: 'master_key', id: null },
      expiresAt: T0 + 3_600_000,
      consumedAt: null,
      consumedBy: null,
    };
    const putInvite = (record: StoredInvite) => service.mutate(MASTER, { action: 'invite.create', resource: { type: 'invite', id: record.id }, plan: (tx) => tx.users.putInvite(record) });
    // A new invite into it is refused when it is written, as if parsed before the archive landed.
    await assert.rejects(putInvite(invite), refusedWith('workspace_archived'));
    // Settling one is not: an archive's revocation of its invites goes through.
    await putInvite({ ...invite, status: 'revoked' });
    assert.equal((await service.store.getEntity('identity', 'invite', invite.id))?.status, 'revoked');
  });
});
