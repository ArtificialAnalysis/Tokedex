import assert from 'node:assert/strict';
import { test } from 'vitest';
import { fixtureCredentials, qualificationAuthority } from './authority.mjs';
import { contractCaseIds, prepareContractRunner, runContracts } from './contracts.mjs';
import { consume, closeConsumers } from './parity.mjs';
import { placeholderSlotValue } from '../../typescript/packages/provider-configuration/dist/tenant-slots.js';

const shape = (deployment) => JSON.stringify([deployment.providerId, Object.entries(deployment.slots).sort(([a], [b]) => a.localeCompare(b))]);

test('Rust templated-host contracts measure serving and reject the former readiness refusal', async () => {
  const { authority, cells } = await qualificationAuthority();
  // The Messages reasoning cases are prepared once; each host below selects its own.
  const configuration = { authority, cells, credentials: fixtureCredentials(authority, 'fixture-key'), scenarioPrefix: 'messages-reasoning/' };
  const measure = prepareContractRunner({ ...configuration, languages: ['typescript', 'rust'] });
  const measureRust = prepareContractRunner({ ...configuration, languages: ['rust'] });
  // Templated hosts with a static key that the contract corpus covers; a host that signs each request reads
  // companions this regression does not cover, and a Chat host has no Messages reasoning scenario (the parity corpus covers it).
  const templated = authority.deployments.filter((deployment) => Object.keys(deployment.slots ?? {}).length > 0
    && !deployment.operations.some((operation) => operation.authProfile?.type === 'aws-sigv4')
    && measureRust.caseIds.some((id) => id.startsWith(`rust/contracts/messages-reasoning/${deployment.deploymentId}/`)))
    // One host per provider and slot shape: the regression is in filling a slot into the URL, which hosts sharing a shape do alike.
    .filter((deployment, index, all) => all.findIndex((other) => shape(other) === shape(deployment)) === index);
  assert.ok(templated.length > 0, 'installed templated authority supplies the regression boundary');
  try {
    for (const deployment of templated) {
      const scenarioPrefix = `messages-reasoning/${deployment.deploymentId}/`;
      const baseline = await measure({ scenarioPrefix, consume });
      assert.deepEqual(baseline.results.filter((result) => !result.passed).map(({ id, error }) => ({ id, error })), []);
      assert.deepEqual(baseline.results.map(({ id }) => id), baseline.expectedCaseIds);
      const rust = baseline.results.filter(({ id }) => id.startsWith('rust/'));
      assert.ok(rust.length > 0);
      for (const row of rust) {
        assert.equal(row.deferred, undefined);
        assert.equal(row.ok, true);
        assert.equal(row.requests.length, 1);
        for (const slot of Object.values(deployment.slots)) assert.ok(row.requests[0].url.includes(placeholderSlotValue(slot)));
      }
      const refusal = await measureRust({ scenarioPrefix, consume: async () => ({
        ok: false, requests: [], error: { kind: 'NotFound', message: 'no compatible deployment with available credentials' },
      }) });
      assert.deepEqual(refusal.results.filter((result) => !result.passed).map(({ id }) => id), rust.map(({ id }) => id));
    }
  } finally { closeConsumers(); }
});

test('standalone reviewed factories enforce their native endpoint and token convention', async () => {
  const { authority, cells } = await qualificationAuthority();
  const configuration = { authority, cells, credentials: {}, languages: ['typescript'], scenarioPrefix: 'standalone-reviewed-host/' };
  const expected = contractCaseIds(configuration);
  assert.ok(expected.some((id) => id.endsWith('/responses.create')));
  assert.ok(expected.some((id) => id.endsWith('/responses.stream')));
  assert.deepEqual(contractCaseIds({ ...configuration, scenarioPrefix: undefined }).filter((id) => id.includes('/standalone-reviewed-host/')), expected);
  const recorded = [];
  try {
    const baseline = await runContracts({ ...configuration, consume: async (language, command) => {
      const output = await consume(language, command);
      recorded.push(structuredClone(output));
      return output;
    } });
    assert.deepEqual(baseline.results.filter((result) => !result.passed).map(({ id, error }) => ({ id, error })), []);
    assert.deepEqual(baseline.results.map(({ id }) => id), expected);
    for (const mutate of [
      (output) => { output.requests[0].method = 'GET'; },
      (output) => { output.requests[0].url = 'https://fixture-wrong.invalid/v1/chat/completions'; },
      (output) => { output.requests[0].url += '/wrong'; },
      (output) => { delete output.requests[0].body.max_tokens; delete output.requests[0].body.max_completion_tokens; },
      (output) => { output.requests.push(structuredClone(output.requests[0])); },
      (output) => { output.result.responses[0].output[0].content[0].text = 'wrong answer'; },
    ]) {
      let position = 0;
      const report = await runContracts({ ...configuration, consume: async () => {
        const output = structuredClone(recorded[position]);
        if (position++ === 0) mutate(output);
        return output;
      } });
      assert.deepEqual(report.results.filter((result) => !result.passed).map(({ id }) => id), [expected[0]]);
    }
  } finally { closeConsumers(); }
});

