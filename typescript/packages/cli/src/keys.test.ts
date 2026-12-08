import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, lstatSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import type { HttpResponseBody } from '@tokedex/gateway/http-types';
import { ACCESS_TOKEN_TYPES, LEGACY_VIRTUAL_KEY_PREFIX } from '../../gateway/dist/auth/access-token.js';
import { credentialTokenPrefixes } from './keys.js';
import { run } from './main.js';

const bearer = 'synthetic-admin-bearer';
const issued = 'synthetic-issued-credential';
const provider = 'synthetic-provider-credential';
const key = { object: 'inference_key', id: 'key-synthetic', name: 'Build', status: 'active', allowedModels: null, allowedProviders: null,
  createdAt: '2026-01-01T00:00:00.000Z', expiresAt: null, token: issued, extensions: { private: 'sentinel-private' } };
const create = ['api-keys', 'create', '--name', 'Build', '--all-models'];
const revoke = ['api-keys', 'revoke', '--id', 'key-synthetic'];
const set = ['providers', 'keys', 'set', '--name', 'SYNTHETIC_KEY'];
const remove = ['providers', 'keys', 'remove', '--name', 'SYNTHETIC_KEY'];
const view = ['api-keys', 'view', '--id', 'key-synthetic'];
const disable = ['api-keys', 'disable', '--id', 'key-synthetic'];
const enable = ['api-keys', 'enable', '--id', 'key-synthetic'];
const rotate = ['api-keys', 'rotate', '--id', 'key-synthetic'];
const day = 86_400_000;
const at = (offset: number) => new Date(Date.UTC(2026, 0, 1) + offset).toISOString();
// Shaped like the gateway's keyView: generation 0 is minted with the key, so it repeats the key's createdAt,
// and a rotation keeps the previous generation in grace until the notAfter the rotation reports.
function gatewayKey(rotations = 0, graceMs = day): HttpResponseBody<'GET /control/v1/inference-keys/:keyId'> {
  return { object: 'inference_key', id: 'key-synthetic', name: 'Build', description: null, preview: 'tokedex_ik_key-synthetic_…', status: 'active',
    owner: { kind: 'none', userId: null, workspaceId: null }, allowedModels: null, allowedProviders: null, limits: { rpm: null }, tags: [], extensions: {},
    heldBy: null, createdAt: at(0), createdBy: { kind: 'operator', id: null }, updatedAt: at(rotations * day), expiresAt: null,
    disabledAt: null, revokedAt: null, revokedReason: null, lastUsedAt: null, legacyFormat: false, revision: rotations,
    secrets: Array.from({ length: rotations + 1 }, (_, generation) => {
      const superseded = generation < rotations; const graced = superseded && generation === rotations - 1 && graceMs > 0;
      return { generation, state: !superseded ? 'current' : graced ? 'grace' : 'retired', format: 'v2', createdAt: at(generation * day),
        notAfter: superseded ? at((generation + 1) * day + (graced ? graceMs : 0)) : null,
        retiredAt: superseded && !graced ? at((generation + 1) * day) : null, lastUsedAt: null };
    }) };
}
function rotatedReply(graceMs = day) {
  const after = gatewayKey(1, graceMs);
  return { ...after, token: issued, shownOnce: 'Shown once.',
    rotated: { generation: 1, previousGeneration: 0, previousNotAfter: graceMs > 0 ? after.secrets[0]!.notAfter : null } };
}
const rotated = rotatedReply();

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'cli-keys-'));
  const requests: { method: string | undefined; path: string | undefined; body: unknown; authorization: string | undefined }[] = [];
  let status = 200; let reply: unknown = key; let beforeReply = () => {}; let type = 'application/json'; let hang = false;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const text = Buffer.concat(chunks).toString('utf8');
    requests.push({ method: req.method, path: req.url, body: text ? JSON.parse(text) : null, authorization: req.headers.authorization });
    beforeReply();
    if (hang) return;
    res.writeHead(status, { 'content-type': type, location: '/sentinel-private' });
    res.end(JSON.stringify(reply));
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  return { directory, requests, env: { TOKEDEX_HOST: `http://127.0.0.1:${address.port}`, TOKEDEX_TOKEN: bearer,
    HOME: directory, XDG_CONFIG_HOME: directory, PATH: process.env.PATH },
  reply: (body: unknown, code = 200, contentType = 'application/json') => { reply = body; status = code; type = contentType; },
  hang: () => { hang = true; },
  beforeReply: (fn: () => void) => { beforeReply = fn; },
  close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => { server.close(() => { resolve(); }); }); await rm(directory, { recursive: true, force: true }); } };
}
async function invoke(args: string[], env: Readonly<Record<string, string | undefined>>) {
  let stdout = ''; let stderr = '';
  const code = await run(args, { stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; } }, env);
  return { code, stdout, stderr };
}
async function bin(args: string[], env: Readonly<Record<string, string | undefined>>, input?: string) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [new URL('../dist/bin.js', import.meta.url).pathname, ...args], { env, stdio: 'pipe' });
    let stdout = ''; let stderr = ''; child.stdout.on('data', (text) => { stdout += String(text); });
    child.stderr.on('data', (text) => { stderr += String(text); }); child.on('error', reject);
    child.on('close', (code) => { resolve({ code: code ?? 1, stdout, stderr }); });
    child.stdin.on('error', () => {}); child.stdin.end(input);
  });
}
function success(result: { code: number; stdout: string; stderr: string }) {
  assert.equal(result.code, 0, result.stderr); assert.equal(result.stderr, '');
  assert.doesNotMatch(result.stdout, /synthetic-admin-bearer|synthetic-provider-credential|synthetic-issued-credential|sentinel-private/u);
  return JSON.parse(result.stdout).data;
}

