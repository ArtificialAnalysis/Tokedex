import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll as after, beforeAll as before, describe, it } from 'vitest';
import { assertNoForbiddenDataKeys, validateControlEvent } from '@tokedex/gateway-dashboard/control-events';
import { JournalDegradedError, JournalWriteConflictError, openControlEventJournal, type ControlEventJournal } from './control-event-journal.js';

let root: string;
before(() => {
  root = mkdtempSync(join(tmpdir(), 'aa-journal-'));
});
after(() => {
  rmSync(root, { recursive: true, force: true });
});

let counter = 0;
function freshDir(): string {
  counter += 1;
  return join(root, `j${counter}`, 'events');
}

describe('control-event journal: append + read roundtrip', () => {
  it('stamps journalId/sequence/recordedAt and reads back in sequence order', () => {
    const j = openControlEventJournal({ dir: freshDir(), now: () => new Date('2026-07-18T00:00:00.000Z') });
    try {
      const a = j.append({ eventType: 'x', data: { a: 1 } });
      const b = j.append({ eventType: 'y' });
      assert.equal(a.sequence, 1);
      assert.equal(b.sequence, 2);
      assert.equal(a.journalId, j.journalId);
      assert.equal(a.recordedAt, '2026-07-18T00:00:00.000Z');
      const entries = j.readAll();
      assert.equal(entries.length, 2);
      assert.deepEqual(
        entries.map((e) => e.sequence),
        [1, 2]
      );
      const first = entries[0]!.record as Record<string, unknown>;
      assert.equal(first['eventType'], 'x');
      assert.equal(first['journalId'], j.journalId);
      assert.equal(first['sequence'], 1);
    } finally {
      j.close();
    }
  });

});

describe('control-event journal: sequence durability across reopen', () => {
  it('continues the sequence after close+reopen (JSONL is authoritative)', () => {
    const dir = freshDir();
    const j1 = openControlEventJournal({ dir });
    j1.append({ eventType: 'a' });
    j1.append({ eventType: 'b' });
    j1.close();

    const j2 = openControlEventJournal({ dir });
    try {
      const c = j2.append({ eventType: 'c' });
      assert.equal(c.sequence, 3, 'sequence resumes from the max on disk');
      assert.equal(j2.journalId, j1.journalId, 'journalId is stable');
      assert.equal(j2.readAll().length, 3);
    } finally {
      j2.close();
    }
  });
});


describe('control-event journal: owner-only permissions + fingerprint key', () => {
  it('creates dir 0700, files 0600, and a stable fingerprint.key', () => {
    const dir = freshDir();
    const j = openControlEventJournal({ dir });
    j.append({ eventType: 'a' });
    j.close();

    assert.equal(statSync(dir).mode & 0o777, 0o700, 'journal dir is owner-only');
    for (const file of readdirSync(dir)) {
      assert.equal(statSync(join(dir, file)).mode & 0o777, 0o600, `${file} is owner-only`);
    }
    const key1 = readFileSync(join(dir, 'fingerprint.key'), 'utf8');
    assert.match(key1, /^[0-9a-f]{64}$/, '32-byte hex HMAC key');

    // Reopen: key is not regenerated.
    openControlEventJournal({ dir }).close();
    assert.equal(readFileSync(join(dir, 'fingerprint.key'), 'utf8'), key1, 'fingerprint key is stable');
  });
});

describe('control-event journal: rotation', () => {
  it('rotates the active segment past the byte cap; readAll still returns all in order', () => {
    const dir = freshDir();
    const j = openControlEventJournal({ dir, maxSegmentBytes: 200, maxTotalBytes: 1 << 30, maxAgeMs: 1 << 30 });
    try {
      for (let i = 0; i < 20; i += 1) j.append({ eventType: 'evt', i, pad: 'xxxxxxxxxxxxxxxxxxxx' });
      const health = j.health();
      assert.ok(health.segments > 1, 'multiple segments after rotation');
      const entries = j.readAll();
      assert.equal(entries.length, 20);
      assert.deepEqual(
        entries.map((e) => e.sequence),
        Array.from({ length: 20 }, (_, i) => i + 1),
        'sequences are contiguous and ordered across segments'
      );
    } finally {
      j.close();
    }
  });

});