test('Google terminal measurement rejects silent promotion of a failed tool turn', async () => {
  const { authority, cells } = await qualificationAuthority();
  const measure = prepareContractRunner({ authority, cells, credentials: fixtureCredentials(authority, 'fixture-key'), languages: ['typescript'], scenarioPrefix: 'google-tool-terminal/' });
  const recorded = [];
  try {
    const baseline = await measure({ consume: async (language, command) => {
      const output = await consume(language, command);
      recorded.push(structuredClone(output));
      return output;
    } });
    assert.deepEqual(baseline.results.filter((result) => !result.passed).map(({ id, error }) => ({ id, error })), []);
    assert.deepEqual(baseline.results.map(({ id }) => id), baseline.expectedCaseIds);
    for (const [index, row] of baseline.results.entries()) {
      if (!row.id.includes('/MALFORMED_FUNCTION_CALL/')) continue;
      for (const field of ['status', 'reason', 'terminal']) {
        const output = structuredClone(recorded[index]);
        const terminal = Array.isArray(output.result) ? output.result.find((event) => event.event?.type === 'response.failed')?.event : undefined;
        const response = terminal?.response ?? output.result.responses[0];
        if (field === 'status') response.status = 'completed';
        else if (field === 'reason') response.termination.reason = 'tool_calls';
        else if (terminal !== undefined) terminal.type = 'response.completed';
        else response.termination.nativeReason = 'STOP';
        const measured = await measure({ scenarioPrefix: row.id.slice('typescript/contracts/'.length), consume: async () => output });
        assert.deepEqual(measured.results.filter((result) => !result.passed).map(({ id }) => id), [row.id]);
      }
    }
  } finally { closeConsumers(); }
});

test('independent retry commands start with the authored deployment order', async () => {
  const { authority, cells } = await qualificationAuthority();
  const configuration = { authority, cells, credentials: fixtureCredentials(authority, 'fixture-key'), languages: ['typescript'], scenarioPrefix: 'protocol-errors/compiled-retry/' };
  try {
    const report = await runContracts({ ...configuration, consume });
    assert.deepEqual(report.results.filter((result) => !result.passed).map(({ id, error }) => ({ id, error })), []);
    assert.deepEqual(report.results.map(({ id }) => id), report.expectedCaseIds);
  } finally { closeConsumers(); }
});