test('providers keys set sends catalogue settings and protected credential inputs in one write', async () => {
  const f = await fixture();
  try {
    const companion = 'fixture-companion-credential';
    const main = `{
  "private_key": "${provider}"
}`;
    f.reply({ name: 'SYNTHETIC_KEY', set: true, extras: { echoed: [main, companion] } });
    const args = [...set, '--value-env', 'FIXTURE_INPUT', '--setting', 'FIXTURE_REGION=us-west-2',
      '--setting', 'FIXTURE_PROJECT=example-project', '--field-env', 'FIXTURE_COMPANION=EXPLICIT_COMPANION', '--json'];
    const preview = success(await bin([...args, '--dry-run'], {}));
    assert.deepEqual(preview.preview.request.fields, ['FIXTURE_REGION', 'FIXTURE_PROJECT', 'FIXTURE_COMPANION']);
    assert.equal(f.requests.length, 0);
    const result = await bin(args, { ...f.env, FIXTURE_INPUT: main, EXPLICIT_COMPANION: companion });
    assert.deepEqual(success(result), { binding: { name: 'SYNTHETIC_KEY', set: true }, preview: null });
    assert.ok(!result.stdout.includes(companion));
    assert.deepEqual(f.requests, [{ method: 'PUT', path: '/control/keys/SYNTHETIC_KEY', authorization: `Bearer ${bearer}`, body: {
      configuration: { settings: { FIXTURE_REGION: 'us-west-2', FIXTURE_PROJECT: 'example-project' }, credentials: { SYNTHETIC_KEY: main, FIXTURE_COMPANION: companion } },
    } }]);
  } finally { await f.close(); }
});

test('providers keys list includes public settings and warnings, and projects away credential values', async () => {
  const f = await fixture();
  try {
    f.reply([
      { name: 'FIXTURE_REGION', source: 'store', setting: { label: 'Region', value: 'us-west-2' } },
      { name: 'FIXTURE_KEY', source: 'environment', credentialValue: provider,
        configuration: [{ id: 'fixture', binding: 'FIXTURE_KEY', fields: [{ name: 'FIXTURE_KEY', kind: 'secret' }] }] },
      { name: 'FIXTURE_OTHER_KEY', source: 'environment', warning: 'Not used: FIXTURE_PRINCIPAL is set and takes precedence. Remove this key.' },
    ]);
    assert.deepEqual(success(await bin(['providers', 'keys', 'list', '--json'], f.env)), { bindings: [
      { name: 'FIXTURE_REGION', source: 'store', setting: { label: 'Region', value: 'us-west-2' } },
      { name: 'FIXTURE_KEY', source: 'environment' },
      { name: 'FIXTURE_OTHER_KEY', source: 'environment', warning: 'Not used: FIXTURE_PRINCIPAL is set and takes precedence. Remove this key.' },
    ] });
  } finally { await f.close(); }
});

// Every kind a signing provider binds, as the init wizard asks for it. Each is listed with its kind before it is set,
// and each credential kind is set by its own name as a plain value.
for (const [kind, name, settable] of [['key', 'AWS_BEDROCK_SECRET_ACCESS_KEY', true], ['companion', 'AWS_BEDROCK_ACCESS_KEY_ID', true],
  ['bearer-token', 'AWS_BEDROCK_API_KEY', true], ['slot', 'AWS_BEDROCK_REGION', false]] as const) {
  test(`providers keys list shows the Bedrock ${kind} with its kind${settable ? ', and set takes it by name' : ''}`, async () => {
    const f = await fixture();
    try {
      f.beforeReply(() => {
        const last = f.requests.at(-1);
        f.reply(last?.method === 'GET'
          ? [{ name, source: 'unset', kind, ...(kind === 'key' ? {} : { fieldOnly: true }), providers: ['amazon-bedrock'] }, { name: 'FIXTURE_UNMAPPED', source: 'store' }]
          : { name, set: true });
      });
      assert.deepEqual(success(await bin(['providers', 'keys', 'list', '--json'], f.env)), { bindings: [
        { name, source: 'unset', kind },
        // A stored credential no binding claims has no kind.
        { name: 'FIXTURE_UNMAPPED', source: 'store' },
      ] });
      if (!settable) return;
      const data = success(await bin(['providers', 'keys', 'set', '--name', name, '--value-env', 'SYNTHETIC_INPUT', '--json'], { ...f.env, SYNTHETIC_INPUT: provider }));
      assert.deepEqual(data.binding, { name, set: true });
      assert.deepEqual(f.requests.at(-1), { method: 'PUT', path: `/control/keys/${name}`, body: { value: provider }, authorization: `Bearer ${bearer}` });
    } finally { await f.close(); }
  });
}

test('providers keys list refuses a credential kind it does not know', async () => {
  const f = await fixture();
  try {
    f.reply([{ name: 'FIXTURE_KEY', source: 'unset', kind: 'synthetic-kind' }]);
    const result = await bin(['providers', 'keys', 'list', '--json'], f.env);
    assert.notEqual(result.code, 0); assert.equal(result.stdout, '');
  } finally { await f.close(); }
});

test('pickup explicitly refuses the bearer-only session gap without any effects', async () => {
  const f = await fixture();
  try {
    const result = await bin(['api-keys', 'pickup', '--id', 'key-synthetic', '--json'], { ...f.env, TOKEDEX_TOKEN: undefined });
    assert.equal(result.code, 7); assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr).error.code, 'SESSION_REQUIRED');
    assert.match(result.stderr, /dashboard.*session|session.*dashboard/u);
    assert.equal(f.requests.length, 0); assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); }
});


for (const [label, args] of [['create', [...create, '--token-file', '/unavailable/new.key']], ['revoke', revoke],
  ['set', [...set, '--value-file', '/unavailable/input.key']], ['remove', remove], ['disable', disable], ['enable', enable],
  ['rotate', [...rotate, '--grace', '1h', '--end-previous-grace', '--token-file', '/unavailable/new.key']]] as const) {
  test(`${label} dry-run is requested-only without authentication, secret reads, files or requests`, async () => {
    const f = await fixture();
    try {
      const requested = args.map((arg) => arg === '/unavailable/new.key' ? join(f.directory, 'new.key') : arg);
      const data = success(await bin([...requested, '--dry-run', '--json'], { ...f.env, TOKEDEX_TOKEN: undefined, XDG_CONFIG_HOME: '/unavailable/profile' }));
      assert.deepEqual({ applied: data.preview.applied, authoritative: data.preview.authoritative, basis: data.preview.basis },
        { applied: false, authoritative: false, basis: 'unavailable' });
      assert.equal(f.requests.length, 0); assert.deepEqual(await readdir(f.directory), []);
      assert.doesNotMatch(JSON.stringify(data), /unavailable\/input|unavailable\/new|token-file|value-file/u);
    } finally { await f.close(); }
  });
}


