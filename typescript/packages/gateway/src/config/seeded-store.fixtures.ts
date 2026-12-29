import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { deserialize, serialize } from 'node:v8';
import { inject } from 'vitest';

declare module 'vitest' {
  export interface ProvidedContext {
    /** Where this run's store templates are kept (vitest.seeded-stores.ts). */
    gatewaySeededStores: string;
  }
}

const SEEDING_POLL_MS = 50;

async function fileNames(directory: string): Promise<string[]> {
  return (await readdir(directory, { withFileTypes: true })).filter((entry) => entry.isFile()).map(({ name }) => name);
}

/**
 * A store that takes seconds to seed, as one publishing the whole shipped
 * catalogue document does, seeded once in a test run. The returned function
 * leaves that store at a path: the first call in the run, from whichever test
 * process gets there first, seeds the run's template named `name`, and every
 * call copies the template's files, bytes and modes. It refuses a directory
 * that already holds files, where a copy would reset the store they belong to.
 */
export function seedStoreOnce(name: string, seed: (storePath: string) => Promise<unknown>): (storePath: string) => Promise<void> {
  return async (storePath) => {
    const directory = dirname(storePath);
    await mkdir(directory, { recursive: true });
    assert.deepEqual(await fileNames(directory), [], `${directory} already holds files: seeding a store there would reset the one they belong to`);
    const template = await seededTemplate(name, (staging) => seed(join(staging, 'config.json')));
    for (const file of await fileNames(template)) {
      await writeFile(join(directory, file), await readFile(join(template, file)));
      await chmod(join(directory, file), (await stat(join(template, file))).mode & 0o777);
    }
  };
}

/** Build plain fixture data once per run. Workers read private copies, including Maps and shared subtrees. */
export async function seededData<T>(name: string, build: () => T): Promise<T> {
  const template = await seededTemplate(name, (staging) => writeFile(join(staging, 'data'), serialize(build())));
  return deserialize(await readFile(join(template, 'data'))) as T;
}

/**
 * The run's template `name`. One process seeds it while holding the template's
 * lock, and the others wait for it; a failed seeding fails its own call, and
 * the next call seeds again. A process outside a test run, such as one that
 * writes the parity authorities, names the directory in TOKEDEX_SEEDED_STORES.
 */
export async function seededTemplate(
  name: string,
  seed: (staging: string) => Promise<unknown>,
  directory = process.env.TOKEDEX_SEEDED_STORES ?? inject('gatewaySeededStores'),
): Promise<string> {
  const template = join(directory, name);
  const lock = `${template}.seeding`;
  for (;;) {
    if (existsSync(template)) return template;
    const release = await tryLock(lock);
    if (release === undefined) {
      await sleep(SEEDING_POLL_MS);
      continue;
    }
    try {
      if (existsSync(template)) return template;
      const staging = await mkdtemp(`${template}.staging-`);
      try {
        await seed(staging);
        // A rename publishes the template whole: no process copies one half written.
        await rename(staging, template);
      } catch (error) {
        await rm(staging, { recursive: true, force: true });
        throw error;
      }
      return template;
    } finally {
      await release();
    }
  }
}

/**
 * Takes the lock unless a running process holds it, and returns its release.
 *
 * The lock directory is held while it has an entry, which is named after its
 * holder's pid. Each change of holder is one filesystem operation that only
 * succeeds from the state its caller saw, so a process that dies at any point
 * leaves a lock the next caller can take, and callers racing for it get one
 * holder:
 * - taking it renames a private directory, the entry already inside, onto the
 *   lock path, which the filesystem refuses unless that path is free or an
 *   empty directory;
 * - releasing it, or taking it from a holder that died, removes that holder's
 *   entry and no other.
 */
async function tryLock(lock: string): Promise<(() => Promise<void>) | undefined> {
  for (const holder of await holders(lock)) {
    if (isRunning(Number(holder))) return undefined;
    await rm(join(lock, holder), { force: true });
  }
  const claim = await mkdtemp(`${lock}.claim-`);
  const entry = String(process.pid);
  try {
    await writeFile(join(claim, entry), '');
    await rename(claim, lock);
  } catch (error) {
    await rm(claim, { recursive: true, force: true });
    if (['ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined;
    throw error;
  }
  return () => rm(join(lock, entry), { force: true });
}

async function holders(lock: string): Promise<string[]> {
  try {
    return await readdir(lock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** Whether `pid` names a running process; an entry that names none (`NaN`) holds nothing. */
function isRunning(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
