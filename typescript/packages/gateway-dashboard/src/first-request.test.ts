import assert from 'node:assert/strict';
import { test } from 'vitest';
import { parseCallList } from './client.js';
import { FIRST_REQUEST_SETTLE_MS, firstRequestStatus, isCancelled, needsServedRead, readFailureEnds, requestReason, settledFailures, type SeenFailures } from './first-request.js';
import type { CallSummary } from './observability-dto.js';

const NOW = Date.parse('2026-10-22T12:00:00.000Z');

// One call per argument, newest first, as the call list answers.
function calls(...rows: Record<string, unknown>[]): CallSummary[] {
  const data = rows.map((row, i) => ({ id: `span-${i}`, trajectoryId: `trace-${i}`, kind: 'provider_call', status: 'ok', keyId: 'key-1', startedAt: new Date(NOW - i * 1000).toISOString(), ...row }));
  return [...parseCallList({ data }).data];
}
// The status where every failure read may show.
const shown = (rows: CallSummary[], served?: CallSummary) => firstRequestStatus(rows, served, rows.filter((call) => call.status === 'error'));
const refusal = (httpStatus: number, code: string) => ({ kind: 'gateway_request_outcome', status: 'error', error: { httpStatus, code, type: 'compiled_gateway', retryable: false } });
const providerError = (httpStatus: number | null, type: string | null) => ({ status: 'error', provider: 'anthropic', error: { httpStatus, code: null, type, retryable: null } });
const cancel = providerError(null, 'Abort');

test('no calls is waiting, and any served call is served, however many failed after it', () => {
  assert.deepEqual(shown([]), { kind: 'waiting' });
  const recent = calls(refusal(400, 'invalid_request'), {}, refusal(404, 'not_found'));
  const served = shown(recent);
  assert.equal(served.kind, 'served');
  assert.equal(served.kind === 'served' && served.call.id, 'span-1');
  // A served call older than the newest calls, read on its own.
  const [older] = calls({ id: 'span-old' });
  const failed = calls(refusal(400, 'invalid_request'), refusal(400, 'invalid_request'));
  assert.equal(needsServedRead(failed), true);
  const status = shown(failed, older);
  assert.equal(status.kind === 'served' && status.call.id, 'span-old');
  // Nothing more to read when there are no calls, or a served one is among them.
  assert.equal(needsServedRead([]), false);
  assert.equal(needsServedRead(recent), false);
});

