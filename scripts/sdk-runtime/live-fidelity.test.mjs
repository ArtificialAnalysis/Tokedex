import assert from 'node:assert/strict';
import { onTestFinished, test } from 'vitest';
import { fixtureCredentials, pinnedCells, pinnedQualificationAuthority, qualificationAuthority, schemaCells, singletonQualificationAuthority } from './authority.mjs';
import { nativeFixture } from './fixtures.mjs';
import { consumeGateway } from './gateway-consumer.mjs';
import { SURFACES, nativeOperation, nativeRequest, replyOutcome, sendsSchema } from './live-cell.mjs';
import { assertLiveDispatch } from './live-support.mjs';
import { closeConsumers, consume } from './parity.mjs';

test('unenforced schemas and budgets require disclosure or refusal before dispatch on every surface', async () => {
  onTestFinished(closeConsumers);
  const { authority, cells } = await qualificationAuthority();
  const credentials = fixtureCredentials(authority, 'fixture-key');
  const schemas = schemaCells(authority, cells);
  // The same disclosure is due for a schema the host ignored and one it has never proved.
  const chat = schemas.find(cell => cell.providerApiId === 'novita-chat-completions' && !cell.schemaHonoured);
  const messages = schemas.filter(cell => cell.providerApiId === 'minimax-messages' && !cell.schemaHonoured);
  const pin = pinnedCells(authority, cells).find(cell => cell.providerApiId === 'novita-messages' && cell.clientDialect === 'anthropic.messages');
  assert.ok(chat && messages.length && pin);
  const schema = 'provider.degradation.output.json_schema_unhonoured';
  const budget = 'provider.degradation.reasoning.thinking_budget_unhonoured';
  for (const [cell, code, path, refusal = path] of [
    [chat, schema, '$.text.format.type'],
    ...messages.map(cell => [cell, schema, '$.text.format.type', '$.output_config.format.schema']),
    [{ ...pin, scenario: 'thinking-budget' }, budget, '$.reasoning.budgetTokens'],
  ]) {
    const scoped = cell.pin ? pinnedQualificationAuthority(authority, cell) : singletonQualificationAuthority(authority, cell);
    // Even a reply that happens to comply cannot establish a guarantee.
    const answer = code === schema ? '{"greeting":"Hello."}' : '109';
    for (const surface of SURFACES) for (const operation of ['create', 'stream']) for (const fidelity of [undefined, 'best_effort', 'strict']) {
      const streamed = operation === 'stream';
      const label = `${surface} ${operation} ${cell.deploymentId} ${fidelity ?? 'omitted'}`;
      const command = {
        authority: scoped, credentials, providers: cell.pin?.providers, observeFidelity: true,
        operation: nativeOperation(cell, operation), input: nativeRequest(cell, operation, 8192),
        fixtures: [nativeFixture(cell, streamed, answer)],
        ...(fidelity && { fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity } }),
      };
      const output = surface === 'gateway' ? await consumeGateway(command) : await consume(surface, command);
      if (fidelity === 'strict') {
        assert.equal(output.ok, false, label);
        assert.deepEqual(output.requests, [], label);
        if (surface === 'gateway') {
          assert.equal(output.status, 422, label);
          assert.equal(output.error.code, 'unsupported', label);
          assert.ok(output.error.message.includes(refusal), label);
        } else {
          assert.equal(output.error.phase, 'request', label);
          assert.ok(output.error.issues.some(issue => issue.code === code && issue.path === refusal && issue.fidelity === 'unsupported'), label);
        }
        continue;
      }
      assert.equal(output.ok, true, `${label}: ${JSON.stringify(output.error)}`);
      assert.equal(output.requests.length, 1, label);
      const { body } = output.requests[0];
      assert.equal(assertLiveDispatch(cell, output.requests, 1, streamed, credentials), cell.deploymentId, label);
      if (code === schema) assert.ok(sendsSchema(cell.dialect, body), label);
      else assert.deepEqual(body.thinking, { type: 'enabled', budget_tokens: 2048 }, label);
      assert.equal(replyOutcome(cell.dialect, streamed, output.result).text, answer, label);
      const report = surface === 'gateway' ? output.fidelityReport : output.decisions.at(-1);
      assert.equal(report?.policy, 'best_effort', label);
      assert.deepEqual(report.degradations.map(({ code, path, action, target }) => ({ code, path, action, target })),
        [{ code, path, action: 'forward_unhonoured', target: 'unchanged' }], label);
    }
  }
});
