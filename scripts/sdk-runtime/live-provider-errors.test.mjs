import assert from 'node:assert/strict';
import { test } from 'vitest';
import { liveOutcome, PROMPT, runLiveCell } from './live-cell.mjs';
import { providerSignal } from './live-provider-errors.mjs';

const model = 'fixture-model';
const credits = 'You have run out of credits. Add more at https://cloud.sambanova.ai/plans/billing to continue.';
const restriction = "We've detected unusual activity on your account. Access has been temporarily restricted. Please contact support if you need assistance. (request id: private)";
const capture = (status, message) => ({ status, complete: true, text: JSON.stringify({ error: { message } }) });

test('only complete, provider-specific error evidence can identify an account issue, overload or a retired model', () => {
  for (const [provider, status, message, disposition] of [
    ['sambanova', 402, credits, 'provider-unavailable'],
    ['agnes-ng', 403, restriction, 'provider-unavailable'],
    ['nebius', 529, 'System is overloaded', 'capacity'],
    ['openai', 404, 'The model `fixture-model` has been deprecated, learn more here: https://platform.openai.com/docs/deprecations', 'provider-unavailable'],
    ['google', 404, 'This model models/fixture-model is no longer available to new users. Please update your code.', 'provider-unavailable'],
  ]) {
    const nativeResponse = capture(status, message);
    const request = { status, nativeResponse };
    assert.equal(providerSignal(provider, request, true, model)?.disposition, disposition, provider);
    assert.equal(providerSignal('other', request, true, model), undefined);
    assert.equal(providerSignal(provider, { status: 400, nativeResponse: capture(400, message) }, true, model), undefined);
    assert.equal(providerSignal(provider, { status, nativeResponse: { ...nativeResponse, complete: false } }, true, model), undefined);
    assert.equal(providerSignal(provider, { status, nativeResponse: capture(status, 'Invalid request') }, true, model), undefined);
    if (status === 404) assert.equal(providerSignal(provider, request, true, 'different-model'), undefined);
  }
});

// Simulate a gateway that redacts a provider error, or answers from the next host.
function run(providerId, status, message, { next, error, url = 'https://fixture.invalid/v1/chat/completions' } = {}) {
  const cell = { providerId, upstreamModelId: model, dialect: 'openai.chat-completions', providerApiOrigin: 'https://fixture.invalid',
    credential: 'FIXTURE_KEY', ...(next ? { order: {} } : {}) };
  const requests = [{ url, status, body: { model, messages: [{ role: 'user', content: PROMPT }] }, nativeResponse: capture(status, message) }];
  if (next) requests.push(next);
  return runLiveCell({ id: 'gateway/create/fixture', surface: 'gateway', operation: 'create', cell }, {
    credentials: { FIXTURE_KEY: 'fixture-key' }, retryDelayMs: 0, timeoutMs: 60_000, maxOutputTokens: 64,
    consumeGateway: async () => ({ ok: Boolean(next), requests, error: { message: 'request refused', providerError: { kind: 'Provider', ...error } } }),
  });
}

test('the explicit account restriction can warn through a redacted 403 without excusing a bad credential or dispatch', async () => {
  const error = { subkind: 'PermissionDenied', isCredentialFault: true };
  const restricted = await run('agnes-ng', 403, restriction, { error });
  assert.equal(restricted.disposition, 'provider-unavailable');
  assert.equal(liveOutcome(restricted).liveReason, 'provider-unavailable: 403 Agnes reported a temporary account restriction');
  assert.equal((await run('agnes-ng', 403, 'Invalid API key', { error })).disposition, 'provider-rejection');
  assert.equal((await run('agnes-ng', 403, restriction, { error: { kind: 'Network' } })).disposition, 'provider-rejection');
  assert.equal((await run('agnes-ng', 403, restriction, { error, url: 'https://wrong.invalid/' })).disposition, 'qualification-failure');
});

test('an ordered call warns for the first account out of credits even if the next provider answers', async () => {
  const error = { isCredentialFault: true };
  assert.equal((await run('sambanova', 402, credits, { error })).disposition, 'provider-unavailable');
  assert.equal((await run('sambanova', 402, 'Payment required', { error })).disposition, 'provider-rejection');
  const next = { url: 'https://next.invalid/v1/chat/completions', status: 200 };
  assert.equal((await run('sambanova', 402, credits, { next })).disposition, 'provider-unavailable');
  const later = { ...next, status: 402, nativeResponse: capture(402, credits) };
  assert.equal((await run('sambanova', 402, 'Payment required', { next: later })).disposition, 'provider-rejection');
});

test('Nebius overload receives capacity retries while ambiguous refusals remain failures', async () => {
  const overload = await run('nebius', 529, 'System is overloaded');
  assert.deepEqual([overload.disposition, overload.attempts.length], ['capacity', 4]);
  const ambiguous = await run('nebius', 529, 'Server error');
  assert.deepEqual([ambiguous.disposition, ambiguous.attempts.length], ['provider-rejection', 2]);
});