test('create never offers token JSON output, including explicit selection, jq and dry-run', async () => {
  const f = await fixture();
  try {
    f.reply(key, 201);
    for (const flags of [[], ['--json'], ['--json', '--jq', '.data.token'], ['--json=token'],
      ['--json=key,token'], ['--json=token', '--dry-run'], ['--json=token', '--token-file', join(f.directory, 'new.key')]]) {
      const result = await invoke([...create, ...flags], f.env);
      assert.equal(result.code, 2); assert.equal(result.stdout, '');
      assert.doesNotMatch(result.stderr, /synthetic-issued/u);
    }
    assert.equal(f.requests.length, 0);
    assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); }
});

test('create delivers a file but never the token through bare JSON, selected fields or jq', async () => {
  const f = await fixture();
  try {
    f.reply(key, 201);
    for (const [index, flags] of [[], ['--json'], ['--json=key,credential'], ['--json', '--jq', '.data']].entries()) {
      const path = join(f.directory, `new-${index}.key`);
      const result = await bin([...create, '--token-file', path, ...flags], f.env);
      success(result);
      assert.equal(await readFile(path, 'utf8'), `${issued}\n`);
    }
    assert.equal(f.requests.length, 4);
  } finally { await f.close(); }
});

for (const replacement of ['file', 'symlink']) test(`committed create refuses a destination replaced with ${replacement} without overwriting or printing token`, async () => {
  const f = await fixture(); const path = join(f.directory, 'new.key'); const target = join(f.directory, 'target.key');
  try {
    await writeFile(target, 'synthetic-replacement', { mode: 0o600 }); f.reply(key, 201);
    f.beforeReply(() => {
      unlinkSync(path);
      if (replacement === 'file') writeFileSync(path, 'synthetic-replacement', { mode: 0o600 });
      else symlinkSync(target, path);
    });
    const result = await bin([...create, '--token-file', path, '--json'], f.env);
    assert.equal(result.code, 1); assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr).error.code, 'KEY_CREATED_DELIVERY_FAILED');
    assert.doesNotMatch(result.stderr, /synthetic-issued/u);
    assert.equal(await readFile(path, 'utf8'), 'synthetic-replacement');
    assert.equal(await readFile(target, 'utf8'), 'synthetic-replacement'); assert.equal(f.requests.length, 1);
  } finally { await f.close(); }
});

test('committed create retains delivered token when public metadata is malformed', async () => {
  const f = await fixture(); const path = join(f.directory, 'new.key');
  try {
    f.reply({ ...key, name: null }, 201);
    const result = await bin([...create, '--token-file', path, '--json'], f.env);
    assert.equal(result.code, 1); assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr).error.code, 'KEY_CREATED_RESPONSE_INVALID');
    assert.equal(await readFile(path, 'utf8'), `${issued}\n`); assert.equal(f.requests.length, 1);
    assert.doesNotMatch(result.stderr, /synthetic-issued/u);
  } finally { await f.close(); }
});


test('key write jq failure reports the applied safe envelope and retains token only in file', async () => {
  const f = await fixture(); const path = join(f.directory, 'new.key');
  try {
    f.reply(key, 201);
    const result = await bin([...create, '--token-file', path, '--json', '--jq', '., error("sentinel-private")'], f.env);
    assert.equal(result.code, 1); assert.equal(JSON.parse(result.stderr).error.code, 'CHANGE_APPLIED_JQ_FAILED');
    assert.equal(JSON.parse(result.stdout).data.key.id, key.id);
    assert.doesNotMatch(result.stdout + result.stderr, /synthetic-issued|synthetic-admin|sentinel-private/u);
    assert.equal(await readFile(path, 'utf8'), `${issued}\n`); assert.equal(f.requests.length, 1);
  } finally { await f.close(); }
});

test('secretless create and revoke use exact routes and sanitized public outcomes', async () => {
  const f = await fixture();
  try {
    f.reply({ ...key, token: null, status: 'awaiting_pickup' }, 201);
    const offered = success(await invoke([...create, '--secretless', '--json'], f.env));
    assert.equal(offered.key.status, 'awaiting_pickup'); assert.equal(offered.token, undefined);
    assert.deepEqual(f.requests[0]!.body, { name: 'Build', allowedModels: null, secretless: true });
    f.reply({ ...key, status: 'revoked', propagation: { boundMs: 100 }, token: issued });
    const revoked = success(await invoke([...revoke, '--json'], f.env));
    assert.equal(revoked.key.status, 'revoked'); assert.doesNotMatch(JSON.stringify(revoked), /synthetic-issued/u);
    assert.deepEqual(f.requests[1], { method: 'POST', path: '/control/v1/inference-keys/key-synthetic/revoke', body: {}, authorization: `Bearer ${bearer}` });
  } finally { await f.close(); }
});


test('another personal holder dispatches nonsecretless refusal and secretless offer through gateway policy', async () => {
  const f = await fixture(); const owner = { kind: 'personal', userId: 'synthetic-other-person', workspaceId: null };
  try {
    f.reply({ error: { code: 'permission_denied', message: 'sentinel-private' } }, 403);
    const result = await bin([...create, '--owner', JSON.stringify(owner), '--token-file', join(f.directory, 'new.key'), '--json'], f.env);
    assert.equal(result.code, 4); assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr).error.code, 'FORBIDDEN'); assert.match(result.stderr, /--secretless/u);
    assert.doesNotMatch(result.stderr, /sentinel-private|synthetic-other-person/u);
    assert.deepEqual(await readdir(f.directory), []);
    f.reply({ ...key, token: null, status: 'awaiting_pickup' }, 201);
    success(await bin([...create, '--owner', JSON.stringify(owner), '--secretless', '--json'], f.env));
    assert.deepEqual(f.requests.map((request) => request.body), [
      { name: 'Build', allowedModels: null, secretless: false, owner }, { name: 'Build', allowedModels: null, secretless: true, owner }]);
    assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); }
});

