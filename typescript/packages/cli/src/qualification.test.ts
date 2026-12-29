import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { run } from './main.js';
import { openBrowser } from './open.js';
import { readProfile, readQualificationProfile, removeProfile, saveProfile, saveQualificationProfile } from './profiles.js';

vi.mock(import('./open.js'), async (importOriginal) => ({
  ...await importOriginal(),
  openBrowser: vi.fn().mockResolvedValue(true),
}));

const runId = '00000000-0000-4000-8000-000000000001';
const modelId = 'synthetic/qualification-model';
const base = ['models', 'custom', 'qualify', modelId, '--cap-usd', '0.10', '--workspace', 'ws_synthetic', '--consent', '--json'];

async function fixture(providers: readonly string[] = []) {
  const directory = await mkdtemp(join(tmpdir(), 'tdx-qualification-'));
  const secret = randomBytes(32).toString('base64url');
  const challenge = 'ab'.repeat(12);
  const token = `${challenge}.${secret}`;
  const requests: { path: string; auth: unknown; device: unknown; cookie: unknown; body: Record<string, unknown> }[] = [];
  let started = false;
  let startedProvider: string | undefined;
  let terminal: 'enabled' | 'failed' = 'enabled';
  let failure = 'upstream_auth';
  let acknowledgement: 'normal' | 'lost' | 'malformed' = 'normal';
  let stale = false;
  const server = createServer((req, res) => void (async () => {
    let raw = '';
    for await (const chunk of req) raw += String(chunk);
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    requests.push({ path: req.url!, auth: req.headers.authorization, device: req.headers['x-tokedex-qualification-session'], cookie: req.headers.cookie, body });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/control/v1/qualification-device/start') return res.end(JSON.stringify({ code: challenge, expiresAt: new Date(Date.now() + 60_000).toISOString() }));
    if (req.url === '/control/v1/qualification-device/redeem') {
      stale = false;
      return res.end(JSON.stringify({ pending: false, expiresAt: new Date(Date.now() + 60_000).toISOString() }));
    }
    if (req.url === '/control/compiled/custom-models') {
      if (stale) { res.statusCode = 401; return res.end('{}'); }
      return res.end(JSON.stringify({ customModels: (providers.length === 0 ? [undefined] : providers).map((provider) => ({ publicModelId: modelId,
        ...(provider === undefined ? {} : { provider }), revision: provider === undefined ? 'revision' : `revision-${provider}`,
        qualification: started && startedProvider === provider ? { runId, status: terminal, ...(terminal === 'failed' ? { failure } : {}) } : { status: 'pending' } })) }));
    }
    const request = new URL(req.url!, 'http://127.0.0.1');
    if (request.pathname.endsWith('/qualification/cancel')) return res.end(JSON.stringify({ cancelled: true }));
    if (request.pathname.endsWith('/qualification')) {
      started = true;
      startedProvider = request.searchParams.get('provider') ?? undefined;
      if (acknowledgement === 'lost') return req.socket.destroy();
      res.statusCode = 202;
      return res.end(JSON.stringify(acknowledgement === 'malformed' ? { status: 'testing' } : { publicModelId: modelId,
        ...(startedProvider === undefined ? {} : { provider: startedProvider }), runId, status: 'testing' }));
    }
    res.statusCode = 404; return res.end('{}');
  })());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const env = { HOME: directory, XDG_CONFIG_HOME: directory, TOKEDEX_HOST: origin };
  const save = () => saveQualificationProfile(env, 'default', { version: 1, kind: 'qualification-device', origin, token });
  return { requests, env, token, directory, save,
    fail: () => { terminal = 'failed'; failure = 'upstream_auth'; },
    ack: (value: typeof acknowledgement) => { acknowledgement = value; },
    expire: () => { stale = true; },
    close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); await rm(directory, { recursive: true, force: true }); },
  };
}
async function invoke(args: readonly string[], env: Readonly<Record<string, string | undefined>>) {
  let stdout = ''; let stderr = '';
  const code = await run(args, { stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; } }, env);
  return { code, stdout, stderr };
}

test('qualification enforces explicit consent, product cap and refused key kinds before effects', async () => {
  const f = await fixture();
  try {
    for (const cap of ['0', '0.100000001', '1']) assert.notEqual((await invoke(base.map((value) => value === '0.10' ? cap : value), f.env)).code, 0);
    assert.notEqual((await invoke(base.filter((value) => value !== '--consent'), f.env)).code, 0);
    for (const token of ['tokedex_mk_synthetic', 'tokedex_ik_synthetic', 'synthetic-master']) {
      const result = await invoke(base, { ...f.env, TOKEDEX_TOKEN: token });
      assert.equal(JSON.parse(result.stderr).error.code, 'HUMAN_APPROVAL_REQUIRED');
      assert.doesNotMatch(result.stderr, new RegExp(token));
    }
    assert.equal(f.requests.length, 0);
  } finally { await f.close(); }
});


