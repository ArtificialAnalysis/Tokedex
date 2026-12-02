import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'vitest';
import { run } from './main.js';

const first = 'synthetic-profile-first';
const second = 'synthetic-profile-second';
const wire = {
  object: 'principal', kind: 'user', id: 'custody-person', name: 'Cedar custodian', via: 'pat',
  breakGlass: false, permissions: ['catalogue.read'], installPermissions: [],
  csrfToken: 'sentinel-csrf', mystery: { token: 'sentinel-nested' }, cookie: 'sentinel-cookie',
};

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'aa-cli-profiles-'));
  const requests: { method: string | undefined; path: string | undefined; authorization: string | undefined }[] = [];
  let status = 200;
  let body: unknown = wire;
  let beforeReply = () => {};
  const server = createServer((request, response) => {
    requests.push({ method: request.method, path: request.url, authorization: request.headers.authorization });
    beforeReply();
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(status === 200 ? body : { error: 'sentinel-refusal' }));
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const env = { XDG_CONFIG_HOME: directory, HOME: directory, TOKEDEX_HOST: origin };
  return { directory, origin, env, requests, custody: join(directory, 'tokedex'),
    refuse: () => { status = 401; },
    reply: (value: unknown) => { body = value; },
    beforeReply: (callback: () => void) => { beforeReply = callback; },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => { server.close((error) => error ? reject(error) : resolve()); });
      await rm(directory, { recursive: true, force: true });
    } };
}

async function invoke(args: string[], env: Readonly<Record<string, string | undefined>>) {
  let stdout = ''; let stderr = '';
  const code = await run(args, { stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; } }, env);
  return { code, stdout, stderr };
}
function success(result: { code: number; stdout: string; stderr: string }) {
  assert.equal(result.code, 0, result.stderr); assert.equal(result.stderr, '');
  assert.doesNotMatch(result.stdout, /synthetic-profile-|sentinel/u);
  const output = JSON.parse(result.stdout);
  assert.equal(output.schemaVersion, 'tokedex.cli.v1');
  return output.data;
}
function failure(result: { code: number; stdout: string; stderr: string }, code: string) {
  assert.notEqual(result.code, 0); assert.equal(result.stdout, '');
  assert.deepEqual(Object.keys(JSON.parse(result.stderr).error), ['code', 'hint', 'fix']);
  assert.equal(JSON.parse(result.stderr).error.code, code);
  assert.doesNotMatch(result.stderr, /synthetic-profile-|sentinel|https?:\/\/|aa-cli-profiles-/u);
}
const login = ['auth', 'login', '--method', 'token', '--json'];

for (const operation of ['status', 'login']) test(`environment bearer ${operation} requires an explicit host even with saved custody`, async () => {
  const f = await fixture();
  try {
    success(await invoke(login, { ...f.env, TOKEDEX_TOKEN: first }));
    const before = await readFile(join(f.custody, 'default.json'), 'utf8');
    const args = operation === 'login' ? login : ['auth', 'status', '--json'];
    for (const saved of [true, false]) {
      const result = await bin([...args, ...(saved ? [] : ['--profile', 'unsaved'])], {
        ...f.env, TOKEDEX_HOST: undefined, TOKEDEX_TOKEN: second,
      });
      failure(result, 'USAGE');
      assert.equal(result.code, 2);
      assert.match(JSON.parse(result.stderr).error.fix, /--host.*TOKEDEX_HOST/u);
      assert.equal(f.requests.length, 1);
      assert.equal(await readFile(join(f.custody, 'default.json'), 'utf8'), before);
      assert.deepEqual(await readdir(f.custody), ['default.json']);
    }
    for (const flags of [[], ['--host', f.origin]]) {
      success(await bin([...args, ...flags], {
        ...f.env, TOKEDEX_HOST: flags.length ? undefined : f.origin, TOKEDEX_TOKEN: second,
      }));
    }
    assert.equal(f.requests.length, 3);
    assert.equal(f.requests[1]!.authorization, `Bearer ${second}`);
    assert.equal(f.requests[2]!.authorization, `Bearer ${second}`);
  } finally { await f.close(); }
});

for (const operation of ['login', 'logout']) for (const missing of [true, false]) test(`${operation} preflights ${missing ? 'missing jq' : 'invalid jq'} before authentication or custody changes`, async () => {
  const f = await fixture();
  try {
    if (operation === 'logout') success(await invoke(login, { ...f.env, TOKEDEX_TOKEN: first }));
    const before = operation === 'logout' ? await readFile(join(f.custody, 'default.json'), 'utf8') : undefined;
    const requests = f.requests.length;
    const result = await bin([...(operation === 'login' ? login : ['auth', 'logout', '--json']), '--jq', missing ? '.' : 'bad('], {
      ...f.env, TOKEDEX_TOKEN: second, ...(missing ? { PATH: f.directory } : {}),
    });
    failure(result, missing ? 'JQ_UNAVAILABLE' : 'USAGE');
    assert.equal(f.requests.length, requests);
    if (before === undefined) assert.deepEqual(await readdir(f.directory), []);
    else assert.equal(await readFile(join(f.custody, 'default.json'), 'utf8'), before);
    const unavailable = await bin(['api', 'POST', '/synthetic', '--json', '--jq', '.'], { PATH: f.directory });
    failure(unavailable, 'JQ_UNAVAILABLE');
  } finally { await f.close(); }
});

