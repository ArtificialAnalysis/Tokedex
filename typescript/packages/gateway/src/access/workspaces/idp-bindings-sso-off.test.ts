// A workspace's IdP bindings are checked against the providers the providers
// file configures, whether or not single sign-on runs. With no file, a new
// binding names no configured provider and is refused, while one the store
// already holds is kept as it was. With the file but no TOKEDEX_PUBLIC_URL,
// SSO cannot run yet, but an operator can stage bindings to its providers.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { PLANE_ENV, accessHarness, signIn, workspaceEntity, type AccessHarness } from '../control-plane.fixtures.js';
import { PRIYA, as, ok, refusal, reviewThenApply, seedNorthwind, type Api, type Body } from './workspaces.fixtures.js';

const WORKSPACE = 'ws_01J9ZX0000000000000000SS0F';
const HELD = { providerId: 'gone', group: 'g', role: 'viewer' } as const;
const PATH = `/control/v1/workspaces/${WORKSPACE}/idp-bindings`;

async function seedHeld(store: AccessHarness['store']): Promise<void> {
  await seedNorthwind(store);
  await store.commit(randomUUID(), [{ op: 'put_entity', entity: workspaceEntity(WORKSPACE, 'Staged', { idpBindings: [HELD] }), expectedRevision: null }]);
}

/** Refused on the dry run and the write alike, naming the binding's provider, and nothing written. */
async function refusedBoth(harness: AccessHarness, priya: Api, bindings: readonly Body[], param: string): Promise<void> {
  const revision = harness.runtime.service.model().revision;
  for (const query of ['?dryRun=true', '']) {
    const refused = await refusal(await priya.put(`${PATH}${query}`, { bindings }));
    const error = refused.body['error'] as Body;
    assert.deepEqual([refused.status, refused.code, error['param']], [400, 'validation_failed', param], query);
    assert.equal(error['message'], `${param} names an identity provider this gateway configures`);
  }
  assert.equal(harness.runtime.service.model().revision, revision);
}

describe('IdP bindings with no providers file', () => {
  let harness: AccessHarness;
  let priya: Api;
  const bindings = async () => (await ok(await priya.get(`/control/v1/workspaces/${WORKSPACE}`)))['idpBindings'];

  beforeAll(async () => {
    harness = await accessHarness({ planeEnv: PLANE_ENV, seed: seedHeld });
    priya = await as(harness, PRIYA);
  });

  afterAll(async () => {
    await harness.close();
  });

  it('refuses a new binding, alone or beside the held one, even on a dry run', async () => {
    assert.deepEqual(harness.plane.identity.providers, []);
    const added = { providerId: 'okta', group: 'leads', role: 'viewer' };
    await refusedBoth(harness, priya, [added], 'bindings[0].providerId');
    await refusedBoth(harness, priya, [HELD, added], 'bindings[1].providerId');
    await refusedBoth(harness, priya, [{ ...HELD, role: 'developer' }], 'bindings[0].providerId');
    assert.deepEqual(await bindings(), [HELD]);
  });

});

// Without a public URL a session is accepted only at localhost, so Priya's
// page is served there.
const LOCAL = 'http://localhost';

function localApi(harness: AccessHarness, headers: Record<string, string>): Api {
  const call = (method: string) => async (path: string, body?: unknown) =>
    harness.app.request(`${LOCAL}${path}`, { method, headers: { ...headers, origin: LOCAL }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { get: (path) => call('GET')(path), post: call('POST'), put: call('PUT'), patch: call('PATCH'), delete: (path) => call('DELETE')(path) };
}

describe('IdP bindings with a providers file but no public URL', () => {
  let dir: string;
  let harness: AccessHarness;
  let priya: Api;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'aa-ws-sso-off-'));
    const file = join(dir, 'providers.json');
    writeFileSync(file, JSON.stringify({ providers: [{ id: 'okta', displayName: 'Okta', issuer: 'https://idp.example.test', clientId: 'tokedex', tokenEndpointAuth: 'none' }] }));
    const { TOKEDEX_PUBLIC_URL: _publicUrl, ...withoutPublicUrl } = PLANE_ENV;
    harness = await accessHarness({ planeEnv: { ...withoutPublicUrl, TOKEDEX_OIDC_PROVIDERS_FILE: file }, seed: seedHeld });
    priya = localApi(harness, await signIn(harness, PRIYA));
  });

  afterAll(async () => {
    await harness.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('stages a binding to a configured provider before SSO can run, and refuses one to a provider the file lacks', async () => {
    assert.equal(harness.plane.identity.clients.size, 0, 'SSO is off');
    assert.ok(harness.warnings.some((line) => /single sign-on stays off until TOKEDEX_PUBLIC_URL/.test(line)), JSON.stringify(harness.warnings));
    const staged = { providerId: 'okta', group: 'leads', role: 'viewer' } as const;
    const { review } = await reviewThenApply((query, extra) => priya.put(`${PATH}${query}`, { bindings: [HELD, staged], ...extra }));
    assert.deepEqual((review['widening'] as Body[]).map((entry) => entry['group']), [staged.group]);
    assert.deepEqual((await ok(await priya.get(`/control/v1/workspaces/${WORKSPACE}`)))['idpBindings'], [HELD, staged]);
    await refusedBoth(harness, priya, [HELD, staged, { providerId: 'azure', group: 'leads', role: 'viewer' }], 'bindings[2].providerId');
  });
});
