// `tokedex-gateway master-key rotate`, run as the verb's operation in process
// against a throwaway store: that the ORDER holds (refusals before any key is
// resolved) and that a successful rotate changes EXACTLY ONE FIELD of the store
// on disk, leaving every sealed provider credential byte-identical. The verb's
// process tests (admin-cli/run.test.ts) drive it through the binary, including
// terminals, JSON refusal and a running gateway; binary-commands.test.ts covers
// the binary's handling of commands it does and does not have.
//
// Every case runs against a throwaway `HOME`. The verifier root is pinned for
// the same reason `test-setup.fixtures.ts` pins it in-process: unpinned it is
// load-or-CREATE against the operator's real
// `~/.tokedex/auth/verifier-root.key`.
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { verifyMasterKey } from '../auth/master-key.js';
import { MASTER_KEY_ENV } from './master-key-provisioning.js';
import { MASTER_KEY_FILE, prepareGatewayMasterKey } from './master-key-initialization.js';
import { adminOperations } from '../admin-cli/operations.js';
import { OLD_KEY, NEW_KEY, ENV, runIsolatedCli, eventRecords, combinedOutput, withSeededHome, rotate, refusal } from './master-key-rotate-cli.fixtures.js';
import { assertBuiltCliIsCurrent } from '../built-cli.fixtures.js';

assertBuiltCliIsCurrent();

