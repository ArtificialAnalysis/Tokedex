// Ending another person's sessions: one at a time is held as every one at
// once is (a stepped-up person's session, never a key), so a key that may
// manage people cannot list someone's sessions and end each in turn; and a
// person still ends their own other sessions without stepping up.

import assert from 'node:assert/strict';
import { afterAll, beforeAll, describe, it } from 'vitest';
import {
  ADMIN_USER,
  MEMBER_USER,
  bearer,
  accessHarness,
  issueSession,
  mintManagementKey,
  sessionHeaders,
  signIn,
  userSubject,
  type AccessHarness,
} from '../control-plane.fixtures.js';
import { STEP_UP_WINDOW_MS } from '../contract/index.js';
import { errorCode, json } from './identity.fixtures.js';

describe('ending someone else\'s sessions', () => {
  let harness: AccessHarness;
  beforeAll(async () => {
    harness = await accessHarness();
  });
  afterAll(async () => {
    await harness.close();
  });

  const me = async (headers: Record<string, string>): Promise<number> => (await harness.request('/control/v1/me', { headers })).status;
  const endOne = (headers: Record<string, string>, sessionId: string) => harness.request(`/control/v1/users/${MEMBER_USER}/sessions/${sessionId}`, { method: 'DELETE', headers });
  const endAll = (headers: Record<string, string>) => harness.request(`/control/v1/users/${MEMBER_USER}/sessions`, { method: 'DELETE', headers });

  it('ends one only from a stepped-up session, as it ends them all, and never for a key that may manage people', async () => {
    const issued = await issueSession(harness.plane, userSubject(harness.plane, MEMBER_USER), 'password');
    const member = sessionHeaders(issued);
    assert.equal(await me(member), 200);

    // The key reads the sessions, but ends neither one nor all of them.
    const key = bearer((await mintManagementKey(harness, [{ permissions: ['users.read', 'users.manage'], scope: {} }])).token);
    const listed = (await json(await harness.request(`/control/v1/users/${MEMBER_USER}/sessions`, { headers: key })))['data'] as { id: string }[];
    assert.ok(listed.some((view) => view.id === issued.sessionId));
    for (const refused of [await endOne(key, issued.sessionId), await endAll(key)]) {
      assert.equal(refused.status, 403);
      assert.equal(await errorCode(refused), 'session_required');
    }

    // An administrator's session must be a recent sign-in for either.
    const stale = await signIn(harness, ADMIN_USER, harness.now - STEP_UP_WINDOW_MS - 1);
    for (const refused of [await endOne(stale, issued.sessionId), await endAll(stale)]) {
      assert.equal(refused.status, 403);
      assert.equal(await errorCode(refused), 'reauthentication_required');
    }
    assert.equal(await me(member), 200, 'nothing was ended');

    const ended = await endOne(await signIn(harness, ADMIN_USER), issued.sessionId);
    assert.equal(ended.status, 200, await ended.clone().text());
    assert.equal(await me(member), 401);
  });

  it('lets a person end their own other session without stepping up', async () => {
    const stale = await signIn(harness, MEMBER_USER, harness.now - STEP_UP_WINDOW_MS - 1);
    const elsewhere = await issueSession(harness.plane, userSubject(harness.plane, MEMBER_USER), 'password');
    const ended = await harness.request(`/control/v1/sessions/${elsewhere.sessionId}`, { method: 'DELETE', headers: stale });
    assert.equal(ended.status, 200, await ended.clone().text());
    assert.equal(await me(sessionHeaders(elsewhere)), 401);
    assert.equal(await me(stale), 200, 'the session asking stays signed in');
  });
});
