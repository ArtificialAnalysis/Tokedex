import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { onTestFinished, test } from 'vitest';
import { agenticCells, fixtureCredentials, orderedCells, orderedQualificationAuthority, pinnedQualificationAuthority, qualificationAuthority, singletonQualificationAuthority } from './authority.mjs';
import { agentFixtures, agentKeys, agentValues } from './live-agent.mjs';
import { retryAfterMs, retryInfoMs } from './consumer-runner.mjs';
import { nativeFixture } from './fixtures.mjs';
import { consumeGateway } from './gateway-consumer.mjs';
import {
  ANSWER, CAPACITY_WAITS_MS, SURFACES, assertPackagesUnchanged, cellId, describeOutcome, followUpAttempts, interleaveByProvider, isCapacity, isTransient, liveJobs, liveOutcome, missingCredentials, streams, nativeRequest, providerLimiter, replyOutcome, retriedMiss, retryDelay, retryHintMs, runLiveCell, selectJobs, slotPool,
} from './live-cell.mjs';
import { KNOWN_FAILURES, verdict } from './live-known-failures.mjs';
import { assertLiveDispatch, resolvedOrigin } from './live-support.mjs';
import { closeConsumers, consume } from './parity.mjs';

const typescriptRoot = fileURLToPath(new URL('../../typescript/', import.meta.url));
const { authority, cells } = await qualificationAuthority();
const byDialect = (dialect, predicate = () => true) => cells.find((cell) => cell.dialect === dialect && predicate(cell));
const credentials = fixtureCredentials(authority, 'fixture-key');
const replayed = (text) => (job) => [nativeFixture(job.cell, job.operation === 'stream', text)];
const context = (cell, overrides = {}) => ({
  authority: singletonQualificationAuthority(authority, cell), credentials, environment: process.env,
  timeoutMs: 60_000, maxOutputTokens: 64, retryDelayMs: 0, consume, consumeGateway, ...overrides,
});

test('every API format passes through every SDK and the gateway, buffered and streamed', async () => {
  onTestFinished(closeConsumers);
  const selected = [
    byDialect('openai.chat-completions'), byDialect('openai.responses'),
    byDialect('anthropic.messages', (cell) => cell.slotResolverRefs?.resource !== undefined), byDialect('google.generate-content'),
  ];
  for (const job of liveJobs(selected)) {
    const record = await runLiveCell(job, context(job.cell, { recorded: replayed(ANSWER) }));
    assert.equal(record.disposition, 'passed', `${job.id}: ${JSON.stringify(record.error)}`);
    assert.equal(record.attempts.length, 1);
    assert.equal(record.attempts[0].requests.length, 1);
  }
});

test('the gateway must report the deployment it served', async () => {
  const cell = byDialect('openai.responses');
  const job = { id: cellId('gateway', 'create', cell.deploymentId), surface: 'gateway', operation: 'create', cell };
  const misreported = async (command) => ({ ...await consumeGateway(command), servedDeployment: 'another-deployment' });
  const record = await runLiveCell(job, context(cell, { recorded: replayed(ANSWER), consumeGateway: misreported }));
  assert.equal(record.disposition, 'qualification-failure');
  assert.match(record.error.message, /selected deployment/u);
});

test('transient upstream failures get one retry and a wrong answer fails immediately', async () => {
  const cell = { ...byDialect('openai.chat-completions'), providerId: 'fixture-provider', providerApiOrigin: 'https://fixture.invalid', nativeTransport: undefined, credential: 'FIXTURE_KEY' };
  const job = { id: cellId('typescript', 'create', cell.deploymentId), surface: 'typescript', operation: 'create', cell };
  const url = 'https://fixture.invalid/v1/chat/completions';
  const sequence = (...outputs) => { let index = 0; return async () => outputs[Math.min(index++, outputs.length - 1)]; };
  const refused = (status) => ({ ok: false, error: { kind: 'Provider', message: `status ${status}` }, requests: [{ url, status, body: { model: cell.upstreamModelId } }] });
  const answered = { ok: true, result: { choices: [{ message: { content: '4' }, finish_reason: 'stop' }] }, requests: [{ url, status: 200, body: { model: cell.upstreamModelId } }] };
  const keyed = { ...credentials, FIXTURE_KEY: 'fixture-key' };
  const replaysAfter429 = await runLiveCell(job, context(cell, { credentials: keyed, consume: sequence(refused(429), answered) }));
  assert.equal(replaysAfter429.disposition, 'passed');
  assert.deepEqual(replaysAfter429.attempts.map((attempt) => attempt.disposition), ['provider-rejection', 'passed']);
  const unauthorized = await runLiveCell(job, context(cell, { credentials: keyed, consume: sequence(refused(401), answered) }));
  assert.equal(unauthorized.disposition, 'provider-rejection');
  assert.equal(unauthorized.attempts.length, 1);
  for (const status of [500, 502, 503, 529]) {
    const recovered = await runLiveCell(job, context(cell, { credentials: keyed, consume: sequence(refused(status), answered) }));
    assert.deepEqual(recovered.attempts.map((attempt) => attempt.disposition), ['provider-rejection', 'passed']);
    const outage = await runLiveCell(job, context(cell, { credentials: keyed, consume: sequence(refused(status)) }));
    assert.deepEqual([outage.disposition, outage.attempts.length], ['provider-rejection', 2], String(status));
  }
  for (const error of [
    { kind: 'Network', subkind: 'Timeout', message: 'upstream timed out' },
    { kind: 'Network', subkind: 'Other', code: 'ECONNRESET', message: 'connection reset' },
  ]) {
    const interrupted = { ok: false, error, requests: answered.requests };
    const recovered = await runLiveCell(job, context(cell, { credentials: keyed, consume: sequence(interrupted, answered) }));
    assert.deepEqual(recovered.attempts.map((attempt) => attempt.disposition), ['response-protocol-failure', 'passed']);
    const failed = await runLiveCell(job, context(cell, { credentials: keyed, consume: sequence(interrupted) }));
    assert.deepEqual([failed.disposition, failed.attempts.length], ['response-protocol-failure', 2], error.message);
  }
  const slow = await runLiveCell(job, context(cell, { credentials: keyed, consume: sequence(refused(408)) }));
  assert.equal(slow.attempts.length, 2);
  const reply = (content) => ({ ok: true, result: { choices: [{ message: { content }, finish_reason: 'stop' }] }, requests: [{ url, status: 200, body: { model: cell.upstreamModelId } }] });
  const afterEmpty = await runLiveCell(job, context(cell, { credentials: keyed, consume: sequence(reply(''), answered) }));
  assert.equal(afterEmpty.disposition, 'passed', 'an empty answer is retried');
  assert.deepEqual(afterEmpty.attempts.map((attempt) => attempt.disposition), ['qualification-failure', 'passed']);
  const wrong = await runLiveCell(job, context(cell, { credentials: keyed, consume: sequence(reply('5'), answered) }));
  assert.deepEqual(wrong.attempts.map((attempt) => attempt.disposition), ['qualification-failure']);
  assert.match(describeOutcome(wrong), /answered: "5"/u);
  assert.equal(retriedMiss(afterEmpty), 'qualification-failure: 200 the model did not answer 4 (answered: "")');
  assert.equal(retriedMiss(replaysAfter429), undefined, 'a pass after a rate limit is no miss');
});