test('owner JSON dry-run preserves the requested owner without authentication or custody', async () => {
  const f = await fixture(); const owner = { kind: 'personal', userId: 'synthetic-person', workspaceId: null };
  try {
    const data = success(await bin([...create, '--owner', JSON.stringify(owner), '--secretless', '--dry-run', '--json'],
      { ...f.env, TOKEDEX_TOKEN: undefined, XDG_CONFIG_HOME: '/unavailable/profile' }));
    assert.deepEqual(data.preview.request.owner, owner); assert.equal(data.preview.authoritative, false);
    assert.equal(f.requests.length, 0); assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); }
});

test('owner rejects malformed shapes safely before gateway or destination effects', async () => {
  const f = await fixture();
  try {
    for (const owner of ['not-json', null, [], {}, { kind: 'other' }, { kind: 'personal', userId: 42 },
      { kind: 'service', workspaceId: false }, { kind: 'none', extra: 'sentinel-private' }]) {
      const result = await bin([...create, '--owner', typeof owner === 'string' ? owner : JSON.stringify(owner), '--token-file', join(f.directory, 'new.key'), '--json'], f.env);
      assert.equal(result.code, 2); assert.equal(result.stdout, ''); assert.doesNotMatch(result.stderr, /sentinel-private|not-json/u);
    }
    assert.equal(f.requests.length, 0); assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); }
});

test('provider set accepts protected file, redirected stdin and explicitly named environment input', async () => {
  const f = await fixture(); const path = join(f.directory, 'input.key');
  try {
    await writeFile(path, `${provider}\n`, { mode: 0o600 });
    f.reply({ name: 'SYNTHETIC_KEY', set: true, token: issued });
    for (const flags of [['--value-file', path], ['--value-stdin'], ['--value-env', 'SYNTHETIC_INPUT']]) {
      const data = success(await bin([...set, ...flags, '--json'], { ...f.env, SYNTHETIC_INPUT: provider }, `${provider}\n`));
      assert.deepEqual(data.binding, { name: 'SYNTHETIC_KEY', set: true });
    }
    assert.equal(f.requests.length, 3);
    for (const request of f.requests) assert.deepEqual(request, { method: 'PUT', path: '/control/keys/SYNTHETIC_KEY', body: { value: provider }, authorization: `Bearer ${bearer}` });
  } finally { await f.close(); }
});

// An invented service-account-shaped JSON credential. Its private key holds spaces even when the JSON is compacted; no key material.
const serviceAccount = JSON.stringify({ type: 'service_account', project_id: 'synthetic-project', private_key_id: 'synthetic-key-id',
  private_key: 'synthetic private key material with spaces', client_email: 'synthetic-account@synthetic.invalid' });

test('provider set sends one JSON credential with whitespace inside it as a jsonCredential write, which the gateway binds', async () => {
  const f = await fixture(); const path = join(f.directory, 'service-account.json');
  try {
    await writeFile(path, `${serviceAccount}\n`, { mode: 0o600 });
    // The gateway decides the binding: it takes the JSON for SYNTHETIC_KEY and refuses it for the ordinary SYNTHETIC_BEARER.
    f.beforeReply(() => {
      const last = f.requests.at(-1);
      if (last?.path?.endsWith('/SYNTHETIC_BEARER')) f.reply({ error: { type: 'invalid_request_error', message: 'SYNTHETIC_BEARER is not a JSON credential binding, so it takes no jsonCredential' } }, 400);
      else f.reply({ name: 'SYNTHETIC_KEY', set: true });
    });
    for (const flags of [['--value-file', path], ['--value-stdin'], ['--value-env', 'SYNTHETIC_INPUT']]) {
      const data = success(await bin([...set, ...flags, '--json'], { ...f.env, SYNTHETIC_INPUT: serviceAccount }, `${serviceAccount}\n`));
      assert.deepEqual(data.binding, { name: 'SYNTHETIC_KEY', set: true });
    }
    // One write per run and no binding read: the credentials.manage write alone carries the JSON, never as a plain value.
    assert.deepEqual(f.requests.map((request) => [request.method, request.body]), Array.from({ length: 3 }, () => ['PUT', { jsonCredential: serviceAccount }]));
    const ordinary = await bin(['providers', 'keys', 'set', '--name', 'SYNTHETIC_BEARER', '--value-stdin', '--json'], f.env, serviceAccount);
    assert.notEqual(ordinary.code, 0); assert.equal(ordinary.stdout, '');
    assert.doesNotMatch(ordinary.stderr, /synthetic private key/u);
    assert.deepEqual(f.requests.at(-1)?.body, { jsonCredential: serviceAccount });
    // Whitespace outside one JSON object is refused before any request: plain text, stray edges, broken JSON, an array.
    const before = f.requests.length;
    for (const input of ['synthetic provider credential', ` ${serviceAccount}`, `${serviceAccount} `, serviceAccount.slice(0, -1), '["synthetic", "array"]']) {
      const result = await bin([...set, '--value-stdin', '--json'], f.env, input);
      assert.notEqual(result.code, 0); assert.equal(result.stdout, '');
      assert.match(result.stderr, /Invalid provider credential input/u);
      assert.doesNotMatch(result.stderr, /synthetic private key|synthetic provider credential/u);
    }
    assert.equal(f.requests.length, before);
  } finally { await f.close(); }
});

test('provider environment and stdin dry-runs never consume secret inputs', async () => {
  const f = await fixture();
  try {
    const env = { ...f.env, get SYNTHETIC_INPUT(): string { throw new Error('Synthetic input was read'); } };
    success(await invoke([...set, '--value-env', 'SYNTHETIC_INPUT', '--dry-run', '--json'], env));
    success(await bin([...set, '--value-stdin', '--dry-run', '--json'], f.env, 'invalid\nmultiline\ninput'));
    assert.equal(f.requests.length, 0); assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); }
});

