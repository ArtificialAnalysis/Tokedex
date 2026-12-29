import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import type { HttpResponseBody } from '@tokedex/gateway/http-types';
import { maskedOutput } from './masked-output.js';
import { maskedValue } from './output-mask.js';

// Synthetic strings only: an invented bearer, its two percent encodings, a
// credential-family name and a reset link, as a gateway or caller could echo them.
const bearer = 'Review+Bearer/==';
const percent = encodeURIComponent(bearer);
const twice = encodeURIComponent(percent);
const family = 'tokedex_ik_REVIEW_SYNTHETIC_ONLY';
const link = 'https://review.invalid/#reset=synthetic-review-only';
const issued = 'synthetic-issued-review-credential';
const providerValue = 'ReviewProvider+Only/';
const dropped = 'DroppedAliasSecret42';
const forbidden = [bearer, percent, twice, link, 'synthetic-review-only', 'review.invalid', issued, providerValue];
const key = { object: 'inference_key', id: 'review-key-1', name: 'Build', status: 'active', allowedModels: null,
  createdAt: '2026-01-01T00:00:00.000Z', expiresAt: null };
const plainPrincipal = { object: 'principal', kind: 'management_key', id: 'review-id', name: 'Harbor operator', via: 'bearer',
  breakGlass: false, permissions: ['catalogue.read', 'status.read'], installPermissions: ['status.read'] };
const leakingPrincipal = { ...plainPrincipal, name: family, permissions: [percent, link, 'catalogue.read'], installPermissions: [twice, 'status.read'] };
const health = { 'GET /healthz': { ok: true, service: 'tokedex' }, 'GET /control/v1/release': { object: 'release', version: 'source', environment: 'review', commit: null, catalogue: null } };
const create = ['api-keys', 'create', '--name', 'Build', '--all-models'];
const many = { secret: Array.from({ length: 1030 }, (_, index) => `sentinel-limit-${String(index).padStart(4, '0')}`) };
const runtimeFailure = '., error("synthetic-filter-failure")';
const credentialHost = 'https://tokedex_ik_reviewonly.example.test';
const smallerPage = ['api', 'GET', '/control/v1/inference-keys', '--field', 'limit=20', '--json'];

type GatewayKey = HttpResponseBody<'GET /control/v1/inference-keys'>['data'][number];
// Shaped like the gateway's own keyView: generation 0 is minted with the key and each rotation retires one generation.
function gatewayKey(index: number, rotations = 0): GatewayKey {
  const day = 86_400_000;
  const iso = (offset: number) => new Date(Date.UTC(2026, 0, 1) + index * 61_000 + offset).toISOString();
  const id = `01JD8X3K9QW8R5T2V7N4M6P${String(index).padStart(3, '0')}`;
  return { object: 'inference_key', id, name: `Build ${index}`, description: null, preview: `tokedex_ik_${id}_…`, status: 'active',
    owner: { kind: 'none', userId: null, workspaceId: null }, allowedModels: null, allowedProviders: null, limits: { rpm: null }, tags: [], extensions: {},
    heldBy: null, createdAt: iso(0), createdBy: { kind: 'operator', id: null }, updatedAt: iso(rotations * day + 5), expiresAt: null,
    disabledAt: null, revokedAt: null, revokedReason: null, lastUsedAt: iso(rotations * day + 3_600_000), legacyFormat: false,
    revision: rotations, secrets: Array.from({ length: rotations + 1 }, (_, generation) => ({ generation,
      state: generation === rotations ? 'current' : 'retired', format: 'v2', createdAt: iso(generation * day),
      notAfter: generation === rotations ? null : iso((generation + 1) * day + 11),
      retiredAt: generation === rotations ? null : iso((generation + 1) * day + 13), lastUsedAt: iso(generation * day + 3_600_000) })) };
}
function gatewayPage(keys: GatewayKey[], limit: number): HttpResponseBody<'GET /control/v1/inference-keys'> {
  return { object: 'list', data: keys, page: { hasMore: true, next: 'cursor-synthetic-2', limit } };
}

interface Result { code: number; stdout: string; stderr: string }

async function gateway(routes: Record<string, unknown> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'cli-masked-output-'));
  const requests: { method: string; path: string; body: unknown }[] = [];
  const server = createServer((req, res) => void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const text = Buffer.concat(chunks).toString('utf8');
    const request = { method: req.method ?? '', path: req.url ?? '', body: text ? JSON.parse(text) as unknown : null };
    requests.push(request);
    const route = `${request.method} ${request.path}`;
    const found = Object.hasOwn(routes, route);
    res.writeHead(found ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(found ? routes[route] : { error: 'missing' }));
  })());
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  return { directory, requests, routes, origin, custody: join(directory, 'tokedex'),
    env: { TOKEDEX_HOST: origin, TOKEDEX_TOKEN: bearer, HOME: directory, XDG_CONFIG_HOME: directory,
      PATH: process.env.PATH, REVIEW_PROVIDER: providerValue } as Record<string, string | undefined>,
    close: async () => {
      server.closeAllConnections(); await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
      await rm(directory, { recursive: true, force: true });
    } };
}

