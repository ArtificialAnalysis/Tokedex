// `tokedex-gateway <verb>` as a real process against synthetic embedded
// stores in throwaway homes: the recovery startup prints for a catalogue
// this build cannot read, and for a readable predecessor, run as printed.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { onTestFinished, test } from 'vitest';
import { home, storeEnv, seeded, retire, installGatewayPackage, startupGuidance } from './run.fixtures.js';

test.each(['schema-unreadable', 'readable predecessor'] as const)(
  'the printed recovery for a %s works from the repository root', async (mode) => {
    // Readable recovery may compile both the installed and stored catalogues.
    const timeout = 90_000;
    const root = home();
    onTestFinished(() => { rmSync(root, { recursive: true, force: true }); });
    const store = await seeded(root);
    const catalogue = join(dirname(store), 'catalogue.json');
    const document = JSON.parse(readFileSync(catalogue, 'utf8'));
    const cwd = join(root, 'checkout');
    const packagePath = 'typescript/packages/gateway';
    const entry = `${packagePath}/dist/cli.js`;
    installGatewayPackage(join(cwd, packagePath));
    if (mode === 'schema-unreadable') {
      writeFileSync(catalogue, JSON.stringify({ ...document, schemaVersion: 'synthetic-obsolete' }));
    } else {
      retire(store, 'synthetic-retired-model');
      const predecessor = JSON.parse(readFileSync(catalogue, 'utf8')).digest;
      const directory = join(cwd, packagePath, 'dist', 'compiled');
      const module = join(directory, 'installed-authority.js');
      const original = readFileSync(module, 'utf8');
      // Only the predecessor list is varied in this disposable package. Its
      // actual compiler and installed authority still admit both catalogues.
      const installed = '@tokedex/provider-runtime-assets/installed-authoring';
      assert.ok(original.includes(installed));
      writeFileSync(module, original.replace(installed, './rebuild-fixture-authoring.js'));
      writeFileSync(join(directory, 'rebuild-fixture-authoring.js'), [
        // A local export takes precedence over the same name re-exported by `export *`.
        `export * from '${installed}';`,
        `export const getSupportedCataloguePredecessors = () => (${JSON.stringify({ target: document.digest, predecessors: [{ digest: predecessor }] })});`,
      ].join('\n'));
    }
    if (mode === 'readable predecessor') writeFileSync(join(cwd, '.env'), `TOKEDEX_STATE_DIR=${JSON.stringify(dirname(store))}\n`);
    const emptyHome = join(root, 'empty-home');
    mkdirSync(emptyHome);
    const env = storeEnv(emptyHome, mode === 'schema-unreadable' ? { TOKEDEX_STATE_DIR: dirname(store) } : {});
    const before = { operator: readFileSync(store), catalogue: readFileSync(catalogue) };
    const log = await startupGuidance(entry, cwd, env, timeout);
    assert.match(log, mode === 'readable predecessor' ? /recognized predecessor\. This upgrade needs review/u : /unrecognized or incompatible/u);
    const statusCommand = log.match(/^ {3}(node .* catalogue status --json)$/mu)?.[1];
    const rebuildCommand = log.match(/^ {3}(node .* catalogue rebuild --acknowledge [a-f0-9]{64})$/mu)?.[1];
    const prefix = `node --env-file-if-exists=.env ${entry} catalogue`;
    const digest = createHash('sha256').update(before.catalogue).digest('hex');
    assert.equal(statusCommand, `${prefix} status --json`, log);
    if (mode === 'readable predecessor') {
      // A readable catalogue is replaced only through preview and apply: no rebuild is offered, and one is refused.
      assert.equal(rebuildCommand, undefined, log);
      assert.match(log, new RegExp(`^ {3}${prefix.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')} apply --acknowledge sha256:[a-f0-9]{64}$`, 'mu'), log);
      const refused = spawnSync('sh', ['-ec', `${prefix} rebuild --acknowledge ${digest} --json`], { cwd, env, encoding: 'utf8', timeout });
      assert.equal(refused.status, 7, refused.stderr);
      assert.match(refused.stderr, /the stored catalogue is readable; use catalogue preview and catalogue apply --acknowledge <reviewDigest>/u);
      assert.deepEqual({ operator: readFileSync(store), catalogue: readFileSync(catalogue) }, before);
      return;
    }
    assert.equal(rebuildCommand, `${prefix} rebuild --acknowledge ${digest}`, log);
    assert.ok(log.includes(`File digest for rebuild: ${digest}`));
    assert.match(log, /Stored catalogue revision: (?:sha256:|unknown)/u);
    assert.ok(log.includes('.env is optional'));
    const run = (command: string) => JSON.parse(execFileSync('sh', ['-ec', command], {
      cwd, env, encoding: 'utf8', timeout,
    })).data;
    const { status } = run(statusCommand);
    assert.equal(status.recoveryRequired, true);
    assert.ok(status.message.includes(rebuildCommand));
    assert.deepEqual(readFileSync(catalogue), before.catalogue);
    if (mode === 'schema-unreadable') {
      const failed = spawnSync('sh', ['-ec', `${prefix} apply --acknowledge sha256:${'0'.repeat(64)} --json`], {
        cwd, env, encoding: 'utf8', timeout,
      });
      assert.equal(failed.status, 7, failed.stderr);
      const { error } = JSON.parse(failed.stderr.trim().split('\n').at(-1)!);
      assert.equal(error.code, 'LOCAL_CONFIGURATION');
      assert.ok(error.hint.includes(statusCommand));
      assert.match(error.hint, /copy the exact catalogue rebuild --acknowledge command/u);
      assert.deepEqual(readFileSync(catalogue), before.catalogue);
    }
    const { outcome } = run(rebuildCommand);
    assert.equal(outcome.recovery.reason, 'schema');
    assert.equal(outcome.recovery.hash, digest);
    assert.equal(outcome.recovery.backup, `${catalogue}.unreadable-${digest.slice(0, 16)}`);
    assert.deepEqual(readFileSync(outcome.recovery.backup), before.catalogue);
    const repaired = run(statusCommand).status;
    assert.equal(repaired.recoveryRequired, undefined);
    assert.equal(repaired.recovery.hash, digest);
    assert.deepEqual(readFileSync(store), before.operator);
  },
);
