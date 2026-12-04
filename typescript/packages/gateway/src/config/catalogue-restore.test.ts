// catalogue restore on a file store: an earlier release goes back to the catalogue a newer one replaced.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'vitest';
import { createInMemoryAuditJournal } from '@tokedex/ports';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { quoteLauncherArgument } from '../admin-cli/launcher.js';
import { runAdminCommand } from '../compiled/admin-command.js';
import { authoringDigest } from '../compiled/admin-configuration.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import type { InstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import { testAuthorityOver } from '../compiled/installed-authority.fixtures.js';
import { createControlCoordinatorFromEnv } from '../control-plane/mutation-coordinator.js';
import { createBackendsFromEnv } from '../runtime/backends.js';
import { readCatalogueForStartup } from '../runtime/catalogue-recovery.js';
import { testEnv } from '../test-env.fixtures.js';
import { models, without } from './catalogue-upgrade.fixtures.js';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

/** A file store an earlier release wrote, which a newer release then upgraded at startup. */
async function adoptedFileStore(prefix = 'catalogue-restore-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  const env = testEnv();
  const { full, single } = models();
  const older = testAuthorityOver(without(full, [single.groupId]));
  const newer = testAuthorityOver(full, undefined, [older.authoring]);
  const open = (installed: InstalledCompiledGatewayAuthority) => createBackendsFromEnv(env, { installed, storePath: join(dir, 'config.json'), warn: () => undefined });
  const seed = await open(older);
  await seed.configStore.write(initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('synthetic-master', env) } } }, older));
  await seed.close();
  const upgrader = await open(newer);
  const adopted = await readCatalogueForStartup(upgrader.configStore,
    () => createControlCoordinatorFromEnv(env, upgrader.configStore.location, { journal: createInMemoryAuditJournal() }), async () => []);
  await upgrader.close();
  const backup = adopted!.catalogueReports!.at(-1)!.backup;
  const catalogue = join(dir, 'catalogue.json');
  /** Run a catalogue command as the given release, closing its backends after. */
  const command = async (installed: InstalledCompiledGatewayAuthority, ...argv: string[]) => {
    const backends = await open(installed);
    try { return JSON.parse(await runAdminCommand(argv, backends, env, installed)) as Record<string, unknown>; }
    finally { await backends.close(); }
  };
  /** Every file's name and bytes, journal aside. */
  const files = async () => Promise.all((await readdir(dir)).filter((name) => !name.startsWith('events')).sort()
    .map(async (name) => [name, await readFile(join(dir, name), 'utf8').catch(() => 'directory')] as const));
  return { dir, older, newer, open, backup, catalogue, command, files };
}

test('catalogue restore on a file store puts the replaced catalogue back for the earlier release, keeps the current one, and can be undone', async () => {
  const s = await adoptedFileStore();
  const operator = await readFile(join(s.dir, 'config.json'), 'utf8');
  const adoptedBytes = await readFile(s.catalogue, 'utf8');
  const replacedBytes = await readFile(s.backup, 'utf8');
  // The earlier release refuses the adopted store, and its status gives what restore takes.
  const status = await s.command(s.older, 'status');
  assert.equal(status['catalogueHash'], sha256(adoptedBytes));
  const restored = await s.command(s.older, 'restore', '--backup', s.backup, '--acknowledge', String(status['catalogueHash']));
  assert.equal(restored['servedByThisBuild'], true);
  assert.equal(await readFile(s.catalogue, 'utf8'), replacedBytes);
  assert.equal(await readFile(String(restored['kept']), 'utf8'), adoptedBytes, 'the adopted catalogue is kept as a backup');
  assert.equal(await readFile(join(s.dir, 'config.json'), 'utf8'), operator, 'keys, users and settings are untouched');
  const earlier = await s.open(s.older);
  try { assert.equal(authoringDigest((await earlier.configStore.readAtStartup!())!.catalogueAuthoring!), authoringDigest(s.older.authoring)); }
  finally { await earlier.close(); }
  // Undo, run by the earlier release: it puts the adopted catalogue back, and says its own startup would refuse it.
  const undone = await s.command(s.older, 'restore', '--backup', String(restored['kept']), '--acknowledge', sha256(replacedBytes));
  assert.equal(await readFile(s.catalogue, 'utf8'), adoptedBytes);
  assert.equal(undone['servedByThisBuild'], false);
});