for (const operation of ['login', 'logout']) test(`${operation} postcommit jq runtime errors return the unfiltered safe outcome and an applied-change diagnostic`, async () => {
  const f = await fixture();
  try {
    if (operation === 'logout') success(await invoke(login, { ...f.env, TOKEDEX_TOKEN: first }));
    const result = await bin([...(operation === 'login' ? login : ['auth', 'logout', '--json']), '--jq', '"sentinel-partial-output", error("sentinel-filter")'], {
      ...f.env, TOKEDEX_TOKEN: first,
    });
    assert.equal(result.code, 1, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      schemaVersion: 'tokedex.cli.v1', command: `auth ${operation}`,
      data: operation === 'login' ? {
        profile: { name: 'default', origin: f.origin },
        principal: { kind: 'user', id: 'custody-person', name: 'Cedar custodian' },
        breakGlass: false, expiresAt: null, warning: null, preview: null,
      } : { profile: { name: 'default', origin: f.origin }, removed: true, remoteRevoked: false, warning: null, preview: null },
    });
    assert.equal(JSON.parse(result.stderr).error.code, 'CHANGE_APPLIED_JQ_FAILED');
    assert.match(JSON.parse(result.stderr).error.hint, /applied/u);
    assert.doesNotMatch(result.stdout + result.stderr, /sentinel|synthetic-profile-/u);
    if (operation === 'login') {
      assert.equal(JSON.parse(await readFile(join(f.custody, 'default.json'), 'utf8')).token, first);
    } else {
      assert.deepEqual(await readdir(f.custody), []);
    }
    assert.equal(f.requests.length, 1);
  } finally { await f.close(); }
});

test('uppercase and Unicode profile aliases cannot read, replace or remove lowercase custody', async () => {
  const f = await fixture();
  try {
    success(await invoke(login, { ...f.env, TOKEDEX_TOKEN: first }));
    const before = await readFile(join(f.custody, 'default.json'), 'utf8');
    for (const profile of ['Default', '\u212a', '\u017f']) {
      for (const operation of ['status', 'login', 'logout']) {
        failure(await invoke([...(operation === 'login' ? login : ['auth', operation]), '--profile', profile], {
          ...f.env, TOKEDEX_TOKEN: operation === 'login' ? second : undefined,
        }), 'USAGE');
        assert.equal(await readFile(join(f.custody, 'default.json'), 'utf8'), before);
      }
    }
    assert.equal(f.requests.length, 1);
    assert.equal(await readFile(join(f.custody, 'default.json'), 'utf8'), before);
  } finally { await f.close(); }
});

for (const value of ['\u212a', '\u017f']) test(`non-ASCII bearer ${value.codePointAt(0)} is refused before authentication`, async () => {
  const f = await fixture();
  try {
    failure(await invoke(login, { ...f.env, TOKEDEX_TOKEN: value }), 'CREDENTIAL_REQUIRED');
    failure(await invoke(['auth', 'status'], { ...f.env, TOKEDEX_TOKEN: value }), 'CREDENTIAL_REQUIRED');
    assert.equal(f.requests.length, 0);
    assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); }
});

test('ASCII uppercase bearer letters remain valid and dry-run jq failure never claims a mutation', async () => {
  const f = await fixture();
  try {
    const credential = 'Synthetic-Ascii+Fixture/._~==';
    success(await invoke(['auth', 'status'], { ...f.env, TOKEDEX_TOKEN: credential }));
    assert.equal(f.requests[0]!.authorization, `Bearer ${credential}`);
    for (const args of [login, ['auth', 'logout', '--json']]) {
      const result = await invoke([...args, '--dry-run', '--jq', 'error("sentinel-filter")'], f.env);
      assert.equal(result.code, 1);
      assert.equal(JSON.parse(result.stderr).error.code, 'PREVIEW_JQ_FAILED');
      assert.equal(JSON.parse(result.stdout).data.preview.applied, false);
      assert.doesNotMatch(result.stdout + result.stderr, /sentinel/u);
      assert.deepEqual(await readdir(f.directory), []);
      assert.equal(f.requests.length, 1);
    }
  } finally { await f.close(); }
});

