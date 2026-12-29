import assert from 'node:assert/strict';
import { onTestFinished, test, vi } from 'vitest';
import { isProviderOutage } from './live-cell.mjs';
import { OUTAGE_RETRY, runPasses } from './live-passes.mjs';

const request = (status) => ({ url: 'https://provider.invalid/v1/chat/completions', ...(status === undefined ? {} : { status }) });
const record = (attempt) => ({ disposition: attempt.disposition, ...(attempt.error === undefined ? {} : { error: attempt.error }), attempts: [attempt] });
const passed = () => record({ disposition: 'passed', requests: [request(200)] });
const refused = (status) => record({ disposition: 'provider-rejection', requests: [request(status)], error: { kind: 'Provider', message: `answered ${status}` } });
const timedOut = () => record({ disposition: 'timeout', awaitingProvider: true, timedOutAfterMs: 180_000, error: { message: 'no answer within 180000 ms' } });

const cellOf = (id) => ({ id, cell: { providerId: 'fake' } });

/** A run on a fake provider: each cell's records in turn, the last one repeating, and the calls it made in order. */
function fakeRun(cells, { concurrency = 2, perProvider = concurrency, limits } = {}) {
  const calls = [];
  const run = async ({ id }, { retry }) => {
    calls.push(`${id}${retry ? ' again' : ''}`);
    const answers = cells[id];
    return (answers.length > 1 ? answers.shift() : answers[0])();
  };
  const outcomes = runPasses(Object.keys(cells).map(cellOf), { run, concurrency, perProvider, ...(limits === undefined ? {} : { limits: { ...OUTAGE_RETRY, ...limits } }) });
  return { calls, outcomes, all: async () => Object.fromEntries(await Promise.all([...outcomes].map(async ([id, outcome]) => [id, await outcome]))) };
}
const cellsNamed = (prefix, count, ...answers) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`${prefix}${index}`, [...answers]]));

test('the retry pass calls only the cells a provider outage failed, once each, after every cell has run', async () => {
  const wrongAnswer = () => record({ disposition: 'stale-fact', requests: [request(200)], error: { kind: 'StaleFact', message: 'review the fact' } });
  const { calls, all } = fakeRun({
    slow: [timedOut, passed], down: [() => refused(500), passed], limited: [() => refused(429), passed],
    fact: [wrongAnswer, passed], key: [() => refused(401), passed], capacity: [() => ({ ...refused(429), disposition: 'capacity' }), passed],
    ...cellsNamed('fine', 9, passed),
  });
  const outcomes = await all();
  const firstPass = ['slow', 'down', 'limited', 'fact', 'key', 'capacity', ...Array.from({ length: 9 }, (_, index) => `fine${index}`)];
  assert.deepEqual(calls.slice(0, firstPass.length), firstPass, 'the first pass keeps the given order');
  assert.deepEqual(calls.slice(firstPass.length).sort(), ['down again', 'limited again', 'slow again']);
  for (const id of ['slow', 'down', 'limited']) {
    assert.deepEqual([outcomes[id].disposition, outcomes[id].attempts.length], ['passed', 2], id);
  }
  assert.match(outcomes.slow.outage, /^timeout: the call did not finish within 180 s/u, 'a pass on the retry says what failed first');
  assert.match(outcomes.down.outage, /^provider-rejection: 500 answered 500/u);
  assert.equal(outcomes.fine0.outage, undefined);
  assert.deepEqual([outcomes.fact, outcomes.key, outcomes.capacity].map(({ disposition, retryNote }) => [disposition, retryNote]),
    [['stale-fact', undefined], ['provider-rejection', undefined], ['capacity', undefined]]);
});