test('catalogue restore refuses, writing nothing, a path that is not this store\'s backup, a missing backup, a stale acknowledgment, and the catalogue already stored', async () => {
  const s = await adoptedFileStore();
  const current = sha256(await readFile(s.catalogue, 'utf8'));
  const before = await s.files();
  const refusals: [string[], RegExp][] = [
    [['--backup', join(tmpdir(), 'elsewhere', `catalogue.json.${s.backup.slice(s.backup.lastIndexOf('.') + 1)}`), '--acknowledge', current], /is not a catalogue backup of this store/u],
    [['--backup', `${s.catalogue}.replaced-${'0'.repeat(16)}`, '--acknowledge', current], /there is no catalogue backup at/u],
    [['--backup', s.backup, '--acknowledge', 'f'.repeat(64)], /requires --acknowledge with the current stored catalogue digest/u],
  ];
  for (const [argv, refusal] of refusals) {
    await assert.rejects(s.command(s.older, 'restore', ...argv), refusal);
    assert.deepEqual(await s.files(), before);
  }
  // Once restored, the same backup is the stored catalogue: restoring it again would change nothing.
  await s.command(s.older, 'restore', '--backup', s.backup, '--acknowledge', current);
  const restored = await s.files();
  await assert.rejects(s.command(s.older, 'restore', '--backup', s.backup, '--acknowledge', sha256(await readFile(s.catalogue, 'utf8'))), /already the stored catalogue/u);
  assert.deepEqual(await s.files(), restored);
});

test('catalogue restore refuses a backup whose bytes do not match its name, writing nothing', async () => {
  const s = await adoptedFileStore();
  const current = sha256(await readFile(s.catalogue, 'utf8'));
  await writeFile(s.backup, `${await readFile(s.backup, 'utf8')} `);
  const before = await s.files();
  await assert.rejects(s.command(s.older, 'restore', '--backup', s.backup, '--acknowledge', current), /does not match its name/u);
  assert.deepEqual(await s.files(), before);
});

test('catalogue restore refuses a backup that is a link, even to the right bytes, writing nothing', async () => {
  const s = await adoptedFileStore();
  const current = sha256(await readFile(s.catalogue, 'utf8'));
  const elsewhere = join(s.dir, 'elsewhere.json');
  await writeFile(elsewhere, await readFile(s.backup, 'utf8'));
  await rm(s.backup);
  await symlink(elsewhere, s.backup);
  const before = await s.files();
  await assert.rejects(s.command(s.older, 'restore', '--backup', s.backup, '--acknowledge', current), /is not a regular file/u);
  assert.deepEqual(await s.files(), before);
});

test('catalogue restore refuses an unreadable- backup this release cannot decode, writing nothing', async () => {
  const s = await adoptedFileStore();
  const current = sha256(await readFile(s.catalogue, 'utf8'));
  const corrupt = '{"schemaVersion":"corrupt"}';
  const backup = `${s.catalogue}.unreadable-${sha256(corrupt).slice(0, 16)}`;
  await writeFile(backup, corrupt);
  const before = await s.files();
  await assert.rejects(s.command(s.newer, 'restore', '--backup', backup, '--acknowledge', current), /cannot read the catalogue backup/u);
  assert.deepEqual(await s.files(), before);
});

test('the restore command an earlier release prints quotes a backup path a shell would split', async () => {
  const s = await adoptedFileStore("it's a store ");
  const message = String((await s.command(s.older, 'status'))['message']);
  assert.ok(message.includes(`restore --backup ${quoteLauncherArgument(s.backup)} --acknowledge`), message);
});

test('catalogue restore puts a backup back over a damaged stored catalogue', async () => {
  const s = await adoptedFileStore();
  const replacedBytes = await readFile(s.backup, 'utf8');
  const damaged = '{"damaged"';
  await writeFile(s.catalogue, damaged);
  await s.command(s.older, 'restore', '--backup', s.backup, '--acknowledge', sha256(damaged));
  assert.equal(await readFile(s.catalogue, 'utf8'), replacedBytes);
});
