import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { AccessApiError } from './errors.js';
import {
  KEY_ACTIONS,
  KEY_TRANSITIONS,
  KeyInvariantViolation,
  ROTATION_GRACE_MS,
  assertKeyPurge,
  assertKeyWrite,
  assertKnownProviders,
  countHolderKeys,
  keyEffectiveStatus,
  keyTransition,
  keyWriteActorFor,
  type AccessKeyRecord,
  type KeyAction,
  type KeyEffectiveStatus,
  type KeyHolder,
  type KeySecret,
  type KeyWriteAction,
  type KeyWriteActor,
} from './keys.js';
import { expandPreset, type GrantStatement } from './permissions.js';
import type { ControlPrincipal, SessionVia } from './principals.js';

const NOW = 1_800_000_000_000;
const EARLIER = NOW - 10_000;
const DAY_MS = 86_400_000;
const MASTER: KeyWriteActor = { kind: 'master' };
const KEY_ID = '01J9ZX0000000000000000ABCD';
const ADMIN_KEY_ID = '01J9ZX0000000000000000ADMN';
const PAT_ID = '01J9ZX0000000000000000PAT1';
const USER = 'usr_01J9ZX0000000000000000EEE1';
const OTHER_USER = 'usr_01J9ZX0000000000000000EEE2';
const WORKSPACE = 'ws_01J9ZX0000000000000000EEE8';
const ADMIN_GRANTS = expandPreset('admin');

describe('catalogue provider scope validation', () => {
  it('requires catalogue authority only for selected writes and rejects unknown or malformed selections', () => {
    assert.doesNotThrow(() => assertKnownProviders(undefined, null, 'allowedProviders'));
    assert.throws(() => assertKnownProviders(undefined, ['fixture-east'], 'allowedProviders'), { code: 'validation_failed' });
    const catalogue = { accepts: () => true, providerIds: ['fixture-east', 'fixture-west'] };
    assert.doesNotThrow(() => assertKnownProviders(catalogue, ['fixture-east'], 'allowedProviders'));
    assert.throws(() => assertKnownProviders(catalogue, ['fixture-missing'], 'allowedProviders'), { code: 'unknown_upstream_provider' });
    for (const providers of [[], ['fixture-east', 'fixture-east'], ['Not_A_Provider']]) {
      assert.throws(() => assertKnownProviders(catalogue, providers, 'allowedProviders'), { code: 'validation_failed' });
    }
  });
});

const MASTER_HOLDER: KeyHolder = { userId: null, viaKeyId: null, label: null };
const heldBy = (userId: string | null, viaKeyId: string | null = null): KeyHolder => ({ userId, viaKeyId, label: null });

/** A user acting through their own dashboard session. */
function userSession(userId: string, grants: readonly GrantStatement[] = ADMIN_GRANTS): KeyWriteActor {
  return { kind: 'principal', principalKind: 'user', grants, userId, interactiveSession: true, credentialKeyId: null, revealsTo: userId };
}

/** The same user acting through one of their personal access tokens. */
function userToken(userId: string, grants: readonly GrantStatement[] = ADMIN_GRANTS): KeyWriteActor {
  return { kind: 'principal', principalKind: 'user', grants, userId, interactiveSession: false, credentialKeyId: PAT_ID, revealsTo: userId };
}

/** The holder stamp a secret revealed to `actor` carries. */
function revealedTo(actor: KeyWriteActor): KeyHolder {
  if (actor.kind !== 'principal') return MASTER_HOLDER;
  return heldBy(actor.revealsTo, actor.credentialKeyId);
}

/** A service admin key holding the admin preset, whose secret no person holds. */
const ADMIN_KEY: KeyWriteActor = { kind: 'principal', principalKind: 'management_key', grants: ADMIN_GRANTS, userId: null, interactiveSession: false, credentialKeyId: ADMIN_KEY_ID, revealsTo: null };

function secret(generation: number, overrides: Partial<KeySecret> = {}): KeySecret {
  return { generation, format: 'v2', verifier: `hmac1:v1:${generation}`, createdAt: EARLIER, notAfter: null, retiredAt: null, ...overrides };
}

function key(overrides: Partial<AccessKeyRecord> = {}): AccessKeyRecord {
  return {
    keyId: KEY_ID,
    type: 'inference',
    name: 'ci',
    description: null,
    status: 'active',
    owner: { kind: 'personal', userId: USER, workspaceId: null },
    createdAt: EARLIER,
    createdBy: { kind: 'master_key', id: null },
    updatedAt: EARLIER,
    expiresAt: null,
    disabledAt: null,
    revokedAt: null,
    revokedReason: null,
    allowedModels: ['gpt-4o'],
    allowedProviders: null,
    grants: null,
    preset: null,
    limits: { rpm: null },
    tags: [],
    extensions: {},
    secrets: [secret(0)],
    heldBy: MASTER_HOLDER,
    recordRevision: 3,
    ...overrides,
  };
}

