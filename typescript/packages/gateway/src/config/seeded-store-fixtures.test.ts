import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { inject, onTestFinished, test } from 'vitest';
import { seededData, seedStoreOnce } from './seeded-store.fixtures.js';

/** A template name no other case in the run shares. */
const unique = (): string => `fixture-test-${randomUUID()}`;

test('workers share one generated input but have private objects with intact map keys', async () => {
  const name = unique();
  let builds = 0;
  const generate = () => {
    builds++;
    const member = { ready: true };
    return { member, ranks: new Map([[member, 1]]) };
  };
  const [a, b] = await Promise.all([seededData(name, generate), seededData(name, generate)]);
  assert.equal(builds, 1);
  a.member.ready = false;
  assert.equal(b.member.ready, true);
  assert.equal(b.ranks.get(b.member), 1);
});

async function home(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'seeded-store-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** Writes a two-file store whose bytes name the seeding that wrote them. */
function countedSeed() {
  let seedings = 0;
  const seed = async (storePath: string) => {
    seedings += 1;
    await writeFile(storePath, `config from seeding ${seedings}`);
    await writeFile(join(dirname(storePath), 'catalogue.json'), `catalogue from seeding ${seedings}`);
    await chmod(storePath, 0o600);
  };
  return { seed, seedings: () => seedings };
}

test('a store is seeded once in a process and copied, bytes and modes, to every later path', async () => {
  const root = await home();
  const { seed, seedings } = countedSeed();
  const seedStore = seedStoreOnce(unique(), seed);
  const stores = ['first', 'second', 'third'].map((name) => join(root, name, '.tokedex', 'config.json'));
  for (const store of stores) await seedStore(store);
  assert.equal(seedings(), 1);
  for (const store of stores) {
    assert.equal(await readFile(store, 'utf8'), 'config from seeding 1');
    assert.equal(await readFile(join(dirname(store), 'catalogue.json'), 'utf8'), 'catalogue from seeding 1');
    assert.equal((await stat(store)).mode & 0o777, 0o600);
  }
  // A copy is its own store: a change to one reaches no other.
  await writeFile(stores[1]!, 'edited');
  await seedStore(join(root, 'fourth', '.tokedex', 'config.json'));
  assert.equal(await readFile(join(root, 'fourth', '.tokedex', 'config.json'), 'utf8'), 'config from seeding 1');
});

test('a directory that already holds files is refused, before the first seeding and after it', async () => {
  const root = await home();
  const { seed, seedings } = countedSeed();
  const seedStore = seedStoreOnce(unique(), seed);
  const occupied = join(root, 'occupied', 'config.json');
  await mkdir(dirname(occupied));
  await writeFile(occupied, 'an operator edit');
  await assert.rejects(seedStore(occupied), /already holds files/);
  assert.equal(seedings(), 0);
  const store = join(root, 'store', 'config.json');
  await seedStore(store);
  await writeFile(store, 'an operator edit');
  await assert.rejects(seedStore(store), /already holds files/);
  await assert.rejects(seedStore(occupied), /already holds files/);
  assert.equal(await readFile(store, 'utf8'), 'an operator edit');
  assert.equal(await readFile(occupied, 'utf8'), 'an operator edit');
});

test('a failed seeding fails its own call and the next call seeds again', async () => {
  const root = await home();
  const { seed, seedings } = countedSeed();
  let failures = 1;
  const seedStore = seedStoreOnce(unique(), async (storePath) => {
    if (failures-- > 0) throw new Error('synthetic transient failure');
    await seed(storePath);
  });
  await assert.rejects(seedStore(join(root, 'failed', 'config.json')), /synthetic transient failure/);
  const stores = ['retried', 'copied'].map((name) => join(root, name, 'config.json'));
  for (const store of stores) {
    await seedStore(store);
    assert.equal(await readFile(store, 'utf8'), 'config from seeding 1');
  }
  assert.equal(seedings(), 1);
});

test('another process copies the run\'s template, and processes asking at once seed it once', async () => {
  const root = await home();
  const { seed, seedings } = countedSeed();
  const name = unique();
  // Each seedStoreOnce call stands for a test process of its own: nothing is shared between them but the run's directory.
  const [first, second] = [seedStoreOnce(name, seed), seedStoreOnce(name, seed)];
  await Promise.all([first(join(root, 'first', 'config.json')), second(join(root, 'second', 'config.json'))]);
  await seedStoreOnce(name, seed)(join(root, 'third', 'config.json'));
  assert.equal(seedings(), 1);
  for (const store of ['first', 'second', 'third']) assert.equal(await readFile(join(root, store, 'config.json'), 'utf8'), 'config from seeding 1');
});

/** The pid of a process that has exited, so it names no running one. */
function exitedPid(): number {
  const exited = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' });
  assert.equal(exited.status, 0);
  return exited.pid;
}

/** Leaves the lock of template `name` as a process that died while seeding it would. */
async function lockHeldBy(name: string, pid: number): Promise<void> {
  const lock = join(inject('gatewaySeededStores'), `${name}.seeding`);
  await mkdir(lock);
  await writeFile(join(lock, String(pid)), '');
}

test('a seeding left unfinished by a process that died is seeded again', async () => {
  const root = await home();
  const { seed, seedings } = countedSeed();
  const name = unique();
  await lockHeldBy(name, exitedPid());
  await seedStoreOnce(name, seed)(join(root, 'store', 'config.json'));
  assert.equal(seedings(), 1);
  assert.equal(await readFile(join(root, 'store', 'config.json'), 'utf8'), 'config from seeding 1');
});

test('a lock left with no holder is taken', async () => {
  const root = await home();
  const { seed, seedings } = countedSeed();
  const name = unique();
  await mkdir(join(inject('gatewaySeededStores'), `${name}.seeding`));
  await seedStoreOnce(name, seed)(join(root, 'store', 'config.json'));
  assert.equal(seedings(), 1);
  assert.equal(await readFile(join(root, 'store', 'config.json'), 'utf8'), 'config from seeding 1');
});

test('processes racing for the lock of a process that died seed the template once', async () => {
  const root = await home();
  const { seed, seedings } = countedSeed();
  const name = unique();
  await lockHeldBy(name, exitedPid());
  const stores = Array.from({ length: 8 }, (_, index) => join(root, `store-${index}`, 'config.json'));
  await Promise.all(stores.map((store) => seedStoreOnce(name, seed)(store)));
  assert.equal(seedings(), 1);
  for (const store of stores) assert.equal(await readFile(store, 'utf8'), 'config from seeding 1');
});
