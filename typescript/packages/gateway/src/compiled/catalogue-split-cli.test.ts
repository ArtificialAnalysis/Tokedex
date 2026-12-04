import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { onTestFinished, test } from 'vitest';
import { createFileDocumentPairStore } from '../config/file-document-pair.js';
import { createSplitConfigStore } from '../config/split-store.js';
import { initialStoreState } from '../config/store-state.js';
import { initializeAdminState } from './admin-lifecycle.js';
import { createInstalledCompiledGatewayAuthority } from './installed-authority.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { runLocal } from './built-cli.fixtures.js';

const entry = new URL('../../dist/cli.js', import.meta.url).pathname;
// Recovery rebuilds and validates a shipped catalogue before the server binds.
const RECOVERY_STARTUP_TIMEOUT_MS = 60_000;

/** The committed control journal rows for catalogue rebuilds, oldest first. */
async function rebuildAudit(stateDir: string): Promise<Array<Record<string, any>>> {
  const rows: Array<Record<string, any>> = [];
  const events = join(stateDir, 'events');
  for (const name of (await readdir(events)).sort()) {
    for (const line of (await readFile(join(events, name), 'utf8')).split('\n')) {
      if (!line.startsWith('{"')) continue;
      const row = JSON.parse(line);
      if (row.resource?.id === 'catalogue.rebuild') rows.push(row);
    }
  }
  return rows;
}

/** What an unreadable-catalogue rebuild adopted: the installed build's own reviewed router plan. */
async function adoptedPlan(cataloguePath: string, installed: ReturnType<typeof createInstalledCompiledGatewayAuthority>) {
  const digest = JSON.parse(await readFile(cataloguePath, 'utf8')).detachedPlanDigest as string;
  assert.match(digest, /^sha256:[0-9a-f]{64}$/u);
  return { digest, routers: installed.detachedRouters!.map(({ modelGroupId }) => modelGroupId) };
}

