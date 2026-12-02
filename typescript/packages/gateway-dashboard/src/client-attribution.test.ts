// The dashboard's pure client for the attributed reads (user management on):
// the request builders, the tolerant parsers, the CSRF header a signed-in
// page sends, and the CSV the gateway's export and the dashboard's own share.
// Requests to a gateway without user management (the Python and Rust
// gateways) keep exactly the URLs they had.

import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import {
  CALL_LIST_CSV_COLUMNS,
  CSRF_HEADER,
  USAGE_ROLLUP_CSV_COLUMNS,
  callListCsv,
  parseCallList,
  parseUsage,
  usageExportAttributed,
  usageRequest,
  usageRollupCsv,
  usageSeriesCsv,
  withBearer,
  withCsrf,
} from './client.js';
import type { AttributedUsageRollupRow, AttributionDirectoryView, CallSummary, UsageSeriesResponse } from './observability-dto.js';

const KEY = '01J9ZX0000000000000000KEYA';
const DIRECTORY: AttributionDirectoryView = {
  keys: { [KEY]: { name: '=HYPERLINK("x")', state: 'revoked' } },
  users: { svc_a: { name: 'Acme', state: 'active' } },
  workspaces: {},
};

describe('attributed request builders', () => {
  it('keeps every usage URL without an attribution filter as it was', () => {
    assert.equal(usageRequest('model').url, '/observability/v1/usage?groupBy=model');
    assert.equal(usageRequest('model', { since: 'a', until: 'b', search: 'q' }).url, '/observability/v1/usage?groupBy=model&since=a&until=b&search=q');
    assert.equal(usageRequest('agent', { keyId: '', userId: undefined }).url, '/observability/v1/usage?groupBy=agent', 'blank attribution filters are left out');
  });




  it('proves an unsafe request with the session\'s CSRF token, and leaves a read as it was', () => {
    const read = usageRequest('model');
    assert.equal(withCsrf(read, 'token'), read);
    const write = withCsrf({ url: '/control/v1/inference-keys', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }, 'token');
    assert.deepEqual(write.headers, { 'Content-Type': 'application/json', [CSRF_HEADER]: 'token' });
    assert.equal(CSRF_HEADER, 'X-TOKEDEX-CSRF');
    assert.throws(() => withCsrf(write, ''), /csrfToken is required/);
    assert.deepEqual(withBearer(withCsrf(write, 'token'), 'k').headers, { 'Content-Type': 'application/json', [CSRF_HEADER]: 'token', Authorization: 'Bearer k' });
  });
});

describe('attributed response parsers', () => {
  it('reads a rollup with its coverage, money and names, and the plain one a gateway without user management sends', () => {
    const view = parseUsage({
      object: 'list', groupBy: 'user', window: { since: null, until: null }, page: { next: null, hasMore: false, limit: 1 },
      data: [{ name: 'svc_a', calls: 2, inputTokens: 3, costUsd: 1.25, coverage: { calls: 2, usageReported: 2, costReported: 1, errored: 0 } }],
      summary: { calls: 2, coverage: { calls: 2, usageReported: 2, costReported: 1, errored: 0 } },
      money: 'raw', directory: DIRECTORY,
    });
    assert.equal(view.groupBy, 'user');
    assert.equal(view.money, 'raw');
    assert.deepEqual(view.data[0]!.coverage, { calls: 2, usageReported: 2, costReported: 1, errored: 0 });
    assert.deepEqual(view.directory?.users, DIRECTORY.users);
    const plain = parseUsage({ object: 'list', groupBy: 'model', data: [{ name: 'm', calls: 1 }], summary: { calls: 1 }, window: {}, page: {} });
    assert.equal('money' in plain, false);
    assert.equal('directory' in plain, false);
    assert.equal('coverage' in plain.data[0]!, false);
  });


  it('reads a call list with its cursor and attribution, never an error message', () => {
    const view = parseCallList({
      object: 'list', page: { next: 'n', hasMore: true, limit: 1 },
      data: [{ id: 'c1', trajectoryId: 't', kind: 'gateway_request_outcome', status: 'error', keyId: KEY, userId: null, principalKind: 'robot',
        error: { httpStatus: 402, code: 'budget_exceeded', type: 'compiled_gateway', retryable: false, message: 'leaked' } }],
      summary: { calls: 0, coverage: { calls: 0, usageReported: 0, costReported: 0, errored: 0 } }, money: 'raw', directory: DIRECTORY,
    });
    const [row] = view.data;
    assert.deepEqual([view.next, view.hasMore, row!.kind, row!.keyId, row!.principalKind], ['n', true, 'gateway_request_outcome', KEY, null]);
    assert.deepEqual(row!.error, { httpStatus: 402, code: 'budget_exceeded', type: 'compiled_gateway', retryable: false });
  });

});

