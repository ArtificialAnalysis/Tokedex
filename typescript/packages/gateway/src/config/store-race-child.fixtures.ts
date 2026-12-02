// Executed by store.test.ts in two distinct Node processes. It deliberately
// derives competing N+1 candidates from the same durable snapshot, then waits
// for the parent to release both writers together.
import { access, mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { unchangedStoreStateGuard } from './store.js';
import { createSplitConfigStore } from './split-store.js';
import { createFileDocumentPairStore } from './file-document-pair.js';
import { nextStoreState, storeRevisionIdentity } from './store-state.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';

const [path, readyPath, startPath, modelName, parentPidText, startTimeoutText] = process.argv.slice(2);
if (
  path === undefined
  || readyPath === undefined
  || startPath === undefined
  || modelName === undefined
  || parentPidText === undefined
  || startTimeoutText === undefined
) {
  throw new Error('store race child requires path, ready path, start path, model name, parent PID, and start timeout');
}

function positiveSafeInteger(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`store race child requires a positive safe integer ${label}`);
  return parsed;
}

const parentPid = positiveSafeInteger(parentPidText, 'parent PID');
const startTimeoutMs = positiveSafeInteger(startTimeoutText, 'start timeout');

function parentIsAlive(): boolean {
  try {
    process.kill(parentPid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

const store = createSplitConfigStore(createFileDocumentPairStore(path), { TOKEDEX_VERIFIER_ROOT: 'a'.repeat(64) }, defaultTestAuthority());
const before = await store.read();
if (before === undefined) throw new Error('store race child expected an initialized store');
const candidate = nextStoreState(before, {
  ...before,
});
await mkdir(dirname(readyPath), { recursive: true });
await writeFile(readyPath, 'ready');
const startDeadline = Date.now() + startTimeoutMs;
while (Date.now() < startDeadline) {
  try {
    await access(startPath);
    break;
  } catch {
    if (!parentIsAlive()) throw new Error('store race child parent exited before releasing the start marker');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
try {
  await access(startPath);
} catch {
  throw new Error(`store race child timed out waiting for start marker after ${startTimeoutMs}ms`);
}
try {
  await store.write(candidate, { guard: unchangedStoreStateGuard(before) });
  process.stdout.write(JSON.stringify({ outcome: 'won', revision: storeRevisionIdentity(candidate) }));
} catch (error) {
  process.stdout.write(JSON.stringify({ outcome: 'lost', message: error instanceof Error ? error.message : String(error) }));
  process.exitCode = 0;
}
