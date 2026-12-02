import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { GatewayError } from '@tokedex/engine';
import type { StoredEntity } from '@tokedex/ports';
import { authenticate } from '../auth/authenticate.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { mintVirtualKey } from '../auth/virtual-key-verifier.js';
import type { GatewayConfig } from '../config/types.js';
import { ROOT_ENV } from '../test-env.fixtures.js';
import { DEFAULT_WORKSPACE_ID, defaultWorkspace, serializeWorkspace, type WorkspaceStatus } from './workspaces/model.js';
import type { AccessKeyRecord, RoleAssignment, UserRecord } from './contract/index.js';
import { applyAccessDelta, buildAccessModel, type AccessModel } from './snapshot-builder.js';

const NOW = Date.parse('2026-09-29T00:00:00.000Z');
const USER_ID = 'usr_01J9ZX0000000000000000EEE1';
const WORKSPACE = 'ws_01J9ZX0000000000000000EEE2';

function key(keyId: string, overrides: Partial<AccessKeyRecord> = {}): AccessKeyRecord {
  return {
    keyId,
    type: 'inference',
    name: keyId.slice(-4),
    description: null,
    status: 'active',
    owner: { kind: 'none', userId: null, workspaceId: null },
    createdAt: 0,
    createdBy: { kind: 'master_key', id: null },
    updatedAt: 0,
    expiresAt: null,
    disabledAt: null,
    revokedAt: null,
    revokedReason: null,
    allowedModels: null,
    allowedProviders: null,
    grants: null,
    preset: null,
    limits: { rpm: null },
    tags: [],
    extensions: {},
    secrets: [{ generation: 0, format: 'v2', verifier: `hmac1:v1:${keyId}`, createdAt: 0, notAfter: null, retiredAt: null }],
    heldBy: { userId: null, viaKeyId: null, label: null },
    recordRevision: 1,
    ...overrides,
  };
}

function entity(namespace: string, kind: string, id: string, body: StoredEntity['body']): StoredEntity {
  return { namespace, kind, id, uniqueKey: null, parentId: null, status: null, body, createdAt: '2026-09-29T00:00:00.000Z', updatedAt: '2026-09-29T00:00:00.000Z', deletedAt: null, recordRevision: 1 };
}

function userEntity(status: UserRecord['status']): StoredEntity {
  const { id: _id, ...body } = {
    id: USER_ID, email: 'p@example.test', emailVerified: true, displayName: 'Priya', status, statusChangedAt: null, statusChangedBy: null,
    breakGlass: false, authEpoch: 0, via: 'invite', createdAt: 0, createdBy: { kind: 'master_key', id: null },
  } satisfies UserRecord;
  return entity('identity', 'user', USER_ID, body as unknown as StoredEntity['body']);
}

/** One of the user's roles, open-ended unless it is given an end. */
function roleEntity(id: string, role: string, scope: RoleAssignment['scope'], expiresAt: number | null = null): StoredEntity {
  const body: Omit<RoleAssignment, 'id'> = { userId: USER_ID, role, scope, source: 'manual', providerId: null, expiresAt, createdAt: 0, createdBy: { kind: 'master_key', id: null } };
  return entity('identity', 'role_assignment', id, body as unknown as StoredEntity['body']);
}

/** A role that lets the holder use keys in the Default workspace, where a personal key lives. */
function assignmentEntity(id: string, expiresAt: number | null): StoredEntity {
  return roleEntity(id, 'workspace_developer', { workspaceId: DEFAULT_WORKSPACE_ID }, expiresAt);
}

function workspaceEntity(status: WorkspaceStatus): StoredEntity {
  return entity('workspaces', 'workspace', WORKSPACE, serializeWorkspace({ ...defaultWorkspace(), slug: 'acme', name: 'Acme', status }));
}

const PERSONAL = key('01J9ZX0000000000000000PER1', { owner: { kind: 'personal', userId: USER_ID, workspaceId: null } });
const SERVICE = key('01J9ZX0000000000000000SVC1', { owner: { kind: 'service', userId: null, workspaceId: WORKSPACE } });
const PLAIN = key('01J9ZX0000000000000000PMN1', { allowedModels: ['fast'] });

