import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { lstatSync, symlinkSync, unlinkSync } from 'node:fs';
import { lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { run } from './main.js';

const bearer = 'synthetic-people-bearer';
const link = 'https://gateway.example.test/#invite=tokedex_iv_synthetic_invitation';
const time = '2026-01-01T00:00:00.000Z';
const actor = { kind: 'master_key', id: null };
const person = { object: 'user', id: 'usr_synthetic', displayName: 'Synthetic Person', email: 'person@example.test',
  emailVerified: false, status: 'active', statusChangedAt: null, breakGlass: false, via: 'invite', createdBy: actor,
  manageable: true, signInManageable: false, assignments: [], createdAt: time };
const invite = { object: 'invite', id: 'inv_synthetic', targetLabel: 'Member', status: 'pending', adminGrade: false,
  target: { role: 'member' }, methods: { password: true, providers: [] }, createdBy: actor,
  email: null, createdAt: time, expiresAt: time, consumedAt: null, consumedBy: null, url: link, innocentEcho: link };
const session = { object: 'session', id: 'ses_synthetic', kind: 'user', method: 'password', createdAt: time,
  authenticatedAt: time, lastSeenAt: time, idleExpiresAt: time, absoluteExpiresAt: time, stepUpUntil: null,
  client: { agent: null, ipPrefix: null } };
const create = ['invites', 'create', '--target', '{"role":"member"}'];
const regenerate = ['invites', 'regenerate', '--id', 'inv_synthetic'];
async function invoke(args: string[], env: Readonly<Record<string, string | undefined>>, binary = false) {
  if (binary) return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [new URL('../bin.mjs', import.meta.url).pathname, ...args], { env, stdio: 'pipe' });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (text) => { stdout += String(text); }); child.stderr.on('data', (text) => { stderr += String(text); });
    child.on('error', reject); child.on('close', (code) => { resolve({ code: code ?? 1, stdout, stderr }); }); child.stdin.end();
  });
  let stdout = ''; let stderr = '';
  const code = await run(args, { stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; } }, env);
  return { code, stdout, stderr };
}

// Observe actual public-binary filesystem calls in a fresh process, before any
// command import. Unlike fs.watch, no delayed parent-process setup events can
// enter the trace. Faults alter only this process's synthetic destination.
async function observedBin(args: string[] | null, env: Readonly<Record<string, string | undefined>>, directory: string,
  fault?: { path: string; kind: string }) {
  const trace = join(directory, 'filesystem-trace.json');
  const script = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const config = ${JSON.stringify({ directory, trace, fault })};
    const names = ['openSync', 'closeSync', 'lstatSync', 'readSync', 'writeFileSync', 'unlinkSync', 'fsyncSync'];
    const original = Object.fromEntries(names.map(name => [name, fs[name]]));
    const descriptors = new Map(), events = [];
    const record = (operation, path) => {
      if (path === config.directory || path.startsWith(config.directory + '/')) events.push({ operation, path });
    };
    fs.openSync = (path, ...rest) => {
      record('open', String(path));
      const fd = original.openSync(path, ...rest); descriptors.set(fd, String(path)); return fd;
    };
    fs.closeSync = fd => { try { return original.closeSync(fd); } finally { descriptors.delete(fd); } };
    fs.lstatSync = (path, ...rest) => { record('stat', String(path)); return original.lstatSync(path, ...rest); };
    fs.readSync = (fd, ...rest) => { record('read', descriptors.get(fd) ?? ''); return original.readSync(fd, ...rest); };
    fs.unlinkSync = path => { record('unlink', String(path)); return original.unlinkSync(path); };
    let wrote = false;
    const fail = () => { throw Object.assign(new Error('synthetic filesystem fault'), { code: 'ENOSPC' }); };
    fs.writeFileSync = (file, data, ...rest) => {
      const path = typeof file === 'number' ? descriptors.get(file) ?? '' : String(file);
      record('write', path);
      if (path !== config.fault?.path) return original.writeFileSync(file, data, ...rest);
      wrote = true;
      if (config.fault.kind.startsWith('partial')) {
        original.writeFileSync(file, Buffer.from(data).subarray(0, 12));
        if (config.fault.kind.startsWith('partial-replace')) {
          fs.renameSync(path, path + '.partial');
          if (config.fault.kind.endsWith('symlink')) fs.symlinkSync(path + '.target', path);
          else original.writeFileSync(path, 'synthetic-replacement', { mode: 0o600 });
        }
        fail();
      }
      const result = original.writeFileSync(file, data, ...rest);
      if (config.fault.kind === 'complete-throw') fail();
      return result;
    };
    fs.fsyncSync = fd => {
      const path = descriptors.get(fd) ?? ''; record('sync', path);
      if (wrote && ((config.fault?.kind === 'file-sync' && path === config.fault.path) ||
        (config.fault?.kind === 'directory-sync' && path === config.directory))) fail();
      return original.fsyncSync(fd);
    };
    syncBuiltinESMExports();
    try {
      const args = ${JSON.stringify(args)};
      if (args !== null) {
        process.argv = [process.execPath, ${JSON.stringify(new URL('../bin.mjs', import.meta.url).pathname)}, ...args];
        await import(${JSON.stringify(new URL('../bin.mjs', import.meta.url).href)});
      }
    } finally {
      Object.assign(fs, original); syncBuiltinESMExports();
      fs.writeFileSync(config.trace, JSON.stringify(events), { mode: 0o600 });
    }
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env, stdio: 'pipe' });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (text) => { stdout += String(text); }); child.stderr.on('data', (text) => { stderr += String(text); });
  child.stdin.end();
  const timer = setTimeout(() => { child.kill(); }, 10_000);
  try {
    const code = await new Promise<number>((resolve, reject) => {
      child.on('error', reject); child.on('close', (code) => { resolve(code ?? 1); });
    });
    const events = JSON.parse(await readFile(trace, 'utf8')) as { operation: string; path: string }[];
    return { code, stdout, stderr, events };
  } finally { clearTimeout(timer); await rm(trace, { force: true }); }
}
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'cli-people-'));
  const requests: { method: string | undefined; path: string | undefined; body: unknown }[] = [];
  let reply: unknown = person; let status = 200; let beforeReply = () => {};
  const server = createServer((req, res) => void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    requests.push({ method: req.method, path: req.url, body: raw ? JSON.parse(raw) : null });
    beforeReply();
    res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(reply));
  })());
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  return { directory, requests, env: { TOKEDEX_HOST: `http://127.0.0.1:${address.port}`, TOKEDEX_TOKEN: bearer,
    HOME: directory, XDG_CONFIG_HOME: directory, PATH: process.env.PATH },
  reply: (value: unknown, code = 200) => { reply = value; status = code; },
  beforeReply: (fn: () => void) => { beforeReply = fn; },
  close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => { server.close(() => { resolve(); }); }); await rm(directory, { recursive: true, force: true }); } };
}
function data(result: { code: number; stdout: string; stderr: string }) {
  assert.equal(result.code, 0, result.stderr); assert.equal(result.stderr, '');
  assert.doesNotMatch(result.stdout, /tokedex_iv_|#invite|synthetic-people-bearer/u);
  return JSON.parse(result.stdout).data;
}


const writes: { args: string[]; method: string; path: string; body: unknown }[] = [
  { args: ['users', 'role', '--id', person.id, '--role-id', 'member'], method: 'PUT', path: '/control/v1/users/usr_synthetic/role-assignments',
    body: { assignments: [{ role: 'member', scope: {} }], places: [{}] } },
  { args: ['users', 'role', '--id', person.id, '--role-id', 'workspace_viewer', '--workspace-id', 'ws_synthetic'], method: 'PUT', path: '/control/v1/users/usr_synthetic/role-assignments',
    body: { assignments: [{ role: 'workspace_viewer', scope: { workspaceId: 'ws_synthetic' } }], places: [{ workspaceId: 'ws_synthetic' }] } },
  { args: ['users', 'disable', '--id', person.id], method: 'POST', path: '/control/v1/users/usr_synthetic/disable', body: {} },
  { args: ['users', 'enable', '--id', person.id], method: 'POST', path: '/control/v1/users/usr_synthetic/enable', body: {} },
  { args: ['users', 'remove', '--id', person.id], method: 'POST', path: '/control/v1/users/usr_synthetic/deprovision', body: null },
  { args: [...create, '--token-file', '/unavailable/custody'], method: 'POST', path: '/control/v1/invites', body: { target: { role: 'member' } } },
  { args: [...regenerate, '--secretless'], method: 'POST', path: '/control/v1/invites/inv_synthetic/regenerate', body: {} },
  { args: ['invites', 'revoke', '--id', invite.id], method: 'DELETE', path: '/control/v1/invites/inv_synthetic', body: null },
  { args: ['sessions', 'revoke', '--id', 'ses_synthetic'], method: 'DELETE', path: '/control/v1/sessions/ses_synthetic', body: null },
  { args: ['sessions', 'revoke', '--all'], method: 'DELETE', path: '/control/v1/sessions', body: null },
  { args: ['sessions', 'revoke', '--user-id', person.id, '--all'], method: 'DELETE', path: '/control/v1/users/usr_synthetic/sessions', body: null },
  { args: ['sessions', 'revoke', '--user-id', person.id, '--id', 'ses_synthetic'], method: 'DELETE', path: '/control/v1/users/usr_synthetic/sessions/ses_synthetic', body: null },
];
test('every people write dry-run previews method/path/body with zero effects or custody reads', async () => {
  const f = await fixture();
  try {
    for (const { args, ...request } of writes) {
      const output = data(await invoke([...args, '--dry-run', '--json'], { ...f.env, TOKEDEX_TOKEN: undefined, XDG_CONFIG_HOME: '/unavailable' }, true));
      assert.equal(output.preview.applied, false); assert.equal(output.preview.authoritative, false);
      assert.equal(output.preview.basis, 'unavailable'); assert.deepEqual(output.preview.diff, { before: null, after: null });
      assert.deepEqual(output.preview.request, request);
      assert.doesNotMatch(JSON.stringify(output), /unavailable\/custody/u);
    }
    assert.deepEqual(f.requests, []); assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); }
});

