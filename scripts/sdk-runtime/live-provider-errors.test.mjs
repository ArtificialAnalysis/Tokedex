import assert from 'node:assert/strict';
import { openAiCompatibleHost } from '@tokedex/openai-compatible';
import { test } from 'vitest';
import { nativeFixture } from './fixtures.mjs';
import { liveOutcome, runLiveCell, sendsSchema, SURFACES } from './live-cell.mjs';
import { runPasses } from './live-passes.mjs';
import { providerSignal } from './live-provider-errors.mjs';

const model = 'fixture-model';
const monthly = "You have reached your API usage limits: your organization has crossed its monthly API usage threshold, set based on your organization's API tier. You will regain access on 2027-01-01 at 00:00 UTC.";
const credits = 'You have run out of credits. Add more at https://cloud.sambanova.ai/plans/billing to continue.';
const restriction = "We've detected unusual activity on your account. Access has been temporarily restricted. Please contact support if you need assistance. (request id: private)";
const capture = (status, message) => ({ status, complete: true, text: JSON.stringify({ error: { message } }) });

test('only complete, provider-specific error evidence can identify an account issue, overload or a retired model', () => {
  for (const [provider, status, message, disposition] of [
    ['anthropic', 429, monthly, 'provider-unavailable'],
    ['agnes-ng', 403, restriction, 'provider-unavailable'],
    ['nebius', 529, 'System is overloaded', 'capacity'],
    ['openai', 404, 'The model `fixture-model` has been deprecated, learn more here: https://platform.openai.com/docs/deprecations', 'provider-unavailable'],
    ['google', 404, 'This model models/fixture-model is no longer available to new users. Please update your code.', 'provider-unavailable'],
  ]) {
    const nativeResponse = capture(status, message);
    const request = { status, nativeResponse };
    assert.equal(providerSignal(provider, request, true, model)?.disposition, disposition, provider);
    assert.equal(providerSignal('other', request, true, model), undefined);
    assert.equal(providerSignal(provider, { status: 400, nativeResponse: capture(400, message) }, true, model), undefined);
    assert.equal(providerSignal(provider, { status, nativeResponse: { ...nativeResponse, complete: false } }, true, model), undefined);
    assert.equal(providerSignal(provider, { status, nativeResponse: capture(status, 'Invalid request') }, true, model), undefined);
    if (status === 404) assert.equal(providerSignal(provider, request, true, 'different-model'), undefined);
  }
});

function run(providerId, status, message, {
  next, error, url = 'https://fixture.invalid/v1/chat/completions', surface = 'gateway', operation = 'create',
  nativeResponse = capture(status, message), local = false,
} = {}) {
  const cell = { providerId, upstreamModelId: model, dialect: 'openai.chat-completions', providerApiOrigin: 'https://fixture.invalid',
    nativeTransport: { basePath: '/v1', requestPath: '/chat/completions' }, credential: 'FIXTURE_KEY', ...(next ? { order: {} } : {}) };
  const job = { id: [surface, operation, 'fixture'].join('/'), surface, operation, cell };
  const answer = async (command) => {
    const { max_completion_tokens, ...input } = command.input;
    const field = openAiCompatibleHost(providerId)?.maxTokensField ?? 'max_completion_tokens';
    const body = { ...input, model, [field]: max_completion_tokens, stream: operation === 'stream' };
    const requests = local ? [] : [{ url, status, body, nativeResponse }];
    if (next) requests.push(next);
    const refusal = { kind: 'Provider', status, ...error };
    return { ok: next?.status === 200, requests, error: surface === 'gateway'
      ? { message: 'request rate limited', providerError: refusal } : refusal };
  };
  const results = runPasses([job], { concurrency: 1, perProvider: 1, run: (due) => runLiveCell(due, {
    authority: { deploymentGroups: [] }, credentials: { FIXTURE_KEY: 'fixture-key' }, retryDelayMs: 0, timeoutMs: 60_000, maxOutputTokens: 64,
    consumeGateway: answer, consume: (_language, command) => answer(command),
  }) });
  return results.get(job.id);
}

test('account limits warn once on every surface, including the outage pass', async () => {
  for (const surface of SURFACES) for (const operation of ['create', 'stream', 'agent']) {
    for (const [provider, status, message, reason] of [
      ['anthropic', 429, monthly, /monthly.*limit/u],
      ['xiaomi', 402, 'Payment required', /payment/iu],
    ]) {
      const result = await run(provider, status, message, { surface, operation });
      assert.deepEqual([result.disposition, result.attempts.length, result.retryNote], ['provider-unavailable', 1, undefined],
        [surface, operation, provider, result.error?.message].join(' '));
      assert.match(liveOutcome(result).liveReason, reason);
      assert.equal(liveOutcome(result).liveAccountReason, status === 402 ? 'payment' : 'monthly-limit');
    }
  }
});

