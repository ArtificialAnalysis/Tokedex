// The gateway binary's handling of commands it does and does not have, driving
// `tokedex-gateway` as a real process: a command it does not have is refused
// before any mode starts, and a verb's secret-bearing or invalid argv is
// refused without being echoed. master-key-rotate-cli.test.ts covers the
// rotate operation itself.
//
// Every case runs against a throwaway `HOME`. The verifier root is pinned for
// the same reason `test-setup.fixtures.ts` pins it in-process: unpinned it is
// load-or-CREATE against the operator's real
// `~/.tokedex/auth/verifier-root.key`.
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { MASTER_KEY_VERIFIER_GUIDANCE } from '../config/parse.js';
import { createInstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import { MASTER_KEY_ENV } from './master-key-provisioning.js';
import { NEW_KEY, runCli, combinedOutput, withSeededHome } from './master-key-rotate-cli.fixtures.js';
import { assertBuiltCliIsCurrent } from '../built-cli.fixtures.js';

assertBuiltCliIsCurrent();

// THE GUARD THIS SUITE EXISTS FOR. Before it, any unrecognised first positional
// fell through to store mode and BOOTED A SERVER: an operator running a one-shot
// command gets a listening port, and on a box that already has one, an
// EADDRINUSE naming neither the typo nor the server. A command that is not a
// command must fast-exit.
describe('shipped gateway binary: a command never falls through to the server', () => {
  it('exits 1 naming the typo and the known commands, and does not start a server', async () => {
    await withSeededHome(async (home) => {
      const result = await runCli(home, ['mastr-key', 'rotate']);

      assert.equal(result.code, 1, `expected a non-zero exit\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
      assert.match(result.stderr, /unknown command "mastr-key"/);
      assert.match(result.stderr, /Known commands: migrate, master-key, catalogue, keys, admin/);
      assert.ok(result.stderr.includes('`tokedex-gateway --help`'), 'the error must point to the help');
      // The regression in one assertion: a fallen-through invocation prints the
      // standalone banner on its way to listening.
      assert.ok(!result.stdout.includes('listening on'), 'an unknown command booted the server');
    });
  });

  // A credential never travels in argv: a verb refuses a secret-bearing flag,
  // a positional or a credential-shaped id as a usage error before it opens
  // anything, and never echoes it.
  it('refuses secret-bearing or invalid verb argv as a usage error, without echoing it or touching state', async () => {
    const SECRET = ['VERB', 'ARGV', 'SENTINEL', randomBytes(4).toString('hex')].join('-');
    await withSeededHome(async (home, storePath) => {
      const before = await readFile(storePath, 'utf8');
      const listing = async () => (await readdir(join(home, '.tokedex'))).sort();
      const files = await listing();
      for (const argv of [
        ['keys', 'set', '--name', 'EXAMPLE_API_KEY', '--value', SECRET], ['keys', 'set', '--name', 'EXAMPLE_API_KEY', `--value=${SECRET}`],
        ['master-key', 'rotate', '--value', SECRET], ['master-key', 'rotate', SECRET], ['master-key', 'rotate', `--key=${SECRET}`],
        ['model-groups', 'remove', '--id', `tokedex_vk_${SECRET}`], ['catalogue', 'rebuild', '--acknowledge', SECRET, SECRET],
        ['catalogue', SECRET], ['migrate', '--check', '--store', SECRET],
      ]) {
        const result = await runCli(home, argv, { [MASTER_KEY_ENV]: NEW_KEY });
        assert.equal(result.code, 2, `\`${argv[0]}\` was accepted\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
        assert.equal(result.stdout, '', `\`${argv[0]}\` wrote to stdout`);
        assert.equal((JSON.parse(result.stderr) as { error: { code: string } }).error.code, 'USAGE');
        for (const secret of [SECRET, NEW_KEY]) assert.ok(!combinedOutput(result).includes(secret), `\`${argv[0]}\` echoed a secret`);
      }
      assert.equal(await readFile(storePath, 'utf8'), before, 'a refused verb rewrote the store');
      assert.deepEqual(await listing(), files, 'a refused verb created state');
    });
  });

  it('the disclosure refusal still fires first — `--help` does not silence it', async () => {
    const REJECTED = ['REJECTED', 'ARGV', randomBytes(4).toString('hex')].join('-');
    // `--key` after `keys`, in each place it can sit, separate and with `=`.
    const placements = [
      (flag: string[]) => ['keys', ...flag], (flag: string[]) => ['keys', ...flag, 'set'], (flag: string[]) => ['keys', 'set', ...flag],
      (flag: string[]) => ['keys', 'set', ...flag, '--help'], (flag: string[]) => ['keys', 'set', '--help', ...flag],
    ];
    const keysKey = placements.flatMap((at) => [at(['--key', REJECTED]), at([`--key=${REJECTED}`])]);
    const refused = async (home: string, argv: readonly string[]) => {
      const label = argv.map((token) => token.replace(REJECTED, '<value>')).join(' ');
      const result = await runCli(home, argv);
      assert.equal(result.code, 2, `\`${label}\` rode in\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
      assert.equal(result.stdout, '', `\`${label}\` printed help or output`);
      const { error } = JSON.parse(result.stderr) as { error: { code: string; hint: string } };
      assert.equal(error.code, 'USAGE');
      assert.match(error.hint, /shell history/);
      assert.ok(!combinedOutput(result).includes(REJECTED), `\`${label}\` echoed the rejected value`);
    };
    await withSeededHome(async (home, storePath) => {
      const before = await readFile(storePath, 'utf8');
      const files = (await readdir(join(home, '.tokedex'))).sort();
      for (const argv of [
        ['master-key', 'rotate', '--key', REJECTED, '--help'], ['master-key', 'rotate', `--value=${REJECTED}`, '-h'],
        ['master-key', 'rotate', '--help', '--value', REJECTED], ['master-key', 'rotate', '--key', REJECTED],
        ['keys', 'set', '--value', REJECTED, '--help'], ['keys', 'set', '--name', 'EXAMPLE_API_KEY', `--value=${REJECTED}`, '--help'],
        ['keys', 'set', '--name', 'EXAMPLE_API_KEY', '--value', REJECTED],
        ['master-key', '--key', REJECTED, 'rotate'], ['master-key', '--key', REJECTED, '--help'], ['keys', '--value', REJECTED, 'set'],
        ...keysKey,
      ]) await refused(home, argv);
      assert.equal(await readFile(storePath, 'utf8'), before);
      assert.deepEqual((await readdir(join(home, '.tokedex'))).sort(), files, 'a refusal created state');
    });
    const fresh = await mkdtemp(join(tmpdir(), 'aa-gw-argv-'));
    try {
      for (const argv of keysKey) await refused(fresh, argv);
      assert.deepEqual(await readdir(fresh), [], 'a refusal on an absent store created state');
    } finally {
      await rm(fresh, { recursive: true, force: true });
    }
    // Only the exact flags are secret: longer names still get help.
    await withSeededHome(async (home) => {
      for (const argv of [['keys', '--keyfoo', REJECTED, '--help'], ['keys', 'set', '--key-id', REJECTED, '--help'], ['keys', 'set', '--value-file', REJECTED, '--help']]) {
        const result = await runCli(home, argv);
        assert.equal(result.code, 0, result.stderr);
        assert.match(result.stdout, /tokedex-gateway keys/u);
        assert.ok(!combinedOutput(result).includes(REJECTED));
      }
    });
  });

  // THE WORSE HALF OF THE SAME DEFECT. On an existing install a fallen-through
  // typo boots a server; on a FRESH machine `runStoreMode()` starts the INIT
  // WIZARD — so a typo'd `master-key rotate` would begin creating a new install,
  // and non-interactively would fail with a first-run error naming a setup the
  // operator never asked for. A pluralised verb is the realistic typo.
  it('on a FRESH machine a typo starts no wizard and leaves HOME untouched', async () => {
    for (const argv of [['master-keys', 'rotate'], ['rotate']]) {
      const home = await mkdtemp(join(tmpdir(), 'aa-gw-typo-'));
      try {
        const result = await runCli(home, argv, { [MASTER_KEY_ENV]: NEW_KEY });

        assert.equal(result.code, 1, `\`${argv.join(' ')}\` did not exit 1\nstderr:\n${result.stderr}`);
        assert.match(result.stderr, /unknown command/);
        assert.ok(!result.stdout.includes('listening on'), 'a typo booted the server');
        // Not the first-run error, which is what falling through would produce.
        assert.doesNotMatch(result.stderr, /Non-interactive setup requires/);
        assert.deepEqual(await readdir(home), [], `\`${argv.join(' ')}\` wrote state on a fresh machine`);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    }
  });

  // THE OTHER MODE THE SAME DEFECT REACHED. The guard used to sit AFTER the
  // `--config` branch, so `typo --config gateway.yaml` never met it: declarative
  // mode started, the typo was never mentioned, and the operator got a server
  // they did not ask for from a command they got wrong. Booting the wrong mode
  // silently is the defect; which mode it was is a detail.
  it('a typo in front of `--config` is named, not silently answered by declarative mode', async () => {
    await withSeededHome(async (home) => {
      // A config file that WOULD load, so a pass-through is a running server
      // rather than a file error that could be mistaken for the guard firing.
      const configPath = join(home, 'gateway.yaml');
      await writeFile(
        configPath,
        ['schemaVersion: compiled-gateway-config.v2', 'server:', '  port: 0'].join('\n')
      );

      const result = await runCli(home, ['typo', '--config', configPath]);

      assert.equal(result.code, 1, `expected a refusal\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
      assert.match(result.stderr, /unknown command "typo"/);
      assert.ok(!result.stdout.includes('listening on'), 'a typo booted the declarative server');
      assert.ok(!result.stdout.includes('declarative config'), 'a typo entered declarative mode');
    });
  });

  // HELP KEEPS ITS PRECEDENCE, and byte-identically. An operator who mistyped a
  // command and reached for `--help` in the same breath is asking exactly the
  // right question; answering with an error that tells them to run `--help` is
  // the one response that helps least. Comparing the two outputs rather than
  // matching a phrase is what stops the guard growing a second, drifting copy of
  // the help text.
  it('`--help` wins over the guard, and prints exactly what a plain `--help` prints', async () => {
    await withSeededHome(async (home) => {
      const plain = await runCli(home, ['--help']);
      const afterTypo = await runCli(home, ['bogus', '--help']);

      assert.equal(afterTypo.code, 0, `\`bogus --help\` did not exit 0\nstderr:\n${afterTypo.stderr}`);
      assert.equal(afterTypo.stdout, plain.stdout, 'the help text differs when it follows a typo');
      assert.doesNotMatch(afterTypo.stderr, /unknown command/);
    });
  });

  it('leaves the FLAG-LED path unchanged — `--config` is not a command', async () => {
    await withSeededHome(async (home) => {
      const result = await runCli(home, ['--config', join(home, 'nope.yaml')]);

      assert.equal(result.code, 1);
      // Declarative mode was entered and failed on the missing file — NOT
      // rejected as an unknown command.
      assert.doesNotMatch(result.stderr, /unknown command/);
    });
  });

  it('`--help` lists every administration verb and no secret-bearing flag', async () => {
    await withSeededHome(async (home) => {
      const result = await runCli(home, ['--help']);

      assert.equal(result.code, 0);
      for (const verb of ['migrate', 'master-key rotate', 'catalogue rebuild', 'keys set',
        'admin capabilities', 'addresses set', 'model-groups put', 'model-group-strategies explain', 'source-edits order', 'source-edits remove', 'model-group-edits remove']) {
        assert.ok(result.stdout.includes(`tokedex-gateway ${verb}  `), `help does not list ${verb}`);
      }
      assert.doesNotMatch(result.stdout, /--value(?!-)|--key\b/, 'help advertised a secret-bearing flag');
      assert.match(result.stdout, new RegExp(`${MASTER_KEY_ENV}[\\s\\S]*tokedex-gateway master-key rotate`), 'the env note names the rotate command');
      assert.doesNotMatch(result.stdout, /unknown command/);
    });
  });

  it('a first declarative boot without the verifier gets the mint guidance, not a bare type error', async () => {
    const home = await mkdtemp(join(tmpdir(), 'aa-gw-declarative-'));
    try {
      // Everything an operator CAN author, missing only the field nobody can
      // type by hand.
      const configPath = join(home, 'gateway.yaml');
      await writeFile(
        configPath,
        ['schemaVersion: compiled-gateway-config.v2', 'server:', '  port: 0'].join('\n')
      );

      const result = await runCli(home, ['--config', configPath]);

      assert.equal(result.code, 1, `expected a refusal\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
      assert.match(result.stderr, /server\.masterKeyVerifier is required/);
      assert.match(result.stderr, /computeMasterKeyVerifier/);
      assert.match(result.stderr, /never the key itself/);
      assert.doesNotMatch(result.stderr, /must be a string/);
      assert.ok(!result.stdout.includes('listening on'), 'a refused config booted the server');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('`--help` names the required verifier and its mint path, never a way to supply the key', async () => {
    await withSeededHome(async (home) => {
      const result = await runCli(home, ['--help']);

      assert.equal(result.code, 0);
      assert.match(result.stdout, /server\.masterKeyVerifier/);
      assert.match(result.stdout, /computeMasterKeyVerifier/);
      assert.match(result.stdout, /never the key itself/);
      // The help re-wraps the guidance rather than printing it, so the doc it
      // cites can drift from the refusal's.
      const cited = /see (https:\/\/\S+\/docs\/[\w./-]+\.md)/.exec(MASTER_KEY_VERIFIER_GUIDANCE);
      assert.ok(cited?.[1] && result.stdout.includes(cited[1]), `--help cites a different doc than the refusal`);
    });
  });

  it('leaves the NO-ARGUMENT path unchanged — still store mode, not an unknown command', async () => {
    const home = await mkdtemp(join(tmpdir(), 'aa-gw-storemode-'));
    try {
      // An empty HOME with no terminal: store mode reaches first-run init and
      // refuses there. That refusal — not an unknown-command error — is the
      // proof the guard left this path alone.
      const result = await runCli(home, []);

      assert.equal(result.code, 1);
      assert.match(result.stderr, /Non-interactive setup requires TOKEDEX_MASTER_KEY/);
      assert.doesNotMatch(result.stderr, /unknown command/);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe('shipped CLI: a combined pre-release store still holding plaintext authentication', () => {
  it('refuses to start on the operator schema, without echoing or rewriting it', async () => {
    const PLAINTEXT_MASTER = 'PRE-VERIFIER-MASTER-SENTINEL-4d1c';
    const PLAINTEXT_VIRTUAL = 'PRE-VERIFIER-VIRTUAL-SENTINEL-8b2e';
    await withSeededHome(async (home, storePath) => {
      const before = await readFile(storePath, 'utf8');
      const result = await runCli(home, []);

      assert.equal(result.code, 1, `expected a refusal\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
      assert.match(result.stderr, /operator configuration must use gateway-operator-config\.v1/);
      for (const secret of [PLAINTEXT_MASTER, PLAINTEXT_VIRTUAL]) {
        assert.ok(!combinedOutput(result).includes(secret), 'the refusal echoed a stored credential');
      }
      assert.equal(await readFile(storePath, 'utf8'), before, 'a refused start rewrote the store');
    }, {
      compiledAuthoring: createInstalledCompiledGatewayAuthority().authoring,
      config: {
        server: { port: 0, masterKey: PLAINTEXT_MASTER },
        virtualKeys: [{ key: PLAINTEXT_VIRTUAL, allowedModels: ['openai/gpt-5.6-sol'] }],
      },
      keys: {},
    });
  });
});
