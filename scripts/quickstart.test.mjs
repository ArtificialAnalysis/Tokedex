import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'vitest';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
describe('the example env files', () => {
  it('uses direct Compose startup without a wrapper script', () => {
    assert.equal(existsSync(join(ROOT, 'quickstart.sh')), false);
  });
  for (const file of ['.env.example', 'docker/.env.example', 'docker/.env.self-host.example']) {
    it(`${file} ships no master key`, () => {
      assert.deepEqual(
        readFileSync(join(ROOT, file), 'utf8').split('\n').filter((line) => line.startsWith('TOKEDEX_MASTER_KEY=')),
        ['TOKEDEX_MASTER_KEY='],
      );
    });
  }

  it('keeps the local database password in Compose with optional env overrides', () => {
    const password = 'tokedex-local-postgres';
    for (const file of ['docker/.env.example', 'docker/.env.self-host.example']) {
      assert.deepEqual(
        readFileSync(join(ROOT, file), 'utf8').split('\n').filter((line) => line.startsWith('TOKEDEX_POSTGRES_PASSWORD=')),
        ['TOKEDEX_POSTGRES_PASSWORD='],
      );
    }
    const compose = readFileSync(join(ROOT, 'compose.self-host.yaml'), 'utf8');
    assert.equal(compose.split(`\${TOKEDEX_POSTGRES_PASSWORD:-${password}}`).length - 1, 2);
    assert.equal(compose.includes('${TOKEDEX_POSTGRES_PASSWORD:?'), false);
  });
});

