import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import { GatewayError } from '@tokedex/engine';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { afterAll, beforeAll, describe, it } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp, { mkdtemp, rm, readFile, writeFile, mkdir, stat, access } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir, platform } from 'node:os';
import { dirname, join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createStoreDocumentCodec, unchangedStoreStateGuard } from './store.js';
import { createTestFileStore } from './file-store.fixtures.js';
import { loadDeclarativeConfig } from './load.js';
import { nextStoreState, storeRevisionIdentity, type StoreState } from './store-state.js';
import type { GatewayConfig } from './types.js';
import { testEnv } from '../test-env.fixtures.js';
import {
  fixtureAdapterRegistry,
  fixtureBehaviorContractRegistry,
  fixtureCatalogue,
  fixtureProjectionContractRegistry,
  fixtureRoutingStrategyRegistry,
  fixtureTenant,
} from '../../../provider-configuration/src/provider-configuration.fixtures.js';
import type { CompiledGatewayAuthoring } from '../compiled/authoring.js';
import { sealArtifact } from '@tokedex/provider-configuration';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';

// Every store uses the root under which its authentication was minted.
const ENV = testEnv();

const GATEWAY_STATE: StoreState = {
  config: {

    server: { port: 4000, masterKeyVerifier: computeMasterKeyVerifier('master-secret', ENV)},
  },
};
const STATE = initializeAdminState(GATEWAY_STATE, defaultTestAuthority());

function compiledAuthoring(): CompiledGatewayAuthoring {
  return {
    schemaVersion: 'compiled-gateway-authoring.v1',
    catalogue: fixtureCatalogue(),
    tenantConfiguration: fixtureTenant(),
    adapterRegistry: fixtureAdapterRegistry(),
    behaviorContractRegistry: fixtureBehaviorContractRegistry(),
    projectionContractRegistry: fixtureProjectionContractRegistry(),
    routingStrategyRegistry: fixtureRoutingStrategyRegistry(),
  };
}

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aa-gw-store-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const RACE_READY_TIMEOUT_MS = 10_000;
const RACE_START_TIMEOUT_MS = 15_000;
const RACE_REAP_GRACE_MS = 1_000;

interface RaceChild {
  readonly process: ChildProcess;
  readonly outcome: Promise<Record<string, string>>;
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function runRaceChild(path: string, readyPath: string, startPath: string, modelName: string, startTimeoutMs = RACE_START_TIMEOUT_MS): RaceChild {
  const childPath = fileURLToPath(new URL('./store-race-child.fixtures.ts', import.meta.url));
  const childProcess = spawn(process.execPath, [
    '--import', 'tsx', childPath, path, readyPath, startPath, modelName, String(process.pid), String(startTimeoutMs),
  ], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let errors = '';
  childProcess.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  childProcess.stderr.on('data', (chunk: Buffer) => { errors += chunk.toString(); });
  const outcome = new Promise<Record<string, string>>((resolve, reject) => {
    let settled = false;
    const rejectOnce = (error: Error): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    childProcess.once('error', rejectOnce);
    childProcess.once('close', (code, signal) => {
      if (code !== 0) {
        rejectOnce(new Error(`store race child exited ${code ?? signal ?? 'without a status'}: ${errors}`));
        return;
      }
      if (settled) return;
      settled = true;
      try {
        resolve(JSON.parse(output) as Record<string, string>);
      } catch (error) {
        reject(error);
      }
    });
  });
  // Readiness can fail before callers await outcomes. Attach a rejection
  // handler now while keeping the original promise observable to the test.
  void outcome.catch(() => undefined);
  return { process: childProcess, outcome };
}

async function waitForRaceFile(target: string, timeoutMs = RACE_READY_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await access(target);
      return;
    } catch {
      await sleep(10);
    }
  }
  throw new Error(`timed out waiting for store-race child readiness at ${target}`);
}

async function waitForRaceChildClose(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off('close', close);
      resolve(false);
    }, timeoutMs);
    const close = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once('close', close);
  });
}

async function reapRaceChild(child: RaceChild): Promise<void> {
  if (child.process.exitCode === null && child.process.signalCode === null) {
    child.process.kill('SIGTERM');
    if (!await waitForRaceChildClose(child.process, RACE_REAP_GRACE_MS)) {
      child.process.kill('SIGKILL');
      if (!await waitForRaceChildClose(child.process, RACE_REAP_GRACE_MS)) {
        throw new Error(`store race child ${child.process.pid ?? 'unknown'} did not exit after SIGKILL`);
      }
    }
  }
  await Promise.allSettled([child.outcome]);
  assert.ok(
    child.process.exitCode !== null || child.process.signalCode !== null,
    `store race child ${child.process.pid ?? 'unknown'} was not reaped`,
  );
}

