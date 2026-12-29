import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll as after, beforeAll as before, describe, it } from 'vitest';
import type { GatewayConfig } from '../config/types.js';
import type { StoreState } from '../config/store-state.js';
import { createMutationCoordinator, revisionHash } from './mutation-coordinator.js';
import { testEnv } from '../test-env.fixtures.js';

// KILL-MATRIX / RECONCILIATION (roadmap §Mutation correctness + §Recovery). An
// intent WITHOUT a terminal is a crash between persist and the terminal append.
// On RESTART a fresh coordinator reopens the on-disk journal and reconciles the
// incomplete intent to `committed` / `not_committed` / `unknown` by comparing the
// DURABLE config revision to the intent's recorded revisions — never guessing
// from wall-clock order. This exercises the real close→reopen cycle (distinct
// coordinator instances, on-disk JSONL), not just an in-memory reconcile.

// ONE env for the whole harness: the controller builds the data plane
// from it and the control plane resolves its verifier root under it, so both
// planes agree on one root by construction.
const BASE_ENV = testEnv({ OPENAI_API_KEY: 'sk-test' });

const CONFIG_A: GatewayConfig = {  server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('m', BASE_ENV)} };
const CONFIG_B: GatewayConfig = { ...CONFIG_A, upstreamErrorMessages: true };
const stateFor = (config: GatewayConfig): StoreState => ({ config });

let root: string;
before(() => {
  root = mkdtempSync(join(tmpdir(), 'aa-reconcile-'));
});
after(() => {
  rmSync(root, { recursive: true, force: true });
});
let counter = 0;
function freshDir(): string {
  counter += 1;
  return join(root, `k${counter}`, 'events');
}

// Append a crash-orphaned intent (a `control.change.requested` with NO matching
// terminal) directly to the on-disk journal, then close — simulating a process
// that died after journalling intent (and possibly persisting) but before the
// terminal append.
async function writeOrphanIntent(dir: string, before: GatewayConfig, candidate: GatewayConfig, requestId?: string): Promise<void> {
  const coord = createMutationCoordinator({ journalDir: dir, mode: 'local-required' });
  try {
    await coord.journal!.append({
      schemaVersion: 1,
      eventType: 'control.change.requested',
      eventVersion: 1,
      eventId: 'evt-crash-intent',
      occurredAt: new Date().toISOString(),
      category: 'audit',
      severity: 'info',
      source: 'control_http',
      node: { nodeId: 'n', replicaId: 'r', cellId: null, region: null },
      scope: { tenantId: null, workspaceId: null },
      actor: { kind: 'master_key', id: null, authMethod: 'bearer' },
      correlation: { operationId: 'op-crash', ...(requestId === undefined ? {} : { requestId }) },
      revisions: { before: revisionHash(before), candidate: revisionHash(candidate) },
      data: { action: 'provider.create' },
    });
  } finally {
    await coord.close();
  }
}

function reconciledEvents(dir: string): Array<Record<string, any>> {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l)))
    .filter((e) => e.eventType === 'control.change.reconciled');
}

describe('kill-matrix: restart reconciles an intent-without-terminal', () => {
  it('durable === candidate → committed (crash after persist, before terminal)', async () => {
    const dir = freshDir();
    await writeOrphanIntent(dir, CONFIG_A, CONFIG_B); // attempted A→B
    // Restart: the durable config IS B (persist had completed).
    const coord = createMutationCoordinator({ journalDir: dir, mode: 'local-required' });
    try {
      assert.equal((await coord.reconcile(stateFor(CONFIG_B))).reconciled, 1);
    } finally {
      await coord.close();
    }
    const events = reconciledEvents(dir);
    assert.equal(events.length, 1);
    assert.equal(events[0]!.data.resolution, 'committed');
    assert.equal(events[0]!.data.priorEventId, 'evt-crash-intent');
    assert.equal(events[0]!.correlation.operationId, 'op-crash');
    assert.equal(events[0]!.source, 'reconciler');
    assert.deepEqual(Object.keys(events[0]!.correlation), ['operationId'], 'an intent with no request id gains none');
  });

  it('carries the orphaned intent\'s requestId onto the reconciled record', async () => {
    const dir = freshDir();
    await writeOrphanIntent(dir, CONFIG_A, CONFIG_B, 'req-crash');
    const coord = createMutationCoordinator({ journalDir: dir, mode: 'local-required' });
    try {
      assert.equal((await coord.reconcile(stateFor(CONFIG_B))).reconciled, 1);
    } finally {
      await coord.close();
    }
    const events = reconciledEvents(dir);
    assert.equal(events.length, 1);
    assert.deepEqual(events[0]!.correlation, { operationId: 'op-crash', requestId: 'req-crash' });
  });



  it('a second restart does NOT re-reconcile (idempotent)', async () => {
    const dir = freshDir();
    await writeOrphanIntent(dir, CONFIG_A, CONFIG_B);
    const first = createMutationCoordinator({ journalDir: dir, mode: 'local-required' });
    try {
      assert.equal((await first.reconcile(stateFor(CONFIG_B))).reconciled, 1);
    } finally {
      await first.close();
    }
    const second = createMutationCoordinator({ journalDir: dir, mode: 'local-required' });
    try {
      assert.equal((await second.reconcile(stateFor(CONFIG_B))).reconciled, 0, 'already-resolved intent is not reconciled again');
    } finally {
      await second.close();
    }
    assert.equal(reconciledEvents(dir).length, 1);
  });
});
