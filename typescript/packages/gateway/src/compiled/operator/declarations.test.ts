import assert from 'node:assert/strict';
import { test } from 'vitest';

import { admitOperatorAddresses, inspectOperatorDeclarations, narrowOperatorDeclarations, OperatorDeclarationError, type OperatorDeclarationContext, type OperatorModelProblem } from './declarations.js';

const CONTEXT: OperatorDeclarationContext = {
  policy: { allowPrivateNetworkOrigins: true },
  reservedCredentialNames: new Set(['OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_AI_API_KEY']),
  custody: true,
};

const valid = (overrides: Record<string, unknown> = {}) => ({
  publicModelId: 'my-qwen', baseUrl: 'http://vllm:8000', upstreamModelId: 'Qwen/Qwen2.5-7B-Instruct', protocol: 'openai.chat-completions', ...overrides,
});

function problems(input: unknown, context = CONTEXT): readonly OperatorModelProblem[] {
  try {
    narrowOperatorDeclarations(input, context);
  } catch (error) {
    if (error instanceof OperatorDeclarationError) return error.problems;
    throw error;
  }
  return [];
}


test('endpoint rates are explicit flat decimals and an absent price is never free', () => {
  const declarations = narrowOperatorDeclarations([
    valid({ publicModelId: 'pending-unpriced' }),
    valid({ publicModelId: 'explicit-free', price: { free: true } }),
    valid({ publicModelId: 'paid-flat', price: { input: '2', output: '9' } }),
    // Flat prompt-cache rates beside input and output, each only where given.
    valid({ publicModelId: 'paid-cached', price: { input: '3', output: '15', cachedInput: '0.3', cacheWrite: '3.75', cacheWriteLong: '6' } }),
  ], CONTEXT).map((model) => model.declaration);
  assert.equal(declarations[0]!.price, undefined);
  assert.deepEqual(declarations[1]!.price, { free: true });
  assert.deepEqual(declarations[2]!.price, { input: '2', output: '9' });
  assert.deepEqual(declarations[3]!.price, { input: '3', output: '15', cachedInput: '0.3', cacheWrite: '3.75', cacheWriteLong: '6' });
  for (const price of [null, {}, { free: false }, { free: true, input: '0' }, { input: '0', output: '0' }, { input: '-1', output: '9' },
    { input: 2, output: '9' }, { input: '2' }, { input: '2', output: '9', tiers: [] }, { input: '2', output: '9', reasoningOutput: '1' },
    { input: '2', output: '9', cachedInput: 1 }, { input: '2', output: '9', cacheWrite: '-1' }, { free: true, cachedInput: '1' }]) {
    assert.equal(problems([valid({ price })])[0]?.code, 'invalid_declaration', JSON.stringify(price));
  }
});



