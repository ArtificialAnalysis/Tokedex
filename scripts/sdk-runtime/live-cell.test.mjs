import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { onTestFinished, test } from 'vitest';
import { REPLAY_TIME_MS, agenticCells, budgetCells, fixtureCredentials, liveDispatchAuthority, orderedCells, orderedDispatch, pinnedCells, schemaCells, orderedQualificationAuthority, pinnedQualificationAuthority, qualificationAuthority, singletonQualificationAuthority } from './authority.mjs';
import { agentDelivered, agentFixtures, agentKeys, agentPrompt, agentRequest, agentValues } from './live-agent.mjs';
import { retryAfterMs, retryInfoMs } from './consumer-runner.mjs';
import { nativeFixture } from './fixtures.mjs';
import { consumeGateway } from './gateway-consumer.mjs';
import {
  ANSWER, PROMPT, CAPACITY_WAITS_MS, SURFACES, assertPackagesUnchanged, cellId, describeOutcome, followUpAttempts, interleaveByProvider, isCapacity, isProviderOutage, isTransient, liveJobs, liveOutcome, maxAttempts, missingCredentials, streams, nativeRequest, providerLimiter, replyOutcome, usageOutcome, retriedMiss, retryDelay, retryHintMs, runLiveCell, selectJobs, slotPool,
} from './live-cell.mjs';
import { assertLiveDispatch, resolvedOrigin } from './live-support.mjs';
import { providerSignal } from './live-provider-errors.mjs';
import { closeConsumers, consume } from './parity.mjs';

const typescriptRoot = fileURLToPath(new URL('../../typescript/', import.meta.url));
const { authority, cells } = await qualificationAuthority();
const byDialect = (dialect, predicate = () => true) => cells.find((cell) => cell.dialect === dialect && predicate(cell));
const credentials = fixtureCredentials(authority, 'fixture-key');
const replayed = (text) => (job) => [nativeFixture(job.cell, job.operation === 'stream', text)];
const context = (cell, overrides = {}) => ({
  authority: singletonQualificationAuthority(authority, cell), credentials, environment: process.env,
  timeoutMs: 60_000, maxOutputTokens: cell.scenario === 'thinking-budget' ? 8192 : 64, retryDelayMs: 0, consume, consumeGateway, ...overrides,
});

const chatBody = (cell) => ({ messages: [{ role: 'user', content: PROMPT }], model: cell.upstreamModelId, max_completion_tokens: 64 });

// A buffered provider exchange for stand-in consumers. A test can return a
// different client result to exercise loss or corruption in the integration.
function withNativeJson(output, native = output.result) {
  const requests = [...output.requests];
  requests[requests.length - 1] = { ...requests.at(-1), nativeResponse: { complete: true, status: requests.at(-1).status, text: JSON.stringify(native) } };
  return { ...output, requests };
}

test('every API format passes through every SDK and the gateway, buffered and streamed', async () => {
  onTestFinished(closeConsumers);
  const selected = [
    byDialect('openai.chat-completions'), byDialect('openai.responses'),
    byDialect('anthropic.messages', (cell) => cell.slotResolverRefs?.resource !== undefined), byDialect('google.generate-content'),
    byDialect('anthropic.messages', (cell) => cell.nativeTransport?.messagesEnvelope?.streamFraming === 'aws-event-stream'),
  ];
  for (const job of liveJobs(selected)) {
    const record = await runLiveCell(job, context(job.cell, { recorded: replayed(ANSWER) }));
    assert.equal(record.disposition, 'passed', `${job.id}: ${JSON.stringify(record.error)}`);
    assert.equal(record.attempts.length, 1);
    assert.equal(record.attempts[0].requests.length, 1);
  }
});

test('an unenforced schema requires disclosure and accepts either a match or prose on the first call', async () => {
  onTestFinished(closeConsumers);
  for (const dialect of ['anthropic.messages', 'openai.chat-completions']) {
    const job = schemaJob(false, dialect);
    assert.equal(nativeRequest(job.cell, 'create', 64).messages[0].content, 'Reply with just the plain text word hello. Do not use JSON.');
    for (const [answer, observed] of [[ANSWER, 'outside'], [IN_SCHEMA, 'matched']]) {
      const record = await runLiveCell(job, context(job.cell, { recorded: answers(answer, ANSWER) }));
      assert.deepEqual([record.disposition, record.attempts.length], ['passed', 1], describeOutcome(record));
      const { liveTransport, ...outcome } = liveOutcome(record);
      assert.equal(liveTransport[0].complete, true);
      assert.deepEqual(outcome, {
        liveIntegration: 'passed', liveCapability: { control: 'json-schema', guaranteed: false, observations: [observed] },
      });
    }
    const damaged = await runLiveCell(job, context(job.cell, { recorded: answers(IN_SCHEMA),
      ...observedConsumers((output) => { output.decisions = []; }) }));
    assert.equal(damaged.disposition, 'qualification-failure', describeOutcome(damaged));
    assert.equal(liveOutcome(damaged).liveIntegration, undefined);
    const mislabeled = await runLiveCell(job, context(job.cell, { recorded: answers(IN_SCHEMA),
      ...observedConsumers((output) => { output.decisions.at(-1).fidelity = 'native'; }) }));
    assert.equal(mislabeled.disposition, 'qualification-failure', describeOutcome(mislabeled));
  }
});

test('a JSON schema cell on a host recorded as honouring it passes on a schema answer and fails as a stale fact on prose', async () => {
  onTestFinished(closeConsumers);
  const cell = schemaCells(authority, cells).find((candidate) => candidate.dialect === 'anthropic.messages' && candidate.schemaHonoured);
  assert.ok(cell, 'a Messages deployment whose route honours a JSON schema');
  for (const [answer, disposition] of [['{"greeting":"Hello."}', 'passed'], [ANSWER, 'stale-fact']]) {
    const job = { id: cellId('typescript', 'create', cell.key), surface: 'typescript', operation: 'create', cell };
    const record = await runLiveCell(job, context(cell, { recorded: replayed(answer) }));
    assert.equal(record.disposition, disposition, JSON.stringify(record.error));
    assert.equal(record.attempts.length, disposition === 'passed' ? 1 : 3, 'only a reply that disagrees is asked for again');
    const meta = liveOutcome(record);
    assert.equal(meta.liveIntegration, 'passed');
    assert.deepEqual(meta.liveCapability, { control: 'json-schema', guaranteed: true,
      observations: disposition === 'passed' ? ['matched'] : ['outside', 'outside', 'outside'] });
    if (disposition === 'stale-fact') assert.match(describeOutcome(record), /^stale-fact: .* on 3 of 3 calls: review the fact/u);
  }
});

test('an advertised schema or budget still requires a fidelity report on every surface', async () => {
  onTestFinished(closeConsumers);
  const budget = budgetCells(cells).find((cell) => cell.thinkingBudget === 'accepted');
  assert.ok(budget);
  for (const job of liveJobs([schemaJob(true).cell, budget])) {
    const run = (inspect) => runLiveCell(job, context(job.cell, {
      recorded: replayed(job.cell === budget ? '109' : IN_SCHEMA), ...observedConsumers(inspect),
    }));
    const intact = await run(() => {});
    assert.equal(intact.disposition, 'passed', `${job.id}: ${describeOutcome(intact)}`);
    const damaged = await run((output) => {
      if (job.surface === 'gateway') delete output.fidelityReport;
      else delete output.decisions;
    });
    assert.equal(damaged.disposition, 'qualification-failure', job.id);
    assert.equal(liveOutcome(damaged).liveIntegration, undefined);
    assert.equal(liveOutcome(damaged).liveCapability, undefined);
  }
});

test('GenerateContent schema probes require the admitted policy for both strict-only and best-effort Groups', async () => {
  onTestFinished(closeConsumers);
  const schemas = schemaCells(authority, cells).filter((cell) => cell.dialect === 'google.generate-content' && cell.schemaHonoured);
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const account = JSON.stringify({ type: 'service_account', private_key_id: 'fixture-id', client_email: 'test@fixture.example',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
  const token = { json: { access_token: 'fixture', expires_in: 3600, token_type: 'Bearer' } };
  for (const expected of ['strict', 'best_effort']) {
    const cell = schemas.find((candidate) => authority.deploymentGroups.some((group) => group.publicModelId === candidate.alias
      && group.operations.some(({ fidelityAdmission }) => expected === 'strict'
        ? fidelityAdmission.requestModes.join() === 'strict'
        : fidelityAdmission.degradationDecisions.some((decision) => decision.degradationId === 'approximate-thinking-budget-as-level'))));
    assert.ok(cell, `a GenerateContent Group serving ${expected} by default`);
    const scoped = singletonQualificationAuthority(authority, cell);
    const keys = fixtureCredentials(scoped, cell.tokenEndpoint ? account : 'fixture-key');
    const fixtures = (stream) => [...(cell.tokenEndpoint ? [token] : []), nativeFixture(cell, stream, IN_SCHEMA)];
    for (const job of liveJobs([cell])) {
      const report = (output) => job.surface === 'gateway' ? output.fidelityReport : output.decisions.at(-1);
      const probe = (inspect) => runLiveCell(job, { authority: scoped, credentials: keys, timeoutMs: 60_000, maxOutputTokens: 64,
        recorded: () => fixtures(false), ...observedConsumers((output) => inspect(report(output))) });
      const intact = await probe((decision) => assert.equal(decision?.policy, expected));
      assert.equal(intact.disposition, 'passed', `${job.id}: ${describeOutcome(intact)}`);
      const wrong = await probe((decision) => { decision.policy = expected === 'strict' ? 'best_effort' : 'strict'; });
      assert.equal(wrong.disposition, 'qualification-failure', job.id);
      assert.match(wrong.error.message, /the caller must receive the Group/u);
      assert.equal(liveOutcome(wrong).liveIntegration, undefined);
      // A real approximation distinguishes the default from strict even when both accept the original schema.
      if (expected === 'strict') continue;
      for (const fidelity of [undefined, 'best_effort', 'strict']) {
        const input = nativeRequest(cell, 'stream', 4096);
        input.generationConfig.thinkingConfig = { thinkingBudget: 1024 };
        const command = { authority: scoped, credentials: keys, observeFidelity: true, operation: 'native.generate_content.stream',
          input, fixtures: fixtures(true),
          ...(fidelity && { fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity } }) };
        const output = job.surface === 'gateway' ? await consumeGateway(command) : await consume(job.surface, command);
        if (fidelity === 'strict') {
          assert.equal(output.ok, false, job.id);
          assert.match(output.error.message, /reasoning|thinking/u);
          assert.deepEqual(output.requests, [], job.id);
          continue;
        }
        assert.equal(output.ok, true, `${job.id}: ${JSON.stringify(output.error)}`);
        assert.deepEqual(output.requests.at(-1).body.generationConfig.thinkingConfig, { thinkingLevel: 'low' });
        assert.equal(replyOutcome(cell.dialect, true, output.result).text, IN_SCHEMA);
        assert.equal(report(output)?.policy, 'best_effort', job.id);
        assert.deepEqual(report(output).degradations.map(({ code, source, target }) => ({ code, source, target })),
          [{ code: 'provider.degradation.google.thinking_budget_as_level', source: '1024', target: 'low' }]);
      }
    }
  }
});

test('a thinking budget cell fails as a stale fact when the thinking contradicts the fact, and passes when it proves nothing', async () => {
  onTestFinished(closeConsumers);
  const budgets = budgetCells(cells);
  for (const honoured of [true, false]) {
    const cell = budgets.find((candidate) => (candidate.thinkingBudget === 'accepted') === honoured);
    assert.ok(cell, `a Messages deployment whose budget is ${honoured ? '' : 'not '}recorded as honoured`);
    const past = honoured ? 'stale-fact' : 'passed';
    // A long answer after bounded thinking still kept to the budget, and a model that thought briefly by itself shows nothing.
    for (const [thinkingTokens, outputTokens, disposition, text = '109'] of [[1024, 4000, 'passed'], [4000, 4096, past], [4096, 4096, honoured ? 'stale-fact' : 'provider-unavailable', ''], [300, 400, 'passed']]) {
      const job = { id: cellId('typescript', 'create', cell.key), surface: 'typescript', operation: 'create', cell };
      const fixture = nativeFixture(cell, false, text);
      fixture.json.usage = { ...fixture.json.usage, output_tokens: outputTokens, output_tokens_details: { thinking_tokens: thinkingTokens } };
      const record = await runLiveCell(job, context(cell, { recorded: () => [fixture] }));
      assert.equal(record.disposition, disposition, `honoured=${honoured} thinking=${thinkingTokens}: ${JSON.stringify(record.error)}`);
      if (text === '') assert.equal(liveOutcome(record).liveIntegration, undefined, 'a count alone cannot verify reasoning delivery');
      const count = disposition === 'stale-fact' ? 3 : 1;
      assert.equal(record.attempts.length, count, 'only thinking that disagrees is asked for again');
      const observation = thinkingTokens === 300 ? 'inconclusive' : thinkingTokens === 1024 ? 'within' : 'exceeded';
      assert.deepEqual(liveOutcome(record).liveCapability, { control: 'thinking-budget', guaranteed: honoured, observations: Array(count).fill(observation) });
    }
  }
});

test('a Messages budget probe uses the standalone minimum and checks the corresponding thinking count', async () => {
  onTestFinished(closeConsumers);
  const cell = budgetCells(cells).find((candidate) => candidate.providerApiId === 'novita-messages');
  assert.equal(cell?.thinkingBudget, 'ignored');
  assert.equal(nativeRequest(cell, 'create', 6000).max_tokens, 6000);
  assert.throws(() => nativeRequest(cell, 'create', 4096), /output limit above 4096/u);
  const job = { id: cellId('typescript', 'create', cell.key), surface: 'typescript', operation: 'create', cell };
  for (const [tokens, observation] of [[2048, 'within'], [8192, 'exceeded']]) {
    const fixture = nativeFixture(cell, false, tokens === 8192 ? '' : '109');
    fixture.json.usage = { input_tokens: 56, output_tokens: 8192, output_tokens_details: { thinking_tokens: tokens } };
    if (tokens === 8192) {
      fixture.json.content = [{ type: 'thinking', thinking: 'private', signature: 'fixture' }];
      fixture.json.stop_reason = 'max_tokens';
    }
    const sent = [];
    const result = await runLiveCell(job, context(cell, { maxOutputTokens: 8192, recorded: () => [fixture],
      ...observedConsumers(({ requests }) => sent.push(requests[0].body)) }));
    assert.equal(result.disposition, 'passed', describeOutcome(result));
    assert.deepEqual(liveOutcome(result).liveCapability.observations, [observation]);
    assert.equal(liveOutcome(result).liveReasoningExhausted, tokens === 8192 ? true : undefined);
    assert.equal(sent.length, 1);
    for (const damage of [
      (output) => { output.decisions.at(-1).degradations[0].action = 'drop'; },
      (output) => { delete output.result.usage.output_tokens_details; },
    ]) {
      const damaged = await runLiveCell(job, context(cell, { recorded: () => [fixture], ...observedConsumers(damage) }));
      assert.equal(damaged.disposition, 'qualification-failure', describeOutcome(damaged));
      assert.equal(liveOutcome(damaged).liveCapability, undefined);
    }
    for (const request of sent) {
      assert.deepEqual(request.thinking, { type: 'enabled', budget_tokens: 2048 });
      assert.equal(request.max_tokens, 8192);
      assert.equal(request.output_config?.effort, undefined);
    }
  }
});

test('a Messages budget probe verifies the thinking blocks, limit and usage even without a thinking subtotal', async () => {
  onTestFinished(closeConsumers);
  const budgets = budgetCells(cells).filter((cell) => cell.thinkingBudget === 'ignored');
  const signed = { type: 'thinking', thinking: 'private thought', signature: 'private signature' };
  const opaque = { type: 'redacted_thinking', data: 'private data' };
  const empty = { type: 'text', text: '' };
  const usage = { input_tokens: 56, output_tokens: 4096 };
  const counted = { ...usage, output_tokens_details: { thinking_tokens: 4096 } };
  for (const [domain, content, counts] of [
    ['alibaba.messages.conversation', [{ type: 'thinking', thinking: 'private thought' }, empty], usage],
    ['zai.messages.conversation', [signed], usage],
    ['minimax.messages.conversation', [signed], counted],
    ['meta.messages.conversation', [opaque], counted],
  ]) {
    const cell = budgets.find((candidate) => candidate.continuationDomainId === domain && !candidate.minimumThinkingBudgetWithoutEffort);
    assert.ok(cell, domain);
    const fixture = nativeFixture(cell, false, '');
    Object.assign(fixture.json, { content, usage: counts, stop_reason: 'max_tokens' });
    for (const job of liveJobs([cell])) {
      const run = (inspect) => runLiveCell(job, context(cell, { recorded: () => [fixture], ...observedConsumers(inspect) }));
      const result = await run(() => {});
      assert.equal(result.disposition, 'passed', `${job.id}: ${describeOutcome(result)}`);
      const meta = liveOutcome(result);
      assert.equal(meta.liveReasoningExhausted, true);
      assert.equal(meta.liveIntegration, 'passed');
      assert.deepEqual(meta.liveCapability, { control: 'thinking-budget', guaranteed: false, observations: ['exceeded'] });
      const damaged = await run(({ result }) => {
        const block = result.content[0];
        if (block.type === 'redacted_thinking') block.data = 'changed';
        else if (block.signature) block.signature = 'changed';
        else block.thinking = 'changed';
      });
      assert.equal(damaged.disposition, 'qualification-failure', job.id);
      assert.equal(liveOutcome(damaged).liveReasoningExhausted, undefined);
      assert.doesNotMatch(JSON.stringify([result, damaged]), /private/u);
    }
  }
  const guaranteed = budgetCells(cells).find((cell) => cell.thinkingBudget === 'accepted' && !cell.minimumThinkingBudgetWithoutEffort);
  const [job] = liveJobs([guaranteed], { surfaces: ['typescript'] });
  const fixture = nativeFixture(guaranteed, false, '');
  Object.assign(fixture.json, { content: [signed], usage, stop_reason: 'max_tokens' });
  const stale = await runLiveCell(job, context(guaranteed, { recorded: () => [fixture] }));
  assert.equal(stale.disposition, 'stale-fact', describeOutcome(stale));
  assert.equal(liveOutcome(stale).liveReasoningExhausted, true);
  assert.deepEqual(liveOutcome(stale).liveCapability.observations, ['exceeded', 'exceeded', 'exceeded']);
});

test('every surface checks signed and redacted budget replies even beside visible text or an ambiguous cutoff', async () => {
  onTestFinished(closeConsumers);
  const budgets = budgetCells(cells).filter((cell) => cell.thinkingBudget === 'ignored' && !cell.minimumThinkingBudgetWithoutEffort);
  const opaque = { type: 'redacted_thinking', data: 'private data' };
  const signed = { type: 'thinking', thinking: 'private thought', signature: 'private signature' };
  for (const [domain, block, text, stop_reason, output_tokens, thinking_tokens] of [
    ['meta.messages.conversation', opaque, '109', 'end_turn', 1027, 1024],
    ['zai.messages.conversation', signed, '10', 'max_tokens', 4096, 4094],
    ['meta.messages.conversation', opaque, '', 'max_tokens', 4178, 4096],
    ['zai.messages.conversation', signed, '', 'max_tokens', 4120, 4096],
  ]) {
    const cell = budgets.find((candidate) => candidate.continuationDomainId === domain);
    assert.ok(cell, domain);
    const fixture = nativeFixture(cell, false, text);
    fixture.json.content = text ? [block, ...fixture.json.content] : [block];
    fixture.json.stop_reason = stop_reason;
    fixture.json.usage = { input_tokens: 54, output_tokens, output_tokens_details: { thinking_tokens } };
    for (const job of liveJobs([cell])) {
      const run = (inspect) => runLiveCell(job, context(cell, { recorded: () => [fixture], ...observedConsumers(inspect) }));
      const intact = await run(() => {});
      assert.equal(intact.disposition, text ? 'passed' : 'provider-unavailable', `${job.id}: ${describeOutcome(intact)}`);
      const meta = liveOutcome(intact);
      assert.equal(meta.liveIntegration, 'passed', job.id);
      assert.equal(meta.liveReasoningExhausted, undefined);
      assert.deepEqual(meta.liveCapability.observations, [thinking_tokens === 1024 ? 'within' : 'exceeded']);
      if (!text) {
        assert.equal(meta.liveOutcome, 'provider-unavailable');
        assert.equal(meta.liveCapability.guaranteed, false);
        assert.match(meta.liveReason, /more output tokens than requested/u);
        assert.match(meta.liveReason, /thinking budget of 1024/u);
        assert.ok(meta.liveReason.includes(`finish=max_tokens limit=4096 tokens(input=54 output=${output_tokens} total=? reasoning=4096) text=empty`));
        assert.equal(intact.attempts.length, 1);
        assert.doesNotMatch(JSON.stringify(meta), /private/u);
        for (const damage of [
          ({ result }) => { result.usage.output_tokens--; },
          ({ result }) => { delete result.usage.output_tokens_details; },
          ({ result }) => { result.stop_reason = 'end_turn'; },
          ({ requests }) => { requests[0].body.thinking.budget_tokens++; },
          (output) => { (output.fidelityReport ?? output.decisions.at(-1)).degradations = []; },
        ]) {
          const damaged = await run(damage);
          assert.equal(damaged.disposition, 'qualification-failure', describeOutcome(damaged));
          assert.equal(liveOutcome(damaged).liveIntegration, undefined);
          assert.equal(liveOutcome(damaged).liveCapability, undefined);
        }
      }
      const field = block.type === 'redacted_thinking' ? 'data' : 'signature';
      for (const corrupt of [
        (blocks) => { if (field === 'data') blocks.shift(); else delete blocks[0].signature; },
        (blocks) => { blocks[0][field] = blocks[0][field].replace('private', 'changed'); },
      ]) {
        const damaged = await run(({ result }) => corrupt(result.content));
        assert.equal(damaged.disposition, 'qualification-failure', job.id);
        assert.equal(liveOutcome(damaged).liveCapability, undefined);
        assert.equal(liveOutcome(damaged).liveIntegration, undefined);
        assert.doesNotMatch(JSON.stringify(damaged), /private/u);
      }
    }
  }
});

test('an incomplete or contradictory Messages budget reply cannot verify reasoning exhaustion', async () => {
  onTestFinished(closeConsumers);
  const cell = budgetCells(cells).find((candidate) => candidate.thinkingBudget === 'ignored' && !candidate.minimumThinkingBudgetWithoutEffort);
  const [job] = liveJobs([cell], { surfaces: ['typescript'] });
  const thought = { type: 'thinking', thinking: 'private thought' };
  for (const [content, output_tokens, thinking_tokens, stop_reason = 'max_tokens'] of [
    [[thought], 4096, 4095], [[thought], 4096, 0], [[thought], 4095], [[thought], 4096, undefined, 'end_turn'],
    [[{ type: 'text', text: '' }], 4096, 4096], [[{ type: 'thinking', thinking: ' ' }], 4096],
    [[{ type: 'redacted_thinking', data: 'private data' }], 4096],
    [[{ type: 'redacted_thinking', data: 'private data' }], 4176],
    [[{ type: 'redacted_thinking', data: 'private data' }], 4176, 0],
    [[{ type: 'redacted_thinking', data: 'private data' }], 4176, 4095],
    [[{ type: 'redacted_thinking', data: 'private data' }], 4176, 4096, 'end_turn'],
    [[{ type: 'text', text: '' }], 4176, 4096],
  ]) {
    const fixture = nativeFixture(cell, false, '');
    const usage = { input_tokens: 56, output_tokens, ...(thinking_tokens !== undefined && { output_tokens_details: { thinking_tokens } }) };
    Object.assign(fixture.json, { content, usage, stop_reason });
    const record = await runLiveCell(job, context(cell, { recorded: () => [fixture] }));
    assert.equal(record.disposition, 'provider-unavailable', `${stop_reason} ${thinking_tokens}/${output_tokens} — ${describeOutcome(record)}`);
    assert.equal(liveOutcome(record).liveReasoningExhausted, undefined);
    assert.equal(liveOutcome(record).liveIntegration, undefined);
  }
  const fixture = nativeFixture(cell, false, '');
  Object.assign(fixture.json, { content: [thought], stop_reason: 'max_tokens', usage: { input_tokens: 56, output_tokens: 4096 } });
  for (const corrupt of [
    (result) => { result.usage.output_tokens--; },
    (result) => { result.usage.output_tokens_details = { thinking_tokens: 4096 }; },
    (result) => { result.stop_reason = 'end_turn'; },
    (result) => { result.content.push({ type: 'tool_use' }); },
    (result) => { result.content.push({ type: 'redacted_thinking', data: ' ' }); },
  ]) {
    const record = await runLiveCell(job, context(cell, { recorded: () => [fixture], ...observedConsumers(({ result }) => corrupt(result)) }));
    assert.equal(record.disposition, 'qualification-failure', describeOutcome(record));
    assert.equal(liveOutcome(record).liveCapability, undefined);
  }
});

test('a Messages pin checks the combination of budget and effort before dispatch on every surface', async () => {
  onTestFinished(closeConsumers);
  const pin = pinnedCells(authority, cells).find((cell) => cell.providerApiId === 'novita-messages' && cell.clientDialect === 'anthropic.messages');
  assert.ok(pin);
  const scoped = pinnedQualificationAuthority(authority, pin);
  const enabled = (budget_tokens) => ({ type: 'enabled', budget_tokens });
  const cases = [
    [enabled(1024), undefined, false], [enabled(2047), undefined, false], [enabled(2048), undefined, true],
    [enabled(1024), 'high', true], [enabled(2048), 'medium', false],
    [{ type: 'adaptive' }, 'medium', false], [{ type: 'adaptive' }, 'high', true], [undefined, 'medium', true],
  ];
  for (const surface of SURFACES) for (const operation of ['create', 'stream']) for (const fidelity of [undefined, 'best_effort', 'strict']) {
    for (const [thinking, effort, accepted] of cases) {
      const input = { ...nativeRequest(pin, operation, 4096), ...(thinking && { thinking }), ...(effort && { output_config: { effort } }) };
      const command = { authority: scoped, operation: 'native.messages.' + operation, credentials, providers: pin.pin.providers, input,
        fixtures: [nativeFixture(pin, operation === 'stream', ANSWER)],
        ...(fidelity && { fidelity, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity } }) };
      const output = surface === 'gateway' ? await consumeGateway(command) : await consume(surface, command);
      const serves = accepted && !(thinking?.type === 'enabled' && fidelity === 'strict');
      const label = JSON.stringify({ surface, operation, fidelity, thinking, effort, error: output.error });
      assert.deepEqual([output.ok, output.requests.length], [serves, serves ? 1 : 0], label);
      if (serves) {
        assert.deepEqual(output.requests[0].body.thinking, thinking, label);
        assert.equal(output.requests[0].body.output_config?.effort, effort, label);
      } else assert.match(output.error.message, /reasoning|thinking|effort|budget/i, label);
    }
  }
});

