import assert from 'node:assert/strict';
import { test } from 'vitest';

import { createSessionGuard, type SessionGuard } from './session-guard.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function authenticate(guard: SessionGuard, key = 'master-key') {
  const attempt = guard.beginValidation(key);
  assert.equal(guard.completeValidation(attempt, 200), 'accepted');
  return guard.current();
}

test('synchronous replacement makes held validation completions obsolete, including the same key', async () => {
  const guard = createSessionGuard();
  const first = guard.beginValidation('same-key');
  const firstStatus = deferred<number>();
  const firstCompletion = firstStatus.promise.then((status) =>
    guard.completeValidation(first, status),
  );

  const second = guard.beginValidation('same-key');
  assert.equal(first.controller.signal.aborted, true);
  firstStatus.resolve(200);
  assert.equal(await firstCompletion, 'obsolete');
  assert.equal(guard.completeValidation(second, 200), 'accepted');
  assert.equal(guard.current().key, 'same-key');
});

test('initial validation rejects a candidate while network failures retain it for retry', () => {
  const guard = createSessionGuard();
  const initial = guard.current();
  const rejected = guard.beginValidation('old-key');
  assert.equal(guard.completeValidation(rejected, 401), 'rejected');
  assert.equal(guard.current(), initial);
  assert.equal(guard.current().key, '');

  const retry = guard.beginValidation('retry-key');
  assert.equal(guard.completeValidation(retry, 503), 'connection');
  assert.equal(guard.current(), initial);
  const network = guard.beginValidation('network-key');
  assert.equal(guard.completeValidation(network), 'connection');
  assert.equal(guard.current(), initial);
});

test('failed, cancelled, and replaced re-entry validation leave the active session alive', async () => {
  const guard = createSessionGuard();
  const active = authenticate(guard);
  const rejected = guard.beginValidation('wrong-key');
  assert.equal(guard.completeValidation(rejected, 401), 'rejected');
  assert.equal(guard.current(), active);
  assert.equal(active.controller.signal.aborted, false);

  const retry = guard.beginValidation('retry-key');
  assert.equal(guard.completeValidation(retry, 503), 'connection');
  assert.equal(guard.current(), active);

  const cancelled = guard.beginValidation('cancelled-key');
  guard.cancelValidation();
  assert.equal(cancelled.controller.signal.aborted, true);
  assert.equal(guard.completeValidation(cancelled, 200), 'obsolete');
  assert.equal(guard.current(), active);

  const oldBody = deferred<void>();
  const oldCompletion = oldBody.promise.then(() => guard.completeBody(active));
  const replacement = guard.beginValidation('master-key');
  assert.equal(guard.completeValidation(replacement, 200), 'accepted');
  assert.notEqual(guard.current(), active);
  assert.equal(active.controller.signal.aborted, true);
  oldBody.resolve();
  assert.equal(await oldCompletion, false);
});

test('any current-session 401 reports master-key rejection without clearing the session', () => {
  const guard = createSessionGuard();
  const session = authenticate(guard);
  assert.equal(guard.completeResponse(session, 401), 'rejected');
  assert.equal(guard.current(), session);
  assert.equal(session.controller.signal.aborted, false);
  assert.equal(
    guard.completeResponse(session, 401),
    'rejected',
  );

  const replacement = authenticate(guard, 'new-key');
  assert.equal(
    guard.completeResponse(session, 401),
    'obsolete',
  );
  assert.equal(guard.current(), replacement);
});

test('session and caller aborts remain authoritative through a response body', async () => {
  const guard = createSessionGuard();
  const session = authenticate(guard);
  const caller = new AbortController();
  const requestSignal = guard.signalFor(session, caller.signal);
  assert.equal(guard.completeResponse(session, 200, requestSignal), 'continue');

  const body = deferred<void>();
  const completion = body.promise.then(() =>
    guard.completeBody(session, caller.signal),
  );
  caller.abort();
  assert.equal(requestSignal.aborted, true);
  assert.equal(
    guard.completeResponse(session, 401, requestSignal),
    'obsolete',
  );
  body.resolve();
  assert.equal(await completion, false);
});

test('clear aborts active and pending work, making late bodies and validation inert', async () => {
  const guard = createSessionGuard();
  const session = authenticate(guard);
  const signal = guard.signalFor(session);
  const pending = guard.beginValidation('new-key');
  const body = deferred<void>();
  const completion = body.promise.then(() => guard.completeBody(session));

  guard.clear();
  assert.equal(signal.aborted, true);
  assert.equal(pending.controller.signal.aborted, true);
  assert.equal(guard.current().key, '');
  assert.equal(
    guard.completeResponse(session, 401, signal),
    'obsolete',
  );
  assert.equal(guard.completeValidation(pending, 200), 'obsolete');
  body.resolve();
  assert.equal(await completion, false);
});

test('adopt makes a cookie session live at once, ending the previous session and any validation', () => {
  const guard = createSessionGuard();
  const session = authenticate(guard);
  const signal = guard.signalFor(session);
  const pending = guard.beginValidation('late-key');

  const adopted = guard.adopt('cookie');
  assert.equal(signal.aborted, true);
  assert.equal(pending.controller.signal.aborted, true);
  assert.equal(guard.completeValidation(pending, 200), 'obsolete');
  assert.equal(guard.current(), adopted);
  assert.equal(adopted.key, 'cookie');
  assert.equal(guard.isCurrent(adopted), true);
  assert.equal(guard.completeResponse(adopted, 401, guard.signalFor(adopted)), 'rejected');
});
