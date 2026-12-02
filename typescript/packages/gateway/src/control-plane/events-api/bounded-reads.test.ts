// The events API reads the journal in work bounded by what it answers, never
// by what the journal holds. Each list page, detail and stream poll used to
// read and parse every retained segment (up to the 256 MiB cap) on the event
// loop. The proof is the bytes the journal reads from disk per request,
// against a journal of several MiB spread over many segments.

import { strict as assert } from 'node:assert';
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it, vi } from 'vitest';
import type { AuditJournal } from '@tokedex/ports';
import { asAuditJournal, openControlEventJournal, type ControlEventJournal } from '../journal/control-event-journal.js';
import type { MutationCoordinator } from '../mutation-coordinator.js';
import { createControlEventsApp } from './router.js';
import { MAX_EXAMINED, getControlEvent, listControlEvents } from './queries.js';

const EVENTS = 3 * MAX_EXAMINED;
const PER_SEGMENT = 150;
// A request here reads a page of lines, not segments: far below one segment's worth.
const PAGE_BYTES = 128 * 1024;

function record(sequence: number): Record<string, unknown> {
  const at = new Date(Date.UTC(2026, 8, 29, 12) + sequence * 1000).toISOString();
  return {
    schemaVersion: 1,
    eventType: sequence % 1000 === 0 ? 'control.auth.succeeded' : 'control.change.completed',
    eventVersion: 1,
    eventId: `evt-${String(sequence).padStart(8, '0')}-4b1d-9c2e-7f00a1b2c3d4`,
    occurredAt: at,
    category: 'audit',
    severity: 'info',
    source: 'control_http',
    actor: { kind: 'user', id: 'usr_01J9ZX0000000000000000MEM1', authMethod: 'session' },
    correlation: { operationId: `op-${sequence}` },
    data: { action: 'inference_key.create', outcome: 'committed', changedFields: ['name', 'owner', 'expiresAt'] },
    journalId: 'bounded-reads',
    sequence,
    recordedAt: at,
  };
}

/** Segments as rotation leaves them, the newest active, written straight to disk. */
function seed(dir: string): number {
  mkdirSync(dir, { recursive: true });
  let bytes = 0;
  for (let first = 1; first <= EVENTS; first += PER_SEGMENT) {
    const last = Math.min(EVENTS, first + PER_SEGMENT - 1);
    const text = Array.from({ length: last - first + 1 }, (_, index) => `${JSON.stringify(record(first + index))}\n`).join('');
    bytes += Buffer.byteLength(text);
    const name = last === EVENTS ? 'control-active.jsonl' : `control-${first}-2026-09-29T12-00-00-000Z.jsonl`;
    writeFileSync(join(dir, name), text, { mode: 0o600 });
  }
  return bytes;
}

/** Bytes the journal reads from disk while `work` runs. */
async function bytesRead<T>(work: () => Promise<T>): Promise<{ readonly result: T; readonly bytes: number }> {
  let bytes = 0;
  const readSync = fs.readSync;
  const readFileSync = fs.readFileSync;
  vi.spyOn(fs, 'readSync').mockImplementation((...args: Parameters<typeof fs.readSync>) => {
    const read = (readSync as (...inner: Parameters<typeof fs.readSync>) => number)(...args);
    bytes += read;
    return read;
  });
  vi.spyOn(fs, 'readFileSync').mockImplementation((...args: Parameters<typeof fs.readFileSync>) => {
    const read = (readFileSync as (...inner: Parameters<typeof fs.readFileSync>) => ReturnType<typeof fs.readFileSync>)(...args);
    bytes += typeof read === 'string' ? Buffer.byteLength(read) : read.byteLength;
    return read;
  });
  syncBuiltinESMExports();
  try {
    return { result: await work(), bytes };
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  }
}

