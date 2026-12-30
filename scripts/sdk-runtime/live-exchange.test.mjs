// Mutate one side of a recorded exchange after each public consumer returns.
// Compare the native capture against what the caller sent and received.
import assert from 'node:assert/strict';
import { openAiCompatibleHost } from '@tokedex/openai-compatible';
import { afterAll, test } from 'vitest';
import { REPLAY_TIME_MS, agenticCells, fixtureCredentials, orderedCells, orderedQualificationAuthority,
  pinnedCells, pinnedQualificationAuthority, qualificationAuthority, schemaCells, singletonQualificationAuthority } from './authority.mjs';
import { nativeFixture } from './fixtures.mjs';
import { consumeGateway } from './gateway-consumer.mjs';
import { agentFixtures } from './live-agent.mjs';
import { ANSWER, describeOutcome, liveJobs, liveOutcome, runLiveCell, streams } from './live-cell.mjs';
import { closeConsumers, consume } from './parity.mjs';

const { authority, cells } = await qualificationAuthority();
const credentials = fixtureCredentials(authority, 'fixture-key');
const chat = 'openai.chat-completions';
const ordered = orderedCells(authority, cells, REPLAY_TIME_MS).find((cell) =>
  cell.order.providers && cell.providerId === 'togetherai' && cell.dialect === chat && cell.clientDialect === chat);
const streaming = cells.find((cell) => cell.dialect === chat && !cell.tokenEndpoint && streams(cell));
const agents = agenticCells(authority, cells);
const gemini = agents.find((cell) => cell.dialect === 'google.generate-content' && !cell.tokenEndpoint && !cell.pin);
const schema = schemaCells(authority, cells).find((cell) => cell.dialect === chat && cell.schemaHonoured
  && !cell.tokenEndpoint && !openAiCompatibleHost(cell.providerId)?.maxTokensField);
const pins = pinnedCells(authority, cells).filter((cell) => cell.dialect === chat && !cell.tokenEndpoint
  && openAiCompatibleHost(cell.providerId)?.maxTokensField === 'max_tokens');
const lookup = agents.find((cell) => cell.scenario === 'tool-loop' && cell.requiresExplicitToolChoice && !cell.pin && cell.dialect === chat);
const handoff = agents.find((cell) => cell.scenario === 'handoff' && cell.hops.length >= 4 && cell.hops.every((hop) => !hop.tokenEndpoint));

afterAll(closeConsumers);

function replay(surface, cell, operation, fixtures, change = () => {}) {
  const [job] = liveJobs([cell], { surfaces: [surface], operations: [operation] });
  assert.equal(job.operation, operation);
  const narrow = cell.pin ? pinnedQualificationAuthority : cell.order ? orderedQualificationAuthority : singletonQualificationAuthority;
  let turn = 0;
  const inspect = async (response) => {
    const output = await response;
    if (fixtures[0].status === 429) {
      assert.equal(output.ok, false);
      assert.equal(output.requests.length, 1);
      const [request] = output.requests;
      assert.equal(request.nativeResponse.status, 429);
      // Live captures also put the status on the request. Some replays omit it.
      request.status = request.nativeResponse.status;
    } else assert.ok(output.ok, 'the recorded exchange must succeed before mutation');
    output.result = structuredClone(output.result);
    change(output, ++turn);
    return output;
  };
  return runLiveCell(job, {
    authority: narrow(authority, cell), credentials, environment: process.env, timeoutMs: 60_000, maxOutputTokens: 2048,
    recorded: () => structuredClone(fixtures), retryDelayMs: 0,
    consume: (...args) => inspect(consume(...args)), consumeGateway: (command) => inspect(consumeGateway(command)),
  });
}

function check(record, expected = 'passed') {
  assert.equal(record.disposition, expected, `${record.id}: ${describeOutcome(record)}`);
  assert.equal(record.attempts.length, 1);
  assert.equal(liveOutcome(record).liveIntegration, expected === 'passed' ? 'passed' : undefined);
}

