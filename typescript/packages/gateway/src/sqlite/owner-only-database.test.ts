import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, it } from 'vitest';
import { openOwnerOnlyDatabase } from './owner-only-database.js';

const root = mkdtempSync(join(tmpdir(), 'aa-owner-only-db-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// A CLI verb and the server can open a new `access.sqlite` together; the
// first WAL conversion needs an exclusive lock, so the second opener must
// wait for it rather than fail boot.
describe('owner-only sqlite database', () => {
  it('waits for another process\'s lock while switching a new file to WAL', async () => {
    const path = join(root, 'shared.sqlite');
    const holder = spawn(process.execPath, ['--no-warnings', '-e', `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(${JSON.stringify(path)});
      db.exec('BEGIN EXCLUSIVE');
      process.stdout.write('locked\\n');
      setTimeout(() => { db.exec('COMMIT'); db.close(); }, 300);
    `], { stdio: ['ignore', 'pipe', 'inherit'] });
    const exited = once(holder, 'exit');
    await once(holder.stdout, 'data');
    const db = await openOwnerOnlyDatabase({ path, synchronous: 'FULL', initialize: () => undefined });
    try {
      assert.equal(db.prepare('PRAGMA journal_mode').get()?.['journal_mode'], 'wal');
    } finally {
      db.close();
      await exited;
    }
  });
});
