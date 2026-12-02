// Run explicitly after building the gateway image:
// TOKEDEX_TEST_GATEWAY_IMAGE=tokedex-docs:local pnpm exec vitest run --project self-host packages/gateway-dashboard/test/operations-documentation.test.mjs
// (from typescript/)
// Uses only uniquely named disposable Docker resources and synthetic credentials.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { request as httpsRequest } from 'node:https';
import { test } from 'vitest';
import { deserializeEnvelope, openEnvelope } from '../../credential-envelope/dist/index.js';
import { FileKeyWrapper } from '../../credential-envelope-file/dist/index.js';

const image = process.env.TOKEDEX_TEST_GATEWAY_IMAGE;
if (!image) throw new Error('Set TOKEDEX_TEST_GATEWAY_IMAGE to the built gateway image');
const master = 'synthetic-documentation-master-0123456789';
const providerKey = 'synthetic-documentation-provider-key';
const password = 'correct horse staple lantern';
const root = '/home/node/.tokedex';
const auth = { authorization: `Bearer ${master}`, 'content-type': 'application/json' };
const docker = (args, input) => execFileSync('docker', args, { input, maxBuffer: 32 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
const text = (args, input) => docker(args, input).toString('utf8').trim();
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function resources(t) {
  const prefix = `aa-docs-operations-${randomBytes(5).toString('hex')}`;
  const containers = [];
  const volumes = [];
  const network = `${prefix}-network`;
  const directory = mkdtempSync(join(tmpdir(), `${prefix}-`));
  const cleanup = [];
  docker(['network', 'create', network]);
  t.onTestFinished(async () => {
    try {
      for (const close of cleanup.reverse()) await close();
    } finally {
      for (const name of containers.reverse()) { try { docker(['rm', '-f', name]); } catch { /* Already removed. */ } }
      for (const name of volumes.reverse()) docker(['volume', 'rm', name]);
      docker(['network', 'rm', network]);
      rmSync(directory, { recursive: true, force: true });
    }
  });
  return {
    directory, network,
    beforeCleanup(close) { cleanup.push(close); },
    volume(label) {
      const name = `${prefix}-${label}`;
      docker(['volume', 'create', name]);
      volumes.push(name);
      return name;
    },
    run(label, args, selectedImage = image, command = []) {
      const name = `${prefix}-${label}`;
      docker(['run', '-d', '--name', name, ...(args.includes('--network') ? [] : ['--network', network]), ...args, selectedImage, ...command]);
      containers.push(name);
      return name;
    },
  };
}

async function gatewayReady(container) {
  const port = JSON.parse(text(['inspect', container, '--format', '{{json .NetworkSettings.Ports}}']))['4000/tcp'][0].HostPort;
  const base = `http://127.0.0.1:${port}`;
  // A cold start compiles the whole shipped catalogue, which grows with it.
  for (let attempt = 0; attempt < 300; attempt += 1) {
    try { if ((await fetch(`${base}/auth/v1/config`)).ok) return base; } catch { /* Starting. */ }
    await pause(200);
  }
  throw new Error(`gateway did not start: ${text(['logs', container])}`);
}

async function api(base, path, method = 'GET', body, headers = auth) {
  const response = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const value = await response.text();
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${value}`);
  return { body: JSON.parse(value), headers: response.headers };
}

async function seed(base) {
  const session = await api(base, '/auth/v1/session', 'POST', { credential: master }, { origin: base, 'content-type': 'application/json' });
  const page = { cookie: session.headers.get('set-cookie').split(';')[0], 'x-tokedex-csrf': session.body.csrfToken, origin: base, 'content-type': 'application/json' };
  const account = await api(base, '/control/v1/profile', 'POST', { displayName: 'Test operator', email: 'operator@example.test', password }, page);
  await api(base, '/control/keys/OPENAI_API_KEY', 'PUT', { value: providerKey });
  const key = (await api(base, '/control/v1/inference-keys', 'POST', { name: 'Restore check', allowedModels: null })).body;
  const budget = (await api(base, '/control/v1/budgets', 'POST', { target: { kind: 'key', id: key.id }, window: 'day', limit: '10' })).body;
  await api(base, `/control/v1/budgets/${budget.id}/adjustments`, 'POST', { amount: '3', reasonCode: 'correction' });
  const preview = (await api(base, '/control/v1/policy?dryRun=true', 'PUT', { policy: { maxKeyLifetimeDays: 90 } })).body;
  await api(base, '/control/v1/policy', 'PUT', { policy: { maxKeyLifetimeDays: 90 }, ...(preview.review ? { acknowledge: preview.review.digest } : {}) });
  return { userId: account.body.user.id, keyId: key.id, token: key.token };
}

async function verify(base, expected, currentMaster = master) {
  const currentAuth = { ...auth, authorization: `Bearer ${currentMaster}` };
  const login = await api(base, '/auth/v1/password/login', 'POST', { email: 'operator@example.test', password }, { origin: base, 'content-type': 'application/json' });
  assert.equal(login.body.principal.id, expected.userId, 'the restored account accepts its original password');
  assert.equal((await api(base, '/control/v1/policy', 'GET', undefined, currentAuth)).body.policy.maxKeyLifetimeDays, 90);
  const spend = (await api(base, `/control/v1/spend/subject?keyId=${expected.keyId}`, 'GET', undefined, currentAuth)).body;
  assert.equal(spend.spend.day.amount, '3.000000', 'the ledger restores nonzero spend');
  assert.equal(spend.budgets[0].remaining.amount, '7.000000', 'the budget restores its threshold and spend');
  const models = await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${expected.token}` } });
  assert.equal(models.status, 200, 'the original inference key still verifies');
  assert.ok((await models.json()).data.length > 0, 'the sealed credential makes reviewed model discovery ready');
}