for (const operation of ['set', 'remove']) test(`provider ${operation} rejects binding names containing the resolved bearer before any request or output`, async () => {
  const f = await fixture();
  try {
    for (const name of [bearer, `PREFIX_${bearer}_SUFFIX`]) {
      f.reply(operation === 'set' ? { name, set: true } : { removed: name });
      for (const flags of [['--json'], ['--json', '--jq', '.data'], ['--json', '--jq', '., error("sentinel-private")']]) {
        const result = await bin(['providers', 'keys', operation, '--name', name,
          ...(operation === 'set' ? ['--value-env', 'SYNTHETIC_INPUT'] : []), ...flags], { ...f.env, SYNTHETIC_INPUT: provider });
        assert.equal(result.code, 2); assert.equal(result.stdout, '');
        assert.doesNotMatch(result.stderr, /synthetic-admin-bearer|synthetic-provider-credential|sentinel-private/u);
        assert.equal(f.requests.length, 0);
      }
    }
    assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); }
});

test('failed create reports cleanup uncertainty and primary refusal without hiding an empty reservation', async () => {
  const f = await fixture(); const path = join(f.directory, 'new.key');
  try {
    f.reply({ error: 'sentinel-private', token: issued }, 403);
    f.beforeReply(() => { chmodSync(f.directory, 0o500); });
    const result = await bin([...create, '--token-file', path, '--json'], f.env);
    assert.equal(await readFile(path, 'utf8'), '');
    assert.equal(f.requests.length, 1);
    assert.deepEqual(await readdir(f.directory), ['new.key']);
    assert.equal(result.code, 1); assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr).error.code, 'TOKEN_FILE_CLEANUP_UNCERTAIN');
    assert.match(result.stderr, /FORBIDDEN/u); assert.match(result.stderr, /inspect|Inspect/u);
    assert.doesNotMatch(result.stderr, /synthetic-issued|synthetic-admin|sentinel-private|cli-keys-/u);
  } finally { chmodSync(f.directory, 0o700); await f.close(); }
});

test('provider input rejects insecure files, multiline, empty, oversized, missing env and literal values', async () => {
  const f = await fixture(); const path = join(f.directory, 'input.key'); const link = join(f.directory, 'link.key');
  try {
    await writeFile(path, provider, { mode: 0o644 }); await symlink(path, link);
    for (const [flags, input] of [[['--value-file', path], ''], [['--value-file', link], ''],
      [['--value-stdin'], ''], [['--value-stdin'], 'line\nline'], [['--value-stdin'], 'x'.repeat(8195)],
      [['--value-env', 'MISSING_SYNTHETIC'], ''], [['--value', provider], ''],
      [['--value-env', 'INVALID=NAME'], ''], [['--value-env', 'SYNTHETIC_INPUT', '--value-stdin'], provider]] as const) {
      const result = await bin([...set, ...flags, '--json'], { ...f.env, SYNTHETIC_INPUT: provider }, input);
      assert.notEqual(result.code, 0); assert.equal(result.stdout, '');
      assert.doesNotMatch(result.stderr, /synthetic-provider-credential|line\nline/u);
    }
    await chmod(path, 0o600);
    assert.equal(f.requests.length, 0);
  } finally { await f.close(); }
});


test('token delivery preflight refuses existing files and symlinks before POST', async () => {
  const f = await fixture(); const path = join(f.directory, 'existing.key'); const link = join(f.directory, 'link.key');
  try {
    await writeFile(path, 'synthetic-existing', { mode: 0o600 }); await symlink(path, link);
    for (const target of [path, link, join(f.directory, 'missing', 'new.key')]) {
      const result = await invoke([...create, '--token-file', target, '--json'], f.env);
      assert.notEqual(result.code, 0); assert.equal(result.stdout, '');
    }
    assert.equal(f.requests.length, 0); assert.equal(await readFile(path, 'utf8'), 'synthetic-existing');
  } finally { await f.close(); }
});

for (const args of [[...create, '--token-file', '/unavailable/new.key'], revoke,
  [...set, '--value-file', '/unavailable/input.key'], remove, disable, enable, [...rotate, '--token-file', '/unavailable/new.key']]) test(`${args.slice(0, 3).join(' ')} validates output selection and jq before effects`, async () => {
  const f = await fixture();
  try {
    for (const flags of [['--json=unknown'], ['--json', '--jq', 'bad(']]) {
      const result = await invoke([...args, ...flags], f.env);
      assert.equal(result.code, 2); assert.equal(result.stdout, '');
    }
    assert.equal(f.requests.length, 0); assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); }
});

test('gateway redirects and errors are sanitized and never retried', async () => {
  const f = await fixture();
  try {
    for (const status of [302, 400, 401, 403, 404, 409, 500]) {
      f.reply({ error: provider, token: issued }, status);
      const result = await invoke([...remove, '--json'], f.env);
      assert.notEqual(result.code, 0); assert.equal(result.stdout, '');
      assert.doesNotMatch(result.stderr, /synthetic-provider|synthetic-issued|sentinel-private/u);
    }
    assert.equal(f.requests.length, 7);
  } finally { await f.close(); }
});

test('successful writes with malformed public replies report applied changes, not safe-to-repeat refusals', async () => {
  const f = await fixture();
  try {
    f.reply({ token: issued, private: 'sentinel-private' });
    for (const args of [revoke, [...set, '--value-env', 'SYNTHETIC_INPUT'], remove]) {
      const result = await bin([...args, '--json'], { ...f.env, SYNTHETIC_INPUT: provider });
      assert.equal(result.code, 1); assert.equal(result.stdout, '');
      assert.equal(JSON.parse(result.stderr).error.code, 'CHANGE_APPLIED_RESPONSE_INVALID');
      assert.match(result.stderr, /before.*repeat/u);
      assert.doesNotMatch(result.stderr, /synthetic-issued|synthetic-provider|sentinel-private/u);
    }
    assert.equal(f.requests.length, 3);
  } finally { await f.close(); }
});

