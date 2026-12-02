import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { parseTraceList, parseUsage, tracesExport, usageExport } from './client.js';

// A reader the gateway withholds amounts from downloads none: an empty cell
// and no `costUsd`, never the 0 a parsed row holds in its place.
describe('downloads under money: hidden', () => {
  const trace = { id: 't1', title: 'trace', status: 'ok', startedAt: '2026-06-01T00:00:00.000Z', inputTokens: 10, outputTokens: 5, totalTokens: 15 };
  const hiddenTraces = parseTraceList({ data: [trace], summary: {}, page: {}, money: 'hidden' });
  const rawTraces = parseTraceList({ data: [{ ...trace, costUsd: 0.25 }], summary: {}, page: {}, money: 'raw' });

  it('leaves the trace list cost cell empty and out of the JSON', () => {
    const hidden = tracesExport(hiddenTraces.data, undefined, hiddenTraces.money);
    const [header, row] = hidden.csv.split('\n');
    const cost = header!.split(',').indexOf('costUsd');
    assert.equal(row!.split(',')[cost], '');
    assert.equal(JSON.parse(hidden.json).traces[0].costUsd, undefined);
    const raw = tracesExport(rawTraces.data, undefined, rawTraces.money);
    assert.equal(raw.csv.split('\n')[1]!.split(',')[cost], '0.25');
  });

  it('leaves the usage cost cell empty and out of the JSON', () => {
    const usage = parseUsage({ groupBy: 'model', data: [{ name: 'gpt-x', calls: 2, inputTokens: 10 }], summary: {}, money: 'hidden' });
    const exported = usageExport('model', usage.data, usage.money);
    assert.equal(exported.csv.split('\n')[1]!.split(',').at(-1), '');
    assert.equal(JSON.parse(exported.json).rows[0].costUsd, undefined);
  });
});