test('qualification reuses only typed human custody, reports terminal failure and cancels the exact run', async () => {
  const f = await fixture();
  try {
    f.save(); f.fail();
    assert.equal(readProfile(f.env, 'qualification-default'), undefined);
    assert.equal(readProfile(f.env, 'default'), undefined);
    const result = await invoke(base, f.env);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).data, { publicModelId: modelId, runId, status: 'failed', failure: 'upstream_auth', preview: null });
    assert.equal(result.stderr, `Approved fixed test: at most 4 calls, 128 output tokens per call; total budget USD 0.10. Transport interruption does not cancel it.\ntesting: run ${runId}. Cancel only with qualify cancel <publicModelId> --run-id ${runId}.\n`);
    const start = f.requests.find((req) => req.path.endsWith('/qualification'))!;
    assert.deepEqual(start.body, { revision: 'revision', workspaceId: 'ws_synthetic', capUsd: '0.10', consent: true });
    const cancelled = await invoke(['models', 'custom', 'qualify', 'cancel', modelId, '--run-id', runId, '--json'], f.env);
    assert.equal(cancelled.code, 0, cancelled.stderr);
    assert.deepEqual(f.requests.at(-1)!.body, { runId });
    assert.ok(f.requests.every((req) => req.auth === undefined && req.cookie === undefined && req.device === f.token));
    assert.doesNotMatch(result.stdout + result.stderr + cancelled.stdout, new RegExp(f.token));
  } finally { await f.close(); }
});

for (const ack of ['lost', 'malformed'] as const) test(`an ambiguous ${ack} start is never retried or guessed for cancellation`, async () => {
  const f = await fixture();
  try {
    f.save(); f.ack(ack);
    const result = await invoke(base, f.env);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /unknown|may have started/u);
    assert.equal(f.requests.filter((req) => req.path.endsWith('/qualification')).length, 1);
    assert.equal(f.requests.filter((req) => req.path.endsWith('/cancel')).length, 0);
  } finally { await f.close(); }
});

test('the qualify entrypoint renews a definitively expired session before its one start, using separate protected device custody', async () => {
  const f = await fixture();
  try {
    f.save(); f.expire();
    const result = await invoke(base, f.env);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(vi.mocked(openBrowser).mock.lastCall, [`${f.env.TOKEDEX_HOST}/?qualification-device=1`, f.env, false]);
    assert.ok(result.stderr.startsWith(`Open ${f.env.TOKEDEX_HOST}/?qualification-device=1\nSign in as a human administrator and approve challenge: ${f.token.split('.')[0]}\nOnly approve a challenge shown by your own CLI.\n`), result.stderr);
    assert.equal(JSON.parse(result.stdout).data.status, 'enabled');
    assert.equal(f.requests.filter((req) => req.path.endsWith('/qualification')).length, 1);
    const begins = f.requests.filter((req) => req.path.includes('qualification-device'));
    assert.equal(begins.length, 2);
    assert.ok(begins.every((req) => req.auth === undefined && req.device === undefined && req.cookie === undefined));
    assert.equal(begins[0]!.body.secret, begins[1]!.body.secret);
    const file = join(f.directory, 'tokedex', '~qualification-default.json');
    assert.equal(JSON.parse(await readFile(file, 'utf8')).kind, 'qualification-device');
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  } finally { await f.close(); }
});

test('bearer and qualification custody and locks are disjoint for overlapping valid logical profile names', async () => {
  const f = await fixture();
  try {
    const origin = f.env.TOKEDEX_HOST;
    for (const name of ['default', 'qualification-default', 'qualification-qualification-default']) {
      const bearer = { version: 1 as const, kind: 'bearer' as const, origin, token: `synthetic-bearer-${name}` };
      const device = { version: 1 as const, kind: 'qualification-device' as const, origin, token: f.token };
      saveProfile(f.env, name, bearer);
      saveQualificationProfile(f.env, name, device);
      assert.deepEqual(readProfile(f.env, name), bearer);
      assert.deepEqual(readQualificationProfile(f.env, name), device);
      saveProfile(f.env, name, { ...bearer, token: `replacement-${name}` });
      assert.deepEqual(readQualificationProfile(f.env, name), device);
      saveQualificationProfile(f.env, name, device);
      assert.equal(readProfile(f.env, name)?.token, `replacement-${name}`);
      removeProfile(f.env, name, () => undefined);
      assert.equal(readProfile(f.env, name), undefined);
      assert.deepEqual(readQualificationProfile(f.env, name), device);
    }
    for (const name of ['default', 'qualification-default', 'qualification-qualification-default']) assert.equal(readQualificationProfile(f.env, name)?.token, f.token);
    const bearer = { version: 1 as const, kind: 'bearer' as const, origin, token: 'synthetic-bearer' };
    const device = { version: 1 as const, kind: 'qualification-device' as const, origin, token: f.token };
    const ordinaryLock = join(f.directory, 'tokedex', 'qualification-default.lock');
    const deviceLock = join(f.directory, 'tokedex', '~qualification-default.lock');
    await writeFile(ordinaryLock, '', { mode: 0o600 });
    saveQualificationProfile(f.env, 'default', device);
    assert.throws(() => saveProfile(f.env, 'qualification-default', bearer), { code: 'PROFILE_LOCKED' });
    await rm(ordinaryLock);
    await writeFile(deviceLock, '', { mode: 0o600 });
    saveProfile(f.env, 'qualification-default', bearer);
    assert.throws(() => saveQualificationProfile(f.env, 'default', device), { code: 'PROFILE_LOCKED' });
    assert.deepEqual(readQualificationProfile(f.env, 'default'), device);
    assert.deepEqual(readProfile(f.env, 'qualification-default'), bearer);
    await rm(deviceLock);
    const invalid = await invoke(['auth', 'logout', '--profile', '~qualification-default', '--json'], f.env);
    assert.equal(invalid.code, 2, 'ordinary CLI profile names cannot address the device namespace');
    assert.equal(f.requests.length, 0);
  } finally { await f.close(); }
});
