import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import type { RouterErrorData } from '@tokedex/core';
import { KEY_COOLDOWN_POLICY } from './key-cooldown-policy.js';
import { createHealthTracker, type HealthTracker, type KeyPick } from './tracker.js';
import { createInMemoryHealthStateStore, mergeReplicaViews } from './health-state.js';

const PICK: KeyPick = { slot: JSON.stringify(['key', 'slot-1', 'key-1', 0]), route: JSON.stringify(['key', 'deployment-a', 'key-1', 0]), claims: true };
const REFUSED: RouterErrorData = { kind: 'Provider', subkind: 'PermissionDenied', provider: 'fixture', model: 'm', statusCode: 403, message: 'fixture refusal' };

function refuse(tracker: HealthTracker): void {
  const report = tracker.attemptKey(PICK);
  assert.ok(report !== undefined, 'the pick was refused');
  report({ error: REFUSED });
}

const wait = (ms: number): Promise<void> => new Promise((resolveWait) => setTimeout(resolveWait, ms));

/**
 * Waits until `ready` holds. Replication runs on real timers, which a loaded
 * runner can hold back well past a few intervals, so a fixed sleep is not
 * enough; the assertions after it say what was missing on a timeout.
 */
async function until(ready: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!ready() && Date.now() < deadline) await wait(5);
}

describe('health replication', () => {
  it('merges replica views: the latest cooldown', () => {
    assert.deepEqual(
      mergeReplicaViews([{ cooledDownUntil: 50 }, { cooledDownUntil: 90 }, { cooledDownUntil: 70 }]),
      { cooledDownUntil: 90 }
    );
    assert.equal(mergeReplicaViews([]), undefined, 'no views report no cooldown');
  });

  it('a replica learns another replica\'s key cooldown, and forgets it once that replica falls silent', async () => {
    let clock = 1_000;
    const now = () => clock;
    const store = createInMemoryHealthStateStore({ staleAfterMs: 10_000 });
    const a = createHealthTracker({ now, replication: { store, replicaId: 'a', intervalMs: 5 } });
    const b = createHealthTracker({ now, replication: { store, replicaId: 'b', intervalMs: 5 } });
    try {
      refuse(b);
      const cooledUntil = 1_000 + KEY_COOLDOWN_POLICY.refusalStepMs;
      await until(() => a.snapshot().get(PICK.route) !== undefined);
      assert.deepEqual(a.snapshot().get(PICK.route), { cooledDown: true, cooledDownUntil: cooledUntil }, 'the other replica\'s cooldown is read');
      assert.equal(a.snapshot().get(PICK.slot), undefined, 'a permission refusal cools the key on its deployment only');

      // A silent replica ages out of the merged view.
      b.close();
      clock = 20_000;
      await until(() => a.snapshot().get(PICK.route) === undefined);
      assert.equal(a.snapshot().get(PICK.route), undefined, 'nothing is learned from a stale replica');
    } finally {
      a.close();
      b.close();
    }
  });

  it('a failing store degrades to per-replica state with one warning per stale window', async () => {
    const warnings: string[] = [];
    const store = {
      publish: async () => {
        throw new Error('redis down');
      },
      fetch: async () => new Map(),
    };
    const tracker = createHealthTracker({ replication: { store, replicaId: 'a', intervalMs: 2, staleAfterIntervals: 1000, warn: (message) => warnings.push(message) } });
    try {
      refuse(tracker);
      await until(() => warnings.length > 0);
      assert.equal(tracker.snapshot().get(PICK.route)?.cooledDown, true);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0]!, /per-replica state/);
    } finally {
      tracker.close();
    }
  });
});