async function bin(args: string[], env: Record<string, string | undefined>, input: string | null = '', utf8 = false) {
  const command = utf8 ? ['--input-type=module', '-e',
    `import { run } from ${JSON.stringify(new URL('../dist/main.js', import.meta.url).href)}; process.stdin.setEncoding('utf8'); process.exitCode = await run(${JSON.stringify(args)});`]
    : [new URL('../bin.mjs', import.meta.url).pathname, ...args];
  const child = spawn(process.execPath, command, {
    env: { PATH: process.env.PATH, ...env }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = ''; let stderr = '';
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.on('data', (chunk: string) => { stderr += chunk; });
  child.stdin.on('error', () => { /* A refused input need not consume stdin. */ });
  if (input !== null) child.stdin.end(input);
  const timer = setTimeout(() => { child.kill(); }, 10_000);
  try {
    const code = await new Promise<number>((resolve, reject) => {
      child.on('error', reject); child.on('close', (value) => { resolve(value ?? 1); });
    });
    return { code, stdout, stderr };
  } finally { clearTimeout(timer); child.stdin.destroy(); }
}

async function faultBin(args: string[], env: Record<string, string | undefined>, directory: string,
  faults: string[], failParent?: string) {
  const trace = join(directory, 'trace.json');
  const script = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const config = ${JSON.stringify({ directory, faults, failParent, trace })};
    const names = ['openSync', 'closeSync', 'lstatSync', 'mkdirSync', 'fsyncSync', 'renameSync', 'unlinkSync'];
    const original = Object.fromEntries(names.map(name => [name, fs[name]]));
    const events = [], descriptors = new Map();
    let committed = false;
    const inside = path => path === config.directory || path.startsWith(config.directory + '/');
    const record = (operation, path) => { if (inside(path)) events.push({ operation, path }); };
    const fail = (name, path) => {
      if (config.faults.includes(name)) { record('fault-' + name, path); throw Object.assign(new Error('synthetic filesystem fault'), { code: 'EIO' }); }
    };
    fs.openSync = (path, ...rest) => {
      const fd = original.openSync(path, ...rest);
      descriptors.set(fd, String(path)); return fd;
    };
    fs.closeSync = fd => {
      const path = descriptors.get(fd) ?? '';
      original.closeSync(fd); descriptors.delete(fd);
      if (inside(path) && path.endsWith('.lock')) fail('lock-close', path);
    };
    fs.lstatSync = (path, ...rest) => {
      if (inside(String(path)) && String(path).endsWith('.lock')) fail('lock-stat', String(path));
      return original.lstatSync(path, ...rest);
    };
    fs.mkdirSync = (path, ...rest) => {
      const result = original.mkdirSync(path, ...rest); record('mkdir', String(path)); return result;
    };
    fs.fsyncSync = fd => {
      const path = descriptors.get(fd) ?? '';
      const isDirectory = fs.fstatSync(fd).isDirectory();
      if (isDirectory) events.push({ operation: 'sync-directory', path });
      if (inside(path)) {
        if (!isDirectory) record('sync-file', path);
        if (isDirectory && committed) fail('commit-sync', path);
        if (isDirectory && !committed && path === config.failParent) fail('parent-sync', path);
        if (!isDirectory && path.endsWith('.tmp')) fail('file-sync', path);
      }
      return original.fsyncSync(fd);
    };
    fs.renameSync = (from, to) => {
      original.renameSync(from, to);
      if (inside(String(to)) && String(to).endsWith('.json')) { committed = true; record('publish', String(to)); }
    };
    fs.unlinkSync = path => {
      if (inside(String(path)) && String(path).endsWith('.lock')) fail('lock-unlink', String(path));
      original.unlinkSync(path);
      if (inside(String(path)) && String(path).endsWith('default.json')) { committed = true; record('remove', String(path)); }
    };
    syncBuiltinESMExports();
    try {
      process.argv = [process.execPath, ${JSON.stringify(new URL('../bin.mjs', import.meta.url).pathname)}, ...${JSON.stringify(args)}];
      await import(${JSON.stringify(new URL('../bin.mjs', import.meta.url).href)});
    } finally {
      Object.assign(fs, original); syncBuiltinESMExports();
      fs.writeFileSync(config.trace, JSON.stringify(events), { mode: 0o600 });
    }
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: { PATH: process.env.PATH, ...env }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = ''; let stderr = '';
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.on('data', (chunk: string) => { stderr += chunk; }); child.stdin.end();
  const timer = setTimeout(() => { child.kill(); }, 10_000);
  try {
    const code = await new Promise<number>((resolve, reject) => {
      child.on('error', reject); child.on('close', (value) => { resolve(value ?? 1); });
    });
    const events: { operation: string; path: string }[] = JSON.parse(await readFile(trace, 'utf8'));
    return { code, stdout, stderr, events };
  } finally { clearTimeout(timer); }
}

test('token login validates before protected persistence and status reads fresh public fields', async () => {
  const f = await fixture();
  try {
    const saved = success(await invoke([...login, '--profile', 'cedar'], { ...f.env, TOKEDEX_TOKEN: first }));
    assert.deepEqual(saved.principal, { kind: 'user', id: 'custody-person', name: 'Cedar custodian' });
    assert.equal(saved.profile.name, 'cedar'); assert.equal(saved.profile.origin, f.origin);
    assert.equal(saved.preview, null);
    assert.equal((await lstat(f.custody)).mode & 0o777, 0o700);
    const path = join(f.custody, 'cedar.json');
    assert.equal((await lstat(path)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { version: 1, kind: 'bearer', origin: f.origin, token: first });
    const status = success(await invoke(['auth', 'status', '--json'], { XDG_CONFIG_HOME: f.directory, TOKEDEX_PROFILE: 'cedar' }));
    assert.deepEqual(status.source, { profile: 'cedar', profileSource: 'environment', origin: f.origin,
      hostSource: 'profile', credential: 'profile', ephemeral: false, browserSignIn: false });
    assert.deepEqual(f.requests, [0, 1].map(() => ({ method: 'GET', path: '/control/v1/me', authorization: `Bearer ${first}` })));
    const ephemeral = success(await invoke(['auth', 'status'], { ...f.env, TOKEDEX_PROFILE: 'cedar', TOKEDEX_TOKEN: second }));
    assert.equal(ephemeral.source.hostSource, 'environment'); assert.equal(ephemeral.source.ephemeral, true);
    assert.equal(f.requests.at(-1)?.authorization, `Bearer ${second}`);
    assert.equal(JSON.parse(await readFile(path, 'utf8')).token, first, 'ephemeral status never saves its bearer');
    assert.deepEqual(await readdir(f.custody), ['cedar.json']);
  } finally { await f.close(); }
});

test('explicit default profile and host precedence never silently rebind stored credentials', async () => {
  const f = await fixture(); const other = await fixture();
  try {
    success(await invoke(login, { ...f.env, TOKEDEX_TOKEN: first }));
    success(await invoke([...login, '--profile', 'other'], { ...other.env, XDG_CONFIG_HOME: f.directory, TOKEDEX_TOKEN: second }));
    const env = { ...f.env, TOKEDEX_PROFILE: 'other' };
    success(await invoke(['auth', 'status', '--profile', 'default', '--host', `${f.origin}/`], env));
    const before = f.requests.length + other.requests.length;
    const original = await readFile(join(f.custody, 'default.json'), 'utf8');
    failure(await invoke(['auth', 'status', '--profile', 'default', '--host', other.origin], env), 'PROFILE_HOST_MISMATCH');
    failure(await invoke(['auth', 'status', '--profile', 'other'], env), 'PROFILE_HOST_MISMATCH');
    failure(await invoke(['auth', 'logout', '--profile', 'default', '--host', other.origin], env), 'PROFILE_HOST_MISMATCH');
    failure(await invoke(['auth', 'status', '--profile', 'default', '--host', f.origin.replace('http:', 'https:')], env), 'PROFILE_HOST_MISMATCH');
    failure(await invoke(['auth', 'status', '--profile', 'default', '--host', f.origin.replace('127.0.0.1', 'localhost')], env), 'PROFILE_HOST_MISMATCH');
    failure(await invoke(['auth', 'status', '--profile', 'default'], { ...env, TOKEDEX_TOKEN: '' }), 'CREDENTIAL_REQUIRED');
    assert.equal(f.requests.length + other.requests.length, before);
    assert.equal(await readFile(join(f.custody, 'default.json'), 'utf8'), original);
    assert.deepEqual((await readdir(f.custody)).sort(), ['default.json', 'other.json']);
    const ephemeral = success(await invoke(['auth', 'status', '--profile', 'default', '--host', other.origin], { ...env, TOKEDEX_TOKEN: second }));
    assert.equal(ephemeral.source.credential, 'TOKEDEX_TOKEN');
    assert.equal(other.requests.at(-1)?.authorization, `Bearer ${second}`);
    other.refuse();
    failure(await invoke(['auth', 'status', '--profile', 'default', '--host', other.origin], { ...env, TOKEDEX_TOKEN: second }), 'AUTHENTICATION_FAILED');
    assert.equal(f.requests.length, 2, 'refused ephemeral input never retries stored custody');
  } finally { await f.close(); await other.close(); }
});

test('login source exclusivity, file input and failed validation preserve old custody', async () => {
  const f = await fixture();
  try {
    const input = join(f.directory, 'input'); await writeFile(input, `${first}\r\n`, { mode: 0o600 });
    success(await invoke([...login, '--value-file', input], f.env));
    const path = join(f.custody, 'default.json'); const original = await readFile(path, 'utf8');
    failure(await invoke([...login, '--value-file', input], { ...f.env, TOKEDEX_TOKEN: second }), 'USAGE');
    failure(await invoke(login, { ...f.env, TOKEDEX_PASSWORD: second }), 'USAGE');
    assert.equal(f.requests.length, 1);
    f.refuse();
    failure(await invoke(login, { ...f.env, TOKEDEX_TOKEN: second }), 'AUTHENTICATION_FAILED');
    assert.equal(await readFile(path, 'utf8'), original);
    assert.deepEqual(await readdir(f.custody), ['default.json']);
    const fresh = join(f.directory, '.config');
    failure(await invoke(login, { ...f.env, XDG_CONFIG_HOME: undefined, TOKEDEX_TOKEN: second }), 'AUTHENTICATION_FAILED');
    await assert.rejects(lstat(fresh), { code: 'ENOENT' });
  } finally { await f.close(); }
});

test('dry-run never opens poisoned secret input or custody and never creates parents', async () => {
  const f = await fixture();
  try {
    const env = new Proxy({ ...f.env, XDG_CONFIG_HOME: join(f.directory, 'missing') }, {
      get(target, key: keyof typeof f.env) {
        if (key === 'XDG_CONFIG_HOME' || key === 'HOME') throw new Error('custody read');
        return target[key];
      },
    });
    for (const args of [[...login, '--value-file', '/not-a-real-secret-file'], [...login, '--value-stdin'], ['auth', 'logout']]) {
      const data = success(await invoke([...args, '--dry-run'], env));
      assert.equal(data.preview.applied, false); assert.equal(data.preview.basis, 'unavailable');
      assert.equal(data.preview.authoritative, false);
    }
    assert.equal(f.requests.length, 0); assert.deepEqual(await readdir(f.directory), []);
    const noHost = success(await invoke([...login, '--dry-run'], {}));
    assert.equal(noHost.preview.request.origin, null);
    const input = await bin([...login, '--dry-run', '--value-stdin'], f.env, 'sentinel-poison\u0000');
    success(input); assert.equal(f.requests.length, 0); assert.deepEqual(await readdir(f.directory), []);
    success(await bin([...login, '--dry-run', '--value-stdin'], f.env, null));
    assert.equal(f.requests.length, 0); assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); }
});

test('local token logout ignores ephemeral credentials and removes only selected local custody', async () => {
  const f = await fixture();
  try {
    success(await invoke(login, { ...f.env, TOKEDEX_TOKEN: first }));
    success(await invoke([...login, '--profile', 'keep'], { ...f.env, TOKEDEX_TOKEN: second }));
    const data = success(await invoke(['auth', 'logout', '--json'], { ...f.env, TOKEDEX_TOKEN: 'invalid token' }));
    assert.equal(data.removed, true); assert.equal(data.remoteRevoked, false); assert.equal(data.profile.name, 'default');
    assert.equal(f.requests.length, 2); assert.deepEqual(await readdir(f.custody), ['keep.json']);
    failure(await invoke(['auth', 'logout'], f.env), 'PROFILE_NOT_FOUND');
    assert.equal(f.requests.length, 2);
  } finally { await f.close(); }
});

test('owner-only permissions, symlinks and unsupported custody are refused without repair', async () => {
  const f = await fixture();
  try {
    success(await invoke(login, { ...f.env, TOKEDEX_TOKEN: first }));
    const path = join(f.custody, 'default.json'); const original = await readFile(path, 'utf8');
    for (const [target, bad, good] of [[f.custody, 0o755, 0o700], [path, 0o644, 0o600]] as const) {
      await chmod(target, bad);
      failure(await invoke(['auth', 'status'], f.env), 'PROFILE_UNSAFE');
      failure(await invoke(login, { ...f.env, TOKEDEX_TOKEN: second }), 'PROFILE_UNSAFE');
      assert.equal((await lstat(target)).mode & 0o777, bad); await chmod(target, good);
    }
    await rm(path); const outside = join(f.directory, 'outside'); await writeFile(outside, original, { mode: 0o600 });
    await symlink(outside, path);
    failure(await invoke(['auth', 'status'], f.env), 'PROFILE_UNSAFE');
    failure(await invoke(['auth', 'logout'], f.env), 'PROFILE_UNSAFE');
    assert.equal(await readFile(outside, 'utf8'), original);
    await rm(path); await writeFile(path, original, { mode: 0o600 });
    const hardlink = join(f.directory, 'linked'); await link(path, hardlink);
    failure(await invoke(['auth', 'status'], f.env), 'PROFILE_UNSAFE');
    await rm(hardlink);
    for (const invalid of ['{sentinel-malformed', JSON.stringify({ version: 1, kind: 'session', origin: f.origin, token: first })]) {
      await writeFile(path, invalid);
      failure(await invoke(['auth', 'status'], f.env), 'PROFILE_INVALID');
      failure(await invoke(['auth', 'logout'], f.env), 'PROFILE_INVALID');
      failure(await invoke(login, { ...f.env, TOKEDEX_TOKEN: second }), 'PROFILE_INVALID');
      assert.equal(await readFile(path, 'utf8'), invalid);
      assert.deepEqual(await readdir(f.custody), ['default.json']);
    }
    await rm(f.custody, { recursive: true }); await symlink(f.directory, f.custody);
    failure(await invoke(['auth', 'status'], f.env), 'PROFILE_UNSAFE');
    assert.equal(f.requests.length, 1);
  } finally { await f.close(); }
});


test('per-profile exclusive locks preserve old state and parallel distinct profiles survive', async () => {
  const f = await fixture();
  try {
    success(await invoke(login, { ...f.env, TOKEDEX_TOKEN: first }));
    const original = await readFile(join(f.custody, 'default.json'), 'utf8');
    const lock = join(f.custody, 'default.lock'); await writeFile(lock, '', { mode: 0o600 });
    failure(await invoke(login, { ...f.env, TOKEDEX_TOKEN: second }), 'PROFILE_LOCKED');
    failure(await invoke(['auth', 'logout'], f.env), 'PROFILE_LOCKED');
    assert.equal(await readFile(join(f.custody, 'default.json'), 'utf8'), original);
    assert.deepEqual((await readdir(f.custody)).sort(), ['default.json', 'default.lock']);
    await rm(lock);
    const results = await Promise.all(['east', 'west'].map((profile) => bin([...login, '--profile', profile], { ...f.env, TOKEDEX_TOKEN: second })));
    results.forEach(success);
    assert.deepEqual((await readdir(f.custody)).sort(), ['default.json', 'east.json', 'west.json']);
    success(await invoke(login, { ...f.env, TOKEDEX_TOKEN: second }));
    assert.equal(JSON.parse(await readFile(join(f.custody, 'default.json'), 'utf8')).token, second);
    assert.deepEqual((await readdir(f.custody)).sort(), ['default.json', 'east.json', 'west.json']);
  } finally { await f.close(); }
});

test('real nonTTY bin reads stdin once, masks before jq and never uses password as bearer', async () => {
  const f = await fixture();
  try {
    success(await bin([...login, '--value-stdin'], f.env, `${first}\n`));
    const status = await bin(['auth', 'status', '--json', '--jq', '[.data | .. | strings | select(contains("sentinel"))]'], { XDG_CONFIG_HOME: f.directory });
    assert.equal(status.code, 0, status.stderr); assert.equal(status.stdout, '[]\n');
    failure(await bin(login, { ...f.env, TOKEDEX_PASSWORD: second }), 'USAGE');
    failure(await bin([...login, '--value-stdin'], f.env, ''), 'CREDENTIAL_REQUIRED');
    failure(await bin([...login, '--value-stdin'], f.env, 'x'.repeat(8195)), 'CREDENTIAL_INPUT_INVALID');
    assert.equal(f.requests.length, 2);
    success(await bin(['auth', 'logout'], { XDG_CONFIG_HOME: f.directory, TOKEDEX_TOKEN: first }));
    assert.deepEqual(await readdir(f.custody), []);
  } finally { await f.close(); }
});


for (const breakGlass of [false, true]) test(`master warning is independent of server breakGlass ${breakGlass}`, async () => {
  const f = await fixture();
  try {
    f.reply({ object: 'principal', kind: 'master', id: null, name: 'Master key', via: 'bearer', breakGlass,
      permissions: [], installPermissions: [] });
    const data = success(await bin(login, { ...f.env, TOKEDEX_TOKEN: first }));
    assert.equal(data.breakGlass, breakGlass);
    assert.equal(data.principal.kind, 'master');
    assert.equal(data.warning, 'Master keys are break-glass credentials, not an escalation fallback.');
  } finally { await f.close(); }
});

for (const action of ['replace', 'logout']) for (const cleanup of ['lock-unlink', 'lock-close', 'lock-stat']) {
  for (const uncertain of [false, true]) test(`committed ${action} preserves outcome after ${cleanup}, sync failure ${uncertain}`, async () => {
    const f = await fixture();
    try {
      success(await invoke(login, { ...f.env, TOKEDEX_TOKEN: first }));
      const result = await faultBin(action === 'replace' ? login : ['auth', 'logout'],
        { ...f.env, TOKEDEX_TOKEN: second }, f.directory, [cleanup, ...(uncertain ? ['commit-sync'] : [])]);
      failure(result, uncertain ? 'PROFILE_COMMIT_UNCERTAIN' : 'PROFILE_COMMITTED_CLEANUP_FAILED');
      assert.equal(result.code, 1);
      assert.match(JSON.parse(result.stderr).error.fix, /lock/iu);
      assert.equal(result.events.filter((event) => event.operation === `fault-${cleanup}`).length, 1);
      const path = join(f.custody, 'default.json');
      if (action === 'replace') assert.equal(JSON.parse(await readFile(path, 'utf8')).token, second);
      else await assert.rejects(lstat(path), { code: 'ENOENT' });
      const remaining = await readdir(f.custody);
      assert.equal(remaining.includes('default.lock'), cleanup !== 'lock-close', 'a close failure must not skip safe lock unlink');
      assert.equal(remaining.some((name) => name.endsWith('.tmp')), false);
    } finally { await f.close(); }
  });
}

test('precommit file-sync failure retains old custody even when lock cleanup also fails', async () => {
  const f = await fixture();
  try {
    success(await invoke(login, { ...f.env, TOKEDEX_TOKEN: first }));
    const path = join(f.custody, 'default.json'); const original = await readFile(path, 'utf8');
    const result = await faultBin(login, { ...f.env, TOKEDEX_TOKEN: second }, f.directory, ['file-sync', 'lock-unlink']);
    failure(result, 'PROFILE_IO');
    assert.equal(await readFile(path, 'utf8'), original);
    assert.equal(result.events.some((event) => event.operation === 'publish'), false);
    assert.match(JSON.parse(result.stderr).error.fix, /lock/iu);
    assert.doesNotMatch(JSON.parse(result.stderr).error.hint, /committed/iu);
    assert.deepEqual((await readdir(f.custody)).sort(), ['default.json', 'default.lock']);
  } finally { await f.close(); }
});

for (const source of ['xdg', 'home']) test(`missing required ${source} root never creates a partial tree`, async () => {
  const f = await fixture();
  try {
    const absent = join(f.directory, 'missing', 'nested');
    const env = { ...f.env, XDG_CONFIG_HOME: source === 'xdg' ? absent : undefined,
      HOME: source === 'home' ? absent : f.directory, TOKEDEX_TOKEN: first };
    for (const args of [login, ['auth', 'logout'], ['auth', 'status']]) {
      const result = await faultBin(args, { ...env, TOKEDEX_TOKEN: args[1] === 'status' ? undefined : first }, f.directory, []);
      failure(result, 'PROFILE_ROOT_MISSING');
      assert.match(JSON.parse(result.stderr).error.fix, /Create|XDG_CONFIG_HOME/u);
      assert.deepEqual(result.events, [], 'a missing required root must not create or sync any part of the path');
    }
    await assert.rejects(lstat(dirname(absent)), { code: 'ENOENT' });
    assert.equal(f.requests.length, 0);
  } finally { await f.close(); }
});

for (const source of ['xdg', 'home']) test(`${source} writes sync only the required root boundary on every mutation`, async () => {
  const f = await fixture();
  try {
    const parent = source === 'xdg' ? join(f.directory, 'existing', 'config') : join(f.directory, '.config');
    if (source === 'xdg') await mkdir(parent, { recursive: true, mode: 0o700 });
    const custody = join(parent, 'tokedex');
    const env = { ...f.env, XDG_CONFIG_HOME: source === 'xdg' ? parent : undefined, TOKEDEX_TOKEN: first };
    const result = await faultBin(login, env, f.directory, []);
    success(result);
    const expected = [...(source === 'home' ? [f.directory] : []), parent, custody];
    assert.deepEqual(result.events.filter((event) => event.operation === 'sync-directory').map((event) => event.path), [...expected, custody]);
    if (source === 'home') {
      assert.equal((await lstat(parent)).mode & 0o777, 0o700);
      const creation = result.events.findIndex((event) => event.operation === 'mkdir' && event.path === parent);
      const barrier = result.events.findIndex((event) => event.operation === 'sync-directory' && event.path === f.directory);
      assert.ok(creation >= 0 && barrier > creation, 'HOME persists the newly created config entry');
    }
    assert.equal((await lstat(custody)).mode & 0o777, 0o700);
    const rootBarrier = result.events.findIndex((event) => event.operation === 'sync-directory' && event.path === parent);
    const custodyCreation = result.events.findIndex((event) => event.operation === 'mkdir' && event.path === custody);
    assert.ok(rootBarrier > custodyCreation, 'the configured root persists the newly created custody entry');
    const fileSync = result.events.findIndex((event) => event.operation === 'sync-file' && event.path.endsWith('.tmp'));
    const publication = result.events.findIndex((event) => event.operation === 'publish');
    const custodyBarrier = result.events.findIndex((event) => event.operation === 'sync-directory' && event.path === custody);
    assert.ok(custodyBarrier > rootBarrier && fileSync > custodyBarrier && publication > fileSync);
    for (const args of [login, ['auth', 'logout']]) {
      const next = await faultBin(args, { ...env, TOKEDEX_TOKEN: second }, f.directory, []);
      success(next);
      assert.deepEqual(next.events.filter((event) => event.operation === 'sync-directory').map((event) => event.path), [...expected, custody]);
    }
  } finally { await f.close(); }
});

test('required roots retain permission and no-symlink validation without repair', async () => {
  const f = await fixture();
  try {
    const target = join(f.directory, 'target'); await mkdir(target, { mode: 0o700 });
    const linked = join(f.directory, 'linked-root'); await symlink(target, linked);
    for (const source of ['xdg', 'home']) {
      const env = { ...f.env, XDG_CONFIG_HOME: source === 'xdg' ? linked : undefined,
        HOME: source === 'home' ? linked : f.directory, TOKEDEX_TOKEN: first };
      failure(await bin(login, env), 'PROFILE_UNSAFE');
      assert.deepEqual(await readdir(target), []);
      const insecure = { ...env, XDG_CONFIG_HOME: source === 'xdg' ? target : undefined, HOME: source === 'home' ? target : f.directory };
      await chmod(target, 0o777);
      failure(await bin(login, insecure), 'PROFILE_UNSAFE');
      assert.equal((await lstat(target)).mode & 0o777, 0o777);
      await chmod(target, 0o700);
    }
    assert.equal(f.requests.length, 0);
  } finally { await f.close(); }
});

for (const source of ['xdg', 'home']) for (const level of [0, 1]) test(`persistent ${source} configured barrier failure ${level} cannot be bypassed by a new process`, async () => {
  const f = await fixture();
  try {
    const parent = source === 'xdg' ? f.directory : join(f.directory, '.config');
    const custody = join(parent, 'tokedex'); const path = join(custody, 'default.json');
    const containers = [...(source === 'home' ? [f.directory] : []), parent, custody];
    const failParent = [parent, custody][level]!;
    const env = { ...f.env, XDG_CONFIG_HOME: source === 'xdg' ? parent : undefined, TOKEDEX_TOKEN: first };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await faultBin(login, env, f.directory, ['parent-sync'], failParent);
      failure(result, 'PROFILE_IO');
      assert.equal(result.code, 1);
      assert.equal(result.events.filter((event) => event.operation === 'fault-parent-sync').length, 1);
      assert.equal(result.events.some((event) => ['publish', 'remove', 'sync-file'].includes(event.operation)), false);
      await assert.rejects(lstat(path), { code: 'ENOENT' });
    }
    const recovered = await faultBin(login, env, f.directory, [], failParent);
    success(recovered);
    const publication = recovered.events.findIndex((event) => event.operation === 'publish');
    for (const container of containers) {
      const barrier = recovered.events.findIndex((event) => event.operation === 'sync-directory' && event.path === container);
      assert.ok(barrier >= 0 && barrier < publication, 'recovery must sync every required root boundary before publication');
    }
    const barriers = recovered.events.filter((event) => event.operation === 'sync-directory').slice(0, containers.length);
    assert.deepEqual(barriers.map((event) => event.path), containers, 'establish barriers from the required root boundary down to custody');
    const original = await readFile(path, 'utf8');
    assert.equal(JSON.parse(original).token, first);
    for (const args of [login, ['auth', 'logout']]) {
      const refused = await faultBin(args, { ...env, TOKEDEX_TOKEN: second }, f.directory, ['parent-sync'], failParent);
      failure(refused, 'PROFILE_IO');
      assert.equal(refused.events.filter((event) => event.operation === 'fault-parent-sync').length, 1);
      assert.equal(refused.events.some((event) => ['publish', 'remove', 'sync-file'].includes(event.operation)), false);
      assert.equal(await readFile(path, 'utf8'), original, 'failed mutation must retain the previous valid custody');
      assert.deepEqual(await readdir(custody), ['default.json']);
    }
  } finally { await f.close(); }
});

test('persistent HOME barrier failure refuses fresh processes, replacement and logout until recovery', async () => {
  const f = await fixture();
  try {
    const parent = join(f.directory, '.config'); const custody = join(parent, 'tokedex');
    const path = join(custody, 'default.json');
    const env = { ...f.env, XDG_CONFIG_HOME: undefined, TOKEDEX_TOKEN: first };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const failed = await faultBin(login, env, f.directory, ['parent-sync'], f.directory);
      failure(failed, 'PROFILE_IO');
      assert.equal(failed.code, 1);
      assert.equal((await lstat(parent)).mode & 0o777, 0o700);
      assert.equal(failed.events.filter((event) => event.operation === 'fault-parent-sync').length, 1);
      assert.deepEqual(failed.events.filter((event) => event.operation === 'sync-directory').map((event) => event.path), [f.directory]);
      assert.equal(failed.events.some((event) => ['publish', 'remove', 'sync-file'].includes(event.operation)), false);
      await assert.rejects(lstat(custody), { code: 'ENOENT' });
    }
    const recovered = await faultBin(login, env, f.directory, []);
    success(recovered);
    assert.deepEqual(recovered.events.filter((event) => event.operation === 'sync-directory').map((event) => event.path), [f.directory, parent, custody, custody]);
    const publication = recovered.events.findIndex((event) => event.operation === 'publish');
    const fileBarrier = recovered.events.findIndex((event) => event.operation === 'sync-file' && event.path.endsWith('.tmp'));
    const lastDirectoryBarrier = recovered.events.findIndex((event) => event.operation === 'sync-directory' && event.path === custody);
    assert.ok(lastDirectoryBarrier >= 0 && fileBarrier > lastDirectoryBarrier && publication > fileBarrier);
    const original = await readFile(path, 'utf8');
    assert.equal(JSON.parse(original).token, first);
    for (const args of [login, ['auth', 'logout']]) {
      const refused = await faultBin(args, { ...env, TOKEDEX_TOKEN: second }, f.directory, ['parent-sync'], f.directory);
      failure(refused, 'PROFILE_IO');
      assert.deepEqual(refused.events.filter((event) => event.operation === 'sync-directory').map((event) => event.path), [f.directory]);
      assert.equal(refused.events.some((event) => ['publish', 'remove', 'sync-file'].includes(event.operation)), false);
      assert.equal(await readFile(path, 'utf8'), original);
      assert.deepEqual(await readdir(custody), ['default.json']);
    }
  } finally { await f.close(); }
});

