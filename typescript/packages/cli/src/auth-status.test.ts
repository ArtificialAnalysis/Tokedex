import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { ADDRCONFIG } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, test } from 'vitest';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { run } from './main.js';

const token = 'synthetic-bearer-fixture';
const wire = {
  object: 'principal', kind: 'management_key', id: 'key-fixture', name: 'Harbor operator',
  via: 'bearer', breakGlass: false, permissions: ['catalogue.read', 'status.read'], installPermissions: ['status.read'],
  csrfToken: 'sentinel-csrf', token: 'sentinel-token', cookie: 'sentinel-cookie',
  grants: [{ secret: 'sentinel-grant' }], mystery: { nested: 'sentinel-mystery' },
};

async function server(handler: (request: IncomingMessage, response: ServerResponse) => void, host = '127.0.0.1') {
  const requests: IncomingMessage[] = [];
  const http = createServer((request, response) => { requests.push(request); handler(request, response); });
  // Match Node's client lookup when localhost has IPv6 only on the loopback interface.
  const addressToBind = host === 'localhost' ? (await lookup(host, { hints: ADDRCONFIG })).address : host;
  await new Promise<void>((resolve) => { http.listen(0, addressToBind, resolve); });
  const address = http.address();
  assert.ok(address && typeof address !== 'string');
  return { origin: `http://${host === '::1' ? '[::1]' : host}:${address.port}`, requests,
    close: async () => { http.closeAllConnections(); await new Promise<void>((resolve, reject) => { http.close((error) => error ? reject(error) : resolve()); }); } };
}
const reply = (_request: IncomingMessage, response: ServerResponse) => {
  response.setHeader('Content-Type', 'application/json');
  response.setHeader('Set-Cookie', 'sentinel-response-cookie');
  response.end(JSON.stringify(wire));
};

async function invoke(args: string[], env: Readonly<Record<string, string | undefined>>) {
  let stdout = ''; let stderr = '';
  const code = await run(args, { stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; } }, env);
  return { code, stdout, stderr };
}
const missingHost = {
  code: 'USAGE', hint: 'No gateway host is set.',
  fix: 'Sign in with: tokedex auth login --host https://<your-gateway> (on the server itself: tokedex auth login --host http://localhost:4000). Or pass --host or set TOKEDEX_HOST.',
};
const malformedHost = {
  code: 'USAGE', hint: 'The gateway host is not a valid root origin.',
  fix: 'Use an HTTPS origin (HTTP only for localhost, 127.0.0.1 or [::1]); omit userinfo, paths, query and fragment.',
};
function failure(result: { code: number; stdout: string; stderr: string }, exit: number, code?: string) {
  assert.equal(result.code, exit, result.stderr);
  assert.equal(result.stdout, '');
  const error = JSON.parse(result.stderr);
  assert.deepEqual(Object.keys(error), ['error']);
  assert.deepEqual(Object.keys(error.error), ['code', 'hint', 'fix']);
  if (code) assert.equal(error.error.code, code);
  // The missing-host fix carries two fixed example origins, never a supplied one.
  const supplied = result.stderr.replace(JSON.stringify(missingHost.fix), '');
  assert.doesNotMatch(supplied, /sentinel|synthetic-bearer-fixture|user:pass|private\.example|https?:\/\//u);
}

test('auth status uses explicit provenance, ephemeral bearer and only the registered me read', async () => {
  const http = await server(reply);
  try {
    for (const [flags, profile, profileSource, hostSource] of [
      [[], 'environment-profile', 'environment', 'environment'],
      [['--profile', 'default'], 'default', 'flag', 'environment'],
      [['--profile', 'explicit-profile', '--host', `${http.origin}/`], 'explicit-profile', 'flag', 'flag'],
    ] as const) {
      const result = await invoke([...flags, 'auth', 'status', '--json'], {
        TOKEDEX_HOST: http.origin, TOKEDEX_TOKEN: token, TOKEDEX_PROFILE: 'environment-profile',
      });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stderr, '');
      assert.deepEqual(JSON.parse(result.stdout), {
        schemaVersion: 'tokedex.cli.v1', command: 'auth status', data: {
          principal: { kind: 'management_key', id: 'key-fixture', name: 'Harbor operator' },
          permissions: ['catalogue.read', 'status.read'], installPermissions: ['status.read'], breakGlass: false, expiresAt: null, notices: [],
          source: { profile, profileSource, origin: http.origin, hostSource, credential: 'TOKEDEX_TOKEN', ephemeral: true, browserSignIn: false },
        },
      });
      assert.doesNotMatch(result.stdout, /sentinel|synthetic-bearer-fixture/u);
    }
    const defaultProfile = await invoke(['auth', 'status', '--host', http.origin], { TOKEDEX_TOKEN: token, TOKEDEX_HOST: 'https://private.example/path', TOKEDEX_PROFILE: undefined });
    assert.equal(JSON.parse(defaultProfile.stdout).data.source.profile, 'default');
    assert.equal(JSON.parse(defaultProfile.stdout).data.source.profileSource, 'default');
    for (const request of http.requests) {
      assert.equal(request.method, 'GET'); assert.equal(request.url, '/control/v1/me');
      assert.equal(request.headers.authorization, `Bearer ${token}`);
      assert.equal(request.headers.cookie, undefined); assert.equal(request.headers.origin, undefined);
      assert.equal(request.headers['x-tokedex-csrf'], undefined);
    }
    assert.equal(http.requests.length, 4);
  } finally { await http.close(); }
});

