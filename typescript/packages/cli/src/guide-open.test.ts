import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'vitest';

const bin = new URL('../bin.mjs', import.meta.url).pathname;
const token = 'synthetic-open-bearer';

function execute(args: string[], env: Record<string, string | undefined>) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => { resolve({ code, stdout, stderr }); });
  });
}

for (const [label, host, expected] of [
  ['credential-shaped origin', 'https://tokedex_future_synthetic.example.test', '█'],
  ['encoded credential-shaped origin', 'https://%61a_future_synthetic.example.test', null],
  ['normalized known bearer origin', 'https://SYNTHETIC-OPEN-BEARER.example.test', null],
  ['public origin', 'https://public.example.test', 'https://public.example.test/'],
] as const) for (const [format, flags] of [
  ['plain', []], ['json', ['--json']], ['selection', ['--json', 'url']],
  ['jq', ['--json', 'url', '--jq', '.data.url']],
] as const) test(`public open masks ${label} before ${format} output`, async () => {
  const result = await execute(['open', '--dry-run', ...flags], {
    PATH: process.env.PATH, HOME: '/does-not-exist', TOKEDEX_HOST: host, TOKEDEX_TOKEN: token,
  });
  assert.doesNotMatch(result.stdout + result.stderr, /tokedex_future_synthetic|synthetic-open-bearer/iu);
  if (expected === null) {
    assert.equal(result.code, 2, 'Connection validation refuses alternate origin spelling or a known bearer echo.');
    assert.equal(result.stdout, '');
    return;
  }
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  if (format === 'plain') assert.equal(result.stdout, `${expected}\n`);
  else if (format === 'jq') assert.equal(JSON.parse(result.stdout), expected);
  else {
    const { data } = JSON.parse(result.stdout);
    assert.equal(data.url, expected);
    if (format === 'json') assert.equal(data.opened, false);
    else assert.deepEqual(Object.keys(data), ['url']);
  }
});

test('the root help leads with tdx guide, which the docs home page tells agents to run', () => {
  const help = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8' }).stdout;
  assert.match(help, /^Examples:\n {2}tokedex guide\n/mu);
});

test('public open masks returned data without changing authenticated browser navigation', async () => {
  const fixture = mkdtempSync(join(tmpdir(), 'cli-open-navigation-'));
  const origin = 'https://tokedex_future_synthetic.example.test';
  const capture = join(fixture, 'navigation.json');
  const undici = createRequire(import.meta.url).resolve('undici');
  const bootstrap = `
    import childProcess from 'node:child_process';
    import { createRequire, syncBuiltinESMExports } from 'node:module';
    import { writeFileSync } from 'node:fs';
    import { EventEmitter } from 'node:events';
    const transport = createRequire(import.meta.url)(${JSON.stringify(undici)});
    const agent = new transport.MockAgent();
    agent.disableNetConnect();
    agent.destroy = () => agent.close();
    transport.EnvHttpProxyAgent = class { constructor() { return agent; } };
    agent.get(${JSON.stringify(origin)}).intercept({ path: '/control/v1/me', method: 'GET',
      headers: { authorization: ${JSON.stringify(`Bearer ${token}`)} } }).reply(200,
      { object: 'principal', kind: 'user', id: 'person', name: 'Fixture', via: 'pat',
        breakGlass: false, permissions: [], installPermissions: [] }, { headers: { 'Content-Type': 'application/json' } });
    childProcess.spawn = (program, args) => {
      writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ program, args }));
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('close', 0));
      return child;
    };
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', { value: 'linux' });
    process.argv = ${JSON.stringify([process.execPath, bin, 'open', 'usage'])};
    await import(${JSON.stringify(new URL('../bin.mjs', import.meta.url).href)});
    agent.assertNoPendingInterceptors();
  `;
  try {
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '--eval', bootstrap], {
        env: { PATH: process.env.PATH, HOME: '/does-not-exist', DISPLAY: ':synthetic', NO_PROXY: '*',
          TOKEDEX_HOST: origin, TOKEDEX_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = ''; let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (code) => { resolve({ code, stdout, stderr }); });
    });
    assert.deepEqual(result, { code: 0, stdout: '█\n', stderr: '' });
    assert.deepEqual(JSON.parse(readFileSync(capture, 'utf8')), { program: 'xdg-open', args: [`${origin}/usage/`] });
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});