async function reapRaceChildren(children: readonly RaceChild[]): Promise<void> {
  await Promise.all(children.map((child) => reapRaceChild(child)));
}

describe('config store: file read/write', () => {
  it('returns undefined when the store file does not exist yet', async () => {
    const store = createTestFileStore(join(dir, 'missing', 'config.json'), ENV);
    assert.equal(await store.read(), undefined);
  });




  it('round-trips the credentialVersions column, omits it when empty, and rejects a bad entry', async () => {
    // The column is what every stored envelope's AAD is checked against, so it
    // has to survive the file exactly. If it silently vanished on a write, every
    // binding would fall back to version 1 and the anti-resurrection property
    // would quietly stop holding while the suite stayed green.
    const path = join(dir, 'versions', 'config.json');
    const store = createTestFileStore(path, ENV);
    // The empty column FIRST — writing it after a recorded version would be a
    // regression the store's monotonic floor rightly refuses.
    await store.write({ ...STATE, credentialVersions: {} });
    const raw = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    assert.equal('credentialVersions' in raw, false, 'an empty column must not be written at all');

    await store.write(nextStoreState((await store.read())!, { ...STATE, credentialVersions: { OPENAI_API_KEY: 4 } }));
    const back = await store.read();
    assert.deepEqual(back?.credentialVersions, { OPENAI_API_KEY: 4 });

    // Validated STRICTLY — a hand-edited 0 or "2" would become a nonsense AAD
    // version and surface as an opaque crypto failure instead of a config one.
    for (const bad of [0, -1, 1.5, '2', null]) {
      await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), credentialVersions: { OPENAI_API_KEY: bad } }));
      await assert.rejects(() => store.read(), /credentialVersions entry "OPENAI_API_KEY"/, `accepted ${JSON.stringify(bad)}`);
    }
  });

  it('rejects a sealedKeys entry that is not an object (a hand-edited or badly migrated store)', async () => {
    const path = join(dir, 'badsealed', 'config.json');
    await mkdir(dirname(path), { recursive: true });
    const store = createTestFileStore(path, ENV);
    await store.write(STATE);
    await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), sealedKeys: { OPENAI_API_KEY: 'sk-oops' } }));
    await assert.rejects(() => createTestFileStore(path, ENV).read(), /sealedKeys entry "OPENAI_API_KEY" must be an envelope object/);
  });


  it('validates the persisted config on read (rejects an invalid server port)', async () => {
    const path = join(dir, 'bad', 'config.json');
    await mkdir(join(dir, 'bad'), { recursive: true });
    const saved = createTestFileStore(path, ENV);
    await saved.write(STATE);
    const raw = JSON.parse(await readFile(path, 'utf8'));
    raw.config.server.port = -1;
    await writeFile(path, JSON.stringify(raw));
    const store = createTestFileStore(path, ENV);
    await assert.rejects(() => store.read(), /port/);
  });

  it('validates symmetrically on write (rejects an invalid server port)', async () => {
    const store = createTestFileStore(join(dir, 'wbad', 'config.json'), ENV);
    const invalid: StoreState = { config: {  server: { port: -1, masterKeyVerifier: computeMasterKeyVerifier('m', ENV)} } };
    await assert.rejects(() => store.write(invalid), /port/);
  });

  it('reads pre-release shapes through the ordinary validation, without writing', async () => {
    const path = join(dir, 'pre-release', 'config.json');
    await mkdir(dirname(path), { recursive: true });
    const combined = JSON.stringify({ config: STATE.config, keys: {}, compiledAuthoring: compiledAuthoring() }, null, 2);
    await writeFile(path, combined);
    await assert.rejects(() => createTestFileStore(path, ENV).readAtStartup(), /operator configuration must use gateway-operator-config\.v1/);
    assert.equal(await readFile(path, 'utf8'), combined, 'a refused read must not write');

    const codec = createStoreDocumentCodec();
    const { masterKeyVerifier: _verifier, ...server } = STATE.config.server;
    assert.throws(() => codec.parse(JSON.stringify({ config: { server: { ...server, masterKey: 'synthetic-old-master' } } }), 'fixture'),
      /server\.masterKeyVerifier is required/);
    const source = compiledAuthoring();
    const { revision: _revision, contentDigest: _digest, deploymentGroups, ...tenantBody } = source.tenantConfiguration as Record<string, unknown>;
    const former = sealArtifact('tenant-configuration.v1', { ...tenantBody, publicExposureGroups: deploymentGroups } as unknown as Parameters<typeof sealArtifact>[1]);
    assert.throws(() => codec.parse(JSON.stringify({ ...GATEWAY_STATE, compiledAuthoring: { ...source, tenantConfiguration: former } }), 'fixture'),
      /Unrecognized key: \\"publicExposureGroups\\"/);
  });


  it('writes the store file with 0600 permissions (secrets at rest)', async (t) => {
    if (platform() === 'win32') {
      t.skip('POSIX file modes not applicable on Windows');
      return;
    }
    const path = join(dir, 'mode', 'config.json');
    const store = createTestFileStore(path, ENV);
    await store.write(STATE);
    const info = await stat(path);
    assert.equal(info.mode & 0o777, 0o600);
  });

});