test('auth status projects before selection and installed jq, including nested sentinel fields', async () => {
  const http = await server(reply);
  try {
    const env = { TOKEDEX_HOST: http.origin, TOKEDEX_TOKEN: token };
    const selected = await invoke(['auth', 'status', '--json=principal'], env);
    assert.deepEqual(JSON.parse(selected.stdout).data, { principal: { kind: 'management_key', id: 'key-fixture', name: 'Harbor operator' } });
    const jq = await invoke(['auth', 'status', '--json', '--jq', '[.data | .. | strings | select(contains("sentinel"))]'], env);
    assert.deepEqual(jq, { code: 0, stdout: '[]\n', stderr: '' });
    const forbidden = await invoke(['auth', 'status', '--json=csrfToken'], env);
    failure(forbidden, 2);
    assert.equal(http.requests.length, 2);
  } finally { await http.close(); }
});


test('invalid or absent host, profile and bearer refuse without any request or password fallback', async () => {
  const http = await server(reply);
  try {
    const base = { TOKEDEX_HOST: http.origin, TOKEDEX_TOKEN: token };
    for (const env of [
      { ...base, TOKEDEX_TOKEN: undefined, TOKEDEX_PASSWORD: 'sentinel-password' },
      { ...base, TOKEDEX_TOKEN: '' }, { ...base, TOKEDEX_TOKEN: 'sentinel\r\ninjection' },
      { ...base, TOKEDEX_TOKEN: 'Bearer sentinel' }, { ...base, TOKEDEX_TOKEN: 'x'.repeat(8193) },
    ]) failure(await invoke(['auth', 'status'], env), 3, 'CREDENTIAL_REQUIRED');
    for (const host of [undefined, '', 'not-url', 'http://private.example', 'http://192.168.1.2',
      'http://localhost.private.example', 'http://127.0.0.2', 'http://127.1', 'http://2130706433',
      'http://0x7f000001', 'http://0177.0.0.1', 'http://[0:0:0:0:0:0:0:1]', 'http://localhost.',
      ` ${http.origin}`, `${http.origin}/.`, `${http.origin}/%2e`, `${http.origin}//`,
      `${http.origin}/child/..`, `${http.origin}?`, `${http.origin}#`, `${http.origin}/path`,
      http.origin.replace('://', '://user:pass@'), http.origin.replace('127.0.0.1', '%31%32%37.0.0.1'),
      http.origin.replace('http:', 'file:'), http.origin.replace('://', ':\\\\'),
    ]) failure(await invoke(['auth', 'status'], { ...base, TOKEDEX_HOST: host }), 2);
    for (const profile of ['', '../sentinel', 'a/b', 'sentinel\nprofile']) {
      failure(await invoke(['auth', 'status'], { ...base, TOKEDEX_PROFILE: profile }), 2);
    }
    failure(await invoke(['auth', 'status', '--profile', token], base), 2);
    assert.equal(http.requests.length, 0);
  } finally { await http.close(); }
});