function archive(volume) {
  return docker(['run', '--rm', '--network', 'none', '-v', `${volume}:/source:ro`, 'alpine:3.20', 'tar', '-czf', '-', '-C', '/source', '.']);
}

function restore(volume, snapshot) {
  docker(['run', '--rm', '-i', '--network', 'none', '-v', `${volume}:/state`, 'alpine:3.20', 'sh', '-c', 'test -z "$(ls -A /state)" && tar -xzpf - -C /state'], snapshot);
}

function readVolume(volume, path) {
  return docker(['run', '--rm', '--network', 'none', '-v', `${volume}:/source:ro`, 'alpine:3.20', 'cat', `/source/${path}`]);
}

async function verifyEnvelope(operator, kekVolume, kekPath, directory) {
  assert.equal(JSON.stringify(operator).includes(providerKey), false, 'the restored operator document has no plaintext provider key');
  const envelope = operator.sealedKeys.OPENAI_API_KEY;
  assert.ok(envelope.ciphertext.length > 0, 'the encrypted credential is present');
  writeFileSync(join(directory, 'credential-kek.json'), readVolume(kekVolume, kekPath), { mode: 0o600 });
  const wrapper = new FileKeyWrapper({ dir: directory });
  const aad = { tenantId: 'oss-single-tenant', credentialBindingId: 'OPENAI_API_KEY', providerSlot: 'gateway/env-binding', credentialVersion: operator.credentialVersions.OPENAI_API_KEY, schemaVersion: 1 };
  const decrypted = await openEnvelope(deserializeEnvelope(envelope), aad, wrapper);
  assert.equal(new TextDecoder().decode(decrypted), providerKey, 'the restored custody material opens the restored credential');
}

test('stopped local-file volume restores account, policy, budget, spend, keys and credential custody', async (t) => {
  const r = resources(t);
  const original = r.volume('original');
  const restored = r.volume('restored');
  const gatewayArgs = (volume, currentMaster = master) => ['-e', `TOKEDEX_MASTER_KEY=${currentMaster}`, '-p', '127.0.0.1::4000', '-v', `${volume}:${root}`];
  const first = r.run('first', gatewayArgs(original));
  const expected = await seed(await gatewayReady(first));
  docker(['stop', first]);
  const snapshot = archive(original);
  assert.ok(snapshot.length > 0);
  restore(restored, snapshot);
  assert.throws(() => restore(restored, snapshot), /Command failed/, 'the documented empty-volume check refuses mixed state');
  const operator = JSON.parse(readVolume(restored, 'config.json'));
  await verifyEnvelope(operator, restored, 'auth/credential-kek.json', r.directory);
  const second = r.run('restored', gatewayArgs(restored));
  await verify(await gatewayReady(second), expected);
  docker(['stop', second]);
  // Server startup rebuilds an unparseable catalogue, preserving corrupt bytes;
  // the catalogue-status command then reports the durable recovery record.
  docker(['run', '--rm', '--network', 'none', '-v', `${restored}:/state`, 'alpine:3.20', 'sh', '-c', 'printf "{unreadable" > /state/catalogue.json']);
  const third = r.run('recovered', gatewayArgs(restored));
  await verify(await gatewayReady(third), expected);
  docker(['stop', third]);
  const status = text(['run', '--rm', '--network', 'none', '-v', `${restored}:${root}`, image, 'catalogue', 'status']);
  assert.match(status, /unparseable|unreadable/);
  assert.deepEqual(JSON.parse(readVolume(restored, 'config.json')), operator, 'catalogue recovery leaves operator configuration unchanged');
  const replacement = 'synthetic-documentation-replacement-master';
  const rotation = text(['run', '--rm', '--network', 'none', '-e', `TOKEDEX_MASTER_KEY=${replacement}`, '-v', `${restored}:${root}`, '--entrypoint', 'node', image, 'dist/cli.js', 'master-key', 'rotate']);
  assert.equal(rotation.includes(replacement), false, 'non-interactive recovery does not print the supplied replacement');
  const rotated = r.run('rotated', gatewayArgs(restored, replacement));
  const rotatedBase = await gatewayReady(rotated);
  assert.equal((await fetch(`${rotatedBase}/control/v1/me`, { headers: auth })).status, 401, 'the lost master key is revoked');
  await verify(rotatedBase, expected, replacement);
});