test('synthetic win32 public open is authenticated print-only and never spawns an opener', async () => {
  const fixture = mkdtempSync(join(tmpdir(), 'cli-open-win32-'));
  let requests = 0;
  let status = 200;
  const http = createServer((request, response) => {
    requests++;
    assert.equal(request.url, '/control/v1/me');
    assert.equal(request.headers.authorization, `Bearer ${token}`);
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ object: 'principal', kind: 'user', id: 'person', name: 'Fixture', via: 'pat',
      breakGlass: false, permissions: [], installPermissions: [] }));
  });
  await new Promise<void>((resolve) => { http.listen(0, '127.0.0.1', resolve); });
  const address = http.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const capture = join(fixture, 'opener');
  const env = { PATH: process.env.PATH, HOME: '/does-not-exist', NO_PROXY: '*', TOKEDEX_HOST: origin, TOKEDEX_TOKEN: token };
  const runWindows = (args: string[]) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const bootstrap = `
      import childProcess from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      import { writeFileSync } from 'node:fs';
      import { EventEmitter } from 'node:events';
      const original = childProcess.spawn;
      childProcess.spawn = (program, ...args) => {
        if (!['explorer.exe', 'open', 'xdg-open'].includes(program)) return original(program, ...args);
        writeFileSync(${JSON.stringify(capture)}, 'attempted');
        const child = new EventEmitter();
        queueMicrotask(() => child.emit('close', 1));
        return child;
      };
      syncBuiltinESMExports();
      Object.defineProperty(process, 'platform', { value: 'win32' });
      process.argv = ${JSON.stringify([process.execPath, bin, ...args])};
      await import(${JSON.stringify(new URL('../bin.mjs', import.meta.url).href)});
    `;
    const child = spawn(process.execPath, ['--input-type=module', '--eval', bootstrap], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => { resolve({ code, stdout, stderr }); });
  });
  try {
    const plain = await runWindows(['open', 'usage']);
    assert.equal(plain.code, 0, plain.stderr);
    assert.equal(plain.stdout, `${origin}/usage/\n`);
    assert.equal(requests, 1);
    const json = await runWindows(['open', '--json']);
    assert.equal(json.code, 0, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout).data, { url: `${origin}/`, opened: false });
    const jq = await runWindows(['open', '--json', '--jq', '.data.opened']);
    assert.equal(jq.code, 0, jq.stderr);
    assert.equal(jq.stdout, 'false\n');
    const before = requests;
    for (const args of [['open', '--dry-run'], ['open', '--json', '--jq', 'INVALID(']]) {
      assert.equal((await runWindows(args)).code, args.includes('--dry-run') ? 0 : 2);
      assert.equal(requests, before);
    }
    status = 401;
    const denied = await runWindows(['open']);
    assert.equal(denied.code, 3);
    assert.equal(denied.stdout, '');
    assert.equal(requests, before + 1);
    assert.equal(existsSync(capture), false);
  } finally {
    http.closeAllConnections();
    await new Promise<void>((resolve) => { http.close(() => { resolve(); }); });
    rmSync(fixture, { recursive: true, force: true });
  }
});



test('real bin manifest failures are clear safe messages, not import stacks; several names for one executable are valid', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'cli-invalid-manifest-'));
  try {
    cpSync(new URL('../bin.mjs', import.meta.url), join(fixture, 'bin.mjs'));
    cpSync(new URL('../dist', import.meta.url), join(fixture, 'dist'), { recursive: true });
    cpSync(dirname(createRequire(import.meta.url).resolve('undici/package.json')), join(fixture, 'node_modules/undici'), { recursive: true });
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    for (const value of [undefined, '{', '{}', ...[undefined, null, [], './bin.mjs'].map((bin) => JSON.stringify({ ...manifest, bin })),
      ...['aa router', "it's", 'x$(echo INJECTED)', 'a:b', 'aa.router_2', 'Aar', 'aar\n', 'aar\r', 'aar\u2028'].map((name) => JSON.stringify({ ...manifest, bin: { [name]: './bin.mjs' } })),
      JSON.stringify({ ...manifest, bin: {} }), JSON.stringify({ ...manifest, bin: { one: './bin.mjs', two: './other.mjs' } }),
      JSON.stringify({ ...manifest, bin: { one: './bin.mjs', Two: './bin.mjs' } }), JSON.stringify({ ...manifest, bin: { one: './bin.mjs', two: null } })]) {
      if (value === undefined) rmSync(join(fixture, 'package.json'), { force: true });
      else writeFileSync(join(fixture, 'package.json'), value);
      const result = spawnSync(process.execPath, [join(fixture, 'bin.mjs'), '--help'], { encoding: 'utf8' });
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.equal(JSON.parse(result.stderr).error.code, 'CLI_INSTALLATION_INVALID');
      assert.doesNotMatch(result.stderr, /\n\s+at |ENOENT|SyntaxError|INJECTED|node:|file:\/\//u);
      assert.ok(!result.stderr.includes(fixture));
    }
    writeFileSync(join(fixture, 'package.json'), JSON.stringify({ ...manifest, bin: { one: './bin.mjs', two: 'bin.mjs' } }));
    const valid = spawnSync(process.execPath, [join(fixture, 'bin.mjs'), '--version'], { encoding: 'utf8' });
    assert.deepEqual([valid.status, valid.stdout, valid.stderr], [0, `one ${manifest.version}\n`, '']);
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});