async function bin(args: string[], env: Readonly<Record<string, string | undefined>>): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [new URL('../dist/bin.js', import.meta.url).pathname, ...args], { env, stdio: 'pipe' });
    let stdout = ''; let stderr = ''; child.stdout.on('data', (text) => { stdout += String(text); });
    child.stderr.on('data', (text) => { stderr += String(text); }); child.on('error', reject);
    child.on('close', (code) => { resolve({ code: code ?? 1, stdout, stderr }); });
    child.stdin.on('error', () => {}); child.stdin.end();
  });
}

function clean(result: Result, extra: readonly string[] = []) {
  const text = result.stdout + result.stderr;
  for (const value of [...forbidden, ...extra]) assert.ok(!text.includes(value), `output contains synthetic secret ${value}`);
  assert.doesNotMatch(text, /tokedex_[a-z0-9]+_/u);
}
function data(result: Result, extra: readonly string[] = []) {
  assert.equal(result.code, 0, result.stderr); assert.equal(result.stderr, ''); clean(result, extra);
  return JSON.parse(result.stdout).data;
}
function filtered(result: Result, extra: readonly string[] = []): unknown[] {
  assert.equal(result.code, 0, result.stderr); assert.equal(result.stderr, ''); clean(result, extra);
  return result.stdout.trim().split('\n').map((line) => JSON.parse(line) as unknown);
}
function refused(result: Result, exit: number, code: string, extra: readonly string[] = []) {
  assert.equal(result.code, exit, result.stderr); assert.equal(result.stdout, ''); clean(result, extra);
  assert.equal(JSON.parse(result.stderr).error.code, code);
}

test('auth status masks principal and permission echoes before selection and jq', async () => {
  const f = await gateway({ 'GET /control/v1/me': leakingPrincipal });
  try {
    const full = data(await bin(['auth', 'status', '--json'], f.env));
    assert.deepEqual(full.principal, { kind: 'management_key', id: 'review-id', name: maskedValue });
    assert.deepEqual(full.permissions, [maskedValue, maskedValue, 'catalogue.read']);
    assert.deepEqual(full.installPermissions, [maskedValue, 'status.read']);
    assert.equal(full.breakGlass, false);
    assert.deepEqual(full.source, { profile: 'default', profileSource: 'default', origin: f.origin, hostSource: 'environment',
      credential: 'TOKEDEX_TOKEN', ephemeral: true, browserSignIn: false });
    const selected = data(await bin(['auth', 'status', '--json=principal,permissions,installPermissions'], f.env));
    assert.deepEqual(Object.keys(selected), ['principal', 'permissions', 'installPermissions']);
    assert.equal(selected.principal.name, maskedValue);
    assert.deepEqual(filtered(await bin(['auth', 'status', '--json', '--jq', '.data.principal.name, .data.permissions[], .data.installPermissions[]'], f.env)),
      [maskedValue, maskedValue, maskedValue, 'catalogue.read', maskedValue, 'status.read']);
  } finally { await f.close(); }
});

test('doctor login section masks the same principal projection before selection and jq', async () => {
  const f = await gateway({ ...health, 'GET /control/v1/me': leakingPrincipal });
  try {
    const login = data(await bin(['doctor', '--json=login'], f.env)).login;
    assert.equal(login.ok, true);
    assert.deepEqual(login.principal, { kind: 'management_key', id: 'review-id', name: maskedValue });
    assert.deepEqual(login.permissions, [maskedValue, maskedValue, 'catalogue.read']);
    assert.deepEqual(login.installPermissions, [maskedValue, 'status.read']);
    assert.deepEqual(filtered(await bin(['doctor', '--json', '--jq', '.data.login.principal.name'], f.env)), [maskedValue]);
  } finally { await f.close(); }
});

test('token login masks the principal and profile label before custody save, and real logout masks its label', async () => {
  const f = await gateway({ 'GET /control/v1/me': leakingPrincipal });
  try {
    const saved = data(await bin(['auth', 'login', '--method', 'token', '--json'], f.env));
    assert.deepEqual(saved.principal, { kind: 'management_key', id: 'review-id', name: maskedValue });
    assert.deepEqual(saved.profile, { name: 'default', origin: f.origin });
    assert.equal(saved.breakGlass, false); assert.equal(saved.warning, null);
    assert.equal(JSON.parse(await readFile(join(f.custody, 'default.json'), 'utf8')).token, bearer);
    assert.deepEqual(filtered(await bin(['auth', 'login', '--method', 'token', '--json', '--jq', '.data.principal.name'], f.env)), [maskedValue]);
    // Only the login token as a known secret masks its percent-encoded echo.
    f.routes['GET /control/v1/me'] = { ...plainPrincipal, name: percent };
    assert.deepEqual(data(await bin(['auth', 'login', '--method', 'token', '--json'], f.env)).principal,
      { kind: 'management_key', id: 'review-id', name: maskedValue });
    const labelled = data(await bin(['auth', 'login', '--method', 'token', '--profile', 'tokedex_ik_reviewonly', '--json'], f.env));
    assert.deepEqual(labelled.profile, { name: maskedValue, origin: f.origin });
    assert.equal(JSON.parse(await readFile(join(f.custody, 'tokedex_ik_reviewonly.json'), 'utf8')).token, bearer);
    const removed = data(await bin(['auth', 'logout', '--profile', 'tokedex_ik_reviewonly', '--json'], f.env));
    assert.deepEqual(removed, { profile: { name: maskedValue, origin: f.origin }, removed: true, remoteRevoked: false, warning: null, preview: null });
    assert.deepEqual((await readdir(f.custody)).sort(), ['default.json']);
  } finally { await f.close(); }
});

