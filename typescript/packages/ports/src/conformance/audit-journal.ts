import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AuditJournal } from '../audit-journal.js';

export interface AuditJournalConformanceFactory {
  /** A fresh journal; `validate` gates every append when given. */
  (options?: { readonly validate?: (record: Record<string, unknown>) => void }): Promise<AuditJournal>;
}

export function describeAuditJournalConformance(label: string, factory: AuditJournalConformanceFactory): void {
  describe(`audit journal conformance: ${label}`, () => {
    it('stamps journalId, sequence and recordedAt, and reads back in order', async () => {
      const journal = await factory();
      try {
        const first = await journal.append({ eventType: 'a', sequence: 999, journalId: 'forged' });
        const second = await journal.append({ eventType: 'b' });
        assert.equal(first.journalId, journal.journalId);
        assert.equal(first.sequence, 1);
        assert.equal(second.sequence, 2);
        assert.match(first.recordedAt, /^\d{4}-\d{2}-\d{2}T/);
        const entries = await journal.readAll();
        assert.deepEqual(
          entries.map((entry) => [entry.sequence, (entry.record as { eventType: string }).eventType]),
          [
            [1, 'a'],
            [2, 'b'],
          ]
        );
        assert.equal((entries[0]!.record as { journalId: string }).journalId, journal.journalId, 'the journal owns its plumbing fields');
      } finally {
        await journal.close();
      }
    });

    it('readSince returns entries strictly after a sequence, bounded by limit', async () => {
      const journal = await factory();
      try {
        for (const type of ['a', 'b', 'c', 'd']) await journal.append({ eventType: type });
        assert.deepEqual((await journal.readSince(2)).map((entry) => entry.sequence), [3, 4]);
        assert.deepEqual((await journal.readSince(0, 2)).map((entry) => entry.sequence), [1, 2]);
        assert.deepEqual(await journal.readSince(4), []);
      } finally {
        await journal.close();
      }
    });

    it('rejects an append the validator refuses without consuming a sequence', async () => {
      const journal = await factory({
        validate: (record) => {
          if (record['eventType'] === 'bad') throw new Error('refused');
        },
      });
      try {
        await journal.append({ eventType: 'ok' });
        await assert.rejects(() => journal.append({ eventType: 'bad' }), /refused/);
        const next = await journal.append({ eventType: 'ok' });
        assert.equal(next.sequence, 2);
        assert.equal(journal.health().lastSequence, 2);
      } finally {
        await journal.close();
      }
    });

    it('reports health and ownership and fingerprints deterministically', async () => {
      const journal = await factory();
      try {
        const empty = journal.health();
        assert.equal(empty.degraded, false);
        assert.equal(empty.lastSequence, 0);
        assert.equal(empty.earliestSequence, null);
        await journal.append({ eventType: 'a' });
        const health = journal.health();
        assert.equal(health.lastSequence, 1);
        assert.equal(health.earliestSequence, 1);
        assert.ok(health.generation >= 1);
        assert.equal(typeof health.oldestRecordedAt, 'string');
        const ownership = journal.ownership();
        assert.equal(ownership.owned, true);
        assert.equal(ownership.conflict, null);
        assert.equal(journal.fingerprint(''), '');
        assert.equal(journal.fingerprint('secret'), journal.fingerprint('secret'));
        assert.notEqual(journal.fingerprint('secret'), 'secret');
        assert.notEqual(journal.fingerprint('secret'), journal.fingerprint('other'));
      } finally {
        await journal.close();
      }
    });
  });
}