test('a schema probe requires the closed object and the native enforcement controls on every wire', () => {
  const schema = { type: 'object', required: ['greeting'], properties: { greeting: { type: 'string' } }, additionalProperties: false };
  const format = { name: 'greeting', schema, strict: true };
  const chat = (value) => sendsSchema('openai.chat-completions', { response_format: { type: 'json_schema', json_schema: value } });
  const responses = (value) => sendsSchema('openai.responses', { text: { format: { type: 'json_schema', ...value } } });
  const messages = (value) => sendsSchema('anthropic.messages', { output_config: { format: { type: 'json_schema', schema: value } } });
  const google = (generationConfig) => sendsSchema('google.generate-content', { generationConfig });
  for (const check of [chat, responses]) {
    assert.equal(check(format), true);
    assert.equal(check({ name: 'greeting', schema }), false);
    assert.equal(check({ ...format, strict: false }), false);
    assert.equal(check({ ...format, name: 'other' }), false);
  }
  assert.equal(messages(schema), true);
  assert.equal(messages({ ...schema, properties: { greeting: { type: 'number' } } }), false);
  assert.equal(google({ responseMimeType: 'application/json', responseJsonSchema: schema }), true);
  assert.equal(google({ responseJsonSchema: schema }), false);
  assert.equal(google({ responseMimeType: 'application/json', responseSchema: schema }), false);
  assert.equal(google({ responseMimeType: 'application/json', responseSchema: schema, responseJsonSchema: schema }), false);
});

test('a missing schema or budget fails qualification on the first call or a repeat regardless of status', async () => {
  for (const [scenario, damage] of [
    ['json-schema', (body) => delete body.response_format],
    ['json-schema', (body) => delete body.response_format.json_schema.strict],
    ['json-schema', (body) => delete body.response_format.json_schema.schema.additionalProperties],
    ['thinking-budget', (body) => delete body.thinking],
    ['thinking-budget', (body) => { body.thinking.budget_tokens++; }],
    ['thinking-budget', (body) => { body.max_tokens--; }],
    ['thinking-budget', (body) => { body.output_config = { effort: 'high' }; }],
  ]) {
    const schema = scenario === 'json-schema';
    const cell = { alias: 'fixture', providerId: 'anthropic', upstreamModelId: model, providerApiOrigin: 'https://fixture.invalid', credential: 'FIXTURE_KEY',
      dialect: schema ? 'openai.chat-completions' : 'anthropic.messages', scenario, schemaHonoured: true, thinkingBudget: 'accepted' };
    const job = { id: 'typescript/create/fixture', surface: 'typescript', operation: 'create', cell };
    // A valid first request gets an answer that contradicts the reviewed fact, triggering a repeat.
    const reply = nativeFixture(cell, false, 'prose').json;
    if (!schema) reply.usage = { ...reply.usage, output_tokens: 4096, output_tokens_details: { thinking_tokens: 4000 } };
    for (const at of [1, 2]) for (const code of [402, 429, 403, 200]) {
      let calls = 0;
      const result = await runLiveCell(job, {
        authority: { deploymentGroups: [{ publicModelId: cell.alias, clientDialectId: cell.dialect, operations: [{ fidelityAdmission: { requestModes: ['strict', 'best_effort'] } }] }] },
        credentials: { FIXTURE_KEY: 'fixture-key' }, maxOutputTokens: 4096, retryDelayMs: 0, timeoutMs: 60_000,
        consume: async (_language, command) => {
          const body = { ...structuredClone(command.input), model };
          const broken = ++calls === at;
          if (broken) damage(body);
          const status = broken ? code : 200;
          const nativeResponse = status === 200 ? { status, complete: true, text: JSON.stringify(reply) }
            : capture(status, status === 429 ? monthly : 'refused');
          const url = cell.providerApiOrigin + (schema ? '/v1/chat/completions' : '/v1/messages');
          const requests = [{ url, status, body, nativeResponse }];
          return status === 200 ? { ok: true, requests, result: reply, decisions: [{ policy: 'best_effort', fidelity: 'native', degradations: [] }] }
            : { ok: false, requests, error: { kind: 'Provider', status } };
        },
      });
      assert.deepEqual([result.disposition, result.attempts.length], ['qualification-failure', at],
        [scenario, at, code, result.error?.message].join(' '));
      assert.match(result.error.message, schema ? /JSON schema/u : /thinking budget/u);
    }
  }
});