/** A personal access token of `userId`, as it would be minted now. */
function token(userId: string, overrides: Partial<AccessKeyRecord> = {}): AccessKeyRecord {
  return key({
    type: 'management',
    allowedModels: null,
    grants: [{ permissions: ['usage.read'], scope: { self: true } }],
    owner: { kind: 'personal', userId, workspaceId: null },
    expiresAt: NOW + 30 * DAY_MS,
    createdAt: NOW,
    updatedAt: NOW,
    secrets: [secret(0, { createdAt: NOW })],
    heldBy: heldBy(userId),
    ...overrides,
  });
}

/** A service admin key minted now by the master key. */
function serviceKey(overrides: Partial<AccessKeyRecord> = {}): AccessKeyRecord {
  return key({
    type: 'management',
    allowedModels: null,
    grants: [{ permissions: ['usage.read'], scope: {} }],
    owner: { kind: 'service', userId: null, workspaceId: WORKSPACE },
    ...overrides,
  });
}

const IN_STATE: Readonly<Record<KeyEffectiveStatus, AccessKeyRecord>> = {
  active: key(),
  disabled: key({ status: 'disabled', disabledAt: EARLIER }),
  expired: key({ expiresAt: NOW - 1 }),
  awaiting_pickup: key({ secrets: [], heldBy: null }),
  revoked: key({ status: 'revoked', revokedAt: EARLIER, revokedReason: 'operator', secrets: [secret(0, { verifier: null, retiredAt: EARLIER })] }),
};

function write(before: AccessKeyRecord, patch: Partial<AccessKeyRecord>): AccessKeyRecord {
  return { ...before, ...patch, updatedAt: NOW };
}

function rotated(before: AccessKeyRecord): readonly KeySecret[] {
  const highest = before.secrets.reduce((max, entry) => Math.max(max, entry.generation), -1);
  const liveHighest = [...before.secrets].reverse().find((entry) => entry.verifier !== null);
  return [
    ...before.secrets.map((entry) => (entry === liveHighest ? { ...entry, notAfter: NOW + ROTATION_GRACE_MS['24h'] } : entry)),
    secret(highest + 1, { createdAt: NOW }),
  ];
}

/** A record whose previous secret is still in grace, so it has a generation to retire early. */
function inGrace(before: AccessKeyRecord): AccessKeyRecord {
  if (before.secrets.every((entry) => entry.verifier === null)) return before;
  return { ...before, secrets: [secret(0, { notAfter: NOW + 1000 }), secret(1)] };
}

/** The write each table action produces from a record, the record it starts from, and who performs it. */
function canonical(
  from: AccessKeyRecord,
  action: Exclude<KeyAction, 'purge'>,
): { readonly before: AccessKeyRecord; readonly after: AccessKeyRecord; readonly writeAction: KeyWriteAction; readonly actor: KeyWriteActor } {
  const by = (before: AccessKeyRecord, after: AccessKeyRecord, writeAction: KeyWriteAction, actor: KeyWriteActor = MASTER) => ({ before, after, writeAction, actor });
  switch (action) {
    case 'update_metadata':
      return by(from, write(from, { name: 'renamed' }), 'update');
    case 'update_policy':
      return by(from, write(from, { limits: { rpm: 60 } }), 'update');
    case 'shorten_expiry':
      return by(from, write(from, { expiresAt: from.expiresAt === null ? NOW + 1000 : from.expiresAt - 1 }), 'update');
    case 'disable':
      return by(from, write(from, { status: 'disabled', disabledAt: NOW }), 'disable');
    case 'enable':
      return by(from, write(from, { status: 'active', disabledAt: null }), 'enable');
    case 'rotate':
      return by(from, write(from, { secrets: rotated(from), heldBy: MASTER_HOLDER }), 'rotate');
    case 'retire_secret': {
      const before = inGrace(from);
      const target = before.secrets.find((entry) => entry.verifier !== null);
      const secrets = before.secrets.map((entry) => (entry === target ? { ...entry, verifier: null, retiredAt: NOW } : entry));
      return by(before, write(before, { secrets }), 'retire_secret');
    }
    case 'revoke':
      return by(
        from,
        write(from, {
          status: 'revoked',
          revokedAt: NOW,
          revokedReason: 'operator',
          secrets: from.secrets.map((entry) => (entry.verifier === null ? entry : { ...entry, verifier: null, retiredAt: NOW })),
        }),
        'revoke',
      );
    case 'issue_first_secret':
      // Only the holder picks up.
      return by(from, write(from, { secrets: [secret(0, { createdAt: NOW })], heldBy: heldBy(USER) }), 'issue_first_secret', userSession(USER));
    case 'transfer':
      return by(from, write(from, { owner: { kind: 'service', userId: null, workspaceId: null }, secrets: rotated(from), heldBy: MASTER_HOLDER }), 'transfer');
  }
}