test('api-keys list masks public key fields and the next cursor before selection and jq', async () => {
  const f = await gateway({ 'GET /control/v1/inference-keys': { object: 'list',
    data: [{ ...key, name: family, createdAt: percent, expiresAt: twice }, { ...key, id: 'review-key-2' }],
    page: { hasMore: true, next: link } } });
  try {
    const full = data(await bin(['api-keys', 'list', '--json'], f.env));
    assert.deepEqual(full.keys, [
      { id: 'review-key-1', name: maskedValue, status: 'active', createdAt: maskedValue, expiresAt: maskedValue },
      { id: 'review-key-2', name: 'Build', status: 'active', createdAt: key.createdAt, expiresAt: null }]);
    assert.equal(full.hasMore, true); assert.equal(full.nextCursor, maskedValue);
    const selected = data(await bin(['api-keys', 'list', '--json=keys,nextCursor'], f.env));
    assert.equal(selected.keys[0].name, maskedValue); assert.equal(selected.nextCursor, maskedValue);
    assert.deepEqual(filtered(await bin(['api-keys', 'list', '--json', '--jq', '.data.keys[0].name, .data.nextCursor'], f.env)), [maskedValue, maskedValue]);
  } finally { await f.close(); }
});

test('api-keys create masks secretless and file-delivered public metadata while keeping delivery constants', async () => {
  const f = await gateway();
  try {
    f.routes['POST /control/v1/inference-keys'] = { ...key, name: family, status: 'awaiting_pickup', createdAt: percent, expiresAt: twice, token: null };
    const offered = data(await bin([...create, '--secretless', '--json'], f.env));
    assert.deepEqual(offered, { key: { id: 'review-key-1', name: maskedValue, status: 'awaiting_pickup', createdAt: maskedValue, expiresAt: maskedValue },
      credential: { delivered: false, destination: 'none' }, preview: null });
    f.routes['POST /control/v1/inference-keys'] = { ...key, name: family, createdAt: percent, description: link, token: issued };
    for (const [index, flags] of [['--json'], ['--json=key,credential'], ['--json', '--jq', '.data']].entries()) {
      const path = join(f.directory, `delivered-${index}.key`);
      const result = await bin([...create, '--token-file', path, ...flags], f.env);
      if (flags.includes('--jq')) { assert.equal(result.code, 0, result.stderr); assert.equal(result.stderr, ''); clean(result); }
      const output = (flags.includes('--jq') ? JSON.parse(result.stdout) : data(result)) as { key: unknown; credential: unknown };
      assert.deepEqual(output.key, { id: 'review-key-1', name: maskedValue, status: 'active', createdAt: maskedValue, expiresAt: null });
      assert.deepEqual(output.credential, { delivered: true, destination: 'token-file' });
      assert.equal(await readFile(path, 'utf8'), `${issued}\n`);
    }
  } finally { await f.close(); }
});

test('api-keys revoke masks the public key projection', async () => {
  const f = await gateway({ 'POST /control/v1/inference-keys/review-key-1/revoke': { ...key, status: 'revoked', name: family, createdAt: percent, expiresAt: twice } });
  try {
    const revoked = data(await bin(['api-keys', 'revoke', '--id', 'review-key-1', '--json'], f.env));
    assert.deepEqual(revoked, { key: { id: 'review-key-1', name: maskedValue, status: 'revoked', createdAt: maskedValue, expiresAt: maskedValue }, preview: null });
  } finally { await f.close(); }
});

test('providers keys list masks binding names and keeps sources', async () => {
  const f = await gateway({ 'GET /control/keys': [{ name: family, source: 'store' }, { name: twice, source: 'environment' },
    { name: link, source: 'unset' }, { name: 'SYNTHETIC_KEY', source: 'store' }] });
  try {
    const listed = data(await bin(['providers', 'keys', 'list', '--json'], f.env));
    assert.deepEqual(listed, { bindings: [{ name: maskedValue, source: 'store' }, { name: maskedValue, source: 'environment' },
      { name: maskedValue, source: 'unset' }, { name: 'SYNTHETIC_KEY', source: 'store' }] });
    assert.deepEqual(filtered(await bin(['providers', 'keys', 'list', '--json', '--jq', '.data.bindings[].name'], f.env)),
      [maskedValue, maskedValue, maskedValue, 'SYNTHETIC_KEY']);
  } finally { await f.close(); }
});

test('providers keys set and remove mask credential-shaped outcome names', async () => {
  const f = await gateway({ 'PUT /control/keys/prefix_tokedex_ik_reviewonly': { name: 'prefix_tokedex_ik_reviewonly', set: true },
    'DELETE /control/keys/tokedex_pat_reviewonly': { removed: 'tokedex_pat_reviewonly' } });
  try {
    const set = data(await bin(['providers', 'keys', 'set', '--name', 'prefix_tokedex_ik_reviewonly', '--value-env', 'REVIEW_PROVIDER', '--json'], f.env));
    assert.deepEqual(set, { binding: { name: maskedValue, set: true }, preview: null });
    const removed = data(await bin(['providers', 'keys', 'remove', '--name', 'tokedex_pat_reviewonly', '--json'], f.env));
    assert.deepEqual(removed, { removed: maskedValue, preview: null });
    assert.deepEqual(f.requests.map(({ method, path, body }) => ({ method, path, body })), [
      { method: 'PUT', path: '/control/keys/prefix_tokedex_ik_reviewonly', body: { value: providerValue } },
      { method: 'DELETE', path: '/control/keys/tokedex_pat_reviewonly', body: null }]);
  } finally { await f.close(); }
});