test('any static problem refuses the whole list, naming every problem', () => {
  const found = problems([
    valid({ publicModelId: 'ok-one' }),
    valid({ publicModelId: 'inline-key', apiKey: 'sk-inline' }),
    valid({ publicModelId: 'inline-credential', credential: { value: 'sk-inline' } }),
    valid({ publicModelId: 'two-sources', credential: { custody: 'AA_OPERATOR_KEY_A', environment: 'AA_OPERATOR_KEY_A' } }),
    valid({ publicModelId: 'aws', credential: { environment: 'AWS_SECRET_ACCESS_KEY' } }),
    valid({ publicModelId: 'stored', credential: { custody: 'SOME_OTHER_STORED_KEY' } }),
    valid({ publicModelId: 'reviewed-key', credential: { custody: 'OPENAI_API_KEY' } }),
    valid({ publicModelId: 'metadata', baseUrl: 'http://169.254.169.254' }),
    valid({ publicModelId: 'aa/private' }),
    valid({ publicModelId: 'AA/Private' }),
    valid({ publicModelId: 'dup' }),
    valid({ publicModelId: 'DUP' }),
    'not an object',
    valid({ publicModelId: '' }),
    valid({ upstreamModelId: 7, publicModelId: 'bad-upstream' }),
  ]);
  const expected: readonly (readonly [number, OperatorModelProblem['code'], RegExp])[] = [
    [1, 'invalid_declaration', /unknown fields are not accepted/u],
    [2, 'invalid_declaration', /inline keys are not accepted/u],
    [3, 'invalid_declaration', /^credential must name exactly one of custody, environment, provider or pool; inline keys are not accepted$/u],
    [4, 'credential_not_allowed', /must start with AA_OPERATOR_KEY_/u],
    [5, 'credential_not_allowed', /must start with AA_OPERATOR_KEY_/u],
    [6, 'credential_not_allowed', /belongs to reviewed serving/u],
    [7, 'origin_not_allowed', /blocked/u],
    [8, 'reserved_public_model_id', /reserved for managed models/u],
    [9, 'reserved_public_model_id', /reserved for managed models/u],
    [10, 'duplicate_public_model_id', /declared more than once/u],
    [11, 'duplicate_public_model_id', /declared more than once/u],
    [12, 'invalid_declaration', /must be an object/u],
    [13, 'invalid_declaration', /publicModelId must not be empty/u],
    [14, 'invalid_declaration', /upstreamModelId must be 1 to 512 visible ASCII characters/u],
  ];
  assert.deepEqual(found.map((problem) => problem.index), expected.map(([index]) => index));
  for (const [index, code, reason] of expected) {
    const problem = found.find((entry) => entry.index === index);
    assert.equal(problem?.code, code, `entry ${index}`);
    assert.match(problem?.message ?? '', reason, `entry ${index}`);
  }
  for (const problem of found) assert.doesNotMatch(problem.message, /sk-inline|169\.254|vllm:8000/u, 'no problem echoes a URL or a key');
});

test('extra headers and a session header are named in lower case, and refused where they could carry a key or displace the gateway\'s own', () => {
  const [declared] = narrowOperatorDeclarations([valid({ headers: { 'User-Agent': 'example-gateway/1.0', 'X-Team': 'research' }, sessionHeader: 'X-Upstream-Session' })], CONTEXT);
  assert.deepEqual(declared!.declaration.headers, { 'user-agent': 'example-gateway/1.0', 'x-team': 'research' });
  assert.equal(declared!.declaration.sessionHeader, 'x-upstream-session');
  assert.equal(narrowOperatorDeclarations([valid({ headers: {} })], CONTEXT)[0]!.declaration.headers, undefined);
  const refused: readonly (readonly [Record<string, unknown>, RegExp])[] = [
    [{ headers: ['x-team'] }, /headers must be an object/u],
    [{ headers: { 'x team': 'a' } }, /must be a header name/u],
    [{ headers: { '': 'a' } }, /must be a header name/u],
    ...['Authorization', 'x-api-key', 'Host', 'content-type', 'connection', 'anthropic-beta', 'x-tokedex-hops', 'x-forwarded-for'].flatMap((name) => [
      [{ headers: { [name]: 'a' } }, /the gateway sets itself/u] as const, [{ sessionHeader: name }, /the gateway sets itself/u] as const,
    ]),
    ...['x-access-token', 'cf-access-client-secret', 'x-goog-api-key', 'x-apikey'].map((name) => [{ headers: { [name]: 'sk-inline' } }, /cannot hold a credential/u] as const),
    [{ headers: { 'x-team': 'a', 'X-Team': 'b' } }, /names a header twice/u],
    ...['', ' padded', 'line\r\nx-injected: 1', 'caf\u00e9', 'x'.repeat(1025), 7].map((header) => [{ headers: { 'x-team': header } }, /1 to 1024 visible ASCII characters/u] as const),
    [{ headers: Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`x-header-${index}`, 'a'])) }, /at most 16/u],
    [{ sessionHeader: 7 }, /sessionHeader must be a string/u],
    [{ sessionHeader: '' }, /sessionHeader must be a header name/u],
    [{ sessionHeader: 'x-team', headers: { 'X-Team': 'a' } }, /cannot also be one of headers/u],
  ];
  for (const [fields, reason] of refused) {
    const [problem] = problems([valid(fields)]);
    assert.equal(problem?.code, 'invalid_declaration', JSON.stringify(fields));
    assert.match(problem.message, reason, JSON.stringify(fields));
    assert.doesNotMatch(problem.message, /sk-inline/u);
  }
});

