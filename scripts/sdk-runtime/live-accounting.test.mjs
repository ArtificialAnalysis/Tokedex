import assert from 'node:assert/strict';
import { onTestFinished, test } from 'vitest';
import { fixtureCredentials, pinnedCells, pinnedQualificationAuthority, qualificationAuthority } from './authority.mjs';
import { nativeFixture } from './fixtures.mjs';
import { consumeGateway } from './gateway-consumer.mjs';
import { assertAccounting } from './live-accounting.mjs';
import { describeOutcome, liveJobs, runLiveCell } from './live-cell.mjs';
import { closeConsumers, consume } from './parity.mjs';

const chat = 'openai.chat-completions';
const messages = 'anthropic.messages';
const responses = 'openai.responses';
const gemini = 'google.generate-content';
const check = (dialect, clientDialect, raw, result, providerId, answerLosses) =>
  assertAccounting({ cell: { dialect, clientDialect, providerId }, raw, output: { result, answerLosses }, streamed: Array.isArray(raw) });
const choice = (finish_reason, usage, message = {}) => ({ choices: [{ finish_reason, message }], usage });
const response = (reason) => reason ? { status: 'incomplete', incomplete_details: { reason } } : { status: 'completed' };
const candidate = (finishReason, usageMetadata) => ({ candidates: [{ finishReason }], usageMetadata });
const zeroedMessage = (stop_reason) => ({ stop_reason, usage: { input_tokens: 0, output_tokens: 0 } });
const unknownUsage = [{ code: 'provider.degradation.answer.usage_unknown', action: 'approximate', target: '0' }];

test('termination follows the caller vocabulary and keeps native distinctions', () => {
  for (const [source, target, raw, delivered, changed] of [
    [chat, responses, choice('length'), response('max_output_tokens'), response('content_filter')],
    [responses, messages, response('content_filter'), zeroedMessage('refusal'), zeroedMessage('max_tokens')],
    [messages, chat, { stop_reason: 'model_context_window_exceeded' }, choice('length'), choice('stop')],
    [messages, messages, { stop_reason: 'model_context_window_exceeded' }, zeroedMessage('model_context_window_exceeded'), zeroedMessage('max_tokens')],
    [messages, responses, { stop_reason: 'tool_use', content: [{ type: 'tool_use' }] }, response(), response('max_output_tokens')],
    [gemini, messages, candidate('MAX_TOKENS'), zeroedMessage('max_tokens'), zeroedMessage('end_turn')],
    [gemini, chat, candidate('RECITATION'), choice('content_filter'), choice('stop')],
    [gemini, gemini, candidate('RECITATION'), candidate('RECITATION'), candidate('SAFETY')],
    [chat, chat, choice('stop', undefined, { tool_calls: [{}] }), choice('tool_calls'), choice('stop')],
    [chat, chat, choice('unnamed'), choice('unnamed'), choice('stop')],
  ]) {
    check(source, target, raw, delivered, undefined, target === messages ? unknownUsage : undefined);
    assert.throws(() => check(source, target, raw, changed), /finish reason/u);
  }
  check(chat, chat, choice('model_length'), choice('length'), 'mistral');
  assert.throws(() => check(chat, chat, choice('model_length'), choice('length')), /finish reason/u);
  assert.throws(() => check(chat, chat, choice('tool_calls'), choice('stop')), /requires a tool call/u);
});

test('a terminal event alone cannot replace its stop evidence', () => {
  const ended = { type: 'message_stop' };
  const stop = { type: 'message_delta', delta: { stop_reason: 'end_turn' } };
  const intact = [stop, ended];
  for (const damaged of [[ended], [ended, stop], [stop, stop, ended]]) {
    assert.throws(() => check(messages, messages, intact, damaged), /stop reason/u);
    assert.throws(() => check(messages, messages, damaged, damaged), /stop reason/u);
  }
  const incomplete = { type: 'response.incomplete', response: response('max_output_tokens') };
  check(responses, responses, [incomplete], [{ event: incomplete.type, data: JSON.stringify(incomplete) }]);
  assert.throws(() => check(responses, responses, [incomplete], [{ event: incomplete.type, data: 'private content' }]),
    { message: 'the stream event did not parse' });
  for (const damaged of [response(), { status: 'incomplete' }, response('content_filter')]) {
    assert.throws(() => check(responses, responses, [incomplete], [{ ...incomplete, response: damaged }]), /terminal|finish reason/u);
  }
});

test('missing counts, zero, and wire-required defaults are distinct', () => {
  const zero = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const empty = choice('stop');
  const reported = choice('stop', zero);
  check(chat, chat, reported, reported);
  const zeroed = zeroedMessage('end_turn');
  check(chat, messages, empty, zeroed, undefined, unknownUsage);
  assert.throws(() => check(chat, messages, empty, zeroed), /usage_unknown/u);
  assert.throws(() => check(chat, messages, empty, { stop_reason: 'end_turn' }, undefined, unknownUsage), /reported as zero/u);
  check(chat, responses, reported, { status: 'completed', usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0,
    input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } });
  assert.throws(() => check(chat, chat, empty, reported), /token usage/u);
  assert.throws(() => check(chat, chat, reported, empty), /token usage/u);
  for (const field of Object.keys(zero)) {
    const partial = { ...zero, [field]: undefined };
    assert.throws(() => check(chat, chat, reported, choice('stop', partial)), /token usage/u);
  }
  const cached = choice('stop', { ...zero, prompt_tokens_details: { cached_tokens: 0 } });
  assert.throws(() => check(chat, chat, cached, reported), /cached token usage/u);
  const malformed = choice('stop', { ...zero, completion_tokens: 'private' });
  assert.throws(() => check(chat, chat, malformed, malformed), { message: 'invalid Chat token usage' });
});

