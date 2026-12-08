// Spend a gateway served while its spend store refused writes is still
// counted after the gateway restarts, so a budget it exhausted stays
// exhausted. The settlements wait in the ledger's queue, are kept on disk
// when a write fails and at shutdown, and are written by the next start
// before it reads the counters; a start that cannot write them refuses to
// serve rather than serve a budget without them.
//
// Here the store is embedded SQLite, made to refuse writes as the field
// would: another connection to access.sqlite holds the write lock (an
// operator's `sqlite3` shell, a CLI verb), so each write waits out
// busy_timeout and fails. Those waits block this file's thread, so the
// Postgres cases have a file of their own (unwritten-spend-restart.postgres.test.ts).

import { strict as assert } from 'node:assert';
import { mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, it } from 'vitest';
import { ENV } from './limits.fixtures.js';
import { gateway, kept, provision, usd } from './unwritten-spend-restart.fixtures.js';

describe('spend served while the store refuses writes, across a restart (embedded SQLite)', () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-unwritten-restart-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  let runs = 0;

  /** A state directory (a fresh one by default), its gateway, and a lock on its access.sqlite another connection can hold. */
  function embedded(dir = join(root, `run-${(runs += 1)}`)) {
    const env = { ...ENV, TOKEDEX_OBSERVABILITY: '0', TOKEDEX_KEK_DIR: join(dir, 'kek') };
    let other: DatabaseSync | undefined;
    return {
      dir,
      spill: join(dir, 'spend-unwritten'),
      boot: (first = false) => gateway(env, { storePath: join(dir, 'config.json'), first }),
      lock: {
        on() {
          other = new DatabaseSync(join(dir, 'access.sqlite'));
          other.exec('BEGIN IMMEDIATE');
        },
        off() {
          if (other === undefined) return;
          other.exec('ROLLBACK');
          other.close();
          other = undefined;
        },
      },
    };
  }

  it('keeps a $20 call that exhausted a $20 budget counted, and an unbudgeted call in the spend report', async () => {
    const { spill, boot, lock } = embedded();
    const first = await boot(true);
    const budgeted = await provision(first.runtime, 20);
    const unbudgeted = await provision(first.runtime);
    const scope = { kind: 'key' as const, id: budgeted.keyId };
    lock.on();
    try {
      assert.equal(await first.request(budgeted.token), 200, 'the call completes while its settlement cannot be written');
      assert.equal(first.runtime.limits.ledger.spent(scope, 'total', Date.now()), usd(20));
      assert.equal(kept(spill).length, 1, 'kept on disk when the write failed');
      assert.equal(await first.request(unbudgeted.token), 200, 'a key no budget binds is served throughout');
      await first.close();
      assert.ok(first.warnings.some((message) => message.includes('2 spend settlements could not be written before shutdown; they are kept in')), first.warnings.join('\n'));
    } finally {
      lock.off();
    }

    const second = await boot();
    try {
      assert.equal(second.runtime.limits.ledger.spent(scope, 'total', Date.now()), usd(20), 'the $20 call is still counted');
      assert.equal((await second.runtime.spend.settlements({ scope, limit: 10 })).length, 1, 'and its settlement is in the store');
      assert.equal(await second.request(budgeted.token), 402, 'so the exhausted budget still refuses');
      assert.equal((await second.runtime.spend.settlements({ scope: { kind: 'key', id: unbudgeted.keyId }, limit: 10 })).length, 1, 'the unbudgeted call is reported');
      assert.deepEqual(kept(spill), []);
    } finally {
      await second.close();
    }
  });

  it('still counts it after the state directory is moved', async () => {
    const original = embedded();
    const first = await original.boot(true);
    const { keyId, token } = await provision(first.runtime, 20);
    original.lock.on();
    try {
      assert.equal(await first.request(token), 200);
      await first.close();
    } finally {
      original.lock.off();
    }
    assert.equal(kept(original.spill).length, 1);
    // To a bigger disk, say: access.sqlite and the spend it could not take go together.
    const moved = embedded(join(root, `moved-${runs}`));
    renameSync(original.dir, moved.dir);
    const second = await moved.boot();
    try {
      assert.equal(second.runtime.limits.ledger.spent({ kind: 'key', id: keyId }, 'total', Date.now()), usd(20));
      assert.equal(await second.request(token), 402);
      assert.deepEqual(kept(moved.spill), []);
    } finally {
      await second.close();
    }
  });

  it('writes what waited as soon as the lock clears, while the gateway runs', async () => {
    const { spill, boot, lock } = embedded();
    const first = await boot(true);
    const { keyId, token } = await provision(first.runtime, 20);
    lock.on();
    try {
      assert.equal(await first.request(token), 200);
      assert.equal(first.runtime.limits.ledger.health().state, 'failed');
    } finally {
      lock.off();
    }
    // What the ledger's retry timer does.
    await first.runtime.limits.ledger.flush();
    assert.deepEqual([first.runtime.limits.ledger.health().state, first.runtime.limits.ledger.health().pending, kept(spill)], ['ok', 0, []]);
    await first.close();
    const second = await boot();
    try {
      assert.equal(second.runtime.limits.ledger.spent({ kind: 'key', id: keyId }, 'total', Date.now()), usd(20));
      assert.equal(await second.request(token), 402);
    } finally {
      await second.close();
    }
  });
});