test('session-only removal, own session listing and every session revocation refuse without authentication or requests', async () => {
  const f = await fixture();
  try {
    for (const args of [['users', 'remove', '--id', person.id], ['sessions', 'list'],
      ['sessions', 'revoke', '--id', 'ses_synthetic'], ['sessions', 'revoke', '--all'],
      ['sessions', 'revoke', '--user-id', person.id, '--id', 'ses_synthetic'],
      ['sessions', 'revoke', '--user-id', person.id, '--all']]) {
      const result = await invoke([...args, '--json'], { ...f.env, TOKEDEX_TOKEN: undefined });
      assert.equal(result.code, 7); assert.equal(JSON.parse(result.stderr).error.code, 'SESSION_REQUIRED'); assert.equal(result.stdout, '');
    }
    assert.deepEqual(f.requests, []); assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); }
});

test('sessions namespace help distinguishes implemented named-user listing from unavailable session-only actions', async () => {
  const result = await invoke(['sessions', '--help'], {}, true);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /List a named person's sessions with --user-id and install-wide users\.read/u);
  assert.match(result.stdout, /Own-session listing and every revocation route require an interactive dashboard session/u);
  assert.doesNotMatch(result.stdout, /Runtime execution is not implemented/u);
  const machine = await invoke(['sessions', 'list', '--help', '--json'], {}, true);
  assert.equal(machine.code, 0, machine.stderr);
  assert.deepEqual(JSON.parse(machine.stdout).data.operation, {
    id: 'sessions.list', effect: 'read', target: 'http', availability: 'implemented',
    http: { kind: 'fixed', routes: ['GET /control/v1/users/:userId/sessions'] },
  });
});


test('invitations reserve exclusive 0600 link custody before mint, or explicitly discard without a gateway secretless flag', async () => {
  const f = await fixture();
  try {
    f.reply(invite, 201);
    for (const [index, args] of [create, regenerate].entries()) {
      f.reply(index === 0 ? invite : { ...invite, id: 'inv_replacement', replaces: invite.id }, 201);
      const path = join(f.directory, `invite-${index}`);
      const output = data(await invoke([...args, '--token-file', path, '--json'], f.env));
      assert.equal(await readFile(path, 'utf8'), `${link}\n`); assert.equal((await lstat(path)).mode & 0o777, 0o600);
      assert.deepEqual(output.delivery, { delivered: true, destination: 'token-file' }); assert.equal(output.invite.url, '█');
      assert.equal(output.invite.innocentEcho, '█');
      const result = await invoke([...args, '--token-file', path, '--json'], f.env);
      assert.equal(result.code, 1); assert.equal(JSON.parse(result.stderr).error.code, 'TOKEN_FILE_UNAVAILABLE');
      assert.equal(f.requests.length, index + 1);
    }
    const output = data(await invoke([...create, '--secretless', '--json'], f.env));
    assert.deepEqual(output.delivery, { delivered: false, destination: 'none' });
    assert.deepEqual(f.requests.map((r) => r.body), [{ target: { role: 'member' } }, {}, { target: { role: 'member' } }]);
  } finally { await f.close(); }
});