describe('config store: coexistence with the declarative file (one schema, two modes)', () => {
  it('a compiled declarative JSON file loads via loadDeclarativeConfig', async () => {
    const path = join(dir, 'declarative.json');
    const declarative = {
      schemaVersion: 'compiled-gateway-config.v2',

      server: { port: 4000, masterKeyVerifier: computeMasterKeyVerifier('master-secret', ENV)},
    };
    await writeFile(path, JSON.stringify(declarative));
    const loaded = await loadDeclarativeConfig(path);
    assert.equal(loaded.file.server.port, 4000);
  });

});

describe('config store: guarded (compare-and-swap) writes', () => {

  it('the whole-state snapshot guard refuses to overwrite an unrelated concurrent mutation', async () => {
    const path = join(dir, 'guard-whole-state', 'config.json');
    const store = createTestFileStore(path, ENV);
    await store.write(STATE);
    const snapshot = await store.read();
    assert.ok(snapshot !== undefined);

    const concurrent = {
      ...snapshot,
      config: {
        ...snapshot.config,
        server: { ...snapshot.config.server, observability: { enabled: false } },
      },
    };
    await store.write(nextStoreState(snapshot, concurrent));

    await assert.rejects(
      async () => store.write(nextStoreState((await store.read())!, snapshot), { guard: unchangedStoreStateGuard(snapshot) }),
      (error: unknown) => (
        error instanceof GatewayError
        && error.kind === 'Conflict'
        && error.status === 409
        && error.code === 'write_conflict'
        && /durable state changed after it was read/.test(error.message)
        && !error.message.includes('sk-test')
      )
    );
    const afterConflict = await store.read();
    assert.deepEqual(afterConflict?.config, concurrent.config);
    assert.equal(afterConflict?.storeGeneration, 1);
    assert.match(afterConflict?.storePublicationId ?? '', /^[0-9a-f-]{36}$/i);
  });

  it('lets exactly one of two separate Node processes publish competing N+1 candidates', async () => {
    const path = join(dir, 'guard-two-processes', 'config.json');
    const store = createTestFileStore(path, ENV);
    await store.write(STATE);
    const readyA = join(dir, 'guard-two-processes', 'ready-a');
    const readyB = join(dir, 'guard-two-processes', 'ready-b');
    const start = join(dir, 'guard-two-processes', 'start');
    const children: RaceChild[] = [];
    try {
      children.push(runRaceChild(path, readyA, start, 'race-a'));
      children.push(runRaceChild(path, readyB, start, 'race-b'));
      await Promise.all([waitForRaceFile(readyA), waitForRaceFile(readyB)]);
      await writeFile(start, 'go');
      const outcomes = await Promise.all(children.map((child) => child.outcome));
      const winners = outcomes.filter((result) => result['outcome'] === 'won');
      const losers = outcomes.filter((result) => result['outcome'] === 'lost');
      assert.equal(winners.length, 1, `expected one published candidate, got ${JSON.stringify(outcomes)}`);
      assert.equal(losers.length, 1, `expected one CAS loser, got ${JSON.stringify(outcomes)}`);
      assert.match(losers[0]?.['message'] ?? '', /configuration documents changed after they were read/);
      assert.equal(storeRevisionIdentity((await store.read())!), winners[0]?.['revision']);
    } finally {
      await reapRaceChildren(children);
    }
  });

  it('reaps both writers when parent readiness fails before the shared start barrier', async () => {
    const path = join(dir, 'guard-two-processes-readiness-failure', 'config.json');
    const store = createTestFileStore(path, ENV);
    await store.write(STATE);
    const readyA = join(dir, 'guard-two-processes-readiness-failure', 'ready-a');
    const readyB = join(dir, 'guard-two-processes-readiness-failure', 'ready-b');
    const start = join(dir, 'guard-two-processes-readiness-failure', 'start');
    const children: RaceChild[] = [];
    try {
      children.push(runRaceChild(path, readyA, start, 'race-a'));
      children.push(runRaceChild(path, readyB, start, 'race-b'));
      await assert.rejects(
        () => waitForRaceFile(join(dir, 'guard-two-processes-readiness-failure', 'withheld-ready'), 50),
        /timed out waiting for store-race child readiness/,
      );
    } finally {
      await reapRaceChildren(children);
    }
    for (const child of children) {
      assert.ok(child.process.exitCode !== null || child.process.signalCode !== null, 'readiness failure left a child running');
    }
  });


  it('rejects malformed publication metadata and a reused durable publication identity', async () => {
    const path = join(dir, 'guard-invalid-publication', 'config.json');
    const store = createTestFileStore(path, ENV);
    await store.write(STATE);
    const durable = (await store.read())!;
    for (const malformed of [
      { storeGeneration: -1, storePublicationId: undefined },
      { storeGeneration: 1.5, storePublicationId: '11111111-1111-4111-8111-111111111111' },
      { storeGeneration: Number.MAX_SAFE_INTEGER + 1, storePublicationId: '11111111-1111-4111-8111-111111111111' },
      { storeGeneration: 1, storePublicationId: 'not-a-uuid' },
    ]) {
      await assert.rejects(
        () => store.write({ ...STATE, ...malformed } as unknown as StoreState),
        (error: unknown) => error instanceof GatewayError && error.kind === 'Configuration' && error.status === 500 && /generation|publication identity/.test(error.message),
      );
      assert.deepEqual(await store.read(), durable, 'an invalid candidate must not change the durable state');
    }
    await assert.rejects(
      () => store.write({ ...STATE, storeGeneration: 2, storePublicationId: '11111111-1111-4111-8111-111111111111' }),
      (error: unknown) => error instanceof GatewayError && error.kind === 'Conflict' && error.status === 409 && error.code === 'write_conflict',
    );
    const first = nextStoreState(durable, STATE);
    await store.write(first);
    await assert.rejects(
      () => store.write({ ...STATE, storeGeneration: 2, storePublicationId: first.storePublicationId! }),
      (error: unknown) => error instanceof GatewayError && error.kind === 'Configuration' && error.status === 500 && /reuses the durable publication identity/.test(error.message),
    );
  });

  it('refuses generation overflow before a candidate can be published', () => {
    assert.throws(
      () => nextStoreState({ ...STATE, storeGeneration: Number.MAX_SAFE_INTEGER }, STATE),
      /cannot advance past the maximum safe integer/,
    );
  });

  it('a guard that throws ABORTS the write — the durable file is untouched and the lock is released', async () => {
    const path = join(dir, 'guard-abort', 'config.json');
    const store = createTestFileStore(path, ENV);
    await store.write({ ...STATE, credentialVersions: { OPENAI_API_KEY: 2 } });

    await assert.rejects(
      async () => store.write(nextStoreState((await store.read())!, { ...STATE, credentialVersions: { OPENAI_API_KEY: 9 } }), {
        guard: () => {
          throw new Error('superseded');
        },
      }),
      /superseded/
    );
    assert.equal((await store.read())?.credentialVersions?.['OPENAI_API_KEY'], 2, 'the refused write reached disk');

    // The lock must not survive the refusal, or every later guarded write
    // would block on a sentinel nothing is holding.
    await assert.rejects(() => stat(`${path}.lock`), (err: unknown) => (err as { code?: string }).code === 'ENOENT');
    await store.write(nextStoreState((await store.read())!, { ...STATE, credentialVersions: { OPENAI_API_KEY: 3 } }), { guard: () => {} });
    assert.equal((await store.read())?.credentialVersions?.['OPENAI_API_KEY'], 3);
  });

  it('waits for a held store lock without blocking the Node event loop', async () => {
    const path = join(dir, 'async-lock-yield', 'config.json');
    const store = createTestFileStore(path, ENV);
    await store.write(STATE);
    const snapshot = (await store.read())!;
    await writeFile(`${path}.lock`, '', { mode: 0o600 });

    const lockPath = `${path}.lock`;
    const realOpenSync = fs.openSync;
    const realOpen = fsp.open;
    let markContention: (() => void) | undefined;
    const contended = new Promise<void>((resolve) => { markContention = resolve; });
    const markIfTarget = (target: unknown, error: unknown): void => {
      if (target === lockPath && (error as { code?: string }).code === 'EEXIST') markContention?.();
    };
    fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
      try { return realOpenSync(...args); } catch (error) { markIfTarget(args[0], error); throw error; }
    }) as typeof fs.openSync;
    fsp.open = (async (...args: Parameters<typeof fsp.open>) => {
      try { return await realOpen(...args); } catch (error) { markIfTarget(args[0], error); throw error; }
    }) as typeof fsp.open;
    syncBuiltinESMExports();
    let pending: Promise<void> | undefined;
    try {
      pending = store.write(nextStoreState(snapshot, { ...snapshot, credentialVersions: { OPENAI_API_KEY: 2 } }));
      void pending.catch(() => {});
      await Promise.race([contended, pending.then(() => { throw new Error('published before lock contention'); })]);
      const progress = await Promise.race([
        pending.then(() => 'published', () => 'refused'),
        new Promise<'sentinel'>((resolve) => setImmediate(() => resolve('sentinel'))),
      ]);
      assert.equal(progress, 'sentinel', 'lock acquisition blocked the event loop after its observed EEXIST');
      // This test owns the held sentinel, so releasing it models the other
      // writer finishing; production code never breaks a foreign lock.
      await rm(lockPath);
      await pending;
    } finally {
      fs.openSync = realOpenSync;
      fsp.open = realOpen;
      syncBuiltinESMExports();
      await rm(lockPath, { force: true });
      await pending?.catch(() => {});
    }
    assert.equal((await store.read())?.credentialVersions?.OPENAI_API_KEY, 2);
  });

});