test('a provider out of capacity is told apart from a real failure', () => {
  const refused = (status, error = {}) => ({ disposition: 'provider-rejection', refused: true, requests: [{ status }], error: { kind: 'Provider', ...error } });
  assert.equal(isCapacity(refused(429)), true);
  assert.equal(isCapacity(refused(429, { status: 'RESOURCE_EXHAUSTED', message: 'request rate limited' })), true, "Google's RESOURCE_EXHAUSTED arrives as a 429");
  for (const value of [400, 401, 403, 404, 408, 422, 500, 502, 503, 529]) assert.equal(isCapacity(refused(value)), false, String(value));
  assert.equal(isCapacity(refused(400, { message: 'RESOURCE_EXHAUSTED: quota exceeded', subkind: 'RateLimit' })), false, 'only the status decides');
  assert.equal(isCapacity(refused(401, { subkind: 'Authentication', message: 'RESOURCE_EXHAUSTED' })), false, 'an authentication failure stays one');
  assert.equal(isCapacity(refused(429, { subkind: 'Authentication' })), false);
  assert.equal(isCapacity(refused(429, { isCredentialFault: true })), false, 'a refused credential is never capacity');
  assert.equal(isCapacity({ ...refused(429), refused: undefined }), false, 'a dispatch the harness rejected, or any failure it raised, is never capacity');
  assert.equal(isCapacity({ disposition: 'provider-rejection', refused: true, requests: [], error: {} }), false, 'no provider response was recorded');
  assert.equal(isCapacity({ disposition: 'sdk-failure', error: { kind: 'Provider', subkind: 'RateLimited' } }), false);
  assert.equal(isCapacity({ disposition: 'qualification-failure', requests: [{ status: 200 }] }), false, 'a wrong answer');
  assert.equal(isCapacity({ disposition: 'timeout' }), false);
});

test('a provider still out of capacity after three more attempts ends the cell as capacity, and a wrong dispatch or a refusal never does', async () => {
  const cell = { ...byDialect('openai.chat-completions'), providerId: 'fixture-provider', providerApiOrigin: 'https://fixture.invalid', nativeTransport: undefined, credential: 'FIXTURE_KEY' };
  const job = { id: cellId('typescript', 'create', cell.deploymentId), surface: 'typescript', operation: 'create', cell };
  const url = 'https://fixture.invalid/v1/chat/completions';
  const sequence = (...outputs) => { let index = 0; return async () => outputs[Math.min(index++, outputs.length - 1)]; };
  const refused = (status, error = {}, request = {}) => ({ ok: false, error: { kind: 'Provider', message: `status ${status}`, ...error }, requests: [{ url, status, body: { model: cell.upstreamModelId }, ...request }] });
  const answered = { ok: true, result: { choices: [{ message: { content: '4' }, finish_reason: 'stop' }] }, requests: [{ url, status: 200, body: { model: cell.upstreamModelId } }] };
  const keyed = { ...credentials, FIXTURE_KEY: 'fixture-key' };
  const run = (...outputs) => runLiveCell(job, context(cell, { credentials: keyed, consume: sequence(...outputs) }));
  const busy = await run(refused(429, { message: 'Model busy, retry later' }));
  assert.equal(busy.disposition, 'capacity');
  assert.equal(busy.attempts.length, 4, 'three capacity retries');
  assert.deepEqual(liveOutcome(busy), { liveOutcome: 'capacity', liveReason: 'capacity: 429 Model busy, retry later (after 4 attempts)' });
  assert.equal((await run(refused(429), refused(429), refused(429), answered)).disposition, 'passed', 'the fourth attempt passes');
  const thenRefused = await run(refused(429), refused(401));
  assert.deepEqual([thenRefused.disposition, thenRefused.attempts.length], ['provider-rejection', 2], 'a real refusal after a rate limit is a failure');
  const outage = await run(refused(500));
  assert.deepEqual([outage.disposition, outage.attempts.length], ['provider-rejection', 2], 'a 500 is retried once and still fails');
  const offOrigin = await run(refused(429, {}, { url: 'https://elsewhere.invalid/v1/chat/completions' }));
  assert.notEqual(offOrigin.disposition, 'capacity', 'a wrong dispatch stays a failure');
  assert.match(offOrigin.error.message, /origin|dispatch|selected/u);
  const quota400 = await run(refused(400, { subkind: 'RateLimit', message: 'RESOURCE_EXHAUSTED' }));
  assert.deepEqual([quota400.disposition, quota400.attempts.length], ['provider-rejection', 1]);
  const auth = await run(refused(401, { subkind: 'Authentication', message: 'RESOURCE_EXHAUSTED' }));
  assert.deepEqual([auth.disposition, auth.attempts.length], ['provider-rejection', 1]);
  const credentialFault = await run(refused(429, { isCredentialFault: true }));
  assert.notEqual(credentialFault.disposition, 'capacity');
  const sdkThrew = await run(refused(429, { kind: 'SyntaxError', message: 'Unexpected token' }));
  assert.notEqual(sdkThrew.disposition, 'capacity', 'an SDK consumer failure that is not a provider error is never capacity');
});

