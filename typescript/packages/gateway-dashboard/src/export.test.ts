import assert from 'node:assert/strict';
import { test } from 'vitest';
import { csvCell, parseCallList, parseTraceList, tallyRefusals, tracesExport, usageExport } from './client.js';

const totals = {
  inputTokens: 23,
  cachedInputTokens: 5,
  cacheCreationInputTokens: 2,
  nonCachedInputTokens: 16,
  outputTokens: 11,
  reasoningOutputTokens: 3,
  totalTokens: 34,
  costUsd: 0.125,
};
const usageHeader =
  'name,calls,inputTokens,cachedInputTokens,cacheCreationInputTokens,outputTokens,costUsd';
const traceHeader =
  'id,traceId,title,status,agent,project,startedAt,endedAt,responseTimeMs,llmCalls,toolCalls,errors,inputTokens,cachedInputTokens,outputTokens,costUsd,tags,providers';

test('usage downloads preserve grouping identity and the stable CSV projection', () => {
  const rows = [{ name: 'Group,"A"', calls: 7, ...totals }];
  for (const groupBy of ['project', 'model'] as const) {
    const output = usageExport(groupBy, rows);
    assert.deepEqual(JSON.parse(output.json), { groupBy, rows });
    assert.equal(output.csv, usageHeader + '\n"Group,""A""",7,23,5,2,11,0.125');
  }
});

test('trace downloads project aliases, project fallbacks, nulls, arrays, and CSV escaping', () => {
  const rows = parseTraceList({
    data: [
      {
        id: 'trace-a',
        traceId: 'upstream-b',
        title: 'Line\n"two"',
        status: 'ok',
        agentName: 'agent-c',
        projectId: 'project-id',
        projectName: 'Project,D',
        startedAt: '2026-01-01',
        endedAt: null,
        responseTimeMs: 43,
        callCount: 7,
        toolCalls: 2,
        errors: 1,
        tags: ['x', 'y'],
        providers: ['first', 'second'],
        ...totals,
      },
    ],
  }).data;
  const output = tracesExport(rows);
  assert.deepEqual(JSON.parse(output.json), { traces: rows, details: {} });
  assert.equal(
    output.csv,
    traceHeader +
      '\ntrace-a,upstream-b,"Line\n""two""",ok,agent-c,"Project,D",2026-01-01,,43,7,2,1,23,5,11,0.125,x|y,first|second',
  );
  assert.match(
    tracesExport([{ ...rows[0]!, projectName: null }]).csv,
    /agent-c,project-id,/,
  );
});

test('a trace downloads its provider calls, without its refusals', () => {
  const rows = parseTraceList({
    data: [
      { id: 'trace-r', title: 'Gateway request rejected', status: 'error', startedAt: '2026-01-01', callCount: 1, errors: 1, providers: [] },
      { id: 'trace-m', title: 'mixed', status: 'error', startedAt: '2026-01-02', callCount: 3, errors: 1, providers: ['openai'] },
    ],
  }).data;
  const refusals = tallyRefusals(parseCallList({
    data: [{ id: 'o1', trajectoryId: 'trace-m', kind: 'gateway_request_outcome', status: 'error', startedAt: '2026-01-02' }],
  }));
  const csv = tracesExport(rows, refusals).csv;
  assert.match(csv, /\ntrace-r,,Gateway request rejected,error,,,2026-01-01,,,0,0,1,/);
  assert.match(csv, /\ntrace-m,,mixed,error,,,2026-01-02,,,2,0,1,/);
  // Without the refusals read, a mixed trace counts every span.
  assert.match(tracesExport(rows).csv, /\ntrace-m,,mixed,error,,,2026-01-02,,,3,0,1,/);
});

test('empty downloads retain envelopes and headers', () => {
  assert.deepEqual(JSON.parse(usageExport('agent', []).json), {
    groupBy: 'agent',
    rows: [],
  });
  assert.equal(usageExport('agent', []).csv, usageHeader);
  assert.deepEqual(JSON.parse(tracesExport([]).json), {
    traces: [],
    details: {},
  });
  assert.equal(tracesExport([]).csv, traceHeader);
});


test('CSV cells neutralise a formula leader after a semicolon or tab inside the text', () => {
  assert.equal(csvCell('a;=1+1'), `"a;'=1+1"`);
  assert.equal(csvCell("x;=cmd|' /C calc'!A0"), `"x;'=cmd|' /C calc'!A0"`);
  assert.equal(csvCell('a; @x'), `"a; '@x"`);
  assert.equal(csvCell('a\t-1'), `"a\t'-1"`);
  assert.equal(csvCell('=a;+b'), `"'=a;'+b"`);
  assert.equal(csvCell('a;b'), 'a;b');
  assert.equal(csvCell('a|=b'), 'a|=b');
});



test('trace downloads neutralise ingested title, agent, and tags', () => {
  const [row] = parseTraceList({
    data: [
      {
        id: 'trace-a',
        traceId: 'upstream-b',
        title: '=HYPERLINK("http://evil.example","x")',
        status: 'ok',
        agentName: '+agent',
        projectId: null,
        projectName: '@project',
        startedAt: '2026-01-01',
        endedAt: null,
        responseTimeMs: 43,
        callCount: 7,
        toolCalls: 2,
        errors: 1,
        tags: ['-tag', 'y'],
        providers: ['first'],
        ...totals,
        costUsd: -0.5,
      },
    ],
  }).data;
  assert.equal(
    tracesExport([row!]).csv,
    traceHeader +
      `\ntrace-a,upstream-b,"'=HYPERLINK(""http://evil.example"",""x"")",ok,"'+agent","'@project",2026-01-01,,43,7,2,1,23,5,11,-0.5,"'-tag|y",first`,
  );
});
