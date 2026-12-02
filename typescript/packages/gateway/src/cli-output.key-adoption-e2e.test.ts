// End-to-end masking proof for a startup that adopts a new master key from
// TOKEDEX_MASTER_KEY: neither key reaches the output, and the saved quick-start
// key follows the adoption. The other startup surfaces are in
// cli-output.masking-e2e.test.ts.

import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createFileDocumentPairStore } from './config/file-document-pair.js';
import { createSplitConfigStore } from './config/split-store.js';
import { assertBuiltCliIsCurrent } from './built-cli.fixtures.js';
import { createInstalledCompiledGatewayAuthority } from './compiled/installed-authority.js';
import { ROOT_ENV } from './test-env.fixtures.js';
import { prepareGatewayMasterKey } from './control-plane/master-key-initialization.js';
import { combined, runGatewayUntilBanner, scratchRoot, seedStore } from './cli-output.masking-e2e.fixtures.js';

assertBuiltCliIsCurrent();
const root = scratchRoot();

describe('startup output masking, end-to-end', () => {
  for (const savedKey of [true, false]) {
    it(`ordinary startup adopting a key ${savedKey ? 'updates the saved quick-start key' : 'keeps legacy verifier-only custody'}`, async () => {
      const home = join(root(), savedKey ? 'adopt-saved' : 'adopt-legacy');
      const oldKey = 'old-master-key-sentinel-long-enough-for-startup';
      const newKey = 'new-master-key-sentinel-long-enough-for-startup';
      const storePath = await seedStore(home, { masterKey: oldKey, withProviderKey: false });
      const keyPath = join(home, '.tokedex', 'master-key');
      if (savedKey) await writeFile(keyPath, oldKey, { mode: 0o600 });

      const unrelatedState = join(home, 'unrelated-state');
      await mkdir(unrelatedState);
      await writeFile(join(unrelatedState, 'master-key'), oldKey, { mode: 0o600 });
      const run = await runGatewayUntilBanner(home, [], { TOKEDEX_MASTER_KEY: newKey, TOKEDEX_STATE_DIR: unrelatedState });
      assert.match(run.stdout, /TOKEDEX_MASTER_KEY changed, so it is now the master key/);
      assert.ok(!combined(run).includes(oldKey));
      assert.ok(!combined(run).includes(newKey));
      assert.equal(await readFile(join(unrelatedState, 'master-key'), 'utf8'), oldKey);
      if (savedKey) {
        assert.equal(await readFile(keyPath, 'utf8'), newKey);
        const installed = createInstalledCompiledGatewayAuthority();
        const store = createSplitConfigStore(createFileDocumentPairStore(storePath), ROOT_ENV, installed);
        const state = await store.read();
        assert.ok(state !== undefined);
        const restarted = prepareGatewayMasterKey({
          env: ROOT_ENV,
          stateDirectory: join(home, '.tokedex'),
          existingStore: { location: storePath, masterKeyVerifier: state.config.server.masterKeyVerifier },
        });
        assert.equal(restarted.masterKey, newKey);
        // Retry a committed adoption whose saved-file update did not complete.
        await writeFile(keyPath, oldKey, { mode: 0o600 });
        const retried = await runGatewayUntilBanner(home, [], { TOKEDEX_MASTER_KEY: newKey });
        assert.doesNotMatch(retried.stdout, /TOKEDEX_MASTER_KEY changed/);
        assert.equal(await readFile(keyPath, 'utf8'), newKey);
      } else {
        await assert.rejects(readFile(keyPath), { code: 'ENOENT' });
      }
    });
  }
});