for (const [label, command, dryRun] of [
  ['provider set dry-run', 'set', true], ['key revoke dry-run', 'revoke', true],
  ['key revoke live', 'revoke', false], ['key create name live', 'create', false],
  ['provider remove dry-run', 'remove', true], ['key create name dry-run', 'create', true],
] as const) test(`public request rejects environment bearer in ${label} without effects`, async () => {
  const f = await fixture();
  try {
    f.reply({ ...key, name: bearer }, 201);
    const args = command === 'create'
      ? ['api-keys', 'create', '--name', bearer, '--all-models', '--token-file', join(f.directory, 'new.key')]
      : command === 'revoke' ? ['api-keys', 'revoke', '--id', bearer]
        : ['providers', 'keys', command, '--name', bearer, ...(command === 'set' ? ['--value-file', '/unavailable/synthetic-input.key'] : [])];
    const result = await bin([...args, ...(dryRun ? ['--dry-run'] : []), '--json'],
      { ...f.env, ...(dryRun ? { XDG_CONFIG_HOME: '/unavailable/synthetic-profile' } : {}) });
    assert.deepEqual({ exit: result.code, stdoutEmpty: result.stdout === '',
      outputSecretFree: !`${result.stdout}${result.stderr}`.includes(bearer), requests: f.requests.length,
      files: await readdir(f.directory) },
    { exit: 2, stdoutEmpty: true, outputSecretFree: true, requests: 0, files: [] });
    assert.equal(JSON.parse(result.stderr).error.code, 'USAGE');
  } finally { await f.close(); }
});

test('public request dry-run checks nested strings without reading provider input or profile custody', async () => {
  const f = await fixture();
  try {
    const env = { ...f.env, get SYNTHETIC_INPUT(): string { throw new Error('Synthetic input was read'); },
      XDG_CONFIG_HOME: '/unavailable/synthetic-profile' };
    for (const flags of [['--description', `prefix-${bearer}-suffix`],
      ['--owner', JSON.stringify({ kind: 'personal', userId: bearer })], ['--allowed-model', bearer]]) {
      const args = flags[0] === '--allowed-model' ? ['api-keys', 'create', '--name', 'Synthetic nested'] : create;
      const result = await invoke([...args, ...flags, '--dry-run', '--json'], env);
      assert.equal(result.code, 2); assert.equal(result.stdout, '');
      assert.ok(!result.stderr.includes(bearer));
    }
    const result = await invoke(['providers', 'keys', 'set', '--name', `prefix-${bearer}-suffix`,
      '--value-env', 'SYNTHETIC_INPUT', '--dry-run', '--json'], env);
    assert.equal(result.code, 2); assert.equal(result.stdout, ''); assert.ok(!result.stderr.includes(bearer));
    assert.equal(f.requests.length, 0); assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); }
});

test('CLI credential prefix inventory exactly matches the gateway exported grammar', () => {
  assert.deepEqual([...credentialTokenPrefixes].sort(),
    [...ACCESS_TOKEN_TYPES.map((type) => `tokedex_${type}_`), LEGACY_VIRTUAL_KEY_PREFIX].sort());
});

test('public identifiers reject every registered gateway token prefix without runtime grammar dependencies', async () => {
  const f = await fixture();
  try {
    for (const prefix of [...ACCESS_TOKEN_TYPES.map((type) => `tokedex_${type}_`), LEGACY_VIRTUAL_KEY_PREFIX]) {
      const pasted = `${prefix}synthetic-not-a-real-token`;
      for (const args of [['api-keys', 'revoke', '--id', pasted], ['api-keys', 'revoke', '--id', pasted, '--dry-run'],
        ['providers', 'keys', 'set', '--name', pasted, '--value-file', '/unavailable/synthetic-input.key', '--dry-run'],
        ['api-keys', 'create', '--name', pasted, '--all-models', '--token-file', join(f.directory, 'new.key')]]) {
        const result = await bin([...args, '--json'], { ...f.env, TOKEDEX_TOKEN: undefined });
        assert.equal(result.code, 2); assert.equal(result.stdout, ''); assert.ok(!result.stderr.includes(pasted));
        assert.equal(f.requests.length, 0); assert.deepEqual(await readdir(f.directory), []);
      }
    }
    f.reply({ removed: 'tokedex_zz_public' });
    assert.equal(success(await bin(['providers', 'keys', 'remove', '--name', 'tokedex_zz_public', '--json'], f.env)).removed, '█');
    assert.equal(f.requests.length, 1);
  } finally { await f.close(); }
});

test('key help explains personal offers and the profile-only dry-run comparison limit', async () => {
  const f = await fixture();
  try {
    const result = await bin(['api-keys', 'create', '--help', '--json'], f.env);
    const data = success(result);
    assert.match(data.description, /offers require a personal owner/iu);
    assert.match(data.description, /master-key and admin-key callers can name a personal owner with --owner/iu);
    assert.match(data.description, /token saved only in a profile cannot be compared/iu);
    assert.equal(f.requests.length, 0); assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); }
});


test('committed create refuses rename-and-replace while the reserved inode remains linked', async () => {
  const f = await fixture(); const path = join(f.directory, 'new.key'); const retained = join(f.directory, 'retained.key');
  try {
    f.reply(key, 201);
    f.beforeReply(() => {
      const before = lstatSync(path);
      renameSync(path, retained); writeFileSync(path, 'synthetic-replacement', { mode: 0o600 });
      assert.equal(lstatSync(retained).ino, before.ino); assert.equal(lstatSync(retained).nlink, 1);
      assert.notEqual(lstatSync(path).ino, before.ino);
    });
    const result = await bin([...create, '--token-file', path, '--json'], f.env);
    assert.equal(result.code, 1); assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr).error.code, 'KEY_CREATED_DELIVERY_FAILED');
    assert.doesNotMatch(result.stderr, /synthetic-issued|synthetic-admin/u);
    assert.equal(await readFile(path, 'utf8'), 'synthetic-replacement');
    assert.equal(await readFile(retained, 'utf8'), ''); assert.equal(f.requests.length, 1);
  } finally { await f.close(); }
});