test('key dry-run previews mask embedded, encoded and request-alias values without requests or files', async () => {
  const f = await gateway();
  try {
    const owner = JSON.stringify({ kind: 'personal', userId: twice });
    const created = data(await bin(['api-keys', 'create', '--name', `prefix ${family}`, '--description', link, '--owner', owner,
      '--all-models', '--dry-run', '--json'], f.env));
    assert.deepEqual(created.preview.request, { action: 'create-inference-key', name: maskedValue, allowedModels: null, secretless: false,
      description: maskedValue, owner: { kind: 'personal', userId: maskedValue, workspaceId: null }, profile: 'default', origin: f.origin });
    assert.equal(created.preview.applied, false); assert.equal(created.preview.limitations.length, 2);
    const alias = data(await bin(['api-keys', 'create', '--name', 'abc12 build', '--description', 'password=abc12', '--all-models',
      '--dry-run', '--json'], f.env), ['abc12']);
    assert.equal(alias.preview.request.name, maskedValue); assert.equal(alias.preview.request.description, maskedValue);
    const hosted = data(await bin([...create, '--host', credentialHost, '--dry-run', '--json'], f.env));
    assert.deepEqual(hosted.preview.request, { action: 'create-inference-key', name: 'Build', allowedModels: null, secretless: false,
      profile: 'default', origin: maskedValue });
    const labelled = data(await bin([...create, '--profile', 'tokedex_pat_reviewonly', '--dry-run', '--json'], f.env));
    assert.deepEqual(labelled.preview.request, { action: 'create-inference-key', name: 'Build', allowedModels: null, secretless: false,
      profile: maskedValue, origin: f.origin });
    const revoked = data(await bin(['api-keys', 'revoke', '--id', 'tokedex_pat_reviewonly', '--dry-run', '--json'], f.env));
    assert.deepEqual(revoked.preview.request, { action: 'revoke-inference-key', id: maskedValue, profile: 'default', origin: f.origin });
    for (const operation of ['set', 'remove']) {
      const preview = data(await bin(['providers', 'keys', operation, '--name', 'prefix_tokedex_ik_reviewonly', '--dry-run',
        ...(operation === 'set' ? ['--value-env', 'REVIEW_PROVIDER'] : []), '--json'], f.env));
      assert.equal(preview.preview.request.name, maskedValue);
    }
    assert.deepEqual(filtered(await bin(['api-keys', 'create', '--name', `prefix ${family}`, '--description', link, '--all-models', '--dry-run', '--json',
      '--jq', '.data.preview.request.name, .data.preview.request.description'], f.env)), [maskedValue, maskedValue]);
    const fallback = await bin(['api-keys', 'create', '--name', `prefix ${family}`, '--description', link, '--all-models', '--dry-run', '--json',
      '--jq', runtimeFailure], f.env);
    assert.equal(fallback.code, 1); clean(fallback);
    assert.equal(JSON.parse(fallback.stderr).error.code, 'PREVIEW_JQ_FAILED');
    assert.equal(JSON.parse(fallback.stdout).data.preview.request.description, maskedValue);
    assert.equal(f.requests.length, 0); assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); }
});

test('auth login and logout dry-runs mask a profile label equal to the environment bearer without custody', async () => {
  const f = await gateway();
  try {
    const env = { ...f.env, TOKEDEX_TOKEN: 'synthetic-review-bearer' };
    for (const [operation, flags] of [['login', ['--method', 'token']], ['logout', []]] as const) {
      for (const profile of ['synthetic-review-bearer', 'tokedex_ik_reviewonly']) {
        const preview = data(await bin(['auth', operation, ...flags, '--profile', profile, '--dry-run', '--json'], env), ['synthetic-review-bearer']);
        assert.deepEqual(preview.profile, { name: maskedValue, origin: f.origin });
        assert.equal(preview.preview.request.profile, maskedValue);
        assert.equal(preview.preview.request.credential, 'bearer');
        assert.equal(preview.preview.request.action, operation === 'login'
          ? 'replace-local-bearer-profile-after-validation' : 'remove-selected-local-bearer-profile');
      }
      const ordinary = data(await bin(['auth', operation, ...flags, '--profile', 'cedar', '--dry-run', '--json'], env), ['synthetic-review-bearer']);
      assert.deepEqual(ordinary.profile, { name: 'cedar', origin: f.origin });
      assert.equal(ordinary.preview.request.profile, 'cedar');
      const hosted = data(await bin(['auth', operation, ...flags, '--profile', 'cedar', '--host', credentialHost, '--dry-run', '--json'], env),
        ['synthetic-review-bearer']);
      assert.deepEqual(hosted.profile, { name: 'cedar', origin: maskedValue });
      assert.equal(hosted.preview.request.origin, maskedValue);
    }
    assert.equal(f.requests.length, 0); assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); }
});