test('store-free mode refuses custody, http needs the opt-in, and a non-list is refused', () => {
  assert.match(problems([valid({ credential: { custody: 'AA_OPERATOR_KEY_VLLM' } })], { ...CONTEXT, custody: false })[0]?.message ?? '', /need the gateway store/u);
  assert.match(problems([valid()], { ...CONTEXT, policy: { allowPrivateNetworkOrigins: false } })[0]?.message ?? '', /plain http needs private-network origins/u);
  assert.deepEqual(problems({ publicModelId: 'x' }), [{ index: -1, code: 'invalid_declaration', message: 'custom models must be a list' }]);
});

test('reviewed serving wins a collision on any dialect, ignoring case, and only the colliding model is disabled', () => {
  const models = narrowOperatorDeclarations([valid({ publicModelId: 'Claude-Sonnet-5' }), valid({ publicModelId: 'my-alias' }), valid({ publicModelId: 'my-qwen' })], CONTEXT);
  const { admitted, disabled } = admitOperatorAddresses(models, ['gpt-5.6-luna', 'claude-sonnet-5', 'MY-ALIAS']);
  assert.deepEqual(admitted.map((model) => model.declaration.publicModelId), ['my-qwen']);
  assert.deepEqual(disabled.map((problem) => [problem.publicModelId, problem.code]), [
    ['Claude-Sonnet-5', 'reviewed_address_collision'],
    ['my-alias', 'reviewed_address_collision'],
  ]);
});

test('stored invalid entries and duplicate addresses are isolated without weakening strict edit admission', () => {
  const entries = [valid({ publicModelId: 'valid-a' }), valid({ publicModelId: 'bad-origin', baseUrl: 'http://169.254.169.254' }),
    valid({ publicModelId: 'valid-b' }), valid({ publicModelId: 'dup' }), valid({ publicModelId: 'DUP' }), valid({ publicModelId: 'old', protocol: undefined })];
  const result = inspectOperatorDeclarations(entries, CONTEXT);
  assert.deepEqual(result.admitted.map(({ declaration }) => declaration.publicModelId), ['valid-a', 'valid-b']);
  assert.deepEqual(result.disabled.map(({ index, code }) => [index, code]), [[1, 'origin_not_allowed'], [3, 'duplicate_public_model_id'], [4, 'duplicate_public_model_id'], [5, 'invalid_declaration']]);
  assert.throws(() => narrowOperatorDeclarations(entries, CONTEXT), OperatorDeclarationError);
});

test('native declarations require an explicit protocol and a closed conservative Messages version/output profile', () => {
  for (const override of [{ protocol: undefined }, { protocol: 'unknown' }, { protocol: 'anthropic.messages' },
    { protocol: 'anthropic.messages', messages: { apiVersion: 'latest', maxOutputTokens: 100 } },
    { protocol: 'anthropic.messages', messages: { apiVersion: '2023-06-01', maxOutputTokens: 100, thinking: true } },
    { protocol: 'openai.responses', messages: { apiVersion: '2023-06-01', maxOutputTokens: 100 } }]) {
    assert.equal(problems([valid(override)])[0]?.code, 'invalid_declaration');
  }
  for (const protocol of ['openai.chat-completions', 'openai.responses', 'anthropic.messages']) {
    assert.deepEqual(problems([valid({ protocol, ...(protocol === 'anthropic.messages' ? { messages: { apiVersion: '2023-06-01', maxOutputTokens: 127 } } : {}) })]), []);
  }
});