test('a cell with a reply that disagreed with its reviewed fact is never retried, even when an outage ended it', async () => {
  const disagreed = { disposition: 'stale-fact', fact: 'disagrees', requests: [request(200)], error: { kind: 'StaleFact', message: 'review the fact' } };
  const [down] = refused(500).attempts;
  const { calls, all } = fakeRun({
    stale: [() => ({ disposition: 'stale-fact', error: disagreed.error, attempts: [disagreed, disagreed, down] }), passed],
    unconfirmed: [() => ({ disposition: 'provider-rejection', error: down.error, attempts: [disagreed, down, down] }), passed],
    ...cellsNamed('fine', 9, passed),
  });
  const outcomes = await all();
  assert.equal(calls.length, 11, 'a retry that agreed would hide the reply that did not');
  assert.deepEqual([outcomes.stale, outcomes.unconfirmed].map(({ disposition, retryNote }) => [disposition, retryNote]), [['stale-fact', undefined], ['provider-rejection', undefined]]);
});

test('a cell whose retry does not pass keeps its failure, whatever the retry met', async () => {
  const defect = () => record({ disposition: 'qualification-failure', requests: [request(200)], error: { kind: 'AssertionError', message: 'the caller must receive the provider’s text' } });
  const busy = () => ({ ...refused(429), disposition: 'capacity' });
  const { calls, all } = fakeRun({ again: [timedOut], defect: [timedOut, defect], busy: [timedOut, busy], ...cellsNamed('fine', 9, passed) });
  const outcomes = await all();
  assert.equal(calls.filter((call) => call.endsWith(' again')).length, 3, 'one retry each');
  for (const [id, why] of [['again', /timeout: the call did not finish/u], ['defect', /qualification-failure: 200 the caller must receive/u], ['busy', /capacity: 429/u]]) {
    assert.equal(outcomes[id].disposition, 'timeout', `${id}: a warning on the retry does not turn a failure into one`);
    assert.match(outcomes[id].retryNote, /^retried at the end of the run: /u);
    assert.match(outcomes[id].retryNote, why);
    assert.equal(outcomes[id].outage, undefined);
  }
});

test('more outages than the run may retry are not retried at all', async () => {
  const count = async (outages, others, limits) => {
    const { calls, all } = fakeRun({ ...cellsNamed('down', outages, timedOut, passed), ...cellsNamed('fine', others, passed) }, { limits });
    const outcomes = Object.values(await all());
    return { retried: calls.length - outages - others, notes: new Set(outcomes.flatMap(({ retryNote }) => retryNote ?? [])), passed: outcomes.filter(({ disposition }) => disposition === 'passed').length };
  };
  assert.deepEqual(await count(5, 15), { retried: 5, notes: new Set(), passed: 20 }, 'a quarter of the run');
  assert.deepEqual(await count(6, 15), { retried: 6, notes: new Set(), passed: 21 }, 'a quarter, rounded up');
  assert.deepEqual(await count(6, 14), { retried: 0, notes: new Set(['not retried at the end of the run: provider outages failed 6 tests, more than the 5 this run may retry']), passed: 14 });
  assert.deepEqual(await count(3, 97, { maxCells: 3 }), { retried: 3, notes: new Set(), passed: 100 });
  assert.deepEqual(await count(4, 96, { maxCells: 3 }), { retried: 0, notes: new Set(['not retried at the end of the run: provider outages failed 4 tests, more than the 3 this run may retry']), passed: 96 });
  assert.deepEqual(await count(1, 0), { retried: 1, notes: new Set(), passed: 1 }, 'a run of one cell may retry it');
});

test('the retry pass neither starts late nor runs past its window, and a cell it leaves out fails', async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const lasting = (ms, result) => () => new Promise((resolve) => { setTimeout(() => resolve(result()), ms); });
  const limits = { startWithinMs: 1_000, finishWithinMs: 100 };

  const late = fakeRun({ down: [timedOut, passed], long: [lasting(1_001, passed)] }, { limits });
  const lateOutcomes = late.all();
  await vi.advanceTimersByTimeAsync(1_000);
  assert.match((await late.outcomes.get('down')).retryNote, /^not retried at the end of the run: the run had no time left/u, 'it does not wait for the cell still running');
  await vi.advanceTimersByTimeAsync(1);
  assert.equal((await lateOutcomes).long.disposition, 'passed');
  assert.deepEqual(late.calls, ['down', 'long']);

  // One call at a time to the provider: the first retry fits, the second is cut off and the third never starts.
  const window = fakeRun({ a: [timedOut, lasting(60, passed)], b: [timedOut, lasting(60, passed)], c: [timedOut, lasting(60, passed)], ...cellsNamed('fine', 9, passed) }, { limits, concurrency: 8, perProvider: 1 });
  const outcomes = window.all();
  await vi.advanceTimersByTimeAsync(100);
  const { a, b, c } = await outcomes;
  assert.equal(a.disposition, 'passed');
  for (const cut of [b, c]) {
    assert.deepEqual([cut.disposition, cut.retryNote], ['timeout', 'the retry pass at the end of the run closed before this test finished']);
  }
  await vi.advanceTimersByTimeAsync(1_000);
  assert.deepEqual(window.calls.slice(12), ['a again', 'b again'], 'nothing starts after the window');
});