test('trailing line endings are refused before URL or header normalization', async () => {
  const http = await server(reply);
  try {
    const base = { TOKEDEX_HOST: http.origin, TOKEDEX_TOKEN: token };
    const results = [];
    for (const env of [{ ...base, TOKEDEX_TOKEN: `${token}\n` },
      { ...base, TOKEDEX_HOST: `${http.origin}\n` }, { ...base, TOKEDEX_PROFILE: 'fixture\n' }]) {
      results.push(await invoke(['auth', 'status'], env));
    }
    assert.deepEqual(results.map((result) => result.code), [3, 2, 2]);
    assert.equal(http.requests.length, 0);
  } finally { await http.close(); }
});

test('help is ahead of poisoned environment and unsupported operations never authenticate', async () => {
  const poison = new Proxy({}, { get() { throw new Error('Environment read before help'); } });
  for (const args of [['auth', 'status', '--help'], ['auth', 'sta', '--help', '--json'],
    ['auth', 'login', '--host', 'not-url', '--value-file', '/not-a-file', '--help']]) {
    assert.equal((await invoke(args, poison)).code, 0);
  }
  const http = await server(reply);
  try {
    // Password sign-in is not a method: browser sign-in covers it without the CLI handling a password.
    failure(await invoke(['auth', 'login', '--method', 'password', '--value-stdin', '--dry-run'],
      { TOKEDEX_HOST: http.origin, TOKEDEX_TOKEN: token }), 2, 'USAGE');
    const preview = await invoke(['api', 'POST', '/control/v1/me', '--dry-run'], { TOKEDEX_HOST: http.origin, TOKEDEX_TOKEN: token });
    assert.equal(preview.code, 0, preview.stderr);
    assert.equal(JSON.parse(preview.stdout).data.preview.applied, false);
    assert.equal(http.requests.length, 0);
    const help = await invoke(['auth', 'login', '--help'], poison);
    assert.doesNotMatch(help.stdout, /TOKEDEX_PASSWORD/u);
    assert.match(help.stdout, /Browser sign-in/u);
    assert.match(help.stdout, /TOKEDEX_TOKEN.*bearer/u);
  } finally { await http.close(); }
});

test('auth status safely maps server failures and malformed success data without partial output', async () => {
  let status = 200; let body = ''; let contentType = 'application/json';
  const http = await server((_request, response) => {
    response.statusCode = status; response.setHeader('Content-Type', contentType);
    response.end(body);
  });
  const env = { TOKEDEX_HOST: http.origin, TOKEDEX_TOKEN: token };
  try {
    for (const [wireStatus, exit] of [[400, 2], [401, 3], [403, 4], [404, 5], [409, 6], [429, 7], [500, 7], [503, 7]] as const) {
      status = wireStatus; body = JSON.stringify({ error: { message: 'sentinel-server-private', token } });
      failure(await invoke(['auth', 'status'], env), exit);
    }
    status = 200;
    for (const value of [null, [], {}, { ...wire, permissions: 'sentinel' }, { ...wire, installPermissions: [42] },
      { ...wire, kind: 'sentinel' }, { ...wire, id: null }, { ...wire, via: 'session' },
      { ...wire, via: { toString: null } },
      { ...wire, breakGlass: 'yes' }, { ...wire, name: { secret: 'sentinel' } }, { ...wire, name: token }]) {
      body = JSON.stringify(value); failure(await invoke(['auth', 'status'], env), 7, 'INVALID_RESPONSE');
    }
    body = '{sentinel-malformed'; failure(await invoke(['auth', 'status'], env), 7, 'INVALID_RESPONSE');
    body = JSON.stringify(wire); contentType = 'text/html';
    failure(await invoke(['auth', 'status'], env), 7, 'INVALID_RESPONSE');
    contentType = 'application/json'; status = 201;
    failure(await invoke(['auth', 'status'], env), 7, 'INVALID_RESPONSE');
    status = 200;
    for (const principal of [{ ...wire, kind: 'master', id: null, breakGlass: true },
      { ...wire, kind: 'user', id: 'person-fixture', via: 'pat' }]) {
      body = JSON.stringify(principal);
      const result = await invoke(['auth', 'status'], env);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).data.principal.kind, principal.kind);
      assert.equal(JSON.parse(result.stdout).data.breakGlass, principal.breakGlass);
    }
  } finally { await http.close(); }
});

