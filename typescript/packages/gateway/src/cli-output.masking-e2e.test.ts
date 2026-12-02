// End-to-end masking proof for startup output.
//
// `cli-output.test.ts` unit-tests the two formatters in isolation — it proves
// `formatStandaloneBanner` takes no secret parameter and that the bootstrap
// notice reveals a key exactly once. What it cannot prove is that the SHIPPED
// startup path prints only those strings. That is this file's job: boot the real
// CLI as a child process against a store whose master key, provider key value
// and virtual key are all sentinels, capture actual stdout/stderr, and assert
// none of the three is echoed — on the first boot and on every one after it.
//
// "Recurring" is the operative word. Revealing a generated master key once, at
// first-run bootstrap, is intended (`formatBootstrapMasterKeyNotice`). Revealing
// it on every subsequent start is the regression these tests exist to catch, so
// the restart case below asserts the absence of BOTH the key and the
// shown-once notice.

import { computeMasterKeyVerifier } from './auth/master-key.js';
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { assertBuiltCliIsCurrent } from './built-cli.fixtures.js';
import { COMPILED_CONFIG_SCHEMA_VERSION } from './compiled/config-file.js';
import { ROOT_ENV } from './test-env.fixtures.js';
import { MASTER_KEY, PROVIDER_SECRET, SENTINELS, VIRTUAL_KEY_ENTRY, assertNoSentinels, combined, runGatewayUntilBanner, scratchRoot, seedStore } from './cli-output.masking-e2e.fixtures.js';

assertBuiltCliIsCurrent();
const root = scratchRoot();