test('public reply fields refuse repeated bearer or issued credential after retaining only file delivery', async () => {
  const f = await fixture();
  try {
    for (const field of ['id', 'name']) for (const secret of [bearer, issued]) {
      const path = join(f.directory, `${field}-${secret === bearer ? 'bearer' : 'issued'}.key`);
      f.reply({ ...key, [field]: `prefix-${secret}-suffix` }, 201);
      const result = await bin([...create, '--token-file', path, '--json'], f.env);
      assert.equal(result.code, 1); assert.equal(result.stdout, '');
      assert.equal(JSON.parse(result.stderr).error.code, 'KEY_CREATED_RESPONSE_INVALID');
      assert.ok(!result.stderr.includes(secret)); assert.equal(await readFile(path, 'utf8'), `${issued}\n`);
    }
    for (const field of ['id', 'name', 'cursor']) {
      f.reply({ object: 'list', data: [{ ...key, ...(field === 'cursor' ? {} : { [field]: `prefix-${bearer}-suffix` }) }],
        page: { hasMore: true, next: field === 'cursor' ? `prefix-${bearer}-suffix` : 'synthetic-cursor' } });
      const result = await bin(['api-keys', 'list', '--json'], f.env);
      assert.equal(result.code, 7); assert.equal(result.stdout, '');
      assert.equal(JSON.parse(result.stderr).error.code, 'INVALID_RESPONSE'); assert.ok(!result.stderr.includes(bearer));
    }
    assert.equal(f.requests.length, 7);
  } finally { await f.close(); }
});

test('provider set refuses a binding name containing its provider credential before dispatch', async () => {
  const f = await fixture(); const name = `PREFIX_${provider}_SUFFIX`;
  try {
    f.reply({ name, set: true });
    const result = await bin(['providers', 'keys', 'set', '--name', name, '--value-env', 'SYNTHETIC_INPUT', '--json'],
      { ...f.env, SYNTHETIC_INPUT: provider });
    assert.equal(result.code, 2); assert.equal(result.stdout, ''); assert.ok(!result.stderr.includes(provider));
    assert.equal(f.requests.length, 0); assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); }
});

test('create rejects issued credential length and charset before file delivery', async () => {
  const f = await fixture(); const path = join(f.directory, 'new.key');
  try {
    for (const token of ['synthetic invalid token', 'synthetic-credential-☃', 'x'.repeat(8193), '']) {
      f.reply({ ...key, token }, 201);
      const result = await bin([...create, '--token-file', path, '--json'], f.env);
      assert.equal(result.code, 1); assert.equal(result.stdout, '');
      assert.equal(JSON.parse(result.stderr).error.code, 'KEY_CREATED_DELIVERY_FAILED');
      assert.doesNotMatch(result.stderr, /synthetic invalid|synthetic-credential|xxx/u);
      assert.deepEqual(await readdir(f.directory), []);
    }
    assert.equal(f.requests.length, 4);
  } finally { await f.close(); }
});

test('secretless create rejects an unexpected issued credential without file or output fallback', async () => {
  const f = await fixture();
  try {
    f.reply({ ...key, status: 'awaiting_pickup' }, 201);
    const result = await bin([...create, '--secretless', '--json'], f.env);
    assert.equal(result.code, 1); assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr).error.code, 'KEY_CREATED_DELIVERY_FAILED');
    assert.doesNotMatch(result.stderr, /synthetic-issued|synthetic-admin/u);
    assert.equal(f.requests.length, 1); assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); }
});

test('secretless malformed metadata never claims credential delivery completed', async () => {
  const f = await fixture();
  try {
    f.reply({ ...key, token: null, name: null, status: 'awaiting_pickup' }, 201);
    const result = await bin([...create, '--secretless', '--json'], f.env);
    assert.equal(result.code, 1); assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr).error.code, 'KEY_CREATED_RESPONSE_INVALID');
    assert.doesNotMatch(result.stderr, /credential delivery completed|synthetic-issued|synthetic-admin/u);
    assert.match(result.stderr, /offer|secretless/iu);
    assert.equal(f.requests.length, 1); assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); }
});





test('rotate refuses existing files and symlinks before POST', async () => {
  const f = await fixture(); const path = join(f.directory, 'existing.key'); const link = join(f.directory, 'link.key');
  try {
    await writeFile(path, 'synthetic-existing', { mode: 0o600 }); await symlink(path, link);
    for (const target of [path, link]) {
      const result = await bin([...rotate, '--token-file', target, '--json'], f.env);
      assert.equal(result.code, 1); assert.equal(JSON.parse(result.stderr).error.code, 'TOKEN_FILE_UNAVAILABLE');
    }
    assert.equal(f.requests.length, 0); assert.equal(await readFile(path, 'utf8'), 'synthetic-existing');
  } finally { await f.close(); }
});

test('a --token-file under a symbolic-link directory is refused naming the link and the real path, never a credential-like path', async () => {
  const f = await fixture();
  try {
    const real = join(f.directory, 'real'); await mkdir(real, { mode: 0o700 });
    const link = join(f.directory, 'link'); await symlink(real, link);
    // A link named like a credential is refused without showing the path.
    const secretLink = join(f.directory, 'tokedex_ik_link'); await symlink(real, secretLink);
    for (const args of [[...create, '--token-file', join(link, 'new.key')], [...rotate, '--token-file', join(link, 'new.key')]]) {
      const result = await bin([...args, '--json'], f.env);
      assert.equal(result.code, 1, result.stderr); assert.equal(result.stdout, '');
      const { error } = JSON.parse(result.stderr) as { error: { code: string; hint: string; fix: string } };
      assert.equal(error.code, 'TOKEN_FILE_UNAVAILABLE');
      assert.match(error.hint, /--token-file/u); assert.ok(error.hint.includes(`${link} is a symbolic link`), error.hint);
      assert.ok(error.fix.includes(join(await realpath(real), 'new.key')), error.fix);
    }
    const hidden = await bin([...create, '--token-file', join(secretLink, 'new.key'), '--json'], f.env);
    assert.equal(hidden.code, 1); assert.equal(JSON.parse(hidden.stderr).error.code, 'TOKEN_FILE_UNAVAILABLE');
    assert.match(JSON.parse(hidden.stderr).error.hint, /symbolic link/u); assert.doesNotMatch(hidden.stderr, /tokedex_ik_link|cli-keys-/u);
    assert.equal(f.requests.length, 0); assert.deepEqual(await readdir(real), []);
  } finally { await f.close(); }
});


