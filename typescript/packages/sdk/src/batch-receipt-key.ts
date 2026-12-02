import { randomBytes } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, link, mkdir, open, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

function isErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function checkNode(stat: Stats, directory: boolean, forbiddenMode: number): void {
  if (!(directory ? stat.isDirectory() : stat.isFile())
      || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & forbiddenMode) !== 0))) {
    throw new Error('Unsafe embedded Batch state');
  }
}

async function readKey(path: string): Promise<string | undefined> {
  let metadata: Stats;
  try { metadata = await lstat(path); } catch (error) {
    if (isErrorCode(error, 'ENOENT')) return undefined;
    throw error;
  }
  checkNode(metadata, false, 0o077);
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await file.stat();
    checkNode(opened, false, 0o077);
    if (opened.dev !== metadata.dev || opened.ino !== metadata.ino || opened.size !== 65) throw new Error('Invalid embedded Batch key file');
    const bytes = Buffer.alloc(66);
    const { bytesRead } = await file.read(bytes);
    const value = bytes.subarray(0, bytesRead).toString('utf8');
    if (!/^[a-f0-9]{64}\n$/u.test(value)) throw new Error('Invalid embedded Batch key file');
    return value.slice(0, 64);
  } finally { await file.close(); }
}

/** Read the shared SDK receipt secret, creating it atomically on first local Batch use. */
export async function localBatchReceiptSecret(): Promise<string> {
  const state = process.env.XDG_STATE_HOME || (process.platform === 'win32' && process.env.LOCALAPPDATA) || join(homedir(), '.local', 'state');
  if (!isAbsolute(state)) throw new Error('Embedded Batch state needs an absolute directory');
  await mkdir(state, { mode: 0o700, recursive: true });
  checkNode(await lstat(state), true, 0o022);
  const directory = join(state, 'tokedex');
  try { await mkdir(directory, { mode: 0o700 }); } catch (error) {
    if (!isErrorCode(error, 'EEXIST')) throw error;
  }
  checkNode(await lstat(directory), true, 0o077);
  const path = join(directory, 'batch-receipt.key');
  let value = await readKey(path);
  if (value === undefined) {
    const temporary = join(directory, '.batch-key-' + randomBytes(16).toString('hex'));
    const file = await open(temporary, 'wx', 0o600);
    try {
      try {
        await file.writeFile(randomBytes(32).toString('hex') + '\n');
        await file.sync();
      } finally { await file.close(); }
      try { await link(temporary, path); } catch (error) {
        if (!isErrorCode(error, 'EEXIST')) throw error;
      }
    } finally { await unlink(temporary); }
    value = await readKey(path);
    if (value === undefined) throw new Error('Embedded Batch key was removed');
  }
  if (process.platform !== 'win32') {
    const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { await handle.sync(); } finally { await handle.close(); }
  }
  return value;
}