describe('master-key rotate operation (compiled store)', () => {
  it('updates a quick-start saved key in a custom state directory for the next startup', async () => {
    await withSeededHome(async (_home, storePath) => {
      const stateDirectory = dirname(storePath);
      const location = join(stateDirectory, MASTER_KEY_FILE);
      await writeFile(location, OLD_KEY, { mode: 0o600 });
      const result = await adminOperations['master-key.rotate']!({}, {
        env: { ...ENV, TOKEDEX_STATE_DIR: stateDirectory, [MASTER_KEY_ENV]: NEW_KEY, TOKEDEX_OBSERVABILITY: 'off' },
        warn: () => undefined,
      });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(await readFile(location, 'utf8'), NEW_KEY);
      const after = JSON.parse(await readFile(storePath, 'utf8')) as { config: { server: { masterKeyVerifier: string } } };
      const restarted = prepareGatewayMasterKey({
        env: ENV,
        stateDirectory,
        existingStore: { location: storePath, masterKeyVerifier: after.config.server.masterKeyVerifier },
      });
      assert.equal(restarted.masterKey, NEW_KEY);
      assert.equal(restarted.source, 'saved');
    });
  });

  it('with TOKEDEX_MASTER_KEY_SAVE=off, rotates without saving the new key over a leftover saved key', async () => {
    await withSeededHome(async (_home, storePath) => {
      const stateDirectory = dirname(storePath);
      const location = join(stateDirectory, MASTER_KEY_FILE);
      await writeFile(location, OLD_KEY, { mode: 0o600 });
      const result = await adminOperations['master-key.rotate']!({}, {
        env: { ...ENV, TOKEDEX_STATE_DIR: stateDirectory, [MASTER_KEY_ENV]: NEW_KEY, TOKEDEX_MASTER_KEY_SAVE: 'off', TOKEDEX_OBSERVABILITY: 'off' },
        warn: () => undefined,
      });
      assert.equal(result.ok, true, JSON.stringify(result));
      const after = JSON.parse(await readFile(storePath, 'utf8')) as { config: { server: { masterKeyVerifier: string } } };
      assert.equal(verifyMasterKey(NEW_KEY, after.config.server.masterKeyVerifier, ENV), true);
      assert.equal(await readFile(location, 'utf8'), OLD_KEY);
    });
  });

  it('with TOKEDEX_MASTER_KEY_SAVE=off and no key, the binary shows the whole rotate refusal', async () => {
    await withSeededHome(async (home, storePath) => {
      const before = await readFile(storePath, 'utf8');
      const result = await runIsolatedCli(home, ['master-key', 'rotate'], { TOKEDEX_MASTER_KEY_SAVE: 'off' });
      assert.notEqual(result.code, 0, combinedOutput(result));
      assert.ok(combinedOutput(result).includes('TOKEDEX_MASTER_KEY_SAVE is off, so `master-key rotate` requires TOKEDEX_MASTER_KEY, because the gateway ' +
        'neither generates nor shows a master key it does not save. Nothing was changed'), combinedOutput(result));
      assert.equal(await readFile(storePath, 'utf8'), before);
    });
  });

  it('preserves a quick-start saved key when rotation is refused', async () => {
    await withSeededHome(async (home, storePath) => {
      const location = join(dirname(storePath), MASTER_KEY_FILE);
      await writeFile(location, OLD_KEY, { mode: 0o600 });
      const before = await readFile(storePath, 'utf8');
      await assert.rejects(rotate(home, { [MASTER_KEY_ENV]: OLD_KEY }), /CURRENT master key/u);
      assert.equal(await readFile(location, 'utf8'), OLD_KEY);
      assert.equal(await readFile(storePath, 'utf8'), before);
    });
  });

  it('non-interactive WITHOUT the env var: refuses with rotate guidance and writes nothing', async () => {
    await withSeededHome(async (home, storePath) => {
      const before = await readFile(storePath, 'utf8');
      await assert.rejects(rotate(home), (error: unknown) => {
        const { kind, message } = refusal(error);
        assert.equal(kind, 'Configuration');
        assert.match(message, /master-key rotate/);
        assert.match(message, new RegExp(MASTER_KEY_ENV));
        // The install is intact — the copy that separates a rotate refusal from
        // a first-run refusal.
        assert.match(message, /[Nn]othing was changed/);
        return true;
      });
      assert.equal(await readFile(storePath, 'utf8'), before, 'the store was rewritten by a refused rotate');
    });
  });

  it('non-interactive WITH the env var: never reports the key, and updates the verifier on disk', async () => {
    await withSeededHome(async (home, storePath) => {
      const result = await rotate(home, { [MASTER_KEY_ENV]: NEW_KEY });
      // A supplied key is never echoed: a key in a container log is a
      // disclosure that buys nothing.
      assert.ok(!JSON.stringify(result).includes(NEW_KEY), 'the new master key reached the result');
      assert.deepEqual(result['rotation'], { rotated: true, displayed: false, restartRequired: true });
      assert.match(String(result['message']), /taken from the environment and was not displayed/);
      // The CLI masks result text whole, and reads a variable name as credential-shaped.
      assert.doesNotMatch(JSON.stringify(result), /TOKEDEX_/);
      assert.match(String(result['message']), /Master key rotated/);
      // The restart-honesty line: a running gateway keeps its boot-time verifier.
      assert.match(String(result['message']), /restart it/);

      const after = JSON.parse(await readFile(storePath, 'utf8')) as {
        config: { server: { masterKeyVerifier: string } };
      };
      assert.equal(verifyMasterKey(NEW_KEY, after.config.server.masterKeyVerifier, ENV), true, 'the new key must authenticate');
      assert.equal(verifyMasterKey(OLD_KEY, after.config.server.masterKeyVerifier, ENV), false, 'the old key must not');
      const journal = await eventRecords(home);
      assert.ok(journal.some((event) => JSON.stringify(event).includes('"source":"control_cli"') && JSON.stringify(event).includes('master_key.rotate')),
        'the rotate was not journalled as control_cli');
      await assert.rejects(readFile(join(dirname(storePath), MASTER_KEY_FILE)), { code: 'ENOENT' });
    });
  });

  it('changes EXACTLY ONE FIELD on disk — sealed provider entries are byte-identical', async () => {
    await withSeededHome(async (home, storePath) => {
      const before = JSON.parse(await readFile(storePath, 'utf8')) as Record<string, any>;
      await rotate(home, { [MASTER_KEY_ENV]: NEW_KEY });
      const after = JSON.parse(await readFile(storePath, 'utf8')) as Record<string, any>;

      // The sealed envelope compared as its own serialized bytes: a re-seal
      // would change the ciphertext, a re-version would change the AAD, and a
      // different custody would change the kekId. None may happen.
      assert.equal(JSON.stringify(after['sealedKeys']), JSON.stringify(before['sealedKeys']), 'a sealed provider entry moved');
      assert.equal(JSON.stringify(after['credentialVersions']), JSON.stringify(before['credentialVersions']));

      // Everything else, with the one field that IS meant to move removed from
      // both sides.
      delete before['config'].server.masterKeyVerifier;
      delete after['config'].server.masterKeyVerifier;
      assert.equal(after['storeGeneration'], (before['storeGeneration'] ?? 0) + 1);
      assert.notEqual(after['storePublicationId'], before['storePublicationId']);
      delete before['storeGeneration'];
      delete before['storePublicationId'];
      delete after['storeGeneration'];
      delete after['storePublicationId'];
      assert.deepStrictEqual(after, before, 'a rotate changed something other than the master-key verifier');
    });
  });

  // ALSO THE GUARD ON THE TWO-READ SHAPE. The orchestration reads the store
  // once for existence BEFORE opening the coordinator, and again — the read
  // everything actually uses — after ownership is acquired. The obvious
  // "simplification" is to drop the first read and let the post-ownership one
  // answer both questions; `readdir(home)` is what fails when someone does,
  // because by then the coordinator has created `events/` beside a config file
  // that does not exist. A virgin machine must be left exactly as it was found.
  it('rotate before there is anything to rotate: refuses and leaves the empty install empty', async () => {
    const home = await mkdtemp(join(tmpdir(), 'aa-gw-rotate-empty-'));
    try {
      await assert.rejects(rotate(home, { [MASTER_KEY_ENV]: NEW_KEY }), (error: unknown) => {
        const { kind, message } = refusal(error);
        assert.equal(kind, 'Configuration');
        assert.match(message, /no config store found/);
        // Actionable: names the command that CREATES a master key, since rotate
        // only ever replaces one.
        assert.match(message, /npx @tokedex\/gateway/);
        return true;
      });
      assert.deepEqual(await readdir(home), [], 'a refused rotate created state in an empty install');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  // ── THE REST OF THE PREFLIGHT ───────────────────────────────────────────────
  //
  // A writer conflict (a running gateway; the CLI process tests cover it) was
  // never the only way `commitOfflineMutation` can refuse, and every other way
  // had the same shape of consequence: the mutation dies AFTER the reveal, so
  // the operator has already been shown a key they can never be shown again.
  //
  // Both arms below are asserted the same way, and the sharpest evidence is the
  // missing-env case: with no `TOKEDEX_MASTER_KEY` and no terminal a rotate
  // would normally die in `resolveBootstrapMasterKey`, so a refusal naming the
  // JOURNAL is only reachable if the preflight ran before any key was resolved.
  //
  // THE COPY IS PINNED VERBATIM. TypeScript is conformance canon for this repo
  // and the Python and Rust CLIs mirror these two strings byte-for-byte, so a
  // reworded refusal here is a three-language divergence, not a typo.
  const DEGRADED_REFUSAL =
    'the audit journal for this store is degraded, and a master-key rotate is never unaudited — repair ' +
    'or move aside the events/ journal next to the config store, then retry. Nothing was changed: the ' +
    'current master key remains in force.';
  const AUDIT_OFF_REFUSAL =
    'control-plane audit is off (journal mode: off), and a master-key rotate is never unaudited — unset ' +
    'TOKEDEX_CONTROL_JOURNAL_MODE to restore the journal, or set ' +
    'TOKEDEX_CONTROL_ALLOW_UNAUDITED_MUTATIONS=true to rotate under the break-glass override. Nothing ' +
    'was changed: the current master key remains in force.';

  /** A refusal that names the preflight, not provisioning, and carries no key. */
  function preflightRefusal(pinned: string) {
    return (error: unknown): boolean => {
      const { kind, message } = refusal(error);
      assert.equal(kind, 'ServiceUnavailable');
      assert.ok(message.includes(pinned), `the pinned copy drifted\n${message}`);
      // The preflight ran BEFORE provisioning — otherwise the no-env arm would
      // have died on the missing variable instead.
      assert.doesNotMatch(message, /Non-interactive `master-key rotate` requires/);
      assert.ok(!message.includes(NEW_KEY), 'a refusal carried the replacement key');
      return true;
    };
  }

  /**
   * A journal that is degraded at open: an unparseable line with a good line
   * AFTER it, which is interior corruption rather than the truncated tail a
   * crash leaves (that one is recovered, not reported).
   */
  async function degradeJournal(home: string): Promise<void> {
    const events = join(home, '.tokedex', 'events');
    await mkdir(events, { recursive: true });
    await writeFile(join(events, 'control-active.jsonl'), '{not json\n{"sequence":1}\n');
  }

  it('refuses on a DEGRADED journal — before any key is resolved or shown', async () => {
    await withSeededHome(async (home, storePath) => {
      await degradeJournal(home);
      const before = await readFile(storePath, 'utf8');
      for (const extraEnv of [{}, { [MASTER_KEY_ENV]: NEW_KEY }]) {
        await assert.rejects(rotate(home, extraEnv), preflightRefusal(DEGRADED_REFUSAL));
        assert.equal(await readFile(storePath, 'utf8'), before, 'a refused rotate rewrote the store');
      }
    });
  });

  it('refuses when audit is OFF and no break-glass override is set — before any key is resolved or shown', async () => {
    await withSeededHome(async (home, storePath) => {
      const before = await readFile(storePath, 'utf8');
      for (const extraEnv of [{}, { [MASTER_KEY_ENV]: NEW_KEY }]) {
        await assert.rejects(rotate(home, { ...extraEnv, TOKEDEX_CONTROL_JOURNAL_MODE: 'off' }), (error: unknown) => {
          preflightRefusal(AUDIT_OFF_REFUSAL)(error);
          // The coordinator's own late refusal is what this replaces — it must
          // not be what the operator sees, because it arrives after the reveal.
          assert.doesNotMatch(refusal(error).message, /The versioned control API is read-only/);
          return true;
        });
        assert.equal(await readFile(storePath, 'utf8'), before, 'a refused rotate rewrote the store');
      }
      // `off` opens no journal at all, so a refused rotate leaves no trace.
      assert.deepEqual(await eventRecords(home), []);
    });
  });

  // THE OTHER HALF OF THE OFF-MODE POLICY, and the reason the arm above tests
  // `mutationReady` rather than the mode: break-glass is a supported, documented
  // posture and must still be able to rotate.
  it('still rotates in off mode UNDER the break-glass override', async () => {
    await withSeededHome(async (home, storePath) => {
      const result = await rotate(home, {
        [MASTER_KEY_ENV]: NEW_KEY,
        TOKEDEX_CONTROL_JOURNAL_MODE: 'off',
        TOKEDEX_CONTROL_ALLOW_UNAUDITED_MUTATIONS: 'true',
      });
      assert.match(String(result['message']), /Master key rotated/);
      const after = JSON.parse(await readFile(storePath, 'utf8')) as { config: { server: { masterKeyVerifier: string } } };
      assert.equal(verifyMasterKey(NEW_KEY, after.config.server.masterKeyVerifier, ENV), true, 'the new key must authenticate');
      assert.equal(verifyMasterKey(OLD_KEY, after.config.server.masterKeyVerifier, ENV), false, 'the old key must not');
    });
  });

  // ROTATING TO THE KEY ALREADY IN FORCE. This is the invocation of a
  // compromise response: the operator exports the key they are trying to revoke
  // and re-runs. The journal assertion is EVENT-LEVEL, not directory-level: the
  // coordinator opens before the prompt, so `events/manifest.json` legitimately
  // exists. Only the record log must be empty.
  it('refuses the key ALREADY IN FORCE, writes nothing and journals nothing', async () => {
    await withSeededHome(async (home, storePath) => {
      const before = await readFile(storePath, 'utf8');
      await assert.rejects(rotate(home, { [MASTER_KEY_ENV]: OLD_KEY }), (error: unknown) => {
        const { kind, message } = refusal(error);
        assert.equal(kind, 'Configuration');
        assert.match(message, new RegExp(`${MASTER_KEY_ENV} holds the CURRENT master key`));
        assert.match(message, /[Nn]othing was changed/);
        assert.match(message, /openssl rand -hex 32/);
        assert.doesNotMatch(message, /Master key rotated/);
        // The live key is never echoed.
        assert.ok(!message.includes(OLD_KEY), 'the live master key reached the refusal');
        return true;
      });
      assert.equal(await readFile(storePath, 'utf8'), before, 'a refused rotate rewrote the store');
      assert.deepEqual(await eventRecords(home), [], 'a refused rotate journalled an event');
    });
  });

  // A bearer is routed by its `tokedex_<type>_` prefix before any verifier runs, so
  // a master key spelled like an access token would never be checked. Both the
  // rotate and store mode refuse one before anything is opened or written.
  it('refuses a supplied master key spelled like an access token before any state exists', async () => {
    const accessShaped = `tokedex_ik_${'0'.repeat(26)}_SENTINEL`;
    const virginHome = await mkdtemp(join(tmpdir(), 'aa-gw-access-shaped-master-'));
    try {
      await assert.rejects(rotate(virginHome, { [MASTER_KEY_ENV]: accessShaped }), (error: unknown) => {
        assert.match(refusal(error).message, /must not start with/);
        assert.ok(!refusal(error).message.includes(accessShaped), 'the refusal echoed the key');
        return true;
      });
      assert.deepEqual(await readdir(virginHome), [], 'the rotate created state before refusing');
      const result = await runIsolatedCli(virginHome, [], { [MASTER_KEY_ENV]: accessShaped });
      assert.equal(result.code, 1, `store mode accepted it\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
      assert.match(result.stderr, /must not start with/);
      assert.ok(!combinedOutput(result).includes(accessShaped), 'the refusal echoed the key');
      assert.deepEqual(await readdir(virginHome), [], 'store mode created state before refusing');
    } finally {
      await rm(virginHome, { recursive: true, force: true });
    }
  });
});
