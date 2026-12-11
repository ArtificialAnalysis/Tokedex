import assert from 'node:assert/strict';
import { beforeAll, test } from 'vitest';
import { qualificationAuthority } from './authority.mjs';
import { runAdvanced } from './advanced.mjs';
import { closeConsumers, consume } from './parity.mjs';

let qualification;
let selected;
beforeAll(async () => {
  qualification = await qualificationAuthority({ allResponsesControls: true });
  selected = qualification.cells.find((cell) => cell.dialect === 'openai.responses'
    && cell.continuationDomainId === 'openai.responses.conversation'
    && cell.behaviorBindings.some((binding) => binding.behaviorContractId.includes('function-roundtrip')));
  assert.ok(selected, 'the installed Responses family supplies the tool fixture boundary');
});

function recordedConsumer(mutation) {
  let sequence = 0;
  const operations = [];
  const consume = async (language, command) => {
    operations.push({ language, operation: command.operation, tools: command.input?.tools });
    const steps = command.calls ?? [command];
    const requests = steps.map((step) => ({ method: 'POST', url: 'https://fixture.invalid/responses', body: { model: 'fixture-upstream', input: step.input?.input ? 'lookup fixture answer' : 'structured fixture' } }));
    if (command.cancel) return { ok: false, requests: [], error: { kind: 'Network', subkind: 'Abort' } };
    if (command.calls?.[0].input.store === false && command.calls[1].input.previousResponseId !== undefined) return { ok: false, requests: requests.slice(0, 1), error: { kind: 'PreviousResponseNotFound' } };
    if (command.fixtures?.[0]?.text?.includes('malformed')) return { ok: false, requests, error: { kind: 'Provider' } };
    let result;
    if (command.operation === 'native.responses.parse') result = { response: { ...command.fixtures[0].json, object: 'response' }, output_parsed: { ready: true } };
    else if (command.operation === 'tools.run') {
      requests.push({ method: 'POST', url: 'https://fixture.invalid/responses', body: { model: 'fixture-upstream', input: 'lookup fixture answer' } });
      result = { finalResponse: { text: 'fixture answer' } };
    } else if (command.operation === 'responses.stream') {
      const item = { type: 'function_call', name: 'lookup', arguments: '{"key":"λ"}' };
      result = [{ type: 'response.function_call_arguments.done', name: item.name, value: item.arguments }, { type: 'response.completed', response: { output: [item] } }];
    } else {
      const responses = command.fixtures.map((fixture) => ({
        object: 'response', id: `generated-response-${sequence++}`, status: 'completed',
        output: fixture.json.output.map((item) => item.type === 'function_call'
          ? { type: 'function_call', id: item.id, callId: item.call_id, name: item.name, arguments: item.arguments }
          : item),
      }));
      result = command.calls ? responses : responses[0];
    }
    if (language !== 'typescript' && command.operation === 'responses.create' && !command.calls && command.input.tools) {
      if (mutation === 'request') requests[0].body.temperature = 0.125;
      if (mutation === 'result') result.provider = 'changed-provider';
    }
    return { ok: true, requests, result };
  };
  return { consume, operations };
}

async function execute(cells, languages, mutation) {
  const recording = recordedConsumer(mutation);
  const output = await runAdvanced({ ...qualification, storage: qualification, cells, credentials: {}, languages, consume: recording.consume });
  return { records: output.results, unsupported: output.unsupportedScenarios, operations: recording.operations };
}

for (const mutation of ['request', 'result']) {
  test(`advanced ${mutation} differences fail in either selected language order`, async () => {
    for (const languages of [['typescript', 'python', 'rust'], ['python', 'rust', 'typescript']]) {
      const requested = [...languages];
      const equal = await execute([selected], languages);
      assert.ok(equal.records.every((record) => record.passed), 'recorded equal executions are a valid positive control');
      const changed = await execute([selected], languages, mutation);
      const mismatch = changed.records.find((record) => record.id.startsWith('python/') && record.id.endsWith('/tool-output-and-signed-reasoning'));
      assert.equal(mismatch.passed, false, 'native differences must not pass when TypeScript appears last');
      assert.match(mismatch.error, /preserves|reference/u, 'the comparison itself detects the changed semantics');
      assert.deepEqual(languages, requested, 'the caller selection remains intact');
    }
  });
}

test('a selected inventory without tool contracts keeps independent advanced checks', async () => {
  const cell = { ...selected, behaviorBindings: [] };
  const output = await execute([cell], ['typescript', 'python', 'rust']);
  assert.ok(output.records.every((record) => record.passed));
  assert.ok(output.operations.some((entry) => entry.operation === 'native.responses.parse'));
  assert.ok(output.operations.some((entry) => entry.operation === 'responses.stream'));
  assert.ok(output.operations.every((entry) => entry.tools === undefined), 'an unsupported tool scenario never dispatches');
  assert.ok(output.unsupported.some((entry) => entry.scenario === 'tool-output-and-signed-reasoning'));
});

test('the Python public consumer preserves request fidelity refusal findings', async () => {
  // The boundary this case is about is a grammar format inside a custom tool,
  // which strict refuses, so the route has to admit the custom tool itself;
  // otherwise the refusal is the tool, not its format. Custom roundtrip is a
  // reviewed per-model binding on this host, and most of its Responses models
  // do not carry it.
  const cell = qualification.cells.find((candidate) => candidate.continuationDomainId === 'xai.responses.conversation'
    && candidate.behaviorBindings.some((binding) => binding.behaviorContractId === 'behavior.xai.responses.custom-roundtrip.v1'));
  assert.ok(cell, 'the installed xAI family supplies the unsupported grammar boundary');
  try {
    const output = await consume('python', {
      authority: qualification.authority,
      credentials: { [cell.credential]: 'fixture-provider-key' },
      operation: 'responses.create',
      input: {
        model: cell.alias,
        input: 'Edit the fixture.',
        tools: [{ type: 'custom', name: 'fixture_patch', format: { type: 'grammar', syntax: 'lark', definition: 'start: /.+/' } }],
        toolChoice: { type: 'custom', name: 'fixture_patch' },
        store: false,
      },
      fidelity: 'strict',
      fixtures: [],
    });
    assert.equal(output.ok, false);
    assert.equal(output.requests.length, 0, 'an unenforced grammar refuses before provider dispatch under strict');
    assert.equal(output.error.kind, 'FidelityError');
    assert.equal(output.error.phase, 'request');
    assert.ok(Array.isArray(output.error.issues), 'typed fidelity findings survive consumer serialization');
    assert.ok(output.error.issues.some((issue) => issue.path === '$.tools[0].format' && issue.fidelity === 'unsupported'));
  } finally {
    closeConsumers();
  }
});
