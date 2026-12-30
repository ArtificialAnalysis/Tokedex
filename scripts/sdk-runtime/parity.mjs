import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { singletonQualificationAuthority, repositoryRoot } from './authority.mjs';
import { runAdvanced } from './advanced.mjs';
import { runContracts } from './contracts.mjs';
import { generatedClockFields } from './compare.mjs';
import { nativeFixture, responseText, streamText } from './fixtures.mjs';
import { createConsumer } from './typescript-consumer.mjs';
import { createConsumer as createEngineConsumer } from './engine-consumer.mjs';
import { pythonConsumerPath, rustConsumerPath, rustEngineConsumerPath } from './provenance.mjs';

const nativeSessions = new Map();

function consumerCommand(input) {
  const timeoutMs = input.timeoutMs ?? 120_000;
  const checkTimeout = (value) => {
    if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) throw new RangeError('consumer timeoutMs must be a positive integer within the timer range');
    return value;
  };
  checkTimeout(timeoutMs);
  const batchKey = input.independentCalls === undefined ? 'calls' : 'independentCalls';
  const calls = (input[batchKey] ?? [input]).map((call) => ({ ...call, timeoutMs: checkTimeout(call.timeoutMs ?? timeoutMs) }));
  return { ...input, timeoutMs, ...(input[batchKey] === undefined ? {} : { [batchKey]: calls }) };
}

function rejectNativeSession(language, session, error) {
  if (nativeSessions.get(language) === session) nativeSessions.delete(language);
  const pending = session.pending;
  session.pending = undefined;
  pending?.reject(error);
}

/**
 * Reuse process schema caches; route canonical proofs to internal engine consumers.
 * A consumer process takes one command at a time; concurrent callers pass
 * distinct `slot`s, each with a process of its own. Aborting `signal` cancels
 * the call and its provider request: a consumer process takes no cancellation,
 * so its call rejects, it is killed, and the next call starts another.
 * With native capture, onTransport receives phase and request index before the
 * final result. These messages survive a deadline that kills a stalled child.
 */
export async function consume(language, input, environment = process.env, { slot = 0, signal } = {}) {
  const command = consumerCommand(input);
  signal?.throwIfAborted();
  const internal = command.coreProvider !== undefined || (command.independentCalls ?? command.calls ?? [command]).every((call) => /^(?:responses|chat)\.(?:create|stream)$/u.test(call.operation));
  if (language === 'typescript') return (internal ? createEngineConsumer : createConsumer)(command)(signal === undefined ? command : { ...command, signal });
  const sessionKey = `${language}:${internal ? 'engine' : 'sdk'}:${slot}`;
  let session = nativeSessions.get(sessionKey);
  if (session === undefined || session.environment !== environment) {
    session?.child.kill();
    const executable = language === 'python'
      ? [pythonConsumerPath(environment), '-I', fileURLToPath(new URL(`../../python/scripts/${internal ? 'engine' : 'sdk'}_consumer.py`, import.meta.url))]
      : [(internal ? rustEngineConsumerPath : rustConsumerPath)(environment)];
    const child = spawn(executable[0], executable.slice(1), { cwd: repositoryRoot, env: environment, stdio: ['pipe', 'pipe', 'pipe'] });
    if (!isMainThread && workerData?.sdkReplay) parentPort.postMessage({ type: 'consumer', pid: child.pid });
    session = { child, environment, pending: undefined, stderr: '' };
    nativeSessions.set(sessionKey, session);
    const active = session;
    child.stderr.on('data', (data) => { active.stderr = (active.stderr + data.toString('utf8')).slice(-4000); });
    const reject = (error) => rejectNativeSession(sessionKey, active, error);
    child.on('error', reject);
    child.on('close', (code) => reject(new Error(`${language} SDK consumer exited ${code}: ${active.stderr}`)));
    child.stdin.on('error', reject);
    createInterface({ input: child.stdout }).on('line', (line) => {
      const pending = active.pending;
      if (!pending) { reject(new Error(`${language} SDK consumer emitted an unsolicited result`)); return; }
      let result;
      try { result = JSON.parse(line); }
      catch { reject(new Error(`${language} SDK consumer emitted invalid JSON`)); child.kill(); return; }
      if (result?.transportProgress !== undefined) {
        const { transportProgress, index } = result;
        if (!pending.onTransport || !['dispatch', 'response', 'waiting', 'progress', 'complete', 'interrupted'].includes(transportProgress)
          || !Number.isSafeInteger(index) || index < 0) {
          reject(new Error(`${language} SDK consumer emitted invalid transport progress`));
          child.kill();
          return;
        }
        try { pending.onTransport(transportProgress, index); }
        catch (error) { reject(error); child.kill(); }
        return;
      }
      active.pending = undefined;
      pending.resolve(result);
    });
  }
  if (session.pending !== undefined) throw new Error(`${language} consumer calls must be serialized`);
  return new Promise((resolve, reject) => {
    const stop = () => {
      rejectNativeSession(sessionKey, session, signal.reason);
      session.child.kill();
    };
    const settling = (settle) => (value) => { signal?.removeEventListener('abort', stop); settle(value); };
    const onTransport = command.captureNativeResponse === true ? command.onTransport : undefined;
    session.pending = { resolve: settling(resolve), reject: settling(reject), onTransport };
    signal?.addEventListener('abort', stop, { once: true });
    session.child.stdin.write(`${JSON.stringify(onTransport ? { ...command, transportProgress: true } : command)}\n`);
  });
}

