import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'vitest';
import { loadQuickstartEnv } from './cli-quickstart.js';

const ORIGINAL_CWD = process.cwd();
const SETTINGS = ['TOKEDEX_MASTER_KEY', 'TOKEDEX_QUICKSTART_TEST_PROVIDER'] as const;
const ORIGINAL_ENV = SETTINGS.map((name) => process.env[name]);
const OPERATOR_KEY = 'operator-provided-master-key-for-testing';

describe('Node quickstart environment', () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'tokedex-quickstart-env-'));
    process.chdir(directory);
    for (const name of SETTINGS) delete process.env[name];
  });

  afterEach(() => {
    process.chdir(ORIGINAL_CWD);
    rmSync(directory, { recursive: true, force: true });
    for (const [index, name] of SETTINGS.entries()) {
      const value = ORIGINAL_ENV[index];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it('loads supplied settings without writing generated secrets to dotenv', () => {
    const original = '# provider settings\nTOKEDEX_QUICKSTART_TEST_PROVIDER="placeholder"\n';
    writeFileSync('.env', original);
    loadQuickstartEnv();
    assert.equal(process.env.TOKEDEX_QUICKSTART_TEST_PROVIDER, 'placeholder');
    assert.equal(process.env.TOKEDEX_MASTER_KEY, undefined);
    assert.equal(readFileSync('.env', 'utf8'), original);
  });

});

describe('Node quickstart announcement', () => {
  const clipboardTools = ['pbcopy', 'wl-copy', 'xclip', 'xsel', 'clip.exe'];
  let directory: string;

  function clipboardTool(name: string, status = 0): void {
    // Keep these bounded clipboard commands independent of Node startup under CI load.
    writeFileSync(join(directory, 'bin', name), `#!/bin/sh
{
  printf '["%s"' '${name}'
  for arg do printf ',"%s"' "$arg"; done
  printf ']\\n'
} >> "$QUICKSTART_CLIPBOARD_ATTEMPTS"
IFS= read -r input || :
if [ ${status} -eq 0 ]; then printf '%s' "$input" > "$QUICKSTART_CLIPBOARD_OUTPUT"; fi
exit ${status}
`, { mode: 0o755 });
  }

  beforeEach(() => {
    directory = realpathSync(mkdtempSync(join(tmpdir(), 'tokedex-quickstart-output-')));
    mkdirSync(join(directory, 'bin'));
    for (const tool of clipboardTools) clipboardTool(tool);
  });

  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  function announce({ terminal = true, ci = false, production = false, suppliedKey = '', runs = 1, container = false } = {}): string {
    const script = `
import { announceQuickstart, loadQuickstartEnv } from ${JSON.stringify(new URL('./cli-quickstart.ts', import.meta.url).href)};
import { prepareGatewayMasterKey } from ${JSON.stringify(new URL('./control-plane/master-key-initialization.ts', import.meta.url).href)};
Object.defineProperty(process.stdout, 'isTTY', { value: ${terminal} });
for (let run = 0; run < ${runs}; run += 1) {
  if (run > 0 && !${JSON.stringify(suppliedKey)}) delete process.env.TOKEDEX_MASTER_KEY;
  loadQuickstartEnv();
  const prepared = prepareGatewayMasterKey({ env: process.env, stateDirectory: process.cwd() });
  announceQuickstart(${container ? 'undefined' : "'http://127.0.0.1:4000'"}, prepared.masterKey, { keyLocation: prepared.location, ${container ? 'showKey: !process.env.CI && !process.env.PRODUCTION, copyKey: false' : ''} });
}
`;
    const result = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', script], {
      cwd: directory,
      encoding: 'utf8',
      timeout: 20_000,
      env: {
        ...process.env,
        NODE_OPTIONS: '',
        PATH: join(directory, 'bin'),
        CI: ci ? 'true' : '',
        PRODUCTION: production ? 'true' : '',
        TOKEDEX_MASTER_KEY: suppliedKey,
        QUICKSTART_CLIPBOARD_ATTEMPTS: join(directory, 'clipboard-attempts.jsonl'),
        QUICKSTART_CLIPBOARD_OUTPUT: join(directory, 'clipboard'),
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    return result.stdout;
  }

  const savedKey = () => readFileSync(join(directory, 'master-key'), 'utf8');
  const copiedKey = () => readFileSync(join(directory, 'clipboard'), 'utf8');
  const clipboardAttempts = (): string[][] => readFileSync(join(directory, 'clipboard-attempts.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]);

  it('prints a generated key once on its own line and copies its exact bytes in a terminal', () => {
    const stdout = announce();
    const key = savedKey();
    assert.match(key, /^[0-9a-f]{64}$/u);
    assert.equal(copiedKey(), key);
    assert.deepEqual(clipboardAttempts(), [['pbcopy']]);
    assert.equal(stdout.split(key).length - 1, 1);
    assert.ok(stdout.includes(`Sign in with this master key, which is also on your clipboard:\n\n    ${key}\n\n`));
    assert.ok(stdout.includes(`Find it as ${join(directory, 'master-key')}`));
    assert.ok(!stdout.includes('\x1b'));
  });


  it('prints the container key in Compose output without a container terminal or clipboard', () => {
    const stdout = announce({ terminal: false, container: true });
    const key = savedKey();
    assert.equal(stdout.split(key).length - 1, 1);
    assert.ok(stdout.includes(`Gateway is ready. Sign in with this master key:\n\n    ${key}\n\n`));
    assert.ok(stdout.includes(`Find it as ${join(directory, 'master-key')}`));
    assert.equal(existsSync(join(directory, 'clipboard-attempts.jsonl')), false);
  });

  for (const suppliedKey of ['', OPERATOR_KEY]) {
    it(`keeps a ${suppliedKey ? 'supplied' : 'generated'} container key out of production output`, () => {
      const stdout = announce({ terminal: false, production: true, container: true, suppliedKey });
      assert.equal(stdout.includes(savedKey()), false);
      assert.ok(stdout.includes(`Sign in with ${join(directory, 'master-key')}`));
      assert.equal(existsSync(join(directory, 'clipboard-attempts.jsonl')), false);
    });
  }


  for (const { name, terminal, ci } of [
    { name: 'a pipe', terminal: false, ci: false },
    { name: 'CI even with a terminal', terminal: true, ci: true },
  ]) {
    it(`copies the key without printing it in ${name}`, () => {
      const stdout = announce({ terminal, ci });
      const key = savedKey();
      assert.equal(copiedKey(), key);
      assert.ok(!stdout.includes(key));
      assert.ok(stdout.includes(`The master key is on your clipboard (${join(directory, 'master-key')})`));
    });
  }

  it('tries the next clipboard tool after a failure', () => {
    clipboardTool('pbcopy', 1);
    const stdout = announce();
    assert.deepEqual(clipboardAttempts(), [['pbcopy'], ['wl-copy']]);
    assert.equal(copiedKey(), savedKey());
    assert.match(stdout, /also on your clipboard/u);
  });


  it('announces the same supplied key on subsequent starts without replacing dotenv settings', () => {
    const original = 'TOKEDEX_MASTER_KEY="different-dotenv-key-for-testing"\n';
    writeFileSync(join(directory, '.env'), original);
    const stdout = announce({ suppliedKey: OPERATOR_KEY, runs: 2 });
    assert.equal(readFileSync(join(directory, '.env'), 'utf8'), original);
    assert.equal(copiedKey(), OPERATOR_KEY);
    assert.deepEqual(clipboardAttempts(), [['pbcopy'], ['pbcopy']]);
    const announcements = stdout.split('Gateway is up at ').slice(1);
    assert.equal(announcements.length, 2);
    for (const announcement of announcements) {
      assert.equal(announcement.split(OPERATOR_KEY).length - 1, 1);
      assert.ok(announcement.includes(join(directory, 'master-key')));
    }
    assert.ok(!stdout.includes('different-dotenv-key-for-testing'));
  });
});
