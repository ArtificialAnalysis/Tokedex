import assert from 'node:assert/strict';
import { test } from 'vitest';
import { fixtureCredentials, qualificationAuthority } from './authority.mjs';
import { prepareContractRunner } from './contracts.mjs';
import { consume, closeConsumers } from './parity.mjs';

test('Messages reasoning contracts reject wrong native effort, thinking and dispatch counts', async () => {
  const { authority, cells } = await qualificationAuthority();
  const measure = prepareContractRunner({ authority, cells, credentials: fixtureCredentials(authority, 'fixture-key'), languages: ['python'], scenarioPrefix: 'messages-reasoning/' });
  try {
    const recorded = [];
    const reasoning = await measure({ consume: async (language, command) => {
      const output = await consume(language, command);
      recorded.push(structuredClone(output));
      return output;
    } });
    assert.deepEqual(reasoning.results.filter((result) => !result.passed).map(({ id, error }) => ({ id, error })), []);
    assert.deepEqual(reasoning.results.map(({ id }) => id), reasoning.expectedCaseIds);
    const adaptive = recorded.findIndex((output) => output.requests[0]?.body.thinking?.type === 'adaptive');
    const manual = recorded.findIndex((output) => output.requests[0]?.body.thinking?.type === 'enabled');
    const effortOnly = recorded.findIndex(({ requests }) => requests[0]?.body.output_config?.effort !== undefined && requests[0].body.thinking === undefined);
    const strict = recorded.findIndex((output) => !output.ok && output.error?.phase === 'request');
    assert.ok(adaptive >= 0 && manual >= 0 && effortOnly >= 0 && strict >= 0, 'the installed contracts exercise native thinking, output effort and reviewed approximation boundaries');
    for (const [position, mutate] of [
      [adaptive, (output) => { output.requests[0].body.thinking = { type: 'enabled', budget_tokens: 1024 }; }],
      [adaptive, (output) => { output.requests[0].body.output_config.effort = 'fixture-unreviewed-effort'; }],
      [adaptive, (output) => { output.requests[0].body.max_tokens--; }],
      [adaptive, (output) => { output.requests[0].body.model = 'fixture-wrong-deployment'; }],
      [adaptive, (output) => { output.requests.push(structuredClone(output.requests[0])); }],
      [manual, (output) => { output.decisions[0].degradations = []; }],
      [effortOnly, (output) => { delete output.requests[0].body.output_config.effort; }],
      [effortOnly, (output) => { output.requests[0].body.thinking = { type: 'adaptive' }; }],
      [strict, (output) => { output.requests.push({ url: 'https://fixture.invalid', body: {} }); }],
      [strict, (output) => { output.error.issues[0].reason = 'fixture unrelated reason'; output.error.issues[0].feature = 'fixture unrelated feature'; }],
    ]) {
      const id = reasoning.expectedCaseIds[position];
      const report = await measure({ scenarioPrefix: id.slice('python/contracts/'.length), consume: async () => {
        const output = structuredClone(recorded[position]);
        mutate(output);
        return output;
      } });
      assert.deepEqual(report.results.filter((result) => !result.passed).map(({ id }) => id), [id]);
    }
  } finally { closeConsumers(); }
});

test('a Messages host that serves a model only buffered proves its reasoning buffered and has its stream refused in each SDK', async () => {
  const { authority, cells } = await qualificationAuthority();
  const streams = (deployment) => deployment.operations.some((operation) => operation.effectiveBehaviorBindings.some(({ behaviorContractId }) => /\.streaming\.v\d+$/u.test(behaviorContractId)));
  const buffered = cells.filter((cell) => cell.dialect === 'anthropic.messages' && cell.tokenEndpoint === undefined
    && !streams(authority.deployments.find((deployment) => deployment.deploymentId === cell.deploymentId)));
  assert.ok(buffered.length > 0, 'the installed catalogue has a Messages host that serves a model only buffered');
  try {
    for (const cell of buffered) {
      const scenarioPrefix = `messages-reasoning/${cell.deploymentId}/`;
      const measure = prepareContractRunner({ authority, cells, credentials: fixtureCredentials(authority, 'fixture-key'), languages: ['typescript', 'python'], scenarioPrefix });
      const recorded = new Map();
      const report = await measure({ consume: async (language, command) => {
        const output = await consume(language, command);
        recorded.set(`${language}/${command.operation}`, structuredClone(output));
        return output;
      } });
      assert.deepEqual(report.results.filter((result) => !result.passed).map(({ id, error }) => ({ id, error })), []);
      const ids = report.results.map(({ id }) => id);
      for (const language of ['typescript', 'python']) for (const operation of ['responses.create', 'responses.stream']) {
        assert.ok(ids.some((id) => id.startsWith(`${language}/contracts/${scenarioPrefix}${operation}`)), `${language} ${operation}`);
      }
      for (const language of ['typescript', 'python']) {
        const dispatched = await measure({ scenarioPrefix: `${scenarioPrefix}responses.stream`, consume: async (consumer, command) => {
          const output = structuredClone(recorded.get(`${consumer}/${command.operation}`));
          if (consumer === language) output.requests.push({ url: 'https://fixture.invalid', body: {} });
          return output;
        } });
        assert.deepEqual(dispatched.results.filter((result) => !result.passed).map(({ id }) => id.split('/')[0]), [language]);
      }
    }
  } finally { closeConsumers(); }
});