export function closeConsumers() {
  for (const { child } of nativeSessions.values()) child.stdin.end();
  nativeSessions.clear();
}

function validateSuccess(cell, streamed, operation, output) {
  assert.equal(output.ok, true, JSON.stringify(output.error));
  assert.equal(output.requests.length, 1, 'singleton qualification permits exactly one dispatch');
  const sent = output.requests[0];
  assert.equal(sent.method, 'POST', 'native generation uses POST');
  if (cell.dialect === 'google.generate-content') {
    assert.ok(decodeURIComponent(sent.url).includes(`/models/${cell.upstreamModelId}:`), 'Google model path must name selected deployment');
  } else assert.equal(sent.body.model, cell.upstreamModelId, 'native request must name selected deployment');
  if (streamed) {
    const events = output.result;
    assert.ok(Array.isArray(events) && events.length > 0, 'stream must publish events');
    if (operation === 'responses.stream') {
      assert.equal(streamText(events), 'ready λ');
      const terminals = events.filter((event) => ['response.completed', 'response.failed', 'response.incomplete'].includes(event.type));
      assert.equal(terminals.length, 1, 'stream must finish exactly once');
      assert.equal(terminals[0].type, 'response.completed');
      assert.equal(responseText(terminals[0].response), 'ready λ');
      assert.equal(terminals[0].response.usage?.totalTokens, 5);
    } else {
      assert.equal(events.map((event) => event.text ?? '').join(''), 'ready λ');
    }
  } else if (operation === 'responses.create') {
    assert.equal(output.result.status, 'completed');
    assert.equal(responseText(output.result), 'ready λ');
    assert.equal(output.result.usage?.totalTokens, 5);
  } else assert.equal(output.result.text, 'ready λ');
}

