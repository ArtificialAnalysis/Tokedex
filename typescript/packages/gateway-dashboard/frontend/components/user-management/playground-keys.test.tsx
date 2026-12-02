import assert from 'node:assert/strict';
import { test } from 'vitest';
import { HttpError } from '../gateway.js';
import { MAX_AUTOMATIC_MINTS, MINT_WINDOW_MS, heldInNewWorkspace, mintFailure, mintStillWanted, mintingFor, playgroundKeyUsable, shouldMintSessionKey, type HeldKey } from './playground-keys.js';

test('held key admission refuses known rejection and expiry at the submission instant', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  const key: HeldKey = { token: 'fixture-only-placeholder', preview: 'fixture', source: 'pasted', expiresAt: null, rejected: false };
  assert.equal(playgroundKeyUsable(null, now), false);
  assert.equal(playgroundKeyUsable(key, now), true, 'an unexpired key can still address an authorized unlisted ID');
  assert.equal(playgroundKeyUsable({ ...key, rejected: true }, now), false);
  assert.equal(playgroundKeyUsable({ ...key, expiresAt: new Date(now + 1).toISOString() }, now), true);
  assert.equal(playgroundKeyUsable({ ...key, expiresAt: new Date(now).toISOString() }, now), false);
  assert.equal(playgroundKeyUsable({ ...key, expiresAt: new Date(now - 1).toISOString() }, now), false);
  assert.equal(playgroundKeyUsable({ ...key, expiresAt: 'invalid' }, now), false);
});

test('mints the session key once, only for someone who may, and stops a refusal loop', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  const usable: HeldKey = { token: 'fixture-only-placeholder', preview: 'fixture', source: 'session', expiresAt: new Date(now + 60_000).toISOString(), rejected: false };
  const base = { mayUse: true, signedOut: false, workspaceId: 'ws_fixture', status: 'idle' as const, current: undefined, mintedAt: [], retry: false, now };
  assert.equal(shouldMintSessionKey(base), true, 'the Playground opening is enough');
  assert.equal(shouldMintSessionKey({ ...base, mayUse: false }), false, 'not before the grants say so');
  assert.equal(shouldMintSessionKey({ ...base, signedOut: true }), false);
  assert.equal(shouldMintSessionKey({ ...base, status: 'minting' }), false, 'never twice at once');
  assert.equal(shouldMintSessionKey({ ...base, current: usable }), false, 'a usable key is kept');
  assert.equal(shouldMintSessionKey({ ...base, status: 'ready', current: { ...usable, rejected: true } }), true, 'a refused key is replaced');
  assert.equal(shouldMintSessionKey({ ...base, status: 'ready', current: { ...usable, expiresAt: new Date(now).toISOString() } }), true, 'an ended key is replaced');
  assert.equal(shouldMintSessionKey({ ...base, status: 'failed' }), false, 'a failure waits to be asked');
  assert.equal(shouldMintSessionKey({ ...base, status: 'failed', retry: true }), true);
  const recent = Array.from({ length: MAX_AUTOMATIC_MINTS }, (_, index) => now - index * 1_000);
  assert.equal(shouldMintSessionKey({ ...base, status: 'ready', mintedAt: recent }), false, 'a loop of refusals stops');
  assert.equal(shouldMintSessionKey({ ...base, status: 'ready', mintedAt: recent.map((at) => at - MINT_WINDOW_MS) }), true, 'renewals over hours never do');
  assert.equal(shouldMintSessionKey({ ...base, status: 'ready', mintedAt: recent, retry: true }), true);
});