for (const source of ['xdg', 'home']) test(`${source} readonly status, refused token-file login and dry-run never establish parent barriers`, async () => {
  const f = await fixture();
  try {
    const env = { ...f.env, XDG_CONFIG_HOME: source === 'xdg' ? f.directory : undefined };
    const custody = source === 'xdg' ? f.custody : join(f.directory, '.config', 'tokedex');
    success(await invoke(login, { ...env, TOKEDEX_TOKEN: first }));
    const status = await faultBin(['auth', 'status'], env, f.directory, ['parent-sync'], f.directory);
    success(status);
    assert.equal(status.events.some((event) => event.operation.startsWith('sync-')), false);
    const input = join(f.directory, 'input'); await writeFile(input, second, { mode: 0o600 });
    f.refuse();
    const refused = await faultBin([...login, '--value-file', input], env, f.directory, ['parent-sync'], f.directory);
    failure(refused, 'AUTHENTICATION_FAILED');
    assert.equal(refused.events.some((event) => event.operation.startsWith('sync-')), false);
    const before = f.requests.length;
    for (const args of [[...login, '--value-file', input], ['auth', 'logout']]) {
      const preview = await faultBin([...args, '--dry-run'], env, f.directory, ['parent-sync'], f.directory);
      success(preview);
      assert.deepEqual(preview.events, [], 'the observer must see no custody barriers, creation or publication');
    }
    assert.equal(f.requests.length, before);
    assert.equal(JSON.parse(await readFile(join(custody, 'default.json'), 'utf8')).token, first);
    assert.deepEqual(await readdir(custody), ['default.json']);
  } finally { await f.close(); }
});