test('a provider that fails its stream after answering 200 is out of capacity on every surface, and an unreadable response never is', async () => {
  const cell = { ...byDialect('openai.chat-completions'), providerId: 'fixture-provider', providerApiOrigin: 'https://fixture.invalid', nativeTransport: undefined, credential: 'FIXTURE_KEY' };
  const requests = [{ url: 'https://fixture.invalid/v1/chat/completions', status: 200, body: { model: cell.upstreamModelId, stream: true } }];
  const run = (surface, error) => {
    const failed = async () => ({ ok: false, error, requests });
    const job = { id: cellId(surface, 'stream', cell.deploymentId), surface, operation: 'stream', cell };
    return runLiveCell(job, context(cell, { credentials: { ...credentials, FIXTURE_KEY: 'fixture-key' }, consume: failed, consumeGateway: failed }));
  };
  // What each surface reports when the provider sends an error in a stream it answered 200.
  for (const [surface, error] of [
    ['typescript', { kind: 'Provider', subkind: 'ServerError', message: 'fixture-provider stream: upstream sent an error event' }],
    ['python', { kind: 'Provider', subkind: 'ServerError', message: 'fixture-provider stream: upstream sent an error payload' }],
    ['rust', { kind: 'Provider', subkind: 'ServerError', message: 'fixture-provider stream: upstream sent an error event' }],
    ['gateway', { code: 'provider_unavailable', type: 'api_error', message: 'upstream unavailable', providerError: { kind: 'Provider', subkind: 'ServerError', message: 'fixture-provider stream: upstream sent an error event' } }],
  ]) {
    const record = await run(surface, error);
    assert.deepEqual([record.disposition, record.attempts.length], ['capacity', 4], surface);
  }
  for (const [surface, error, why] of [
    ['typescript', { kind: 'Provider', subkind: 'ServerError', message: 'fixture-provider stream: upstream returned malformed JSON in SSE data' }, 'a stream the client could not read'],
    ['gateway', { code: 'invalid_upstream_response', type: 'api_error', message: 'upstream returned an invalid response' }, 'a stream the gateway could not read'],
    ['python', { kind: 'Provider', subkind: 'Authentication', message: 'fixture-provider stream: upstream sent an error payload' }, 'a refused credential'],
    ['typescript', { kind: 'Network', subkind: 'Other', message: 'fixture-provider stream: [DONE] arrived before a terminal finish reason' }, 'a stream cut short'],
    ['gateway', { code: 'provider_unavailable', type: 'api_error', message: 'upstream unavailable', providerError: { kind: 'Network', subkind: 'Other', message: 'fixture-provider stream: [DONE] arrived before a terminal finish reason' } }, 'a stream cut short, as the gateway answers it'],
    ['gateway', { code: 'provider_unavailable', type: 'api_error', message: 'upstream unavailable' }, 'a gateway answer with no provider error behind it'],
  ]) {
    const record = await run(surface, error);
    assert.deepEqual([record.disposition, record.attempts.length], ['response-protocol-failure', 1], why);
  }
});

test('the gateway harness tells a provider error event in a 200 stream from a stream cut short, which it answers alike', async () => {
  const cell = byDialect('openai.chat-completions');
  const [opening] = nativeFixture(cell, true, ANSWER).text.split(/(?<=\n\n)/u);
  // Each upstream call answered 200, as a live call records it.
  const answered200 = async (command) => {
    const output = await consumeGateway(command);
    return { ...output, requests: output.requests.map((request) => ({ ...request, status: 200 })) };
  };
  const run = (text) => runLiveCell({ id: cellId('gateway', 'stream', cell.deploymentId), surface: 'gateway', operation: 'stream', cell },
    context(cell, { recorded: () => [{ text }], consumeGateway: answered200 }));
  const errorEvent = await run(`${opening}data: ${JSON.stringify({ error: { message: 'overloaded', type: 'server_error', code: 503 } })}\n\ndata: [DONE]\n\n`);
  assert.deepEqual([errorEvent.disposition, errorEvent.attempts.length, errorEvent.error.code], ['capacity', 4, 'provider_unavailable']);
  const cutShort = await run(`${opening}data: [DONE]\n\n`);
  assert.deepEqual([cutShort.disposition, cutShort.attempts.length, cutShort.error.code], ['response-protocol-failure', 1, 'provider_unavailable']);
  assert.equal(cutShort.error.providerError.kind, 'Network');
});

test('a gateway harness fault after a recorded 429 is a hard failure, never retried or capacity', async () => {
  const cell = { ...byDialect('openai.chat-completions'), providerId: 'fixture-provider', providerApiOrigin: 'https://fixture.invalid', nativeTransport: undefined, credential: 'FIXTURE_KEY' };
  const job = { id: cellId('gateway', 'create', cell.deploymentId), surface: 'gateway', operation: 'create', cell };
  const requests = [{ url: 'https://fixture.invalid/v1/chat/completions', status: 429, body: { model: cell.upstreamModelId } }];
  let calls = 0;
  // gateway-consumer.mjs's own shape when the harness throws after the upstream answered.
  const harnessFault = async () => { calls += 1; return { ok: false, harnessError: true, error: { kind: 'SyntaxError', message: 'Unexpected end of JSON input' }, requests }; };
  const record = await runLiveCell(job, context(cell, { credentials: { ...credentials, FIXTURE_KEY: 'fixture-key' }, consumeGateway: harnessFault }));
  assert.equal(record.disposition, 'harness-error');
  assert.equal(record.attempts.length, 1, 'not retried');
  assert.equal(calls, 1);
  const refusedByGateway = async () => ({ ok: false, status: 429, error: { type: 'rate_limit_error', message: 'request rate limited' }, requests });
  const capacity = await runLiveCell(job, context(cell, { credentials: { ...credentials, FIXTURE_KEY: 'fixture-key' }, consumeGateway: refusedByGateway }));
  assert.equal(capacity.disposition, 'capacity', "the gateway's own 429 answer is still capacity");
});

test('capacity retries wait 10, 30 and 60 s with jitter, or as long as the provider asks, at most two minutes', () => {
  const capacity = (request = {}, error = {}) => ({ disposition: 'provider-rejection', refused: true, requests: [{ status: 429, ...request }], error });
  const middle = { random: () => 0.5 };
  assert.deepEqual([1, 2, 3].map((index) => retryDelay(capacity(), index, 5_000, middle)), CAPACITY_WAITS_MS);
  assert.equal(retryDelay(capacity(), 1, 5_000, { random: () => 0 }), 8_000, 'jitter takes off at most 20%');
  assert.equal(retryDelay(capacity(), 3, 5_000, { random: () => 1 }), 72_000, 'and adds at most 20%');
  assert.equal(retryDelay(capacity({ retryHintMs: 45_000 }), 1, 5_000, middle), 45_000, "the response's Retry-After");
  assert.equal(retryDelay(capacity({}, { retryHintMs: 37_000 }), 1, 5_000, middle), 37_000, "Google's RetryInfo");
  assert.equal(retryDelay(capacity({}, { retryHintMs: 2_500 }), 2, 5_000, middle), 30_000, 'never shorter than the backoff');
  assert.equal(retryDelay(capacity({}, { retryAfterMs: 50_000 }), 1, 5_000, middle), 50_000, "the SDK's retryAfterMs");
  assert.equal(retryDelay(capacity({ retryHintMs: 900_000 }), 1, 5_000, middle), 120_000, 'never longer than two minutes');
  assert.equal(retryDelay(capacity(), 1, 0, middle), 0, 'replay waits for nothing');
  assert.equal(retryHintMs(capacity({ retryHintMs: 'Fri, 27 Nov 2026 12:01:30 GMT', retryAfter: '600' }, { retryHintMs: '37s' })), 0, 'only a bounded number of ms is a hint');
  assert.equal(retryHintMs(capacity({ retryHintMs: 7_200_000 })), 0, 'a hint past an hour is not one');
  assert.equal(retryDelay({ disposition: 'provider-rejection', requests: [{ status: 408, retryHintMs: 600_000 }] }, 1), 60_000, 'other transient failures keep their one-minute cap');
  assert.deepEqual([1, 2, 3].map((index) => retryDelay({ disposition: 'provider-rejection', requests: [{ status: 500 }] }, index, 5_000, middle)), CAPACITY_WAITS_MS, 'an outage waits as capacity does');
});