test('a refusal says why and what to do; a provider failure reads its status', () => {
  const refused = shown(calls(refusal(404, 'not_found')));
  assert.equal(refused.kind, 'refused');
  assert.ok(refused.kind === 'refused');
  assert.equal(refused.reason, '404 not_found');
  assert.match(refused.guide!.text, /no route or resource at this path/);
  assert.deepEqual(refused.guide!.fixes, ['models', 'providers']);
  // Home has user management on: a 401 names the API keys, not the master key's /v1.
  const rejected = shown(calls(refusal(401, 'authentication_failed')));
  assert.ok(rejected.kind === 'refused');
  assert.match(rejected.guide!.text, /the master key and admin keys do not work there/);
  // A code the store does not hold has no words, and says so with a null guide.
  const unknown = shown(calls(refusal(409, 'edit_conflict')));
  assert.ok(unknown.kind === 'refused');
  assert.equal(unknown.guide, null);
  const limited = shown(calls(providerError(429, 'rate_limit_error')));
  assert.ok(limited.kind === 'failed');
  assert.equal(limited.reason, '429');
  assert.match(limited.guide!.text, /provider's own limit/);
  // A provider 400 says nothing by its status alone.
  const invalid = shown(calls(providerError(400, 'invalid_request_error')));
  assert.ok(invalid.kind === 'failed');
  assert.equal(invalid.guide, null);
  // No status came back: the error's type stands in.
  const timeout = shown(calls(providerError(null, 'Timeout')));
  assert.ok(timeout.kind === 'failed');
  assert.equal(timeout.reason, 'Timeout');
  assert.equal(requestReason(calls(providerError(null, null))[0]!), null);
});

test('a cancelled stream is no failure: the call before it is shown, or it alone', () => {
  const [cancelled] = calls(cancel);
  assert.equal(isCancelled(cancelled!), true);
  assert.equal(isCancelled(calls(providerError(null, 'Timeout'))[0]!), false);
  // A refusal never is, whatever its type.
  assert.equal(isCancelled(calls({ ...refusal(400, 'invalid_request'), error: { httpStatus: null, code: null, type: 'Abort' } })[0]!), false);
  const behind = shown(calls(cancel, refusal(404, 'not_found')));
  assert.equal(behind.kind === 'refused' && behind.reason, '404 not_found');
  assert.equal(shown(calls(cancel, cancel)).kind, 'cancelled');
});



const failure = (id: string, startedAt: number, row: Record<string, unknown>) => calls({ ...row, id, startedAt: new Date(startedAt).toISOString() })[0]!;
const ids = (rows: readonly CallSummary[]) => rows.map((call) => call.id);

test('failures already recorded when the page opened show at once; ones first seen later each wait', () => {
  const old = failure('old', NOW - 60_000, refusal(404, 'not_found'));
  // The first read of a key made before the page opened.
  const first = settledFailures(new Map(), [old], NOW, true);
  assert.deepEqual(ids(first.failures), ['old']);
  // A failure first seen on a later read waits, however old the read says it is, and served calls are not kept.
  const later = failure('later', NOW - 30_000, refusal(400, 'invalid_request'));
  const next = settledFailures(first.seen, [later, old, ...calls({ id: 'ok' })], NOW, false);
  assert.deepEqual(ids(next.failures), ['old']);
  assert.deepEqual([...next.seen.keys()].sort(), ['later', 'old']);
  assert.deepEqual(ids(settledFailures(next.seen, [later], NOW + FIRST_REQUEST_SETTLE_MS - 1, false).failures), ['old']);
  assert.deepEqual(ids(settledFailures(next.seen, [later], NOW + FIRST_REQUEST_SETTLE_MS, false).failures), ['later', 'old']);
  // A key made on this page has no history: what its first read finds came while its dialog was open.
  assert.deepEqual(settledFailures(new Map(), [old], NOW, false).failures, []);
});

test('a failure recorded moments before the page opened waits out the rest of its time', () => {
  // A long request, started a while ago, that ended just before the page opened: its end is when it was recorded.
  const recent = failure('recent', NOW - 90_000, { ...refusal(404, 'not_found'), endedAt: new Date(NOW - 1_000).toISOString() });
  const first = settledFailures(new Map(), [recent], NOW, true);
  assert.deepEqual(first.failures, []);
  assert.deepEqual(ids(settledFailures(first.seen, [recent], NOW + FIRST_REQUEST_SETTLE_MS - 1_001, false).failures), []);
  assert.deepEqual(ids(settledFailures(first.seen, [recent], NOW + FIRST_REQUEST_SETTLE_MS - 1_000, false).failures), ['recent']);
  // A gateway clock ahead of the page's waits the whole time, and a time that cannot be read is long ago.
  const ahead = failure('ahead', NOW + 60_000, refusal(404, 'not_found'));
  const early = settledFailures(new Map(), [ahead], NOW, true);
  assert.deepEqual(early.failures, []);
  assert.deepEqual(settledFailures(early.seen, [ahead], NOW + FIRST_REQUEST_SETTLE_MS - 1, false).failures, []);
  assert.deepEqual(ids(settledFailures(early.seen, [ahead], NOW + FIRST_REQUEST_SETTLE_MS, false).failures), ['ahead']);
  const [unknown] = calls({ ...refusal(404, 'not_found'), id: 'unknown', startedAt: 'not a time' });
  assert.deepEqual(ids(settledFailures(new Map(), [unknown!], NOW, true).failures), ['unknown']);
});



test('a refusal after a cancelled stream still waits its own time, so a background refusal does not flash', () => {
  // A stream cancelled while the page watched, shown as such once its wait is over.
  const cancelled = failure('cancelled', NOW, cancel);
  let seen: SeenFailures = settledFailures(new Map(), [cancelled], NOW, false).seen;
  let read = settledFailures(seen, [cancelled], NOW + FIRST_REQUEST_SETTLE_MS, false);
  assert.equal(firstRequestStatus([cancelled], undefined, read.failures).kind, 'cancelled');
  // A minute later the next try's background request is refused before its main request is served.
  const refused = failure('refused', NOW + 60_000, refusal(404, 'not_found'));
  seen = read.seen;
  read = settledFailures(seen, [refused, cancelled], NOW + 61_000, false);
  assert.equal(firstRequestStatus([refused, cancelled], undefined, read.failures).kind, 'cancelled');
  read = settledFailures(read.seen, [refused, cancelled], NOW + 61_000 + FIRST_REQUEST_SETTLE_MS, false);
  assert.equal(firstRequestStatus([refused, cancelled], undefined, read.failures).kind, 'refused');
  // The same after a reload whose first read held only a cancelled stream, from long before.
  const earlier = failure('earlier', NOW - 60_000, cancel);
  const reloaded = settledFailures(new Map(), [earlier], NOW, true);
  assert.equal(firstRequestStatus([earlier], undefined, reloaded.failures).kind, 'cancelled');
  const after = settledFailures(reloaded.seen, [refused, earlier], NOW + 5_000, false);
  assert.equal(firstRequestStatus([refused, earlier], undefined, after.failures).kind, 'cancelled');
});


test('a refused read ends the step, and so does any failure before the checklist is on screen', () => {
  for (const shown of [false, true]) {
    for (const landed of [false, true]) {
      assert.equal(readFailureEnds(403, landed, shown), true);
      assert.equal(readFailureEnds(404, landed, shown), true);
    }
  }
  // After a reload: the checklist has not appeared, and does not appear with nothing to say.
  assert.equal(readFailureEnds(502, false, false), true);
  assert.equal(readFailureEnds(null, false, false), true);
  // A passing failure once a read landed, or under a checklist already shown, waits for the next check.
  assert.equal(readFailureEnds(502, true, false), false);
  assert.equal(readFailureEnds(null, false, true), false);
  assert.equal(readFailureEnds(429, false, true), false);
});