test('coordinated Postgres dump and Redis/custody volumes restore shared state and pass migration check', async (t) => {
  const r = resources(t);
  const redisOriginal = r.volume('redis-original');
  const redisRestored = r.volume('redis-restored');
  const original = { kek: r.volume('kek-original'), auth: r.volume('auth-original'), spill: r.volume('spill-original') };
  const restored = { kek: r.volume('kek-restored'), auth: r.volume('auth-restored'), spill: r.volume('spill-restored') };
  const pg = r.run('postgres', ['--network-alias', 'postgres', '-e', 'POSTGRES_USER=docs', '-e', 'POSTGRES_PASSWORD=synthetic-docs-password', '-e', 'POSTGRES_DB=docs'], 'postgres:17');
  for (let attempt = 0; ; attempt += 1) {
    try { docker(['exec', pg, 'pg_isready', '-U', 'docs', '-d', 'docs']); break; } catch { if (attempt > 100) throw new Error('Postgres not ready'); await pause(200); }
  }
  const redis = r.run('redis', ['--network-alias', 'redis', '-v', `${redisOriginal}:/data`], 'redis:7', ['redis-server', '--appendonly', 'yes', '--maxmemory-policy', 'noeviction']);
  const envArgs = (database) => ['-e', `TOKEDEX_MASTER_KEY=${master}`, '-e', `TOKEDEX_FINGERPRINT_KEY=${'f'.repeat(64)}`, '-e', `TOKEDEX_VERIFIER_ROOT=${'a'.repeat(64)}`, '-e', 'TOKEDEX_KEK_DIR=/var/lib/tokedex/kek', '-e', `TOKEDEX_DATABASE_URL=postgres://docs:synthetic-docs-password@postgres:5432/${database}`, '-e', 'TOKEDEX_REDIS_URL=redis://redis:6379'];
  const mounts = (volumes) => ['-v', `${volumes.kek}:/var/lib/tokedex/kek`, '-v', `${volumes.auth}:${root}/auth`, '-v', `${volumes.spill}:${root}/state/spend-unwritten`];
  const maintenance = ['run', '--rm', '--network', r.network, ...envArgs('docs'), ...mounts(original), '--entrypoint', 'node', image, 'dist/cli.js', 'migrate'];
  assert.throws(() => text([...maintenance, '--check']), /Command failed/, 'check mode refuses the fresh database without applying migrations');
  // `applied` lists every executed migration, so a later check reports the same names.
  const migrations = (output) => {
    const envelope = JSON.parse(output);
    assert.equal(envelope.schemaVersion, 'tokedex-gateway.admin.v1');
    assert.equal(envelope.command, 'migrate');
    return envelope.data.migrations;
  };
  const applied = migrations(text(maintenance));
  assert.equal(applied.mode, 'apply');
  assert.deepEqual(applied.pending, []);
  assert.ok(applied.applied.length > 0, 'the fresh database records the applied migrations');
  assert.deepEqual(migrations(text([...maintenance, '--check'])), { ...applied, mode: 'check' });
  const first = r.run('shared', [...envArgs('docs'), ...mounts(original), '-p', '127.0.0.1::4000']);
  const expected = await seed(await gatewayReady(first));
  docker(['exec', redis, 'redis-cli', 'SET', 'documentation-restore-marker', 'synthetic-continuation-state']);
  docker(['stop', first]);
  const dump = docker(['exec', pg, 'pg_dump', '-U', 'docs', '-d', 'docs', '-Fc']);
  assert.ok(dump.length > 0);
  docker(['exec', redis, 'redis-cli', 'SAVE']);
  docker(['stop', redis]);
  restore(redisRestored, archive(redisOriginal));
  for (const kind of ['kek', 'auth', 'spill']) restore(restored[kind], archive(original[kind]));
  docker(['exec', pg, 'createdb', '-U', 'docs', 'restored']);
  docker(['exec', '-i', pg, 'pg_restore', '-U', 'docs', '-d', 'restored', '--exit-on-error'], dump);
  // The shipped image entrypoint accepts serving and administration verbs;
  // migration uses the CLI explicitly, as the operations guide requires.
  docker(['network', 'disconnect', r.network, redis]);
  const restoredRedis = r.run('restored-redis', ['--network-alias', 'redis', '-v', `${redisRestored}:/data`], 'redis:7', ['redis-server', '--appendonly', 'yes', '--maxmemory-policy', 'noeviction']);
  assert.equal(text(['exec', restoredRedis, 'redis-cli', 'GET', 'documentation-restore-marker']), 'synthetic-continuation-state');
  const migrated = text(['run', '--rm', '--network', r.network, ...envArgs('restored'), ...mounts(restored), '--entrypoint', 'node', image, 'dist/cli.js', 'migrate', '--check']);
  assert.deepEqual(migrations(migrated), { ...applied, mode: 'check' }, 'the restored dump carries the same migration history');
  const second = r.run('restored-shared', [...envArgs('restored'), ...mounts(restored), '-p', '127.0.0.1::4000']);
  await verify(await gatewayReady(second), expected);
  const operator = JSON.parse(text(['exec', pg, 'psql', '-U', 'docs', '-d', 'restored', '-tAc', "SELECT document FROM aa_config_documents WHERE name='gateway'"]));
  await verifyEnvelope(operator, restored.kek, 'credential-kek.json', r.directory);
});

