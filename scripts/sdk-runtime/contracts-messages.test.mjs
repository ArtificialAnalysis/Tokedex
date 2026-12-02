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