function attempt(before: AccessKeyRecord | undefined, after: AccessKeyRecord, action: KeyWriteAction, actor: KeyWriteActor = MASTER): unknown {
  try {
    assertKeyWrite(before, after, NOW, { action, actor });
    return 'ok';
  } catch (error) {
    return error;
  }
}

function assertRefused(outcome: unknown, code: string): void {
  assert.ok(outcome instanceof AccessApiError, `expected AccessApiError ${code}, got ${String(outcome)}`);
  assert.equal(outcome.code, code);
}

describe('key lifecycle: the transition table, exhaustively', () => {
  for (const [state, row] of Object.entries(KEY_TRANSITIONS) as [KeyEffectiveStatus, (typeof KEY_TRANSITIONS)[KeyEffectiveStatus]][]) {
    for (const action of KEY_ACTIONS) {
      const cell = row[action];
      it(`${state} × ${action} → ${cell.kind === 'refuse' ? cell.code : cell.kind}`, () => {
        const start = IN_STATE[state];
        assert.equal(keyEffectiveStatus(start, NOW), state);
        if (action === 'purge') {
          if (cell.kind === 'refuse') assert.throws(() => assertKeyPurge(start, NOW), (error: unknown) => error instanceof AccessApiError && error.code === cell.code);
          else assertKeyPurge(start, NOW);
          return;
        }
        const { before, after, writeAction, actor } = canonical(start, action);
        assert.equal(keyEffectiveStatus(before, NOW), state);
        const outcome = attempt(before, after, writeAction, actor);
        const refined = keyTransition(before, action, NOW);
        if (refined.kind === 'apply') assert.equal(outcome, 'ok', String(outcome));
        else if (refined.kind === 'refuse') assertRefused(outcome, refined.code);
        else assert.ok(outcome instanceof KeyInvariantViolation, 'an idempotent action must not be written');
      });
    }
  }


  it('treats disabling an already-disabled expired key as a no-op', () => {
    const expiredDisabled = key({ status: 'disabled', disabledAt: EARLIER, expiresAt: NOW - 1 });
    assert.deepEqual(keyTransition(expiredDisabled, 'disable', NOW), { kind: 'idempotent' });
  });
});