test('an alias only under a dropped secret-named reply field protects echoes in other records', async () => {
  const f = await gateway({
    'GET /control/v1/inference-keys': { object: 'list', data: [{ ...key, name: 'Alpha', extensions: { secret: dropped } },
      { ...key, id: 'review-key-2', name: `echo ${dropped}` }], page: { hasMore: false, next: null } },
    'GET /control/keys': [{ name: 'ALPHA_KEY', source: 'store', token: dropped }, { name: `BRAVO_${dropped}`, source: 'store' }],
    'GET /control/v1/me': { ...plainPrincipal, name: `${dropped} operator`, token: dropped },
    'POST /control/v1/inference-keys': { ...key, name: `echo ${dropped}`, status: 'awaiting_pickup', token: null, extensions: { secret: dropped } },
    'POST /control/v1/inference-keys/review-key-1/revoke': { ...key, name: `echo ${dropped}`, status: 'revoked', extensions: { secret: dropped } },
  });
  try {
    assert.deepEqual(data(await bin(['api-keys', 'list', '--json'], f.env), [dropped]).keys.map((entry: { name: string }) => entry.name),
      ['Alpha', maskedValue]);
    assert.deepEqual(data(await bin(['providers', 'keys', 'list', '--json'], f.env), [dropped]).bindings,
      [{ name: 'ALPHA_KEY', source: 'store' }, { name: maskedValue, source: 'store' }]);
    assert.equal(data(await bin(['auth', 'status', '--json'], f.env), [dropped]).principal.name, maskedValue);
    const offered = data(await bin([...create, '--secretless', '--json'], f.env), [dropped]);
    assert.deepEqual(offered.key, { id: 'review-key-1', name: maskedValue, status: 'awaiting_pickup', createdAt: key.createdAt, expiresAt: null });
    assert.deepEqual(offered.credential, { delivered: false, destination: 'none' });
    const revoked = data(await bin(['api-keys', 'revoke', '--id', 'review-key-1', '--json'], f.env), [dropped]);
    assert.deepEqual(revoked.key, { id: 'review-key-1', name: maskedValue, status: 'revoked', createdAt: key.createdAt, expiresAt: null });
  } finally { await f.close(); }
});

test('real logout masks with the saved token and environment bearer before removal', async () => {
  const f = await gateway({ 'GET /control/v1/me': plainPrincipal });
  try {
    data(await bin(['auth', 'login', '--method', 'token', '--profile', 'zzlabel', '--json'], f.env));
    const path = join(f.custody, 'zzlabel.json'); const before = await readFile(path, 'utf8');
    // A one-letter environment bearer matches the masker's own context names, so masking must refuse before the unlink.
    refused(await bin(['auth', 'logout', '--profile', 'zzlabel', '--json'], { ...f.env, TOKEDEX_TOKEN: 'e' }), 7, 'OUTPUT_MASK_LIMIT', ['zzlabel']);
    assert.equal(await readFile(path, 'utf8'), before); assert.deepEqual(await readdir(f.custody), ['zzlabel.json']);
    // The same refusal driven only by a saved token, with no environment bearer.
    await writeFile(join(f.custody, 'zz9.json'), `${JSON.stringify({ version: 1, kind: 'bearer', origin: f.origin, token: 'e' })}\n`, { mode: 0o600 });
    const saved = await readFile(join(f.custody, 'zz9.json'), 'utf8');
    refused(await bin(['auth', 'logout', '--profile', 'zz9', '--json'], { ...f.env, TOKEDEX_TOKEN: undefined }), 7, 'OUTPUT_MASK_LIMIT', ['zz9']);
    assert.equal(await readFile(join(f.custody, 'zz9.json'), 'utf8'), saved);
    assert.deepEqual((await readdir(f.custody)).sort(), ['zz9.json', 'zzlabel.json']);
    const removed = data(await bin(['auth', 'logout', '--profile', 'zzlabel', '--json'], { ...f.env, TOKEDEX_TOKEN: 'zzlabel' }), ['zzlabel']);
    assert.deepEqual(removed, { profile: { name: maskedValue, origin: f.origin }, removed: true, remoteRevoked: false, warning: null, preview: null });
    assert.deepEqual(await readdir(f.custody), ['zz9.json']);
    assert.equal(f.requests.length, 1);
  } finally { await f.close(); }
});

test('credentials the command handled are known secrets for the post-reply masking pass', async () => {
  // Four characters: too short for the reply's token field to teach the alias by name, so only the known entry masks its echo.
  const minted = 'Z+/='; const echoed = encodeURIComponent(encodeURIComponent(minted));
  const f = await gateway({ 'POST /control/v1/inference-keys': { ...key, name: echoed, token: minted },
    'PUT /control/keys/ALPHA': { name: 'ALPHA', set: true, setAt: '2026-01-01T00:00:00.000Z' } });
  try {
    const path = join(f.directory, 'minted.key');
    const created = data(await bin([...create, '--token-file', path, '--json'], f.env), [echoed, encodeURIComponent(minted), minted]);
    assert.deepEqual(created.key, { id: 'review-key-1', name: maskedValue, status: 'active', createdAt: key.createdAt, expiresAt: null });
    assert.equal(await readFile(path, 'utf8'), `${minted}\n`);
    // The provider value 'set' names only reply fields (set, setAt), so it passes the request pre-flight; known after the
    // reply, it collides two masked names and the accepted write reports applied-but-invalid with no values.
    const set = await bin(['providers', 'keys', 'set', '--name', 'ALPHA', '--value-env', 'REVIEW_PROVIDER', '--json'], { ...f.env, REVIEW_PROVIDER: 'set' });
    refused(set, 1, 'CHANGE_APPLIED_RESPONSE_INVALID');
    assert.deepEqual(f.requests.map(({ method, path: route, body }) => ({ method, route, body })), [
      { method: 'POST', route: '/control/v1/inference-keys', body: { name: 'Build', allowedModels: null, secretless: false } },
      { method: 'PUT', route: '/control/keys/ALPHA', body: { value: 'set' } }]);
  } finally { await f.close(); }
});

