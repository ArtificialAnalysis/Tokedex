// Drive the public entry points with recorded turns. Change only one side of
// the captured exchange to prove that a faithful empty end cannot hide loss.
import assert from 'node:assert/strict';
import { afterAll, test } from 'vitest';
import { agenticCells, fixtureCredentials, pinnedQualificationAuthority, qualificationAuthority, singletonQualificationAuthority } from './authority.mjs';
import { consumeGateway } from './gateway-consumer.mjs';
import { agentFixtures, assertAgentReply } from './live-agent.mjs';
import { describeOutcome, liveJobs, liveOutcome, runLiveCell } from './live-cell.mjs';
import { closeConsumers, consume } from './parity.mjs';

const { authority, cells } = await qualificationAuthority();
const credentials = fixtureCredentials(authority, 'fixture-key');
const agents = agenticCells(authority, cells);
const explicit = agents.find((cell) => cell.dialect === 'openai.chat-completions' && cell.requiresExplicitToolChoice && !cell.tokenEndpoint);
const handoff = agents.filter((cell) => cell.scenario === 'handoff' && cell.hops.length >= 3 && cell.hops.every((hop) => !hop.tokenEndpoint))
  .sort((a, b) => b.hops.length - a.hops.length)[0];

afterAll(closeConsumers);

function replay(cell, surface) {
  const [job] = liveJobs([cell], { surfaces: [surface] });
  const scoped = cell.pin ? pinnedQualificationAuthority(authority, cell) : singletonQualificationAuthority(authority, cell);
  return (fixtures, change = () => {}) => {
    let turn = 0;
    const observe = (call) => async (...args) => {
      const output = await call(...args);
      change(output, ++turn);
      return output;
    };
    return runLiveCell(job, { authority: scoped, credentials, environment: process.env, timeoutMs: 60_000, maxOutputTokens: 2048,
      retryDelayMs: 0, retries: 0, recorded: () => fixtures, consume: observe(consume), consumeGateway: observe(consumeGateway) });
  };
}

test('an omitted Gemini part list must not hide malformed agent evidence', () => {
  const check = (candidates) => assertAgentReply('google.generate-content', { candidates }, { upstream: true });
  for (const candidates of [undefined, [], [{}], [{ finishReason: '' }], [{ finishReason: 'STOP' }, { finishReason: 'STOP' }]]) {
    assert.throws(() => check(candidates), /terminal candidate/u);
  }
  for (const content of [null, 'lost text', [], { text: 'lost' }, { role: 'user' }, { parts: null }, { parts: {} }]) {
    assert.throws(() => check([{ finishReason: 'STOP', content }]), /candidate with content/u);
  }
});

