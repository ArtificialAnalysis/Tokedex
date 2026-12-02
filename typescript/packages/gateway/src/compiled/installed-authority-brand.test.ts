import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { VERIFIER_ROOT_FILE } from '../auth/verifier-root.js';
import { dispatchVerb } from '../control-plane/cli-verbs.js';
import { runMasterKeyRotateOrchestration } from '../control-plane/master-key-rotate-orchestration.js';
import { createBackendsFromEnv, type Backends } from '../runtime/backends.js';
import { testEnv } from '../test-env.fixtures.js';
import { runAdminCommand, runCatalogueCommand } from './admin-command.js';
import { COMPILED_CONFIG_SCHEMA_VERSION, narrowCompiledConfigFile } from './config-file.js';
import { startCompiledConfigServer } from './config-server.js';
import type { InstalledCompiledGatewayAuthority } from './installed-authority.js';
import { defaultTestAuthority } from './installed-authority.fixtures.js';

const REFUSED = /the installed authority was not built by createInstalledCompiledGatewayAuthority/;
const ENV = testEnv({ TOKEDEX_OBSERVABILITY: '0' });

/** A plain object shaped like the test authority, with a registry no trusted factory built. */
function forged(): InstalledCompiledGatewayAuthority {
  const real = defaultTestAuthority();
  const authority = { ...real.authority, composition: { ...real.authority.composition, adapters: { get: () => undefined } } };
  return {
    authoring: real.authoring,
    authority,
    initialAdminConfiguration: real.initialAdminConfiguration,
    admit: () => authority,
    resolve: () => authority,
    validate: () => undefined,
  } as unknown as InstalledCompiledGatewayAuthority;
}

/** Each entry point that takes an installed authority from its caller, called with one. */
const ENTRY_POINTS: Record<string, (installed: InstalledCompiledGatewayAuthority) => Promise<unknown>> = {
  'runCatalogueCommand installedOverride': (installed) => runCatalogueCommand([], ENV, undefined, installed),
  'runAdminCommand installedOverride': (installed) => runAdminCommand([], { configStore: {} } as unknown as Backends, ENV, installed),
  'BackendsOptions.installed': async (installed) => {
    const dir = await mkdtemp(join(tmpdir(), 'aa-installed-brand-'));
    try {
      const backends = await createBackendsFromEnv(ENV, { installed, storePath: join(dir, 'config.json'), warn: () => {} });
      await backends.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  'MasterKeyRotateOrchestration.installed': (installed) => runMasterKeyRotateOrchestration({
    store: { read: async () => undefined, location: 'unused' } as never,
    env: ENV,
    installed,
    openCoordinator: () => { throw new Error('unreached'); },
    rotate: () => { throw new Error('unreached'); },
    report: () => undefined,
  } as never),
  'CompiledConfigServerOptions.installed': async (installed) => {
    const file = narrowCompiledConfigFile({
      schemaVersion: COMPILED_CONFIG_SCHEMA_VERSION,
      server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('synthetic-master', ENV) },
    }, 'gateway.yaml');
    const server = await startCompiledConfigServer(file, { installed, baseEnv: ENV, warn: () => {} });
    await server.close();
  },
  'dispatchVerb installed': (installed) => dispatchVerb(undefined, ['keys', 'list'], installed, ENV),
};

describe('an installed authority must come from this package', () => {
  for (const [name, call] of Object.entries(ENTRY_POINTS)) {
    it(`${name} refuses a forged authority`, async () => {
      await assert.rejects(call(forged()), REFUSED);
    });

    it(`${name} accepts a built authority`, async () => {
      await call(defaultTestAuthority()).catch((error: unknown) => {
        assert.doesNotMatch(String((error as Error)?.message ?? error), REFUSED);
      });
    });
  }

  it('the config server refuses a forged authority before it touches the verifier root', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aa-installed-brand-root-'));
    try {
      const root = join(dir, VERIFIER_ROOT_FILE);
      // Not a valid root: reading it first would fail on the root, not on the brand.
      await writeFile(root, 'not a verifier root');
      await chmod(dir, 0o755);
      await chmod(root, 0o644);
      const modes = async () => [(await stat(dir)).mode & 0o777, (await stat(root)).mode & 0o777];
      const file = narrowCompiledConfigFile({
        schemaVersion: COMPILED_CONFIG_SCHEMA_VERSION,
        server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('synthetic-master', ENV) },
      }, 'gateway.yaml');
      await assert.rejects(
        startCompiledConfigServer(file, { installed: forged(), baseEnv: { ...ENV, TOKEDEX_VERIFIER_ROOT: '', TOKEDEX_VERIFIER_ROOT_DIR: dir }, warn: () => {} }),
        REFUSED,
      );
      assert.deepEqual(await modes(), [0o755, 0o644]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