test('a request assignment alias protects its echo in the created key name', async () => {
  const f = await gateway();
  try {
    f.routes['POST /control/v1/inference-keys'] = { ...key, name: 'echo abc12', status: 'awaiting_pickup', token: null };
    const offered = data(await bin([...create, '--description', 'password=abc12', '--secretless', '--json'], f.env), ['abc12']);
    assert.equal(offered.key.name, maskedValue); assert.equal(offered.key.id, 'review-key-1');
    f.routes['POST /control/v1/inference-keys'] = { ...key, name: 'echo abc12', token: issued };
    const path = join(f.directory, 'alias.key');
    const delivered = data(await bin([...create, '--description', 'password=abc12', '--token-file', path, '--json'], f.env), ['abc12']);
    assert.equal(delivered.key.name, maskedValue); assert.equal(await readFile(path, 'utf8'), `${issued}\n`);
  } finally { await f.close(); }
});

test('a link fragment in one projected leaf protects a bare echo in another leaf', async () => {
  const f = await gateway({ 'GET /control/v1/inference-keys': { object: 'list',
    data: [{ ...key, name: 'https://elsewhere.invalid/#invite=CrossLeafToken9' }, { ...key, id: 'review-key-2', name: 'CrossLeafToken9' }],
    page: { hasMore: true, next: 'CrossLeafToken9' } } });
  try {
    const listed = data(await bin(['api-keys', 'list', '--json'], f.env), ['CrossLeafToken9']);
    assert.deepEqual(listed.keys.map((entry: { name: string }) => entry.name), [maskedValue, maskedValue]);
    assert.equal(listed.nextCursor, maskedValue);
  } finally { await f.close(); }
});


test('a timestamp under the raw secrets array masks no equal key timestamp, while a secret-shaped one there still does', async () => {
  const lookalike = `${key.createdAt.slice(0, -1)}0000000000Z`;
  const f = await gateway({ 'GET /control/v1/inference-keys': { object: 'list',
    data: [{ ...key, secrets: [{ generation: 0, state: 'live', createdAt: key.createdAt }] },
      { ...key, id: 'review-key-2', createdAt: lookalike, secrets: [{ generation: 0, state: 'live', createdAt: lookalike }] }], page: { hasMore: false, next: null } } });
  try {
    const listed = data(await bin(['api-keys', 'list', '--json'], f.env));
    assert.deepEqual(listed.keys, [{ id: 'review-key-1', name: 'Build', status: 'active', createdAt: key.createdAt, expiresAt: null },
      { id: 'review-key-2', name: 'Build', status: 'active', createdAt: maskedValue, expiresAt: null }]);
  } finally { await f.close(); }
});

test('api-keys list shows a default page of rotated keys, refuses a page too large to mask and names a smaller page the generic api command serves', async () => {
  const keys = Array.from({ length: 200 }, (_, index) => gatewayKey(index, 1));
  const f = await gateway({ 'GET /control/v1/inference-keys': gatewayPage(keys.slice(0, 50), 50),
    'GET /control/v1/inference-keys?limit=20': gatewayPage(keys.slice(0, 20), 20) });
  try {
    assert.deepEqual(data(await bin(['api-keys', 'list', '--json'], f.env)).keys.map((entry: { createdAt: string }) => entry.createdAt),
      keys.slice(0, 50).map((entry) => entry.createdAt));
    f.routes['GET /control/v1/inference-keys'] = gatewayPage(keys, 200);
    const refusal = await bin(['api-keys', 'list', '--json'], f.env);
    refused(refusal, 7, 'OUTPUT_MASK_LIMIT', [keys[0]!.id, 'Build 0']);
    assert.ok(JSON.parse(refusal.stderr).error.fix.includes('tokedex api GET /control/v1/inference-keys --field limit=20 --json'), refusal.stderr);
    const page = data(await bin(smallerPage, f.env));
    assert.equal(page.request.path, '/control/v1/inference-keys?limit=20');
    assert.equal(page.response.status, 200); assert.equal(page.response.notice, null);
    assert.deepEqual(page.response.body.data.map((entry: { id: string; name: string }) => [entry.id, entry.name]),
      keys.slice(0, 20).map((entry) => [entry.id, entry.name]));
    assert.deepEqual(f.requests.map(({ method, path }) => `${method} ${path}`),
      ['GET /control/v1/inference-keys', 'GET /control/v1/inference-keys', 'GET /control/v1/inference-keys?limit=20']);
  } finally { await f.close(); }
});

