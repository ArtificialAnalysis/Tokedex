// What a replica of the earlier release does once a replica of the newer one has adopted its
// catalogue into the shared Postgres store: what it serves, what it refuses, whether it can
// restart, and whether putting the replaced catalogue back lets it start again. Two installed
// authorities stand for the two images, since the catalogue is what this upgrade changes.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterAll, test } from 'vitest';
import { sql } from 'kysely';
import { createPostgresDatabase } from '@tokedex/adapter-postgres';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { DEFAULT_WORKSPACE_ID } from '../access/workspaces/model.js';
import { runAdminCommand, runCatalogueCommand } from '../compiled/admin-command.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import type { InstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import { testAuthorityOver } from '../compiled/installed-authority.fixtures.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { accessStoresOf, createBackendsFromEnv } from '../runtime/backends.js';
import { startStandaloneServer, type StandaloneServer } from '../runtime/standalone.js';
import { testEnv } from '../test-env.fixtures.js';
import { models, without } from './catalogue-upgrade.fixtures.js';

const url = process.env.TOKEDEX_TEST_DATABASE_URL;
const schema = `old_replica_${randomUUID().replaceAll('-', '')}`;
// Every credential variable the invented catalogue names gets a placeholder, so its models are served.
const credentials = Object.fromEntries([...JSON.stringify(models().full.tenantConfiguration)
  .matchAll(/"reference":"([A-Z][A-Z0-9_]+)"/gu)].map(([, name]) => [name!, 'synthetic-placeholder']));
const env = testEnv({ ...credentials, TOKEDEX_DATABASE_URL: url!, TOKEDEX_DATABASE_SCHEMA: schema, TOKEDEX_FINGERPRINT_KEY: 'f'.repeat(64),
  TOKEDEX_OBSERVABILITY: '0', TOKEDEX_KEK_DIR: '/synthetic/shared-kek', TOKEDEX_SPEND_SYNC_INTERVAL_MS: '600000', TOKEDEX_SPEND_MAX_STALENESS_MS: '600000' });
const MASTER = 'synthetic-old-replica-master';

const REQUESTS: Record<string, (model: string) => { readonly path: string; readonly body: unknown }> = {
  'openai.chat-completions': (model) => ({ path: '/v1/chat/completions', body: { model, max_tokens: 16, messages: [{ role: 'user', content: 'synthetic' }] } }),
  'openai.responses': (model) => ({ path: '/v1/responses', body: { model, max_output_tokens: 16, input: 'synthetic' } }),
  'anthropic.messages': (model) => ({ path: '/v1/messages', body: { model, max_tokens: 16, messages: [{ role: 'user', content: 'synthetic' }] } }),
};

const closers: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const close of closers.reverse()) await close().catch(() => undefined);
  const database = createPostgresDatabase({ url: url!, schema: 'public' });
  try { await sql`DROP SCHEMA IF EXISTS ${sql.id(schema)} CASCADE`.execute(database.db); } finally { await database.close(); }
});

const upstreamCalls: string[] = [];
// Nothing leaves this machine: a request to any host but loopback is recorded and refused.
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const target = new URL(input instanceof Request ? input.url : String(input));
  if (target.hostname !== '127.0.0.1') { upstreamCalls.push(target.origin); throw new Error('no network in this test'); }
  return realFetch(input, init);
}) as typeof fetch;
closers.push(async () => { globalThis.fetch = realFetch; });
async function start(installed: InstalledCompiledGatewayAuthority, log: string[]): Promise<StandaloneServer> {
  const backends = await createBackendsFromEnv(env, { installed, warn: (line) => log.push(line) });
  closers.push(() => backends.close());
  const server = await startStandaloneServer({ store: backends.configStore, baseEnv: env, backends,
    compiled: { ...installed, fetchImpl: (async (input: RequestInfo | URL) => { upstreamCalls.push(String(input)); return new Response('{}', { status: 599 }); }) as typeof fetch },
    custody: testCredentialCustody(), userManagement: await accessStoresOf(backends), manualPolls: true,
    dataPlane: { warn: (line) => log.push(line), logger: ((...args: unknown[]) => { log.push(JSON.stringify(args)); }) as never } });
  closers.push(() => server.close());
  return server;
}

const report = (phase: string, observed: unknown) => console.log(`old-replica ${JSON.stringify({ phase, observed })}`);