// One recorded answer per call, the last repeated; each is a reply's text or a change to its fixture.
const answers = (...replies) => {
  let call = 0;
  return (job) => {
    const reply = replies[Math.min(call++, replies.length - 1)];
    if (typeof reply === 'string') return replayed(reply)(job);
    const [fixture] = replayed(ANSWER)(job);
    return [reply(fixture)];
  };
};
const IN_SCHEMA = '{"greeting":"Hello."}';
const schemaJob = (honoured, dialect = 'openai.chat-completions') => {
  const cell = schemaCells(authority, cells).find((candidate) => candidate.dialect === dialect && candidate.schemaHonoured === honoured);
  assert.ok(cell, `a ${dialect} deployment whose route ${honoured ? 'honours' : 'does not honour'} a JSON schema`);
  return { id: cellId('typescript', 'create', cell.key), surface: 'typescript', operation: 'create', cell };
};
const cutOff = (text) => (fixture) => {
  const [choice] = fixture.json.choices;
  return { json: { ...fixture.json, choices: [{ ...choice, message: { ...choice.message, content: text }, finish_reason: 'length' }] } };
};
const refusal = (status) => () => ({ status, json: { error: { type: 'fixture', message: 'refused' } } });

test('a single reply that disagrees with a JSON schema fact leaves the cell unverified and is reported as mixed', async () => {
  onTestFinished(closeConsumers);
  const { cell } = schemaJob(true);
  for (const [replies, calls] of [[[ANSWER, IN_SCHEMA], '1 of 2'], [[ANSWER, ANSWER, IN_SCHEMA], '2 of 3']]) {
    for (const job of liveJobs([cell])) {
      const record = await runLiveCell(job, context(cell, { recorded: answers(...replies) }));
      assert.deepEqual([record.disposition, record.mixedFact, record.attempts.length], ['provider-unavailable', true, replies.length], job.id);
      const meta = liveOutcome(record);
      assert.equal(meta.liveIntegration, 'passed');
      assert.equal(meta.liveMixedFact, true);
      assert.deepEqual(meta.liveCapability.observations, replies.map((reply) => reply === IN_SCHEMA ? 'matched' : 'outside'));
      assert.ok(describeOutcome(record).includes(`mixed replies, with ${calls} calls against the reviewed fact`), describeOutcome(record));
    }
  }
});

test('a thinking budget reply that disagrees once is asked for again and reported as mixed', async () => {
  const thought = (tokens) => (fixture) => ({ json: { ...fixture.json, usage: { ...fixture.json.usage, output_tokens: 4096, output_tokens_details: { thinking_tokens: tokens } } } });
  const [kept, past, short] = [thought(1024), thought(4000), thought(300)];
  const cell = budgetCells(cells).find((candidate) => candidate.thinkingBudget === 'accepted');
  const job = { id: cellId('typescript', 'create', cell.key), surface: 'typescript', operation: 'create', cell };
  const run = (...replies) => runLiveCell(job, context(cell, { recorded: answers(...replies) }));
  const mixed = await run(past, kept);
  assert.deepEqual([mixed.disposition, mixed.mixedFact, mixed.attempts.length], ['provider-unavailable', true, 2]);
  assert.deepEqual(liveOutcome(mixed).liveCapability.observations, ['exceeded', 'within']);
  const unproved = await run(past, short);
  assert.deepEqual([unproved.disposition, unproved.mixedFact, unproved.attempts.length], ['provider-unavailable', undefined, 3], 'repeats that prove nothing never pass the cell');
  assert.equal((await run(past, short, past)).disposition, 'stale-fact');
});

test('a reply cut off at the output limit is an unverified warning, never evidence about the schema', async () => {
  const blank = cutOff(`{"greeting":${' '.repeat(40)}`);
  for (const honoured of [true, false]) {
    const job = schemaJob(honoured);
    const record = await runLiveCell(job, context(job.cell, { recorded: answers(blank) }));
    assert.deepEqual([record.disposition, record.mixedFact, record.attempts.length], ['provider-unavailable', undefined, 1]);
    assert.match(describeOutcome(record), /cut off at the output limit/u);
    assert.match(record.warning, /finish=length limit=64 .*text=present/u);
    assert.doesNotMatch(record.warning, /greeting/u);
  }
  const job = schemaJob(true);
  const run = (...replies) => runLiveCell(job, context(job.cell, { recorded: answers(...replies) }));
  // A complete object followed by blank space to the limit did follow the schema.
  assert.equal((await run(cutOff(`${IN_SCHEMA}${' '.repeat(40)}`))).disposition, 'passed');
  const unconfirmed = await run(ANSWER, blank);
  assert.deepEqual([unconfirmed.disposition, unconfirmed.attempts.length], ['provider-unavailable', 3]);
  assert.match(unconfirmed.warning, /no repeat could confirm it: the reply was cut off/u);
  const confirmed = await run(ANSWER, ANSWER, blank);
  assert.equal(confirmed.disposition, 'stale-fact', 'a cut-off repeat does not weaken two that agree');
  assert.match(describeOutcome(confirmed), /on 2 of 3 calls: review the fact/u);
});

test('a repeat that fails keeps its own failure, and one the provider could not serve does not excuse a stale fact', async () => {
  const job = schemaJob(true);
  // A replayed call records no status, which a live one does.
  const statuses = observedConsumers(({ requests }) => { requests.at(-1).status = requests.at(-1).nativeResponse.status; });
  const run = (...replies) => runLiveCell(job, context(job.cell, { recorded: answers(...replies), ...statuses }));
  const refused = await run(ANSWER, refusal(401));
  assert.deepEqual([refused.disposition, refused.attempts.length], ['provider-rejection', 2]);
  assert.equal(liveOutcome(refused).liveIntegration, undefined);
  const payment = await run(ANSWER, refusal(402), ANSWER);
  assert.deepEqual([payment.disposition, payment.attempts.length], ['provider-unavailable', 2]);
  assert.equal((await run(ANSWER, refusal(429))).disposition, 'capacity');
  assert.equal((await run(ANSWER, refusal(429), ANSWER)).disposition, 'stale-fact');
});

test('a paid run is priced with the most calls a cell can make, on both passes', async () => {
  const job = schemaJob(true);
  const statuses = observedConsumers(({ requests }) => { requests.at(-1).status = requests.at(-1).nativeResponse.status; });
  const calls = async (overrides, ...replies) => (await runLiveCell(job, context(job.cell, { recorded: answers(...replies), ...statuses, ...overrides }))).attempts.length;
  const first = await calls({}, refusal(429), refusal(429), refusal(429), ANSWER, refusal(429));
  const retry = await calls({ retries: 0, capacityRetries: 0 }, ANSWER);
  assert.deepEqual([first, retry], [6, 3]);
  assert.equal(maxAttempts(job.cell), first + retry);
  assert.equal(maxAttempts({ scenario: 'thinking-budget', thinkingBudget: 'accepted' }), first + retry, 'a thinking budget reply is asked for again too');
  assert.equal(maxAttempts(schemaJob(false).cell), 5);
  assert.equal(maxAttempts({ scenario: 'thinking-budget', thinkingBudget: 'absent' }), 5);
  assert.equal(maxAttempts({ ...job.cell, scenario: undefined }), 5, 'four calls, then one on the retry pass');
});