test('public contract measurement rejects wrong deployments, outputs and dispatch counts', async () => {
  const { authority, cells } = await qualificationAuthority();
  const measure = prepareContractRunner({ authority, cells, credentials: fixtureCredentials(authority, 'fixture-key'), languages: ['typescript'] });
  const fidelityCase = measure.caseIds.find((id) => id.includes('/contracts/fidelity/'));
  assert.ok(fidelityCase);
  const measured = { scenarioPrefix: fidelityCase.slice('typescript/contracts/'.length) };
  const executions = [];
  try {
    const baseline = await measure({ ...measured, consume: async (language, command) => {
      const output = await consume(language, command);
      executions.push(structuredClone(output));
      return output;
    } });
    assert.deepEqual(baseline.results.filter((result) => !result.passed).map(({ id, error }) => ({ id, error })), []);
    assert.deepEqual(baseline.results.map(({ id }) => id), baseline.expectedCaseIds);
    const index = baseline.results.findIndex((result) => result.contract === 'router.fidelity-precedence' && !Array.isArray(result.result));
    assert.ok(index >= 0, 'the runtime inventory includes a buffered fidelity call');
    for (const mutate of [
      (output) => { output.requests[0].body.model = 'fixture-wrong-deployment'; },
      (output) => { output.result.output[0].content[0].text = 'wrong answer'; },
      (output) => { output.requests.push(structuredClone(output.requests[0])); },
    ]) {
      let position = 0;
      const report = await measure({ ...measured, consume: async () => {
        const output = structuredClone(executions[position]);
        if (position++ === index) mutate(output);
        return output;
      } });
      assert.deepEqual(report.results.filter((result) => !result.passed).map(({ id }) => id), [baseline.expectedCaseIds[index]]);
    }
    const protocolOutputs = [];
    const protocolResults = [];
    for (const scenarioPrefix of [
      'protocol-errors/openai-status-first/openai.chat-completions/responses.create',
      'protocol-errors/anthropic-retry-hint-ownership/anthropic.messages/responses.create',
      'protocol-errors/compiled-retry/responses.create',
    ]) {
      const protocol = await measure({ scenarioPrefix, consume: async (language, command) => {
        const output = await consume(language, command);
        protocolOutputs.push(structuredClone(output));
        return output;
      } });
      assert.deepEqual(protocol.results.filter((result) => !result.passed).map(({ id, error }) => ({ id, error })), []);
      assert.deepEqual(protocol.results.map(({ id }) => id), protocol.expectedCaseIds);
      protocolResults.push(...protocol.results);
    }
    const status = protocolResults.findIndex((result) => result.id.includes('/openai-status-first/'));
    const hint = protocolResults.findIndex((result) => result.id.includes('/anthropic-retry-hint-ownership/'));
    const retry = protocolResults.findIndex((result) => result.id.includes('/compiled-retry/'));
    assert.ok(status >= 0 && hint >= 0 && retry >= 0);
    for (const [position, mutate] of [
      [status, (output) => { output.error.subkind = 'BadRequest'; }],
      [hint, (output) => { output.error.retryAfterMs = 9000; }],
      [retry, (output) => { output.lifecycle.find((event) => event.stage === 'error').error.subkind = 'BadRequest'; }],
      [retry, (output) => { output.requests.reverse(); }],
    ]) {
      const report = await measure({ scenarioPrefix: protocolResults[position].id.slice('typescript/contracts/'.length), consume: async () => {
        const output = structuredClone(protocolOutputs[position]);
        mutate(output);
        return output;
      } });
      assert.deepEqual(report.results.filter((result) => !result.passed).map(({ id }) => id), [protocolResults[position].id]);
    }
    const replay = [];
    const replayResults = [];
    for (const scenarioPrefix of ['assistant-replay/whole-assistant/chat.create', 'assistant-replay/signature-contradiction/chat.stream']) {
      const report = await measure({ scenarioPrefix, consume: async (language, command) => {
        const output = await consume(language, command);
        replay.push(structuredClone(output));
        return output;
      } });
      assert.deepEqual(report.results.filter((result) => !result.passed).map(({ id, error }) => ({ id, error })), []);
      replayResults.push(...report.results);
    }
    for (const [position, mutate] of [
      [0, (output) => { output.requests[0].body.messages.find((item) => item.role === 'assistant').content[0].signature = 'changed'; }],
      [0, (output) => { const content = output.requests[0].body.messages.find((item) => item.role === 'assistant').content; [content[2], content[3]] = [content[3], content[2]]; }],
      [0, (output) => { output.result.text = 'changed'; }],
      [1, (output) => { output.requests.push({ method: 'POST', url: 'https://fixture.invalid', body: {} }); }],
      [1, (output) => { output.error.issues[0].path = '$.unrelated'; }],
      [1, (output) => { output.error.issues[0].feature = 'unrelated'; }],
      [1, (output) => { output.error.issues[0].reason = 'unrelated'; }],
      [1, (output) => { output.error.phase = 'response'; }],
    ]) {
      const report = await measure({ scenarioPrefix: replayResults[position].id.slice('typescript/contracts/'.length), consume: async () => {
        const output = structuredClone(replay[position]);
        mutate(output);
        return output;
      } });
      assert.deepEqual(report.results.filter((result) => !result.passed).map(({ id }) => id), [replayResults[position].id]);
    }
    for (const scenarioPrefix of ['helper-admission/tools.stream/accept', 'nested-cache/compiled-namespace']) {
      let recorded;
      const measured = { scenarioPrefix };
      const baseline = await measure({ ...measured, consume: async (language, command) => {
        recorded = structuredClone(await consume(language, command));
        return recorded;
      } });
      assert.deepEqual(baseline.results.filter((result) => !result.passed).map(({ id, error }) => ({ id, error })), []);
      const mutations = scenarioPrefix.startsWith('nested-cache')
        ? [(output) => { output.ok = true; output.requests.push({ method: 'POST', body: {} }); delete output.error; }]
        : [
          (output) => { output.result.find((event) => event.type === 'step.completed').step.response.id = 'fixture-wrong-id'; },
          (output) => { output.result.find((event) => event.type === 'step.completed').step.response.model = 'fixture-wrong-model'; },
          (output) => { output.result.find((event) => event.type === 'run.completed').result.finalResponse.id = 'fixture-wrong-id'; },
          (output) => { output.result.find((event) => event.type === 'run.completed').result.finalResponse.model = 'fixture-wrong-model'; },
        ];
      for (const mutate of mutations) {
        const report = await measure({ ...measured, consume: async () => {
          const output = structuredClone(recorded);
          mutate(output);
          return output;
        } });
        assert.deepEqual(report.results.filter((result) => !result.passed).map(({ id }) => id), baseline.expectedCaseIds);
      }
    }
  } finally { closeConsumers(); }
});