test('documented account codes are final only on their own provider and status', async () => {
  for (const [provider, codes, retryable] of [
    ['openai', ['insufficient_quota', 'billing_not_active', 'credit_balance_exhausted', 'organization_usage_limit_exceeded',
      'organization_spend_limit_exceeded', 'project_spend_limit_exceeded', 'api_key_spend_limit_exceeded'], 'rate_limit_exceeded'],
    ['zai', ['1113', '1309', '1310', '1314', '1316', '1317', '1318', '1319', '1320', '1321'], '1302'],
  ]) {
    const check = (host, status, error) => run(host, status, '', {
      nativeResponse: { status, complete: true, text: JSON.stringify({ error }) },
    });
    for (const code of codes) {
      const result = await check(provider, 429, { code });
      assert.deepEqual([result.disposition, result.attempts.length], ['provider-unavailable', 1], code);
      assert.equal(liveOutcome(result).liveAccountReason, provider === 'openai' ? 'billing-quota' : 'balance-or-plan');
      assert.equal((await check(provider, 403, { code })).disposition, 'provider-rejection');
    }
    assert.equal((await check('other', 429, { code: codes[0] })).disposition, 'capacity');
    assert.equal((await check(provider, 429, { code: retryable })).disposition, 'capacity');
  }
  const quota = await run('openai', 429, '', { nativeResponse: { status: 429, complete: true, text: '{"error":{"type":"insufficient_quota"}}' } });
  assert.equal(quota.disposition, 'provider-unavailable');
});

test('a short Anthropic rate limit still gets capacity retries', async () => {
  for (const message of ['Too many requests', 'You have reached your API usage limits: requests per minute']) {
    const result = await run('anthropic', 429, message);
    assert.deepEqual([result.disposition, result.attempts.length], ['capacity', 4]);
  }
});

test('a 403 balance warning carries an account reason in the report, unlike an ordinary refusal', async () => {
  const balance = await run('fixture', 403, 'refused', { error: { code: 'insufficient_balance' } });
  assert.equal(liveOutcome(balance).liveAccountReason, 'balance');
  assert.equal(liveOutcome(await run('fixture', 403, 'refused')).liveAccountReason, undefined);
});

test('the explicit account restriction can warn through a redacted 403 without excusing a bad credential or dispatch', async () => {
  const error = { subkind: 'PermissionDenied', isCredentialFault: true };
  const restricted = await run('agnes-ng', 403, restriction, { error });
  assert.equal(restricted.disposition, 'provider-unavailable');
  assert.equal(liveOutcome(restricted).liveAccountReason, 'restriction');
  assert.equal(liveOutcome(restricted).liveReason, 'provider-unavailable: 403 Agnes reported a temporary account restriction');
  assert.equal((await run('agnes-ng', 403, 'Invalid API key', { error })).disposition, 'provider-rejection');
  assert.equal((await run('agnes-ng', 403, restriction, { error: { kind: 'Network' } })).disposition, 'provider-rejection');
  assert.equal((await run('agnes-ng', 403, restriction, { error, url: 'https://wrong.invalid/' })).disposition, 'qualification-failure');
});

test('only a dispatched provider payment refusal counts, even with no readable body', async () => {
  const error = { isCredentialFault: true };
  assert.equal((await run('sambanova', 402, credits, { error })).disposition, 'provider-unavailable');
  assert.equal((await run('sambanova', 402, 'Payment required', { error })).disposition, 'provider-unavailable');
  assert.equal((await run('other', 402, '', { nativeResponse: { complete: false } })).disposition, 'provider-unavailable');
  assert.equal((await run('other', 402, '', { local: true })).disposition, 'sdk-failure');
  assert.equal((await run('other', 402, '', { url: 'https://wrong.invalid/' })).disposition, 'qualification-failure');
});

test('an ordered cell uses only the first provider’s account refusal', async () => {
  const next = { url: 'https://next.invalid/v1/chat/completions', status: 200 };
  for (const surface of SURFACES) for (const operation of ['create', 'stream']) {
    for (const [status, message] of [[402, 'Payment required'], [429, monthly]]) {
      const result = await run('anthropic', status, message, { next, surface, operation });
      assert.deepEqual([result.disposition, result.attempts.length, result.retryNote], ['provider-unavailable', 1, undefined]);
      const later = { ...next, status, nativeResponse: capture(status, message) };
      assert.equal((await run('anthropic', 400, 'Bad request', { next: later, surface, operation })).disposition, 'provider-rejection');
    }
  }
});

test('Nebius overload receives capacity retries while ambiguous refusals remain failures', async () => {
  const overload = await run('nebius', 529, 'System is overloaded');
  assert.deepEqual([overload.disposition, overload.attempts.length], ['capacity', 4]);
  const ambiguous = await run('nebius', 529, 'Server error');
  assert.deepEqual([ambiguous.disposition, ambiguous.attempts.length], ['provider-rejection', 2]);
});