test('a call past its deadline is reported as a timeout with its length on every surface', async () => {
  onTestFinished(closeConsumers);
  const cell = byDialect('openai.chat-completions');
  for (const surface of SURFACES) {
    const job = { id: cellId(surface, 'create', cell.deploymentId), surface, operation: 'create', cell };
    // Start the consumer first, so its own startup is not timed.
    assert.equal((await runLiveCell(job, context(cell, { recorded: replayed(ANSWER) }))).disposition, 'passed');
    const stalled = () => [{ ...nativeFixture(cell, false, ANSWER), delayMs: 5_000 }];
    const record = await runLiveCell(job, context(cell, { recorded: stalled, timeoutMs: 300 }));
    assert.deepEqual([record.disposition, record.attempts.length], ['timeout', 1], `${surface}: ${JSON.stringify(record.error)}`);
    assert.match(describeOutcome(record), /^timeout: the call did not finish within [\d.]+ s \(/u, `${surface} records how long the call ran`);
    const timing = liveOutcome(record).liveTransport[0];
    assert.equal(timing.complete, false);
    assert.equal(timing.phase, timing.dispatchMs === undefined ? 'before-dispatch' : 'awaiting-headers');
  }
});

test('a response the client refuses is reported with the order of its block types and none of its content', async () => {
  const cell = byDialect('anthropic.messages', (candidate) => candidate.nativeTransport === undefined && candidate.tokenEndpoint === undefined);
  const job = { id: cellId('typescript', 'create', cell.deploymentId), surface: 'typescript', operation: 'create', cell };
  const content = [{ type: 'text', text: 'private' }, { type: 'thinking', thinking: 'private', signature: 'private' }, { type: 'private_type' }, { type: 'tool_use', id: 'private', name: 'private', input: {} }];
  const refusing = async (surface, command) => {
    const output = withNativeJson(await consume(surface, command), { ...nativeFixture(cell, false).json, content });
    output.requests[0].status = 200;
    return { ok: false, error: { kind: 'Router', message: 'response cannot be represented' }, requests: output.requests };
  };
  const record = await runLiveCell(job, context(cell, { recorded: replayed(ANSWER), consume: refusing }));
  assert.equal(record.disposition, 'response-protocol-failure');
  assert.match(describeOutcome(record), /cannot be represented \(blocks sent: text, thinking, other, tool_use\)/u);
  assert.doesNotMatch(JSON.stringify(record), /private/u);
});

test('the gateway must report the deployment it served', async () => {
  const cell = byDialect('openai.responses');
  const job = { id: cellId('gateway', 'create', cell.deploymentId), surface: 'gateway', operation: 'create', cell };
  const misreported = async (command) => ({ ...await consumeGateway(command), servedDeployment: 'another-deployment' });
  const record = await runLiveCell(job, context(cell, { recorded: replayed(ANSWER), consumeGateway: misreported }));
  assert.equal(record.disposition, 'qualification-failure');
  assert.match(record.error.message, /selected deployment/u);
});

test('transient upstream failures get one retry, and any answer the model gives passes', async () => {
  const cell = { ...byDialect('openai.chat-completions'), providerId: 'fixture-provider', providerApiOrigin: 'https://fixture.invalid', nativeTransport: undefined, credential: 'FIXTURE_KEY' };
  const job = { id: cellId('typescript', 'create', cell.deploymentId), surface: 'typescript', operation: 'create', cell };
  const url = 'https://fixture.invalid/v1/chat/completions';
  const sequence = (...outputs) => { let index = 0; return async () => outputs[Math.min(index++, outputs.length - 1)]; };
  const refused = (status) => ({ ok: false, error: { kind: 'Provider', message: `status ${status}` }, requests: [{ url, status, body: chatBody(cell) }] });
  const answered = withNativeJson({ ok: true, result: { choices: [{ message: { content: 'Hello' }, finish_reason: 'stop' }] }, requests: [{ url, status: 200, body: chatBody(cell) }] });
  const keyed = { ...credentials, FIXTURE_KEY: 'fixture-key' };
  const replaysAfter429 = await runLiveCell(job, context(cell, { credentials: keyed, consume: sequence(refused(429), answered) }));
  assert.equal(replaysAfter429.disposition, 'passed');
  assert.deepEqual(replaysAfter429.attempts.map((attempt) => attempt.disposition), ['provider-rejection', 'passed']);
  const unauthorized = await runLiveCell(job, context(cell, { credentials: keyed, consume: sequence(refused(401), answered) }));
  assert.equal(unauthorized.disposition, 'provider-rejection');
  assert.equal(unauthorized.attempts.length, 1);
  for (const status of [500, 502, 504]) {
    const recovered = await runLiveCell(job, context(cell, { credentials: keyed, consume: sequence(refused(status), answered) }));
    assert.deepEqual(recovered.attempts.map((attempt) => attempt.disposition), ['provider-rejection', 'passed']);
    const outage = await runLiveCell(job, context(cell, { credentials: keyed, consume: sequence(refused(status)) }));
    assert.deepEqual([outage.disposition, outage.attempts.length], [status === 502 ? 'provider-unavailable' : 'provider-rejection', 2], String(status));
  }
  for (const [error, disposition] of [
    [{ kind: 'Network', subkind: 'Timeout', message: 'upstream timed out' }, 'timeout'],
    [{ kind: 'Network', subkind: 'Other', code: 'ECONNRESET', message: 'connection reset' }, 'response-protocol-failure'],
  ]) {
    const interrupted = { ok: false, error, requests: answered.requests };
    const recovered = await runLiveCell(job, context(cell, { credentials: keyed, consume: sequence(interrupted, answered) }));
    if (disposition === 'timeout') {
      assert.deepEqual(recovered.attempts.map((attempt) => attempt.disposition), ['timeout'], 'a complete answer cannot justify a retry');
      assert.equal(liveOutcome(recovered).liveTransport[0].phase, 'after-receipt');
      continue;
    }
    assert.deepEqual(recovered.attempts.map((attempt) => attempt.disposition), [disposition, 'passed']);
    const failed = await runLiveCell(job, context(cell, { credentials: keyed, consume: sequence(interrupted) }));
    assert.deepEqual([failed.disposition, failed.attempts.length], [disposition, 2], error.message);
  }
  const slow = await runLiveCell(job, context(cell, { credentials: keyed, consume: sequence(refused(408)) }));
  assert.equal(slow.attempts.length, 2);
  const reply = (content, finish_reason = 'stop') => withNativeJson({ ...answered, result: { choices: [{ message: { content }, finish_reason }] } });
  const run = (out) => runLiveCell(job, context(cell, { credentials: keyed, consume: sequence(out, answered) }));
  const empty = await run(reply(''));
  assert.equal(empty.disposition, 'provider-unavailable');
  assert.match(describeOutcome(empty), /no visible text/u);
  for (const content of ['', 'any wording']) {
    const incomplete = await run(reply(content, null));
    assert.deepEqual([incomplete.disposition, incomplete.attempts.length], ['qualification-failure', 1]);
  }
  const changed = await run({ ...answered, result: reply('a different answer').result });
  assert.deepEqual([changed.disposition, changed.attempts.length], ['qualification-failure', 1]);
  assert.match(changed.error.message, /provider’s text/u);
  assert.equal((await run(reply('any wording'))).disposition, 'passed');
  assert.equal(retriedMiss(replaysAfter429), undefined, 'a pass after a rate limit is no miss');
});

test('a no-visible-text warning reports only safe metadata from the provider reply', async () => {
  const cell = {
    dialect: 'openai.chat-completions', alias: 'fixture', upstreamModelId: 'fixture-model', deploymentId: 'fixture-deployment',
    providerId: 'fixture-provider', providerApiOrigin: 'https://fixture.invalid', credential: 'FIXTURE_KEY',
  };
  const [job] = liveJobs([cell], { surfaces: ['gateway'], operations: ['create'] });
  const requests = [{ url: 'https://fixture.invalid/v1/chat/completions', status: 200, body: chatBody(cell) }];
  const run = (message, finish_reason, usage, content = message.content) => runLiveCell(job, {
    credentials: { FIXTURE_KEY: 'fixture-key' }, timeoutMs: 60_000, maxOutputTokens: 64,
    consumeGateway: async () => withNativeJson({
      ok: true, servedDeployment: cell.deploymentId, requests, result: { choices: [{ message: { content, reasoning_content: message.reasoning }, finish_reason }], usage },
    }, { id: 'private-id', choices: [{ message, finish_reason }], usage }),
  });
  const empty = await run({ content: ' \n', reasoning: 'private reasoning' }, 'length', {
    prompt_tokens: 12, completion_tokens: 64, total_tokens: 76, completion_tokens_details: { reasoning_tokens: 62 },
  });
  assert.equal(empty.attempts.length, 1);
  assert.deepEqual(liveOutcome(empty), {
    liveOutcome: 'provider-unavailable', liveProvider: cell.providerId, liveDeployment: cell.deploymentId,
    liveReason: 'provider-unavailable: 200 the provider supplied no visible text (finish=length limit=64 tokens(input=12 output=64 total=76 reasoning=62) text=whitespace(2) shape=message.content:string+reasoning)',
  });
  const untrusted = await run({ content: null, refusal: 'private refusal', tool_calls: [{ function: { arguments: 'private arguments' } }] },
    'private\nfixture-key', { prompt_tokens: 5, completion_tokens: 0, total_tokens: 5 });
  assert.equal(untrusted.warning, 'the provider supplied no visible text (finish=other limit=64 tokens(input=5 output=0 total=5) text=empty shape=message.content:null+tool_calls+refusal)');
  const malformed = await run({ content: null }, 'stop', { prompt_tokens: 'private count', completion_tokens: 0 });
  assert.equal(malformed.disposition, 'qualification-failure');
  assert.doesNotMatch(JSON.stringify([empty, untrusted, malformed]), /private|fixture-key/u);
  const thoughts = { content: '', reasoning: 'private' };
  const counts = (completion, reasoning) => ({ prompt_tokens: 12, completion_tokens: completion, total_tokens: 12 + completion,
    completion_tokens_details: { reasoning_tokens: reasoning } });
  for (const ambiguous of [
    await run(thoughts, 'length', undefined),
    await run(thoughts, 'length', counts(64, undefined)),
    await run(thoughts, 'length', counts(64, 63)),
    await run(thoughts, 'length', counts(63, 63)),
    await run(thoughts, 'stop', counts(64, 64)),
    await run({ ...thoughts, refusal: 'private' }, 'length', counts(64, 64)),
    await run({ reasoning: ' ' }, 'length', counts(64, 64)),
  ]) {
    assert.equal(ambiguous.disposition, 'provider-unavailable');
    assert.equal(ambiguous.attempts[0].reasoningExhausted, undefined);
    assert.doesNotMatch(JSON.stringify(ambiguous), /private/u);
  }
  const dropped = await run({ content: 'private answer' }, 'stop', undefined, '');
  assert.equal(dropped.disposition, 'qualification-failure');
  assert.equal(dropped.warning, undefined);
});

test('reasoning without a visible answer at a normal stop stays unverified on every surface', async () => {
  onTestFinished(closeConsumers);
  const { cell: schema } = schemaJob(true);
  const basic = cells.find((cell) => cell.deploymentId === schema.deploymentId);
  for (const job of liveJobs([basic, schema], { operations: ['create'] })) {
    const fixture = nativeFixture(job.cell, false, '');
    fixture.json.choices[0].message.reasoning_content = 'private';
    fixture.json.choices[0].finish_reason = 'stop';
    const reasoning = job.cell === schema ? 62 : 63;
    fixture.json.usage = { prompt_tokens: 12, completion_tokens: 63, total_tokens: 75, completion_tokens_details: { reasoning_tokens: reasoning } };
    const run = (inspect) => runLiveCell(job, context(job.cell, { recorded: () => [fixture], ...observedConsumers(inspect) }));
    const record = await run(() => {});
    const meta = liveOutcome(record);
    assert.equal(record.attempts.length, 1);
    assert.equal(meta.liveOutcome, 'provider-unavailable', `${job.id}: ${describeOutcome(record)}`);
    assert.equal(meta.liveIntegration, undefined);
    assert.equal(meta.liveReasoningExhausted, undefined);
    assert.deepEqual(meta.liveCapability?.observations, job.cell === schema ? ['inconclusive'] : undefined);
    assert.ok(meta.liveReason.includes(`finish=stop limit=64 tokens(input=12 output=63 total=75 reasoning=${reasoning})`));
    assert.doesNotMatch(JSON.stringify(meta), /private/u);
    const lost = await run(({ result }) => { delete result.choices[0].message.reasoning_content; });
    assert.equal(lost.disposition, 'qualification-failure', job.id);
    assert.match(lost.error.message, /reasoning text/u);
  }
});

test('a Chat reply spent entirely on reasoning passes only if the caller receives the reasoning and the output limit', async () => {
  onTestFinished(closeConsumers);
  const schemas = schemaCells(authority, cells);
  const pin = pinnedCells(authority, cells).find((cell) => cell.dialect === 'openai.chat-completions' && cell.clientDialect === 'openai.responses'
    && !cell.tokenEndpoint && !cell.nativeTransport && streams(cell) && schemas.some((schema) => schema.deploymentId === cell.deploymentId));
  assert.ok(pin, 'a streaming Chat host with a schema fact and a Responses pin');
  const schema = schemas.find((cell) => cell.deploymentId === pin.deploymentId);
  const basic = cells.find((cell) => cell.deploymentId === pin.deploymentId);
  const usage = { prompt_tokens: 18, completion_tokens: 64, total_tokens: 82, completion_tokens_details: { reasoning_tokens: 64 } };
  const recorded = ({ cell, operation }) => {
    const { json } = nativeFixture(cell, false, null);
    if (operation === 'create') {
      json.choices[0].message[cell.scenario === 'json-schema' ? 'reasoning_content' : 'reasoning'] = 'private';
      json.choices[0].finish_reason = 'length';
      return [{ json: { ...json, usage } }];
    }
    const chunk = (choices, extra) => `data: ${JSON.stringify({ ...json, object: 'chat.completion.chunk', choices, usage: extra })}\n\n`;
    return [{ text: chunk([{ index: 0, delta: { role: 'assistant', reasoning: 'private' }, finish_reason: null }])
      + chunk([{ index: 0, delta: {}, finish_reason: 'length' }]) + chunk([], usage) + 'data: [DONE]\n\n' }];
  };
  for (const job of liveJobs([basic, pin, schema])) {
    const scoped = job.cell.pin ? pinnedQualificationAuthority(authority, pin) : singletonQualificationAuthority(authority, job.cell);
    const run = (change) => runLiveCell(job, { authority: scoped, credentials, environment: process.env, recorded,
      timeoutMs: 60_000, maxOutputTokens: 64, retryDelayMs: 0, ...observedConsumers((output) => {
        if (change) {
          output.result = structuredClone(output.result);
          change(output.result);
        }
      }) });
    const intact = await run();
    assert.deepEqual([intact.disposition, intact.attempts.length, intact.attempts[0].reasoningExhausted], ['passed', 1, true],
      `${job.id}: ${describeOutcome(intact)}`);
    const meta = liveOutcome(intact);
    assert.equal(meta.liveReasoningExhausted, true);
    assert.deepEqual(meta.liveCapability?.observations, job.cell === schema ? ['cut-off'] : undefined);
    assert.equal(intact.attempts[0].fact, undefined, 'reasoning alone cannot establish schema enforcement');
    if (job.surface !== 'typescript') continue;
    const dropped = await run((result) => {
      if (job.cell.pin) result.output = [];
      else if (job.operation === 'stream') result.find((event) => event.choices[0]?.delta.reasoning_content).choices[0].delta.reasoning_content = '';
      else delete result.choices[0].message.reasoning_content;
    });
    const completed = await run((result) => {
      if (job.cell.pin) result.incomplete_details.reason = 'content_filter';
      else if (job.operation === 'stream') result.find((event) => event.choices[0]?.finish_reason).choices[0].finish_reason = 'stop';
      else result.choices[0].finish_reason = 'stop';
    });
    const lostUsage = await run((result) => {
      const counts = (job.operation === 'stream' ? result.find((event) => event.usage) : result).usage;
      delete (counts.completion_tokens_details ?? counts.output_tokens_details).reasoning_tokens;
    });
    const lostTotal = await run((result) => {
      delete (job.operation === 'stream' ? result.find((event) => event.usage) : result).usage.total_tokens;
    });
    const changedOutput = await run((result) => {
      if (job.cell.pin) result.usage.output_tokens--;
      else (job.operation === 'stream' ? result.find((event) => event.usage) : result).usage.completion_tokens--;
    });
    const invalidTerminal = await run((result) => {
      if (job.cell.pin) result.status = 'in_progress';
      else if (job.operation === 'stream') result.push(result.find((event) => event.choices[0]?.finish_reason));
      else result.choices[0].finish_reason = null;
    });
    const extra = await run((result) => {
      if (job.cell.pin) result.output.push({ type: 'message', content: [{ type: 'refusal', refusal: 'private' }] });
      else if (job.operation === 'stream') result[0].choices[0].delta.tool_calls = [{ index: 0, type: 'function' }];
      else result.choices[0].message.refusal = 'private';
    });
    for (const failed of [dropped, completed, lostUsage, lostTotal, changedOutput, invalidTerminal, extra]) {
      assert.equal(failed.disposition, 'qualification-failure', `${job.id}: ${describeOutcome(failed)}`);
      assert.equal(failed.attempts[0].reasoningExhausted, undefined);
    }
    assert.match(dropped.error.message, /reasoning text/u);
    assert.match(completed.error.message, /output limit/u);
    assert.match(lostUsage.error.message, /reasoning token usage/u);
    assert.match(changedOutput.error.message, /generated token usage/u);
    assert.match(extra.error.message, /only the provider’s reasoning/u);
    if (job.operation === 'stream') assert.match(invalidTerminal.error.message, /finish exactly once/u);
    assert.doesNotMatch(JSON.stringify([intact, dropped, completed, extra]), /private/u);
  }
});

test('Messages and Responses expose plain reasoning at the output limit in buffered and streamed replies', () => {
  const message = {
    content: [{ type: 'thinking', thinking: 'one two' }], stop_reason: 'max_tokens',
    usage: { input_tokens: 6, output_tokens: 64, output_tokens_details: { thinking_tokens: 64 } },
  };
  const events = [
    { type: 'message_start', message: { usage: { input_tokens: 6 } } },
    { type: 'content_block_start', content_block: { type: 'thinking', thinking: 'one ' } },
    { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'two' } },
    { type: 'content_block_stop' },
    { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: message.usage },
    { type: 'message_stop' },
  ];
  const response = {
    output: [{ type: 'reasoning', content: [{ type: 'reasoning_text', text: 'one two' }] }],
    status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
    usage: { input_tokens: 6, output_tokens: 64, output_tokens_details: { reasoning_tokens: 64 } },
  };
  for (const [dialect, buffered, streamed] of [
    ['anthropic.messages', message, events],
    ['openai.responses', response, [{ type: 'response.incomplete', response }]],
  ]) {
    for (const reply of [buffered, streamed]) {
      assert.deepEqual(replyOutcome(dialect, Array.isArray(reply), reply), { reasoning: 'one two', cutOff: true, text: '', terminals: 1 });
      assert.equal(usageOutcome(dialect, Array.isArray(reply), reply).reasoningTokens, 64);
    }
  }
  assert.equal(replyOutcome('anthropic.messages', false, { ...message, stop_reason: 'model_context_window_exceeded' }).cutOff, undefined);
  assert.equal(replyOutcome('openai.responses', false, { ...response, output: [{ type: 'reasoning', summary: [{ text: 'one two' }] }] }).reasoning, undefined);
});