describe('control-events read API: bounded reads', () => {
  let root: string;
  let file: ControlEventJournal;
  let journal: AuditJournal;
  let total: number;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'aa-events-bounded-'));
    const dir = join(root, 'events');
    total = seed(dir);
    file = openControlEventJournal({ dir });
    journal = asAuditJournal(file);
  });
  afterAll(() => {
    file.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('pages newest-first, and each page, a detail and the health read only a page of lines', async () => {
    assert.ok(total > 4 * 1024 * 1024, `the journal holds ${total} bytes`);
    const first = await bytesRead(() => listControlEvents(journal, { filters: {}, cursor: undefined, limit: 50 }));
    assert.deepEqual(first.result.data.map((event) => event.sequence), Array.from({ length: 50 }, (_, index) => EVENTS - index));
    assert.ok(first.bytes < PAGE_BYTES, `first page read ${first.bytes} bytes`);
    const second = await bytesRead(() => listControlEvents(journal, { filters: {}, cursor: first.result.page.next!, limit: 50 }));
    assert.deepEqual(second.result.data.map((event) => event.sequence), Array.from({ length: 50 }, (_, index) => EVENTS - 50 - index));
    assert.ok(second.bytes < PAGE_BYTES, `second page read ${second.bytes} bytes`);
    const oldest = await bytesRead(() => getControlEvent(journal, String(record(1)['eventId'])));
    assert.equal(oldest.result?.sequence, 1);
    assert.ok(oldest.bytes < PAGE_BYTES, `the oldest event's detail read ${oldest.bytes} bytes`);
    const missing = await bytesRead(() => getControlEvent(journal, 'evt-nowhere'));
    assert.equal(missing.result, undefined);
    assert.ok(missing.bytes < PAGE_BYTES, `an unknown event's detail read ${missing.bytes} bytes`);
    const health = await bytesRead(async () => file.health());
    assert.deepEqual([health.result.earliestSequence, health.result.lastSequence], [1, EVENTS]);
    assert.ok(health.bytes < PAGE_BYTES, `health read ${health.bytes} bytes`);
  });

  it('holds a filter that matches little to a bounded scan per page, and its pages still cover every match', async () => {
    const filters = { eventType: 'control.auth.succeeded' } as const;
    const expected = (await journal.readAll()).filter((entry) => (entry.record as { eventType?: string }).eventType === filters.eventType).map((entry) => entry.sequence).reverse();
    const seen: number[] = [];
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      const page = await bytesRead(() => listControlEvents(journal, { filters, cursor, limit: 50 }));
      // A page examines at most MAX_EXAMINED lines of a few hundred bytes each.
      assert.ok(page.bytes < MAX_EXAMINED * 600, `a page read ${page.bytes} bytes`);
      seen.push(...page.result.data.map((event) => event.sequence));
      pages += 1;
      if (!page.result.page.hasMore) break;
      cursor = page.result.page.next!;
    }
    assert.deepEqual(seen, expected);
    assert.ok(pages >= EVENTS / MAX_EXAMINED, `${pages} pages`);
  });

  it('follows the stream from the tail, and a poll reads only what was appended since', async () => {
    const coordinator = { journal, controlStatus: () => ({}) } as unknown as MutationCoordinator;
    const app = createControlEventsApp({ coordinator, stream: { pollMs: 20, heartbeatMs: 60_000, backfillWindow: 5 } });
    const response = await app.request('/events/stream');
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const readUntil = async (done: () => boolean): Promise<void> => {
      while (!done()) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error(`the stream ended early: ${text}`);
        text += decoder.decode(chunk.value, { stream: true });
      }
    };
    // The stream's poll timer is unref'd; this holds the process while the test reads.
    const alive = setInterval(() => undefined, 1_000);
    try {
      const opened = await bytesRead(() => readUntil(() => (text.match(/^id: /gm) ?? []).length >= 5));
      assert.deepEqual([...text.matchAll(/"sequence":(\d+)/g)].map((match) => Number(match[1])), [EVENTS - 4, EVENTS - 3, EVENTS - 2, EVENTS - 1, EVENTS], 'the backfill is the last five');
      assert.ok(opened.bytes < PAGE_BYTES, `opening the stream read ${opened.bytes} bytes`);
      const followed = await bytesRead(async () => {
        file.append(record(EVENTS + 1));
        await readUntil(() => text.includes(`"sequence":${EVENTS + 1}`));
      });
      assert.ok(followed.bytes < PAGE_BYTES, `following one append read ${followed.bytes} bytes`);
    } finally {
      clearInterval(alive);
      await reader.cancel();
    }
  });
});