describe('control-event journal: retention pruning', () => {
  it('prunes oldest rotated segments over the total-byte budget, never the active one', () => {
    const dir = freshDir();
    // Small segments + tiny total budget → old segments get pruned as we rotate.
    const j = openControlEventJournal({ dir, maxSegmentBytes: 120, maxTotalBytes: 400, maxAgeMs: 1 << 30 });
    try {
      for (let i = 0; i < 40; i += 1) j.append({ eventType: 'evt', i, pad: 'yyyyyyyyyyyyyyyy' });
      j.prune();
      const health = j.health();
      assert.ok(health.totalBytes <= 400 || health.segments === 1, 'within byte budget (or only the active segment remains)');
      assert.ok(health.earliestSequence !== null && health.earliestSequence > 1, 'earliest cursor advanced past pruned data');
      // The newest records survive.
      const entries = j.readAll();
      assert.equal(entries[entries.length - 1]!.sequence, 40);
    } finally {
      j.close();
    }
  });
});

describe('control-event journal: the line index', () => {
  // What the indexed reads must answer: the same as a filter of readAll.
  function agrees(j: ControlEventJournal, label: string): void {
    const all = j.readAll();
    const sequences = all.map((entry) => entry.sequence);
    for (const after of [0, 1, Math.floor(sequences.length / 2), sequences.at(-1) ?? 0]) {
      assert.deepEqual(j.readSince(after).map((entry) => entry.sequence), sequences.filter((sequence) => sequence > after), `${label}: readSince(${after})`);
      assert.deepEqual(j.readSince(after, 3).map((entry) => entry.sequence), sequences.filter((sequence) => sequence > after).slice(0, 3), `${label}: readSince(${after}, 3)`);
      assert.deepEqual(j.readBefore(after + 1, 4).map((entry) => entry.sequence), sequences.filter((sequence) => sequence <= after).reverse().slice(0, 4), `${label}: readBefore(${after + 1}, 4)`);
    }
    assert.deepEqual(j.readBefore(Number.POSITIVE_INFINITY, 2).map((entry) => entry.sequence), sequences.slice(-2).reverse(), `${label}: the tail`);
    for (const entry of [all[0], all.at(-1)]) {
      if (entry === undefined) continue;
      const eventId = (entry.record as { eventId: string }).eventId;
      assert.deepEqual(j.findByEventId(eventId), entry, `${label}: findByEventId`);
    }
    assert.equal(j.findByEventId('no-such-event'), undefined);
    assert.equal(j.health().earliestSequence, sequences[0] ?? null, `${label}: earliest`);
  }

  it('answers as readAll does through appends, rotations and pruning, and follows appends by another process', () => {
    const dir = freshDir();
    const j = openControlEventJournal({ dir, maxSegmentBytes: 400, maxTotalBytes: 3_000, maxAgeMs: 1 << 30 });
    const reader = openControlEventJournal({ dir, writer: false });
    try {
      agrees(j, 'empty');
      for (let i = 0; i < 60; i += 1) {
        j.append({ eventType: 'evt', eventId: `evt-${i}`, pad: 'y'.repeat(i % 7) });
        if (i % 9 === 0) {
          agrees(j, `after ${i + 1}`);
          agrees(reader, `the reader after ${i + 1}`);
        }
      }
      j.prune();
      agrees(j, 'pruned');
      agrees(reader, 'the reader, pruned');
      assert.ok(j.health().segments > 2 && j.health().earliestSequence! > 1, 'rotated and pruned');
      // A line still being written is indexed once its newline lands.
      appendFileSync(join(dir, 'control-active.jsonl'), '{"sequence":61,"eventId":"evt-61"');
      assert.equal(reader.readSince(60).length, 0);
      appendFileSync(join(dir, 'control-active.jsonl'), '}\n');
      assert.deepEqual(reader.readSince(60).map((entry) => entry.sequence), [61]);
    } finally {
      reader.close();
      j.close();
    }
  });

});