describe('key invariants', () => {

  it('I2: a revoked key holds no live verifier', () => {
    const before = key();
    const after = write(before, { status: 'revoked', revokedAt: NOW, revokedReason: 'operator' });
    assert.ok(attempt(before, after, 'revoke') instanceof KeyInvariantViolation);
  });

  it('I3: expiry only moves earlier, and an expired key is never re-enabled', () => {
    const dated = key({ expiresAt: NOW + 5000 });
    assertRefused(attempt(dated, write(dated, { expiresAt: NOW + 6000 }), 'update'), 'invalid_transition');
    assertRefused(attempt(dated, write(dated, { expiresAt: null }), 'update'), 'invalid_transition');
    assert.equal(attempt(dated, write(dated, { expiresAt: NOW + 4000 }), 'update'), 'ok');
    const expired = key({ status: 'disabled', disabledAt: EARLIER, expiresAt: NOW - 1 });
    assertRefused(attempt(expired, write(expired, { status: 'active', disabledAt: null }), 'enable'), 'key_expired');
    assertRefused(attempt(undefined, key({ createdAt: NOW, updatedAt: NOW, expiresAt: NOW, secrets: [secret(0, { createdAt: NOW })] }), 'create'), 'validation_failed');
  });

  it('I4: secret history is append-only and a retired verifier stays retired', () => {
    const before = key({ secrets: [secret(0, { verifier: null, retiredAt: EARLIER }), secret(1)] });
    const revived = write(before, { secrets: [secret(0), secret(1)] });
    assert.ok(attempt(before, revived, 'rotate') instanceof KeyInvariantViolation);
    const dropped = write(before, { secrets: [secret(1, { verifier: null, retiredAt: NOW })] });
    assert.ok(attempt(before, dropped, 'retire_secret') instanceof KeyInvariantViolation);
    const swapped = write(before, { secrets: [before.secrets[0] as KeySecret, secret(1, { verifier: 'hmac1:v1:other' })] });
    assert.ok(attempt(before, swapped, 'rotate') instanceof KeyInvariantViolation);
    const reused = write(key(), { secrets: [secret(0), secret(0, { createdAt: NOW })] });
    assert.ok(attempt(key(), reused, 'rotate') instanceof KeyInvariantViolation);
  });

  it('I5: at most two live secrets, so rotating inside a grace window must end it', () => {
    const graced = key({ secrets: [secret(0, { notAfter: NOW + 1000 }), secret(1)] });
    const again = write(graced, { secrets: [secret(0, { notAfter: NOW + 1000 }), secret(1, { notAfter: NOW + 5000 }), secret(2, { createdAt: NOW })] });
    assertRefused(attempt(graced, again, 'rotate'), 'rotation_in_progress');
    const ended = write(graced, {
      secrets: [secret(0, { notAfter: NOW + 1000, verifier: null, retiredAt: NOW }), secret(1, { notAfter: NOW + 5000 }), secret(2, { createdAt: NOW })],
    });
    assert.equal(attempt(graced, ended, 'rotate'), 'ok');
    const tooLong = write(key(), { secrets: [secret(0, { notAfter: NOW + ROTATION_GRACE_MS['7d'] + 1 }), secret(1, { createdAt: NOW })] });
    assertRefused(attempt(key(), tooLong, 'rotate'), 'invalid_transition');
    const retireCurrent = write(graced, { secrets: [secret(0, { notAfter: NOW + 1000 }), secret(1, { verifier: null, retiredAt: NOW })] });
    assertRefused(attempt(graced, retireCurrent, 'retire_secret'), 'invalid_transition');
  });

  it('retires only a superseded secret still in grace, never the only live one', () => {
    const single = key();
    const retired = write(single, { secrets: [secret(0, { verifier: null, retiredAt: NOW })] });
    assertRefused(attempt(single, retired, 'retire_secret'), 'invalid_transition');
    const graced = key({ secrets: [secret(0, { notAfter: NOW + 1000 }), secret(1)] });
    assert.equal(attempt(graced, write(graced, { secrets: [secret(0, { notAfter: NOW + 1000, verifier: null, retiredAt: NOW }), secret(1)] }), 'retire_secret'), 'ok');
  });

  it('I6: a key is exactly one kind of credential', () => {
    const now = { createdAt: NOW, updatedAt: NOW, secrets: [secret(0, { createdAt: NOW })] };
    assertRefused(attempt(undefined, key({ ...now, type: 'management', allowedModels: null }), 'create'), 'validation_failed');
    assertRefused(attempt(undefined, key({ ...now, grants: [{ permissions: ['usage.read'], scope: {} }] }), 'create'), 'validation_failed');
    assertRefused(attempt(undefined, key({ ...now, type: 'management', grants: [{ permissions: ['usage.read'], scope: {} }] }), 'create'), 'validation_failed');
    assertRefused(attempt(undefined, key({ ...now, allowedModels: [] }), 'create'), 'validation_failed');
    assertRefused(attempt(undefined, key({ ...now, type: 'management', allowedModels: null, grants: [{ permissions: ['identity.manage'], scope: {} }] }), 'create'), 'invalid_capability');
  });


  it('I9: transferring a key needs manage rights over both owners', () => {
    const actor: KeyWriteActor = { ...(userSession(USER) as Extract<KeyWriteActor, { kind: 'principal' }>), grants: [{ permissions: ['inference_keys.manage'], scope: { workspaceIds: ['ws_default'] } }] };
    const transfer = (from: AccessKeyRecord, owner: AccessKeyRecord['owner']) => write(from, { owner, secrets: rotated(from), heldBy: revealedTo(actor) });
    const inWorkspace = key({ owner: { kind: 'service', userId: null, workspaceId: 'ws_default' } });
    const elsewhere = 'ws_01J9ZX0000000000000000EEE3';
    assertRefused(attempt(inWorkspace, transfer(inWorkspace, { kind: 'service', userId: null, workspaceId: elsewhere }), 'transfer', actor), 'permission_denied');
    const outside = key({ owner: { kind: 'service', userId: null, workspaceId: elsewhere } });
    assertRefused(attempt(outside, transfer(outside, inWorkspace.owner), 'transfer', actor), 'permission_denied');
    assert.equal(attempt(inWorkspace, transfer(inWorkspace, { kind: 'none', userId: null, workspaceId: 'ws_default' }), 'transfer', actor), 'ok');
    assert.equal(attempt(inWorkspace, write(inWorkspace, { name: 'renamed' }), 'update', actor), 'ok');
  });


});

