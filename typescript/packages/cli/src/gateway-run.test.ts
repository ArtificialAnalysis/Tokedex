import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { onTestFinished, test } from 'vitest';
import { cliVersion } from './command-name.js';
import { run } from './main.js';

const bin = fileURLToPath(new URL('../bin.mjs', import.meta.url));

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'gateway-run-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const call = (...args: string[]) => spawnSync(process.execPath, [bin, 'gateway', 'run', ...args], {
    cwd: home, encoding: 'utf8', timeout: 10_000,
    env: { HOME: home, PATH: home, TOKEDEX_TOKEN: 'synthetic-token', TOKEDEX_MASTER_KEY: 'synthetic-key', TOKEDEX_TIMEOUT: 'invalid' },
  });
  return { home, call, cache: join(home, '.tokedex-runtime', cliVersion) };
}

test('gateway run previews both exact releases and refuses connection or output flags before any effects', () => {
  const { home, call } = fixture();
  for (const docker of [false, true]) {
    const preview = call('--dry-run', '--json', ...(docker ? ['--docker'] : []));
    assert.equal(preview.status, 0, preview.stderr);
    assert.deepEqual(JSON.parse(preview.stdout).data, {
      runtime: docker ? 'docker' : 'node', version: cliVersion, state: docker ? 'tokedex-gateway-data' : '~/.tokedex',
    });
  }
  for (const flags of [['--json'], ['--json', '--jq', '.'], ['--host', 'https://example.test'], ['--profile', 'example'], ['--timeout', '5']]) {
    const result = call(...flags);
    assert.equal(result.status, 2);
    assert.equal(JSON.parse(result.stderr).error.code, 'USAGE');
  }
  assert.deepEqual(readdirSync(home), []);
});

test('Docker is explicit, uses the matching image and never receives credentials or a project path', () => {
  const { home, call } = fixture();
  const capture = join(home, 'args');
  writeFileSync(join(home, 'docker'), `#!${process.execPath}
    const fs = require('node:fs');
    if (process.env.TOKEDEX_MASTER_KEY || process.env.TOKEDEX_TOKEN) process.exit(1);
    if (process.argv[2] === 'context') {
      console.log('unix:///var/run/docker.sock');
      process.exit(0);
    }
    if (process.env.DOCKER_HOST !== 'unix:///var/run/docker.sock') process.exit(1);
    fs.writeFileSync('args', JSON.stringify(process.argv.slice(2)));
  `, { mode: 0o700 });
  const result = call('--docker');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(capture, 'utf8')), [
    'run', '--rm', '--name', 'tokedex-gateway', '-p', '127.0.0.1:4000:4000',
    '-v', 'tokedex-gateway-data:/home/node/.tokedex', '-e', 'PRODUCTION=1',
    '-e', 'TOKEDEX_UPDATE_CHECK=off', '-e', 'TOKEDEX_LOCAL_RUN=1', `tokedex/gateway:${cliVersion}`,
  ]);
  assert.deepEqual(readdirSync(home).sort(), ['args', 'docker']);
});

test('Docker selection rejects remote or malformed endpoints before run and pins the selected local socket', async () => {
  const { home } = fixture();
  const launched = join(home, 'launched');
  writeFileSync(join(home, 'docker'), `#!${process.execPath}
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    const env = process.env;
    if (env.TOKEDEX_TOKEN || env.DOCKER_AUTH_CONFIG) process.exit(1);
    if (args[0] === 'run') {
      fs.writeFileSync('launched', JSON.stringify([env.DOCKER_HOST, env.DOCKER_CONTEXT, env.DOCKER_CONFIG]));
      console.error('synthetic diagnostic ' + env.DOCKER_HOST);
      if (env.DOCKER_HOST === 'unix:///missing') process.exit(125);
      console.error('TOKEDEX_LOCAL_ENTRYPOINT_V1');
      console.error('gateway log');
    } else {
      fs.writeFileSync('inspected', '');
      require('node:assert/strict').deepEqual(args, ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']);
      if (env.DOCKER_CONTEXT === 'broken') {
        console.error('synthetic diagnostic ' + env.HOME);
        process.exit(1);
      }
      console.log(env.DOCKER_CONTEXT === 'desktop' && env.DOCKER_CONFIG === env.HOME + '/config'
        ? 'unix:///private/selected socket' : env.DOCKER_HOST || 'ssh://synthetic@remote');
    }
  `, { mode: 0o700 });
  async function invoke(selection: Record<string, string | undefined>, ...flags: string[]) {
    let output = '';
    const write = (text: string) => { output += text; };
    const code = await run(['gateway', 'run', '--docker', ...flags], { stdout: write, stderr: write }, {
      HOME: home, PATH: home, TOKEDEX_TOKEN: 'synthetic', DOCKER_AUTH_CONFIG: 'synthetic', ...selection,
    });
    assert.ok(!output.includes(home));
    assert.doesNotMatch(output, /synthetic|ssh:|tcp:|unix:|master-key/u);
    return { code, output };
  }
  assert.equal((await invoke({ DOCKER_CONTEXT: 'broken' }, '--dry-run')).code, 0);
  assert.equal(existsSync(join(home, 'inspected')), false);
  for (const selection of [{}, { DOCKER_HOST: 'tcp://synthetic:2375' }, { DOCKER_HOST: 'unix://relative' },
    { DOCKER_HOST: 'unix:///local\nssh://synthetic' }, { DOCKER_CONTEXT: 'broken' }]) {
    const result = await invoke(selection);
    assert.equal(result.code, 1);
    assert.match(result.output, /local.*socket/u);
    assert.equal(existsSync(launched), false);
  }
  const result = await invoke({ DOCKER_CONTEXT: 'desktop', DOCKER_HOST: 'tcp://synthetic:2375', DOCKER_CONFIG: join(home, 'config') });
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /gateway log/u);
  assert.doesNotMatch(result.output, /TOKEDEX_LOCAL_ENTRYPOINT_V1/u);
  assert.deepEqual(JSON.parse(readFileSync(launched, 'utf8')), ['unix:///private/selected socket', null, join(home, 'config')]);
  const unavailable = await invoke({ DOCKER_HOST: 'unix:///missing' });
  assert.equal(unavailable.code, 1);
  assert.equal(JSON.parse(unavailable.output).error.code, 'DOCKER_UNAVAILABLE');
  assert.match(unavailable.output, /port 4000.*tokedex-gateway.*tokedex\/gateway:/u);
  assert.deepEqual(JSON.parse(readFileSync(launched, 'utf8')), ['unix:///missing', null, null]);
});