test('documented NGINX block preserves HTTPS authentication, trusted client addresses and streaming', { tags: 'manual' }, async (t) => {
  const { computeMasterKeyVerifier } = await import('../../gateway/dist/auth/master-key.js');
  const { initializeAdminState } = await import('../../gateway/dist/compiled/admin-lifecycle.js');
  const { createInstalledCompiledGatewayAuthority } = await import('../../gateway/dist/compiled/installed-authority.js');
  const { accessStoresOf, createBackendsFromEnv } = await import('../../gateway/dist/runtime/backends.js');
  const { startStandaloneServer } = await import('../../gateway/dist/runtime/standalone.js');
  const r = resources(t);
  const reservation = createServer();
  await new Promise((resolve) => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  const origin = `https://gateway.example.com:${port}`;
  const env = { TOKEDEX_VERIFIER_ROOT: 'a'.repeat(64), TOKEDEX_PASSWORD_PEPPER: 'c'.repeat(64), TOKEDEX_PUBLIC_URL: origin, TOKEDEX_TRUSTED_PROXIES: '127.0.0.1/32', TOKEDEX_KEK_DIR: join(r.directory, 'kek'), TOKEDEX_OBSERVABILITY: '0', GEMINI_API_KEY: 'synthetic-gemini-key' };
  const installed = createInstalledCompiledGatewayAuthority();
  const backends = await createBackendsFromEnv(env, { storePath: join(r.directory, 'state', 'config.json'), warn: () => undefined });
  let gateway;
  r.beforeCleanup(async () => { await gateway?.close(); await backends.close(); });
  await backends.configStore.write(initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(master, env) } }, keys: {} }, installed));
  let upstreamCalls = 0;
  gateway = await startStandaloneServer({
    store: backends.configStore, baseEnv: env, backends, userManagement: await accessStoresOf(backends),
    dataPlane: { warn: () => undefined, logger: () => undefined },
    compiled: { ...installed, fetchImpl: async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes(':countTokens')) return Response.json({ totalTokens: 5 });
      upstreamCalls += 1;
      const event = (body) => new TextEncoder().encode(`data: ${JSON.stringify(body)}\n\n`);
      let timer;
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(event({ responseId: 'synthetic-stream', modelVersion: 'gemini-3.5-flash-lite', candidates: [{ content: { role: 'model', parts: [{ text: 'first' }] }, index: 0 }] }));
        timer = setTimeout(() => {
          controller.enqueue(event({ responseId: 'synthetic-stream', modelVersion: 'gemini-3.5-flash-lite', candidates: [{ content: { role: 'model', parts: [{ text: ' second' }] }, finishReason: 'STOP', index: 0 }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 } }));
          controller.close();
        }, 1200);
      }, cancel() { clearTimeout(timer); } }), { headers: { 'content-type': 'text/event-stream' } });
    } },
  });
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(r.directory, 'gateway.key'), '-out', join(r.directory, 'gateway.crt'), '-days', '1', '-subj', '/CN=gateway.example.com', '-addext', 'subjectAltName=DNS:gateway.example.com'], { stdio: 'ignore' });
  const guide = readFileSync(new URL('../../../../docs-website/content/gateway/https.md', import.meta.url), 'utf8');
  const block = /```nginx\n([\s\S]*?)\n```/.exec(guide)?.[1];
  assert.ok(block, 'the operations guide contains the NGINX recipe under test');
  writeFileSync(join(r.directory, 'nginx.conf'), `events {}\nhttp {\n${block.replace('listen 443 ssl;', `listen ${port} ssl;`).replace('http://127.0.0.1:4000', `http://127.0.0.1:${gateway.port}`)}\n}\n`);
  const proxy = r.run('nginx', ['--network', 'host', '-v', `${r.directory}:/etc/nginx/tls:ro`, '-v', `${join(r.directory, 'nginx.conf')}:/etc/nginx/nginx.conf:ro`], 'nginx:stable-alpine');
  docker(['exec', proxy, 'nginx', '-t']);
  const ca = readFileSync(join(r.directory, 'gateway.crt'));
  function request(path, { method = 'GET', body, headers = {}, localAddress, onChunk } = {}) {
    return new Promise((resolve, reject) => {
      const req = httpsRequest({ hostname: '127.0.0.1', port, servername: 'gateway.example.com', ca, path, method, localAddress, headers: { host: `gateway.example.com:${port}`, ...headers } }, (response) => {
        let value = '';
        response.on('data', (chunk) => { value += chunk; onChunk?.(chunk); });
        response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text: value, json: () => JSON.parse(value) }));
      });
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }
  for (let attempt = 0; ; attempt += 1) {
    try { if ((await request('/auth/v1/config')).status === 200) break; } catch { /* Starting. */ }
    if (attempt > 100) throw new Error('NGINX did not become ready');
    await pause(100);
  }
  const session = await request('/auth/v1/session', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: { credential: master } });
  assert.equal(session.status, 200, session.text);
  assert.match(session.headers['set-cookie'][0], /; Secure/);
  const created = await request('/control/v1/profile', { method: 'POST', headers: { origin, 'content-type': 'application/json', cookie: session.headers['set-cookie'][0].split(';')[0], 'x-tokedex-csrf': session.json().csrfToken }, body: { displayName: 'Proxy operator', email: 'proxy@example.test', password } });
  assert.equal(created.status, 201, created.text);
  assert.equal((await request('/auth/v1/config', { headers: { host: 'unrelated.example.test' } })).status, 421);
  assert.equal((await request('/auth/v1/session', { method: 'POST', headers: { origin: 'https://unrelated.example.test', 'content-type': 'application/json' }, body: { credential: master } })).status, 403);
  // NGINX overwrites forged forwarding headers; its real clients retain
  // distinct buckets because only its loopback socket is trusted.
  for (let attempt = 0; attempt < 11; attempt += 1) {
    const refused = await request('/auth/v1/session', { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-forwarded-for': `198.51.100.${attempt + 1}` }, body: { credential: 'synthetic-invalid-key' } });
    assert.equal(refused.status, attempt === 10 ? 429 : 401);
  }
  assert.equal((await request('/auth/v1/session', { method: 'POST', localAddress: '127.0.0.2', headers: { origin, 'content-type': 'application/json' }, body: { credential: 'synthetic-invalid-key' } })).status, 401);
  const key = await request('/control/v1/inference-keys', { method: 'POST', headers: auth, body: { name: 'Proxy stream check', allowedModels: null } });
  assert.equal(key.status, 201, key.text);
  const received = [];
  const stream = await request('/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${key.json().token}`, 'content-type': 'application/json' }, body: { model: 'google/gemini-3.5-flash-lite', messages: [{ role: 'user', content: 'synthetic stream check' }], stream: true }, onChunk: () => received.push(Date.now()) });
  assert.equal(stream.status, 200, stream.text);
  assert.match(stream.text, /first/);
  assert.match(stream.text, /second/);
  assert.match(stream.text, /\[DONE\]/);
  assert.ok(received.at(-1) - received[0] >= 1000, 'stream bytes reach the client before the delayed final event');
  assert.equal(upstreamCalls, 1, 'exactly one fake provider call supplied the stream');
});
