import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { SnapshotKey } from '../../auth/access-types.js';
import {
  STEP_UP_WINDOW_MS,
  auditActorFor,
  isInteractiveSession,
  managementKeySessionLive,
  stepUpDecision,
  type ControlPrincipal,
  type SessionVia,
} from './principals.js';

const NOW = 1_800_000_000_000;
const SESSION: SessionVia = {
  method: 'session',
  sessionId: 'ses_01J9ZX0000000000000000ABCD',
  csrfToken: 'csrf',
  authenticatedAt: NOW - 60_000,
  credentialBinding: { kind: 'user', authEpoch: 3 },
};

const master: ControlPrincipal = { kind: 'master', breakGlass: true, credentialFingerprint: 'hmac1:v1:ab', via: { method: 'bearer' } };
const adminKey: ControlPrincipal = {
  kind: 'management_key',
  keyId: '01J9ZX0000000000000000ABCD',
  generation: 2,
  owner: { kind: 'service', userId: 'svc_01J9ZX0000000000000000EEE1', workspaceId: null },
  grants: [],
  via: { method: 'bearer' },
};
const sessionUser: ControlPrincipal = { kind: 'user', userId: 'usr_01J9ZX0000000000000000EEE2', displayName: 'Priya', grants: [], via: SESSION };
const tokenUser: ControlPrincipal = { ...sessionUser, via: { method: 'pat', keyId: '01J9ZX0000000000000000EEE3', generation: 0 } };

describe('audit actors', () => {

  it('never records a public id for the master key, which is fingerprinted instead', () => {
    assert.equal(auditActorFor(master).publicId, undefined);
  });
});


describe('step-up', () => {
  const always = { rule: 'always' as const, adminGradeTarget: false };
  const adminGrade = { rule: 'admin_grade_target' as const, adminGradeTarget: true };

  it('requires a recent sign-in from session principals', () => {
    assert.equal(stepUpDecision(sessionUser, always, NOW), 'ok');
    assert.equal(stepUpDecision(sessionUser, always, SESSION.authenticatedAt + STEP_UP_WINDOW_MS + 1), 'reauthentication_required');
  });

  it('leaves bearer principals alone, except for admin-grade targets which need a session', () => {
    assert.equal(stepUpDecision(adminKey, always, NOW), 'ok');
    assert.equal(stepUpDecision(adminKey, adminGrade, NOW), 'session_required');
    assert.equal(stepUpDecision(tokenUser, adminGrade, NOW), 'session_required');
    assert.equal(stepUpDecision(adminKey, { rule: 'admin_grade_target', adminGradeTarget: false }, NOW), 'ok');
    assert.equal(stepUpDecision(sessionUser, adminGrade, NOW), 'ok');
  });

  it('never counts a management key exchanged for a session as a person who signed in', () => {
    const keySession: ControlPrincipal = { ...adminKey, via: { ...SESSION, credentialBinding: { kind: 'management_key', keyId: '01J9ZX0000000000000000ABCD', generation: 2 } } };
    assert.equal(isInteractiveSession(keySession), false);
    assert.equal(isInteractiveSession(sessionUser), true);
    assert.equal(isInteractiveSession({ ...master, via: SESSION }), true);
    assert.equal(isInteractiveSession(tokenUser), false);
    assert.equal(stepUpDecision(keySession, adminGrade, NOW), 'session_required');
    assert.equal(stepUpDecision(keySession, always, NOW), 'ok', 'like any bearer, it has no person to re-authenticate');
  });
});

describe('management-key sessions', () => {
  const binding = { kind: 'management_key' as const, keyId: '01J9ZX0000000000000000ABCD', generation: 2 };
  const snapshotKey = (overrides: Partial<SnapshotKey> = {}): SnapshotKey => ({
    keyId: binding.keyId,
    type: 'management',
    status: 'active',
    expiresAtMs: null,
    notAfterMs: null,
    suspended: null,
    secrets: [{ generation: 2, verifier: 'hmac1:v1:2', notAfterMs: null }],
    modelLayers: [],
    deniedModels: [],
    deniedProviders: [],
    rateLimits: [],
    limitSubject: { keyId: binding.keyId },
    attribution: { userId: null, workspaceId: null, principalKind: 'service' },
    owner: { kind: 'service', userId: null, workspaceId: null },
    grants: [],
    ...overrides,
  });

  it('session-dies-on-key-rotate: a session lives only while its generation is the newest live one', () => {
    assert.equal(managementKeySessionLive(binding, snapshotKey(), NOW), true);
    const rotated = snapshotKey({ secrets: [{ generation: 3, verifier: 'hmac1:v1:3', notAfterMs: null }, { generation: 2, verifier: 'hmac1:v1:2', notAfterMs: NOW + 3_600_000 }] });
    assert.equal(managementKeySessionLive(binding, rotated, NOW), false, 'the old generation still authenticates as a bearer in grace, but its sessions end');
  });

  it('ends with the key: revoked, disabled, expired, suspended or gone', () => {
    assert.equal(managementKeySessionLive(binding, undefined, NOW), false);
    assert.equal(managementKeySessionLive(binding, snapshotKey({ status: 'disabled' }), NOW), false);
    assert.equal(managementKeySessionLive(binding, snapshotKey({ notAfterMs: NOW }), NOW), false);
    assert.equal(managementKeySessionLive(binding, snapshotKey({ suspended: 'holder_inactive' }), NOW), false);
    assert.equal(managementKeySessionLive(binding, snapshotKey({ type: 'inference' }), NOW), false);
  });
});