test('a Responses stream must preserve reasoning deltas and the incomplete event even with an intact final snapshot', async () => {
  const cell = { dialect: 'openai.responses', alias: 'fixture', upstreamModelId: 'fixture-model', deploymentId: 'fixture-deployment',
    providerId: 'fixture-provider', providerApiOrigin: 'https://fixture.invalid', credential: 'FIXTURE_KEY' };
  const job = { id: 'typescript/stream/fixture', surface: 'typescript', operation: 'stream', cell };
  const delta = { type: 'response.reasoning_text.delta', delta: 'private reasoning' };
  const terminal = { type: 'response.incomplete', response: {
    status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
    output: [{ type: 'reasoning', content: [{ type: 'reasoning_text', text: delta.delta }] }],
    usage: { input_tokens: 6, output_tokens: 64, total_tokens: 70, output_tokens_details: { reasoning_tokens: 64 } },
  } };
  const run = (result, upstream = [delta, terminal]) => runLiveCell(job, {
    credentials: { FIXTURE_KEY: 'fixture-key' }, timeoutMs: 60_000, maxOutputTokens: 64,
    consume: async (_, { input }) => ({ ok: true, result, requests: [{
      url: 'https://fixture.invalid/v1/responses', status: 200, body: { ...input, model: cell.upstreamModelId, stream: true },
      nativeResponse: { status: 200, complete: true, text: upstream.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join('') },
    }] }),
  });
  const delivered = await run([{ ...delta, delta: 'private ' }, { ...delta, delta: 'reasoning' }, terminal]);
  assert.equal(delivered.disposition, 'passed', describeOutcome(delivered));
  assert.equal(liveOutcome(delivered).liveReasoningExhausted, true);
  const completed = { ...terminal, type: 'response.completed' };
  for (const damaged of [
    await run([terminal]), await run([{ ...delta, delta: 'changed' }, terminal]),
    await run([delta, completed]), await run([delta, completed], [delta, completed]),
  ]) {
    assert.equal(damaged.disposition, 'qualification-failure');
    assert.equal(liveOutcome(damaged).liveReasoningExhausted, undefined);
    assert.doesNotMatch(JSON.stringify(damaged), /private reasoning/u);
  }
});

test('a provider out of capacity is told apart from a real failure', () => {
  const refused = (status, error = {}) => ({ disposition: 'provider-rejection', refused: true, requests: [{ status }], error: { kind: 'Provider', ...error } });
  assert.equal(isCapacity(refused(429)), true);
  assert.equal(isCapacity(refused(429, { status: 'RESOURCE_EXHAUSTED', message: 'request rate limited' })), true, "Google's RESOURCE_EXHAUSTED arrives as a 429");
  assert.equal(isCapacity(refused(529)), false, 'an undocumented custom status is ambiguous');
  assert.equal(isCapacity(refused(503)), true, 'a provider too busy to answer');
  for (const value of [400, 401, 403, 404, 408, 422, 500, 502]) assert.equal(isCapacity(refused(value)), false, String(value));
  assert.equal(isCapacity(refused(400, { message: 'RESOURCE_EXHAUSTED: quota exceeded', subkind: 'RateLimit' })), false, 'only the status decides');
  assert.equal(isCapacity(refused(401, { subkind: 'Authentication', message: 'RESOURCE_EXHAUSTED' })), false, 'an authentication failure stays one');
  assert.equal(isCapacity(refused(429, { subkind: 'Authentication' })), false);
  assert.equal(isCapacity(refused(429, { isCredentialFault: true })), false, 'a refused credential is never capacity');
  assert.equal(isCapacity({ ...refused(429), refused: undefined }), false, 'a dispatch the harness rejected, or any failure it raised, is never capacity');
  assert.equal(isCapacity({ disposition: 'provider-rejection', refused: true, requests: [], error: {} }), false, 'no provider response was recorded');
  assert.equal(isCapacity({ disposition: 'sdk-failure', error: { kind: 'Provider', subkind: 'RateLimited' } }), false);
  assert.equal(isCapacity({ disposition: 'qualification-failure', requests: [{ status: 200 }] }), false, 'an empty answer');
  assert.equal(isCapacity({ disposition: 'timeout' }), false);
});

test('a provider still out of capacity after three more attempts ends the cell as capacity, and a wrong dispatch or a refusal never does', async () => {
  const cell = { ...byDialect('openai.chat-completions'), providerId: 'fixture-provider', providerApiOrigin: 'https://fixture.invalid', nativeTransport: undefined, credential: 'FIXTURE_KEY' };
  const job = { id: cellId('typescript', 'create', cell.deploymentId), surface: 'typescript', operation: 'create', cell };
  const url = 'https://fixture.invalid/v1/chat/completions';
  const sequence = (...outputs) => { let index = 0; return async () => outputs[Math.min(index++, outputs.length - 1)]; };
  const refused = (status, error = {}, request = {}) => ({ ok: false, error: { kind: 'Provider', message: `status ${status}`, ...error }, requests: [{ url, status, body: chatBody(cell), ...request }] });
  const answered = withNativeJson({ ok: true, result: { choices: [{ message: { content: 'Hello' }, finish_reason: 'stop' }] }, requests: [{ url, status: 200, body: chatBody(cell) }] });
  const keyed = { ...credentials, FIXTURE_KEY: 'fixture-key' };
  const run = (...outputs) => runLiveCell(job, context(cell, { credentials: keyed, consume: sequence(...outputs) }));
  const overloaded = await run(refused(529, { message: 'System is overloaded' }, { nativeResponse: { complete: true, status: 529, text: JSON.stringify({ error: { type: 'overloaded_error' } }) } }));
  assert.deepEqual([overloaded.disposition, overloaded.attempts.length], ['capacity', 4], 'an overloaded provider is out of capacity');
  const tooBusy = await run(refused(503, { message: 'System is too busy now. Please try again later.' }));
  assert.deepEqual([tooBusy.disposition, tooBusy.attempts.length], ['capacity', 4], 'a provider too busy to answer is out of capacity');
  const busy = await run(refused(429, { message: 'Model busy, retry later' }));
  assert.equal(busy.disposition, 'capacity');
  assert.equal(busy.attempts.length, 4, 'three capacity retries');
  assert.deepEqual(liveOutcome(busy), { liveOutcome: 'capacity', liveReason: 'capacity: 429 Model busy, retry later (after 4 attempts)',
    liveProvider: cell.providerId, liveDeployment: cell.deploymentId });
  assert.equal((await run(refused(429), refused(429), refused(429), answered)).disposition, 'passed', 'the fourth attempt passes');
  const thenRefused = await run(refused(429), refused(401));
  assert.deepEqual([thenRefused.disposition, thenRefused.attempts.length], ['provider-rejection', 2], 'a real refusal after a rate limit is a failure');
  const outage = await run(refused(500));
  assert.deepEqual([outage.disposition, outage.attempts.length], ['provider-rejection', 2], 'a 500 is retried once and still fails');
  const offOrigin = await run(refused(429, {}, { url: 'https://elsewhere.invalid/v1/chat/completions' }));
  assert.notEqual(offOrigin.disposition, 'capacity', 'a wrong dispatch stays a failure');
  assert.match(offOrigin.error.message, /origin|dispatch|selected/u);
  const quota400 = await run(refused(400, { subkind: 'RateLimit', message: 'RESOURCE_EXHAUSTED' }));
  assert.deepEqual([quota400.disposition, quota400.attempts.length], ['provider-rejection', 1]);
  const auth = await run(refused(401, { subkind: 'Authentication', message: 'RESOURCE_EXHAUSTED' }));
  assert.deepEqual([auth.disposition, auth.attempts.length], ['provider-rejection', 1]);
  const credentialFault = await run(refused(429, { isCredentialFault: true }));
  assert.notEqual(credentialFault.disposition, 'capacity');
  const sdkThrew = await run(refused(429, { kind: 'SyntaxError', message: 'Unexpected token' }));
  assert.notEqual(sdkThrew.disposition, 'capacity', 'an SDK consumer failure that is not a provider error is never capacity');
});

test('only an attributed provider rejection warns, after validating its actual request', async () => {
  const cell = { ...byDialect('openai.chat-completions'), providerId: 'groq', providerApiOrigin: 'https://fixture.invalid',
    nativeTransport: { basePath: '/v1', requestPath: '/chat/completions' }, credential: 'FIXTURE_KEY' };
  const [job] = liveJobs([cell], { surfaces: ['typescript'], operations: ['create'] });
  const run = (status, upstreamError, overrides = {}, kind = 'Provider') => runLiveCell(job, context(cell, {
    credentials: { ...credentials, FIXTURE_KEY: 'fixture-key' }, retries: 0, capacityRetries: 0,
    consume: async () => ({ ok: false, error: { kind, message: 'the call failed' }, requests: [{
      url: 'https://fixture.invalid/v1/chat/completions', body: chatBody(cell),
      status, nativeResponse: { complete: true, status, text: JSON.stringify({ error: upstreamError }) }, ...overrides,
    }] }),
  }));
  assert.equal((await run(404, { code: 'model_not_found' })).disposition, 'provider-rejection');
  assert.equal((await run(422, { message: 'invalid input' })).disposition, 'provider-rejection');
  assert.equal((await run(404, { code: 'model_decommissioned' })).disposition, 'provider-unavailable');
  assert.equal((await run(498, {})).disposition, 'capacity');
  assert.equal((await run(500, { type: 'api_error' })).disposition, 'provider-unavailable');
  assert.equal((await run(500, { type: 'api_error' }, {}, 'SyntaxError')).disposition, 'provider-rejection');
  for (const status of [500, 504]) {
    const timeout = { status, nativeResponse: { status, complete: true, text: '{"type":"error","error":{"type":"timeout_error"}}' } };
    assert.equal(providerSignal('anthropic', timeout, false)?.disposition, 'provider-unavailable');
    assert.equal(providerSignal('groq', timeout, false), undefined);
  }
  assert.equal((await run(429, {}, { body: { model: cell.upstreamModelId } })).disposition, 'qualification-failure');
  assert.equal((await run(503, {}, { url: 'https://other.invalid/v1/chat/completions' })).disposition, 'qualification-failure');
});

test('the live stream preserves the usage in its own upstream reply, including zero', async () => {
  const cell = byDialect('openai.chat-completions');
  const [job] = liveJobs([cell], { surfaces: ['typescript'], operations: ['stream'] });
  const run = (nativeCount, clientCount, clientTotal = 3 + clientCount) => runLiveCell(job, context(cell, {
    recorded: () => {
      const fixture = nativeFixture(cell, true, 'hello');
      return [{ ...fixture, text: fixture.text.replace('"completion_tokens":2,"total_tokens":5', `"completion_tokens":${nativeCount},"total_tokens":${3 + nativeCount}`) }];
    },
    consume: async (...args) => {
      const output = await consume(...args);
      return { ...output, result: output.result.map((event) => event.usage == null ? event : { ...event, usage: { ...event.usage, completion_tokens: clientCount, total_tokens: clientTotal } }) };
    },
  }));
  assert.equal((await run(0, 0)).disposition, 'passed');
  assert.equal((await run(2, 0)).disposition, 'qualification-failure');
  assert.equal((await run(2, 0, 5)).disposition, 'qualification-failure');
});

test('a provider that fails its stream after answering 200 is out of capacity on every surface, and an unreadable response never is', async () => {
  const cell = { ...byDialect('openai.chat-completions'), providerId: 'fixture-provider', providerApiOrigin: 'https://fixture.invalid', nativeTransport: undefined, credential: 'FIXTURE_KEY' };
  const requests = [{ url: 'https://fixture.invalid/v1/chat/completions', status: 200, body: { ...chatBody(cell), stream: true, stream_options: { include_usage: true } }, nativeResponse: { complete: true, status: 200, text: 'data: {"error":{"type":"overloaded_error"}}\n\n' } }];
  const run = (surface, error) => {
    const failed = async () => ({ ok: false, error, requests });
    const job = { id: cellId(surface, 'stream', cell.deploymentId), surface, operation: 'stream', cell };
    return runLiveCell(job, context(cell, { credentials: { ...credentials, FIXTURE_KEY: 'fixture-key' }, consume: failed, consumeGateway: failed }));
  };
  // What each surface reports when the provider sends an error in a stream it answered 200.
  for (const [surface, error] of [
    ['typescript', { kind: 'Provider', subkind: 'ServerError', message: 'fixture-provider stream: upstream sent an error event' }],
    ['python', { kind: 'Provider', subkind: 'ServerError', message: 'fixture-provider stream: upstream sent an error payload' }],
    ['rust', { kind: 'Provider', subkind: 'ServerError', message: 'fixture-provider stream: upstream sent an error event' }],
    ['gateway', { code: 'provider_unavailable', type: 'api_error', message: 'upstream unavailable', providerError: { kind: 'Provider', subkind: 'ServerError', message: 'fixture-provider stream: upstream sent an error event' } }],
  ]) {
    const record = await run(surface, error);
    assert.deepEqual([record.disposition, record.attempts.length], ['capacity', 4], surface);
  }
  for (const [surface, error, why] of [
    ['typescript', { kind: 'Provider', subkind: 'ServerError', message: 'fixture-provider stream: upstream returned malformed JSON in SSE data' }, 'a stream the client could not read'],
    ['gateway', { code: 'invalid_upstream_response', type: 'api_error', message: 'upstream returned an invalid response' }, 'a stream the gateway could not read'],
    ['python', { kind: 'Provider', subkind: 'Authentication', message: 'fixture-provider stream: upstream sent an error payload' }, 'a refused credential'],
    ['typescript', { kind: 'Network', subkind: 'Other', message: 'fixture-provider stream: [DONE] arrived before a terminal finish reason' }, 'a stream cut short'],
    ['gateway', { code: 'provider_unavailable', type: 'api_error', message: 'upstream unavailable', providerError: { kind: 'Network', subkind: 'Other', message: 'fixture-provider stream: [DONE] arrived before a terminal finish reason' } }, 'a stream cut short, as the gateway answers it'],
    ['gateway', { code: 'provider_unavailable', type: 'api_error', message: 'upstream unavailable' }, 'a gateway answer with no provider error behind it'],
  ]) {
    const record = await run(surface, error);
    assert.deepEqual([record.disposition, record.attempts.length], ['response-protocol-failure', 1], why);
  }
});

test('the gateway harness tells a provider error event in a 200 stream from a stream cut short, which it answers alike', async () => {
  const cell = byDialect('openai.chat-completions');
  const [opening] = nativeFixture(cell, true, ANSWER).text.split(/(?<=\n\n)/u);
  // Each upstream call answered 200, as a live call records it.
  const answered200 = async (command) => {
    const output = await consumeGateway(command);
    return { ...output, requests: output.requests.map((request) => ({ ...request, status: 200 })) };
  };
  const run = (text) => runLiveCell({ id: cellId('gateway', 'stream', cell.deploymentId), surface: 'gateway', operation: 'stream', cell },
    context(cell, { recorded: () => [{ text }], consumeGateway: answered200 }));
  const errorEvent = await run(`${opening}data: ${JSON.stringify({ error: { message: 'overloaded', type: 'server_error', code: 503 } })}\n\ndata: [DONE]\n\n`);
  assert.deepEqual([errorEvent.disposition, errorEvent.attempts.length, errorEvent.error.code], ['capacity', 4, 'provider_unavailable']);
  const cutShort = await run(`${opening}data: [DONE]\n\n`);
  assert.deepEqual([cutShort.disposition, cutShort.attempts.length, cutShort.error.code], ['response-protocol-failure', 1, 'provider_unavailable']);
  assert.equal(cutShort.error.providerError.kind, 'Network');
});

test('a gateway harness fault after a recorded 429 is a hard failure, never retried or capacity', async () => {
  const cell = { ...byDialect('openai.chat-completions'), providerId: 'fixture-provider', providerApiOrigin: 'https://fixture.invalid', nativeTransport: undefined, credential: 'FIXTURE_KEY' };
  const job = { id: cellId('gateway', 'create', cell.deploymentId), surface: 'gateway', operation: 'create', cell };
  const requests = [{ url: 'https://fixture.invalid/v1/chat/completions', status: 429, body: chatBody(cell) }];
  let calls = 0;
  // gateway-consumer.mjs's own shape when the harness throws after the upstream answered.
  const harnessFault = async () => { calls += 1; return { ok: false, harnessError: true, error: { kind: 'SyntaxError', message: 'Unexpected end of JSON input' }, requests }; };
  const record = await runLiveCell(job, context(cell, { credentials: { ...credentials, FIXTURE_KEY: 'fixture-key' }, consumeGateway: harnessFault }));
  assert.equal(record.disposition, 'harness-error');
  assert.equal(record.attempts.length, 1, 'not retried');
  assert.equal(calls, 1);
  const refusedByGateway = async () => ({ ok: false, status: 429, error: { type: 'rate_limit_error', message: 'request rate limited', providerError: { kind: 'Provider', subkind: 'RateLimited' } }, requests });
  const capacity = await runLiveCell(job, context(cell, { credentials: { ...credentials, FIXTURE_KEY: 'fixture-key' }, consumeGateway: refusedByGateway }));
  assert.equal(capacity.disposition, 'capacity', "the gateway's own 429 answer is still capacity");
});

test('capacity retries wait 10, 30 and 60 s with jitter, or as long as the provider asks, at most two minutes', () => {
  const capacity = (request = {}, error = {}) => ({ disposition: 'provider-rejection', refused: true, requests: [{ status: 429, ...request }], error });
  const middle = { random: () => 0.5 };
  assert.deepEqual([1, 2, 3].map((index) => retryDelay(capacity(), index, 5_000, middle)), CAPACITY_WAITS_MS);
  assert.equal(retryDelay(capacity(), 1, 5_000, { random: () => 0 }), 8_000, 'jitter takes off at most 20%');
  assert.equal(retryDelay(capacity(), 3, 5_000, { random: () => 1 }), 72_000, 'and adds at most 20%');
  assert.equal(retryDelay(capacity({ retryHintMs: 45_000 }), 1, 5_000, middle), 45_000, "the response's Retry-After");
  assert.equal(retryDelay(capacity({}, { retryHintMs: 37_000 }), 1, 5_000, middle), 37_000, "Google's RetryInfo");
  assert.equal(retryDelay(capacity({}, { retryHintMs: 2_500 }), 2, 5_000, middle), 30_000, 'never shorter than the backoff');
  assert.equal(retryDelay(capacity({}, { retryAfterMs: 50_000 }), 1, 5_000, middle), 50_000, "the SDK's retryAfterMs");
  assert.equal(retryDelay(capacity({ retryHintMs: 900_000 }), 1, 5_000, middle), 120_000, 'never longer than two minutes');
  assert.equal(retryDelay(capacity(), 1, 0, middle), 0, 'replay waits for nothing');
  assert.equal(retryHintMs(capacity({ retryHintMs: 'Fri, 27 Nov 2026 12:01:30 GMT', retryAfter: '600' }, { retryHintMs: '37s' })), 0, 'only a bounded number of ms is a hint');
  assert.equal(retryHintMs(capacity({ retryHintMs: 7_200_000 })), 0, 'a hint past an hour is not one');
  assert.equal(retryDelay({ disposition: 'provider-rejection', requests: [{ status: 408, retryHintMs: 600_000 }] }, 1), 60_000, 'other transient failures keep their one-minute cap');
  assert.deepEqual([1, 2, 3].map((index) => retryDelay({ disposition: 'provider-rejection', requests: [{ status: 500 }] }, index, 5_000, middle)), CAPACITY_WAITS_MS, 'an outage waits as capacity does');
});

