// Helpers the identity suites share over the access harness: reading
// replies, giving a seeded person a password, signing in through the real
// routes, and a page's headers after a sign-in.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { MASTER_TOKEN, ORIGIN, type AccessHarness } from '../control-plane.fixtures.js';

export const JSON_POST = { origin: ORIGIN, 'content-type': 'application/json' } as const;

export const GOOD_PASSWORD = 'correct horse staple lantern';

export async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

export async function errorCode(response: Response): Promise<string> {
  return ((await json(response))['error'] as { code: string }).code;
}

/** What a signed-in page sends: its cookie, CSRF token and this gateway's origin. */
export async function pageOf(response: Response): Promise<Record<string, string>> {
  assert.ok(response.status === 200 || response.status === 201, `${response.status} ${await response.clone().text()}`);
  const cookie = response.headers.get('set-cookie')!.split(';')[0]!;
  const csrf = String((await json(response.clone()))['csrfToken']);
  return { cookie, 'x-tokedex-csrf': csrf, ...JSON_POST };
}

export async function refresh(harness: AccessHarness): Promise<void> {
  const service = harness.runtime.service;
  await service.serialiser.run(() => service.refreshUnserialized());
}

/** Give a person a password, as if they had set one. */
export async function setPassword(harness: AccessHarness, userId: string, password: string = GOOD_PASSWORD): Promise<void> {
  const hashed = await harness.plane.identity.hasher.hash(password);
  const at = new Date(harness.now).toISOString();
  const existing = await harness.store.getEntity('identity', 'credential', userId);
  await harness.store.commit(randomUUID(), [{
    op: 'put_entity',
    entity: {
      namespace: 'identity', kind: 'credential', id: userId, uniqueKey: null, parentId: null, status: null,
      body: { password: { phc: hashed.phc, pepperVersion: hashed.pepperVersion, setAt: harness.now }, reset: null },
      createdAt: at, updatedAt: at, deletedAt: null,
    },
    expectedRevision: existing?.recordRevision ?? null,
  }]);
  await refresh(harness);
}

export function passwordLogin(harness: AccessHarness, email: string, password: string, headers: Record<string, string> = {}): Promise<Response> {
  return harness.request('/auth/v1/password/login', { method: 'POST', headers: { ...JSON_POST, ...headers }, body: JSON.stringify({ email, password }) });
}

/** The master key exchanged for a session, as the login card does. */
export async function masterPage(harness: AccessHarness): Promise<Record<string, string>> {
  return pageOf(await harness.request('/auth/v1/session', { method: 'POST', headers: JSON_POST, body: JSON.stringify({ credential: MASTER_TOKEN }) }));
}

/** The journal's records of one event type, once any unawaited append has landed. */
export async function journaled(harness: AccessHarness, predicate: (record: Record<string, unknown>) => boolean, atLeast = 1): Promise<readonly Record<string, unknown>[]> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const found = (await harness.journal()).filter(predicate);
    if (found.length >= atLeast) return found;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return (await harness.journal()).filter(predicate);
}

/** A person's page after signing in with their password. */
export async function signInWithPassword(harness: AccessHarness, email: string, password: string = GOOD_PASSWORD): Promise<Record<string, string>> {
  return pageOf(await passwordLogin(harness, email, password));
}