describe('impersonation: a personal access token is its owner\'s alone', () => {
  // Who tries to put a working token for USER into someone's hands.
  const attackers: readonly (readonly [string, KeyWriteActor])[] = [
    ['the master key', MASTER],
    ['an admin-preset management key', ADMIN_KEY],
    ['another user\'s session', userSession(OTHER_USER)],
    ['the owner\'s own token (not a session)', userToken(USER)],
  ];

  it('mint: only the owner\'s own session', () => {
    for (const [who, actor] of attackers) {
      const minted = token(USER, { heldBy: revealedTo(actor) });
      const outcome = attempt(undefined, minted, 'create', actor);
      assert.ok(outcome instanceof AccessApiError && outcome.code === 'personal_token_requires_own_session', who);
    }
    assert.equal(attempt(undefined, token(USER), 'create', userSession(USER)), 'ok');
  });


  it('rotate: only the owner\'s own session re-secrets a token', () => {
    const pat = token(USER, { createdAt: EARLIER, updatedAt: EARLIER, secrets: [secret(0)] });
    for (const [who, actor] of attackers) {
      const outcome = attempt(pat, write(pat, { secrets: rotated(pat), heldBy: revealedTo(actor) }), 'rotate', actor);
      assert.ok(outcome instanceof AccessApiError && outcome.code === 'personal_token_requires_own_session', who);
    }
    assert.equal(attempt(pat, write(pat, { secrets: rotated(pat), heldBy: heldBy(USER) }), 'rotate', userSession(USER)), 'ok');
  });

  it('transfer: a token is revoked, never transferred, and no key is transferred into one', () => {
    const pat = token(USER, { createdAt: EARLIER, updatedAt: EARLIER, secrets: [secret(0)] });
    assertRefused(attempt(pat, write(pat, { owner: { kind: 'personal', userId: OTHER_USER, workspaceId: null }, secrets: rotated(pat) }), 'transfer', MASTER), 'invalid_transition');
    const service = serviceKey({ expiresAt: NOW + DAY_MS });
    assertRefused(attempt(service, write(service, { owner: { kind: 'personal', userId: USER, workspaceId: null }, secrets: rotated(service) }), 'transfer', MASTER), 'invalid_transition');
  });


  it('but an admin may still disable or revoke one', () => {
    const pat = token(USER, { createdAt: EARLIER, updatedAt: EARLIER, secrets: [secret(0)] });
    assert.equal(attempt(pat, canonical(pat, 'disable').after, 'disable', ADMIN_KEY), 'ok');
    assert.equal(attempt(pat, canonical(pat, 'revoke').after, 'revoke', ADMIN_KEY), 'ok');
  });
});

describe('an update never changes the owner: holders change only by transfer', () => {
  it('refuses an update that changes an inference key\'s holder, and keeps its secret with the old one', () => {
    const active = key();
    assert.ok(attempt(active, write(active, { owner: { kind: 'personal', userId: OTHER_USER, workspaceId: null } }), 'update', MASTER) instanceof KeyInvariantViolation);
  });

  it('refuses re-targeting an offer awaiting pickup', () => {
    const offer = key({ secrets: [], heldBy: null });
    assert.ok(attempt(offer, write(offer, { owner: { kind: 'personal', userId: OTHER_USER, workspaceId: null } }), 'update', MASTER) instanceof KeyInvariantViolation);
  });

  it('refuses moving a key between workspaces, whoever holds it', () => {
    const active = key({ owner: { kind: 'personal', userId: USER, workspaceId: 'ws_default' } });
    const moved = attempt(active, write(active, { owner: { kind: 'personal', userId: USER, workspaceId: 'ws_01J9ZX0000000000000000EEE3' } }), 'update', MASTER);
    assert.ok(moved instanceof KeyInvariantViolation && /update cannot change owner/.test(moved.message));
  });
});

describe('per-person key counts', () => {
  it('counts a holder\'s usable keys of one type besides the one being written: not revoked, not expired, not another holder\'s or type\'s', () => {
    const id = (suffix: string) => `01J9ZX0000000000000000${suffix}`;
    const counted = [
      key({ keyId: id('CNT1') }),
      key({ keyId: id('CNT2'), status: 'disabled', disabledAt: EARLIER }),
      key({ keyId: id('CNT3'), secrets: [], heldBy: null }),
      key({ keyId: id('CNT4'), owner: { kind: 'personal', userId: USER, workspaceId: WORKSPACE } }),
    ];
    const ignored = [
      key({ keyId: id('REV1'), status: 'revoked', revokedAt: EARLIER, revokedReason: 'operator' }),
      key({ keyId: id('EXP1'), expiresAt: NOW - 1 }),
      key({ keyId: id('EXP2'), expiresAt: NOW }),
      key({ keyId: id('OTH1'), owner: { kind: 'personal', userId: OTHER_USER, workspaceId: null } }),
      key({ keyId: id('SVC1'), owner: { kind: 'service', userId: null, workspaceId: WORKSPACE } }),
      token(USER, { keyId: id('PAT2') }),
    ];
    const written = key({ keyId: id('NEW1') });
    assert.equal(countHolderKeys([...counted, ...ignored], written, NOW), counted.length, 'disabled keys, offers awaiting pickup and keys in other workspaces count');
    assert.equal(countHolderKeys([...counted, written], written, NOW), counted.length, 'the key being written is not counted against itself');
    assert.equal(countHolderKeys([...counted, ...ignored], token(USER, { keyId: id('PAT3') }), NOW), 1, 'a token counts only tokens');
    assert.equal(countHolderKeys([key({ keyId: id('EXP3'), expiresAt: NOW + 1 })], written, NOW), 1, 'a key not yet expired still counts');
  });
});