for (const surface of ['typescript', 'python', 'rust', 'gateway']) {
  test(`${surface} checks the native output limit before crediting a reply or blaming a provider`, async () => {
    assert.ok(schema && gemini && streaming);
    const failed = (record) => {
      check(record, 'qualification-failure');
      assert.match(record.error.message, /output limit/u);
      assert.equal(liveOutcome(record).liveCapability, undefined);
    };
    const truncated = nativeFixture(schema, false, '{"greeting":');
    truncated.json.choices[0].finish_reason = 'length';
    const probe = (change) => replay(surface, schema, 'create', [truncated], change);
    const intact = await probe();
    assert.equal(intact.disposition, 'provider-unavailable', describeOutcome(intact));
    assert.deepEqual(liveOutcome(intact).liveCapability.observations, ['cut-off']);
    failed(await probe(({ requests }) => { requests[0].body.max_completion_tokens--; }));

    for (const client of ['anthropic.messages', 'openai.responses']) {
      const pin = pins.find((cell) => cell.clientDialect === client);
      assert.ok(pin);
      check(await replay(surface, pin, 'create', [nativeFixture(pin, false, ANSWER)]));
      const busy = { status: 429, json: { error: { type: 'server_overload', message: 'Retry later' } } };
      const refused = (change) => replay(surface, pin, 'create', [busy], change);
      const capacity = await refused();
      assert.equal(capacity.disposition, 'capacity', describeOutcome(capacity));
      assert.equal(capacity.attempts.length, 4);
      assert.equal(liveOutcome(capacity).liveIntegration, undefined);
      failed(await refused(({ requests }) => {
        const { body } = requests[0];
        body.max_completion_tokens = body.max_tokens;
        delete body.max_tokens;
      }));
    }
    failed(await replay(surface, streaming, 'stream', [nativeFixture(streaming, true, ANSWER)], ({ requests }) => {
      Object.assign(requests[0].body, { max_tokens: 2048, max_completion_tokens: 2048 });
    }));

    const turns = agentFixtures(gemini);
    turns[1].json.candidates[0].finishReason = 'MAX_TOKENS';
    const loop = (change) => replay(surface, gemini, 'agent', turns, change);
    check(await loop(), 'provider-unavailable');
    for (const target of [1, 2]) {
      const broken = await loop(({ requests }, turn) => {
        if (turn === target) delete requests[0].body.generationConfig.maxOutputTokens;
      });
      failed(broken);
      assert.equal(broken.attempts[0].turns, target);
    }
  });

  test(`${surface} compares buffered and streamed stops and usage before any empty reply warning`, async () => {
    assert.ok(ordered && streaming);
    for (const content of [ANSWER, null]) {
      const fixture = nativeFixture(ordered, false);
      fixture.json.choices[0].message.content = content;
      const run = (change) => replay(surface, ordered, 'create', [fixture], change);
      check(await run(), content === null ? 'provider-unavailable' : 'passed');
      check(await run(({ result }) => { delete result.usage; }), 'qualification-failure');
      check(await run(({ result }) => { result.choices[0].finish_reason = 'length'; }), 'qualification-failure');
      check(await run(({ result }) => { result.usage.prompt_tokens++; result.usage.completion_tokens--; }), 'qualification-failure');
      check(await run(({ requests }) => { delete requests[0].nativeResponse; }), 'qualification-failure');
    }
    const run = (change) => replay(surface, streaming, 'stream', [nativeFixture(streaming, true, ANSWER)], change);
    check(await run());
    check(await run(({ result }) => { delete result.find((event) => event.usage).usage; }), 'qualification-failure');
    check(await run(({ result }) => { result.find((event) => event.usage).usage.total_tokens++; }), 'qualification-failure');
    for (const reason of ['length', null]) {
      check(await run(({ result }) => {
        result.find((event) => event.choices?.[0]?.finish_reason).choices[0].finish_reason = reason;
      }), 'qualification-failure');
    }
  });

  test(`${surface} checks accounting on the tool call, follow-up, final answer and fourth handoff host`, async () => {
    assert.ok(lookup && handoff);
    const turns = agentFixtures(lookup);
    assert.equal(turns.length, 3);
    const run = (change) => replay(surface, lookup, 'agent', turns, change);
    check(await run());
    for (const target of [1, 2, 3]) {
      check(await run(({ result }, turn) => { if (target === turn) delete result.usage; }), 'qualification-failure');
    }
    check(await run(({ result }, turn) => { if (turn === 3) result.choices[0].finish_reason = 'length'; }), 'qualification-failure');
    turns[2].json.choices[0].finish_reason = 'length';
    check(await run(), 'provider-unavailable');
    check(await run(({ result }, turn) => { if (turn === 3) result.choices[0].finish_reason = 'stop'; }), 'qualification-failure');

    const transfer = (change) => replay(surface, handoff, 'agent', agentFixtures(handoff), change);
    check(await transfer());
    for (const change of [(result) => { result.stop_reason = 'end_turn'; }, (result) => { result.usage.output_tokens++; }]) {
      const damaged = await transfer(({ result }, turn) => { if (turn === 4) change(result); });
      check(damaged, 'qualification-failure');
      assert.equal(liveOutcome(damaged).liveProvider, handoff.hops[3].providerId);
      assert.equal(damaged.attempts[0].turns, 4);
    }
  });
}

test('all four consumers distinguish an interrupted upstream read from processing a complete reply', async () => {
  // Use real transport events. Replace only the terminal error and the clock
  // to simulate the deadline on either side of EOF, without waiting for it.
  for (const job of liveJobs([streaming], { operations: ['stream'] })) {
    for (const expired of ['during-read', 'after-disconnect', 'after-receipt']) {
      const received = expired === 'after-receipt';
      let now = 0;
      const observe = (command) => ({ ...command, onTransport(phase, index) {
        if (phase === 'interrupted' && expired === 'during-read') now = 180_000;
        command.onTransport(phase, index);
      } });
      const expire = async (promise) => {
        const { requests } = await promise;
        now = 180_000;
        if (job.surface === 'gateway') throw Object.assign(new Error('cancelled'), { liveTimeout: true, requests });
        return { ok: false, error: { kind: 'Network', subkind: 'Timeout' }, requests };
      };
      const record = await runLiveCell(job, {
        authority: singletonQualificationAuthority(authority, streaming), credentials, environment: process.env,
        timeoutMs: 180_000, maxOutputTokens: 64, now: () => now, retries: 0,
        recorded: () => [{ ...nativeFixture(streaming, true, 'private text'), ...(!received && { disconnectAtByte: 7 }) }],
        consume: (language, command) => expire(consume(language, observe(command))),
        consumeGateway: (command) => expire(consumeGateway(observe(command))),
      });
      check(record, expired === 'during-read' ? 'provider-unavailable' : 'timeout');
      const meta = liveOutcome(record);
      const [trace] = meta.liveTransport;
      assert.equal(trace.phase, expired === 'during-read' ? 'awaiting-body' : expired === 'after-disconnect' ? 'after-interruption' : 'after-receipt', job.id);
      assert.equal(trace.complete, received);
      assert.equal(trace.lastProgressMs, 0);
      assert.doesNotMatch(JSON.stringify(meta), /private text|fixture-key/u);
    }
  }
});
