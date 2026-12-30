import assert from 'node:assert/strict';
import { onTestFinished, test, vi } from 'vitest';
import { isProviderOutage, liveOutcome, runLiveCell } from './live-cell.mjs';
import { OUTAGE_RETRY, runPasses } from './live-passes.mjs';
import { nativeFixture } from './fixtures.mjs';

const cell = { providerId: 'test', upstreamModelId: 'fixture', deploymentId: 'fixture-deployment',
  dialect: 'openai.chat-completions', providerApiOrigin: 'https://fixture.invalid', credential: 'TEST_KEY' };

function run(surface, scenarios, operation = 'create', damage = () => {}) {
  const job = { cell, surface, operation, id: surface + '/' + operation + '/example' };
  let now = 0;
  let calls = 0;
  const answer = async ({ input, onTransport }) => {
    const start = now;
    const tick = (at, phase) => { now = start + at; onTransport(phase, 0); };
    const scenario = scenarios[calls++];
    const body = { ...input, model: cell.upstreamModelId, stream: operation === 'stream' };
    damage(body);
    const request = { url: cell.providerApiOrigin + '/v1/chat/completions', body };
    const requests = scenario === 'before' ? [] : [request];
    if (scenario !== 'before' && scenario !== 'unknown') tick(2, 'dispatch');
    if (scenario === 'limited') return { ok: false, requests: [{ ...request, status: 429 }], error: { kind: 'Provider' } };
    if (scenario === 'refused') return { ok: false, requests: [{ ...request, status: 500 }], error: { kind: 'Provider' } };
    if (scenario === 'misrouted') request.body.model = 'other';
    if (!['before', 'unknown', 'connecting'].includes(scenario)) {
      tick(10, 'response');
      request.status = 200;
      tick(scenario === 'recent' ? 999 : 11, 'progress');
      tick(scenario === 'recent' ? 999 : 12, 'waiting');
      if (scenario === 'pass' || scenario === 'processed') {
        tick(25, 'complete');
        const result = nativeFixture(cell, false).json;
        request.nativeResponse = { complete: true, text: JSON.stringify(result) };
        if (scenario === 'pass') return { ok: true, result, requests, servedDeployment: cell.deploymentId };
      } else if (scenario !== 'no-interruption') tick(scenario === 'cleanup' ? 21 : 1000, 'interrupted');
    }
    now = start + 1000;
    if (surface === 'gateway') throw Object.assign(new Error('private timeout'), { liveTimeout: true, requests });
    return { ok: false, requests, error: { kind: 'Network', subkind: 'Timeout', message: 'private timeout' } };
  };
  return runPasses([job], {
    concurrency: 1, perProvider: 1,
    run: (due, { retry, signal }) => runLiveCell(due, {
      credentials: { TEST_KEY: 'fixture-key' }, timeoutMs: 1000, maxOutputTokens: 64, now: () => now,
      retryDelayMs: 0, ...(retry && { retries: 0 }), signal, consume: (_, command) => answer(command), consumeGateway: answer,
    }),
  }).get(job.id);
}

test('lost stream controls cannot earn a provider warning or retry after a deadline or rate limit', async () => {
  for (const surface of ['typescript', 'python', 'rust', 'gateway']) {
    for (const scenario of ['connecting', 'stall', 'limited']) {
      for (const [operation, damage] of [
        ['create', (body) => { body.stream = true; }],
        ['stream', (body) => { delete body.stream; }],
        ['stream', (body) => { delete body.stream_options.include_usage; }],
      ]) {
        const record = await run(surface, [scenario, 'pass'], operation, damage);
        assert.equal(record.disposition, 'qualification-failure');
        assert.match(record.error.message, /stream/u);
        assert.equal(record.attempts.length, 1);
        assert.equal(isProviderOutage(record.attempts[0]), false);
      }
    }
  }
});

test('ambiguous timeouts, local work and invalid requests never earn a provider warning or a blind retry', async () => {
  for (const surface of ['typescript', 'python', 'rust', 'gateway']) {
    for (const [scenario, phase] of [['before', 'before-dispatch'], ['connecting', 'awaiting-headers'], ['unknown', 'unknown'],
      ['processed', 'after-receipt'], ['recent', 'awaiting-body'], ['cleanup', 'after-interruption'], ['no-interruption', 'awaiting-body']]) {
      const record = await run(surface, [scenario, 'pass']);
      assert.equal(record.disposition, 'timeout');
      assert.equal(record.attempts.length, 1);
      assert.equal(isProviderOutage(record.attempts[0]), false);
      const report = liveOutcome(record);
      assert.equal(report.liveTransport[0].phase, phase);
      assert.ok(report.liveReason.includes(phase));
      assert.doesNotMatch(JSON.stringify(report), /private|fixture-key|https:/u);
    }
    assert.equal((await run(surface, ['misrouted', 'pass'])).disposition, 'qualification-failure');
  }
});

test('a validated stalled read can retry once and its timing survives success, failure and the outage pass', async () => {
  for (const surface of ['typescript', 'python', 'rust', 'gateway']) {
    const stalled = liveOutcome(await run(surface, ['stall', 'stall', 'pass']));
    assert.equal(stalled.liveOutcome, 'provider-unavailable');
    assert.equal(stalled.liveIntegration, undefined);
    assert.match(stalled.liveReason, /dispatch 2 ms, headers 10 ms, last data 11 ms, read interrupted 1000 ms, incomplete/u);
    assert.deepEqual(stalled.liveTransport.map((row) => row.attempt), [1, 2]);
    const recovered = liveOutcome(await run(surface, ['stall', 'pass']));
    assert.equal(recovered.liveIntegration, 'passed');
    assert.deepEqual(recovered.liveTransport.map((row) => row.complete), [false, true]);
    assert.equal(recovered.liveTransport[0].upstreamStall, true);
    const local = liveOutcome(await run(surface, ['stall', 'processed', 'pass']));
    assert.equal(local.liveOutcome, 'timeout');
    assert.deepEqual(local.liveTransport.map((row) => row.phase), ['awaiting-body', 'after-receipt']);
    const failed = liveOutcome(await run(surface, ['refused', 'refused', 'stall']));
    assert.equal(failed.liveOutcome, 'provider-rejection');
    assert.equal(failed.liveTransport[2].upstreamStall, true);
  }
});

test('closing the outage pass keeps a cancelled retry’s last progress even without a result', async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const job = { cell, surface: 'rust', operation: 'create', id: 'rust/create/example' };
  const pending = runPasses([job], {
    concurrency: 1, perProvider: 1, limits: { ...OUTAGE_RETRY, finishWithinMs: 100 },
    run: (due, options) => runLiveCell(due, {
      ...options, credentials: { TEST_KEY: 'fixture-key' }, timeoutMs: 1000, maxOutputTokens: 64, retries: 0,
      consume: async (_, command) => {
        command.onTransport('dispatch', 0);
        if (!options.retry) return { ok: false, error: { kind: 'Provider' }, requests: [
          { url: cell.providerApiOrigin + '/v1/chat/completions', body: { ...command.input, model: cell.upstreamModelId }, status: 500 },
        ] };
        command.onTransport('response', 0);
        command.onTransport('progress', 0);
        return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
      },
    }),
  }).get(job.id);
  await vi.advanceTimersByTimeAsync(100);
  const result = liveOutcome(await pending);
  assert.equal(result.liveOutcome, 'provider-rejection');
  assert.equal(result.liveTransport[1].phase, 'cancelled');
  assert.equal(result.liveTransport[1].attempt, 2);
  assert.equal(result.liveTransport[1].lastProgressMs, 0);
});