describe('authority on every write', () => {
  it('holds a principal to manage rights over the key it rotates, disables or revokes', () => {
    const stranger: KeyWriteActor = { ...(userSession(OTHER_USER) as Extract<KeyWriteActor, { kind: 'principal' }>), grants: [] };
    const theirs = key();
    assertRefused(attempt(theirs, write(theirs, { secrets: rotated(theirs), heldBy: heldBy(OTHER_USER) }), 'rotate', stranger), 'permission_denied');
    assertRefused(attempt(theirs, canonical(theirs, 'disable').after, 'disable', stranger), 'permission_denied');
    assertRefused(attempt(theirs, canonical(theirs, 'revoke').after, 'revoke', stranger), 'permission_denied');
    const own: KeyWriteActor = { ...(userSession(USER) as Extract<KeyWriteActor, { kind: 'principal' }>), grants: [{ permissions: ['inference_keys.manage'], scope: { self: true } }] };
    assert.equal(attempt(theirs, canonical(theirs, 'disable').after, 'disable', own), 'ok');
  });

  it('holds whoever changes a management key to every grant that key holds, whatever the action', () => {
    const narrowGrants: GrantStatement[] = [{ permissions: ['management_keys.read', 'management_keys.manage'], scope: {} }];
    const narrow: KeyWriteActor = { kind: 'principal', principalKind: 'management_key', grants: narrowGrants, userId: null, interactiveSession: false, credentialKeyId: ADMIN_KEY_ID, revealsTo: null };
    const wider = serviceKey({ grants: ADMIN_GRANTS, preset: 'admin' });
    for (const action of ['update_metadata', 'disable', 'rotate', 'revoke', 'retire_secret', 'transfer'] as const) {
      const { before, after, writeAction } = canonical(wider, action);
      const stamped = writeAction === 'rotate' || writeAction === 'transfer' ? { ...after, heldBy: revealedTo(narrow) } : after;
      assertRefused(attempt(before, stamped, writeAction, narrow), 'grant_not_permitted');
      assert.equal(attempt(before, after, writeAction, MASTER), 'ok', `the master key may ${action}`);
    }
    const disabled = serviceKey({ grants: ADMIN_GRANTS, status: 'disabled', disabledAt: EARLIER });
    assertRefused(attempt(disabled, canonical(disabled, 'enable').after, 'enable', narrow), 'grant_not_permitted');

    // A key within the actor's own grants is its to manage.
    const within = serviceKey({ grants: [{ permissions: ['management_keys.read'], scope: {} }] });
    assert.equal(attempt(within, write(within, { secrets: rotated(within), heldBy: revealedTo(narrow) }), 'rotate', narrow), 'ok');
    assert.equal(attempt(within, canonical(within, 'revoke').after, 'revoke', narrow), 'ok');
  });


});

describe('who holds a secret', () => {
  it('stamps the principal each new secret is revealed to, and nobody else', () => {
    const fresh = { createdAt: NOW, updatedAt: NOW, secrets: [secret(0, { createdAt: NOW })] };
    assert.equal(attempt(undefined, key({ ...fresh, heldBy: heldBy(USER) }), 'create', userSession(USER)), 'ok');
    assert.ok(attempt(undefined, key({ ...fresh, heldBy: heldBy(OTHER_USER) }), 'create', userSession(USER)) instanceof KeyInvariantViolation);
    assert.ok(attempt(undefined, key({ ...fresh, heldBy: null }), 'create', userSession(USER)) instanceof KeyInvariantViolation);
    assert.equal(attempt(undefined, key({ ...fresh, heldBy: heldBy(null, ADMIN_KEY_ID) }), 'create', ADMIN_KEY), 'ok');
    assert.equal(attempt(undefined, key({ ...fresh, heldBy: { userId: USER, viaKeyId: PAT_ID, label: 'laptop' } }), 'create', userToken(USER)), 'ok');
  });

  it('names the person who holds the management key a secret is revealed through, a key re-secreting itself included', () => {
    const fresh = { createdAt: NOW, updatedAt: NOW, secrets: [secret(0, { createdAt: NOW })] };
    const theirs: KeyWriteActor = { ...(ADMIN_KEY as Extract<KeyWriteActor, { kind: 'principal' }>), revealsTo: USER };
    assert.equal(attempt(undefined, key({ ...fresh, heldBy: heldBy(USER, ADMIN_KEY_ID) }), 'create', theirs), 'ok');
    assert.ok(attempt(undefined, key({ ...fresh, heldBy: heldBy(null, ADMIN_KEY_ID) }), 'create', theirs) instanceof KeyInvariantViolation, 'the key alone is not who was shown the secret');
    const itself = serviceKey({ keyId: ADMIN_KEY_ID, heldBy: heldBy(USER) });
    assert.equal(attempt(itself, write(itself, { secrets: rotated(itself), heldBy: heldBy(USER, ADMIN_KEY_ID) }), 'rotate', theirs), 'ok');
    assert.ok(attempt(itself, write(itself, { secrets: rotated(itself), heldBy: heldBy(null, ADMIN_KEY_ID) }), 'rotate', theirs) instanceof KeyInvariantViolation, 'nor does a key re-secreting itself drop the person');
  });

  it('re-stamps on rotation, and a write that reveals nothing cannot change it', () => {
    const before = key({ heldBy: heldBy(OTHER_USER) });
    assert.equal(attempt(before, write(before, { secrets: rotated(before), heldBy: MASTER_HOLDER }), 'rotate', MASTER), 'ok');
    assert.ok(attempt(before, write(before, { secrets: rotated(before) }), 'rotate', MASTER) instanceof KeyInvariantViolation, 'the old holder cannot stay stamped');
    assert.ok(attempt(before, write(before, { heldBy: MASTER_HOLDER, name: 'x' }), 'update', MASTER) instanceof KeyInvariantViolation);
  });
});