test('Docker launch failure checks only the fixed container name and keeps diagnostics private', () => {
  const { home, call } = fixture();
  writeFileSync(join(home, 'docker'), `#!${process.execPath}
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    fs.appendFileSync('calls', args[0] + ' ');
    if (args[0] === 'context') {
      console.log('unix:///synthetic/socket');
      process.exit(0);
    }
    if (process.env.DOCKER_HOST !== 'unix:///synthetic/socket' || process.env.TOKEDEX_TOKEN) process.exit(1);
    if (args[0] === 'run') {
      console.error('synthetic private run diagnostic');
      process.exit(125);
    }
    require('node:assert/strict').deepEqual(args, ['container', 'inspect', '--format', '{{.State.Status}}', 'tokedex-gateway']);
    console.log(fs.readFileSync('state', 'utf8'));
  `, { mode: 0o700 });
  for (const state of ['exited', 'running', 'exited\nsynthetic private inspect output']) {
    writeFileSync(join(home, 'state'), state);
    writeFileSync(join(home, 'calls'), '');
    const result = call('--docker');
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /synthetic|unix:|private/u);
    const { hint, fix } = JSON.parse(result.stderr).error;
    assert.deepEqual(JSON.parse(result.stderr), { error: { code: 'DOCKER_UNAVAILABLE', hint, fix } });
    if (state === 'exited') {
      assert.match(hint, /stopped container.*tokedex-gateway/u);
      assert.match(fix, /docker rename tokedex-gateway .*tokedex-gateway-data/u);
    } else if (state === 'running') {
      assert.match(hint, /running container.*tokedex-gateway/u);
      assert.doesNotMatch(fix, /rename/u);
    } else {
      assert.match(fix, /docker info/u);
    }
    assert.equal(readFileSync(join(home, 'calls'), 'utf8'), 'context run container ');
  }
});

test('unavailable Docker names the Node alternative without a sign-in URL or implicit fallback', () => {
  const { home, call } = fixture();
  writeFileSync(join(home, 'docker'), '#!/bin/sh\nexit 125\n', { mode: 0o700 });
  const failure = call('--docker');
  assert.equal(failure.status, 1);
  assert.equal(JSON.parse(failure.stderr).error.code, 'DOCKER_UNAVAILABLE');
  assert.match(failure.stderr, /docker info.*without --docker/u);
  assert.doesNotMatch(failure.stdout + failure.stderr, /http:|master-key|synthetic/u);
  assert.deepEqual(readdirSync(home), ['docker']);
});

test('a failed offline install never publishes a partial runtime or probes Docker', () => {
  const { home, cache, call } = fixture();
  writeFileSync(join(home, '.npmrc'), 'offline=true\nregistry=http://127.0.0.1:1/\n');
  writeFileSync(join(home, 'docker'), '#!/bin/sh\n: > invoked\n', { mode: 0o700 });
  const result = call();
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stderr.trim().split('\n').at(-1)!).error.code, 'GATEWAY_INSTALL_FAILED');
  assert.equal(existsSync(cache), false);
  assert.deepEqual(readdirSync(join(home, '.tokedex-runtime')), []);
  assert.equal(existsSync(join(home, 'invoked')), false);
});