test('a known failure is expected, and its pass fails until its entry is removed', () => {
  const known = { 'listed--default': 'a reviewed upstream reason' };
  const record = (deploymentId, disposition) => ({ id: `typescript/create/${deploymentId}`, surface: 'typescript', deploymentId, disposition });
  assert.equal(verdict(record('listed--default', 'provider-rejection'), known), 'expected-failure');
  assert.equal(verdict(record('listed--default', 'passed'), known), 'unexpected-pass');
  assert.equal(verdict(record('other--default', 'provider-rejection'), known), 'failed');
  assert.equal(verdict(record('other--default', 'passed'), known), 'passed');
  for (const [deploymentId, reason] of Object.entries(KNOWN_FAILURES)) {
    assert.match(reason, /\S/u);
    assert.equal(verdict(record(deploymentId, 'qualification-failure')), 'expected-failure');
  }
});

test('a gateway call past its deadline is cancelled, upstream call included', async () => {
  const cell = byDialect('openai.chat-completions');
  const job = { id: cellId('gateway', 'create', cell.deploymentId), surface: 'gateway', operation: 'create', cell };
  const stalled = () => [{ ...nativeFixture(cell, false, ANSWER), delayMs: 10_000 }];
  const record = await runLiveCell(job, context(cell, { recorded: stalled, timeoutMs: 300, retries: 0 }));
  assert.equal(record.disposition, 'timeout');
});

test('a package rebuilt mid-run stops the cell before it calls out', async () => {
  const cell = byDialect('openai.chat-completions');
  const job = { id: cellId('typescript', 'create', cell.deploymentId), surface: 'typescript', operation: 'create', cell };
  const refuse = async () => { throw new Error('must not be called'); };
  const rebuilt = async () => ({ typescript: { digest: 'after' } });
  const interrupted = await runLiveCell(job, context(cell, { packages: { typescript: { digest: 'before' } }, provenance: rebuilt, consume: refuse }));
  assert.equal(interrupted.disposition, 'interrupted');
  assert.match(interrupted.error.message, /typescript package changed/u);
  const same = async () => ({ typescript: { digest: 'before' } });
  const passed = await runLiveCell(job, context(cell, { packages: { typescript: { digest: 'before' } }, provenance: same, recorded: replayed(ANSWER) }));
  assert.equal(passed.disposition, 'passed');
  await assert.rejects(assertPackagesUnchanged({ rust: { a: 1 }, catalogue: { b: 1 } }, 'rust', process.env, async () => ({ rust: { a: 1 }, catalogue: { b: 2 } })), /catalogue package changed/u);
});

test('transient classification', () => {
  const status = (value) => ({ disposition: 'provider-rejection', requests: [{ status: value }] });
  for (const value of [408, 425, 429, 500, 503, 529]) assert.equal(isTransient(status(value)), true, String(value));
  for (const value of [400, 401, 403, 404, 422]) assert.equal(isTransient(status(value)), false, String(value));
  assert.equal(isTransient({ disposition: 'timeout' }), true);
  assert.equal(isTransient({ disposition: 'network-unavailable' }), true);
  assert.equal(isTransient({ disposition: 'sdk-failure', error: { kind: 'Provider', subkind: 'RateLimited' } }), true);
  assert.equal(isTransient({ disposition: 'sdk-failure', error: { kind: 'Provider', subkind: 'InvalidRequest' } }), false);
  assert.equal(isTransient({ disposition: 'qualification-failure', requests: [{ status: 200 }] }), false);
  assert.equal(isTransient({ disposition: 'qualification-failure', requests: [{ status: 200 }], wrongAnswer: true }), false, 'a wrong answer');
  assert.equal(isTransient({ disposition: 'passed' }), false);
  // What the gateway answers when the upstream connection failed: no upstream status, and the engine's record of why.
  const unreachable = (code, subkind) => ({ disposition: 'sdk-failure', requests: [{}], error: { code, message: 'upstream unavailable', providerError: { kind: 'Network', subkind } } });
  assert.equal(isTransient(unreachable('provider_unavailable', 'Other')), true, 'a gateway answer for a failed connection');
  assert.equal(isTransient(unreachable('provider_timeout', 'Timeout')), true, 'a gateway answer for an upstream timeout');
  assert.equal(isTransient({ ...unreachable('invalid_request', 'Other') }), false, 'only a provider answer is unwrapped');
  assert.equal(isTransient({ disposition: 'sdk-failure', requests: [{}], error: { code: 'provider_unavailable', message: 'upstream unavailable' } }), false, 'no provider error behind it');
  // A model's generation its host could not parse, as Groq refuses it.
  const unparsed = (message, value = 400) => ({ disposition: 'provider-rejection', requests: [{ status: value }], error: { kind: 'Provider', message } });
  assert.equal(isTransient(unparsed("Parsing failed. The model generated output that could not be parsed. Please adjust your prompt. See 'failed_generation' for more details.")), true);
  assert.equal(isTransient(unparsed("the provider rejected the request: Failed to call a function. Please adjust your prompt. See 'failed_generation' for more details. (code: tool_use_failed)")), true, 'through the gateway');
  assert.equal(isTransient(unparsed('Invalid value for tool_choice')), false, 'any other 400 is our request');
  assert.equal(isTransient(unparsed("See 'failed_generation'", 401)), false);
});