test('a deadline without a provider response or after a complete reply stays a failure on every surface', async () => {
  onTestFinished(closeConsumers);
  const cell = byDialect('openai.chat-completions');
  const stalled = () => [{ ...nativeFixture(cell, false, ANSWER), delayMs: 120_000 }];
  await Promise.all(SURFACES.map(async (surface) => {
    const job = { id: cellId(surface, 'create', cell.deploymentId), surface, operation: 'create', cell };
    const run = (overrides) => runLiveCell(job, context(cell, { retries: 0, ...overrides }));
    const unanswered = await run({ recorded: stalled, timeoutMs: 5_000 });
    assert.equal(unanswered.disposition, 'timeout', `${surface}: ${describeOutcome(unanswered)}`);
    assert.equal(isProviderOutage(unanswered.attempts[0]), false, 'a connection attempt alone cannot prove an upstream outage');
    assert.equal(liveOutcome(unanswered).liveTransport[0].phase, 'awaiting-headers');
    // The same failure with no request sent, or with the provider's whole answer already in.
    const late = (requests) => async () => {
      if (surface === 'gateway') throw Object.assign(new Error('no answer within 5000 ms'), { liveTimeout: true, requests });
      return { ok: false, error: { kind: 'Network', subkind: 'Timeout', message: 'request exceeded its overall timeout' }, requests };
    };
    const answered = withNativeJson({ requests: [{ url: `${resolvedOrigin(cell, credentials)}/unused`, status: 200 }] }, {}).requests;
    for (const requests of [[], answered]) {
      const held = await run({ consume: late(requests), consumeGateway: late(requests) });
      assert.notEqual(held.disposition, 'passed');
      assert.equal(isProviderOutage(held.attempts[0]), false, `${surface}: ${requests.length} answered requests`);
    }
  }));
});

test('a gateway call past its deadline is cancelled, upstream call included', async () => {
  const cell = byDialect('openai.chat-completions');
  const job = { id: cellId('gateway', 'create', cell.deploymentId), surface: 'gateway', operation: 'create', cell };
  const stalled = () => [{ ...nativeFixture(cell, false, ANSWER), delayMs: 10_000 }];
  const record = await runLiveCell(job, context(cell, { recorded: stalled, timeoutMs: 300, retries: 0 }));
  assert.equal(record.disposition, 'timeout');
});

test('a stopped agentic cell cancels the turn in flight and calls no provider again, on every surface', async () => {
  onTestFinished(closeConsumers);
  const cell = agenticCells(authority, cells).find((candidate) => candidate.scenario === 'tool-loop' && candidate.pin === undefined
    && candidate.tokenEndpoint === undefined && candidate.dialect === 'openai.chat-completions');
  await Promise.all(SURFACES.map(async (surface) => {
    const job = { id: cellId(surface, 'agent', cell.key), surface, operation: 'agent', cell };
    const stop = new AbortController();
    const [first, second] = agentFixtures(cell);
    // The second turn never answers. Reading its delay, as the provider or the command sent to a consumer process does, stops the cell.
    const stalled = { ...second, get delayMs() { stop.abort(new Error('the pass closed')); return 600_000; } };
    let turns = 0;
    const counted = (call) => (...args) => { turns++; return call(...args); };
    await assert.rejects(runLiveCell(job, context(cell, { recorded: () => [first, stalled], signal: stop.signal,
      consume: counted(consume), consumeGateway: counted((command) => consumeGateway({ ...command, transport: 'curl' })) })), /the pass closed/u, surface);
    assert.equal(turns, 2, surface);
    await assert.rejects(runLiveCell(job, context(cell, { recorded: () => [first, second], signal: stop.signal, consume: counted(consume), consumeGateway: counted(consumeGateway) })), /the pass closed/u, surface);
    assert.equal(turns, 2, `${surface}: a stopped cell starts no call`);
  }));
});

test('a stopped cell does not ask again after a reply that disagreed with its fact', async () => {
  const job = schemaJob(true);
  const { cell } = job;
  const stop = new AbortController();
  let calls = 0;
  const recorded = () => { calls++; return [nativeFixture(cell, false, 'Hello, in prose.')]; };
  const stopping = async (...args) => { const output = await consume(...args); stop.abort(new Error('the pass closed')); return output; };
  await assert.rejects(runLiveCell(job, context(cell, { recorded, consume: stopping, signal: stop.signal })), /the pass closed/u);
  assert.equal(calls, 1);
});

test('a package rebuilt mid-run stops the cell before it calls out', async () => {
  const cell = byDialect('openai.chat-completions');
  const job = { id: cellId('typescript', 'create', cell.deploymentId), surface: 'typescript', operation: 'create', cell };
  const refuse = async () => { throw new Error('must not be called'); };
  const rebuilt = async () => ({ typescript: { digest: 'after' } });
  const interrupted = await runLiveCell(job, context(cell, { packages: { typescript: { digest: 'before' } }, provenance: rebuilt, consume: refuse }));
  assert.equal(interrupted.disposition, 'interrupted');
  assert.match(interrupted.error.message, /typescript package changed/u);
  const same = async () => ({ typescript: { digest: 'before' } });
  const passed = await runLiveCell(job, context(cell, { packages: { typescript: { digest: 'before' } }, provenance: same, recorded: replayed(ANSWER) }));
  assert.equal(passed.disposition, 'passed');
  await assert.rejects(assertPackagesUnchanged({ rust: { a: 1 }, catalogue: { b: 1 } }, 'rust', process.env, async () => ({ rust: { a: 1 }, catalogue: { b: 2 } })), /catalogue package changed/u);
});

test('transient classification', () => {
  const status = (value) => ({ disposition: 'provider-rejection', requests: [{ status: value }] });
  for (const value of [408, 425, 429, 500, 503, 529]) assert.equal(isTransient(status(value)), true, String(value));
  for (const value of [400, 401, 403, 404, 422]) assert.equal(isTransient(status(value)), false, String(value));
  assert.equal(isTransient({ disposition: 'timeout' }), false);
  assert.equal(isTransient({ disposition: 'timeout', awaitingProvider: true }), true);
  assert.equal(isTransient({ disposition: 'network-unavailable' }), true);
  assert.equal(isTransient({ disposition: 'sdk-failure', error: { kind: 'Provider', subkind: 'RateLimited' } }), true);
  assert.equal(isTransient({ disposition: 'sdk-failure', error: { kind: 'Provider', subkind: 'InvalidRequest' } }), false);
  assert.equal(isTransient({ disposition: 'qualification-failure', requests: [{ status: 200 }] }), false);
  assert.equal(isTransient({ disposition: 'qualification-failure', requests: [{ status: 200 }], emptyAnswer: false }), false, 'a reply that failed another check');
  assert.equal(isTransient({ disposition: 'passed' }), false);
  // What the gateway answers when the upstream connection failed: no upstream status, and the engine's record of why.
  const unreachable = (code, subkind) => ({ disposition: 'sdk-failure', requests: [{}], error: { code, message: 'upstream unavailable', providerError: { kind: 'Network', subkind } } });
  assert.equal(isTransient(unreachable('provider_unavailable', 'Other')), true, 'a gateway answer for a failed connection');
  assert.equal(isTransient(unreachable('provider_timeout', 'Timeout')), true, 'a gateway answer for an upstream timeout');
  assert.equal(isTransient({ ...unreachable('invalid_request', 'Other') }), false, 'only a provider answer is unwrapped');
  assert.equal(isTransient({ disposition: 'sdk-failure', requests: [{}], error: { code: 'provider_unavailable', message: 'upstream unavailable' } }), false, 'no provider error behind it');
  // A model's generation its host could not parse, as Groq refuses it.
  const unparsed = (message, value = 400) => ({ disposition: 'provider-rejection', requests: [{ status: value }], error: { kind: 'Provider', message } });
  assert.equal(isTransient(unparsed("Parsing failed. The model generated output that could not be parsed. Please adjust your prompt. See 'failed_generation' for more details.")), true);
  assert.equal(isTransient(unparsed("the provider rejected the request: Failed to call a function. Please adjust your prompt. See 'failed_generation' for more details. (code: tool_use_failed)")), true, 'through the gateway');
  assert.equal(isTransient(unparsed('Invalid value for tool_choice')), false, 'any other 400 is our request');
  assert.equal(isTransient(unparsed("See 'failed_generation'", 401)), false);
  const terse = unparsed('provider request failed with HTTP 400');
  assert.equal(isTransient({ ...terse, error: { ...terse.error, upstreamMessage: "Failed to call a function. Please adjust your prompt. See 'failed_generation' for more details." } }), true,
    "the Rust SDK's own message leaves the provider's out");
});

test("a generation its host could not parse is retried on every SDK and the gateway, from the provider's own message", async () => {
  onTestFinished(closeConsumers);
  const cell = agenticCells(authority, cells).find((candidate) => candidate.scenario === 'tool-loop' && candidate.pin === undefined && candidate.tokenEndpoint === undefined
    && (candidate.clientDialect ?? candidate.dialect) === 'openai.chat-completions' && candidate.dialect === 'openai.chat-completions');
  assert.ok(cell, 'an unpinned Chat Completions tool loop');
  const message = "Failed to call a function. Please adjust your prompt. See 'failed_generation' for more details.";
  const refused = { status: 400, json: { error: { message, type: 'invalid_request_error', code: 'tool_use_failed', failed_generation: '<|call|>' } } };
  const refusedOnce = () => { let attempts = 0; return (entry) => { const turns = agentFixtures(entry.cell); return attempts++ > 0 ? turns : [refused, ...turns.slice(1)]; }; };
  // Replay records no status; a live call records the 400 the host answered, as here.
  const answered400 = (run) => async (...args) => {
    const output = await run(...args);
    return output.ok ? output : { ...output, requests: (output.requests ?? []).map((request) => ({ ...request, status: 400 })) };
  };
  for (const job of liveJobs([cell], { surfaces: SURFACES })) {
    const record = await runLiveCell(job, { authority: singletonQualificationAuthority(authority, cell), credentials, environment: process.env,
      timeoutMs: 60_000, maxOutputTokens: 1024, retryDelayMs: 0, consume: answered400(consume), consumeGateway: answered400(consumeGateway), recorded: refusedOnce() });
    assert.equal(record.disposition, 'passed', `${job.id}: ${JSON.stringify(record.attempts.map((attempt) => [attempt.disposition, attempt.error]))}`);
    assert.deepEqual(record.attempts.map((attempt) => attempt.disposition), ['provider-rejection', 'passed'], job.id);
    const { error } = record.attempts[0];
    assert.ok([error.message, error.upstreamMessage].some((text) => text?.includes('failed_generation')), `${job.id} reports the provider's message: ${JSON.stringify(error)}`);
  }
});

test("a model's generation its host could not parse is asked again in a tool loop, and the pass says so", async () => {
  const cell = { ...agenticCells(authority, cells).find((candidate) => candidate.scenario === 'tool-loop' && candidate.dialect === 'openai.chat-completions' && candidate.pin === undefined),
    providerId: 'fixture-provider', providerApiOrigin: 'https://fixture.invalid', nativeTransport: undefined, credential: 'FIXTURE_KEY' };
  const job = { id: cellId('typescript', 'agent', cell.key), surface: 'typescript', operation: 'agent', cell };
  const url = 'https://fixture.invalid/v1/chat/completions';
  const served = [{ provider: cell.providerId, deployment: cell.deploymentId }];
  const call = (keys) => ({ ok: true, served, requests: [{ url, status: 200, body: { ...agentRequest(cell, cell.dialect, [{ role: 'user', content: agentPrompt(cell) }], 64), model: cell.upstreamModelId } }],
    result: { choices: [{ message: { role: 'assistant', content: null, tool_calls: keys.map((key, index) => ({ id: `call_${index}`, type: 'function', function: { name: 'lookup', arguments: JSON.stringify({ key }) } })) }, finish_reason: 'tool_calls' }] } });
  const unparsed = { ok: false, requests: [{ url, status: 400, body: { ...agentRequest(cell, cell.dialect, [{ role: 'user', content: agentPrompt(cell) }], 64), model: cell.upstreamModelId } }],
    error: { kind: 'Provider', subkind: 'InvalidRequest', message: "Parsing failed. The model generated output that could not be parsed. Please adjust your prompt. See 'failed_generation' for more details." } };
  // Each attempt draws fresh values; the answer quotes whatever the tool returned this attempt.
  let turn = 0;
  const consumeTurns = async (_surface, command) => {
    turn += 1;
    if (turn === 1) return unparsed;
    if (turn === 2) return withNativeJson(call(['alpha', 'beta']));
    const results = command.input.messages.filter((message) => message.role === 'tool').map((message) => message.content.split(' ')[0]);
    return withNativeJson({ ok: true, served, requests: [{ url, status: 200, body: { ...command.input, model: cell.upstreamModelId } }], result: { choices: [{ message: { role: 'assistant', content: results.join('-') }, finish_reason: 'stop' }] } });
  };
  const record = await runLiveCell(job, context(cell, { credentials: { ...credentials, FIXTURE_KEY: 'fixture-key' }, consume: consumeTurns }));
  assert.deepEqual(record.attempts.map((attempt) => attempt.disposition), ['provider-rejection', 'passed'], JSON.stringify(record.error));
  assert.match(retriedMiss(record), /^provider-rejection: 400 Parsing failed/u);
});

test('a missing key blocks the cell before any call', async () => {
  const cell = byDialect('openai.chat-completions');
  const job = { id: cellId('typescript', 'create', cell.deploymentId), surface: 'typescript', operation: 'create', cell };
  const refuse = async () => { throw new Error('must not be called'); };
  const record = await runLiveCell(job, context(cell, { credentials: {}, consume: refuse }));
  assert.equal(record.disposition, 'blocked-missing-credential');
  assert.deepEqual(record.missingCredentials, [cell.credential]);
  const azure = byDialect('anthropic.messages', (candidate) => candidate.slotResolverRefs?.resource !== undefined);
  const withoutResource = { ...credentials, AZURE_RESOURCE_NAME: undefined };
  const azureRecord = await runLiveCell({ ...job, cell: azure, id: cellId('typescript', 'create', azure.deploymentId) }, context(azure, { credentials: withoutResource, consume: refuse }));
  assert.deepEqual(azureRecord.missingCredentials, ['AZURE_RESOURCE_NAME']);
});

test('Azure origins are checked after their resource slot is filled', () => {
  const azure = byDialect('anthropic.messages', (cell) => cell.slotResolverRefs?.resource !== undefined);
  const filled = resolvedOrigin(azure, { AZURE_RESOURCE_NAME: 'fixture-tenant' });
  assert.equal(new URL(filled).hostname, 'fixture-tenant.services.ai.azure.com');
  assert.throws(() => resolvedOrigin(azure, { AZURE_RESOURCE_NAME: 'Not A Host' }), /slot grammar/u);
  assert.throws(() => resolvedOrigin(azure, {}), /slot grammar/u);
  const request = { url: `${filled}/v1/messages`, status: 200, body: { model: azure.upstreamModelId } };
  assert.equal(assertLiveDispatch(azure, [request], 1, false, { AZURE_RESOURCE_NAME: 'fixture-tenant' }), azure.deploymentId);
  assert.throws(() => assertLiveDispatch(azure, [request], 1, false, { AZURE_RESOURCE_NAME: 'other-tenant' }), /origin/u);
});

test('a token exchange at the cell\'s reviewed token endpoint is not counted as a dispatch', () => {
  const cell = { ...byDialect('google.generate-content'), tokenEndpoint: 'https://token.fixture.invalid/token' };
  const origin = resolvedOrigin(cell, {});
  const dispatched = { url: `${origin}/v1beta/models/${cell.upstreamModelId}:generateContent`, status: 200, body: {} };
  const exchange = { url: cell.tokenEndpoint, status: 200, body: null };
  assert.equal(assertLiveDispatch(cell, [exchange, dispatched]), cell.deploymentId);
  assert.throws(() => assertLiveDispatch({ ...cell, tokenEndpoint: undefined }, [exchange, dispatched]), /dispatch bound/u);
});

test('requests stay within the deployment limit and use its own API format', () => {
  const chat = byDialect('openai.chat-completions');
  assert.deepEqual(Object.keys(nativeRequest(chat, 'stream', 64)).sort(), ['max_completion_tokens', 'messages', 'model', 'stream_options']);
  assert.equal(nativeRequest({ ...chat, limits: { maxOutputTokens: 16 } }, 'create', 64).max_completion_tokens, 16);
  assert.equal(nativeRequest({ ...chat, limits: { contextWindowTokens: 64 } }, 'create', 64).max_completion_tokens, 32);
  assert.equal(nativeRequest({ ...chat, limits: { contextWindowTokens: 1024 } }, 'create', 64).max_completion_tokens, 64);
  assert.equal(nativeRequest(byDialect('google.generate-content'), 'create', 64).generationConfig.maxOutputTokens, 64);
  assert.equal(nativeRequest(byDialect('anthropic.messages'), 'create', 64).max_tokens, 64);
  assert.equal(nativeRequest(byDialect('openai.responses'), 'create', 64).max_output_tokens, 64);
});

test('reply reading requires exactly one finish', () => {
  assert.deepEqual(replyOutcome('openai.chat-completions', true, [
    { choices: [{ delta: { content: 'REA' }, finish_reason: null }] }, { choices: [{ delta: { content: 'DY' }, finish_reason: 'stop' }] }, { choices: [] },
  ]), { text: 'READY', terminals: 1 });
  assert.equal(replyOutcome('openai.responses', true, [{ type: 'response.output_text.delta', delta: 'READY' }]).terminals, 0);
  assert.equal(replyOutcome('openai.responses', false, { status: 'incomplete', output: [] }).terminals, 1);
  assert.equal(replyOutcome('anthropic.messages', true, [{ type: 'message_stop' }, { type: 'message_stop' }]).terminals, 2);
  assert.deepEqual(replyOutcome('google.generate-content', false, { candidates: [{ content: { parts: [{ text: 'hidden', thought: true }, { text: 'READY' }] }, finishReason: 'STOP' }] }), { text: 'READY', terminals: 1 });
});