test('writes whose own request cannot be masked refuse before dispatch or token-file reservation', async () => {
  const f = await gateway({ 'POST /control/v1/inference-keys': { ...key, token: issued },
    'POST /control/v1/inference-keys/k1/revoke': { ...key, id: 'k1', status: 'revoked' },
    'PUT /control/keys/SYNTHETIC_KEY': { name: 'SYNTHETIC_KEY', set: true }, 'DELETE /control/keys/SYNTHETIC_KEY': { removed: 'SYNTHETIC_KEY' } });
  try {
    const path = join(f.directory, 'never.key');
    // A one-character alias matches the masker's own context names, a limit known before anything is sent.
    for (const [args, env] of [[[...create, '--description', 'token=es', '--token-file', path], f.env],
      [['providers', 'keys', 'set', '--name', 'SYNTHETIC_KEY', '--value-env', 'REVIEW_PROVIDER'], { ...f.env, REVIEW_PROVIDER: 'e' }],
      [[...create, '--token-file', path, '--profile', 'zz9'], { ...f.env, TOKEDEX_TOKEN: 'e' }],
      [['api-keys', 'revoke', '--id', 'k1', '--profile', 'zz9'], { ...f.env, TOKEDEX_TOKEN: 'e' }],
      [['providers', 'keys', 'remove', '--name', 'SYNTHETIC_KEY', '--profile', 'zz9'], { ...f.env, TOKEDEX_TOKEN: 'e' }]] as const) {
      const result = await bin([...args, '--json'], env);
      refused(result, 7, 'OUTPUT_MASK_LIMIT', ['token=es']);
      assert.match(JSON.parse(result.stderr).error.hint, /request.*nothing was sent/iu);
    }
    assert.equal(f.requests.length, 0); assert.deepEqual(await readdir(f.directory), []);
    // The pre-flight runs before the token file is reserved, so an unusable destination is never consulted.
    const existing = join(f.directory, 'existing.key');
    await writeFile(existing, 'synthetic-existing-contents\n', { mode: 0o600 });
    for (const target of [existing, join(f.directory, 'missing', 'new.key')]) {
      const result = await bin([...create, '--description', 'token=es', '--token-file', target, '--json'], f.env);
      refused(result, 7, 'OUTPUT_MASK_LIMIT', ['token=es']);
      assert.match(JSON.parse(result.stderr).error.hint, /request.*nothing was sent/iu);
    }
    assert.equal(await readFile(existing, 'utf8'), 'synthetic-existing-contents\n');
    assert.deepEqual(await readdir(f.directory), ['existing.key']);
    assert.equal(f.requests.length, 0);
  } finally { await f.close(); }
});

test('mask limits fail closed: reads exit 7 without values, accepted writes keep applied outcomes', async () => {
  const f = await gateway({ ...health, 'GET /control/v1/me': { ...plainPrincipal, extensions: many },
    'GET /control/v1/inference-keys': { object: 'list', data: [{ ...key, extensions: many }], page: { hasMore: false, next: null } },
    'GET /control/keys': [{ name: 'SYNTHETIC_KEY', source: 'store', extensions: many }],
    'PUT /control/keys/SYNTHETIC_KEY': { name: 'SYNTHETIC_KEY', set: true, extensions: many },
    'DELETE /control/keys/SYNTHETIC_KEY': { removed: 'SYNTHETIC_KEY', extensions: many },
    'POST /control/v1/inference-keys/review-key-1/revoke': { ...key, extensions: many } });
  try {
    const extra = ['sentinel-limit', 'Harbor operator', 'SYNTHETIC_KEY', 'review-key-1'];
    for (const args of [['auth', 'status', '--json'], ['api-keys', 'list', '--json'], ['providers', 'keys', 'list', '--json'],
      ['auth', 'login', '--method', 'token', '--json']]) {
      const result = await bin(args, f.env);
      refused(result, 7, 'OUTPUT_MASK_LIMIT', extra);
      if (args[0] === 'api-keys') assert.ok(JSON.parse(result.stderr).error.fix.includes('tokedex api GET /control/v1/inference-keys --field limit=20 --json'));
      else assert.doesNotMatch(result.stderr, /narrow|smaller|--limit|page size/iu, 'the hint promises no unavailable option');
    }
    assert.deepEqual(await readdir(f.directory), [], 'a refused login writes no profile');
    const doctor = await bin(['doctor', '--json=login'], f.env);
    assert.equal(doctor.code, 1); clean(doctor, extra);
    assert.deepEqual(JSON.parse(doctor.stdout).data.login, { ok: false, error: 'OUTPUT_MASK_LIMIT' });
    for (const args of [['api-keys', 'revoke', '--id', 'review-key-1'], ['providers', 'keys', 'set', '--name', 'SYNTHETIC_KEY', '--value-env', 'REVIEW_PROVIDER'],
      ['providers', 'keys', 'remove', '--name', 'SYNTHETIC_KEY']]) {
      refused(await bin([...args, '--json'], f.env), 1, 'CHANGE_APPLIED_RESPONSE_INVALID', ['sentinel-limit', 'review-key-1']);
    }
    f.routes['POST /control/v1/inference-keys'] = { ...key, extensions: many, token: issued };
    const path = join(f.directory, 'limit.key');
    refused(await bin([...create, '--token-file', path, '--json'], f.env), 1, 'KEY_CREATED_RESPONSE_INVALID', ['sentinel-limit', 'review-key-1']);
    assert.equal(await readFile(path, 'utf8'), `${issued}\n`);
    f.routes['POST /control/v1/inference-keys'] = { ...key, extensions: many, status: 'awaiting_pickup', token: null };
    refused(await bin([...create, '--secretless', '--json'], f.env), 1, 'KEY_CREATED_RESPONSE_INVALID', ['sentinel-limit', 'review-key-1']);
  } finally { await f.close(); }
});