test('a replica of the earlier release after a newer replica adopts its catalogue into the shared store', async () => {
  const { full, multi, single } = models();
  const removed = multi.find((group) => REQUESTS[group.clientDialectId] !== undefined)!;
  assert.ok(REQUESTS[single.clientDialectId] !== undefined && removed !== undefined, 'invented models on dialects this test can call');
  const older = testAuthorityOver(without(full, [single.groupId]));
  // A release names the catalogues it upgrades from; this one names the earlier release's.
  const newer = testAuthorityOver(without(full, [removed.groupId]), undefined, [older.authoring]);
  report('0-setup', { credentialVariables: Object.keys(credentials).length, newOnly: `${single.publicModelId} on ${single.clientDialectId}`, removed: `${removed.publicModelId} on ${removed.clientDialectId}` });

  // (1) A, the earlier release, seeds the store and serves it.
  const seed = await createBackendsFromEnv(env, { installed: older, warn: () => undefined });
  await seed.configStore.write(initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, env) } } }, older));
  await seed.close();
  const aLog: string[] = [];
  const a = await start(older, aLog);
  const origin = `http://127.0.0.1:${a.port}`;
  const signedIn = await fetch(`${origin}/auth/v1/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ credential: MASTER }) });
  assert.equal(signedIn.status, 200, await signedIn.clone().text());
  const session = await signedIn.json() as { csrfToken: string };
  const admin = { 'content-type': 'application/json', origin, cookie: signedIn.headers.get('set-cookie')!.split(';')[0]!, 'x-tokedex-csrf': session.csrfToken };
  const minted = await fetch(`${origin}/control/v1/inference-keys`, { method: 'POST', headers: admin,
    body: JSON.stringify({ name: 'Synthetic unscoped key', owner: { kind: 'none', workspaceId: DEFAULT_WORKSPACE_ID, userId: null }, allowedModels: null }) });
  assert.equal(minted.status, 201, await minted.clone().text());
  const bearer = { 'content-type': 'application/json', authorization: `Bearer ${(await minted.json() as { token: string }).token}` };
  const observe = async (server: StandaloneServer) => {
    const base = `http://127.0.0.1:${server.port}`;
    const ready = await fetch(`${base}/readyz`);
    const listed = await fetch(`${base}/v1/models`, { headers: bearer });
    const ids = listed.status === 200 ? ((await listed.json()) as { data: { id: string }[] }).data.map((entry) => entry.id) : [];
    const call = async (group: { publicModelId: string; clientDialectId: string }) => {
      const { path, body } = REQUESTS[group.clientDialectId]!(group.publicModelId);
      const before = upstreamCalls.length;
      const response = await fetch(`${base}${path}`, { method: 'POST', headers: bearer, body: JSON.stringify(body) });
      return { status: response.status, body: (await response.text()).slice(0, 300), reachedUpstream: upstreamCalls.length > before };
    };
    return { readyz: { status: ready.status, body: await ready.text() }, models: { status: listed.status, newOnly: ids.includes(single.publicModelId), removed: ids.includes(removed.publicModelId) },
      newOnlyModel: await call(single), removedModel: await call(removed) };
  };
  report('1-earlier-release-alone', await observe(a));

  // (2) B, the newer release, starts on the same store and adopts its catalogue.
  const bLog: string[] = [];
  const b = await start(newer, bLog);
  const stored = await createPostgresDatabase({ url: url!, schema });
  closers.push(() => stored.close());
  const names = (await sql<{ name: string }>`SELECT name FROM aa_config_documents ORDER BY name`.execute(stored.db)).rows.map((row) => row.name);
  const backupName = names.find((name) => name.startsWith('gateway.catalogue.replaced-'));
  report('2-newer-release-adopts', { adoptedLogged: bLog.some((line) => line.includes('catalogue_adopted')), documents: names.map((name) => name.replace(/[0-9a-f]{16,}$/u, '<hash>')) });
  assert.ok(backupName !== undefined, 'the newer release adopted and kept the replaced catalogue');
  const served = await observe(b);
  report('2-newer-release-serves', served);
  assert.deepEqual([served.newOnlyModel.reachedUpstream, served.removedModel.status], [true, 404]);

  // (3) A reads the shared store as its poll timer would, and keeps running.
  const warningsBefore = aLog.length;
  await a.configReplication!.poll();
  await a.configReplication!.poll();
  const write = await fetch(`${origin}/control/compiled/custom-models`, { method: 'POST', headers: admin, body: JSON.stringify({ publicModelId: 'synthetic-custom',
    upstreamModelId: 'synthetic-upstream', protocol: 'openai.chat-completions', baseUrl: 'http://127.0.0.1:9', price: { free: true } }) });
  const after = { ...await observe(a), adminWrite: { status: write.status, body: (await write.text()).slice(0, 300) },
    pollLog: aLog.slice(warningsBefore).map((line) => line.slice(0, 300)) };
  report('3-earlier-release-after-adoption', after);
  // It follows the shared store: it stays ready and serves the adopted catalogue, but refuses operator writes.
  assert.equal(after.readyz.status, 200);
  assert.deepEqual([after.newOnlyModel.reachedUpstream, after.removedModel.status], [true, 404]);
  assert.equal(after.adminWrite.status, 400);
  assert.match(after.adminWrite.body, /stored catalogue differs from this build; run tokedex-gateway catalogue preview, then catalogue apply --acknowledge <reviewDigest>/u);
  assert.ok(!after.pollLog.some((line) => line.includes('config replication poll failed')), after.pollLog.join('\n'));

  // (4) A restarts on the adopted store.
  const restartLog: string[] = [];
  let refusal = '';
  const restarted = await start(older, restartLog).then(() => ({ started: true }), (error: unknown) => {
    refusal = String((error as Error).message);
    return { started: false, error: { name: (error as Error).name, recovery: (error as { recovery?: unknown }).recovery, message: refusal.slice(0, 400) } };
  });
  report('4-earlier-release-restart', restarted);
  assert.equal(restarted.started, false, 'the earlier release does not start on the adopted catalogue');
  assert.match(refusal, /^A newer release of the gateway upgraded this store/u);

  // (5) The rollback its refusal prints: catalogue restore puts the replaced catalogue back, then A restarts.
  const printed = /catalogue restore --backup '?([^' ]+)'? --acknowledge ([0-9a-f]{64})/u.exec(refusal);
  assert.ok(printed !== null, 'the refusal prints the restore command');
  assert.equal(printed[1], backupName);
  const documents = async () => Object.fromEntries((await sql<{ name: string; document: string }>`SELECT name, document FROM aa_config_documents ORDER BY name`.execute(stored.db)).rows.map((row) => [row.name, row.document]));
  const beforeRestore = await documents();
  const restorer = await createBackendsFromEnv(env, { installed: older, warn: () => undefined, migrate: 'off' });
  let restored: { kept: string; servedByThisBuild: boolean };
  try { restored = JSON.parse(await runAdminCommand(['restore', '--backup', printed[1]!, '--acknowledge', printed[2]!], restorer, env, older)) as typeof restored; }
  finally { await restorer.close(); }
  const afterRestore = await documents();
  assert.equal(afterRestore['gateway.catalogue'], beforeRestore[backupName!], 'the replaced catalogue is back');
  assert.equal(afterRestore[restored.kept], beforeRestore['gateway.catalogue'], 'the adopted catalogue is kept, so the restore can be undone');
  assert.equal(afterRestore['gateway'], beforeRestore['gateway'], 'keys, users and settings are untouched');
  const rolledBack = await start(older, []).then(async (server) => ({ started: true, ...await observe(server) }), (error: unknown) => ({ started: false, error: String(error).slice(0, 400) }));
  report('5-after-restoring-the-replaced-catalogue', { restored, ...rolledBack });
  assert.ok('newOnlyModel' in rolledBack, JSON.stringify(rolledBack));
  assert.deepEqual([rolledBack.newOnlyModel.status, rolledBack.removedModel.reachedUpstream], [404, true]);
  report('upstream-calls', { count: upstreamCalls.length, hosts: [...new Set(upstreamCalls.map((call) => new URL(call).host))] });
  assert.ok(upstreamCalls.length > 0, 'each upstream attempt was stopped here');
});

test('a refused catalogue restore migrates nothing, whatever TOKEDEX_DATABASE_MIGRATE says', async () => {
  const fresh = `restore_no_migrate_${randomUUID().replaceAll('-', '')}`;
  const database = createPostgresDatabase({ url: url!, schema: 'public' });
  closers.push(async () => { await sql`DROP SCHEMA IF EXISTS ${sql.id(fresh)} CASCADE`.execute(database.db); await database.close(); });
  await sql`CREATE SCHEMA ${sql.id(fresh)}`.execute(database.db);
  await assert.rejects(runCatalogueCommand(['restore', '--backup', `gateway.catalogue.replaced-${'0'.repeat(16)}`, '--acknowledge', 'f'.repeat(64)],
    { ...env, TOKEDEX_DATABASE_SCHEMA: fresh, TOKEDEX_DATABASE_MIGRATE: 'auto' }, () => undefined));
  const tables = await sql<{ table_name: string }>`SELECT table_name FROM information_schema.tables WHERE table_schema = ${fresh}`.execute(database.db);
  assert.deepEqual(tables.rows, []);
});