test('closing the retry pass stops the retry in flight and every call it had left', async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const calls = [];
  const signals = [];
  // An agentic cell: three calls, one after another, 60 ms each.
  const run = async ({ id }, { retry, signal }) => {
    signals.push([id, retry, signal !== undefined]);
    if (id.startsWith('fine')) return passed();
    if (!retry) return timedOut();
    for (const turn of [1, 2, 3]) {
      signal.throwIfAborted();
      calls.push(`${id} ${turn}`);
      await new Promise((resolve, reject) => {
        const cancel = () => { clearTimeout(timer); calls.push(`${id} ${turn} cancelled`); reject(signal.reason); };
        const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve(); }, 60);
        signal.addEventListener('abort', cancel, { once: true });
      });
    }
    return passed();
  };
  const jobs = ['agent', 'fine0', 'fine1', 'fine2', 'fine3'].map(cellOf);
  const outcomes = runPasses(jobs, { run, concurrency: 8, perProvider: 8, limits: { ...OUTAGE_RETRY, finishWithinMs: 100 } });
  await vi.advanceTimersByTimeAsync(99);
  assert.deepEqual(calls, ['agent 1', 'agent 2']);
  await vi.advanceTimersByTimeAsync(1);
  const { disposition, retryNote } = await outcomes.get('agent');
  assert.deepEqual([disposition, retryNote], ['timeout', 'the retry pass at the end of the run closed before this test finished']);
  await vi.advanceTimersByTimeAsync(1_000);
  assert.deepEqual(calls, ['agent 1', 'agent 2', 'agent 2 cancelled']);
  assert.deepEqual(signals.filter(([, retry, signal]) => retry !== signal), [], 'only a retry can be stopped');
});

test('neither pass has more calls in flight than its limits, in all or to one provider', async () => {
  const most = { first: { all: 0, a: 0, b: 0 }, retry: { all: 0, a: 0, b: 0 } };
  const active = { all: 0, a: 0, b: 0 };
  const run = async ({ cell }, { retry }) => {
    for (const key of ['all', cell.providerId]) {
      active[key]++;
      const pass = most[retry ? 'retry' : 'first'];
      pass[key] = Math.max(pass[key], active[key]);
    }
    await new Promise((resolve) => { setImmediate(resolve); });
    for (const key of ['all', cell.providerId]) active[key]--;
    return retry ? passed() : timedOut();
  };
  const jobs = Array.from({ length: 12 }, (_, id) => ({ id, cell: { providerId: id % 2 === 0 ? 'a' : 'b' } }));
  const outcomes = runPasses(jobs, { run, concurrency: 3, perProvider: 2, limits: { ...OUTAGE_RETRY, maxShare: 1 } });
  for (const outcome of outcomes.values()) assert.equal((await outcome).disposition, 'passed');
  assert.deepEqual(most, { first: { all: 3, a: 2, b: 2 }, retry: { all: 3, a: 2, b: 2 } });
});