test("a model's generation its host could not parse is asked again in a tool loop, and the pass says so", async () => {
  const cell = { ...agenticCells(authority, cells).find((candidate) => candidate.scenario === 'tool-loop' && candidate.dialect === 'openai.chat-completions' && candidate.pin === undefined),
    providerId: 'fixture-provider', providerApiOrigin: 'https://fixture.invalid', nativeTransport: undefined, credential: 'FIXTURE_KEY' };
  const job = { id: cellId('typescript', 'agent', cell.key), surface: 'typescript', operation: 'agent', cell };
  const url = 'https://fixture.invalid/v1/chat/completions';
  const call = (keys) => ({ ok: true, requests: [{ url, status: 200, body: { model: cell.upstreamModelId } }],
    result: { choices: [{ message: { role: 'assistant', content: null, tool_calls: keys.map((key, index) => ({ id: `call_${index}`, type: 'function', function: { name: 'lookup', arguments: JSON.stringify({ key }) } })) }, finish_reason: 'tool_calls' }] } });
  const unparsed = { ok: false, requests: [{ url, status: 400, body: { model: cell.upstreamModelId } }],
    error: { kind: 'Provider', subkind: 'InvalidRequest', message: "Parsing failed. The model generated output that could not be parsed. Please adjust your prompt. See 'failed_generation' for more details." } };
  // Each attempt draws fresh values; the answer quotes whatever the tool returned this attempt.
  let turn = 0;
  const consumeTurns = async (_surface, command) => {
    turn += 1;
    if (turn === 1) return unparsed;
    if (turn === 2) return call(['alpha', 'beta']);
    const results = command.input.messages.filter((message) => message.role === 'tool').map((message) => message.content.split(' ')[0]);
    return { ok: true, requests: [{ url, status: 200, body: { model: cell.upstreamModelId } }], result: { choices: [{ message: { role: 'assistant', content: results.join('-') }, finish_reason: 'stop' }] } };
  };
  const record = await runLiveCell(job, context(cell, { credentials: { ...credentials, FIXTURE_KEY: 'fixture-key' }, consume: consumeTurns }));
  assert.deepEqual(record.attempts.map((attempt) => attempt.disposition), ['provider-rejection', 'passed'], JSON.stringify(record.error));
  assert.match(retriedMiss(record), /^provider-rejection: 400 Parsing failed/u);
});

test('a missing key blocks the cell before any call', async () => {
  const cell = byDialect('openai.chat-completions');
  const job = { id: cellId('typescript', 'create', cell.deploymentId), surface: 'typescript', operation: 'create', cell };
  const refuse = async () => { throw new Error('must not be called'); };
  const record = await runLiveCell(job, context(cell, { credentials: {}, consume: refuse }));
  assert.equal(record.disposition, 'blocked-missing-credential');
  assert.deepEqual(record.missingCredentials, [cell.credential]);
  const azure = byDialect('anthropic.messages', (candidate) => candidate.slotResolverRefs?.resource !== undefined);
  const withoutResource = { ...credentials, AZURE_RESOURCE_NAME: undefined };
  const azureRecord = await runLiveCell({ ...job, cell: azure, id: cellId('typescript', 'create', azure.deploymentId) }, context(azure, { credentials: withoutResource, consume: refuse }));
  assert.deepEqual(azureRecord.missingCredentials, ['AZURE_RESOURCE_NAME']);
});

test('Azure origins are checked after their resource slot is filled', () => {
  const azure = byDialect('anthropic.messages', (cell) => cell.slotResolverRefs?.resource !== undefined);
  const filled = resolvedOrigin(azure, { AZURE_RESOURCE_NAME: 'fixture-tenant' });
  assert.equal(new URL(filled).hostname, 'fixture-tenant.services.ai.azure.com');
  assert.throws(() => resolvedOrigin(azure, { AZURE_RESOURCE_NAME: 'Not A Host' }), /slot grammar/u);
  assert.throws(() => resolvedOrigin(azure, {}), /slot grammar/u);
  const request = { url: `${filled}/v1/messages`, status: 200, body: { model: azure.upstreamModelId } };
  assert.equal(assertLiveDispatch(azure, [request], 1, false, { AZURE_RESOURCE_NAME: 'fixture-tenant' }), azure.deploymentId);
  assert.throws(() => assertLiveDispatch(azure, [request], 1, false, { AZURE_RESOURCE_NAME: 'other-tenant' }), /origin/u);
});

test('a token exchange at the cell\'s reviewed token endpoint is not counted as a dispatch', () => {
  const cell = { ...byDialect('google.generate-content'), tokenEndpoint: 'https://token.fixture.invalid/token' };
  const origin = resolvedOrigin(cell, {});
  const dispatched = { url: `${origin}/v1beta/models/${cell.upstreamModelId}:generateContent`, status: 200, body: {} };
  const exchange = { url: cell.tokenEndpoint, status: 200, body: null };
  assert.equal(assertLiveDispatch(cell, [exchange, dispatched]), cell.deploymentId);
  assert.throws(() => assertLiveDispatch({ ...cell, tokenEndpoint: undefined }, [exchange, dispatched]), /dispatch bound/u);
});

test('requests stay within the deployment limit and use its own API format', () => {
  const chat = byDialect('openai.chat-completions');
  assert.deepEqual(Object.keys(nativeRequest(chat, 'stream', 64)).sort(), ['max_completion_tokens', 'messages', 'model', 'stream_options']);
  assert.equal(nativeRequest({ ...chat, limits: { maxOutputTokens: 16 } }, 'create', 64).max_completion_tokens, 16);
  assert.equal(nativeRequest(byDialect('google.generate-content'), 'create', 64).generationConfig.maxOutputTokens, 64);
  assert.equal(nativeRequest(byDialect('anthropic.messages'), 'create', 64).max_tokens, 64);
  assert.equal(nativeRequest(byDialect('openai.responses'), 'create', 64).max_output_tokens, 64);
});

test('reply reading requires exactly one finish', () => {
  assert.deepEqual(replyOutcome('openai.chat-completions', true, [
    { choices: [{ delta: { content: 'REA' }, finish_reason: null }] }, { choices: [{ delta: { content: 'DY' }, finish_reason: 'stop' }] }, { choices: [] },
  ]), { text: 'READY', terminals: 1 });
  assert.equal(replyOutcome('openai.responses', true, [{ type: 'response.output_text.delta', delta: 'READY' }]).terminals, 0);
  assert.equal(replyOutcome('openai.responses', false, { status: 'incomplete', output: [] }).terminals, 0);
  assert.equal(replyOutcome('anthropic.messages', true, [{ type: 'message_stop' }, { type: 'message_stop' }]).terminals, 2);
  assert.deepEqual(replyOutcome('google.generate-content', false, { candidates: [{ content: { parts: [{ text: 'hidden', thought: true }, { text: 'READY' }] }, finishReason: 'STOP' }] }), { text: 'READY', terminals: 1 });
});

test('no provider gets more than its limit of calls at once', async () => {
  const limit = providerLimiter(2);
  const active = new Map();
  let peak = 0;
  const call = (provider) => limit(provider, async () => {
    active.set(provider, (active.get(provider) ?? 0) + 1);
    peak = Math.max(peak, active.get(provider));
    await new Promise((resolve) => setTimeout(resolve, 5));
    active.set(provider, active.get(provider) - 1);
    return provider;
  });
  const results = await Promise.all([...Array.from({ length: 6 }, () => call('a')), call('b')]);
  assert.equal(peak, 2);
  assert.equal(results.length, 7);
});