test('chat completions preserve visible text and thinking across strings and structured content', () => {
  const dialect = 'openai.chat-completions';
  const content = [{ type: 'thinking', thinking: [{ type: 'text', text: 'hidden' }] }, { type: 'text', text: 'A' }];
  const buffered = replyOutcome(dialect, false, { choices: [{ message: { content }, finish_reason: 'stop' }] });
  assert.deepEqual(buffered, { text: 'A', reasoning: 'hidden', terminals: 1 });
  const streamed = replyOutcome(dialect, true, [
    { choices: [{ delta: { content } }] }, { choices: [{ delta: { content: 'B' }, finish_reason: 'stop' }] },
  ]);
  assert.deepEqual(streamed, { text: 'AB', reasoning: 'hidden', terminals: 1 });
  assert.deepEqual(replyOutcome(dialect, false, { choices: [{ message: { content: 'A', reasoning_content: 'hidden' }, finish_reason: 'stop' }] }), buffered);
  for (const fields of [{ reasoning: 'hidden' }, { reasoning: 'hidden', reasoning_content: 'hidden' }]) {
    const event = { choices: [{ message: { content: 'A', ...fields }, finish_reason: 'stop' }] };
    assert.deepEqual(replyOutcome(dialect, false, event, { upstream: true }), buffered);
  }
});

test('only equivalent upstream chat finishes coalesce and trailing deltas cannot add content', () => {
  const read = (frames, upstream) => replyOutcome('openai.chat-completions', true, frames, { upstream });
  const stop = { choices: [{ index: 0, finish_reason: 'stop', delta: { role: 'assistant', content: '' } }] };
  const accounting = { ...stop, usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } };
  assert.equal(read([stop, stop, accounting], true).terminals, 1);
  assert.equal(read([stop, accounting], false).terminals, 2);
  assert.equal(read([accounting, { choices: [{ finish_reason: 'length' }] }], true).terminals, 2);
  assert.throws(() => read([stop, { choices: [{ delta: { content: 'late' } }] }], true), /another delta/u);
  assert.throws(() => read([stop, { choices: [{ index: 1, finish_reason: 'stop' }] }], true), /single chat choice/u);
});

test('chat usage includes separately counted reasoning only when the provider total corroborates it', () => {
  const read = (completion, total, upstream) => usageOutcome('openai.chat-completions', true, [{
    choices: [], usage: { prompt_tokens: 10, completion_tokens: completion, total_tokens: total, completion_tokens_details: { reasoning_tokens: 7 } },
  }], { upstream });
  assert.equal(read(2, 19, true).outputTokens, 9);
  assert.equal(read(9, 19, true).outputTokens, 9);
  assert.equal(read(2, 19, false).outputTokens, 2, 'a caller that drops reasoning from its total output must fail the comparison');
  assert.throws(() => read(2, 20, true), /reconcile/u);
});

test('only Novita’s explicit unavailable-model rejection identifies provider unavailability', () => {
  const error = { type: 'invalid_request_error', message: 'The model is currently unavailable. trace_id: abc123' };
  const signal = (provider, status, body) => providerSignal(provider, { status, nativeResponse: { complete: true, text: JSON.stringify(body) } }, false);
  assert.equal(signal('novita', 400, error)?.disposition, 'provider-unavailable');
  assert.equal(signal('novita', 400, { error })?.disposition, 'provider-unavailable');
  assert.equal(signal('other', 400, error), undefined);
  assert.equal(signal('novita', 404, error), undefined);
  assert.equal(signal('novita', 400, { ...error, message: 'Invalid model name' }), undefined);
  assert.equal(signal('novita', 400, { ...error, type: 'authentication_error' }), undefined);
});

test('no provider gets more than its limit of calls at once', async () => {
  const limit = providerLimiter(2);
  const active = new Map();
  let peak = 0;
  const call = (provider) => limit(provider, async () => {
    active.set(provider, (active.get(provider) ?? 0) + 1);
    peak = Math.max(peak, active.get(provider));
    await new Promise((resolve) => setTimeout(resolve, 5));
    active.set(provider, active.get(provider) - 1);
    return provider;
  });
  const results = await Promise.all([...Array.from({ length: 6 }, () => call('a')), call('b')]);
  assert.equal(peak, 2);
  assert.equal(results.length, 7);
});

test('concurrent Python calls each get a consumer of their own', async () => {
  onTestFinished(closeConsumers);
  const cell = byDialect('openai.chat-completions');
  const lend = slotPool();
  const job = (operation) => ({ id: cellId('python', operation, cell.deploymentId), surface: 'python', operation, cell });
  const records = await Promise.all(['create', 'stream', 'create', 'stream'].map((operation) => lend((slot) => runLiveCell(job(operation), context(cell, {
    recorded: replayed(ANSWER), consume: (language, command, environment) => consume(language, command, environment, { slot }),
  })))));
  assert.deepEqual(records.map((record) => record.disposition), ['passed', 'passed', 'passed', 'passed']);
});

test('calls alternate between providers, so a busy one queues only its own', () => {
  const jobs = selectJobs(cells, { surfaces: ['typescript'] });
  const ordered = interleaveByProvider(jobs);
  assert.deepEqual(ordered.map((job) => job.id).sort(), jobs.map((job) => job.id).sort());
  const providers = new Set(jobs.map((job) => job.cell.providerId));
  assert.equal(new Set(ordered.slice(0, providers.size).map((job) => job.cell.providerId)).size, providers.size, 'the first round has one call per provider');
});

test('selection by surface and by a cells file', () => {
  const [first] = cells;
  // Each cell is created on every surface, and streamed too where its deployment binds streaming.
  const perSurface = cells.reduce((sum, cell) => sum + (streams(cell) ? 2 : 1), 0);
  assert.equal(selectJobs(cells).length, perSurface * 4);
  assert.equal(selectJobs(cells, { surfaces: ['python', 'gateway'] }).length, perSurface * 2);
  assert.ok(streams(first), 'the first catalogue cell streams');
  const ids = new Set([cellId('gateway', 'stream', first.deploymentId)]);
  assert.deepEqual(selectJobs(cells, { selectedIds: ids }).map((job) => job.id), [...ids]);
  assert.deepEqual(selectJobs(cells, { surfaces: ['python'], selectedIds: ids }), []);
  assert.throws(() => selectJobs(cells, { selectedIds: new Set(['gateway/stream/invented']) }), /not in the catalogue/u);
  assert.equal(SURFACES.length, 4);
});

test('the live suite replays recorded answers as Vitest tests and reports each cell', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'live-suite-'));
  onTestFinished(() => rm(directory, { recursive: true }));
  const deployment = byDialect('openai.responses').deploymentId;
  const selected = ['typescript', 'gateway'].flatMap((surface) => ['create', 'stream'].map((operation) => ({ id: cellId(surface, operation, deployment) })));
  const cellsFile = join(directory, 'cells.json');
  await writeFile(cellsFile, JSON.stringify(selected));
  const report = join(directory, 'report.json');
  const { TOKEDEX_LIVE: _live, ...environment } = process.env;
  await promisify(execFile)('pnpm', ['exec', 'vitest', 'run', '--config', '../scripts/sdk-runtime/vitest.live.config.mts'], {
    cwd: typescriptRoot, env: { ...environment, TOKEDEX_LIVE_CELLS: cellsFile, TOKEDEX_LIVE_REPORT: report }, maxBuffer: 16 * 1024 * 1024,
  });
  const tests = JSON.parse(await readFile(report, 'utf8')).testResults.flatMap((file) => file.assertionResults);
  assert.deepEqual(tests.map((entry) => `${entry.title}:${entry.status}`).sort(), selected.map((cell) => `${cell.id}:passed`).sort());
  assert.ok(tests.every((entry) => entry.meta?.liveDeployment === deployment), 'each test reports the deployment a known failure is listed by');
});

test('the live suite retries an outage when every cell has run, and reports what passed only then', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'live-outage-'));
  onTestFinished(() => rm(directory, { recursive: true }));
  const cell = byDialect('openai.responses');
  const ids = ['typescript', 'gateway'].flatMap((surface) => ['create', 'stream'].map((operation) => cellId(surface, operation, cell.deploymentId)));
  const [recovers, staysDown, refusedKey, fine] = ids;
  const down = { connectionFailed: true };
  // Two attempts in the first pass, then the retry pass's one.
  const replay = { [recovers]: [down, down, nativeFixture(cell, false, ANSWER)], [staysDown]: [down], [refusedKey]: [{ status: 401, json: { error: { message: 'invalid key' } } }] };
  const [cellsFile, replayFile, report] = ['cells.json', 'replay.json', 'report.json'].map((name) => join(directory, name));
  // Enough other cells that two outages are under a quarter of the run.
  const others = cells.filter((other) => other.dialect === 'openai.chat-completions').slice(0, 6).map((other) => cellId('typescript', 'create', other.deploymentId));
  await writeFile(cellsFile, JSON.stringify([...ids, ...others].map((id) => ({ id }))));
  await writeFile(replayFile, JSON.stringify(replay));
  const { TOKEDEX_LIVE: _live, ...environment } = process.env;
  const suite = async (...args) => {
    const exit = await promisify(execFile)('pnpm', ['exec', 'vitest', 'run', '--config', '../scripts/sdk-runtime/vitest.live.config.mts', ...args], {
      cwd: typescriptRoot, env: { ...environment, TOKEDEX_LIVE_CELLS: cellsFile, TOKEDEX_LIVE_REPLAY: replayFile, TOKEDEX_LIVE_REPORT: report }, maxBuffer: 16 * 1024 * 1024,
    }).then(() => 0, (error) => error.code);
    const tests = JSON.parse(await readFile(report, 'utf8')).testResults.flatMap((file) => file.assertionResults);
    return { exit, tests: new Map(tests.map((entry) => [entry.title, entry])) };
  };
  const { exit, tests } = await suite();
  assert.equal(exit, 1, 'a cell that still fails fails the run');
  assert.deepEqual([...tests].filter(([, entry]) => entry.status !== 'passed').map(([id]) => id).sort(), [refusedKey, staysDown].sort());
  assert.match(tests.get(recovers).meta.liveOutage, /\(after 2 attempts\)$/u);
  assert.equal(tests.get(fine).meta.liveOutage, undefined);
  assert.match(tests.get(staysDown).failureMessages[0], /; retried at the end of the run: /u);
  assert.doesNotMatch(tests.get(refusedKey).failureMessages[0], /end of the run/u);
  const filtered = await suite('-t', recovers);
  assert.equal(filtered.exit, 0);
  assert.deepEqual([...filtered.tests].filter(([, entry]) => entry.status === 'passed').map(([id]) => id), [recovers], '-t runs only the cells it names');
});

test("a refusing provider's retry hint is read only as a bounded number: Retry-After and Google's RetryInfo", () => {
  const info = (retryDelay, type = 'type.googleapis.com/google.rpc.RetryInfo') => JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure' }, { '@type': type, retryDelay }] } });
  assert.equal(retryInfoMs(info('37s')), 37_000);
  assert.equal(retryInfoMs(`[${info('2.5s')}]`), 2_500, 'a stream error arrives as an array');
  assert.equal(retryInfoMs(info('9999999s')), 3_600_000, 'at most an hour');
  for (const delay of ['soon', '1e3s', '-3s', '37']) assert.equal(retryInfoMs(info(delay)), undefined, delay);
  assert.equal(retryInfoMs(info('37s', 'type.googleapis.com/google.rpc.Help')), undefined);
  assert.equal(retryInfoMs('not json'), undefined);
  assert.equal(retryInfoMs(undefined), undefined);
  const now = Date.parse('2026-11-27T12:00:00Z');
  assert.equal(retryAfterMs('45', now), 45_000);
  assert.equal(retryAfterMs('Fri, 27 Nov 2026 12:01:30 GMT', now), 90_000);
  assert.equal(retryAfterMs('Fri, 27 Nov 2026 11:00:00 GMT', now), 0, 'a date already past');
  assert.equal(retryAfterMs('99999999', now), undefined, 'not a plain delay');
  for (const value of ['sk-tokedex-sentinel-000000000000 2027', '2027-01-01', 'soon', '', '1.5', null]) assert.equal(retryAfterMs(value, now), undefined, String(value));
});

function replayableHandoff() {
  const redacted = new Set(authority.deploymentGroups.filter((group) => group.capabilities.includes('reasoning.redacted-state')).map((group) => group.groupId));
  const cell = agenticCells(authority, cells).find((candidate) => candidate.scenario === 'handoff' && redacted.has(candidate.pin.groupId)
    && candidate.hops.length >= 3 && candidate.hops.every((hop) => hop.tokenEndpoint === undefined));
  assert.ok(cell, 'a replayable handoff with two hosts before the final answer, whose model returns redacted thinking');
  return cell;
}

// Exercise the real consumer, then optionally corrupt its client reply or captured dispatch.
function observedConsumers(inspect) {
  const observe = async (result) => {
    const output = await result;
    inspect(output);
    return output;
  };
  return {
    consume: (...args) => observe(consume(...args)),
    consumeGateway: (command) => observe(consumeGateway(command)),
  };
}

for (const surface of SURFACES) test(`${surface} Chat tool loop compares visible text across thinking and text chunks`, async () => {
  onTestFinished(closeConsumers);
  const facts = JSON.parse(await readFile(new URL('../../typescript/catalogue/sdk-runtime/provider-facts.v1.json', import.meta.url), 'utf8'));
  const cell = agenticCells(authority, cells).find((candidate) => candidate.scenario === 'tool-loop' && candidate.dialect === 'openai.chat-completions'
    && facts.openAiCompatibleHosts.some((host) => host.providerId === candidate.providerId && host.thinkingChunks));
  assert.ok(cell, 'a Chat tool loop on a host that sends thinking chunks');
  const recorded = () => {
    const turns = agentFixtures(cell);
    const thinking = { type: 'thinking', thinking: [{ type: 'text', text: 'internal' }] };
    turns[0].json.choices[0].message.content = [thinking];
    turns.at(-1).json.choices[0].message.content = [thinking, { type: 'text', text: 'First ' }, { type: 'text', text: 'second' }];
    return turns;
  };
  const [job] = liveJobs([cell], { surfaces: [surface] });
  const record = await runLiveCell(job, context(cell, { recorded }));
  assert.equal(record.disposition, 'passed', `${job.id}: ${describeOutcome(record)}`);
  assert.equal(record.attempts[0].outputTextLength, 'First second'.length);
  const corrupt = observedConsumers(({ result }) => {
    const message = result.choices[0].message;
    if (!message.tool_calls?.length) message.content = 'First changed';
  });
  const changed = await runLiveCell(job, context(cell, { recorded, ...corrupt }));
  assert.equal(changed.disposition, 'qualification-failure', job.id);
  assert.match(changed.error.message, /receive the provider’s text/u);
});

function replayHandoff(job, thinking, inspect = () => {}) {
  return runLiveCell(job, {
    authority: pinnedQualificationAuthority(authority, job.cell), credentials, environment: process.env,
    timeoutMs: 60_000, maxOutputTokens: 2048, retryDelayMs: 0,
    ...observedConsumers(inspect),
    recorded: () => agentFixtures(job.cell).map(({ json }, index) => ({
      json: { ...json, content: json.content.flatMap((block) => block.type === 'thinking' ? thinking(block, index) : [block]) },
    })),
  });
}

test('a handoff passes with signed, mixed, absent or redacted thinking on every surface', async () => {
  onTestFinished(closeConsumers);
  const cell = replayableHandoff();
  const senders = cell.hops.slice(0, -1);
  for (const job of liveJobs([cell])) {
    for (const omissions of [[], [0], [1], senders.map((_, index) => index)]) {
      const record = await replayHandoff(job, (block, index) => omissions.includes(index) ? [] : [block]);
      assert.equal(record.disposition, 'passed', `${job.id}: ${describeOutcome(record)}`);
      assert.equal(record.warning, undefined);
      assert.equal(record.attempts.length, 1);
      const [attempt] = record.attempts;
      assert.equal(attempt.turns, cell.hops.length);
      assert.ok(attempt.outputTextLength > 0);
      assert.deepEqual(attempt.unsignedHandoffs ?? [], omissions.map((index) => ({
        providerId: senders[index].providerId, deploymentId: senders[index].deploymentId, hop: index + 1,
      })));
    }
    // A host that does not sign thinking returns it with an empty signature or none: reasoning, but no handoff proof.
    for (const unsigned of [{ signature: '' }, {}]) {
      const record = await replayHandoff(job, (block, index) => index === 0 ? [{ type: 'thinking', thinking: block.thinking, ...unsigned }] : [block]);
      assert.equal(record.disposition, 'passed', `${job.id}: ${describeOutcome(record)}`);
      assert.deepEqual(record.attempts[0].unsignedHandoffs, [{ providerId: senders[0].providerId, deploymentId: senders[0].deploymentId, hop: 1, unsignedThinking: true }]);
      // With no text either, the block says nothing and may be left out, so the turn counts as one that skipped thinking.
      const empty = { type: 'thinking', thinking: '', ...unsigned };
      const skipped = await replayHandoff(job, (block, index) => index === 0 ? [empty] : [block]);
      assert.equal(skipped.disposition, 'passed', `${job.id}: ${describeOutcome(skipped)}`);
      assert.deepEqual(skipped.attempts[0].unsignedHandoffs, [{ providerId: senders[0].providerId, deploymentId: senders[0].deploymentId, hop: 1 }]);
      const beside = await replayHandoff(job, (block) => [empty, block]);
      assert.equal(beside.disposition, 'passed', `${job.id}: ${describeOutcome(beside)}`);
      assert.equal(beside.attempts[0].unsignedHandoffs, undefined);
    }
    const redacted = (block) => ({ type: 'redacted_thinking', data: block.signature });
    for (const blocks of [(block) => [redacted(block)], (block) => [block, redacted(block)]]) {
      const record = await replayHandoff(job, blocks);
      assert.equal(record.disposition, 'passed', `${job.id}: ${describeOutcome(record)}`);
      assert.equal(record.attempts[0].unsignedHandoffs, undefined);
    }
  }
});