test('another workspace gets a session key of its own: the last one\'s goes, a pasted key stays, and the mint guard starts again', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  const ends = new Date(now + 60_000).toISOString();
  const session: HeldKey = { token: 'fixture-session-first', preview: 'first', source: 'session', expiresAt: ends, rejected: false };
  const pasted: HeldKey = { token: 'fixture-pasted', preview: 'pasted', source: 'pasted', expiresAt: null, rejected: false };
  // The first workspace's key was refused over and over: its guard holds it back.
  const recent = Array.from({ length: MAX_AUTOMATIC_MINTS }, (_, index) => now - index * 1_000);
  const refused = { mayUse: true, signedOut: false, workspaceId: 'ws_first', status: 'ready' as const, current: { ...session, rejected: true }, mintedAt: recent, retry: false, now };
  assert.equal(shouldMintSessionKey(refused), false);

  const moved = heldInNewWorkspace([session, pasted], session.token);
  assert.deepEqual(moved.keys, [pasted], 'the first workspace\'s key is not this one\'s');
  assert.equal(moved.selected, null, 'nothing selected until the new key is made');
  assert.deepEqual(moved.sessionKey, { status: 'idle', failure: '' });
  assert.deepEqual(moved.mintedAt, []);
  const next = { ...refused, workspaceId: 'ws_second', status: moved.sessionKey.status, current: moved.keys.find((key) => key.source === 'session'), mintedAt: moved.mintedAt };
  assert.equal(shouldMintSessionKey(next), true, 'the second workspace mints at once, whatever the first one\'s guard counted');
  assert.equal(heldInNewWorkspace([session, pasted], pasted.token).selected, pasted.token, 'a pasted key in use stays in use');
  assert.deepEqual(heldInNewWorkspace([], null).keys, []);
});

test('a mint in flight when another workspace is selected, or for an ended session, holds nothing back, and its reply is dropped', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  const session = new AbortController().signal;
  const first = { id: 1, workspaceId: 'ws_first', session };
  assert.equal(mintingFor(first, 'ws_first', session), true, 'never twice at once in one workspace');
  // Selected meanwhile, the second workspace mints at once.
  assert.equal(mintingFor(first, 'ws_second', session), false);
  const moved = heldInNewWorkspace([], null);
  const status = mintingFor(first, 'ws_second', session) ? 'minting' : moved.sessionKey.status;
  assert.equal(shouldMintSessionKey({ mayUse: true, signedOut: false, workspaceId: 'ws_second', status, current: undefined, mintedAt: moved.mintedAt, retry: false, now }), true);
  // Signed in again, the new session mints its own whatever the last one left in flight.
  const ended = new AbortController();
  const old = { id: 1, workspaceId: 'ws_first', session: ended.signal };
  ended.abort();
  assert.equal(mintingFor(old, 'ws_first', session), false, 'another session');
  assert.equal(mintingFor(old, 'ws_first', ended.signal), false, 'an ended one');
  const second = { id: 2, workspaceId: 'ws_second', session };
  // The first one's reply, or its failure, is not the page's now; the second one's is.
  assert.equal(mintStillWanted(second, first.id, 'ws_second'), false);
  assert.equal(mintStillWanted(second, second.id, 'ws_second'), true);
  assert.equal(mintStillWanted(second, second.id, 'ws_first'), false, 'nor once the first is selected again');
  assert.equal(mintStillWanted(null, second.id, 'ws_second'), false, 'nor after the session ends');
  // Back in the first workspace, a mint for the second holds nothing back either.
  assert.equal(mintingFor(second, 'ws_first', session), false);
});

test('a role that may not hold keys in the workspace ends the automatic key there, with no retry; any other failure may be retried', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  const denied = mintFailure(new HttpError(403, 'you hold no role that lets you use keys in Fixture', 'holder_cannot_hold_keys'));
  assert.deepEqual(denied, { status: 'refused', failure: 'you hold no role that lets you use keys in Fixture' });
  assert.equal(mintFailure(new HttpError(409, 'paused', 'workspace_paused')).status, 'failed');
  assert.equal(mintFailure(new Error('network down')).status, 'failed');
  const base = { mayUse: true, signedOut: false, workspaceId: 'ws_fixture', current: undefined, mintedAt: [], now };
  assert.equal(shouldMintSessionKey({ ...base, status: 'refused', retry: false }), false);
  assert.equal(shouldMintSessionKey({ ...base, status: 'refused', retry: true }), false, 'asking again changes nothing');
  // Another workspace, where they may hold a role, starts again.
  assert.equal(shouldMintSessionKey({ ...base, workspaceId: 'ws_other', status: heldInNewWorkspace([], null).sessionKey.status, retry: false }), true);
});