test('a cell whose provider changes while it waits is called on the new one, within that provider’s limit, on both passes', async () => {
  // The cutoff falls after the first call, and moves both waiting cells from one provider to the other.
  let host = 'old';
  const calls = [];
  const active = { old: 0, new: 0 };
  const run = async ({ id, cell }, { retry }) => {
    active[cell.providerId]++;
    calls.push([id, cell.providerId, retry, active[cell.providerId]]);
    await new Promise((resolve) => { setImmediate(resolve); });
    if (id === 'first') host = 'new';
    active[cell.providerId]--;
    return { ...(retry || id === 'steady' ? passed() : timedOut()), providerId: cell.providerId };
  };
  const jobs = ['first', 'moved', 'moved too'].map((id) => ({ id, cell: { providerId: 'old' } }));
  const outcomes = runPasses([...jobs, { id: 'steady', cell: { providerId: 'new', pinned: true } }], {
    run, dispatch: ({ cell }) => cell.pinned ? cell : { providerId: host }, concurrency: 8, perProvider: 1, limits: { ...OUTAGE_RETRY, maxShare: 1 },
  });
  for (const id of ['first', 'moved', 'moved too']) {
    const { disposition, providerId } = await outcomes.get(id);
    assert.deepEqual([disposition, providerId], ['passed', 'new'], `${id}: a retry is called on the provider of that moment`);
  }
  const hosts = (retry) => Object.fromEntries(calls.filter((call) => call[2] === retry).map(([id, provider]) => [id, provider]));
  assert.deepEqual(hosts(false), { first: 'old', steady: 'new', moved: 'new', 'moved too': 'new' });
  assert.deepEqual(hosts(true), { first: 'new', moved: 'new', 'moved too': 'new' });
  assert.equal(calls.length, 7, 'a cell that changes provider is still called once a pass');
  assert.ok(calls.every(([, , , running]) => running === 1), 'one call at a time to a provider');
});

test('a cell whose run throws rejects its own test and no other', async () => {
  const outcomes = runPasses([cellOf('broken'), cellOf('down')], { concurrency: 2, perProvider: 2, run: async ({ id }, { retry }) => {
    if (id === 'broken') throw new Error('the harness broke');
    return retry ? passed() : timedOut();
  } });
  await assert.rejects(outcomes.get('broken'), /the harness broke/u);
  assert.equal((await outcomes.get('down')).disposition, 'passed');
});

test('only a failure that is clearly the provider’s counts as an outage', () => {
  const failed = (disposition, extra = {}) => ({ disposition, requests: [request()], ...extra });
  const network = (subkind, extra = {}) => ({ error: { kind: 'Network', subkind, message: 'network request failed' }, ...extra });
  for (const status of [408, 425, 429, 500, 502, 503, 504, 529]) assert.equal(isProviderOutage(failed('provider-rejection', { requests: [request(status)] })), true, String(status));
  for (const status of [400, 401, 402, 403, 404, 422]) assert.equal(isProviderOutage(failed('provider-rejection', { requests: [request(status)] })), false, String(status));
  const waiting = { awaitingProvider: true };
  for (const [label, disposition, extra] of [
    ['no answer', 'timeout', {}],
    ['no answer, as an SDK reports it', 'timeout', network('Timeout')],
    ['a refused connection', 'network-unavailable', network('ConnectionRefused')],
    ['a connection dropped before an answer', 'sdk-failure', network('ConnectionReset')],
    ['a connection dropped while answering', 'response-protocol-failure', network('ConnectionReset', { requests: [request(200)] })],
    ['an answer that stopped arriving', 'timeout', network('Timeout', { requests: [request(200)] })],
  ]) {
    assert.equal(isProviderOutage(failed(disposition, { ...extra, ...waiting })), true, label);
    assert.equal(isProviderOutage(failed(disposition, extra)), false, `${label}, when no request was waiting for the provider`);
  }
  for (const disposition of ['passed', 'provider-unavailable', 'stale-fact', 'qualification-failure', 'harness-error']) {
    assert.equal(isProviderOutage(failed(disposition, { ...waiting, requests: [request(500)] })), false, disposition);
  }
  assert.equal(isProviderOutage(failed('sdk-failure', { ...waiting, error: { kind: 'CapabilityMismatch', message: 'refused' } })), false, 'a refusal by Tokedex');
  assert.equal(isProviderOutage(failed('response-protocol-failure', { ...waiting, requests: [request(200)], error: { kind: 'Provider', message: 'malformed JSON' } })), false, 'an answer Tokedex could not read');
});
