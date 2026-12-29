import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, test, vi } from 'vitest';
import { closeConsumers, consume, runIsolatedTasks, validateCaseManifest } from './parity.mjs';

let directory;
let environment;
const childPids = new Set();

for (const language of ['typescript', 'python', 'rust']) test(`${language} opt-in transport capture preserves exact JSON and SSE without exposing response headers`, async () => {
  const fixture = { id: 'resp_capture', model: 'fixture-native', status: 'completed', output: [{ type: 'message', id: 'message_capture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'READY λ', annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 } };
  const json = JSON.stringify(fixture);
  const sse = `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', sequence_number: 0, response: fixture })}\n\n`;
  const command = (stream, capture) => ({
    credentials: { FIXTURE_KEY: 'obvious-fixture-key' },
    coreProvider: { providerId: 'openai', dialect: 'openai.responses', model: 'fixture-native', origin: 'https://api.openai.com', credential: 'FIXTURE_KEY' },
    operation: stream ? 'responses.stream' : 'responses.create', input: { model: 'fixture-native', input: 'ready', store: false },
    captureNativeResponse: capture,
    fixtures: [{ text: stream ? sse : json, headers: { 'content-type': stream ? 'text/event-stream' : 'application/json', 'x-request-id': 'capture-correlation', 'set-cookie': 'never-record-cookie' } }],
  });
  for (const stream of [false, true]) {
    const ordinary = await consume(language, command(stream, false), process.env);
    assert.equal(ordinary.ok, true, JSON.stringify(ordinary.error));
    assert.equal(ordinary.requests[0].nativeResponse, undefined);
    const captured = await consume(language, command(stream, true), process.env);
    assert.equal(captured.ok, true, JSON.stringify(captured.error));
    assert.deepEqual(captured.requests[0].nativeResponse, { status: 200, headers: { 'content-type': stream ? 'text/event-stream' : 'application/json', 'x-request-id': 'capture-correlation' }, text: stream ? sse : json, complete: true });
    assert.equal(JSON.stringify(captured).includes('never-record-cookie'), false);
  }
});

test('consumers capture negotiated gzip JSON and SSE across transport byte boundaries', async () => {
  const response = { id: 'resp_gzip', model: 'fixture-native', status: 'completed', output: [{ type: 'message', id: 'message_gzip', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'READY λ', annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 } };
  let expected;
  let encoded;
  const server = createServer(async (request, reply) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const stream = JSON.parse(Buffer.concat(chunks).toString('utf8')).stream === true;
    expected = stream ? `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', sequence_number: 0, response })}\n\n` : JSON.stringify(response);
    encoded = request.headers['accept-encoding']?.includes('gzip') === true;
    const compressed = encoded ? gzipSync(expected) : Buffer.from(expected);
    reply.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json', ...(encoded ? { 'content-encoding': 'gzip' } : {}), 'x-request-id': 'gzip-correlation', 'set-cookie': 'never-record-cookie' });
    for (let offset = 0; offset < compressed.length; offset += 3) {
      reply.write(compressed.subarray(offset, offset + 3));
      await new Promise((resolve) => setImmediate(resolve));
    }
    reply.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    for (const language of ['typescript', 'python', 'rust']) for (const streamed of [false, true]) for (const captureNativeResponse of [false, true]) {
      const output = await consume(language, {
        credentials: { FIXTURE_KEY: 'obvious-local-fixture-key' }, live: true, captureNativeResponse,
        coreProvider: { providerId: 'openai', dialect: 'openai.responses', model: 'fixture-native', origin, credential: 'FIXTURE_KEY', headers: { 'accept-encoding': 'gzip' } },
        operation: streamed ? 'responses.stream' : 'responses.create', input: { model: 'fixture-native', input: 'ready', store: false },
      });
      assert.equal(output.ok, true, `${language}: ${JSON.stringify(output.error)}`);
      assert.equal(encoded, true, `${language} must exercise negotiated gzip decoding`);
      if (captureNativeResponse) assert.deepEqual(output.requests[0].nativeResponse, { status: 200, headers: { 'content-type': streamed ? 'text/event-stream' : 'application/json', 'x-request-id': 'gzip-correlation' }, text: expected, complete: true }, language);
      else assert.equal(output.requests[0].nativeResponse, undefined);
      assert.equal(JSON.stringify(output).includes('never-record-cookie'), false);
    }
  } finally { await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
});

test('the reference consumer changes the public factory when core provider authority changes', async () => {
  const credentials = { FIRST_KEY: 'fixture-first', SECOND_KEY: 'fixture-second' };
  const first = await consume('typescript', {
    credentials, coreProvider: { providerId: 'openai', dialect: 'openai.responses', model: 'fixture-native', origin: 'https://api.openai.com', credential: 'FIRST_KEY' },
    operation: 'responses.create', input: { model: 'fixture-native', input: 'ready', store: false },
    fixtures: [{ json: { id: 'response-first', model: 'fixture-native', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }],
  });
  assert.equal(first.ok, true, JSON.stringify(first.error));
  const second = await consume('typescript', {
    credentials, coreProvider: { providerId: 'anthropic', dialect: 'anthropic.messages', model: 'fixture-native', origin: 'https://api.anthropic.com', credential: 'SECOND_KEY' },
    operation: 'responses.create', input: { model: 'fixture-native', input: 'ready', maxOutputTokens: 64 },
    fixtures: [{ json: { id: 'response-second', type: 'message', model: 'fixture-native', role: 'assistant', content: [{ type: 'text', text: 'ready' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } } }],
  });
  assert.equal(second.ok, true, JSON.stringify(second.error));
  assert.equal(new URL(second.requests[0].url).origin, 'https://api.anthropic.com');
  assert.equal(second.result.responses[0].provider, 'anthropic');
});

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'sdk-consumer-'));
  const executable = join(directory, 'immutable-consumer.mjs');
  await writeFile(executable, `#!${process.execPath}
import { createInterface } from 'node:readline';
let invocation = 0;
createInterface({ input: process.stdin }).on('line', line => {
  const received = JSON.parse(line);
  if (received.hold) return;
  process.stdout.write(JSON.stringify({ pid: process.pid, executable: process.argv[1], invocation: ++invocation, received }) + '\\n');
});
`, { mode: 0o755 });
  const engineExecutable = join(directory, 'immutable-engine-consumer.mjs');
  await copyFile(executable, engineExecutable);
  environment = { ...process.env, TOKEDEX_SDK_RUST_CONSUMER: executable, TOKEDEX_ENGINE_RUST_CONSUMER: engineExecutable };
});

afterAll(async () => {
  closeConsumers();
  // A failing run can orphan a replacement consumer, so kill every one seen.
  for (const pid of childPids) {
    try { process.kill(pid); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  await rm(directory, { recursive: true, force: true });
});

async function fakeConsume(input, env = environment) {
  const output = await consume('rust', input, env);
  childPids.add(output.pid);
  return output;
}

test('native consumer sessions leave SDK deadlines to the child', async () => {
  const schedule = vi.spyOn(globalThis, 'setTimeout');
  try {
    const output = await fakeConsume({ timeoutMs: 180_000, calls: [
      { operation: 'tools.stream', timeoutMs: 20_000 },
      { operation: 'responses.create' },
    ] });
    assert.deepEqual(output.received.calls.map(({ timeoutMs }) => timeoutMs), [20_000, 180_000]);
    assert.equal(schedule.mock.calls.length, 0);
  } finally { schedule.mockRestore(); }
});

test('invalid SDK deadlines reject before dispatch', async () => {
  for (const timeoutMs of [0, -1, 1.5, NaN, Infinity, '100', 2_147_483_648]) {
    await assert.rejects(fakeConsume({ operation: 'responses.create', timeoutMs }), RangeError);
  }
  await assert.rejects(fakeConsume({ calls: [
    { operation: 'responses.create' }, { operation: 'responses.create', timeoutMs: -1 },
  ] }), RangeError);
});

for (const operation of ['tools.run', 'tools.stream']) test(`Python qualification stops ${operation} after three generations`, async () => {
  const model = 'fixture-run-model';
  const fixtures = Array.from({ length: 10 }, (_, index) => {
    const response = {
      id: `completion-${index}`, object: 'chat.completion', model,
      choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [
        { id: `call-${index}`, type: 'function', function: {
          name: 'lookup', arguments: JSON.stringify({ key: 'qualification' }),
        } },
      ] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    };
    if (operation === 'tools.run') return { json: response };
    const chunk = { id: response.id, object: 'chat.completion.chunk', model };
    return { text: [
      { ...chunk, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [
        { index: 0, ...response.choices[0].message.tool_calls[0] },
      ] }, finish_reason: null }] },
      { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      { ...chunk, choices: [], usage: response.usage },
    ].map((packet) => `data: ${JSON.stringify(packet)}\n\n`).join('') + 'data: [DONE]\n\n' };
  });
  const output = await consume('python', {
    operation, customModels: [{ model, baseUrl: 'https://fixture.invalid' }],
    input: { model, prompt: 'Keep looking up qualification.', maxOutputTokens: 64 }, fixtures,
  });
  assert.equal(output.ok, true, JSON.stringify(output.error));
  assert.equal(output.requests.length, 3, operation);
  assert.ok(JSON.stringify(output.result).includes('max_steps'), operation);
});

test('stopping a call closes its provider connection in every language, and the next call works', async () => {
  let arrived;
  let answering = false;
  const server = createServer((request, reply) => {
    if (answering) {
      reply.writeHead(200, { 'content-type': 'application/json' });
      reply.end(JSON.stringify({ id: 'resp_next', model: 'fixture-native', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }));
    } else arrived(new Promise((resolve) => { reply.on('close', resolve); }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const command = { credentials: { FIXTURE_KEY: 'obvious-local-fixture-key' }, live: true, timeoutMs: 600_000,
      coreProvider: { providerId: 'openai', dialect: 'openai.responses', model: 'fixture-native', origin, credential: 'FIXTURE_KEY' },
      operation: 'responses.create', input: { model: 'fixture-native', input: 'ready', store: false } };
    for (const language of ['typescript', 'python', 'rust']) {
      answering = false;
      const request = new Promise((resolve) => { arrived = (closed) => resolve({ closed }); });
      const stop = new AbortController();
      const outcome = consume(language, command, process.env, { signal: stop.signal }).then(({ ok }) => ok, (error) => error.message);
      const { closed } = await request;
      stop.abort(new Error('stopped'));
      await closed;
      assert.equal(await outcome, language === 'typescript' ? false : 'stopped', language);
      await assert.rejects(consume(language, command, process.env, { signal: stop.signal }), /stopped/u, `${language}: no call starts once stopped`);
      answering = true;
      const next = await consume(language, command, process.env, { signal: new AbortController().signal });
      assert.equal(next.ok, true, `${language}: ${JSON.stringify(next.error)}`);
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('an old child closing cannot remove the replacement consumer session', async () => {
  const pending = fakeConsume({ operation: 'fixture-hang', hold: true });
  const rejected = assert.rejects(pending, /SDK consumer exited|consumer replaced/u);
  const replacementEnvironment = { ...environment };
  const first = await fakeConsume({ operation: 'fixture-replacement' }, replacementEnvironment);
  await rejected;
  const second = await fakeConsume({ operation: 'fixture-reused' }, replacementEnvironment);
  assert.equal(second.pid, first.pid, 'the replacement must stay registered after the old close');
  assert.equal(second.invocation, first.invocation + 1);
});

test('parallel workflows keep native sessions isolated and preserve the complete serial outcome set', async () => {
  const workerURL = new URL(`file://${join(directory, 'replay-worker.mjs')}`);
  await writeFile(workerURL, `
import { parentPort, workerData } from 'node:worker_threads';
import { closeConsumers, consume } from ${JSON.stringify(new URL('./parity.mjs', import.meta.url).href)};
parentPort.on('message', async (message) => {
  if (message.type === 'stop') { closeConsumers(); parentPort.close(); return; }
  const first = await consume('rust', { operation: 'first', workflow: message.task.id }, workerData.configuration.environment);
  await new Promise(resolve => setTimeout(resolve, 20));
  const second = await consume('rust', { operation: 'second', workflow: message.task.id }, workerData.configuration.environment);
  parentPort.postMessage({ type: 'result', index: message.index, seconds: 0,
    output: { results: [{ id: message.task.id, passed: first.pid === second.pid && second.invocation === first.invocation + 1,
      pid: first.pid, workflow: second.received.workflow }] } });
});

parentPort.postMessage({ type: 'ready' });
`);
  const tasks = Array.from({ length: 8 }, (_, index) => ({ kind: 'fixture', id: `workflow-${index}` }));
  const config = { configuration: { environment }, workerURL };
  const serial = await runIsolatedTasks(tasks, { ...config, workers: 1 });
  const parallel = await runIsolatedTasks(tasks, { ...config, workers: 4 });
  const outcomes = (outputs) => outputs.flatMap((output) => output.results);
  for (const output of [...outcomes(serial), ...outcomes(parallel)]) childPids.add(output.pid);
  assert.deepEqual(outcomes(parallel).map(({ id, passed, workflow }) => ({ id, passed, workflow })), outcomes(serial).map(({ id, passed, workflow }) => ({ id, passed, workflow })));
  assert.ok(outcomes(parallel).every((result) => result.passed));
  assert.equal(new Set(outcomes(serial).map((result) => result.pid)).size, 1);
  assert.equal(new Set(outcomes(parallel).map((result) => result.pid)).size, 4, 'four workers own four native processes');
  assert.equal(validateCaseManifest(tasks.map((task) => task.id), { results: outcomes(parallel) }).observed, tasks.length);
});