describe('control-event journal: crash recovery', () => {
  it('quarantines a truncated final line and keeps appending', () => {
    const dir = freshDir();
    const j1 = openControlEventJournal({ dir });
    j1.append({ eventType: 'a' });
    j1.append({ eventType: 'b' });
    j1.close();

    // Simulate a crash mid-write: a partial line with no trailing newline.
    appendFileSync(join(dir, 'control-active.jsonl'), '{"eventType":"partial","seq');

    const j2 = openControlEventJournal({ dir });
    try {
      assert.ok((j2.health().recoveredTruncatedBytes ?? 0) > 0, 'truncated tail was quarantined');
      assert.equal(j2.readAll().length, 2, 'only the two complete lines survive');
      const c = j2.append({ eventType: 'c' });
      assert.equal(c.sequence, 3, 'appending resumes cleanly after recovery');
      assert.equal(j2.readAll().length, 3);
    } finally {
      j2.close();
    }
  });

  it('marks the journal degraded on interior corruption and rejects appends', () => {
    const dir = freshDir();
    const j1 = openControlEventJournal({ dir });
    j1.append({ eventType: 'a' });
    j1.append({ eventType: 'b' });
    j1.close();

    // Corrupt the FIRST (interior) line but keep the trailing newline structure.
    const path = join(dir, 'control-active.jsonl');
    const lines = readFileSync(path, 'utf8').split('\n');
    lines[0] = '{ this is not valid json';
    writeFileSync(path, lines.join('\n'));

    const j2 = openControlEventJournal({ dir });
    try {
      assert.equal(j2.health().degraded, true, 'interior corruption → degraded');
      assert.throws(() => j2.append({ eventType: 'c' }), JournalDegradedError, 'required appends are rejected until repair');
    } finally {
      j2.close();
    }
  });
});

describe('control-event journal: append-boundary validation (OBS0 validator injected)', () => {
  // The coordinator injects the architect's canonical validator here so nothing
  // unvalidated / secret-bearing ever reaches JSONL — while the journal itself
  // stays contract-independent.
  const validate = (record: Record<string, unknown>): void => {
    const result = validateControlEvent(record);
    if (!result.ok) throw new Error(`invalid control event: ${result.errors.join('; ')}`);
    assertNoForbiddenDataKeys((record as { data: unknown }).data);
  };

  // A valid control.change.requested event MINUS the three journal-owned fields
  // (journalId/sequence/recordedAt) — the journal stamps those, then validates.
  function requestedEvent(extraData: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      schemaVersion: 1,
      eventType: 'control.change.requested',
      eventVersion: 1,
      eventId: randomUUID(),
      occurredAt: '2026-07-18T00:00:00.000Z',
      category: 'audit',
      severity: 'info',
      source: 'control_http',
      node: { nodeId: 'n1', replicaId: 'r1', cellId: null, region: null },
      scope: { tenantId: null, workspaceId: null },
      // A master-key actor id is its HMAC fingerprint: 64 lowercase hex.
      actor: { kind: 'master_key', id: 'f'.repeat(64), authMethod: 'bearer' },
      correlation: { operationId: randomUUID() },
      resource: { type: 'provider_deployment', id: 'fast' },
      data: { action: 'provider.create', ...extraData },
    };
  }

  it('accepts a valid event and rejects a forbidden-key event without consuming a sequence', () => {
    const j = openControlEventJournal({ dir: freshDir(), validate });
    try {
      const a = j.append(requestedEvent());
      assert.equal(a.sequence, 1, 'valid event stored');

      // A forbidden secret/text key anywhere in data → rejected at the boundary.
      assert.throws(() => j.append(requestedEvent({ body: { apiKey: 'sk-leak' } })), /forbidden/i);

      // The rejected append neither wrote a line nor consumed the sequence.
      const b = j.append(requestedEvent());
      assert.equal(b.sequence, 2, 'sequence continues at 2 — the rejected append did not consume seq 2');
      const entries = j.readAll();
      assert.equal(entries.length, 2, 'only the two valid events are on disk');
      assert.deepEqual(entries.map((e) => e.sequence), [1, 2]);
    } finally {
      j.close();
    }
  });

  it('rejects a structurally-invalid event (bad enum) before it hits JSONL', () => {
    const j = openControlEventJournal({ dir: freshDir(), validate });
    try {
      const bad = { ...requestedEvent(), source: 'not_a_real_source' };
      assert.throws(() => j.append(bad), /invalid control event/i);
      assert.equal(j.readAll().length, 0, 'nothing written');
    } finally {
      j.close();
    }
  });
});