test('all redirects are refused, including same-origin, with zero target credential arrival', async () => {
  const target = await server(reply);
  let location = target.origin;
  let status = 302;
  const http = await server((_request, response) => { response.writeHead(status, { Location: location }); response.end('sentinel-redirect'); });
  try {
    for (const redirect of [301, 302, 303, 307, 308]) {
      status = redirect;
      for (const destination of [target.origin, `${http.origin}/control/v1/me`]) {
        location = destination;
        failure(await invoke(['auth', 'status'], { TOKEDEX_HOST: http.origin, TOKEDEX_TOKEN: token }), 7, 'REDIRECT_REFUSED');
      }
    }
    assert.equal(target.requests.length, 0);
    assert.equal(http.requests.length, 10);
  } finally { await http.close(); await target.close(); }
});

// The concurrent tests in this file own their servers and wait out real deadlines, so their waits overlap.
test.concurrent('transport bounds both streamed size and whole-request time without retry', async () => {
  let mode = 'large';
  const http = await server((_request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (mode === 'large') { response.write(' '.repeat(600_000)); response.end(' '.repeat(600_000)); }
    else if (mode === 'body-timeout') { response.write('{'); }
  });
  try {
    const env = { TOKEDEX_HOST: http.origin, TOKEDEX_TOKEN: token };
    failure(await invoke(['auth', 'status'], env), 7, 'RESPONSE_TOO_LARGE');
    for (const timeout of ['header-timeout', 'body-timeout']) {
      mode = timeout;
      failure(await invoke(['auth', 'status'], env), 7, 'REQUEST_TIMEOUT');
    }
    assert.equal(http.requests.length, 3);
  } finally { await http.close(); }
});


test.concurrent('owned transport still decompresses before bounding bytes and rejects invalid UTF-8', async () => {
  let body = gzipSync(JSON.stringify(wire));
  const http = await server((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
    response.end(body);
  });
  try {
    const env = { TOKEDEX_HOST: http.origin, TOKEDEX_TOKEN: token };
    const valid = await invoke(['auth', 'status'], env);
    assert.equal(valid.code, 0, valid.stderr);
    assert.deepEqual(JSON.parse(valid.stdout).data.principal, { kind: 'management_key', id: 'key-fixture', name: 'Harbor operator' });
    body = gzipSync(' '.repeat(1024 * 1024 + 1));
    failure(await invoke(['auth', 'status'], env), 7, 'RESPONSE_TOO_LARGE');
    body = gzipSync(Buffer.from([0x22, 0xff, 0x22]));
    failure(await invoke(['auth', 'status'], env), 7, 'INVALID_RESPONSE');
    assert.equal(http.requests.length, 3);
  } finally { await http.close(); }
});

