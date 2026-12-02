import { initializeAdminState } from '../compiled/admin-lifecycle.js';
// Startup wiring for the standalone runtime: the global observability
// switch is resolved ONCE here (env > config file > the default-ON built-in), and
// its `source` decides what happens when the store can't be opened —
// FAIL OPEN on the implicit default (boot must succeed), FAIL LOUD when an
// operator asked for observability by name.
//
// Every case pins the store path inside a temp dir: a default-ON boot must never
// be allowed to touch the real `~/.tokedex`.

import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { afterAll, beforeAll, describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createTestFileStore } from '../config/file-store.fixtures.js';
import { buildCompiledStateFromAnswers } from '../control-plane/wizard.js';
import { setObservabilityEnabled, setSealedKey } from '../control-plane/operations.js';
import { createCredentialCustody } from '../control-plane/credential-custody.js';
import type { StoreState } from '../config/store-state.js';
import { startStandaloneServer, type StandaloneServer } from './standalone.js';
import { mintInferenceKey, workspacesComposition } from '../access/access.fixtures.js';
import { ROOT_ENV, testEnv } from '../test-env.fixtures.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aa-gw-default-on-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

// THE THIRD HERMETICITY GUARD, and the reason it is per-baseEnv
// rather than in `test-setup.fixtures.ts`: `startStandaloneServer` resolves BYOK
// key custody from the `baseEnv` it is HANDED, not from `process.env`. These
// tests hand it a deliberately narrow env, so without `TOKEDEX_KEK_DIR` the
// KEK directory falls back to `<homedir()>/.tokedex/auth` and the suite mints
// a real key file in the operator's home — measured, not theorised. Same rule as
// the sqlite path above: a test must never write to the real `~/.tokedex`.
function kekEnv(): Record<string, string> {
  // The verifier root rides along for the same reason: the env handed
  // to `startStandaloneServer` is the one BOTH planes resolve the auth root from.
  // A public URL keeps user management's localhost-only notice out of the
  // startup warnings these cases count.
  return { ...ROOT_ENV, TOKEDEX_KEK_DIR: join(dir, 'kek'), TOKEDEX_PUBLIC_URL: 'https://gateway.test' };
}

// ONE env for the stores this suite writes — same pinned root as `kekEnv()`.
const installed = defaultTestAuthority();
const ENV = testEnv();

// A wizard-shaped store as it exists on disk after first run: provider
// credentials sealed, never plaintext.
async function sealed(state: StoreState, credentials: Readonly<Record<string, string>>): Promise<StoreState> {
  const custody = createCredentialCustody(kekEnv());
  let next = initializeAdminState(state, installed);
  for (const [name, value] of Object.entries(credentials)) {
    const staged = await custody.seal(next, name, value);
    next = setSealedKey(next, name, staged.stored, staged.credentialVersion);
  }
  return next;
}

const PROVIDER_CREDENTIALS = { OPENAI_API_KEY: 'sk-paste' };

// A fresh wizard-shaped store, named per case so the cases don't share files.
async function storeFor(name: string, configEnabled?: boolean) {
  const store = createTestFileStore(join(dir, `${name}.json`), ENV);
  const state = buildCompiledStateFromAnswers(
    {
      port: 0,
      masterKey: `mk-${name}`,
    },
    ENV
  );
  await store.write(await sealed(configEnabled === undefined ? state : setObservabilityEnabled(state, configEnabled), PROVIDER_CREDENTIALS));
  return store;
}

async function status(server: StandaloneServer, name: string): Promise<Record<string, unknown>> {
  const res = await fetch(`http://127.0.0.1:${server.port}/observability/v1/status`, {
    headers: { Authorization: `Bearer mk-${name}` },
  });
  assert.equal(res.status, 200);
  return (await res.json()) as Record<string, unknown>;
}

describe('standalone runtime: observability is ON by default', () => {
  it('empty env + no config key → the store is created and the read plane is LIVE', async () => {
    const store = await storeFor('fresh');
    const warnings: string[] = [];
    const server = await startStandaloneServer({ compiled: installed, userManagement: workspacesComposition(),
      store,
      baseEnv: { ...kekEnv(), TOKEDEX_OBSERVABILITY_STORE_PATH: join(dir, 'fresh.sqlite') },
      dataPlane: { warn: (m) => warnings.push(m) },
    });
    try {
      const body = await status(server, 'fresh');
      assert.equal(body['enabled'], true, 'a fresh gateway records out of the box');
      assert.notEqual(body['state'], 'disabled', 'the live store plane, not the disabled one');
      // The data routes are real, not 404s.
      const traces = await fetch(`http://127.0.0.1:${server.port}/observability/v1/traces`, {
        headers: { Authorization: 'Bearer mk-fresh' },
      });
      assert.equal(traces.status, 200);
      assert.deepEqual(warnings, [], 'nothing to warn about on a clean default boot');
    } finally {
      await server.close();
    }
  });

  it('TOKEDEX_OBSERVABILITY=0 → the disabled plane, and configEnabled reports the RESOLVED off', async () => {
    const store = await storeFor('envoff');
    const server = await startStandaloneServer({ compiled: installed, userManagement: workspacesComposition(),
      store,
      baseEnv: { ...kekEnv(), TOKEDEX_OBSERVABILITY: '0', TOKEDEX_OBSERVABILITY_STORE_PATH: join(dir, 'envoff.sqlite') },
    });
    try {
      const body = await status(server, 'envoff');
      assert.equal(body['state'], 'disabled');
      assert.equal(body['enabled'], false);
      assert.equal(body['configEnabled'], false, 'an env opt-out is not "restart pending"');
      const traces = await fetch(`http://127.0.0.1:${server.port}/observability/v1/traces`, {
        headers: { Authorization: 'Bearer mk-envoff' },
      });
      assert.equal(traces.status, 404);
      // The 404 message tells the operator how to RE-enable, not how to enable.
      const message = ((await traces.json()) as { error?: { message?: string } }).error?.message ?? '';
      assert.match(message, /TOKEDEX_OBSERVABILITY=0/);
      assert.match(message, /re-enable/);
    } finally {
      await server.close();
    }
  });




  it('a typo’d env value disables observability and warns exactly once', async () => {
    const store = await storeFor('typo');
    const warnings: string[] = [];
    const server = await startStandaloneServer({ compiled: installed, userManagement: workspacesComposition(),
      store,
      baseEnv: { ...kekEnv(), TOKEDEX_OBSERVABILITY: 'treu', TOKEDEX_OBSERVABILITY_STORE_PATH: join(dir, 'typo.sqlite') },
      dataPlane: { warn: (m) => warnings.push(m) },
    });
    try {
      const body = await status(server, 'typo');
      assert.equal(body['enabled'], false, 'present-decides + not-truthy → off');
      assert.equal(warnings.length, 1, 'exactly one startup warning');
      assert.match(warnings[0] ?? '', /TOKEDEX_OBSERVABILITY="treu"/);
    } finally {
      await server.close();
    }
  });
});