test('streamed Chat checks split, choice and per-round counts against the final caller snapshot', () => {
  const finish = choice('stop');
  const usage = { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19, completion_tokens_details: { reasoning_tokens: 5 } };
  const delivered = [finish, { usage }];
  const inferred = [finish, { usage: { ...usage, total_tokens: undefined } }];
  check(chat, chat, inferred, delivered);
  assert.throws(() => check(chat, chat, inferred, [finish, { usage: { ...usage, completion_tokens: 12, total_tokens: 24 } }]), /generated token usage/u);
  const split = [{ usage: { prompt_tokens: 12 } }, finish, { usage: { ...usage, prompt_tokens: undefined, completion_tokens: 2 } }];
  const inside = [{ choices: [{ finish_reason: 'stop', usage }] }];
  const rounds = [{ usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 } }, finish,
    { usage: { ...usage, prompt_tokens: 8, completion_tokens: 6, total_tokens: 14 } }];
  for (const [raw, provider] of [[split], [inside], [rounds, 'digitalocean']]) {
    assert.equal(check(chat, chat, raw, delivered, provider).usage.usageAfterFinish, true);
    assert.throws(() => check(chat, chat, raw, [finish], provider), /token usage/u);
    assert.throws(() => check(chat, chat, raw, [finish, { usage: { ...usage, completion_tokens: 2 } }], provider), /generated token usage/u);
  }
  assert.throws(() => check(chat, chat, rounds, delivered), /input token usage/u);
});

test('Messages counts cache reads and writes separately, and needs final output even with a start estimate', () => {
  const start = { type: 'message_start', message: { usage: { input_tokens: 8, cache_read_input_tokens: 3, cache_creation_input_tokens: 2, output_tokens: 5 } } };
  const finish = (details) => ({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5, output_tokens_details: details } });
  const stop = { type: 'message_stop' };
  const raw = [start, finish({ reasoning_tokens: 4 }), stop];
  const current = finish({ thinking_tokens: 4 });
  const delivered = [start, current, stop];
  assert.equal(check(messages, messages, raw, delivered, 'alibaba').nativeUsage.totalTokens, 18);
  assert.throws(() => check(messages, messages, raw, [start, { ...current, usage: undefined }, stop], 'alibaba'), /token usage/u);
  const changed = { ...start, message: { usage: { ...start.message.usage, cache_read_input_tokens: 2, cache_creation_input_tokens: 3 } } };
  assert.throws(() => check(messages, messages, raw, [changed, current, stop], 'alibaba'), /cached token usage/u);
});

test('Gemini thought and tool counts enter the translated totals exactly once', () => {
  const metadata = { promptTokenCount: 7, toolUsePromptTokenCount: 2, candidatesTokenCount: 3, thoughtsTokenCount: 4, totalTokenCount: 16 };
  const raw = candidate('STOP', metadata);
  const usage = { prompt_tokens: 9, completion_tokens: 7, total_tokens: 16, completion_tokens_details: { reasoning_tokens: 4 } };
  check(gemini, chat, raw, choice('stop', usage));
  assert.throws(() => check(gemini, chat, raw, choice('stop', { ...usage, completion_tokens: 3 })), /generated token usage/u);
  assert.throws(() => check(gemini, gemini, raw, candidate('STOP', { ...metadata, candidatesTokenCount: 7, thoughtsTokenCount: 0 })), /reasoning token usage/u);
  assert.throws(() => check(gemini, gemini, raw, candidate('STOP', { ...metadata, promptTokenCount: 9, toolUsePromptTokenCount: 0 })), /tool prompt token usage/u);
});

test('each public surface discloses replaced stops and missing usage written as zero', async () => {
  onTestFinished(closeConsumers);
  const { authority, cells } = await qualificationAuthority();
  const cell = pinnedCells(authority, cells).find((entry) => entry.dialect === chat && entry.clientDialect === messages && !entry.tokenEndpoint);
  assert.ok(cell, 'a Messages pin on a Chat host');
  const scoped = pinnedQualificationAuthority(authority, cell);
  const credentials = fixtureCredentials(authority, 'fixture-key');
  const fixture = nativeFixture(cell, false, 'hello');
  fixture.json.choices[0].finish_reason = 'private-reason';
  delete fixture.json.usage;
  for (const job of liveJobs([cell])) {
    const run = (remove) => {
      const observed = (call) => async (...args) => {
        const output = await call(...args);
        if (!output.ok) return output;
        assert.equal(output.result.stop_reason, 'end_turn');
        assert.deepEqual(output.result.usage, { input_tokens: 0, output_tokens: 0 });
        const losses = job.surface === 'gateway' ? output.fidelityReport.degradations : output.answerLosses;
        if (remove) {
          const index = losses.findIndex((loss) => loss.code === 'provider.degradation.answer.' + remove);
          assert.ok(index >= 0);
          losses.splice(index, 1);
        }
        return output;
      };
      return runLiveCell(job, { authority: scoped, credentials, timeoutMs: 60_000, maxOutputTokens: 64,
        environment: process.env, recorded: () => [fixture], consume: observed(consume), consumeGateway: observed(consumeGateway) });
    };
    const intact = await run();
    assert.equal(intact.disposition, 'passed', job.surface + ' ' + describeOutcome(intact));
    for (const remove of ['stop_reason_replaced', 'usage_unknown']) {
      const damaged = await run(remove);
      assert.equal(damaged.disposition, 'qualification-failure', job.surface + ' ' + describeOutcome(damaged));
      assert.ok(damaged.error.message.includes(remove), describeOutcome(damaged));
      assert.doesNotMatch(JSON.stringify(damaged), /private-reason/u);
    }
  }
});