test('concurrent Python calls each get a consumer of their own', async () => {
  onTestFinished(closeConsumers);
  const cell = byDialect('openai.chat-completions');
  const lend = slotPool();
  const job = (operation) => ({ id: cellId('python', operation, cell.deploymentId), surface: 'python', operation, cell });
  const records = await Promise.all(['create', 'stream', 'create', 'stream'].map((operation) => lend((slot) => runLiveCell(job(operation), context(cell, {
    recorded: replayed(ANSWER), consume: (language, command, environment) => consume(language, command, environment, { slot }),
  })))));
  assert.deepEqual(records.map((record) => record.disposition), ['passed', 'passed', 'passed', 'passed']);
});

test('calls alternate between providers, so a busy one queues only its own', () => {
  const jobs = selectJobs(cells, { surfaces: ['typescript'] });
  const ordered = interleaveByProvider(jobs);
  assert.deepEqual(ordered.map((job) => job.id).sort(), jobs.map((job) => job.id).sort());
  const providers = new Set(jobs.map((job) => job.cell.providerId));
  assert.equal(new Set(ordered.slice(0, providers.size).map((job) => job.cell.providerId)).size, providers.size, 'the first round has one call per provider');
});

test('selection by surface and by a cells file', () => {
  const [first] = cells;
  // Each cell is created on every surface, and streamed too where its deployment binds streaming.
  const perSurface = cells.reduce((sum, cell) => sum + (streams(cell) ? 2 : 1), 0);
  assert.equal(selectJobs(cells).length, perSurface * 4);
  assert.equal(selectJobs(cells, { surfaces: ['python', 'gateway'] }).length, perSurface * 2);
  assert.ok(streams(first), 'the first catalogue cell streams');
  const ids = new Set([cellId('gateway', 'stream', first.deploymentId)]);
  assert.deepEqual(selectJobs(cells, { selectedIds: ids }).map((job) => job.id), [...ids]);
  assert.deepEqual(selectJobs(cells, { surfaces: ['python'], selectedIds: ids }), []);
  assert.throws(() => selectJobs(cells, { selectedIds: new Set(['gateway/stream/invented']) }), /not in the catalogue/u);
  assert.equal(SURFACES.length, 4);
});

test('the live suite replays recorded answers as Vitest tests and reports each cell', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'live-suite-'));
  onTestFinished(() => rm(directory, { recursive: true }));
  const deployment = byDialect('openai.responses').deploymentId;
  const selected = ['typescript', 'gateway'].flatMap((surface) => ['create', 'stream'].map((operation) => ({ id: cellId(surface, operation, deployment) })));
  const cellsFile = join(directory, 'cells.json');
  await writeFile(cellsFile, JSON.stringify(selected));
  const report = join(directory, 'report.json');
  const { TOKEDEX_LIVE: _live, ...environment } = process.env;
  await promisify(execFile)('pnpm', ['exec', 'vitest', 'run', '--config', '../scripts/sdk-runtime/vitest.live.config.mts'], {
    cwd: typescriptRoot, env: { ...environment, TOKEDEX_LIVE_CELLS: cellsFile, TOKEDEX_LIVE_REPORT: report }, maxBuffer: 16 * 1024 * 1024,
  });
  const tests = JSON.parse(await readFile(report, 'utf8')).testResults.flatMap((file) => file.assertionResults);
  assert.deepEqual(tests.map((entry) => `${entry.title}:${entry.status}`).sort(), selected.map((cell) => `${cell.id}:passed`).sort());
  assert.ok(tests.every((entry) => entry.meta?.liveDeployment === deployment), 'each test reports the deployment a known failure is listed by');
});

test("a refusing provider's retry hint is read only as a bounded number: Retry-After and Google's RetryInfo", () => {
  const info = (retryDelay, type = 'type.googleapis.com/google.rpc.RetryInfo') => JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure' }, { '@type': type, retryDelay }] } });
  assert.equal(retryInfoMs(info('37s')), 37_000);
  assert.equal(retryInfoMs(`[${info('2.5s')}]`), 2_500, 'a stream error arrives as an array');
  assert.equal(retryInfoMs(info('9999999s')), 3_600_000, 'at most an hour');
  for (const delay of ['soon', '1e3s', '-3s', '37']) assert.equal(retryInfoMs(info(delay)), undefined, delay);
  assert.equal(retryInfoMs(info('37s', 'type.googleapis.com/google.rpc.Help')), undefined);
  assert.equal(retryInfoMs('not json'), undefined);
  assert.equal(retryInfoMs(undefined), undefined);
  const now = Date.parse('2026-11-27T12:00:00Z');
  assert.equal(retryAfterMs('45', now), 45_000);
  assert.equal(retryAfterMs('Fri, 27 Nov 2026 12:01:30 GMT', now), 90_000);
  assert.equal(retryAfterMs('Fri, 27 Nov 2026 11:00:00 GMT', now), 0, 'a date already past');
  assert.equal(retryAfterMs('99999999', now), undefined, 'not a plain delay');
  for (const value of ['sk-tokedex-sentinel-000000000000 2027', '2027-01-01', 'soon', '', '1.5', null]) assert.equal(retryAfterMs(value, now), undefined, String(value));
});

test('an agentic cell passes only when its answer carries what the tool returned, in every API format', async () => {
  onTestFinished(closeConsumers);
  const agentic = agenticCells(authority, cells);
  // A host that exchanges its key for a token first (Vertex) has no replayed token answer, so replay reaches only static-key and signing hosts.
  const replayable = agentic.filter((cell) => cell.scenario === 'tool-loop' && cell.tokenEndpoint === undefined);
  // Every Claude handoff now crosses Vertex too, so replay hands off over the hosts it can authorize.
  const handoff = agentic.filter((cell) => cell.scenario === 'handoff')
    .map((cell) => { const hops = cell.hops.filter((hop) => hop.tokenEndpoint === undefined); return { ...cell, ...hops[0], key: cell.key, scenario: 'handoff', operations: ['agent'], pin: { ...cell.pin, providers: [hops[0]?.providerId] }, hops }; })
    .sort((a, b) => b.hops.length - a.hops.length)[0];
  const selected = [...new Map(replayable.map((cell) => [cell.clientDialect ?? cell.dialect, cell])).values(),
    handoff !== undefined && handoff.hops.length >= 2 ? handoff : undefined];
  assert.deepEqual(new Set(selected.slice(0, -1).map((cell) => cell.clientDialect ?? cell.dialect)), new Set(['openai.chat-completions', 'openai.responses', 'anthropic.messages', 'google.generate-content']));
  assert.ok(selected.at(-1), 'a Group several Messages hosts serve has a handoff cell');
  const agentContext = (cell, recorded) => ({ authority: cell.pin === undefined ? singletonQualificationAuthority(authority, cell) : pinnedQualificationAuthority(authority, cell),
    credentials, environment: process.env, timeoutMs: 60_000, maxOutputTokens: 1024, retryDelayMs: 0, consume, consumeGateway, recorded });
  for (const job of liveJobs(selected, { surfaces: ['typescript', 'gateway'] })) {
    const record = await runLiveCell(job, agentContext(job.cell, (entry) => agentFixtures(entry.cell, agentValues(entry.id))));
    assert.equal(record.disposition, 'passed', `${job.id}: ${JSON.stringify(record.error)}`);
    assert.equal(record.attempts[0].turns, job.cell.scenario === 'handoff' ? agentKeys(job.cell).length + 1 : 2);
  }
  // An answer without the values the tool returned fails the cell.
  const [job] = liveJobs([selected[0]], { surfaces: ['typescript'] });
  const unanswered = (entry) => agentFixtures(entry.cell, agentValues(`${entry.id}/another attempt`));
  const record = await runLiveCell(job, agentContext(job.cell, unanswered));
  assert.equal(record.disposition, 'qualification-failure');
  assert.match(record.error.message, /values the tool returned/u);
  assert.equal(record.attempts.length, 1);
});