describe('attributed exports', () => {
  const rows: AttributedUsageRollupRow[] = [
    { name: KEY, calls: 2, inputTokens: 10, outputTokens: 5, nonCachedInputTokens: 10, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 15, costUsd: 0.5, coverage: { calls: 2, usageReported: 2, costReported: 1, errored: 1 } },
    { name: 'virtual key abc123', calls: 1, inputTokens: 1, outputTokens: 1, nonCachedInputTokens: 1, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 2, coverage: { calls: 1, usageReported: 1, costReported: 0, errored: 0 } },
  ];

  it('exports a rollup with names, states and coverage, a withheld cost empty, and no cell a spreadsheet would run', () => {
    const { csv, json } = usageExportAttributed('key', rows, DIRECTORY);
    const lines = csv.split('\n');
    assert.equal(lines[0], USAGE_ROLLUP_CSV_COLUMNS.join(','));
    assert.equal(lines[1], `${KEY},"'=HYPERLINK(""x"")",revoked,2,2,1,1,10,0,0,5,0,15,0.5`);
    assert.equal(lines[2], 'virtual key abc123,virtual key abc123,,1,1,0,0,1,0,0,1,0,2,', 'a legacy label names itself');
    assert.deepEqual(JSON.parse(json).directory, DIRECTORY);
  });

  it('labels a reserved group only where the gateway makes it, and a caller\'s own group name as itself', () => {
    const named = (name: string): AttributedUsageRollupRow => ({ ...rows[1]!, name });
    const labels = (csv: string) => csv.split('\n').slice(1).map((line) => line.split(',').slice(0, 2).join(','));
    assert.deepEqual(labels(usageRollupCsv('user', ['__unassigned__', '__unattributed__'].map(named), DIRECTORY)), ['__unassigned__,Unassigned', '__unattributed__,Before user management']);
    // A tag is the caller's to name, prototype member names included.
    const callerNames = ['__unassigned__', '__unattributed__', '__other__', '__all__', 'constructor', 'toString', '__proto__', 'hasOwnProperty'];
    assert.deepEqual(labels(usageRollupCsv('tag', callerNames.map(named), DIRECTORY)), callerNames.map((name) => `${name},${name}`));
    assert.deepEqual(labels(usageRollupCsv('key', ['constructor'].map(named), DIRECTORY)), ['constructor,constructor']);

    const series = (groupBy: UsageSeriesResponse['groupBy'], names: readonly string[]) =>
      usageSeriesCsv({ groupBy, directory: DIRECTORY, series: names.map((name) => ({ name, totals: point(1), points: [{ ...point(1), bucket: 'b1' }] })) })
        .split('\n').slice(1).map((line) => line.split(',').slice(1, 3).join(','));
    assert.deepEqual(series('tag', ['constructor', '__all__', '__other__']), ['constructor,constructor', '__all__,__all__', '__other__,Other'], 'the fold is the only __other__ a series has');
    assert.deepEqual(series(null, ['__all__']), ['__all__,All']);
  });


  it('exports calls with the names of their key and principal', () => {
    const call: CallSummary = {
      id: 'c1', trajectoryId: 't', kind: 'provider_call', endpoint: 'chat_completions', provider: 'openai', model: 'm', status: 'ok',
      startedAt: 's', endedAt: 'e', durationMs: 5, finishReason: 'stop', error: null, keyId: KEY, userId: 'svc_a', workspaceId: null, principalKind: 'service',
      usageReported: true, costReported: true, tags: [], inputTokens: 1, outputTokens: 2, nonCachedInputTokens: 1, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 3, costUsd: 0.1,
    };
    const refusal: CallSummary = { ...call, id: 'r1', kind: 'gateway_request_outcome', status: 'error', usageReported: false, costReported: false, costUsd: 0,
      error: { httpStatus: 402, code: 'budget_exceeded', type: 'compiled_gateway', retryable: false } };
    const lines = callListCsv([call, refusal, { ...call, id: 'c2', costReported: false, costUsd: 0 }], DIRECTORY).split('\n');
    assert.equal(lines[0], CALL_LIST_CSV_COLUMNS.join(','));
    assert.equal(lines[1], `c1,t,provider_call,s,5,ok,,,openai,m,${KEY},"'=HYPERLINK(""x"")",svc_a,Acme,,,service,1,2,3,0.1`);
    assert.ok(lines[2]!.startsWith('r1,t,gateway_request_outcome,s,5,error,budget_exceeded,402,'));
    assert.ok(lines[2]!.endsWith(',service,,,,'), 'a refusal used nothing, so it reports nothing');
    assert.ok(lines[3]!.endsWith(',service,1,2,3,'), 'an unpriced call is not a free one');
  });
});

function point(calls: number) {
  return { calls, rejected: 0, usageReported: calls, costReported: calls, errored: 0, inputTokens: 0, outputTokens: 0, nonCachedInputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0, costUsd: 0 };
}