describe('control-event journal: single-writer ownership', () => {
  it('a second writer refuses to MUTATE but can still READ; the conflict is surfaced', () => {
    const dir = freshDir();
    const a = openControlEventJournal({ dir });
    const b = openControlEventJournal({ dir });
    try {
      a.append({ eventType: 'a1' });
      assert.equal(a.ownership().owned, true, 'first writer owns the store');
      assert.equal(b.ownership().owned, false, 'second writer does NOT own it');
      const conflict = b.ownership().conflict!;
      assert.equal(conflict.ownerId, a.ownership().ownerId, 'the live owner is surfaced');
      // Cross-language identity for ControlStatus.writer.
      assert.equal(conflict.ownerLanguage, 'typescript');
      assert.equal(conflict.ownerNodeId, a.nodeId, 'ownerNodeId = persisted install nodeId (distinct from journalId)');
      assert.match(conflict.ownerReplicaId, /[0-9a-f-]{36}/, 'ownerReplicaId present');
      assert.ok(typeof conflict.heartbeatAt === 'string', 'lastHeartbeatAt source present');
      assert.throws(() => b.append({ eventType: 'b1' }), JournalWriteConflictError, 'second writer refuses to mutate');
      assert.equal(b.readAll().length, 1, 'second writer still reads the journal');
    } finally {
      b.close();
      a.close();
    }
  });

  it('a reader open never claims ownership and never conflicts', () => {
    const dir = freshDir();
    const w = openControlEventJournal({ dir });
    const r = openControlEventJournal({ dir, writer: false });
    try {
      w.append({ eventType: 'x' });
      assert.equal(r.ownership().owned, false);
      assert.equal(r.ownership().conflict, null, 'a reader is not a competing writer');
      assert.equal(r.readAll().length, 1, 'reader reads fine');
      assert.throws(() => r.append({ eventType: 'nope' }), JournalWriteConflictError, 'a reader cannot mutate');
    } finally {
      r.close();
      w.close();
    }
  });

  it('a conflicted writer lazily reacquires once the owner releases (no reopen)', () => {
    const dir = freshDir();
    const a = openControlEventJournal({ dir });
    const b = openControlEventJournal({ dir });
    try {
      assert.equal(b.ownership().owned, false, 'B conflicts while A is live');
      a.close(); // A releases the marker cleanly.
      // A status poll (or mutation attempt) re-checks the lock on demand — the
      // phantom conflict clears without restarting B.
      assert.equal(b.ownership().owned, true, 'B reacquired the freed lock');
      assert.equal(b.ownership().conflict, null, 'no phantom conflict remains');
      assert.doesNotThrow(() => b.append({ eventType: 'after-handover' }), 'B can mutate now');
    } finally {
      b.close();
    }
  });

  it('reclaims a stale marker (crashed owner) atomically on open', () => {
    const dir = freshDir();
    openControlEventJournal({ dir }).close();
    const mfPath = join(dir, 'manifest.json');
    const mf = JSON.parse(readFileSync(mfPath, 'utf8'));
    mf.owner = { ownerId: 'dead-owner', pid: 999999, acquiredAt: '2020-01-01T00:00:00.000Z', heartbeatAt: '2020-01-01T00:00:00.000Z' };
    writeFileSync(mfPath, JSON.stringify(mf));
    const j = openControlEventJournal({ dir });
    try {
      assert.equal(j.ownership().owned, true, 'stale marker reclaimed');
      assert.notEqual(j.ownership().ownerId, 'dead-owner');
      assert.doesNotThrow(() => j.append({ eventType: 'after-reclaim' }), 'the reclaiming writer can mutate');
    } finally {
      j.close();
    }
  });

});