test('a handoff fails on lost, altered or invented thinking and missing evidence on every surface', async () => {
  onTestFinished(closeConsumers);
  const cell = replayableHandoff();
  const mixed = (block, index) => index === 0 ? [] : [block, { type: 'redacted_thinking', data: 'opaque' }];
  const invented = { type: 'thinking', thinking: 'Extra block', signature: 'invented' };
  for (const job of liveJobs([cell])) {
    const fails = async (inspect, message) => {
      const record = await replayHandoff(job, mixed, inspect);
      assert.equal(record.disposition, 'qualification-failure', `${job.id}: ${describeOutcome(record)}`);
      assert.match(record.error.message, message);
      const { hop, providerId } = record.attempts[0];
      assert.equal(providerId, cell.hops[hop - 1].providerId);
      assert.ok(describeOutcome(record).includes(`(hop ${hop} of ${cell.hops.length}, ${providerId})`), describeOutcome(record));
      assert.equal(liveOutcome(record).liveProvider, providerId, 'the report names the host the turn was on, not the first');
    };
    const replyMismatch = /receive the provider’s signed thinking/u;
    const requestMismatch = /forward the earlier signed thinking/u;
    // Matching malformed evidence must fail even on the last turn, where no next request can expose it.
    // Unsigned thinking carries no proof, but its text must still reach the caller unchanged.
    const unsigned = (block, index) => index === 0 ? [{ type: 'thinking', thinking: block.thinking }] : [block];
    const altered = await replayHandoff(job, unsigned, ({ result }) => {
      const block = result.content.find((part) => part.type === 'thinking' && part.signature === undefined);
      if (block) block.thinking = `${block.thinking} altered`;
    });
    assert.equal(altered.disposition, 'qualification-failure', `${job.id}: ${describeOutcome(altered)}`);
    assert.match(altered.error.message, replyMismatch);
    const lost = await replayHandoff(job, unsigned, ({ result }) => {
      result.content = result.content.filter((part) => part.type !== 'thinking' || part.signature !== undefined);
    });
    assert.equal(lost.disposition, 'qualification-failure', `${job.id}: ${describeOutcome(lost)}`);
    assert.match(lost.error.message, replyMismatch);
    // Unsigned thinking from the provider is allowed (the pass test above); malformed evidence is not.
    for (const [malformed, message] of [
      [{ type: 'thinking', thinking: 'Odd signature', signature: 7 }, /signature must be a string/u],
      [{ type: 'redacted_thinking', data: '' }, /non-empty signature or redacted data/u],
      [{ type: 'redacted_thinking', data: 123 }, /non-empty signature or redacted data/u],
    ]) {
      await fails((output) => {
        if (output.result.stop_reason !== 'end_turn') return;
        output.result.content.unshift(malformed);
        output.requests = withNativeJson(output).requests;
      }, message);
    }
    await fails(({ result }) => { result.content = result.content.filter((block) => block.type !== 'thinking'); }, replyMismatch);
    await fails(({ result }) => { result.content.unshift(invented); }, replyMismatch);
    await fails(({ result }) => {
      const block = result.content.find((part) => part.type === 'thinking');
      if (block) block.signature = 'changed';
    }, replyMismatch);
    await fails(({ requests }) => {
      const first = requests.at(-1).body.messages.find((message) => message.role === 'assistant');
      if (first) first.content.unshift(invented);
    }, requestMismatch);
    const corruptForwarding = (change) => fails(({ requests }) => {
      const turns = requests.at(-1).body.messages.filter((message) => message.role === 'assistant');
      if (turns.length === 2) change(turns[1].content);
    }, requestMismatch);
    await corruptForwarding((content) => { content.shift(); });
    await corruptForwarding((content) => { content[1].data = 'changed'; });
    await corruptForwarding((content) => { content.unshift(content[0]); });
    await corruptForwarding((content) => { [content[0], content[1]] = [content[1], content[0]]; });
    await fails(({ requests }) => {
      for (const message of requests.at(-1).body.messages) {
        if (message.role === 'user' && Array.isArray(message.content)) {
          message.content = message.content.filter((block) => block.type !== 'tool_result');
        }
      }
    }, /send every tool result/u);
    await fails(({ requests }) => { delete requests.at(-1).nativeResponse; }, /missing native response evidence/u);
  }
});

test('a labelled handoff requires the serving issuer and the exact native signature', async () => {
  onTestFinished(closeConsumers);
  const cell = agenticCells(authority, cells).find((candidate) => candidate.scenario === 'handoff'
    && !['anthropic.messages.conversation', 'minimax.messages.conversation'].includes(candidate.continuationDomainId)
    && candidate.hops.every((hop) => hop.tokenEndpoint === undefined));
  assert.ok(cell);
  const [job] = liveJobs([cell], { surfaces: ['typescript'] });
  const prefix = 'tokedex.messages-thinking.v1:';
  for (const key of ['provider', 'continuationDomain', 'model', 'kind', 'bytes', 'extra']) {
    const record = await replayHandoff(job, (block) => [block], ({ result }) => {
      const block = result.content.find((part) => part.type === 'thinking');
      if (!block) return;
      assert.ok(block.signature.startsWith(prefix));
      const label = JSON.parse(block.signature.slice(prefix.length));
      block.signature = prefix + JSON.stringify({ ...label, [key]: 'changed' });
    });
    assert.equal(record.disposition, 'qualification-failure');
    assert.match(record.error.message, /receive the provider’s signed thinking/u);
  }
});

test('an agentic cell passes only when the router delivers what the tool returned, in every API format', async () => {
  onTestFinished(closeConsumers);
  const agentic = agenticCells(authority, cells);
  // A host that exchanges its key for a token first (Vertex) has no replayed token answer, so replay reaches only static-key and signing hosts.
  const replayable = agentic.filter((cell) => cell.scenario === 'tool-loop' && cell.tokenEndpoint === undefined);
  // Every Claude handoff crosses Vertex too, so replay hands off over the hosts it can authorize.
  const handoff = agentic.filter((cell) => cell.scenario === 'handoff')
    .map((cell) => { const hops = cell.hops.filter((hop) => hop.tokenEndpoint === undefined); return { ...cell, ...hops[0], key: cell.key, scenario: 'handoff', operations: ['agent'], pin: { ...cell.pin, providers: [hops[0]?.providerId] }, hops }; })
    .sort((a, b) => b.hops.length - a.hops.length)[0];
  const selected = [...new Map(replayable.map((cell) => [cell.clientDialect ?? cell.dialect, cell])).values(),
    handoff !== undefined && handoff.hops.length >= 2 ? handoff : undefined];
  assert.deepEqual(new Set(selected.slice(0, -1).map((cell) => cell.clientDialect ?? cell.dialect)), new Set(['openai.chat-completions', 'openai.responses', 'anthropic.messages', 'google.generate-content']));
  assert.ok(selected.at(-1), 'a Group several Messages hosts serve has a handoff cell');
  const agentContext = (cell, recorded) => ({ authority: cell.pin === undefined ? singletonQualificationAuthority(authority, cell) : pinnedQualificationAuthority(authority, cell),
    credentials, environment: process.env, timeoutMs: 60_000, maxOutputTokens: 1024, retryDelayMs: 0, consume, consumeGateway, recorded });
  for (const job of liveJobs(selected, { surfaces: ['typescript', 'gateway'] })) {
    const record = await runLiveCell(job, agentContext(job.cell, (entry) => agentFixtures(entry.cell)));
    assert.equal(record.disposition, 'passed', `${job.id}: ${JSON.stringify(record.error)}`);
    assert.equal(record.attempts[0].turns, job.cell.scenario === 'handoff' ? agentKeys(job.cell).length + 1 : 2);
  }
  const explicit = agentic.find((cell) => cell.requiresExplicitToolChoice && cell.dialect === 'openai.chat-completions');
  assert.ok(explicit, 'an explicit-selection Chat deployment is exercised');
  const [explicitJob] = liveJobs([explicit], { surfaces: ['typescript'] });
  const verifyChoice = async (dropFinalChoice) => {
    const choices = [];
    const run = await runLiveCell(explicitJob, { ...agentContext(explicit, (entry) => agentFixtures(entry.cell)), async consume(...args) {
      const output = await consume(...args);
      for (const request of output.requests) {
        choices.push(request.body.tool_choice);
        if (dropFinalChoice && request.body.tool_choice === 'none') delete request.body.tool_choice;
      }
      return output;
    } });
    return { run, choices };
  };
  const { run, choices } = await verifyChoice(false);
  assert.equal(run.disposition, 'passed', JSON.stringify(run.error));
  const named = { type: 'function', function: { name: 'lookup' } };
  assert.deepEqual(choices, [named, named, 'none']);
  const missingChoice = await verifyChoice(true);
  assert.equal(missingChoice.run.disposition, 'qualification-failure');
  // A handoff host that refuses its turn outright is asked again on the same host.
  const [handoffJob] = liveJobs([selected.at(-1)], { surfaces: ['typescript'] });
  const refusing = (times, attempts = { count: 0 }) => (entry) => {
    const [first, ...rest] = agentFixtures(entry.cell);
    assert.ok(Array.isArray(first.json.content), 'the handoff opens on a Messages host');
    const refusal = { json: { ...first.json, content: [], stop_reason: 'refusal' } };
    return attempts.count++ > 0 ? [first, ...rest] : [...Array(times).fill(refusal), first, ...rest];
  };
  const afterRefusal = await runLiveCell(handoffJob, agentContext(handoffJob.cell, refusing(1)));
  assert.equal(afterRefusal.disposition, 'passed', JSON.stringify(afterRefusal.error));
  assert.deepEqual(afterRefusal.attempts.map((attempt) => attempt.disposition), ['passed']);
  assert.equal(afterRefusal.attempts[0].reminders, 1);
  const refusedThrice = await runLiveCell(handoffJob, agentContext(handoffJob.cell, refusing(3)));
  assert.equal(refusedThrice.disposition, 'provider-unavailable');
  assert.equal(refusedThrice.attempts.length, 1);
  // The final answer can use arbitrary wording.
  const [job] = liveJobs([selected[0]], { surfaces: ['typescript'] });
  const otherWording = (entry) => agentFixtures(entry.cell, 'I have nothing to add.');
  const answeredOtherwise = await runLiveCell(job, agentContext(job.cell, otherWording));
  assert.equal(answeredOtherwise.disposition, 'passed', JSON.stringify(answeredOtherwise.error));
  // A router that drops a tool result before the provider fails the cell.
  const dropped = agentValues(job.id).beta.code;
  const dropping = async (...args) => {
    const output = await consume(...args);
    return { ...output, requests: (output.requests ?? []).map((request) => ({ ...request, body: JSON.parse(JSON.stringify(request.body ?? null).replaceAll(dropped, '')) })) };
  };
  const record = await runLiveCell(job, { ...agentContext(job.cell, (entry) => agentFixtures(entry.cell)), consume: dropping });
  assert.equal(record.disposition, 'qualification-failure');
  assert.match(record.error.message, /every tool result/u);
  assert.equal(record.attempts.length, 1);
});

test('a tool result counts as delivered only where it answers a call in the request, in every wire format the router sends', () => {
  const cell = { scenario: 'tool-loop' };
  const values = agentValues('delivered');
  const [alpha, beta] = agentKeys(cell).map((key) => `${values[key].code} ${values[key].number}`);
  const echo = `${alpha} and ${beta}`;
  // Each format: a request with both results, and one whose results are empty but whose earlier answer repeats the codes.
  const formats = {
    'Chat Completions': (a, b) => ({ messages: [{ role: 'user', content: 'look them up' },
      { role: 'assistant', content: echo, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"key":"alpha"}' } }, { id: 'c2', type: 'function', function: { name: 'lookup', arguments: '{"key":"beta"}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: a }, { role: 'tool', tool_call_id: 'c2', content: b }] }),
    Cohere: (a, b) => ({ messages: [{ role: 'assistant', tool_plan: echo, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"key":"alpha"}' } }, { id: 'c2', type: 'function', function: { name: 'lookup', arguments: '{"key":"beta"}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: [{ type: 'document', document: { data: a } }] }, { role: 'tool', tool_call_id: 'c2', content: [{ type: 'document', document: { data: b } }] }] }),
    Messages: (a, b) => ({ messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: echo, signature: 's' }, { type: 'tool_use', id: 't1', name: 'lookup', input: { key: 'alpha' } }, { type: 'tool_use', id: 't2', name: 'lookup', input: { key: 'beta' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: a }, { type: 'tool_result', tool_use_id: 't2', content: [{ type: 'text', text: b }] }] }] }),
    Responses: (a, b) => ({ input: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: echo }] },
      { type: 'function_call', call_id: 'r1', name: 'lookup', arguments: '{"key":"alpha"}' }, { type: 'function_call', call_id: 'r2', name: 'lookup', arguments: '{"key":"beta"}' },
      { type: 'function_call_output', call_id: 'r1', output: a }, { type: 'function_call_output', call_id: 'r2', output: b }] }),
    generateContent: (a, b) => ({ contents: [{ role: 'model', parts: [{ text: echo }, { functionCall: { name: 'lookup', args: { key: 'alpha' } } }, { functionCall: { name: 'lookup', args: { key: 'beta' } } }] },
      { role: 'user', parts: [{ functionResponse: { name: 'lookup', response: { result: a } } }, { functionResponse: { name: 'lookup', response: { result: b } } }] }] }),
    Converse: (a, b) => ({ messages: [{ role: 'assistant', content: [{ text: echo }, { toolUse: { toolUseId: 'u1', name: 'lookup', input: { key: 'alpha' } } }, { toolUse: { toolUseId: 'u2', name: 'lookup', input: { key: 'beta' } } }] },
      { role: 'user', content: [{ toolResult: { toolUseId: 'u1', content: [{ text: a }] } }, { toolResult: { toolUseId: 'u2', content: [{ json: { result: b } }] } }] }] }),
  };
  for (const [format, request] of Object.entries(formats)) {
    assert.equal(agentDelivered(cell, values, request(alpha, beta)), true, format);
    assert.equal(agentDelivered(cell, values, JSON.stringify(request(alpha, beta))), true, `${format}, as sent`);
    assert.equal(agentDelivered(cell, values, request(beta, alpha)), false, `${format}: each result must answer its own call`);
    assert.equal(agentDelivered(cell, values, request('', '')), false, `${format}: the earlier answer repeats the codes, the results are empty`);
    assert.equal(agentDelivered(cell, values, request(alpha, '')), false, `${format}: one result is empty`);
  }
  // A result that answers no call in the request is not delivered, whatever it carries.
  const orphan = formats['Chat Completions'](alpha, beta);
  orphan.messages[1].tool_calls = [];
  assert.equal(agentDelivered(cell, values, orphan), false, 'no call to answer');
  assert.equal(agentDelivered(cell, values, 'not JSON'), false, 'a body that is not JSON');
});

test('a model that answers before calling the tool is reminded on the same host, and the handoff goes on', async () => {
  onTestFinished(closeConsumers);
  const agentic = agenticCells(authority, cells);
  const handoff = agentic.filter((cell) => cell.scenario === 'handoff')
    .map((cell) => { const hops = cell.hops.filter((hop) => hop.tokenEndpoint === undefined); return { ...cell, ...hops[0], key: cell.key, scenario: 'handoff', operations: ['agent'], pin: { ...cell.pin, providers: [hops[0]?.providerId] }, hops }; })
    .sort((a, b) => b.hops.length - a.hops.length)[0];
  assert.ok(handoff !== undefined && handoff.hops.length >= 2, 'a Group several Messages hosts serve has a handoff cell');
  const chat = agentic.find((cell) => cell.scenario === 'tool-loop' && cell.tokenEndpoint === undefined && (cell.clientDialect ?? cell.dialect) === 'openai.chat-completions');
  const bodies = [];
  const recording = async (...args) => {
    const output = await consume(...args);
    bodies.push(...(output.requests ?? []).map((request) => JSON.stringify(request.body ?? null)));
    return output;
  };
  const agentContext = (cell, recorded) => ({ authority: cell.pin === undefined ? singletonQualificationAuthority(authority, cell) : pinnedQualificationAuthority(authority, cell),
    credentials, environment: process.env, timeoutMs: 60_000, maxOutputTokens: 1024, retryDelayMs: 0, consume: recording, consumeGateway, recorded });
  // The model's first turn answered in text, in its host's format.
  const answered = (turn) => Array.isArray(turn.json.content)
    ? { ...turn, json: { ...turn.json, content: [{ type: 'text', text: '14272771' }], stop_reason: 'end_turn' } }
    : { ...turn, json: { ...turn.json, choices: [{ ...turn.json.choices[0], message: { role: 'assistant', content: '14272771' }, finish_reason: 'stop' }] } };
  const answeringFirst = (times, attempts = { count: 0 }) => (entry) => {
    const [first, ...rest] = agentFixtures(entry.cell);
    return attempts.count++ > 0 ? [first, ...rest] : [...Array.from({ length: times }, () => answered(first)), first, ...rest];
  };
  for (const cell of [handoff, chat]) {
    const [job] = liveJobs([cell], { surfaces: ['typescript'] });
    bodies.length = 0;
    const record = await runLiveCell(job, agentContext(job.cell, answeringFirst(1)));
    assert.equal(record.disposition, 'passed', `${job.id}: ${JSON.stringify(record.error)}`);
    assert.equal(record.attempts.length, 1);
    assert.equal(record.attempts[0].reminders, 1);
    assert.equal(record.attempts[0].turns, (cell.scenario === 'handoff' ? agentKeys(cell).length + 1 : 2) + 1, 'one turn more than without the reminder');
    assert.match(bodies[1], /Call the lookup tool for the key \\"alpha\\" now/u, 'the reminder names the key still to look up');
    if (cell.scenario === 'handoff') {
      assert.match(bodies[1], /Then continue with beta/u, 'the reminder retains the rest of the handoff');
    }
    // Recorded URLs carry redacted placeholders, so compare their origins as text.
    const hosts = record.attempts[0].requests.map((request) => request.url.split('/').slice(0, 3).join('/'));
    assert.equal(hosts[1], hosts[0], 'the reminder goes to the host that answered');
    if (cell.scenario === 'handoff') assert.notEqual(hosts[2], hosts[0], 'the turn after the call goes to the next host');
  }
  const [job] = liveJobs([handoff], { surfaces: ['typescript'] });
  const stubborn = await runLiveCell(job, agentContext(job.cell, answeringFirst(3)));
  assert.equal(stubborn.disposition, 'provider-unavailable');
  assert.match(stubborn.warning, /tool exchange/u);
  assert.equal(stubborn.attempts.length, 1);

});