describe('config store: the monotonic credential-version floor on every write', () => {
  // `write` replaces the WHOLE file, so any writer holding a stale snapshot —
  // guarded or not — would revert a credential set that landed after the
  // snapshot was read, restoring the superseded envelope under the lower
  // version its AAD matches. The floor is the store's own precondition against
  // that: it runs on every write, with no opt-in for the caller to forget.
  it('refuses an unguarded write that would move a recorded version backwards', async () => {
    const path = join(dir, 'floor-regress', 'config.json');
    const store = createTestFileStore(path, ENV);
    await store.write({ ...STATE, credentialVersions: { OPENAI_API_KEY: 3 } });

    await assert.rejects(
      async () => store.write(nextStoreState((await store.read())!, { ...STATE, credentialVersions: { OPENAI_API_KEY: 2 } })),
      /regress the credential version of "OPENAI_API_KEY" \(version 3 → 2\)/
    );
    assert.equal((await store.read())?.credentialVersions?.['OPENAI_API_KEY'], 3, 'the refused write reached disk');

    // The lock must not survive the refusal, or every later write would block
    // on a sentinel nothing is holding.
    await assert.rejects(() => stat(`${path}.lock`), (err: unknown) => (err as { code?: string }).code === 'ENOENT');
  });


  it('admits equal and advancing versions, and any write over a store with no recorded versions', async () => {
    const path = join(dir, 'floor-pass', 'config.json');
    const store = createTestFileStore(path, ENV);
    // No file yet, then no recorded versions yet: nothing to regress.
    await store.write(STATE);
    await store.write(nextStoreState((await store.read())!, { ...STATE, credentialVersions: { OPENAI_API_KEY: 2 } }));
    // Equal (an unrelated mutation carrying the column through) and advancing
    // (a newer credential set) both publish.
    await store.write(nextStoreState((await store.read())!, { ...STATE, credentialVersions: { OPENAI_API_KEY: 2 } }));
    await store.write(nextStoreState((await store.read())!, { ...STATE, credentialVersions: { OPENAI_API_KEY: 5, ANTHROPIC_API_KEY: 1 } }));
    assert.deepEqual((await store.read())?.credentialVersions, { OPENAI_API_KEY: 5, ANTHROPIC_API_KEY: 1 });
  });
});