describe('snapshot builder', () => {

  it('projects holder facts from the identity records', () => {
    const input = (entities: readonly StoredEntity[]) => buildAccessModel({ storeId: 's', revision: 1, keys: [PERSONAL], entities }, NOW);
    assert.equal(input([]).snapshot.keys.get(PERSONAL.keyId)?.suspended, 'holder_inactive', 'no such user');
    assert.equal(input([userEntity('disabled')]).snapshot.keys.get(PERSONAL.keyId)?.suspended, 'holder_inactive');
    assert.equal(input([userEntity('active')]).snapshot.keys.get(PERSONAL.keyId)?.suspended, 'no_role');
    const ending = input([userEntity('active'), assignmentEntity('rol_01J9ZX0000000000000000RA01', NOW + 60_000)]).snapshot.keys.get(PERSONAL.keyId);
    assert.equal(ending?.suspended, null);
    assert.equal(ending?.notAfterMs, NOW + 60_000, 'the holder\'s last role ends there, so the key does too');
    const open = input([userEntity('active'), assignmentEntity('rol_01J9ZX0000000000000000RA01', NOW + 60_000), assignmentEntity('rol_01J9ZX0000000000000000RA02', null)]);
    assert.equal(open.snapshot.keys.get(PERSONAL.keyId)?.notAfterMs, null);
  });

  it('leaves revoked keys, secret-bearing records and soft-deleted or undeclared entities out, and keeps every record for the control side', () => {
    const revoked = key('01J9ZX0000000000000000REV1', { status: 'revoked', revokedAt: 1, revokedReason: 'operator', secrets: [] });
    const secretBearing = [entity('identity', 'invite', 'inv_01J9ZX0000000000000000INV1', {}), entity('identity', 'credential', USER_ID, {})];
    const model = buildAccessModel(
      { storeId: 's', revision: 3, keys: [PLAIN, revoked], entities: [{ ...workspaceEntity('paused'), deletedAt: '2026-09-29T00:00:00.000Z' }, entity('other', 'thing', 'x', {}), ...secretBearing] },
      NOW,
    );
    assert.deepEqual([...model.snapshot.keys.keys()], [PLAIN.keyId]);
    assert.deepEqual([...model.records.keys()], [PLAIN.keyId, revoked.keyId]);
    assert.equal(model.entities.size, 0);
  });

  it('re-projects only the keys a key-only change set names', () => {
    const model = buildAccessModel({ storeId: 's', revision: 1, keys: [PLAIN, SERVICE], entities: [] }, NOW);
    const renamed = { ...PLAIN, name: 'renamed', allowedModels: ['slow'], recordRevision: 2 };
    const next = applyAccessDelta(model, { revision: 2, keys: [renamed], purgedKeys: [], entities: [], purgedEntities: [] }, NOW);
    assert.equal(next.snapshot.revision, 2);
    assert.deepEqual(next.snapshot.keys.get(PLAIN.keyId)?.modelLayers, [['slow']]);
    assert.equal(next.snapshot.keys.get(SERVICE.keyId), model.snapshot.keys.get(SERVICE.keyId), 'an untouched key keeps its projection');
    assert.equal(next.snapshot.workspaces, model.snapshot.workspaces, 'no entity changed, so the workspaces state is reused');
  });


  describe('a management key stands on whoever holds its secret holding every grant it holds', () => {
    const DAY = 86_400_000;
    const ADMIN = 'rol_01J9ZX0000000000000000RA11';
    const MEMBER = roleEntity('rol_01J9ZX0000000000000000RA10', 'member', {});
    const VIEWER = roleEntity('rol_01J9ZX0000000000000000RA12', 'workspace_viewer', { workspaceId: WORKSPACE });
    const heldBy = { userId: USER_ID, viaKeyId: null, label: null };
    const inWorkspace = (permissions: readonly string[]) => [{ permissions, scope: { workspaceIds: [WORKSPACE] } }];
    const management = (keyId: string, overrides: Partial<AccessKeyRecord>) => key(keyId, { type: 'management', allowedModels: null, heldBy, owner: { kind: 'service', userId: null, workspaceId: WORKSPACE }, ...overrides });
    const ADMIN_KEY = management('01J9ZX0000000000000000MGA1', { grants: inWorkspace(['inference_keys.manage', 'inference_keys.read', 'management_keys.read']) });
    const VIEWER_KEY = management('01J9ZX0000000000000000MGV1', { grants: inWorkspace(['inference_keys.read', 'workspaces.read']) });
    const NOBODYS = management('01J9ZX0000000000000000MGN1', { grants: ADMIN_KEY.grants, heldBy: { userId: null, viaKeyId: null, label: null } });
    const ORG_KEY = management('01J9ZX0000000000000000MGO1', { grants: [{ permissions: ['inference_keys.manage'], scope: {} }], owner: { kind: 'none', userId: null, workspaceId: null } });
    const TOKEN = management('01J9ZX0000000000000000MGP1', { grants: [{ permissions: ['management_keys.manage'], scope: {} }], owner: { kind: 'personal', userId: USER_ID, workspaceId: null }, expiresAt: NOW + 30 * DAY });
    const KEYS = [ADMIN_KEY, VIEWER_KEY, NOBODYS, ORG_KEY, TOKEN];
    const build = (roles: readonly StoredEntity[], at = NOW) => buildAccessModel({ storeId: 's', revision: 1, keys: KEYS, entities: [userEntity('active'), workspaceEntity('active'), MEMBER, ...roles] }, at).snapshot.keys;
    const suspended = (keys: ReturnType<typeof build>) => KEYS.map((record) => keys.get(record.keyId)?.suspended);

    it('stops one whose holder lost a grant it holds, keeps one whose grants they still hold, and never judges a key nobody holds or a personal token', () => {
      assert.deepEqual(suspended(build([roleEntity(ADMIN, 'workspace_admin', { workspaceId: WORKSPACE }), roleEntity('rol_01J9ZX0000000000000000RA13', 'admin', {})])), [null, null, null, null, null]);
      assert.deepEqual(suspended(build([VIEWER])), ['holder_no_authority', null, null, 'holder_no_authority', null], 'a workspace viewer still holds every grant of the viewer key');
      assert.deepEqual(suspended(build([])), ['holder_no_authority', 'holder_no_authority', null, 'holder_no_authority', null], 'a member holds none of them; the token acts with what its owner holds, at use');
    });

    it('ends one at the first role end past which its holder would no longer hold its grants, judged when it is built', () => {
      const ending = build([roleEntity(ADMIN, 'workspace_admin', { workspaceId: WORKSPACE }, NOW + DAY), VIEWER]);
      assert.deepEqual([ending.get(ADMIN_KEY.keyId)?.suspended, ending.get(ADMIN_KEY.keyId)?.notAfterMs], [null, NOW + DAY], 'the admin role ends: the snapshot is not rebuilt then, so the key ends there');
      assert.equal(ending.get(VIEWER_KEY.keyId)?.notAfterMs, null, 'the viewer role carries on past it');
      const overlapping = build([roleEntity(ADMIN, 'workspace_admin', { workspaceId: WORKSPACE }, NOW + DAY), roleEntity('rol_01J9ZX0000000000000000RA14', 'workspace_admin', { workspaceId: WORKSPACE }, NOW + 3 * DAY)]);
      assert.equal(overlapping.get(ADMIN_KEY.keyId)?.notAfterMs, NOW + 3 * DAY, 'a second admin role covers it until that one ends');
      const later = build([roleEntity(ADMIN, 'workspace_admin', { workspaceId: WORKSPACE }, NOW + DAY), VIEWER], NOW + 2 * DAY);
      assert.deepEqual([later.get(ADMIN_KEY.keyId)?.suspended, later.get(VIEWER_KEY.keyId)?.suspended], ['holder_no_authority', null], 'built after the end, it is suspended');
      assert.equal(build([], NOW).get(NOBODYS.keyId)?.notAfterMs, null);
    });

  });


  it('refuses to build over a workspaces record that does not parse', () => {
    assert.throws(
      () => buildAccessModel({ storeId: 's', revision: 1, keys: [], entities: [entity('workspaces', 'workspace', WORKSPACE, { name: 'Acme' })] }, NOW),
      /does not parse/,
    );
  });
});