async function runPartition({ authority, cells, inventory, credentials, languages, storage, sections, operationMap }) {
  const sourceAuthorityDigest = authority.contentDigest;
  const baseScope = sections.includes('base');
  if (baseScope) {
    assert.equal(inventory.length, 1, 'a base scope contains one complete singleton workflow');
    authority = singletonQualificationAuthority(authority, inventory[0]);
  }
  const inputAuthority = {
    sourceAuthorityDigest,
    authorityDigest: authority.contentDigest,
    scope: baseScope ? 'singleton-base-dependency-closure' : 'full-source-authority',
    ...(baseScope ? {
      groupIds: authority.deploymentGroups.map((group) => group.groupId),
      deploymentIds: authority.deployments.map((deployment) => deployment.deploymentId),
    } : {}),
  };
  const results = [];
  const referenceDiscrepancies = [];
  if (sections.includes('negative') && languages.includes('typescript')) {
    for (const dialect of new Set(inventory.map((cell) => cell.dialect))) {
      const cell = inventory.find((cell) => cell.dialect === dialect);
      if (cell.referenceAlias === undefined) continue;
      const output = await consume('typescript', { authority, credentials, operation: 'responses.create', input: { model: cell.alias, input: 'Reply ready.', store: false }, fixtures: [nativeFixture(cell, false)] });
      validateSuccess(cell, false, 'responses.create', output);
      results.push({ id: `typescript/reference-native-dialect/${dialect}`, passed: true, request: output.requests[0], result: output.result, generatedClockFields: generatedClockFields(cell.dialect, [nativeFixture(cell, false)]) });
    }
  }
  for (const cell of sections.includes('base') ? inventory : []) {
    const operations = operationMap[cell.deploymentId];
    for (const operation of operations) {
      const streamed = operation.endsWith('.stream');
      const input = operation.startsWith('chat.')
        ? { model: cell.alias, messages: [{ role: 'user', content: 'Reply ready.' }] }
        : { model: cell.alias, input: 'Reply ready.', store: false };
      for (const language of languages) {
        const identifier = `${language}/${cell.deploymentId}/${operation}`;
        try {
          const referenceControl = cell.referenceAlias !== undefined;
          const requestInput = referenceControl ? { ...input, model: cell.referenceAlias } : input;
          const command = { authority, credentials, operation, input: requestInput, fixtures: [nativeFixture(cell, streamed)] };
          const output = await consume(language, command);
          validateSuccess(cell, streamed, operation, output);
          results.push({ id: identifier, passed: true, ...(referenceControl ? { referenceControl: true } : {}), request: output.requests[0], result: output.result, generatedClockFields: generatedClockFields(cell.dialect, [nativeFixture(cell, streamed)]) });
          if (referenceControl) {
            const native = await consume(language, { authority, credentials, operation, input, fixtures: [nativeFixture(cell, streamed)] });
            validateSuccess(cell, streamed, operation, native);
            results.push({ id: `${language}/${cell.deploymentId}/native-alias.${operation}`, passed: true, request: native.requests[0], result: native.result, generatedClockFields: generatedClockFields(cell.dialect, [nativeFixture(cell, streamed)]) });
          }
        } catch (error) {
          results.push({ id: identifier, passed: false, error: error.message });
          process.stderr.write(`FAIL ${identifier}: ${error.message.slice(0, 400)}\n`);
        }
      }
    }
    process.stdout.write(`checked ${cell.deploymentId}\n`);
  }
  const inventedAuthority = JSON.parse(await readFile(new URL('../../conformance/sdk-runtime/generic-authority.v1.json', import.meta.url), 'utf8'));
  // Validate the no-egress contract through the same public constructors/calls.
  for (const language of sections.includes('negative') ? languages : []) {
    for (const [name, input, suppliedCredentials, suppliedAuthority = authority] of [
      ['unknown-model', { model: 'fixture-unserved-model', input: 'hello' }, credentials],
      ['missing-credentials', { model: inventory[0].alias, input: 'hello' }, {}],
      ['self-sealed-uninstalled-facts', {model:'fixture-alpha',input:'hello'}, credentials, inventedAuthority],
    ]) {
      try {
        const output = await consume(language, { authority: suppliedAuthority, credentials: suppliedCredentials, operation: 'responses.create', input, fixtures: [] });
        assert.equal(output.ok, false, 'refused call must fail');
        assert.equal(output.requests.length, 0, 'refusal must precede HTTP dispatch');
        results.push({ id: `${language}/${name}`, passed: true });
      } catch (error) { results.push({ id: `${language}/${name}`, passed: false, error: error.message }); }
    }
  }
  const advanced = sections.includes('advanced')
    ? await runAdvanced({ authority, cells: inventory, credentials, languages, consume, storage })
    : { results: [], unsupportedScenarios: [] };
  results.push(...advanced.results);
  return { results, referenceDiscrepancies, unsupportedScenarios: advanced.unsupportedScenarios, inputAuthority };
}