test('a signing host\'s API key alone serves it on the gateway as on an SDK', async () => {
  const cell = byDialect('openai.chat-completions', (candidate) => candidate.bearerToken !== undefined);
  const keyOnly = { ...credentials, [cell.credential]: undefined, ...Object.fromEntries(cell.companions.required.map((name) => [name, undefined])), [cell.bearerToken]: 'fixture-key' };
  for (const surface of ['gateway', 'typescript']) {
    const job = { id: cellId(surface, 'create', cell.deploymentId), surface, operation: 'create', cell };
    const record = await runLiveCell(job, context(cell, { credentials: keyOnly, recorded: replayed(ANSWER) }));
    assert.equal(record.disposition, 'passed', `${job.id}: ${JSON.stringify(record.error)}`);
  }
});

test('an ordered cell passes only when the first provider in its order serves it, on every surface', async () => {
  onTestFinished(closeConsumers);
  const ordered = orderedCells(authority, cells).filter((cell) => cell.tokenEndpoint === undefined && cell.slotResolverRefs === undefined);
  const selected = ['default', 'caller'].map((variant) => ordered.find((cell) => cell.key.startsWith(`ordered/${variant}/`) && cell.clientDialect === cell.dialect));
  assert.ok(selected.every(Boolean), 'a replayable model in both orders');
  const orderedContext = (cell, overrides = {}) => ({ authority: orderedQualificationAuthority(authority, cell), credentials, environment: process.env,
    timeoutMs: 60_000, maxOutputTokens: 64, retryDelayMs: 0, consume, consumeGateway, ...overrides });
  for (const job of liveJobs(selected)) {
    const record = await runLiveCell(job, orderedContext(job.cell, { recorded: replayed(ANSWER) }));
    assert.equal(record.disposition, 'passed', `${job.id}: ${JSON.stringify(record.error)}`);
    assert.deepEqual([record.attempts.length, record.attempts[0].requests.length], [1, 1]);
  }
  // The gateway or an SDK reporting another provider as the one that served fails the cell.
  const [cell] = selected;
  const [gatewayJob] = liveJobs([cell], { surfaces: ['gateway'] });
  const elsewhere = async (command) => ({ ...await consumeGateway(command), servedProvider: 'another-provider', servedDeployment: cell.deploymentId });
  const misreported = await runLiveCell(gatewayJob, orderedContext(cell, { recorded: replayed(ANSWER), consumeGateway: elsewhere }));
  assert.equal(misreported.disposition, 'qualification-failure');
  assert.match(misreported.error.message, /first provider in the order/u);
  const [sdkJob] = liveJobs([cell], { surfaces: ['typescript'] });
  const servedElsewhere = async (...args) => ({ ...await consume(...args), served: [{ provider: 'another-provider' }] });
  const unclaimed = await runLiveCell(sdkJob, orderedContext(cell, { recorded: replayed(ANSWER), consume: servedElsewhere }));
  assert.equal(unclaimed.disposition, 'qualification-failure');
});

test('an ordered cell whose first provider is out of capacity ends as capacity even when the next provider answers, and a first call to another provider fails at once', async () => {
  const source = orderedCells(authority, cells).find((candidate) => candidate.dialect === 'openai.chat-completions' && candidate.clientDialect === candidate.dialect);
  assert.ok(source, 'an ordered cell in Chat Completions');
  const cell = { ...source, providerId: 'fixture-provider', providerApiOrigin: 'https://fixture.invalid', nativeTransport: undefined, credential: 'FIXTURE_KEY' };
  const job = { id: cellId('typescript', 'create', cell.key), surface: 'typescript', operation: 'create', cell };
  const url = 'https://fixture.invalid/v1/chat/completions';
  const next = { url: 'https://next.invalid/v1/chat/completions', status: 200, body: { model: 'next-model' } };
  const sequence = (...outputs) => { let index = 0; return async () => outputs[Math.min(index++, outputs.length - 1)]; };
  const answered = (requests) => ({ ok: true, result: { choices: [{ message: { content: '4' }, finish_reason: 'stop' }] }, requests, served: [{ provider: 'next-provider' }] });
  // The consumer is a stand-in, so the authority only has to hold the cell's Group.
  const run = (...outputs) => runLiveCell(job, { authority: orderedQualificationAuthority(authority, source), credentials: { ...credentials, FIXTURE_KEY: 'fixture-key' },
    environment: process.env, timeoutMs: 60_000, maxOutputTokens: 64, retryDelayMs: 0, consume: sequence(...outputs), consumeGateway });
  const failedOver = await run(answered([{ url, status: 429, body: { model: cell.upstreamModelId } }, next]));
  assert.deepEqual([failedOver.disposition, failedOver.attempts.length], ['capacity', 4], 'judged by the first member, retried as capacity');
  assert.ok(failedOver.attempts.every((attempt) => attempt.requests.length === 1 && attempt.requests[0].status === 429), 'only the first member\'s refusal is recorded');
  const refusedThenServed = await run(answered([{ url, status: 400, body: { model: cell.upstreamModelId } }, next]));
  assert.deepEqual([refusedThenServed.disposition, refusedThenServed.attempts.length], ['provider-rejection', 1], 'a first member\'s refusal is a failure, even when another served');
  const billingRefusal = answered([{ url, status: 403, body: { model: cell.upstreamModelId } }, next]);
  const error = { kind: 'Provider', insufficientBalance: true };
  assert.equal((await run({ ...billingRefusal, lifecycle: [{ stage: 'error', routeIndex: 0, error }] })).disposition, 'provider-unavailable');
  assert.equal((await run({ ...billingRefusal, lifecycle: [{ stage: 'error', routeIndex: 1, error }] })).disposition, 'provider-rejection');
  const recovered = await run(answered([{ url, status: 503, body: { model: cell.upstreamModelId } }, next]),
    { ...answered([{ url, status: 200, body: { model: cell.upstreamModelId } }]), served: [{ provider: cell.providerId }] });
  assert.equal(recovered.disposition, 'passed', 'a later attempt the first member serves passes');
  const wrongFirst = await run(answered([next]));
  assert.deepEqual([wrongFirst.disposition, wrongFirst.attempts.length], ['qualification-failure', 1], 'a first call to another member fails at once');
  assert.match(wrongFirst.error.message, /origin|selected/u);
});

