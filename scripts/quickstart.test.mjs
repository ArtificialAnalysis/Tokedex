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

  for (const page of [
    'README.md', 'docs-website/content/index.md', 'docs-website/content/for-agents.md',
    'typescript/packages/gateway/README.md', 'typescript/packages/cli/README.md',
  ]) {
    it(`${page} starts the published gateway without a checkout or build`, () => {
      const markdown = readFileSync(join(ROOT, page), 'utf8');
      assert.match(markdown, /npx @tokedex\/cli gateway run/u);
      assert.ok(markdown.includes('tdx gateway run'));
      assert.doesNotMatch(markdown, /git clone|docker compose up|(?:^|\s)p?npm start|npm exec --yes --package=pnpm/u);
    });
  }

  it('the root README avoids Compose image overrides', () => {
    assert.doesNotMatch(readFileSync(join(ROOT, 'README.md'), 'utf8'), /TOKEDEX_GATEWAY_IMAGE/u);
  });

  it('the documented Node catalogue check isolates the launcher store and requires an exact release', () => {
    const markdown = readFileSync(join(ROOT, 'docs-website/content/gateway/upgrades.md'), 'utf8');
    const script = markdown.match(/^gateway_admin\(\) \{[^]*?^gateway_admin catalogue check$/mu)?.[0];
    assert.ok(script);
    const bin = join(directory, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'env'), '#!/bin/sh\nexec /usr/bin/env "$@"\n', { mode: 0o700 });
    writeFileSync(join(bin, 'npx'), `#!${process.execPath}
      console.log(JSON.stringify([process.env.HOME, process.env.TOKEDEX_STATE_DIR, process.env.TOKEDEX_DATABASE_URL, ...process.argv.slice(2)]));
    `, { mode: 0o700 });
    const check = (version) => spawnSync('/bin/bash', ['-c', script], {
      cwd: directory, encoding: 'utf8', timeout: 10_000,
      env: { version, PATH: bin, HOME: directory, TOKEDEX_STATE_DIR: '/wrong', TOKEDEX_DATABASE_URL: 'invalid' },
    });
    const result = check('1.2.3');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [directory, null, null, '--ignore-scripts', '@tokedex/gateway@1.2.3', 'catalogue', 'check']);
    assert.equal(check('latest').status, 1);
  });

  for (const page of ['docs-website/content/index.md', 'docs-website/content/gateway/quickstart.md', 'docs-website/content/for-agents.md']) {
    it(`${page} avoids Compose image overrides`, () => {
      assert.doesNotMatch(readFileSync(join(ROOT, page), 'utf8'), /TOKEDEX_GATEWAY_IMAGE/u);
    });
  }

  it('the gateway quickstart shows Docker first and offers the same standalone Docker command as the image page', () => {
    const markdown = readFileSync(join(ROOT, 'docs-website/content/gateway/quickstart.md'), 'utf8');
    assert.match(markdown, /^platforms: \[docker, npm\]$/mu);
    assert.match(markdown, /^npx @tokedex\/cli gateway run$/mu);
    assert.doesNotMatch(markdown, /git clone|docker compose up|p?npm (?:install|start)/u);
    const command = markdown.match(/^docker run [^]*?(?=\n```)/mu)?.[0];
    assert.ok(command && readFileSync(join(ROOT, 'docker/README.md'), 'utf8').includes(command));
    assert.ok(command.includes('-p 127.0.0.1:4000:4000'));
    assert.ok(command.includes('-v tokedex-gateway-data:/home/node/.tokedex'));
    assert.ok(command.includes('-e PRODUCTION=1'));
    assert.match(command, /tokedex\/gateway:\d+\.\d+\.\d+$/u);
  });

  for (const page of ['docs-website/content/gateway/index.md']) {
    it(`${page} links to the gateway quickstart`, () => {
      const markdown = readFileSync(join(ROOT, page), 'utf8');
      assert.match(markdown, /\]\(\/gateway\/quickstart\)/u);
    });
  }
});