/** Every declared case needs exactly one explicit outcome, including refusals. */
export function validateCaseManifest(expectedCaseIds, { results, referenceDiscrepancies = [], unsupportedScenarios = [] }) {
  assert.equal(new Set(expectedCaseIds).size, expectedCaseIds.length, 'the expected case manifest repeats an ID');
  const expected = new Set(expectedCaseIds);
  const seen = new Set();
  for (const [classification, records] of Object.entries({ results, referenceDiscrepancies, unsupportedScenarios })) {
    for (const record of records) {
      assert.ok(expected.has(record.id), `unexpected ${classification} case ${record.id}`);
      assert.ok(!seen.has(record.id), `duplicate case ${record.id}`);
      if (classification === 'unsupportedScenarios') assert.equal(record.disposition, 'not-supported-by-installed-authority', 'unsupported cases require an explicit authority disposition');
      if (classification === 'results') assert.equal(typeof record.passed, 'boolean', `case ${record.id} lacks an outcome`);
      seen.add(record.id);
    }
  }
  const missing = expectedCaseIds.filter((id) => !seen.has(id));
  assert.deepEqual(missing, [], `missing cases: ${missing.join(', ')}`);
  return { expected: expected.size, observed: seen.size, unsupported: unsupportedScenarios.length, referenceDiscrepancies: referenceDiscrepancies.length + results.filter((record) => record.referenceDiscrepancy !== undefined).length };
}

/** Workers own their processes and mutable SDK state; complete workflows stay together. */
export async function runIsolatedTasks(tasks, { workers = 4, configuration = {}, workerURL = new URL(import.meta.url), onResult = () => {} } = {}) {
  assert.ok(Number.isSafeInteger(workers) && workers > 0 && workers <= 16, 'workers must be an integer from 1 to 16');
  if (tasks.length === 0) return [];
  const active = new Set();
  const children = new Set();
  const ready = new Set();
  const outputs = new Array(tasks.length);
  let next = 0;
  let completed = 0;
  try {
    await new Promise((resolve, reject) => {
      const assign = (worker) => {
        if (next === tasks.length) { worker.stopping = true; worker.postMessage({ type: 'stop' }); return; }
        worker.taskIndex = next++;
        worker.postMessage({ type: 'task', index: worker.taskIndex, task: tasks[worker.taskIndex] });
      };
      for (let slot = 0; slot < Math.min(workers, tasks.length); slot++) {
        const worker = new Worker(workerURL, { execArgv: [], workerData: { sdkReplay: true, entryPoint: workerURL.href, slot, configuration } });
        active.add(worker);
        worker.on('error', reject);
        worker.on('exit', (code) => {
          active.delete(worker);
          if (code !== 0 || !worker.stopping) reject(new Error(`replay worker ${slot} exited before completing its workflow (${code})`));
          else if (active.size === 0) resolve();
        });
        worker.on('message', (message) => {
          try {
            if (message.type === 'consumer') { children.add(message.pid); return; }
            if (message.type === 'ready') {
              ready.add(worker);
              if (ready.size === Math.min(workers, tasks.length)) for (const prepared of ready) assign(prepared);
              return;
            }
            if (message.type === 'failure') throw new Error(`replay worker ${slot}: ${message.error}`);
            assert.equal(message.type, 'result', 'unexpected replay worker message');
            assert.equal(message.index, worker.taskIndex, 'worker returned another workflow');
            assert.equal(outputs[message.index], undefined, 'worker repeated a workflow');
            outputs[message.index] = { ...message.output, timing: { task: tasks[message.index].kind, index: message.index, worker: slot, seconds: message.seconds, ...(message.output.inputAuthority === undefined ? {} : { inputAuthority: message.output.inputAuthority }) } };
            completed++;
            worker.taskIndex = undefined;
            onResult(outputs[message.index]);
            assign(worker);
          } catch (error) { reject(error); }
        });
      }
    });
  } finally {
    await Promise.all([...active].map((worker) => worker.terminate()));
    for (const pid of children) {
      try { process.kill(pid); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  }
  return outputs;
}

if (!isMainThread && workerData?.sdkReplay && workerData.entryPoint === import.meta.url) {
  parentPort.on('message', async (message) => {
    if (message.type === 'stop') { closeConsumers(); parentPort.close(); return; }
    const started = performance.now();
    try {
      const options = { ...workerData.configuration, cells: message.task.inventory };
      const output = message.task.kind === 'contracts'
        ? await runContracts({ ...options, partition: message.task.partition, consume })
        : await runPartition({ ...workerData.configuration, inventory: message.task.inventory, sections: [message.task.kind] });
      parentPort.postMessage({ type: 'result', index: message.index, output, seconds: (performance.now() - started) / 1000 });
    } catch (error) { parentPort.postMessage({ type: 'failure', error: error.stack ?? error.message }); closeConsumers(); parentPort.close(); }
  });
  parentPort.postMessage({ type: 'ready' });
}