describe('emitted launcher always honors configured proxies and NO_PROXY without Node opt-in', () => {
  let direct: Awaited<ReturnType<typeof server>>;
  let connects = 0;
  const authorizations: (string | undefined)[] = [];
  const proxy = createServer();
  proxy.on('connect', (request, socket) => {
    connects++;
    authorizations.push(request.headers.authorization);
    socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  });
  let proxyOrigin = '';
  beforeAll(async () => {
    direct = await server(reply);
    await new Promise<void>((resolve) => { proxy.listen(0, '127.0.0.1', resolve); });
    const address = proxy.address();
    assert.ok(address && typeof address !== 'string');
    proxyOrigin = `http://127.0.0.1:${address.port}`;
  });
  afterAll(async () => {
    proxy.closeAllConnections();
    await new Promise<void>((resolve) => { proxy.close(() => { resolve(); }); });
    await direct.close();
  });
  const cases = [
    { name: 'configured proxy without Node opt-in', noProxy: '', options: undefined, proxied: true },
    { name: 'NO_PROXY hostname match goes direct', noProxy: '127.0.0.1', options: undefined, proxied: false },
    { name: 'Node opt-out does not disable CLI proxy policy', noProxy: '', options: '--no-use-env-proxy', proxied: true },
  ];
  for (const control of cases) test(control.name, async ({ annotate }) => {
    const env = { PATH: process.env.PATH, TOKEDEX_HOST: direct.origin, TOKEDEX_TOKEN: token,
      HTTP_PROXY: proxyOrigin, HTTPS_PROXY: proxyOrigin, NO_PROXY: control.noProxy,
      ...(control.options === undefined ? {} : { NODE_OPTIONS: control.options }),
    };
    const before = { connects, requests: direct.requests.length };
    const args = [new URL('../bin.mjs', import.meta.url).pathname, 'auth', 'status', '--json'];
    const result = await promisify(execFile)(process.execPath, args, { env, timeout: 3500 }).then(
      (output) => ({ ...output, code: 0 }), (error: unknown) => {
        const output = error as { code: number; stdout: string; stderr: string; killed: boolean };
        assert.equal(output.killed, false, 'Control child must exit without termination');
        return output;
      });
    assert.equal(connects - before.connects, Number(control.proxied), 'CLI CONNECT count');
    assert.equal(direct.requests.length - before.requests, Number(!control.proxied), 'CLI direct requests');
    if (control.proxied) failure(result, 7, 'TRANSPORT_FAILED');
    else {
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stderr, '');
      assert.deepEqual(JSON.parse(result.stdout).data.principal, { kind: 'management_key', id: 'key-fixture', name: 'Harbor operator' });
    }
    await annotate(`${control.name}: CONNECT=${connects - before.connects}, direct=${direct.requests.length - before.requests}`);
    assert.ok(authorizations.every((value) => value === undefined), 'CONNECT never receives the bearer');
  });
});

for (const mode of ['stalled TLS', 'held proxy CONNECT', 'dropped proxy CONNECT']) test.concurrent(`real bin terminates all I/O for ${mode} without reconnecting`, async ({ annotate }) => {
  const sockets = new Set<Socket>();
  let connects = 0;
  let received = '';
  const tcp = createTcpServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => { sockets.delete(socket); });
    let headers = '';
    socket.on('data', (chunk: Buffer) => {
      if (mode === 'stalled TLS') return;
      headers += chunk.toString('utf8');
      if (!headers.includes('\r\n\r\n')) return;
      connects++;
      received += headers;
      headers = '';
      if (mode === 'dropped proxy CONNECT') socket.destroy();
    });
  });
  await new Promise<void>((resolve) => { tcp.listen(0, '127.0.0.1', resolve); });
  const address = tcp.address();
  assert.ok(address && typeof address !== 'string');
  const started = performance.now();
  const child = spawn(process.execPath, [new URL('../bin.mjs', import.meta.url).pathname, 'auth', 'status', '--json'], {
    env: { PATH: process.env.PATH, TOKEDEX_HOST: `https://127.0.0.1:${address.port}`,
      TOKEDEX_TOKEN: token, ...(mode === 'stalled TLS' ? {} : {
        HTTPS_PROXY: `http://127.0.0.1:${address.port}`, NO_PROXY: '',
      }) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = ''; let stderr = ''; let killed = false;
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.on('data', (chunk: string) => { stderr += chunk; });
  const timer = setTimeout(() => { killed = true; child.kill(); }, 6500);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on('error', reject); child.on('close', resolve);
    });
    const elapsed = performance.now() - started;
    await annotate(`${mode}: ${Math.round(elapsed)}ms, ${connects} CONNECTs, ${sockets.size} remaining peer sockets`);
    assert.equal(killed, false, 'The CLI must exit without external termination');
    assert.ok(connects <= 1, `Received ${connects} CONNECTs`);
    assert.equal(connects, mode === 'stalled TLS' ? 0 : 1, 'A configured proxy must actually be used without Node opt-in');
    failure({ code: code ?? 1, stdout, stderr }, 7, mode === 'dropped proxy CONNECT' ? 'TRANSPORT_FAILED' : 'REQUEST_TIMEOUT');
    assert.doesNotMatch(received, /synthetic-bearer-fixture|Authorization/iu);
    assert.equal(sockets.size, 0);
  } finally {
    clearTimeout(timer);
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => { tcp.close(() => { resolve(); }); });
  }
});