test('a signing host\'s API key alone serves it on the gateway as on an SDK', async () => {
  const cell = byDialect('openai.chat-completions', (candidate) => candidate.bearerToken !== undefined);
  const keyOnly = { ...credentials, [cell.credential]: undefined, ...Object.fromEntries(cell.companions.required.map((name) => [name, undefined])), [cell.bearerToken]: 'fixture-key' };
  for (const surface of ['gateway', 'typescript']) {
    const job = { id: cellId(surface, 'create', cell.deploymentId), surface, operation: 'create', cell };
    const record = await runLiveCell(job, context(cell, { credentials: keyOnly, recorded: replayed(ANSWER) }));
    assert.equal(record.disposition, 'passed', `${job.id}: ${JSON.stringify(record.error)}`);
  }
});

test('a default order planned before a retirement cutoff routes and replays at dispatch time on every surface', async () => {
  onTestFinished(closeConsumers);
  const boundary = Date.UTC(2027, 0, 8);
  const planned = orderedCells(authority, cells, boundary - 1).find((cell) => {
    if (cell.order.providers !== undefined || cell.clientDialect !== cell.dialect) return false;
    const group = authority.deploymentGroups.find((candidate) => candidate.groupId === cell.order.groupId);
    return group.routingStrategy.routingStrategyId === 'routing.ordered.v1' && group.deploymentIds.length === 2
      && group.deploymentIds.every((id) => !authority.deployments.find((row) => row.deploymentId === id).deprecatedAt
        && cells.some((own) => own.deploymentId === id && own.dialect === cell.dialect && !own.tokenEndpoint && !own.slotResolverRefs));
  });
  assert.ok(planned, 'two hosts on the same API');
  const source = { ...authority, deployments: authority.deployments.map((row) => row.deploymentId === planned.deploymentId
    ? { ...row, deprecatedAt: '2027-01-22' } : row) };
  const narrowed = orderedQualificationAuthority(source, planned);
  const group = narrowed.deploymentGroups.find((candidate) => candidate.groupId === planned.order.groupId);
  for (const [now, expected] of [[boundary - 1, planned.deploymentId], [boundary, group.deploymentIds[1]]]) {
    const current = orderedDispatch(narrowed, cells, planned, now);
    assert.equal(current.key, planned.key);
    assert.equal(current.deploymentId, expected);
    for (const job of liveJobs([current])) {
      const record = await runLiveCell(job, { authority: narrowed, credentials, environment: process.env,
        timeoutMs: 60_000, maxOutputTokens: 64, retryDelayMs: 0, consume, consumeGateway, recorded: replayed(ANSWER) });
      assert.equal(record.disposition, 'passed', `${job.id}: ${JSON.stringify(record.error)}`);
    }
  }
});

test('an ordered cell passes only when the first provider in its order serves it, on every surface', async () => {
  onTestFinished(closeConsumers);
  const ordered = orderedCells(authority, cells, REPLAY_TIME_MS).filter((cell) => cell.tokenEndpoint === undefined && cell.slotResolverRefs === undefined);
  const selected = ['default', 'caller'].map((variant) => ordered.find((cell) => cell.key.startsWith(`ordered/${variant}/`) && cell.clientDialect === cell.dialect));
  assert.ok(selected.every(Boolean), 'a replayable model in both orders');
  const orderedContext = (cell, overrides = {}) => ({ authority: orderedQualificationAuthority(authority, cell), credentials, environment: process.env,
    timeoutMs: 60_000, maxOutputTokens: 64, retryDelayMs: 0, consume, consumeGateway, ...overrides });
  for (const job of liveJobs(selected.map((cell) => orderedDispatch(authority, cells, cell, REPLAY_TIME_MS)))) {
    const record = await runLiveCell(job, orderedContext(job.cell, { recorded: replayed(ANSWER) }));
    assert.equal(record.disposition, 'passed', `${job.id}: ${JSON.stringify(record.error)}`);
    assert.deepEqual([record.attempts.length, record.attempts[0].requests.length], [1, 1]);
  }
  // The gateway or an SDK reporting another provider as the one that served fails the cell.
  const cell = orderedDispatch(authority, cells, selected[0], REPLAY_TIME_MS);
  const [gatewayJob] = liveJobs([cell], { surfaces: ['gateway'] });
  const elsewhere = async (command) => ({ ...await consumeGateway(command), servedProvider: 'another-provider', servedDeployment: cell.deploymentId });
  const misreported = await runLiveCell(gatewayJob, orderedContext(cell, { recorded: replayed(ANSWER), consumeGateway: elsewhere }));
  assert.equal(misreported.disposition, 'qualification-failure');
  assert.match(misreported.error.message, /first provider in the order/u);
  const [sdkJob] = liveJobs([cell], { surfaces: ['typescript'] });
  const servedElsewhere = async (...args) => ({ ...await consume(...args), served: [{ provider: 'another-provider' }] });
  const unclaimed = await runLiveCell(sdkJob, orderedContext(cell, { recorded: replayed(ANSWER), consume: servedElsewhere }));
  assert.equal(unclaimed.disposition, 'qualification-failure');
});

test('live SDK retries keep the dispatch order across a retirement cutoff without freezing signing', () => {
  const boundary = Date.UTC(2027, 0, 8);
  const planned = orderedCells(authority, cells, boundary - 1).find((cell) => {
    const group = authority.deploymentGroups.find((row) => row.groupId === cell.order.groupId);
    return !cell.order.providers && group.routingStrategy.routingStrategyId === 'routing.ordered.v1'
      && group.deploymentIds.every((id) => !authority.deployments.find((row) => row.deploymentId === id).deprecatedAt);
  });
  const scoped = orderedQualificationAuthority({ ...authority, deployments: authority.deployments.map((row) =>
    row.deploymentId === planned.deploymentId ? { ...row, deprecatedAt: '2027-01-22' } : row) }, planned);
  const before = liveDispatchAuthority(scoped, boundary - 1);
  const after = liveDispatchAuthority(scoped, boundary);
  const retry = (snapshot) => orderedDispatch(snapshot, cells, planned, boundary + 600_000).deploymentId;
  assert.equal(retry(before), planned.deploymentId);
  assert.notEqual(retry(after), planned.deploymentId);
  assert.equal(scoped.deployments.find((row) => row.deploymentId === planned.deploymentId).deprecatedAt, '2027-01-22');
});

test('an ordered cell whose first provider is out of capacity ends as capacity even when the next provider answers, and a first call to another provider fails at once', async () => {
  const source = orderedCells(authority, cells, REPLAY_TIME_MS).find((candidate) => candidate.dialect === 'openai.chat-completions' && candidate.clientDialect === candidate.dialect);
  assert.ok(source, 'an ordered cell in Chat Completions');
  const cell = { ...source, routingTimeMs: REPLAY_TIME_MS, providerId: 'fixture-provider', providerApiOrigin: 'https://fixture.invalid', nativeTransport: undefined, credential: 'FIXTURE_KEY' };
  const job = { id: cellId('typescript', 'create', cell.key), surface: 'typescript', operation: 'create', cell };
  const url = 'https://fixture.invalid/v1/chat/completions';
  const next = { url: 'https://next.invalid/v1/chat/completions', status: 200, body: { model: 'next-model' } };
  const sequence = (...outputs) => {
    let index = 0;
    return async (_language, command) => {
      assert.equal(command.routingTimeMs, undefined, 'each live SDK attempt omits the clock override');
      assert.equal(command.authority.deployments.find((row) => row.deploymentId === source.deploymentId).deprecatedAt,
        undefined, 'each attempt receives the authority with the future retirement date removed');
      return outputs[Math.min(index++, outputs.length - 1)];
    };
  };
  const answered = (requests) => withNativeJson({ ok: true, result: { choices: [{ message: { content: 'Hello' }, finish_reason: 'stop' }] }, requests, served: [{ provider: 'next-provider' }] });
  // The retirement window opens after dispatch, even if a retry runs later.
  const scoped = orderedQualificationAuthority({ ...authority, deployments: authority.deployments.map((row) =>
    row.deploymentId === source.deploymentId ? { ...row, deprecatedAt: '2027-01-22' } : row) }, source);
  const run = (...outputs) => runLiveCell(job, { authority: scoped, credentials: { ...credentials, FIXTURE_KEY: 'fixture-key' },
    environment: process.env, timeoutMs: 60_000, maxOutputTokens: 64, retryDelayMs: 0, consume: sequence(...outputs), consumeGateway });
  const failedOver = await run(answered([{ url, status: 429, body: chatBody(cell) }, next]));
  assert.deepEqual([failedOver.disposition, failedOver.attempts.length], ['capacity', 4], 'judged by the first member, retried as capacity');
  assert.ok(failedOver.attempts.every((attempt) => attempt.requests.length === 1 && attempt.requests[0].status === 429), 'only the first member\'s refusal is recorded');
  const refusedThenServed = await run(answered([{ url, status: 400, body: chatBody(cell) }, next]));
  assert.deepEqual([refusedThenServed.disposition, refusedThenServed.attempts.length], ['provider-rejection', 1], 'a first member\'s refusal is a failure, even when another served');
  const billingRefusal = answered([{ url, status: 403, body: chatBody(cell) }, next]);
  const error = { kind: 'Provider', insufficientBalance: true };
  assert.equal((await run({ ...billingRefusal, lifecycle: [{ stage: 'error', routeIndex: 0, error }] })).disposition, 'provider-unavailable');
  assert.equal((await run({ ...billingRefusal, lifecycle: [{ stage: 'error', routeIndex: 1, error }] })).disposition, 'provider-rejection');
  const recovered = await run(answered([{ url, status: 503, body: chatBody(cell) }, next]),
    { ...answered([{ url, status: 200, body: chatBody(cell) }]), served: [{ provider: cell.providerId }] });
  assert.equal(recovered.disposition, 'passed', 'a later attempt the first member serves passes');
  const wrongFirst = await run(answered([next]));
  assert.deepEqual([wrongFirst.disposition, wrongFirst.attempts.length], ['qualification-failure', 1], 'a first call to another member fails at once');
  assert.match(wrongFirst.error.message, /origin|selected/u);
});

test('a follow-up turn the engine retried in place stays within its dispatch bound, and a retry on another provider does not', async () => {
  onTestFinished(closeConsumers);
  const cell = agenticCells(authority, cells).find((candidate) => candidate.scenario === 'tool-loop' && candidate.pin !== undefined && candidate.tokenEndpoint === undefined
    && followUpAttempts(authority, candidate) >= 2);
  assert.ok(cell, 'a pinned tool loop on a Group that retries follow-ups in place');
  const scoped = pinnedQualificationAuthority(authority, cell);
  const bound = followUpAttempts(scoped, cell);
  const busy = { status: 429, headers: { 'retry-after': '0' }, json: { error: { message: 'fixture rate limit' } } };
  // The second turn is a follow-up: refused until its last allowed call, which answers.
  const retried = (entry) => { const [first, second] = agentFixtures(entry.cell); return [first, [...Array(bound - 1).fill(busy), second]]; };
  const agentContext = (overrides = {}) => ({ authority: scoped, credentials, environment: process.env, timeoutMs: 60_000, maxOutputTokens: 1024, retryDelayMs: 0,
    consume, consumeGateway, recorded: retried, ...overrides });
  for (const job of liveJobs([cell], { surfaces: ['typescript', 'gateway'] })) {
    const record = await runLiveCell(job, agentContext());
    assert.equal(record.disposition, 'passed', `${job.id}: ${JSON.stringify(record.error)}`);
    assert.equal(record.attempts[0].requests.length, bound + 1, 'one call on the first turn, and every call the follow-up made');
  }
  const [job] = liveJobs([cell], { surfaces: ['typescript'] });
  // The follow-up's calls as the consumer reported them, changed by `edit`.
  const editing = (edit) => {
    let turn = 0;
    return async (...args) => {
      const output = await consume(...args);
      if (turn++ === 1) output.requests = edit(output.requests);
      return output;
    };
  };
  // A turn that called its deployment more often than the Group retries in place fails.
  const beyond = await runLiveCell(job, agentContext({ consume: editing((requests) => [requests[0], ...requests]), retries: 0 }));
  assert.notEqual(beyond.disposition, 'passed');
  assert.match(beyond.error.message, /dispatch bound/u);
  // A follow-up whose earlier call went to another provider's origin fails, though its last call answered.
  const elsewhere = await runLiveCell(job, agentContext({ consume: editing((requests) => [{ ...requests[0], url: 'https://another-provider.invalid/v1/messages' }, ...requests.slice(1)]),
    retries: 0 }));
  assert.notEqual(elsewhere.disposition, 'passed');
  assert.match(elsewhere.error.message, /selected installed origin/u);
});

test('a follow-up its Group retried in place is judged by its last call and a turn past its dispatch bound fails at once', async () => {
  const source = agenticCells(authority, cells).find((candidate) => candidate.scenario === 'tool-loop' && candidate.pin !== undefined && candidate.dialect === 'anthropic.messages'
    && candidate.clientDialect === 'openai.chat-completions' && followUpAttempts(authority, candidate) >= 2);
  assert.ok(source, 'a pinned tool loop in Chat Completions on a Messages host whose Group retries follow-ups in place');
  // The consumer is a stand-in, so the cell calls an invented host, and the authority only has to hold the cell's Group.
  const cell = { ...source, providerId: 'fixture-provider', providerApiOrigin: 'https://fixture.invalid', nativeTransport: undefined, credential: 'FIXTURE_KEY',
    companions: undefined, slotResolverRefs: undefined };
  const job = { id: cellId('typescript', 'agent', cell.key), surface: 'typescript', operation: 'agent', cell };
  const scoped = pinnedQualificationAuthority(authority, source);
  const bound = followUpAttempts(scoped, cell);
  // A call's body forwards the turn's transcript when `command` is given, as a router does.
  const call = (status, command) => ({ url: 'https://fixture.invalid/v1/messages', ...(status === undefined ? {} : { status }),
    body: { ...agentRequest(cell, cell.dialect, command?.input.messages ?? [{ role: 'user', content: agentPrompt(cell) }], 1024), model: cell.upstreamModelId } });
  const served = [{ provider: cell.providerId, deployment: cell.deploymentId }];
  // The first turn of each attempt looks every key up; `followUp` answers the turn after it, given the codes the tool returned.
  const consumeTurns = (followUp, keys = agentKeys(cell)) => {
    let followUps = 0;
    return async (_surface, command) => {
      const results = command.input.messages.filter((message) => message.role === 'tool');
      if (results.length === 0) {
        const tool_calls = keys.map((key, index) => ({ id: `call_${index}`, type: 'function', function: { name: 'lookup', arguments: JSON.stringify({ key }) } }));
        return withNativeJson({ ok: true, requests: [call(200)], served, result: { choices: [{ message: { role: 'assistant', content: null, tool_calls }, finish_reason: 'tool_calls' }] } },
          { role: 'assistant', content: keys.map((key, i) => ({ type: 'tool_use', id: `call_${i}`, name: 'lookup', input: { key } })), stop_reason: 'tool_use' });
      }
      return followUp(followUps++, results.map((message) => message.content.split(' ')[0]).join('-'), command);
    };
  };
  const run = (followUp, keys) => runLiveCell(job, { authority: scoped, credentials: { ...credentials, FIXTURE_KEY: 'fixture-key' }, environment: process.env, timeoutMs: 60_000,
    maxOutputTokens: 1024, retryDelayMs: 0, consume: consumeTurns(followUp, keys), consumeGateway });
  const answered = (requests, content) => withNativeJson({ ok: true, requests, served, result: { choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] } }, { role: 'assistant', content: [{ type: 'text', text: content }], stop_reason: 'end_turn' });
  // The follow-up's last call decides: one that carried every tool result passes, whatever the model said.
  const delivered = await run((_count, _codes, command) => answered([call(429, command), call(200, command)], 'no idea'));
  assert.equal(delivered.disposition, 'passed', JSON.stringify(delivered.error));
  // A last call that dropped them fails the cell, though an earlier refused call carried them.
  const missed = await run((_count, codes, command) => answered([call(429, command), call(200)], codes));
  assert.deepEqual(missed.attempts.map((attempt) => attempt.disposition), ['qualification-failure'], JSON.stringify(missed.error));
  assert.match(describeOutcome(missed), /^qualification-failure: 200 the router must send every tool result to the provider/u);
  // Refused once, then unreachable on the retry in place: an outage, retried as one.
  const unreachable = await run((_count, _codes, command) => ({ ok: false, requests: [call(429, command), call(undefined, command)], error: { kind: 'Network', subkind: 'Other', message: 'fetch failed' } }));
  assert.deepEqual([unreachable.disposition, unreachable.attempts.length], ['sdk-failure', 2]);
  // Called once more than the Group retries in place: the engine's fault, though every call was a rate limit.
  const beyond = await run(() => ({ ok: false, requests: Array.from({ length: bound + 1 }, () => call(429)), error: { kind: 'Provider', subkind: 'RateLimited', message: 'status 429' } }));
  assert.deepEqual([beyond.disposition, beyond.attempts.length], ['qualification-failure', 1]);
  assert.match(beyond.error.message, /dispatch bound/u);
  // An empty reply before the second lookup requires another turn. A dispatch failure on that turn still fails the cell.
  const afterEmpty = await run((count, _codes, command) => count === 0 ? answered([call(200, command)], '')
    : { ok: false, requests: Array.from({ length: bound + 1 }, () => call(429)), error: { kind: 'Provider', subkind: 'RateLimited', message: 'status 429' } }, ['alpha']);
  assert.deepEqual([afterEmpty.disposition, afterEmpty.attempts.length], ['qualification-failure', 1], JSON.stringify(afterEmpty.attempts.map((attempt) => attempt.error)));
  assert.match(afterEmpty.error.message, /dispatch bound/u);
});