test('invitation echo scrubbing precedes JSON selection, jq and post-write fallback in the public binary', async () => {
  const f = await fixture();
  try {
    f.reply(invite, 201);
    for (const flags of [[], ['--json=invite'], ['--json', '--jq', '.data'], ['--json', '--jq', '., error("private")']]) {
      const result = await invoke([...create, '--secretless', ...flags], f.env, true);
      assert.doesNotMatch(result.stdout + result.stderr, /tokedex_iv_|#invite|synthetic-people-bearer/u);
      assert.equal(result.code, flags.includes('., error("private")') ? 1 : 0, result.stderr);
      if (result.code === 1) assert.equal(JSON.parse(result.stderr).error.code, 'CHANGE_APPLIED_JQ_FAILED');
    }
  } finally { await f.close(); }
});

test('invalid input has zero effects and safe first-account and authorization errors never echo gateway details', async () => {
  const f = await fixture();
  try {
    for (const args of [[...create], [...create, '--secretless', '--token-file', join(f.directory, 'new')],
      ['users', 'show', '--id', '../bad'], ['users', 'role', '--id', person.id, '--role-id', 'tokedex_iv_secret'],
      ['invites', 'create', '--target', '{"unexpected":true}', '--secretless'], [...create, '--secretless', '--expires-in-hours', '0'],
      ['sessions', 'revoke']]) {
      assert.equal((await invoke([...args, '--json'], f.env)).code, 2);
    }
    assert.deepEqual(f.requests, []); assert.deepEqual(await readdir(f.directory), []);
    f.reply({ error: { code: 'first_account_required', message: link } }, 409);
    const result = await invoke([...create, '--secretless', '--json'], f.env);
    assert.equal(result.code, 6); assert.equal(JSON.parse(result.stderr).error.code, 'FIRST_ACCOUNT_REQUIRED');
    assert.match(result.stderr, /dashboard/u); assert.doesNotMatch(result.stderr, /#invite|tokedex_iv_/u);
    f.reply({ error: { code: 'permission_denied', message: link } }, 403);
    const refused = await invoke(['users', 'disable', '--id', person.id, '--json'], f.env);
    assert.equal(refused.code, 4); assert.equal(JSON.parse(refused.stderr).error.code, 'FORBIDDEN');
  } finally { await f.close(); }
});

for (const [name, email] of [
  ['empty domain label', 'bad@example..test'],
  ['overlength normalized address', `${'a'.repeat(242)}@example.test`],
  ['local control character', 'bad\u0001@example.test'],
  ['domain control character', 'bad@exam\u0001ple.test'],
] as const) {
  test(`invalid invitation recipient (${name}) precedes requests, reservation attempts and profile custody`, async () => {
    const f = await fixture();
    // These public failure sentinels distinguish an attempted preflight from
    // no access at all, including a reservation that creates no file.
    const existing = join(f.directory, 'existing');
    await writeFile(existing, 'unchanged', { mode: 0o600 });
    await symlink(f.directory, join(f.directory, 'tokedex'));
    const profileEnv = { ...f.env, TOKEDEX_TOKEN: undefined };
    f.reply({ error: { code: 'validation_failed' } }, 400);
    try {
      const noCli = await observedBin(null, f.env, f.directory);
      assert.equal(noCli.code, 0); assert.deepEqual(noCli.events, [], 'setup alone is outside the observation boundary');
      for (const [env, path] of [[f.env, join(f.directory, 'new')], [f.env, existing], [profileEnv, existing]] as const) {
        const result = await observedBin([...create, '--email', email, '--token-file', path, '--json'], env, f.directory);
        assert.deepEqual(result.events, [], 'invalid input attempts neither reservation nor profile access');
        assert.equal(result.code, 2, result.stderr);
        assert.equal(JSON.parse(result.stderr).error.hint, 'Invalid recipient email address.');
        assert.equal(result.stdout, '');
      }
      assert.deepEqual(f.requests, []);
      const reservationControl = await observedBin([...create, '--email', 'valid@example.test', '--token-file', existing, '--json'], f.env, f.directory);
      assert.equal(JSON.parse(reservationControl.stderr).error.code, 'TOKEN_FILE_UNAVAILABLE');
      assert.ok(reservationControl.events.some((event) => event.operation === 'open' && event.path === existing));
      const profileControl = await observedBin([...create, '--email', 'valid@example.test', '--token-file', existing, '--json'], profileEnv, f.directory);
      assert.equal(JSON.parse(profileControl.stderr).error.code, 'PROFILE_UNSAFE');
      assert.ok(profileControl.events.some((event) => event.operation === 'stat' && event.path === join(f.directory, 'tokedex')));
      assert.equal(await readFile(existing, 'utf8'), 'unchanged');
      assert.deepEqual(f.requests, []);
      const path = join(f.directory, 'transient');
      const transient = await observedBin([...create, '--email', 'valid@example.test', '--token-file', path, '--json'], f.env, f.directory);
      assert.equal(transient.code, 2); assert.equal(f.requests.length, 1, 'positive control reaches the synthetic 400');
      assert.ok(transient.events.some((event) => event.operation === 'open' && event.path === path));
      assert.ok(transient.events.some((event) => event.operation === 'unlink' && event.path === path), 'observer detects transient reservation cleanup');
      await assert.rejects(lstat(path), { code: 'ENOENT' });
    } finally { await f.close(); }
  });
}


test('list and revoke invitations and list user sessions use real methods and mask all response aliases before projection', async () => {
  const f = await fixture();
  try {
    f.reply({ object: 'list', data: [invite], secret: 'synthetic-hidden-alias' });
    const listed = data(await invoke(['invites', 'list', '--json'], f.env));
    assert.equal(listed.invites[0].url, '█');
    f.reply({ ...invite, status: 'revoked' });
    assert.equal(data(await invoke(['invites', 'revoke', '--id', invite.id, '--json'], f.env)).invite.status, 'revoked');
    const aliased = { ...session, agent: 'synthetic-hidden-alias', innocuous: bearer };
    f.reply({ object: 'list', data: [aliased], secret: 'synthetic-hidden-alias' });
    assert.deepEqual(data(await invoke(['sessions', 'list', '--user-id', person.id, '--json'], f.env)), {
      sessions: [{ ...aliased, agent: '█', innocuous: '█' }],
    });
    assert.deepEqual(f.requests, [
      { method: 'GET', path: '/control/v1/invites', body: null },
      { method: 'DELETE', path: '/control/v1/invites/inv_synthetic', body: null },
      { method: 'GET', path: '/control/v1/users/usr_synthetic/sessions', body: null },
    ]);
  } finally { await f.close(); }
});

test('masked links and accepted malformed metadata never claim undelivered links are retained', async () => {
  const f = await fixture();
  try {
    for (const [index, url] of ['█', null, 'https://gateway.example.test/#invite=█'].entries()) {
      f.reply({ ...invite, url }, 201);
      const result = await invoke([...create, '--token-file', join(f.directory, `masked-${index}`), '--json'], f.env);
      assert.equal(result.code, 1); assert.equal(result.stdout, '');
      assert.equal(JSON.parse(result.stderr).error.code, 'INVITE_CREATED_DELIVERY_FAILED');
      assert.match(result.stderr, /Do not repeat/u); assert.deepEqual(await readdir(f.directory), []);
    }
    f.reply({ ...invite, id: null }, 201);
    const path = join(f.directory, 'retained');
    const result = await invoke([...create, '--token-file', path, '--json'], f.env);
    assert.equal(result.code, 1); assert.equal(JSON.parse(result.stderr).error.code, 'INVITE_CREATED_RESPONSE_INVALID');
    assert.equal(await readFile(path, 'utf8'), `${link}\n`);
    assert.equal(f.requests.length, 4);
  } finally { await f.close(); }
});

test('link custody preflight and post-mint replacement fail without overwrite, retry or stdout fallback', async () => {
  const f = await fixture(); const path = join(f.directory, 'new-link'); const target = join(f.directory, 'target');
  try {
    await writeFile(target, 'synthetic-original', { mode: 0o600 });
    await symlink(target, path);
    assert.equal((await invoke([...create, '--token-file', path, '--json'], f.env)).code, 1);
    assert.deepEqual(f.requests, []); unlinkSync(path);
    f.reply(invite, 201);
    f.beforeReply(() => {
      assert.equal(lstatSync(path).mode & 0o777, 0o600, 'reserved before dispatch');
      unlinkSync(path); symlinkSync(target, path);
    });
    const result = await invoke([...create, '--token-file', path, '--json'], f.env);
    assert.equal(result.code, 1); assert.equal(JSON.parse(result.stderr).error.code, 'INVITE_CREATED_DELIVERY_FAILED');
    assert.equal(result.stdout, ''); assert.equal(await readFile(target, 'utf8'), 'synthetic-original'); assert.equal(f.requests.length, 1);
    assert.doesNotMatch(result.stderr, /#invite|tokedex_iv_/u);
  } finally { await f.close(); }
});

test('write refusal and uncertain server failure remove only an unused reservation and never retry', async () => {
  const f = await fixture();
  try {
    for (const status of [403, 500]) {
      f.reply({ error: { code: 'permission_denied', message: link } }, status);
      const result = await invoke([...create, '--token-file', join(f.directory, 'new'), '--json'], f.env);
      assert.equal(result.code, status === 403 ? 4 : 7); assert.equal(result.stdout, '');
      assert.doesNotMatch(result.stderr, /#invite|tokedex_iv_/u);
      if (status === 500) assert.match(result.stderr, /outcome may be unknown/u);
      assert.deepEqual(await readdir(f.directory), []);
    }
    assert.equal(f.requests.length, 2);
  } finally { await f.close(); }
});

test('public binary people writes preflight output selection and jq before requests or custody effects', async () => {
  const f = await fixture();
  try {
    for (const flags of [['--json=url'], ['--json', '--jq', 'invalid(']]) {
      const result = await invoke([...create, '--token-file', join(f.directory, 'new'), ...flags], f.env, true);
      assert.equal(result.code, 2); assert.equal(result.stdout, '');
    }
    assert.deepEqual(f.requests, []); assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); }
});

test('people output fails closed at masking limits and malformed read responses never reach stdout', async () => {
  const f = await fixture();
  try {
    let deep: unknown = link;
    for (let index = 0; index < 40; index++) deep = { nested: deep };
    f.reply({ ...person, extra: deep });
    assert.deepEqual(data(await invoke(['users', 'show', '--id', person.id, '--json'], f.env)), {
      notice: 'Output withheld by the CLI masking safety limit.',
    });
    const results = [];
    for (const [args, reply] of [
      [['users', 'list'], { object: 'list', data: [person], page: null }],
      [['users', 'show', '--id', person.id], { ...person, status: { toString: null } }],
      [['users', 'show', '--id', person.id], { ...person, assignments: 'not-an-array', emailVerified: 'yes' }],
      [['users', 'show', '--id', person.id], { ...person, status: 'unexpected' }],
      [['users', 'show', '--id', person.id], { ...person, displayName: '' }],
      [['users', 'show', '--id', person.id], { ...person, email: '' }],
      [['users', 'list'], { object: 'list', data: [{ ...person, id: '' }], page: { hasMore: false, next: null } }],
      [['users', 'show', '--id', person.id], { ...person, assignments: [{ id: 'rol_synthetic', role: 'member', scope: false }] }],
      [['invites', 'list'], { object: 'list', data: [{ ...invite, status: 'unexpected' }] }],
      [['invites', 'list'], { object: 'list', data: [{ ...invite, target: 17, adminGrade: 'no', expiresAt: [] }] }],
      [['invites', 'list'], { object: 'list', data: [{ ...invite, target: { ...invite.target, accessEndsAt: 42 } }] }],
      [['invites', 'list'], { object: 'list', data: [{ ...invite, target: { ...invite.target, accessEndsAt: 'not-a-time' } }] }],
      [['invites', 'list'], { object: 'list', data: [{ ...invite, createdAt: '2099-01-01T00:00' }] }],
      [['sessions', 'list', '--user-id', person.id], { object: 'list', data: [1] }],
      [['sessions', 'list', '--user-id', person.id], { object: 'list', data: [{ id: 'ses_probe' }] }],
      [['sessions', 'list', '--user-id', person.id], { object: 'list', data: [{ ...session, object: 'invoice', createdAt: 42, client: false }] }],
      [['sessions', 'list', '--user-id', person.id], { object: 'list', data: [{ ...session, id: 42 }] }],
      [['sessions', 'list', '--user-id', person.id], { object: 'list', data: [{ ...session, id: '' }] }],
      [['sessions', 'list', '--user-id', person.id], { object: 'list', data: [{ ...session, client: { agent: false, ipPrefix: null } }] }],
    ] as const) {
      f.reply(reply);
      const result = await invoke([...args, '--json'], f.env, true);
      results.push({ exit: result.code, code: result.stderr ? JSON.parse(result.stderr).error.code : null, output: result.stdout !== '' });
    }
    assert.deepEqual(results, Array.from({ length: 19 }, () => ({ exit: 7, code: 'INVALID_RESPONSE', output: false })));
  } finally { await f.close(); }
});

test('users pagination rejects bad cursors and contradictory truncation metadata as response errors', async () => {
  const f = await fixture();
  try {
    const results = [];
    for (const page of [{ hasMore: true, next: '../bad cursor?limit=999' }, { hasMore: true, next: null },
      { hasMore: false, next: 'usr_next' }, { hasMore: true, next: 17 }, { hasMore: true, next: '' }, { hasMore: true, next: 'a'.repeat(129) }]) {
      f.reply({ object: 'list', data: [person], page });
      const result = await invoke(['users', 'list', '--json'], f.env, true);
      results.push({ exit: result.code, code: result.stderr ? JSON.parse(result.stderr).error.code : null, output: result.stdout !== '' });
    }
    assert.deepEqual(results, Array.from({ length: 6 }, () => ({ exit: 7, code: 'INVALID_RESPONSE', output: false })));
    f.reply({ object: 'list', data: [person], page: { hasMore: true, next: 'usr_next' } });
    assert.deepEqual(data(await invoke(['users', 'list', '--json'], f.env, true)), { users: [person], hasMore: true, nextCursor: 'usr_next' });
  } finally { await f.close(); }
});

test('accepted malformed people writes report applied-but-invalid without discarding delivered invitation custody', async () => {
  const f = await fixture();
  try {
    f.reply({ ...person, assignments: 42 });
    const role = await invoke(['users', 'role', '--id', person.id, '--role-id', 'member', '--json'], f.env, true);
    f.reply({ ...invite, target: 17, adminGrade: 'no', expiresAt: [] }, 201);
    const path = join(f.directory, 'retained');
    const minted = await invoke([...create, '--token-file', path, '--json'], f.env, true);
    assert.equal(await readFile(path, 'utf8'), `${link}\n`);
    assert.deepEqual([role, minted].map((result) => ({ exit: result.code,
      code: result.stderr ? JSON.parse(result.stderr).error.code : null, output: result.stdout !== '' })), [
      { exit: 1, code: 'CHANGE_APPLIED_RESPONSE_INVALID', output: false },
      { exit: 1, code: 'INVITE_CREATED_RESPONSE_INVALID', output: false },
    ]);
    for (const result of [role, minted]) { assert.match(result.stderr, /Inspect gateway state/u); assert.doesNotMatch(result.stderr, /tokedex_iv_|#invite/u); }
  } finally { await f.close(); }
});


test('invitation input preflight rejects zoneless access ends, excess lifetimes and credential-shaped fields before custody', async () => {
  const f = await fixture();
  try {
    for (const args of [
      ['invites', 'create', '--target', '{"workspaceId":"ws_synthetic","role":"viewer","accessEndsAt":"2099-01-01T00:00"}', '--secretless'],
      [...create, '--expires-in-hours', '169', '--secretless'],
      ['users', 'show', '--id', 'tokedex_iv_synthetic'],
    ]) {
      const result = await observedBin([...args, '--json'], { ...f.env, TOKEDEX_TOKEN: undefined }, f.directory);
      assert.equal(result.code, 2, result.stderr); assert.deepEqual(result.events, []);
    }
    assert.equal(f.requests.length, 0);
    f.reply(invite, 201);
    const target = { workspaceId: 'ws_synthetic', role: 'viewer', accessEndsAt: '2099-01-01T00:00:00+05:00' };
    data(await invoke(['invites', 'create', '--target', JSON.stringify(target), '--secretless', '--json'], f.env, true));
    assert.deepEqual(f.requests[0]?.body, { target });
  } finally { await f.close(); }
});

test('invalid minted links distinguish custody failure from secretless invalid response without fallback', async () => {
  const f = await fixture();
  try {
    const results = [];
    for (const url of ['https://user:password@gateway.example.test/#invite=tokedex_iv_synthetic',
      'https://gateway.example.test/path#invite=tokedex_iv_synthetic', 'https://gateway.example.test/?q=1#invite=tokedex_iv_synthetic', null]) {
      f.reply({ ...invite, url }, 201);
      for (const flags of [['--token-file', join(f.directory, 'new')], ['--secretless']]) {
        const result = await invoke([...create, ...flags, '--json'], f.env, true);
        assert.equal(result.code, 1); assert.equal(result.stdout, ''); assert.doesNotMatch(result.stderr, /tokedex_iv_|#invite|user:password/u);
        if (flags.includes('--secretless')) assert.match(result.stderr, /No link was retained \(--secretless\)/u);
        results.push(JSON.parse(result.stderr).error.code);
      }
    }
    assert.deepEqual(results, Array.from({ length: 4 }, () => ['INVITE_CREATED_DELIVERY_FAILED', 'INVITE_CREATED_RESPONSE_INVALID']).flat());
    assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); }
});

test('accepted mint replies rejected by transport retain no file and explain inspection and revocation without retry', async () => {
  const f = await fixture();
  try {
    for (const reply of [undefined, { padding: 'x'.repeat(1024 * 1024) }]) {
      f.reply(reply, 201);
      for (const args of [create, regenerate]) {
        const path = join(f.directory, 'unreadable');
        const result = await invoke([...args, '--token-file', path, '--json'], f.env, true);
        assert.equal(result.code, 1, result.stderr); assert.equal(result.stdout, '');
        assert.equal(JSON.parse(result.stderr).error.code, 'INVITE_CREATED_RESPONSE_INVALID');
        assert.match(result.stderr, /No link was retained/u); assert.match(result.stderr, /Inspect gateway invitation state and revoke/u);
        assert.match(result.stderr, /Do not repeat the write blindly/u); assert.doesNotMatch(result.stderr, /tokedex_iv_|#invite/u);
        await assert.rejects(lstat(path), { code: 'ENOENT' });
      }
    }
    assert.equal(f.requests.length, 4, 'each accepted mint is attempted exactly once');
  } finally { await f.close(); }
});

for (const noun of ['invites', 'api-keys']) for (const fault of ['partial', 'complete-throw', 'file-sync', 'directory-sync', 'partial-replace-file', 'partial-replace-symlink']) {
  test(`${noun} public token-file custody handles ${fault} without retry or secret fallback`, async () => {
    const f = await fixture(); const path = join(f.directory, 'destination');
    const token = 'synthetic-issued-credential';
    const expected = `${noun === 'invites' ? link : token}\n`;
    try {
      await writeFile(`${path}.target`, 'synthetic-replacement', { mode: 0o600 });
      f.reply(noun === 'invites' ? invite : { object: 'inference_key', id: 'key-synthetic', name: 'Build', status: 'active',
        allowedModels: null, createdAt: time, expiresAt: null, token }, 201);
      const args = noun === 'invites' ? create : ['api-keys', 'create', '--name', 'Build', '--all-models'];
      const result = await observedBin([...args, '--token-file', path, '--json'], f.env, f.directory, { path, kind: fault });
      assert.equal(result.code, 1, result.stderr); assert.equal(result.stdout, '');
      assert.equal(JSON.parse(result.stderr).error.code, noun === 'invites' ? 'INVITE_CREATED_DELIVERY_FAILED' : 'KEY_CREATED_DELIVERY_FAILED');
      assert.doesNotMatch(result.stderr, /tokedex_iv_|#invite|synthetic-issued/u);
      assert.match(result.stderr, /Do not repeat|blindly/u); assert.equal(f.requests.length, 1);
      assert.ok(result.events.some((event) => event.operation === 'write' && event.path === path), 'fault reached actual delivery');
      if (fault === 'partial') {
        await assert.rejects(lstat(path), { code: 'ENOENT' });
        assert.ok(result.events.some((event) => event.operation === 'unlink' && event.path === path));
      } else if (fault.startsWith('partial-replace')) {
        assert.equal(await readFile(path, 'utf8'), 'synthetic-replacement');
        assert.equal((await lstat(path)).isSymbolicLink(), fault.endsWith('symlink'));
        assert.equal(await readFile(`${path}.partial`, 'utf8'), expected.slice(0, 12));
        assert.ok(!result.events.some((event) => event.operation === 'unlink' && event.path === path));
      } else {
        assert.equal(await readFile(path, 'utf8'), expected, 'complete-but-unconfirmed custody is preserved');
        assert.equal((await lstat(path)).mode & 0o777, 0o600);
        assert.ok(!result.events.some((event) => event.operation === 'unlink' && event.path === path));
      }
    } finally { await f.close(); }
  });
}

test('public CLI reaches an assembled disposable gateway: raw invitation custody, people writes and server authorization', async () => {
  const { accessHarness, MASTER_TOKEN, ADMIN_USER, MEMBER_USER, DEFAULT_WORKSPACE_ID, PROJECT_WORKSPACE,
    bearer: gatewayBearer, signIn, mintManagementKey } =
    await import('../../gateway/src/access/control-plane.fixtures.js');
  const harness = await accessHarness({ dashboardAssets: { html: '<!doctype html><title>Synthetic dashboard</title>' } });
  const directory = await mkdtemp(join(tmpdir(), 'cli-people-gateway-'));
  const requests: { method: string; path: string; status: number }[] = [];
  const mintedLinks: string[] = [];
  const server = createServer((req, res) => void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString('utf8');
    const response = await harness.request(req.url!, { method: req.method!, headers: {
      authorization: req.headers.authorization ?? '', 'content-type': 'application/json',
    }, ...(body ? { body } : {}) });
    const raw = await response.text();
    requests.push({ method: req.method!, path: req.url!, status: response.status });
    if (response.status === 201 && req.url?.startsWith('/control/v1/invites')) {
      const value = JSON.parse(raw) as { url: string };
      assert.match(value.url, /^http:\/\/gateway\.test\/#invite=tokedex_iv_/u, 'assembled gateway reveals a RAW link, not a masked value');
      mintedLinks.push(value.url);
    }
    res.writeHead(response.status, { 'content-type': 'application/json' }); res.end(raw);
  })());
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const env = { TOKEDEX_HOST: `http://127.0.0.1:${address.port}`, TOKEDEX_TOKEN: MASTER_TOKEN,
    HOME: directory, XDG_CONFIG_HOME: directory, PATH: process.env.PATH };
  try {
    const users = data(await invoke(['users', 'list', '--json'], env, true));
    assert.ok(users.users.some((user: { id: string }) => user.id === MEMBER_USER));
    assert.equal(data(await invoke(['users', 'show', '--id', MEMBER_USER, '--json'], env, true)).user.id, MEMBER_USER);
    // Three places: the seeded install membership and Default developer role,
    // plus a second workspace assignment established through the public CLI.
    data(await invoke(['users', 'role', '--id', MEMBER_USER, '--role-id', 'workspace_viewer', '--workspace-id', PROJECT_WORKSPACE, '--json'], env, true));
    const before = data(await invoke(['users', 'show', '--id', MEMBER_USER, '--json'], env, true)).user;
    type Assignment = { role: string; scope: { workspaceId?: string } };
    const selected = (assignment: Assignment) => assignment.scope.workspaceId === DEFAULT_WORKSPACE_ID;
    assert.deepEqual(before.assignments.map(({ role, scope }: Assignment) => ({ role, scope })), [
      { role: 'member', scope: {} },
      { role: 'workspace_developer', scope: { workspaceId: DEFAULT_WORKSPACE_ID } },
      { role: 'workspace_viewer', scope: { workspaceId: PROJECT_WORKSPACE } },
    ]);
    const changed = data(await invoke(['users', 'role', '--id', MEMBER_USER, '--role-id', 'workspace_viewer', '--workspace-id', DEFAULT_WORKSPACE_ID, '--json'], env, true)).user;
    assert.deepEqual(changed.assignments.filter(selected).map(({ role, scope }: Assignment) => ({ role, scope })), [
      { role: 'workspace_viewer', scope: { workspaceId: DEFAULT_WORKSPACE_ID } },
    ]);
    assert.deepEqual(changed.assignments.filter((assignment: Assignment) => !selected(assignment)),
      before.assignments.filter((assignment: Assignment) => !selected(assignment)), 'other places survive with their original assignment ids and metadata');
    const persisted = data(await invoke(['users', 'show', '--id', MEMBER_USER, '--json'], env, true)).user;
    assert.deepEqual(persisted.assignments, changed.assignments, 'a separate GET observes the actual persisted role change');
    for (const action of ['disable', 'enable']) {
      const user = data(await invoke(['users', action, '--id', MEMBER_USER, '--json'], env, true)).user;
      assert.equal(user.status, action === 'disable' ? 'disabled' : 'active');
    }
    await signIn(harness, MEMBER_USER);
    assert.ok(data(await invoke(['sessions', 'list', '--user-id', MEMBER_USER, '--json'], env, true)).sessions.length > 0);
    const path = join(directory, 'invitation');
    const created = data(await invoke([...create, '--token-file', path, '--json'], env, true));
    assert.equal(await readFile(path, 'utf8'), `${mintedLinks[0]!}\n`);
    assert.equal(created.invite.url, '█'); assert.equal((await lstat(path)).mode & 0o777, 0o600);
    const replacement = join(directory, 'replacement');
    const regenerated = data(await invoke(['invites', 'regenerate', '--id', created.invite.id, '--token-file', replacement, '--json'], env, true));
    assert.equal(await readFile(replacement, 'utf8'), `${mintedLinks[1]!}\n`); assert.notEqual(mintedLinks[0], mintedLinks[1]);
    assert.equal(data(await invoke(['invites', 'revoke', '--id', regenerated.invite.id, '--json'], env, true)).invite.status, 'revoked');
    assert.ok(data(await invoke(['invites', 'list', '--json'], env, true)).invites.some((value: { id: string; status: string }) => value.id === created.invite.id && value.status === 'revoked'));
    const forbidden = await invoke(['users', 'disable', '--id', ADMIN_USER, '--json'], env, true);
    assert.equal(forbidden.code, 4, 'the real gate refuses a bearer for an admin-grade target');
    const adminInvite = await invoke(['invites', 'create', '--target', '{"role":"admin"}', '--email', 'admin-invite@example.test', '--secretless', '--json'], env, true);
    assert.equal(adminInvite.code, 4, 'admin-grade invitation cannot bypass session-only gate');
    const reader = await mintManagementKey(harness, [{ permissions: ['users.read'], scope: {} }]);
    const limited = await invoke(['users', 'disable', '--id', MEMBER_USER, '--json'], { ...env, TOKEDEX_TOKEN: reader.token }, true);
    assert.equal(limited.code, 4, 'the real gateway enforces users.manage, not merely the CLI');
    for (const [method, route] of [
      ['GET', '/control/v1/sessions'], ['DELETE', '/control/v1/sessions'], ['DELETE', '/control/v1/sessions/ses_synthetic'],
      ['DELETE', `/control/v1/users/${MEMBER_USER}/sessions`], ['DELETE', `/control/v1/users/${MEMBER_USER}/sessions/ses_synthetic`],
      ['POST', `/control/v1/users/${MEMBER_USER}/deprovision`],
    ] as const) {
      const response = await harness.request(route, { method, headers: gatewayBearer(MASTER_TOKEN), ...(method === 'POST' ? { body: '{}' } : {}) });
      assert.equal(response.status, 403, `${method} ${route}`);
      const error = await response.json() as { error: { code: string } };
      assert.equal(error.error.code, 'session_required');
    }
    assert.equal(harness.upstream.calls, 0, 'no live or mocked inference calls');
    assert.ok(requests.some((request) => request.path.endsWith('/disable') && request.status === 403));
    // Other gateway clients may use Date.parse-compatible targets without a
    // zone. The gateway stores that original input, not a canonical timestamp.
    const target = { workspaceId: DEFAULT_WORKSPACE_ID, role: 'viewer', accessEndsAt: '2099-01-01T00:00' };
    const external = await harness.request('/control/v1/invites', { method: 'POST', headers: gatewayBearer(MASTER_TOKEN),
      body: JSON.stringify({ target }) });
    assert.equal(external.status, 201);
    const externalInvite = await external.json() as { id: string; target: unknown };
    assert.deepEqual(externalInvite.target, target, 'the real gateway returns the unnormalized target');
    const listed = data(await invoke(['invites', 'list', '--json'], env, true)).invites;
    assert.deepEqual(listed.find((value: { id: string }) => value.id === externalInvite.id).target, target);
    harness.now = Date.parse(target.accessEndsAt) + 1;
    const expired = data(await invoke(['invites', 'list', '--json'], env, true)).invites
      .find((value: { id: string }) => value.id === externalInvite.id);
    assert.deepEqual(expired.target, target); assert.equal(expired.status, 'expired');
    const revoked = data(await invoke(['invites', 'revoke', '--id', externalInvite.id, '--json'], env, true)).invite;
    assert.deepEqual(revoked.target, target); assert.equal(revoked.status, 'revoked');
    assert.deepEqual(requests.at(-1), { method: 'DELETE', path: `/control/v1/invites/${externalInvite.id}`, status: 200 });
    assert.equal(harness.upstream.calls, 0);
  } finally {
    server.closeAllConnections(); await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
    await harness.close(); await rm(directory, { recursive: true, force: true });
  }
});

test('public CLI obeys merged first-account rules for create/regenerate, preserves refusals and recovers through interactive setup', async () => {
  const { accessHarness, MASTER_TOKEN, ADMIN_USER, T0, assignmentEntity, userEntity, bearer: gatewayBearer } =
    await import('../../gateway/src/access/control-plane.fixtures.js');
  const { masterPage, GOOD_PASSWORD, refresh } = await import('../../gateway/src/access/identity/identity.fixtures.js');
  const endsAt = T0 + 60_000;
  const harness = await accessHarness({ dashboardAssets: { html: '<!doctype html><title>Synthetic dashboard</title>' },
    seed: async (store) => {
      await store.commit('synthetic-owner-seed', [
        { op: 'put_entity', entity: userEntity(ADMIN_USER, 'Owner'), expectedRevision: null },
        { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000RA01', ADMIN_USER, 'owner', {}, endsAt), expectedRevision: null },
      ]);
    } });
  const directory = await mkdtemp(join(tmpdir(), 'cli-first-account-'));
  const requests: { method: string; path: string; status: number; error: unknown }[] = [];
  const server = createServer((req, res) => void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const response = await harness.request(req.url!, { method: req.method!, headers: {
      authorization: req.headers.authorization ?? '', 'content-type': 'application/json',
    }, body: Buffer.concat(chunks).toString('utf8') });
    const raw = await response.text();
    requests.push({ method: req.method!, path: req.url!, status: response.status, error: (JSON.parse(raw) as { error?: { code: unknown } }).error?.code ?? null });
    res.writeHead(response.status, { 'content-type': 'application/json' }); res.end(raw);
  })());
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const env = { TOKEDEX_HOST: `http://127.0.0.1:${address.port}`, TOKEDEX_TOKEN: MASTER_TOKEN,
    HOME: directory, XDG_CONFIG_HOME: directory, PATH: process.env.PATH };
  async function permitted(name: string): Promise<string> {
    const created = data(await invoke([...create, '--token-file', join(directory, `${name}-create`), '--json'], env, true));
    const regenerated = data(await invoke(['invites', 'regenerate', '--id', created.invite.id, '--token-file', join(directory, `${name}-regenerate`), '--json'], env, true));
    for (const action of ['create', 'regenerate']) {
      const path = join(directory, `${name}-${action}`);
      assert.match(await readFile(path, 'utf8'), /^http:\/\/gateway\.test\/#invite=tokedex_iv_[A-Za-z0-9_-]+\n$/u);
      assert.equal((await lstat(path)).mode & 0o777, 0o600);
    }
    assert.equal(regenerated.invite.replaces, created.invite.id);
    return String(regenerated.invite.id);
  }
  async function refused(name: string, id: string): Promise<void> {
    const revision = harness.runtime.service.model().revision;
    const invitations = await harness.plane.identity.liveInvites();
    const original = await harness.plane.identity.readInvite(id);
    const files = await readdir(directory);
    for (const args of [create, ['invites', 'regenerate', '--id', id]]) {
      const count = requests.length;
      const result = await invoke([...args, '--token-file', join(directory, `${name}-${args[1]!}`), '--json'], env, true);
      assert.equal(result.code, 6, result.stderr); assert.equal(result.stdout, '');
      const error = JSON.parse(result.stderr).error as { code: string; fix: string };
      assert.equal(error.code, 'FIRST_ACCOUNT_REQUIRED');
      assert.match(error.fix, /dashboard.*interactive master-key session/u);
      assert.match(error.fix, /bearer-only CLI cannot perform that setup/u);
      assert.doesNotMatch(result.stderr, /tokedex_iv_|#invite/u);
      assert.equal(requests.length, count + 1, 'a refused write is not retried');
      assert.deepEqual(requests.at(-1), { method: 'POST', path: args[1] === 'create' ? '/control/v1/invites' : `/control/v1/invites/${id}/regenerate`,
        status: 409, error: 'first_account_required' });
      assert.deepEqual(await readdir(directory), files, 'no unused link reservation is retained');
      assert.equal(harness.runtime.service.model().revision, revision, 'refusal does not mutate identity state');
      assert.deepEqual(await harness.plane.identity.liveInvites(), invitations);
      assert.deepEqual(await harness.plane.identity.readInvite(id), original, 'regeneration does not revoke the existing link');
    }
  }
  try {
    await permitted('active-live-owner');
    const master = await masterPage(harness);
    const disabled = await harness.request(`/control/v1/users/${ADMIN_USER}/disable`, { method: 'POST', headers: master, body: '{}' });
    assert.equal(disabled.status, 200);
    assert.equal(harness.runtime.service.model().identity.users.get(ADMIN_USER)?.status, 'disabled');
    // Disabled is not deprovisioned: the live install Owner still qualifies.
    const id = await permitted('disabled-live-owner');
    const revocable = data(await invoke([...create, '--secretless', '--json'], env, true)).invite.id as string;
    harness.now = endsAt;
    await refused('expired-owner', id);
    const missing = await harness.request(`/control/v1/users/${ADMIN_USER}/role-assignments`, { method: 'PUT', headers: master,
      body: JSON.stringify({ assignments: [{ role: 'admin', scope: {} }], places: [{}] }) });
    assert.equal(missing.status, 200);
    assert.equal(harness.runtime.service.model().identity.assignments.get(ADMIN_USER)?.some((assignment) => assignment.role === 'owner'), false);
    await refused('missing-install-owner', id);
    assert.equal(data(await invoke(['invites', 'revoke', '--id', revocable, '--json'], env, true)).invite.status, 'revoked', 'revocation remains a recovery control without an Owner');
    const plan = await (await harness.request(`/control/v1/users/${ADMIN_USER}/offboarding`, { headers: master })).json() as { planDigest: string };
    const deprovisioned = await harness.request(`/control/v1/users/${ADMIN_USER}/deprovision`, { method: 'POST', headers: master,
      body: JSON.stringify({ planDigest: plan.planDigest, keys: {} }) });
    assert.equal(deprovisioned.status, 200);
    assert.equal(harness.runtime.service.model().identity.users.get(ADMIN_USER)?.status, 'deprovisioned');
    await refused('deprovisioned-owner', id);
    const setup = { displayName: 'Recovered Owner', email: 'recovered@example.test', password: GOOD_PASSWORD };
    const bearerSetup = await harness.request('/control/v1/profile', { method: 'POST', headers: gatewayBearer(MASTER_TOKEN), body: JSON.stringify(setup) });
    assert.equal(bearerSetup.status, 403);
    assert.equal(((await bearerSetup.json()) as { error: { code: string } }).error.code, 'session_required');
    const recovered = await harness.request('/control/v1/profile', { method: 'POST', headers: master, body: JSON.stringify(setup) });
    assert.equal(recovered.status, 201);
    const owner = (await recovered.json()) as { user: { id: string; assignments: { role: string; scope: unknown; source: string }[] } };
    assert.deepEqual(owner.user.assignments.map(({ role, scope, source }) => ({ role, scope, source })), [{ role: 'owner', scope: {}, source: 'bootstrap' }]);
    await permitted('recovered-owner');
    const retained = data(await invoke(['invites', 'regenerate', '--id', id, '--secretless', '--json'], env, true));
    assert.equal(retained.invite.replaces, id, 'the original refused link remains regenerable after actual setup');
    // Exercise the predicate independently of offboarding's normal role cleanup:
    // a persisted deprovisioned record must not qualify through a stale live role.
    const stored = await harness.store.getEntity('identity', 'user', owner.user.id);
    assert.ok(stored);
    await harness.store.commit('synthetic-deprovisioned-record', [{ op: 'put_entity', expectedRevision: stored.recordRevision,
      entity: { ...stored, body: { ...stored.body, status: 'deprovisioned' } } }]);
    await refresh(harness);
    assert.ok(harness.runtime.service.model().identity.assignments.get(owner.user.id)?.some((assignment) =>
      assignment.role === 'owner' && Object.keys(assignment.scope).length === 0 && assignment.expiresAt === null));
    await refused('deprovisioned-record-with-live-owner-role', String(retained.invite.id));
    assert.equal(harness.upstream.calls, 0);
  } finally {
    server.closeAllConnections(); await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
    await harness.close(); await rm(directory, { recursive: true, force: true });
  }
});
