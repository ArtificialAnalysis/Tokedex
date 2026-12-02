// session-dies-on-master-rotate through the real runtime: a master session
// lives in the embedded access store and survives a restart with the same
// master key; `master-key rotate` and a restart end it, and the old key no
// longer signs in. The same boots carry the browser surface of the
// standalone server: the `/auth/v1` plane, the dashboard under its CSP, and
// the one warning an unset public URL earns.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { computeMasterKeyVerifier } from '../../auth/master-key.js';
import { initializeAdminState } from '../../compiled/admin-lifecycle.js';
import { unchangedStoreStateGuard, type ConfigStore } from '../../config/store.js';
import { createTestFileStore } from '../../config/file-store.fixtures.js';
import { nextStoreState } from '../../config/store-state.js';
import { testCredentialCustody } from '../../control-plane/credential-custody.fixtures.js';
import { rotateMasterKeyVerifier } from '../../control-plane/operations.js';
import { startStandaloneServer, type StandaloneServer } from '../../runtime/standalone.js';
import { testEnv } from '../../test-env.fixtures.js';
import { workspacesComposition } from '../access.fixtures.js';
import { openSqliteAccessStore } from '../store/sqlite-access-store.js';
import type { AccessStore } from '@tokedex/ports';
import { defaultTestAuthority } from '../../compiled/installed-authority.fixtures.js';

const ENV = testEnv({ OPENAI_API_KEY: 'sk-test' });
const FIRST_KEY = 'session-restart-master';
const ROTATED_KEY = 'session-restart-rotated';
const CUSTODY = testCredentialCustody();
const INSTALLED = defaultTestAuthority();

describe('sessions across a restart (embedded store)', () => {
  let dir: string;
  let store: ConfigStore;
  let access: AccessStore;
  let server: StandaloneServer | undefined;
  const warnings: string[] = [];

  async function boot(): Promise<StandaloneServer> {
    server = await startStandaloneServer({
      store,
      baseEnv: { ...ENV, TOKEDEX_OBSERVABILITY_STORE_PATH: join(dir, 'observability.sqlite') },
      custody: CUSTODY,
      compiled: INSTALLED,
      userManagement: workspacesComposition(access),
      dataPlane: { warn: (message) => warnings.push(message), logger: () => undefined },
    });
    return server;
  }

  const origin = () => `http://127.0.0.1:${server!.port}`;

  async function exchange(credential: string): Promise<Response> {
    return fetch(`${origin()}/auth/v1/session`, { method: 'POST', headers: { origin: origin(), 'content-type': 'application/json' }, body: JSON.stringify({ credential }) });
  }

  async function me(cookie: string): Promise<number> {
    return (await fetch(`${origin()}/control/v1/me`, { headers: { cookie } })).status;
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'aa-session-restart-'));
    store = createTestFileStore(join(dir, 'config.json'), ENV);
    await store.write(initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(FIRST_KEY, ENV) } } }, INSTALLED));
    access = await openSqliteAccessStore({ path: join(dir, 'access.sqlite') });
  });

  afterAll(async () => {
    await server?.close();
    await access.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps a master session across a restart with the same key, and ends it when the key is rotated', async () => {
    await boot();
    const signedIn = await exchange(FIRST_KEY);
    assert.equal(signedIn.status, 200, await signedIn.clone().text());
    const cookie = signedIn.headers.get('set-cookie')!.split(';')[0]!;
    assert.equal(await me(cookie), 200);
    await server!.close();

    await boot();
    assert.equal(await me(cookie), 200, 'the same master key: the session carries on');
    await server!.close();

    // What `master-key rotate` persists: the verifier, and nothing else.
    const current = (await store.read())!;
    await store.write(nextStoreState(current, rotateMasterKeyVerifier(current, computeMasterKeyVerifier(ROTATED_KEY, ENV))), { guard: unchangedStoreStateGuard(current) });
    await boot();
    assert.equal(await me(cookie), 401, 'the rotation ended the session');
    assert.equal((await exchange(FIRST_KEY)).status, 401, 'and the old key signs nobody in');
    assert.equal((await exchange(ROTATED_KEY)).status, 200);
  });

});