describe('Node package-manager setup', () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const workspace = JSON.parse(readFileSync(join(ROOT, 'typescript/package.json'), 'utf8'));
  const lockfile = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'));
  let directory;

  beforeEach(() => {
    directory = realpathSync(mkdtempSync(join(tmpdir(), 'tokedex-node-setup-')));
    mkdirSync(join(directory, 'node_modules/.bin'), { recursive: true });
    mkdirSync(join(directory, 'typescript/packages/gateway/dist'), { recursive: true });
    copyFileSync(join(ROOT, 'package.json'), join(directory, 'package.json'));
    writeFileSync(join(directory, '.env'), 'TOKEDEX_MASTER_KEY=setup-test-placeholder\n');
    writeFileSync(join(directory, 'node_modules/.bin/pnpm'), `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] === 'run' && args[1] === 'build') {
  const result = spawnSync('npm', ['run', 'build'], { env: process.env, stdio: 'inherit' });
  process.exit(result.status ?? 1);
}
appendFileSync(process.env.SETUP_LOG, JSON.stringify(args) + '\\n');
if (process.env.FAIL_STEP && args.includes(process.env.FAIL_STEP)) process.exit(3);
`);
    chmodSync(join(directory, 'node_modules/.bin/pnpm'), 0o755);
    writeFileSync(join(directory, 'typescript/packages/gateway/dist/cli.js'), `
const { appendFileSync, readFileSync } = require('node:fs');
if (!readFileSync('.env', 'utf8').includes('setup-test-placeholder')) process.exit(2);
appendFileSync(process.env.SETUP_LOG, JSON.stringify(['start', process.cwd(), ...process.argv.slice(2)]) + '\\n');
`);
  });

  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  function run(script, failStep) {
    return spawnSync('npm', ['run', script], {
      cwd: directory,
      encoding: 'utf8',
      env: { ...process.env, SETUP_LOG: join(directory, 'commands.jsonl'), FAIL_STEP: failStep ?? '' },
    });
  }

  function commands() {
    return readFileSync(join(directory, 'commands.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  }

  it('locks the local build tool to the workspace version', () => {
    assert.equal(manifest.private, true);
    assert.equal(`pnpm@${manifest.dependencies.pnpm}`, workspace.packageManager);
    assert.equal(manifest.packageManager, workspace.packageManager);
    assert.equal(lockfile.packages['node_modules/pnpm'].version, manifest.dependencies.pnpm);
    assert.equal(lockfile.packages[''].dependencies.pnpm, manifest.dependencies.pnpm);
    assert.deepEqual(manifest.engines, workspace.engines);
  });

  it('installs workspace build dependencies through the local pnpm', () => {
    const result = run('postinstall');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(commands(), [['--dir', 'typescript', 'install', '--frozen-lockfile', '--prod=false']]);
  });

  it('lists every root command in its help', () => {
    const result = spawnSync('npm', ['run', '--silent', 'help'], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    for (const script of Object.keys(manifest.scripts).filter((name) => name !== 'postinstall')) {
      assert.ok(result.stdout.includes(script === 'start' ? 'npm start' : `npm run ${script}`), `help does not list ${script}`);
    }
    assert.ok(result.stdout.includes('.env.example'));
  });

  it('builds before starting and reads .env from the repository root', () => {
    const result = run('start');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(commands(), [
      ['--dir', 'typescript', 'build:gateway-dashboard'],
      ['--dir', 'typescript', 'build:refs'],
      ['start', directory, '--quickstart'],
    ]);
  });

  for (const step of ['build:gateway-dashboard', 'build:refs']) {
    it(`does not start stale output when ${step} fails`, () => {
      const result = run('start', step);
      assert.notEqual(result.status, 0);
      assert.equal(commands().some(([command]) => command === 'start'), false);
    });
  }

  function assertDockerBeforeSource(markdown, pnpmInCode) {
    const blocks = [...markdown.matchAll(/```(?:bash|sh)\n([^]*?)\n```/gu)].map((match) => match[1]);
    const compose = 'docker compose up --no-build';
    const docker = blocks.findIndex((body) => body.split('\n').includes(compose));
    assert.ok(docker >= 0, `expected ${compose}`);
    // The source commands may follow Docker in its own block or in later ones, with pnpm in a trailing `# or:` comment.
    const source = [blocks[docker].slice(blocks[docker].indexOf(compose) + compose.length), ...blocks.slice(docker + 1)].join('\n');
    assert.match(source, /(?:^|\n)npm install(?: && |[^\S\n]*(?:#[^\n]*)?\n)npm start(?:\s|$)/u, 'expected npm install and npm start after Docker');
    if (pnpmInCode) {
      assert.match(source, /(?:^|\n|# or: )pnpm install(?: && |\n|\n[^\n]*# or: )pnpm start(?:\s|$)/u, 'expected pnpm install and pnpm start after Docker');
    }
    assert.equal(markdown.includes('npm exec --yes --package=pnpm@10.27.0 -- pnpm build:gateway-dashboard'), false);
  }

  for (const page of [
    'README.md',
    'docs-website/content/for-agents.md',
    'typescript/packages/gateway/README.md',
  ]) {
    it(`${page} recommends Docker before the npm and pnpm alternatives`, () => {
      assertDockerBeforeSource(readFileSync(join(ROOT, page), 'utf8'), true);
    });
  }

  it('the root README leaves image selection to Compose', () => {
    assert.doesNotMatch(readFileSync(join(ROOT, 'README.md'), 'utf8'), /TOKEDEX_GATEWAY_IMAGE/u);
  });

  for (const page of ['docs-website/content/index.md', 'docs-website/content/gateway/quickstart.md', 'docs-website/content/for-agents.md']) {
    it(`${page} leaves image selection to Compose`, () => {
      assert.doesNotMatch(readFileSync(join(ROOT, page), 'utf8'), /TOKEDEX_GATEWAY_IMAGE/u);
    });
  }

  it('the gateway quickstart shows Docker first, then npm, and names pnpm', () => {
    // The page shows one view at a time: the first platform it lists is the one a new reader sees.
    const markdown = readFileSync(join(ROOT, 'docs-website/content/gateway/quickstart.md'), 'utf8');
    assert.match(markdown, /^platforms: \[docker, npm\]$/mu);
    assertDockerBeforeSource(markdown, false);
    assert.match(markdown, /`pnpm install` and `pnpm start`/u);
  });

  for (const page of ['docs-website/content/gateway/index.md']) {
    it(`${page} links to the gateway quickstart`, () => {
      const markdown = readFileSync(join(ROOT, page), 'utf8');
      assert.match(markdown, /\]\(\/gateway\/quickstart\)/u);
    });
  }
});