test('real bin is noninteractive, ignores saved credentials and leaves disposable custody untouched', async () => {
  const http = await server(reply);
  const directory = await mkdtemp(join(tmpdir(), 'tokedex-status-'));
  try {
    await writeFile(join(directory, 'profiles.json'), 'sentinel-invalid-profile-file');
    const bin = new URL('../bin.mjs', import.meta.url).pathname;
    const env = { PATH: process.env.PATH, HOME: directory, XDG_CONFIG_HOME: directory,
      TOKEDEX_HOST: http.origin, TOKEDEX_PROFILE: 'bin-fixture', TOKEDEX_TOKEN: token, TOKEDEX_PASSWORD: 'sentinel-password' };
    const result = await promisify(execFile)(process.execPath, [bin, 'auth', 'status', '--json'], { env, cwd: directory, timeout: 10_000 });
    assert.equal(result.stderr, ''); assert.equal(JSON.parse(result.stdout).data.source.profile, 'bin-fixture');
    assert.doesNotMatch(result.stdout, /sentinel/u);
    await assert.rejects(promisify(execFile)(process.execPath, [bin, 'auth', 'status'], { env: { ...env, TOKEDEX_TOKEN: '' }, cwd: directory, timeout: 10_000 }),
      (error: unknown) => { const result = error as { code: number; stdout: string; stderr: string }; failure({ ...result, code: result.code }, 3, 'CREDENTIAL_REQUIRED'); return true; });
    await assert.rejects(promisify(execFile)(process.execPath, [bin, 'auth', 'status'], { env: { ...env, TOKEDEX_HOST: '' }, cwd: directory, timeout: 10_000 }),
      (error: unknown) => { const result = error as { code: number; stdout: string; stderr: string }; failure(result, 2); return true; });
    assert.deepEqual(await readdir(directory), ['profiles.json']);
    assert.equal(await readFile(join(directory, 'profiles.json'), 'utf8'), 'sentinel-invalid-profile-file');
    assert.equal(http.requests.length, 1);
  } finally { await http.close(); await rm(directory, { recursive: true, force: true }); }
});

test('a missing gateway host is explained separately from a malformed one, without guessing a host', async () => {
  const http = await server(reply);
  const directory = await mkdtemp(join(tmpdir(), 'tokedex-host-'));
  try {
    const env = { HOME: join(directory, 'home'), XDG_CONFIG_HOME: join(directory, 'xdg') };
    await mkdir(env.HOME); await mkdir(env.XDG_CONFIG_HOME);
    const envelope = (result: { code: number; stdout: string; stderr: string }) => {
      failure(result, 2, 'USAGE');
      return (JSON.parse(result.stderr) as { error: unknown }).error;
    };
    for (const args of [['auth', 'status'], ['auth', 'status', '--json']]) {
      const missing = envelope(await invoke(args, env));
      assert.deepEqual(missing, missingHost);
      const { fix } = missingHost;
      for (const part of ['tokedex auth login --host https://<your-gateway>',
        'tokedex auth login --host http://localhost:4000', '--host', 'TOKEDEX_HOST']) {
        assert.ok(fix.includes(part), part);
      }
      assert.deepEqual(envelope(await invoke(args, { ...env, TOKEDEX_HOST: '' })), missingHost);
    }
    for (const host of ['https://gateway.example.test/path', 'http://gateway.example.test', 'gateway.example.test', `${http.origin}/path`]) {
      for (const result of [await invoke(['auth', 'status'], { ...env, TOKEDEX_HOST: host }),
        await invoke(['auth', 'status', '--json'], { ...env, TOKEDEX_HOST: host })]) {
        assert.deepEqual(envelope(result), malformedHost);
        assert.ok(!result.stderr.includes(host), 'the supplied host was echoed');
        assert.doesNotMatch(result.stderr, /gateway\.example\.test/u);
      }
    }
    assert.equal(http.requests.length, 0);
    assert.deepEqual(await readdir(directory, { recursive: true }), ['home', 'xdg']);
  } finally { await http.close(); await rm(directory, { recursive: true, force: true }); }
});