function cachedGateway() {
  const install = fixture();
  const root = join(install.cache, 'node_modules/@tokedex/gateway');
  mkdirSync(join(root, 'dist/assets'), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@tokedex/gateway', version: cliVersion, bin: { 'tokedex-gateway': './dist/cli.js' } }));
  writeFileSync(join(root, 'dist/assets/manifest.json'), '["index.html"]');
  writeFileSync(join(root, 'dist/assets/index.html'), 'test');
  writeFileSync(join(root, 'dist/cli.js'), "require('node:fs').writeFileSync('invoked', '')");
  writeFileSync(join(root, 'dist/release.json'), JSON.stringify({ version: cliVersion }));
  return { ...install, root };
}

test('gateway run refuses missing or unsafe dashboard assets before launching the cached executable', () => {
  const { home, root, call } = cachedGateway();
  const assets = join(root, 'dist/assets');
  const manifest = join(assets, 'manifest.json');
  mkdirSync(join(assets, 'chunks'));
  symlinkSync(assets, join(assets, 'linked'));
  for (const file of ['chunks/dashboard.js', '../cli.js', 'linked/index.html', '/index.html', './index.html']) {
    writeFileSync(manifest, JSON.stringify(['index.html', file]));
    const result = call();
    assert.equal(result.status, 1, file);
    assert.equal(JSON.parse(result.stderr).error.code, 'GATEWAY_INSTALL_FAILED');
    assert.equal(existsSync(join(home, 'invoked')), false);
  }
  writeFileSync(manifest, JSON.stringify(['index.html', 'chunks/dashboard.js']));
  writeFileSync(join(assets, 'chunks/dashboard.js'), 'export {};');
  const chunk = join(assets, 'chunks/dashboard.js');
  chmodSync(chunk, 0);
  assert.equal(JSON.parse(call().stderr).error.code, 'GATEWAY_INSTALL_FAILED');
  assert.equal(existsSync(join(home, 'invoked')), false);
  chmodSync(chunk, 0o600);
  assert.equal(call().status, 0);
  assert.ok(existsSync(join(home, 'invoked')));
});

test('a cache hit requires the exact runtime stamp and a private, non-symlink install', () => {
  const { home, cache, call, root } = cachedGateway();
  writeFileSync(join(root, 'dist/release.json'), JSON.stringify({ version: 'wrong' }));
  assert.equal(JSON.parse(call().stderr).error.code, 'GATEWAY_INSTALL_FAILED');
  const stamp = join(root, 'dist/release.json');
  rmSync(stamp);
  writeFileSync(join(home, 'stamp'), JSON.stringify({ version: cliVersion }));
  symlinkSync(join(home, 'stamp'), stamp);
  assert.equal(JSON.parse(call().stderr).error.code, 'GATEWAY_INSTALL_FAILED');
  rmSync(cache, { recursive: true });
  symlinkSync(home, cache);
  assert.equal(JSON.parse(call().stderr).error.code, 'GATEWAY_INSTALL_FAILED');
  assert.equal(existsSync(join(home, 'invoked')), false);
});

for (const [signal, docker] of [['SIGHUP', false], ['SIGINT', true], ['SIGTERM', false]] as const) {
  test(`gateway run drains the ${docker ? 'Docker client' : 'Node gateway'} on ${signal} without reporting a crash`, async () => {
    const { home, root } = cachedGateway();
    const executable = docker ? join(home, 'docker') : join(root, 'dist/cli.js');
    writeFileSync(executable, `#!${process.execPath}
      process.on('SIGTERM', () => {
        require('node:fs').writeFileSync('drained', 'yes');
        process.exit(0);
      });
      console.log(process.pid);
      setInterval(() => {}, 60000);
    `, { mode: 0o700 });
    const wrapper = spawn(process.execPath, [bin, 'gateway', 'run', ...(docker ? ['--docker'] : [])], {
      cwd: home, env: { HOME: home, PATH: home, DOCKER_HOST: 'unix:///local' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exit = once(wrapper, 'exit');
    let diagnostic = '';
    wrapper.stderr.on('data', (part) => { diagnostic += String(part); });
    let pid: number | undefined;
    try {
      const ready = await createInterface({ input: wrapper.stdout })[Symbol.asyncIterator]().next();
      assert.match(ready.value ?? '', /^[1-9]\d+$/u, diagnostic);
      pid = Number(ready.value);
      wrapper.kill(signal);
      assert.deepEqual(await exit, [0, null], diagnostic);
      assert.throws(() => process.kill(pid!, 0), { code: 'ESRCH' });
      pid = undefined;
      if (!docker) assert.equal(readFileSync(join(home, 'drained'), 'utf8'), 'yes');
      assert.doesNotMatch(diagnostic, /GATEWAY_EXITED|DOCKER_UNAVAILABLE/u);
    } finally {
      if (wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill();
      if (pid !== undefined) {
        try { process.kill(pid, 'SIGTERM'); } catch (error) { assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH'); }
      }
    }
  });
}