for (const surface of ['typescript', 'python', 'rust', 'gateway']) {
  test(`${surface} checks a Gemini terminal without parts before crediting a tool exchange`, async () => {
    const cell = agents.find((entry) => entry.dialect === 'google.generate-content' && !entry.tokenEndpoint && !entry.pin);
    assert.ok(cell);
    const run = replay(cell, surface);
    const [lookup, end] = agentFixtures(cell);
    const terminal = (candidate) => ({ json: { ...end.json, candidates: [candidate],
      usageMetadata: { promptTokenCount: 14, thoughtsTokenCount: 193, totalTokenCount: 207 } } });
    const empty = terminal({ content: {}, finishReason: 'STOP' });
    const recovered = await run([empty, lookup, terminal({ finishReason: 'STOP' })]);
    assert.equal(recovered.disposition, 'passed', describeOutcome(recovered));
    assert.equal(recovered.attempts[0].reminders, 1);
    assert.equal(recovered.attempts[0].turns, 3);
    const early = await run([empty, empty, empty]);
    assert.equal(early.disposition, 'provider-unavailable', describeOutcome(early));
    assert.match(early.warning, /missing lookup/u);
    for (const [finishReason, reason] of [['MAX_TOKENS', /output limit/u], ['SAFETY', /did not finish/u]]) {
      const stopped = await run([lookup, terminal({ content: { role: 'model' }, finishReason })]);
      assert.equal(stopped.disposition, 'provider-unavailable', describeOutcome(stopped));
      assert.match(stopped.warning, reason);
      if (finishReason === 'MAX_TOKENS') assert.match(stopped.warning, /turn 2 .*finish=MAX_TOKENS limit=2048 .*reasoning=193/u);
      assert.equal(liveOutcome(stopped).liveIntegration, undefined);
    }
    for (const [damage, reason] of [
      [(reply) => { delete reply.candidates[0].content; }, /candidate with content/u],
      [(reply) => { reply.candidates[0].finishReason = 'SAFETY'; }, /finish reason/u],
      [(reply) => { reply.usageMetadata.thoughtsTokenCount--; }, /reasoning token usage/u],
    ]) {
      const damaged = await run([lookup, empty], ({ result }, turn) => { if (turn === 2) damage(result); });
      assert.equal(damaged.disposition, 'qualification-failure', describeOutcome(damaged));
      assert.match(damaged.error.message, reason);
    }
  });

  test(`${surface} verifies an empty final answer only after the complete tool exchange`, async () => {
    assert.ok(explicit, 'expected a recorded named-tool loop');
    const run = replay(explicit, surface);
    const fixtures = agentFixtures(explicit, null);
    const passed = await run(fixtures);
    assert.equal(passed.disposition, 'passed', describeOutcome(passed));
    assert.equal(passed.attempts[0].turns, 3, 'two separate lookups, then one empty reply');
    assert.equal(passed.attempts[0].outputTextLength, 0);
    assert.equal(liveOutcome(passed).liveIntegration, 'passed');

    const fails = async (at, change, reason) => {
      const record = await run(fixtures, (output, turn) => {
        if (turn === at) change(output, output.requests.at(-1).body);
      });
      assert.equal(record.disposition, 'qualification-failure', describeOutcome(record));
      assert.match(record.error.message, reason);
      assert.equal(liveOutcome(record).liveIntegration, undefined);
    };
    await fails(1, (_, body) => { delete body.tools[0].function.parameters.required; }, /offer the lookup/u);
    await fails(1, ({ result }) => { result.choices[0].message.tool_calls = []; }, /every tool call/u);
    await fails(1, ({ result }) => { result.choices[0].message.tool_calls[0].function.arguments = '{"key":"beta"}'; }, /arguments/u);
    await fails(2, (_, body) => { body.messages.find((message) => message.tool_calls).tool_calls[0].function.name = 'other'; }, /original call/u);
    await fails(3, (_, body) => { delete body.tool_choice; }, /tool choice/u);
    await fails(3, (_, body) => { body.messages = body.messages.filter((message) => message.role !== 'tool'); }, /every tool result/u);
    await fails(3, (_, body) => {
      body.messages.find((message) => message.tool_calls).tool_calls[0].id = 'rewritten';
      body.messages.find((message) => message.role === 'tool').tool_call_id = 'rewritten';
    }, /original call/u);
    await fails(3, (_, body) => {
      // Both results still answer their calls in order, but the first
      // result was moved past the next assistant turn.
      const [first] = body.messages.splice(body.messages.findIndex((message) => message.role === 'tool'), 1);
      body.messages.splice(body.messages.findIndex((message) => message.role === 'tool'), 0, first);
    }, /every tool result/u);
    await fails(3, ({ result }) => { delete result.choices[0].message; }, /assistant message/u);
    await fails(3, ({ requests }) => { delete requests.at(-1).nativeResponse; }, /missing native response/u);

    const truncated = structuredClone(fixtures);
    truncated[2].json.choices[0].finish_reason = 'length';
    const cutOff = await run(truncated);
    assert.equal(cutOff.disposition, 'provider-unavailable', describeOutcome(cutOff));
    assert.match(cutOff.warning, /output limit/u);
    const early = await run([fixtures[0], fixtures[2], fixtures[2], fixtures[2]]);
    assert.equal(early.disposition, 'provider-unavailable', describeOutcome(early));
    assert.match(early.warning, /missing lookup for beta/u);
  });

  test(`${surface} requires every handoff even when all keys have been looked up`, async () => {
    assert.ok(handoff, 'expected a handoff with at least three hosts');
    const run = replay(handoff, surface);
    const fixtures = agentFixtures(handoff);
    fixtures.at(-1).json.content = [];
    const passed = await run(fixtures);
    assert.equal(passed.disposition, 'passed', describeOutcome(passed));
    assert.equal(passed.attempts[0].hop, handoff.hops.length);
    assert.equal(passed.attempts[0].outputTextLength, 0);

    const wrongHost = await run(fixtures, (output, turn) => {
      if (turn !== 2) return;
      if (surface === 'gateway') output.servedProvider = handoff.hops[0].providerId;
      else output.served[0].provider = handoff.hops[0].providerId;
    });
    assert.equal(wrongHost.disposition, 'qualification-failure', describeOutcome(wrongHost));
    assert.match(wrongHost.error.message, /expected provider/u);

    const forced = await run(fixtures, ({ requests }) => { requests.at(-1).body.tool_choice = { type: 'none' }; });
    assert.equal(forced.disposition, 'qualification-failure', describeOutcome(forced));
    assert.match(forced.error.message, /tool choice/u);

    // Looking up all keys on the first host still leaves the transfer from
    // the second to the third host untested.
    const first = structuredClone(fixtures[0]);
    for (const { json } of fixtures.slice(1, -1)) first.json.content.push(json.content.find((block) => block.type === 'tool_use'));
    const end = { json: { ...fixtures[1].json, content: [], stop_reason: 'end_turn' } };
    // An empty answer mid-handoff must not spend a reminder on an identical request.
    let reminder;
    const recovered = await run([fixtures[0], end, ...fixtures.slice(1)], (output, turn) => {
      if (turn === 3) reminder = output.requests.at(-1)?.body.messages;
    });
    assert.equal(recovered.disposition, 'passed', describeOutcome(recovered));
    assert.equal(recovered.attempts[0].reminders, 1);
    assert.match(JSON.stringify(reminder), /Call the lookup tool for the key \\"beta\\" now/u);

    const early = await run([first, end, end, end]);
    assert.equal(early.disposition, 'provider-unavailable', describeOutcome(early));
    assert.match(early.warning, /continue to hop 3/u);
    assert.equal(liveOutcome(early).liveProvider, handoff.hops[1].providerId);
    assert.equal(liveOutcome(early).liveIntegration, undefined);
  });
}