test('local reads refuse damaged catalogues while startup recovers once and status retains the record', async (t) => {
  const dir = await mkdtemp('/tmp/catalogue-notice-cli-');
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const stateDir = join(dir, '.tokedex');
  await mkdir(stateDir);
  const path = join(stateDir, 'config.json');
  const pair = createFileDocumentPairStore(path);
  const env = { HOME: dir, USERPROFILE: dir, TOKEDEX_VERIFIER_ROOT: 'e'.repeat(64),
    TOKEDEX_FINGERPRINT_KEY: 'f'.repeat(64), TOKEDEX_OBSERVABILITY: 'off', TOKEDEX_CONTROL_JOURNAL_MODE: 'local-required' };
  const installed = createInstalledCompiledGatewayAuthority();
  const store = createSplitConfigStore(pair, env, installed);
  await store.createIfAbsent(initialStoreState(initializeAdminState({ config: { server: { port: 0,
    masterKeyVerifier: computeMasterKeyVerifier('synthetic-master', env) } } }, installed)));
  const operator = await readFile(path, 'utf8');
  await writeFile(join(dir, 'fresh-catalogue.json'), await readFile(pair.catalogueLocation, 'utf8'));
  // An administration operation and the warnings it emitted, as `tokedex-gateway` prints them to stderr.
  const command = async (id: string) => {
    const warnings: string[] = [];
    const data = await runLocal(id, { store: path }, env, (message) => { warnings.push(message); });
    return { data, stderr: warnings.join('\n') };
  };
  const notices = (output: { stderr: string }) => output.stderr.split('\n').filter((line) => line.includes('catalogue_rebuilt')).map((line) => JSON.parse(line));
  const preload = join(dir, 'no-egress.mjs');
  await writeFile(preload, "globalThis.fetch = () => { throw new Error('unexpected provider egress'); };\n");
  const boot = async () => {
    const child = spawn(process.execPath, [entry], { env: { ...env, NODE_OPTIONS: `--import=${preload}` }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (bytes) => { output += String(bytes); });
    child.stderr.on('data', (bytes) => { output += String(bytes); });
    try {
      const deadline = Date.now() + RECOVERY_STARTUP_TIMEOUT_MS;
      while (!/http:\/\/127\.0\.0\.1:\d+/.test(output) && Date.now() < deadline && child.exitCode === null) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.match(output, /http:\/\/127\.0\.0\.1:\d+/, output);
      return { stderr: output };
    } finally {
      if (child.exitCode === null) { const stopped = once(child, 'exit'); child.kill('SIGTERM'); await stopped; }
    }
  };
  await writeFile(pair.catalogueLocation, '{ first unreadable catalogue');
  await assert.rejects(command('catalogue.status'), /unreadable catalogue/);
  await assert.rejects(command('keys.list'), /unreadable catalogue/);
  assert.equal(await readFile(pair.catalogueLocation, 'utf8'), '{ first unreadable catalogue');
  const firstBoot = await boot();
  const first = await command('catalogue.status');
  const recovery = first.data.status.recovery;
  const plan = await adoptedPlan(pair.catalogueLocation, installed);
  const fresh = JSON.parse(await readFile(join(dir, 'fresh-catalogue.json'), 'utf8'));
  assert.equal(plan.digest, fresh.detachedPlanDigest, 'startup adopts the plan a fresh store approves');
  assert.deepEqual(notices(firstBoot), [{ event: 'catalogue_rebuilt', ...recovery, detachedPlan: plan }]);
  assert.deepEqual((await rebuildAudit(stateDir)).map((row) => [row.eventType, row.data.outcome ?? null, row.correlation.correlationId, row.source]), [
    ['control.change.requested', null, plan.digest, 'runtime'], ['control.change.completed', 'committed', plan.digest, 'runtime'],
  ]);
  assert.deepEqual(notices(first), []);
  assert.equal(await readFile(recovery.backup, 'utf8'), '{ first unreadable catalogue');
  const second = await command('catalogue.status');
  assert.deepEqual(notices(second), []);
  assert.deepEqual(second.data.status.recovery, recovery);
  await writeFile(pair.catalogueLocation, '{ second unreadable catalogue');
  await assert.rejects(command('keys.list'), /unreadable catalogue/);
  assert.equal(await readFile(pair.catalogueLocation, 'utf8'), '{ second unreadable catalogue');
  const secondBoot = await boot();
  assert.equal(notices(secondBoot).length, 1);
  assert.equal(notices(secondBoot)[0].reason, 'unparseable');
  assert.deepEqual(notices(await command('keys.list')), []);
  const retained = await command('catalogue.status');
  assert.deepEqual(notices(retained), []);
  assert.deepEqual(retained.data.status.recovery, (({ event: _event, detachedPlan: _plan, ...record }) => record)(notices(secondBoot)[0]));
  assert.equal((await rebuildAudit(stateDir)).length, 4, 'each unreadable catalogue recovers once');
  assert.equal(await readFile(path, 'utf8'), operator);
});

test('local catalogue commands require backed-up rebuild for opaque authority and restart after deletion without changing operator bytes', async (t) => {
  const dir = await mkdtemp('/tmp/catalogue-split-cli-');
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const stateDir = join(dir, '.tokedex');
  await mkdir(stateDir);
  const path = join(stateDir, 'config.json');
  const cataloguePath = join(stateDir, 'catalogue.json');
  const master = 'synthetic-catalogue-master';
  const env = { HOME: dir, USERPROFILE: dir, TOKEDEX_VERIFIER_ROOT: 'e'.repeat(64),
    TOKEDEX_FINGERPRINT_KEY: 'f'.repeat(64), TOKEDEX_OBSERVABILITY: 'off', TOKEDEX_CONTROL_JOURNAL_MODE: 'local-required' };
  const installed = createInstalledCompiledGatewayAuthority();
  const store = createSplitConfigStore(createFileDocumentPairStore(path), env, installed);
  await store.createIfAbsent(initialStoreState(initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(master, env) },
    virtualKeys: [{ keyId: '0'.repeat(26), verifier: computeMasterKeyVerifier('synthetic-virtual', env), allowedModels: ['aa/fast'] }] },
    credentialVersions: { RETAINED_CREDENTIAL: 7 } }, installed)));
  const operator = await readFile(path, 'utf8');
  const bytes = JSON.stringify({ schemaVersion: 'obsolete', authoring: { unknownSemanticFeature: 'retired' } });
  await writeFile(cataloguePath, bytes);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const backup = `${cataloguePath}.unreadable-${digest.slice(0, 16)}`;
  const command = (verb: string, input: Record<string, string> = {}) => runLocal(`catalogue.${verb}`, { store: path, ...input }, env);
  for (const verb of ['preview', 'apply']) {
    await assert.rejects(command(verb), (error: Error) => {
      assert.match(error.message, /cannot read the stored catalogue for preview or apply/u);
      assert.ok(error.message.includes(`catalogue status --json --store ${path}`));
      assert.match(error.message, /copy the exact catalogue rebuild --acknowledge command from data\.status\.message/u);
      return true;
    });
    assert.equal(await readFile(cataloguePath, 'utf8'), bytes);
    assert.equal(await readFile(path, 'utf8'), operator);
    await assert.rejects(stat(backup), { code: 'ENOENT' });
    await assert.rejects(stat(join(stateDir, 'events')), { code: 'ENOENT' });
  }
  const { status } = await command('status');
  assert.equal(status.recoveryRequired, true);
  assert.ok(status.message.includes(`catalogue rebuild --acknowledge ${digest}`));
  assert.ok(status.message.includes(`File digest for rebuild: ${digest}`));
  const rebuilt = (await command('rebuild', { acknowledge: digest })).outcome;
  const plan = await adoptedPlan(cataloguePath, installed);
  assert.deepEqual(rebuilt.detachedPlan, plan);
  assert.deepEqual((await rebuildAudit(stateDir)).map((row) => [row.eventType, row.data.outcome ?? null, row.correlation.correlationId, row.source]), [
    ['control.change.requested', null, plan.digest, 'control_cli'], ['control.change.completed', 'committed', plan.digest, 'control_cli'],
  ]);
  assert.equal(rebuilt.recovery.hash, digest);
  assert.equal(rebuilt.recovery.backup, backup);
  assert.equal(await readFile(backup, 'utf8'), bytes);
  assert.ok(Array.isArray(rebuilt.disabled));
  const preview = (await command('preview')).review;
  assert.equal(preview.requiresAcknowledgment, undefined);
  assert.match(preview.previousCatalogueRevision, /^[a-f0-9]{64}$/);
  assert.equal(await readFile(path, 'utf8'), operator);
  await command('apply', { acknowledge: preview.reviewDigest });
  assert.equal(await readFile(path, 'utf8'), operator);
  await rm(cataloguePath);
  const preload = join(dir, 'no-egress.mjs');
  await writeFile(preload, "globalThis.fetch = () => { throw new Error('unexpected provider egress'); };\n");
  const child = spawn(process.execPath, [entry], { env: { ...env, NODE_OPTIONS: `--import=${preload}` }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (bytes) => { output += String(bytes); });
  child.stderr.on('data', (bytes) => { output += String(bytes); });
  try {
    const deadline = Date.now() + RECOVERY_STARTUP_TIMEOUT_MS;
    while (!/http:\/\/127\.0\.0\.1:\d+/.test(output) && Date.now() < deadline && child.exitCode === null) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const url = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    assert.ok(url, output);
    // The master key does not reach `/v1`; it reads the served catalogue from the control plane.
    assert.equal((await fetch(`${url}/control/v1/catalogue/groups`, { headers: { authorization: `Bearer ${master}` } })).status, 200);
    assert.equal(await readFile(path, 'utf8'), operator);
    assert.ok(JSON.parse(await readFile(cataloguePath, 'utf8')).authoring.modelGroupStrategyRegistry);
  } finally {
    if (child.exitCode === null) { const stopped = once(child, 'exit'); child.kill('SIGTERM'); await stopped; }
  }
});