describe('secretless keys and pickup', () => {
  it('can be created only as personal inference offers', () => {
    assert.equal(attempt(undefined, key({ createdAt: NOW, updatedAt: NOW, secrets: [], heldBy: null }), 'create'), 'ok');
    const management = key({ createdAt: NOW, updatedAt: NOW, expiresAt: NOW + DAY_MS, secrets: [], heldBy: null, type: 'management', allowedModels: null, grants: [{ permissions: ['usage.read'], scope: {} }] });
    assert.ok(attempt(undefined, management, 'create') instanceof KeyInvariantViolation);
    const unheld = key({ createdAt: NOW, updatedAt: NOW, secrets: [], heldBy: null, owner: { kind: 'service', userId: null, workspaceId: WORKSPACE } });
    assert.ok(attempt(undefined, unheld, 'create') instanceof KeyInvariantViolation, 'nobody could pick it up');
  });

  it('issue the first secret exactly once: a second pickup finds it already issued', () => {
    const offer = key({ secrets: [], heldBy: null });
    const pickup = canonical(offer, 'issue_first_secret');
    assert.equal(attempt(offer, pickup.after, 'issue_first_secret', pickup.actor), 'ok');
    // The losing concurrent pickup is re-planned against the committed record.
    const committed = { ...pickup.after, recordRevision: offer.recordRevision + 1 };
    const second = { ...committed, secrets: [secret(0, { createdAt: NOW, verifier: 'hmac1:v1:second' })] };
    assertRefused(attempt(committed, second, 'issue_first_secret', pickup.actor), 'secret_already_issued');
  });

  it('is the holder\'s alone: neither the master key, an approver nor an admin key can pick up', () => {
    const offer = key({ secrets: [], heldBy: null });
    for (const actor of [MASTER, ADMIN_KEY, userSession(OTHER_USER)]) {
      assertRefused(attempt(offer, write(offer, { secrets: [secret(0, { createdAt: NOW })], heldBy: revealedTo(actor) }), 'issue_first_secret', actor), 'permission_denied');
    }
  });

  it('refuse rotation, transfer and disable until picked up', () => {
    const offer = key({ secrets: [], heldBy: null });
    assertRefused(attempt(offer, canonical(offer, 'rotate').after, 'rotate'), 'key_awaiting_pickup');
    assertRefused(attempt(offer, canonical(offer, 'transfer').after, 'transfer'), 'key_awaiting_pickup');
    assertRefused(attempt(offer, canonical(offer, 'disable').after, 'disable'), 'key_awaiting_pickup');
  });
});

