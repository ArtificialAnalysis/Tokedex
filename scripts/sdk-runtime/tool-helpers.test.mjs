// The SDK tool helpers (`tools.run`, `tools.stream`): each runs the
// application's own tool callback between model turns, so the parity corpus,
// which has no callback channel, cannot express them. The consumer harness
// drives each language's helper, embedded and against a gateway.
import assert from 'node:assert/strict';
import { onTestFinished, test } from 'vitest';
import { sealArtifact } from '../../typescript/packages/provider-configuration/dist/index.js';
import { xaiToolFixture } from './advanced.mjs';
import { fixtureCredentials, qualificationAuthority, singletonQualificationAuthority } from './authority.mjs';
import { nativeFixture } from './fixtures.mjs';
import { consumeGateway, startNativeGateway } from './gateway-consumer.mjs';
import { nativeAuthority } from './native-authority.mjs';
import { nativeCases } from './native-cases.mjs';
import { closeConsumers, consume } from './parity.mjs';

test('an explicit helper dialect addresses an unlisted Responses-only model in both modes', async () => {
  const data = await nativeAuthority();
  const cell = data.cells.find((entry) => entry.name === 'responses' && entry.clientDialect === entry.dialect);
  const group = data.authority.deploymentGroups.find((row) => row.publicModelId === cell.model && row.clientDialectId === cell.clientDialect);
  const model = 'fixture-unlisted-responses';
  const { revision: _revision, contentDigest: _digest, ...unsigned } = data.authority;
  const authority = sealArtifact('compiled-provider-configuration.v1', { ...unsigned, deploymentGroups: [
    ...unsigned.deploymentGroups, { ...group, groupId: model, publicModelId: model, discovery: { listed: false } },
  ] });
  const credentials = fixtureCredentials(authority, 'obvious-offline-fixture-key');
  const command = { authority, credentials, fixtures: [nativeFixture(cell, false)], operation: 'tools.run',
    input: { model, prompt: 'Reply ready.', clientDialectId: cell.clientDialect, maxSteps: 1 } };
  const listing = await consumeGateway({ ...command, operation: 'models.list' });
  assert.equal(listing.ok, true);
  assert.ok(!listing.result.some((row) => row.id === model));
  try {
    for (const language of ['typescript', 'python', 'rust']) {
      const embedded = await consume(language, command);
      assert.equal(embedded.ok, true, JSON.stringify(embedded.error));
      const server = await startNativeGateway(command);
      try {
        const remote = await consume(language, { operation: command.operation, input: command.input,
          gateway: { baseUrl: server.baseUrl, apiKey: server.apiKey } });
        assert.equal(remote.ok, true, JSON.stringify(remote.error));
        assert.equal(remote.result.finalResponse.text, 'ready λ');
        assert.equal(embedded.result.finalResponse.text, remote.result.finalResponse.text);
        assert.equal(server.requests.length, 1);
        assert.equal(embedded.requests.length, 1);
        assert.equal(server.requests[0].url, embedded.requests[0].url);
      } finally { await server.close(); }
    }
  } finally { closeConsumers(); }
});

test('gateway tool helpers replay xAI reasoning and return the matching tool result', async () => {
  const data = await qualificationAuthority();
  // This replays xAI's own encrypted reasoning across a tool round trip, so the
  // route must bind both. Each is a reviewed per-model binding on this host and
  // most of its Responses models carry neither, which the gateway refuses as an
  // unsupported request rather than failing the replay.
  const cell = data.cells.find((entry) => entry.continuationDomainId === 'xai.responses.conversation'
    && ['behavior.openai.responses.function-roundtrip.v1', 'behavior.openai.responses.provider-state-continuation.v1']
      .every((contract) => entry.behaviorBindings.some((binding) => binding.behaviorContractId === contract)));
  assert.ok(cell, 'fixture requires an xAI Responses deployment that replays provider state across a tool round trip');
  const authority = singletonQualificationAuthority(data.authority, cell);
  const credentials = { [cell.credential]: 'obvious-offline-fixture-key' };
  onTestFinished(closeConsumers);
  for (const language of ['typescript', 'python', 'rust']) for (const streamed of [false, true]) {
    const operation = streamed ? 'tools.stream' : 'tools.run';
    {
      const fixtures = [xaiToolFixture(cell, streamed), nativeFixture(cell, streamed, 'fixture answer')];
      const server = await startNativeGateway({ authority, credentials, fixtures });
      onTestFinished(() => server.close());
      const out = await consume(language, { operation, fidelity: 'best_effort', gateway: { baseUrl: server.baseUrl, apiKey: server.apiKey },
        input: { model: cell.alias, clientDialectId: cell.dialect, prompt: 'Look up the key.', maxSteps: 2 } });
      assert.equal(out.ok, true, JSON.stringify(out.error));
      if (streamed) assert.equal(out.result.at(-1).type, 'run.completed', JSON.stringify(out.result.at(-1).error));
      const run = streamed ? out.result.at(-1).result : out.result;
      if (streamed) assert.equal(run.finalResponse.fidelity?.policy, 'best_effort');
      assert.equal(out.toolExecutions, 1);
      assert.equal(run.finalResponse.text, 'fixture answer');
      assert.equal(server.requests.length, 2);
      const replay = server.requests[1].body.input;
      assert.deepEqual(replay.filter((item) => item.type === 'reasoning'),
        [{ type: 'reasoning', summary: [{ type: 'summary_text', text: 'Need a lookup.' }] }]);
      const call = replay.find((item) => item.type === 'function_call');
      const result = replay.find((item) => item.type === 'function_call_output');
      assert.equal(call.name, 'lookup');
      assert.equal(result.call_id, call.call_id);
      assert.equal(result.output, 'fixture answer');
    }
  }
});

test('an explicit streamed tool loop delivers the callback result and typed final answer in both modes', async () => {
  const data = await nativeAuthority();
  const first = nativeCases(data).find((entry) => entry.name === 'anthropic.messages over anthropic.messages stream tools');
  const { cell } = first;
  const input = { model: cell.model, clientDialectId: cell.clientDialect, prompt: 'Look up the key.', maxOutputTokens: 128, finalSchema: true, maxSteps: 3 };
  const config = { authority: data.authority, credentials: fixtureCredentials(data.authority, 'obvious-offline-fixture-key'),
    fixtures: [...first.fixtures, nativeFixture(cell, true, 'ready'), nativeFixture(cell, true, '{"ready":true}')] };
  try {
    for (const lang of ['typescript', 'python', 'rust']) {
      const command = { operation: 'tools.stream', input };
      const embedded = await consume(lang, { ...command, ...config });
      const server = await startNativeGateway(config);
      try {
        const remote = await consume(lang, { ...command, gateway: { baseUrl: server.baseUrl, apiKey: server.apiKey } });
        for (const out of [embedded, remote]) {
          assert.equal(out.ok, true, JSON.stringify(out.error));
          assert.equal(out.toolExecutions, 1);
          assert.equal(out.result.filter((event) => event.type === 'tool.completed').length, 1);
          const final = out.result.at(-1);
          assert.equal(final.type, 'run.completed', JSON.stringify(final.error));
          assert.deepEqual(final.result.output, { ready: true });
          assert.equal(final.result.steps.length, 3);
        }
        for (const requests of [embedded.requests, server.requests]) {
          assert.equal(requests.length, 3);
          assert.ok(JSON.stringify(requests[1].body.messages).includes('fixture answer'));
          assert.equal(requests[2].body.output_config.format.type, 'json_schema');
        }
      } finally { await server.close(); }
    }
  } finally { closeConsumers(); }
});
