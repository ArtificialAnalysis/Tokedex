// The deadline contracts, apart from contracts.test.mjs so the two files run
// in parallel processes: each test closes the shared consumer pool, so the
// tests of one file run in order.

import assert from 'node:assert/strict';
import { test } from 'vitest';
import { fixtureCredentials, qualificationAuthority } from './authority.mjs';
import { runContracts } from './contracts.mjs';
import { consume, closeConsumers } from './parity.mjs';

test('run deadline contracts warm schema caches without consuming the measured budget or captures', { tags: 'manual' }, async () => {
  const qualification = await qualificationAuthority();
  const calls = [];
  try {
    const report = await runContracts({
      ...qualification,
      credentials: fixtureCredentials(qualification.authority, 'fixture-key'),
      languages: ['typescript', 'python', 'rust'],
      scenarioPrefix: 'call-timeout/spans-run-steps/',
      consume: async (language, command) => {
        calls.push({ language, command });
        return consume(language, command);
      },
    });
    assert.equal(report.results.length, 6);
    assert.ok(report.results.every((row) => row.passed), JSON.stringify(report.results.filter((row) => !row.passed)));
    assert.equal(calls.length, 12);
    for (let index = 0; index < calls.length; index += 2) {
      const warmup = calls[index], measured = calls[index + 1];
      assert.equal(warmup.language, measured.language);
      assert.equal(warmup.command.operation, measured.command.operation);
      assert.equal(warmup.command.timeoutMs, undefined);
      assert.ok(warmup.command.fixtures.every((fixture) => fixture.delayMs === undefined));
      assert.equal(measured.command.timeoutMs, 2000);
      assert.ok(measured.command.fixtures.every((fixture) => fixture.delayMs === 1200));
    }
    for (const row of report.results) {
      assert.equal(row.requests.length, 2, 'warmup dispatches are excluded');
      assert.equal(row.toolExecutions, 1, 'warmup tool execution is excluded');
    }
  } finally { closeConsumers(); }
});

test('after-tool timeout contracts survive slow preparation in every consumer', async () => {
  const { authority, cells } = await qualificationAuthority();
  const configuration = {
    authority, cells, credentials: fixtureCredentials(authority, 'fixture-key'),
    languages: ['typescript', 'rust', 'python'], scenarioPrefix: 'call-timeout/ends-run-after-tool/',
  };
  let streamingCommand;
  try {
    const report = await runContracts({ ...configuration, consume: async (language, command) => {
      const slowed = { ...command, fixtures: command.fixtures.map((fixture) => ({ ...fixture, wallDelayMs: 800 })) };
      if (command.operation === 'tools.stream') streamingCommand = slowed;
      return consume(language, slowed);
    } });
    assert.equal(report.results.length, 12);
    assert.deepEqual(report.results.filter((row) => !row.passed).map(({ id, error }) => ({ id, error })), []);
    for (const row of report.results.filter(({ id }) => id.endsWith('tools.stream'))) {
      assert.deepEqual(row.result.filter(({ type }) => type.startsWith('tool.')).map(({ type }) => type), ['tool.started']);
    }
    // The same wall delay really does exhaust an ordinary call's entry-time budget.
    const realClock = await consume('python', { ...streamingCommand, manualClock: false });
    assert.equal(realClock.toolExecutions, 0);
    assert.equal(realClock.result.at(-1).type, 'run.failed');
    assert.deepEqual([realClock.result.at(-1).error.kind, realClock.result.at(-1).error.subkind], ['Network', 'Timeout']);
  } finally { closeConsumers(); }
});