describe('the system actor', () => {
  const SYSTEM: KeyWriteActor = { kind: 'system' };

  it('retires only secrets whose grace has ended', () => {
    const ended = key({ secrets: [secret(0, { notAfter: NOW - 1 }), secret(1)] });
    const retired = write(ended, { secrets: [secret(0, { notAfter: NOW - 1, verifier: null, retiredAt: NOW }), secret(1)] });
    assert.equal(attempt(ended, retired, 'retire_secret', SYSTEM), 'ok');
    const running = key({ secrets: [secret(0, { notAfter: NOW + 1 }), secret(1)] });
    const early = write(running, { secrets: [secret(0, { notAfter: NOW + 1, verifier: null, retiredAt: NOW }), secret(1)] });
    assert.ok(attempt(running, early, 'retire_secret', SYSTEM) instanceof KeyInvariantViolation);
  });

  it('revokes only for policy or offboarding, and never creates or edits', () => {
    const before = key();
    const policy = { ...canonical(before, 'revoke').after, revokedReason: 'policy' as const };
    assert.equal(attempt(before, policy, 'revoke', SYSTEM), 'ok');
    assert.ok(attempt(before, canonical(before, 'revoke').after, 'revoke', SYSTEM) instanceof KeyInvariantViolation);
    assert.ok(attempt(before, write(before, { name: 'x' }), 'update', SYSTEM) instanceof KeyInvariantViolation);
    assert.ok(attempt(undefined, key({ createdAt: NOW, updatedAt: NOW, secrets: [], heldBy: null }), 'create', SYSTEM) instanceof KeyInvariantViolation);
  });

  it('acting on a leak report, revokes the key as compromised and does nothing else', () => {
    const LEAK: KeyWriteActor = { kind: 'system', leakReport: true };
    // A wider management key than any narrow actor could touch, and a disabled key: possession is the whole authority.
    for (const before of [key(), serviceKey({ grants: ADMIN_GRANTS }), IN_STATE.disabled, IN_STATE.expired]) {
      const compromised = { ...canonical(before, 'revoke').after, revokedReason: 'compromised' as const };
      assert.equal(attempt(before, compromised, 'revoke', LEAK), 'ok', `${before.type} ${before.status}`);
      assert.ok(attempt(before, compromised, 'revoke', SYSTEM) instanceof KeyInvariantViolation, 'a sweep never revokes as compromised');
      assert.ok(attempt(before, { ...compromised, revokedReason: 'policy' }, 'revoke', LEAK) instanceof KeyInvariantViolation, 'a report has no other reason');
    }
    const before = key();
    for (const action of ['disable', 'rotate', 'update_metadata'] as const) {
      const { after, writeAction } = canonical(before, action);
      assert.ok(attempt(before, after, writeAction, LEAK) instanceof KeyInvariantViolation, action);
    }
    const ended = key({ secrets: [secret(0, { notAfter: NOW - 1 }), secret(1)] });
    const retired = write(ended, { secrets: [secret(0, { notAfter: NOW - 1, verifier: null, retiredAt: NOW }), secret(1)] });
    assert.ok(attempt(ended, retired, 'retire_secret', LEAK) instanceof KeyInvariantViolation, 'nor even a sweep\'s own retirement');
  });
});

describe('key-write actors', () => {
  const session: SessionVia = { method: 'session', sessionId: 'ses_01J9ZX0000000000000000ABCD', csrfToken: 'c', authenticatedAt: NOW, credentialBinding: { kind: 'user', authEpoch: 1 } };

  it('derive from the principal: session, token and admin key', () => {
    const nobody = () => null;
    const user: ControlPrincipal = { kind: 'user', userId: USER, displayName: 'Priya', grants: [], via: session };
    assert.deepEqual(keyWriteActorFor(user, nobody), userSession(USER, []));
    assert.deepEqual(keyWriteActorFor({ ...user, via: { method: 'pat', keyId: PAT_ID, generation: 0 } }, nobody), userToken(USER, []));
    const admin: ControlPrincipal = { kind: 'management_key', keyId: ADMIN_KEY_ID, generation: 0, owner: { kind: 'service', userId: null, workspaceId: WORKSPACE }, grants: ADMIN_GRANTS, via: session };
    assert.deepEqual(keyWriteActorFor(admin, nobody), ADMIN_KEY, 'a management key exchanged for a session is still a key');
    assert.deepEqual(keyWriteActorFor({ kind: 'master', breakGlass: false, credentialFingerprint: 'x', via: session }, nobody), MASTER);
  });

  it('reveal a management key\'s secrets to whoever holds that key', () => {
    const admin: ControlPrincipal = { kind: 'management_key', keyId: ADMIN_KEY_ID, generation: 0, owner: { kind: 'service', userId: null, workspaceId: WORKSPACE }, grants: ADMIN_GRANTS, via: { method: 'bearer' } };
    const asked: string[] = [];
    const actor = keyWriteActorFor(admin, (keyId) => {
      asked.push(keyId);
      return USER;
    });
    assert.deepEqual(actor, { ...ADMIN_KEY, revealsTo: USER });
    assert.deepEqual(asked, [ADMIN_KEY_ID]);
  });
});

describe('field validation', () => {


  it('refuses writes that change nothing or change fields their action does not own', () => {
    const before = key();
    assert.ok(attempt(before, write(before, {}), 'update') instanceof KeyInvariantViolation);
    assert.ok(attempt(before, write(before, { name: 'x', status: 'disabled', disabledAt: NOW }), 'update') instanceof KeyInvariantViolation);
    assert.ok(attempt(before, write(before, { status: 'disabled', disabledAt: NOW, name: 'x' }), 'disable') instanceof KeyInvariantViolation);
    assert.ok(attempt(before, { ...before, name: 'x', updatedAt: NOW - 1 }, 'update') instanceof KeyInvariantViolation);
  });
});