test('open uses fresh authenticated root dashboard routes and intercepts browser processes without tokens', async () => {
  const fixture = mkdtempSync(join(tmpdir(), 'cli-open-browser-'));
  const requests: string[] = [];
  let status = 200;
  const http = createServer((request, response) => {
    requests.push(request.url!);
    assert.equal(request.headers.authorization, `Bearer ${token}`);
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ object: 'principal', kind: 'user', id: 'person', name: 'Operator', via: 'pat',
      breakGlass: false, permissions: [], installPermissions: [], token: 'sentinel-response' }));
  });
  await new Promise<void>((resolve) => { http.listen(0, '127.0.0.1', resolve); });
  const address = http.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const capture = join(fixture, 'capture');
  // Never run the real desktop opener. Also prove bearer and arbitrary environment
  // input cannot enter the browser's argv or inherited environment.
  for (const opener of ['xdg-open', 'open']) writeFileSync(join(fixture, opener),
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${capture}'\nprintf '%s\\n' "$TOKEDEX_TOKEN|$PRIVATE_SENTINEL" >> '${capture}'\n`, { mode: 0o700 });
  const env = { PATH: fixture, DISPLAY: ':synthetic', TOKEDEX_TOKEN: token, TOKEDEX_HOST: origin,
    HOME: '/does-not-exist', PRIVATE_SENTINEL: 'sentinel-environment', NO_PROXY: '*' };
  try {
    for (const page of ['index', 'api-keys', 'providers', 'users', 'usage', 'events', 'playground', 'account', 'workspaces']) {
      const result = await execute(['open', page, '--json'], env);
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout).data, { url: `${origin}/${page === 'index' ? '' : `${page}/`}`, opened: false });
      assert.doesNotMatch(result.stdout + result.stderr, /synthetic-open-bearer|sentinel/u);
    }
    assert.equal(requests.length, 9);
    for (const args of [['open', '--no-browser'], ['open', '--json'], ['open', '--dry-run'], ['open', '--help'],
      ['open', '--json', '--jq', 'INVALID(']]) {
      rmSync(capture, { force: true });
      const before: number = requests.length;
      const result = await execute(args, { ...env, PATH: `${fixture}:${process.env.PATH ?? ''}` });
      assert.equal(result.code, args.includes('INVALID(') ? 2 : 0, result.stderr);
      if (args.includes('INVALID(') || args.includes('--help') || args.includes('--dry-run')) assert.equal(requests.length, before);
      assert.throws(() => readFileSync(capture));
    }
    const opened = await execute(['open', 'usage'], env);
    assert.equal(opened.code, 0, opened.stderr);
    assert.equal(opened.stdout, `${origin}/usage/\n`);
    assert.equal(readFileSync(capture, 'utf8'), `${origin}/usage/\n|\n`);
    rmSync(capture);
    if (process.platform !== 'darwin' && process.platform !== 'win32') {
      const headless = await execute(['open'], { ...env, DISPLAY: undefined, WAYLAND_DISPLAY: undefined });
      assert.equal(headless.code, 0, headless.stderr);
      assert.equal(headless.stdout, `${origin}/\n`);
      assert.throws(() => readFileSync(capture));
    }
    const noOpener = await execute(['open'], { ...env, PATH: '/no-browser-opener' });
    assert.equal(noOpener.code, 0, noOpener.stderr);
    assert.equal(noOpener.stdout, `${origin}/\n`);
    const login = await execute(['auth', 'login', '--method', 'token', '--json'], { ...env, HOME: fixture });
    assert.equal(login.code, 0, login.stderr);
    const savedEnv = { PATH: fixture, HOME: fixture, NO_PROXY: '*' };
    const saved = await execute(['open', 'users', '--no-browser'], savedEnv);
    assert.equal(saved.code, 0, saved.stderr);
    assert.equal(saved.stdout, `${origin}/users/\n`);
    const beforeBindingChecks: number = requests.length;
    assert.equal((await execute(['open', '--no-browser'], { ...savedEnv, TOKEDEX_TOKEN: token })).code, 2);
    assert.equal((await execute(['open', '--no-browser', '--host', 'https://other.example.test'], savedEnv)).code, 3);
    assert.equal(requests.length, beforeBindingChecks);
    for (const args of [['open', '//evil.test'], ['open', '../usage'], ['open', 'https://evil.test'], ['open', '--json=url,token']]) {
      assert.equal((await execute(args, env)).code, 2);
    }
    status = 401;
    const refused = await execute(['open'], env);
    assert.equal(refused.code, 3);
    assert.throws(() => readFileSync(capture));
    assert.ok(requests.every((path) => path === '/control/v1/me'));
  } finally {
    http.closeAllConnections();
    await new Promise<void>((resolve) => { http.close(() => { resolve(); }); });
    rmSync(fixture, { recursive: true, force: true });
  }
});