describe('standalone runtime: a store that will not open', () => {
  it.each(['default', 'explicit'] as const)('a failed v6 migration preserves the store at %s startup', async (source) => {
    const name = `migration-${source}`;
    const path = join(dir, `${name}.sqlite`);
    const db = new DatabaseSync(path);
    try {
      db.exec(`PRAGMA user_version = 6;
        CREATE TABLE spans (id TEXT);
        INSERT INTO spans VALUES ('retained');
        CREATE TABLE spans_v6 (id TEXT);`);
    } finally {
      db.close();
    }
    const warnings: string[] = [];
    const start = startStandaloneServer({
      compiled: installed,
      userManagement: workspacesComposition(),
      store: await storeFor(name),
      baseEnv: {
        ...kekEnv(),
        TOKEDEX_OBSERVABILITY_STORE_PATH: path,
        ...(source === 'explicit' ? { TOKEDEX_OBSERVABILITY: '1' } : {}),
      },
      dataPlane: { warn: (message) => warnings.push(message) },
    });
    if (source === 'explicit') {
      await assert.rejects(async () => {
        const server = await start;
        await server.close();
      }, /observability store migration failed at version 6/);
    } else {
      const server = await start;
      try {
        assert.equal((await status(server, name))['state'], 'disabled');
        assert.equal(warnings.length, 1);
        assert.match(warnings[0] ?? '', /observability store migration failed at version 6/);
      } finally {
        await server.close();
      }
    }
    const preserved = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(preserved.prepare('PRAGMA user_version').get()?.['user_version'], 6);
      assert.deepEqual(preserved.prepare('SELECT id FROM spans').all().map((row) => row['id']), ['retained']);
    } finally {
      preserved.close();
    }
  });

  // A FILE where the store's parent directory should be, so `mkdirSync` fails
  // (EEXIST / ENOTDIR, platform-dependent) — the shape of a read-only rootfs, a
  // missing `$HOME`, or a hostile umask.
  async function unopenablePath(name: string): Promise<string> {
    const blocker = join(dir, `${name}-blocker`);
    await writeFile(blocker, 'not a directory');
    return join(blocker, 'observability.sqlite');
  }

  it('source=default → FAILS OPEN: boot succeeds, one warning, no store', async () => {
    const store = await storeFor('failopen');
    const warnings: string[] = [];
    const server = await startStandaloneServer({ compiled: installed, userManagement: workspacesComposition(),
      store,
      baseEnv: { ...kekEnv(), TOKEDEX_OBSERVABILITY_STORE_PATH: await unopenablePath('failopen') },
      dataPlane: { warn: (m) => warnings.push(m) },
    });
    try {
      // Boot MUST succeed — the data plane is the product; telemetry is not.
      const { token } = await mintInferenceKey(server.userManagement.service);
      const models = await fetch(`http://127.0.0.1:${server.port}/v1/models`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(models.status, 200, 'the gateway serves traffic regardless');

      const body = await status(server, 'failopen');
      assert.equal(body['state'], 'disabled', 'no store this process');
      // The switch resolved ON, so `configEnabled` stays true: "enabled but the
      // store isn't up" — the same signal a pending restart uses.
      assert.equal(body['configEnabled'], true);

      assert.equal(warnings.length, 1, 'exactly one warning');
      assert.match(warnings[0] ?? '', /observability store unavailable/);
      assert.match(warnings[0] ?? '', /TOKEDEX_OBSERVABILITY=0 to silence/);
    } finally {
      await server.close();
    }
  });


  it('source=env → FAILS LOUD: the operator asked for it by name, so boot throws', async () => {
    const store = await storeFor('failloudenv');
    await assert.rejects(
      startStandaloneServer({ compiled: installed, userManagement: workspacesComposition(),
        store,
        baseEnv: {
          ...kekEnv(),
          TOKEDEX_OBSERVABILITY: '1',
          TOKEDEX_OBSERVABILITY_STORE_PATH: await unopenablePath('failloudenv'),
        },
      }),
      // The OS-level failure (EEXIST/ENOTDIR, platform-dependent) propagates verbatim.
      /EEXIST|ENOTDIR|mkdir/i
    );
  });

});