test('budget objects print in clear, and an unknown secret-named object or array prints █ without failing', () => {
  const request = { method: 'PUT', path: '/control/v1/workspaces/ws_synthetic/guardrail', body: null };
  const budgets = { keyBudgetDefault: { window: 'month', limit: '5.00' }, guardrail: { keyBudgetMax: { window: 'week', limit: '2.25' }, keyRpmMax: 30 } };
  assert.deepEqual(maskedOutput({ request, output: budgets }, [bearer]), budgets);
  // Controls: null holds nothing, and a scalar is not a budget setting.
  assert.deepEqual(maskedOutput({ request, output: { keyBudgetDefault: null, keyBudgetMax: '5.00', budget: 5 } }, [bearer]),
    { keyBudgetDefault: null, keyBudgetMax: maskedValue, budget: 5 });
  const output = { keyBudgetDefault: { window: 'month', limit: family }, guardrail: { keyBudgetMax: family }, apiKey: { value: dropped },
    sessionTokens: [dropped], name: 'visible' };
  const shown = maskedOutput({ request, output }, [bearer]);
  assert.deepEqual(shown, { keyBudgetDefault: maskedValue, guardrail: { keyBudgetMax: maskedValue }, apiKey: maskedValue, sessionTokens: maskedValue, name: 'visible' });
  assert.doesNotMatch(JSON.stringify(shown), new RegExp(`${dropped}|tokedex_`, 'u'));
});

test('a directory keyed by a request secret is refused, never printed under the caller\'s own names', () => {
  const keyId = '01JD8X3K9QW8R5T2V7N4M6PABC';
  const output = { directory: { keys: { [keyId]: { name: 'bot', state: 'active' } } } };
  assert.deepEqual(maskedOutput({ request: { body: { name: 'visible' } }, output }, [bearer]), output);
  // The id is a gateway key id, so the directory is public, but its name is now a request secret.
  assert.throws(() => maskedOutput({ request: { body: { apiKey: keyId } }, output }, [bearer]), (error: unknown) =>
    error instanceof Error && !error.message.includes(keyId) && (error as { code?: string }).code === 'OUTPUT_MASK_LIMIT');
  // Keyed by a value that is not a key id, the directory is masked whole.
  assert.deepEqual(maskedOutput({ request: { body: { apiKey: dropped } }, output: { directory: { keys: { [dropped]: { name: 'bot', state: 'active' } } } } }, [bearer]),
    { directory: { keys: maskedValue } });
});


test('write jq runtime failure prints the already masked outcome', async () => {
  const f = await gateway({ 'POST /control/v1/inference-keys/review-key-1/revoke': { ...key, status: 'revoked', name: family, createdAt: percent },
    'PUT /control/keys/prefix_tokedex_ik_reviewonly': { name: 'prefix_tokedex_ik_reviewonly', set: true } });
  try {
    const revoked = await bin(['api-keys', 'revoke', '--id', 'review-key-1', '--json', '--jq', runtimeFailure], f.env);
    assert.equal(revoked.code, 1); clean(revoked, ['synthetic-filter-failure']);
    assert.equal(JSON.parse(revoked.stderr).error.code, 'CHANGE_APPLIED_JQ_FAILED');
    assert.deepEqual(JSON.parse(revoked.stdout).data.key, { id: 'review-key-1', name: maskedValue, status: 'revoked', createdAt: maskedValue, expiresAt: null });
    const set = await bin(['providers', 'keys', 'set', '--name', 'prefix_tokedex_ik_reviewonly', '--value-env', 'REVIEW_PROVIDER', '--json', '--jq', runtimeFailure], f.env);
    assert.equal(set.code, 1); clean(set, ['synthetic-filter-failure']);
    assert.equal(JSON.parse(set.stderr).error.code, 'CHANGE_APPLIED_JQ_FAILED');
    assert.deepEqual(JSON.parse(set.stdout).data.binding, { name: maskedValue, set: true });
  } finally { await f.close(); }
});

test('api masks a ULID-shaped key, spendKey or keyId parameter on any route, and an alert link in a reply', async () => {
  // A 26-character base32 secret, which passes the key id check.
  const b32 = 'JBSWY3DPEHPK3PXPJBSWY3DPEH';
  const f = await gateway();
  try {
    for (const path of [`/control/v1/identity-settings?key=${b32}`, `/control/v1/identity-settings?spendKey=${b32}`, `/observability/v1/calls?keyId=${b32}`]) {
      f.routes[`GET ${path}`] = { note: `see ${b32}` };
      const shown = data(await bin(['api', 'GET', path, '--json'], f.env), [b32]);
      assert.deepEqual([shown.request.path, shown.response.body], [maskedValue, { note: maskedValue }], path);
    }
    f.routes['GET /control/v1/workspaces'] = { link: `/spend/?ws=ws_synthetic&month=2026-09&by=model&spendKey=${b32}`, note: `see ${b32}` };
    const embedded = data(await bin(['api', 'GET', '/control/v1/workspaces', '--json'], f.env), [b32]);
    assert.deepEqual(embedded.response.body, { link: maskedValue, note: maskedValue });
  } finally { await f.close(); }
});