for (const [status, exit, code, error] of [[403, 4, 'FORBIDDEN', 'permission_denied'], [404, 5, 'NOT_FOUND', 'not_found'],
  [409, 6, 'ROTATION_IN_PROGRESS', 'rotation_in_progress'], [409, 6, 'KEY_REVOKED', 'key_revoked'], [409, 6, 'CONFLICT', 'invalid_transition'],
  [400, 2, 'USAGE', 'validation_failed']] as const) {
}

test('lifecycle replies echoing the bearer or rotated token are masked or refused', async () => {
  const f = await fixture();
  try {
    f.reply({ ...key, name: `prefix-${bearer}`, allowedModels: [], secrets: [] });
    assert.equal((await invoke([...view, '--json'], f.env)).code, 7);
    f.reply({ ...key, allowedModels: [`prefix-${bearer}`], secrets: [] });
    assert.equal((await invoke([...view, '--json'], f.env)).code, 7);
    f.reply({ ...key, name: 'EchoedAlias9', allowedModels: null, secrets: [], extensions: { note: 'password=EchoedAlias9' } });
    assert.equal(success(await invoke([...view, '--json'], f.env)).key.name, '█');
    f.reply({ ...key, name: `prefix-${bearer}` });
    const toggled = await invoke([...disable, '--json'], f.env);
    assert.equal(toggled.code, 1); assert.equal(JSON.parse(toggled.stderr).error.code, 'CHANGE_APPLIED_RESPONSE_INVALID');
    for (const [index, reply] of [{ ...rotated, name: `prefix-${issued}` }, { ...rotated, rotated: { ...rotated.rotated, previousNotAfter: issued } },
      { ...rotated, name: null }, { ...rotated, rotated: null }].entries()) {
      const path = join(f.directory, `committed-${index}.key`); f.reply(reply, 201);
      const result = await bin([...rotate, '--token-file', path, '--json'], f.env);
      assert.equal(result.code, 1); assert.equal(result.stdout, '');
      assert.equal(JSON.parse(result.stderr).error.code, 'KEY_ROTATED_RESPONSE_INVALID');
      assert.doesNotMatch(result.stderr, /synthetic-issued|synthetic-admin/u);
      assert.equal(await readFile(path, 'utf8'), `${issued}\n`);
    }
  } finally { await f.close(); }
});

for (const grace of ['24h', 'now']) test(`committed rotation with failed delivery reports it without a token (grace ${grace})`, async () => {
  const f = await fixture(); const path = join(f.directory, 'new.key');
  try {
    f.reply({ ...rotated, token: 'synthetic invalid token' }, 201);
    const invalid = await bin([...rotate, '--grace', grace, '--token-file', path, '--json'], f.env);
    assert.equal(invalid.code, 1); assert.equal(invalid.stdout, '');
    const error = JSON.parse(invalid.stderr).error;
    assert.equal(error.code, 'KEY_ROTATED_DELIVERY_FAILED'); assert.match(error.fix, /Do not repeat rotation blindly/u);
    assert.match(error.fix, grace === 'now' ? /stopped working/u : /may still work/u);
    assert.deepEqual(await readdir(f.directory), []);
    f.reply(rotated, 201);
    f.beforeReply(() => { unlinkSync(path); writeFileSync(path, 'synthetic-replacement', { mode: 0o600 }); });
    const replaced = await bin([...rotate, '--grace', grace, '--token-file', path, '--json'], f.env);
    assert.equal(replaced.code, 1); assert.equal(JSON.parse(replaced.stderr).error.code, 'KEY_ROTATED_DELIVERY_FAILED');
    assert.doesNotMatch(replaced.stdout + replaced.stderr, /synthetic-issued|synthetic-admin/u);
    assert.equal(await readFile(path, 'utf8'), 'synthetic-replacement'); assert.equal(f.requests.length, 2);
  } finally { await f.close(); }
});

test('a committed rotation whose accepted reply cannot be read reports delivery failure, not a generic write error', async () => {
  const f = await fixture(); const path = join(f.directory, 'new.key');
  try {
    f.reply(rotated, 201, 'text/plain');
    const result = await bin([...rotate, '--grace', 'now', '--token-file', path, '--json'], f.env);
    assert.equal(result.code, 1); assert.equal(result.stdout, '');
    const error = JSON.parse(result.stderr).error;
    assert.equal(error.code, 'KEY_ROTATED_DELIVERY_FAILED'); assert.match(error.fix, /stopped working/u);
    assert.doesNotMatch(result.stderr, /synthetic-issued|synthetic-admin/u);
    assert.equal(f.requests.length, 1); assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); }
});

test('a rotation timeout reports an unknown outcome with rotation guidance', async () => {
  const f = await fixture(); const path = join(f.directory, 'new.key');
  try {
    f.hang();
    const result = await bin([...rotate, '--grace', 'now', '--token-file', path, '--json'], f.env);
    assert.equal(result.code, 7); assert.equal(result.stdout, '');
    const error = JSON.parse(result.stderr).error;
    assert.equal(error.code, 'REQUEST_TIMEOUT'); assert.match(error.hint, /could not be determined/u);
    assert.match(error.fix, /api-keys view before rotating again/u); assert.match(error.fix, /--grace now it would already have ended the previous secret/u);
    assert.doesNotMatch(result.stderr, /synthetic-admin/u);
    assert.equal(f.requests.length, 1); assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); }
});