describe('startup output masking, end-to-end', () => {
  it('store-mode boot prints the banner and none of the configured secrets', async () => {
    const home = join(root(), 'store-mode');
    await seedStore(home);

    const run = await runGatewayUntilBanner(home);

    // Non-vacuous: we really booted and really captured the startup surface.
    assert.match(run.stdout, /tokedex-gateway listening on http:\/\/127\.0\.0\.1:\d+/);
    assert.match(run.stdout, /master key: configured \(not displayed\)/);
    assertNoSentinels(combined(run), 'store-mode startup output');
  });

  it('restarting against an existing store never re-reveals the master key', async () => {
    const home = join(root(), 'restart');
    await seedStore(home);

    const first = await runGatewayUntilBanner(home);
    const second = await runGatewayUntilBanner(home);

    for (const [index, run] of [first, second].entries()) {
      const surface = `restart #${index + 1} startup output`;
      assert.match(run.stdout, /listening on/, `${surface} did not reach the banner`);
      assertNoSentinels(combined(run), surface);
      // The one-time bootstrap notice belongs to first-run init only. Seeing it
      // on a boot from an existing store would mean the reveal became recurring.
      assert.doesNotMatch(
        combined(run),
        /shown ONCE and cannot be recovered/,
        `${surface} printed the one-time bootstrap notice on a recurring start`
      );
    }
  });

  it('declarative --config boot masks the same secrets', async () => {
    const home = join(root(), 'declarative');
    await mkdir(home, { recursive: true });
    const configPath = join(home, 'gateway.config.json');
    await writeFile(
      configPath,
      `${JSON.stringify(
        {
          schemaVersion: COMPILED_CONFIG_SCHEMA_VERSION,
          server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER_KEY, ROOT_ENV)},
          virtualKeys: [{ ...VIRTUAL_KEY_ENTRY, allowedModels: ['openai/gpt-5.6-sol'] }],
        },
        null,
        2
      )}\n`
    );

    // Declarative mode resolves the provider secret from the environment by env
    // var NAME, so the raw value is in this process's env — the exact shape a
    // leak would exploit.
    const run = await runGatewayUntilBanner(home, ['--config', configPath], { OPENAI_API_KEY: PROVIDER_SECRET });

    assert.match(run.stdout, /tokedex-gateway listening on/);
    assert.match(run.stdout, /declarative config/);
    assertNoSentinels(combined(run), 'declarative-mode startup output');
  });

  it('no sentinel reaches any file the gateway writes, except the 0600 store itself', async () => {
    const home = join(root(), 'artifacts');
    const storePath = await seedStore(home);

    await runGatewayUntilBanner(home);

    // The store is the documented exception — and with sealed provider keys and a master-key verifier the
    // only readable thing left in it is a legacy virtual key. Every artifact a
    // boot creates — the control-event
    // journal, its manifest, the fingerprint key, the observability sqlite —
    // must be sentinel-free.
    const files: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      // A directory can vanish between the walk and the read as the terminated
      // child checkpoints and closes sqlite (its `-wal`/`-shm` sidecars are the
      // usual culprits). The readFile below already guards ENOENT; readdir did
      // not, which is QA's diagnosis for the one-time flake nobody could
      // reproduce. A directory that no longer exists cannot be leaking.
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw err;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.isFile()) files.push(full);
      }
    };
    await walk(home);

    const scanned = files.filter((f) => f !== storePath);
    assert.ok(scanned.length > 0, 'expected the boot to create artifacts beside the store');
    let read = 0;
    for (const file of scanned) {
      // Read as latin1 so binary artifacts (sqlite) are still substring-scannable.
      // sqlite's `-wal`/`-shm` sidecars can disappear between the walk and the
      // read as the terminated child checkpoints and closes; a vanished file is
      // not a leak, so skip it rather than failing on the race.
      let text: string;
      try {
        text = await readFile(file, 'latin1');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw err;
      }
      read += 1;
      assertNoSentinels(text, `artifact ${file.slice(home.length)}`);
    }
    assert.ok(read > 0, 'every artifact vanished before it could be scanned — the scan proved nothing');

    // Guard the guard: the store really does hold the secrets, so a scan that
    // found nothing anywhere would be caught as broken rather than read as a pass.
    //
    // Sealed custody SPLIT THIS ASSERTION IN TWO, and the split is the finding.
    // It used to require ALL THREE sentinels to be present in the store — which
    // was true, and was the defect: the provider key sat in `~/.tokedex/
    // config.json` in the clear while the boot banner advertised a KEK file.
    // The provider key is now an envelope, so demanding its plaintext
    // would be demanding the leak back.
    // THE STORE HOLDS NO SENTINEL EITHER, now virtual keys are verifier-only. This loop used to
    // REQUIRE each one to be present — the store was the documented exception,
    // and the requirement was what stopped a scan that found nothing anywhere
    // from reading as a pass. Sealed provider keys, the master-key verifier and verifier-only virtual keys removed the three exceptions one
    // at a time; with none left, the honest assertion is the inverse, and the
    // vacuous-pass guard moves to the presence pairs below.
    const store = await readFile(storePath, 'utf8');
    for (const [label, value] of SENTINELS) {
      assert.equal(store.includes(value), false, `the ${label} is still at rest in the store`);
    }

    // PRESENCE, so "absent" cannot be satisfied by a store that never received
    // the credentials: each one is there as the thing that replaced it.
    const parsed = JSON.parse(store) as {
      config: { server: { masterKeyVerifier?: string } };
      sealedKeys?: Record<string, { ciphertext?: string; kekId?: string }>;
    };
    assert.ok(
      (parsed.config.server.masterKeyVerifier ?? '').startsWith('hmac1:'),
      'the store holds neither the master key nor its verifier — the seeding stopped working'
    );
    // …and the provider key as an envelope.
    const sealed = Object.values(parsed.sealedKeys ?? {});
    assert.equal(sealed.length > 0, true, 'the store holds neither the provider key nor an envelope — the seeding stopped working');
    assert.ok((sealed[0]?.ciphertext ?? '').length > 0, 'the sealed row has no ciphertext');
    assert.ok((sealed[0]?.kekId ?? '').length > 0, 'the sealed row names no KEK');
  });
});