test('a follow-up turn the engine retried in place stays within its dispatch bound, and a retry on another provider does not', async () => {
  onTestFinished(closeConsumers);
  const cell = agenticCells(authority, cells).find((candidate) => candidate.scenario === 'tool-loop' && candidate.pin !== undefined && candidate.tokenEndpoint === undefined
    && followUpAttempts(authority, candidate) >= 2);
  assert.ok(cell, 'a pinned tool loop on a Group that retries follow-ups in place');
  const scoped = pinnedQualificationAuthority(authority, cell);
  const bound = followUpAttempts(scoped, cell);
  const busy = { status: 429, headers: { 'retry-after': '0' }, json: { error: { message: 'fixture rate limit' } } };
  // The second turn is a follow-up: refused until its last allowed call, which answers.
  const retried = (entry) => { const [first, second] = agentFixtures(entry.cell, agentValues(entry.id)); return [first, [...Array(bound - 1).fill(busy), second]]; };
  const agentContext = (overrides = {}) => ({ authority: scoped, credentials, environment: process.env, timeoutMs: 60_000, maxOutputTokens: 1024, retryDelayMs: 0,
    consume, consumeGateway, recorded: retried, ...overrides });
  for (const job of liveJobs([cell], { surfaces: ['typescript', 'gateway'] })) {
    const record = await runLiveCell(job, agentContext());
    assert.equal(record.disposition, 'passed', `${job.id}: ${JSON.stringify(record.error)}`);
    assert.equal(record.attempts[0].requests.length, bound + 1, 'one call on the first turn, and every call the follow-up made');
  }
  const [job] = liveJobs([cell], { surfaces: ['typescript'] });
  // The follow-up's calls as the consumer reported them, changed by `edit`.
  const editing = (edit) => {
    let turn = 0;
    return async (...args) => {
      const output = await consume(...args);
      if (turn++ === 1) output.requests = edit(output.requests);
      return output;
    };
  };
  // A turn that called its deployment more often than the Group retries in place fails.
  const beyond = await runLiveCell(job, agentContext({ consume: editing((requests) => [requests[0], ...requests]), retries: 0 }));
  assert.notEqual(beyond.disposition, 'passed');
  assert.match(beyond.error.message, /dispatch bound/u);
  // A follow-up whose earlier call went to another provider's origin fails, though its last call answered.
  const elsewhere = await runLiveCell(job, agentContext({ consume: editing((requests) => [{ ...requests[0], url: 'https://another-provider.invalid/v1/messages' }, ...requests.slice(1)]),
    retries: 0 }));
  assert.notEqual(elsewhere.disposition, 'passed');
  assert.match(elsewhere.error.message, /selected installed origin/u);
});

test('a follow-up its Group retried in place is judged by its last call and a turn past its dispatch bound fails at once', async () => {
  const source = agenticCells(authority, cells).find((candidate) => candidate.scenario === 'tool-loop' && candidate.pin !== undefined && candidate.dialect === 'anthropic.messages'
    && candidate.clientDialect === 'openai.chat-completions' && followUpAttempts(authority, candidate) >= 2);
  assert.ok(source, 'a pinned tool loop in Chat Completions on a Messages host whose Group retries follow-ups in place');
  // The consumer is a stand-in, so the cell calls an invented host, and the authority only has to hold the cell's Group.
  const cell = { ...source, providerId: 'fixture-provider', providerApiOrigin: 'https://fixture.invalid', nativeTransport: undefined, credential: 'FIXTURE_KEY',
    companions: undefined, slotResolverRefs: undefined };
  const job = { id: cellId('typescript', 'agent', cell.key), surface: 'typescript', operation: 'agent', cell };
  const scoped = pinnedQualificationAuthority(authority, source);
  const bound = followUpAttempts(scoped, cell);
  const call = (status) => ({ url: 'https://fixture.invalid/v1/messages', ...(status === undefined ? {} : { status }), body: { model: cell.upstreamModelId } });
  const served = [{ provider: cell.providerId }];
  const lookup = { ok: true, requests: [call(200)], served, result: { choices: [{ message: { role: 'assistant', content: null,
    tool_calls: agentKeys(cell).map((key, index) => ({ id: `call_${index}`, type: 'function', function: { name: 'lookup', arguments: JSON.stringify({ key }) } })) }, finish_reason: 'tool_calls' }] } };
  // The first turn of each attempt looks every key up; `followUp` answers the turn after it, given the codes the tool returned.
  const consumeTurns = (followUp) => {
    let followUps = 0;
    return async (_surface, command) => {
      const results = command.input.messages.filter((message) => message.role === 'tool');
      return results.length === 0 ? lookup : followUp(followUps++, results.map((message) => message.content.split(' ')[0]).join('-'));
    };
  };
  const run = (followUp) => runLiveCell(job, { authority: scoped, credentials: { ...credentials, FIXTURE_KEY: 'fixture-key' }, environment: process.env, timeoutMs: 60_000,
    maxOutputTokens: 1024, retryDelayMs: 0, consume: consumeTurns(followUp), consumeGateway });
  const answered = (requests, content) => ({ ok: true, requests, served, result: { choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] } });
  // A wrong answer after the retry in place fails the cell.
  const missed = await run((count, codes) => answered([call(429), call(200)], count === 0 ? 'no idea' : codes));
  assert.deepEqual(missed.attempts.map((attempt) => attempt.disposition), ['qualification-failure'], JSON.stringify(missed.error));
  assert.match(describeOutcome(missed), /^qualification-failure: 200 the answer must carry the values the tool returned/u);
  // Refused once, then unreachable on the retry in place: an outage, retried as one.
  const unreachable = await run(() => ({ ok: false, requests: [call(429), call(undefined)], error: { kind: 'Network', subkind: 'Other', message: 'fetch failed' } }));
  assert.deepEqual([unreachable.disposition, unreachable.attempts.length], ['sdk-failure', 2]);
  // Called once more than the Group retries in place: the engine's fault, though every call was a rate limit.
  const beyond = await run(() => ({ ok: false, requests: Array.from({ length: bound + 1 }, () => call(429)), error: { kind: 'Provider', subkind: 'RateLimited', message: 'status 429' } }));
  assert.deepEqual([beyond.disposition, beyond.attempts.length], ['qualification-failure', 1]);
  assert.match(beyond.error.message, /dispatch bound/u);
});
