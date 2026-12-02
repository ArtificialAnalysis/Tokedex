import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { ZodIssue } from 'zod';
import {
  CanonicalInputSchema,
  CanonicalResponseRequestSchema,
  CanonicalResponseSchema,
  JsonValueSchema,
  REQUEST_CONTROL_MAX_ITEMS,
  REQUEST_LIST_TOTAL_MAX_ITEMS,
  REQUEST_MAX_DEPTH,
  REQUEST_TOKEN_IDS_MAX_LENGTH,
  RequestBoundsError,
  assertCanonicalRequestBounds,
  assertCanonicalResponseRequest,
  assertJsonStructureBounds,
} from './index.js';

const base = { model: 'fixture-model', input: 'hello' };
const message = { type: 'message', role: 'user', content: 'hello' };
const tool = { type: 'function', name: 'lookup' };

// `limit` is what fits at the position: other lists in the request count
// toward the same total.
const cases: readonly {
  name: string;
  limit: number;
  reason: 'items' | 'total';
  sample: unknown;
  path: (string | number)[];
  request: (values: unknown[]) => unknown;
}[] = [
  { name: 'input', limit: REQUEST_LIST_TOTAL_MAX_ITEMS, reason: 'total', sample: message, path: ['input'], request: (input) => ({ ...base, input }) },
  { name: 'instructions', limit: REQUEST_LIST_TOTAL_MAX_ITEMS, reason: 'total', sample: message, path: ['instructions'], request: (instructions) => ({ ...base, instructions }) },
  { name: 'content parts', limit: REQUEST_LIST_TOTAL_MAX_ITEMS - 1, reason: 'total', sample: { type: 'input_text', text: 'hello' }, path: ['input', 0, 'content'], request: (content) => ({ ...base, input: [{ ...message, content }] }) },
  { name: 'replayed logprobs', limit: REQUEST_LIST_TOTAL_MAX_ITEMS - 2, reason: 'total', sample: { token: 'x', logprob: -0.1 }, path: ['input', 0, 'content', 0, 'logprobs'], request: (logprobs) => ({ ...base, input: [{ type: 'message', role: 'assistant', assistantMessageId: 'assistant', content: [{ type: 'output_text', text: 'hello', annotations: [], logprobs }] }] }) },
  { name: 'tool outputs', limit: REQUEST_LIST_TOTAL_MAX_ITEMS - 1, reason: 'total', sample: { type: 'input_text', text: 'hello' }, path: ['input', 0, 'output'], request: (output) => ({ ...base, input: [{ type: 'function_call_output', callId: 'call', output }] }) },
  { name: 'tools', limit: REQUEST_LIST_TOTAL_MAX_ITEMS, reason: 'total', sample: tool, path: ['tools'], request: (tools) => ({ ...base, tools }) },
  { name: 'allowed tools', limit: REQUEST_LIST_TOTAL_MAX_ITEMS - 1, reason: 'total', sample: { type: 'function', name: 'lookup' }, path: ['toolChoice', 'tools'], request: (tools) => ({ ...base, tools: [tool], toolChoice: { type: 'allowed_tools', mode: 'auto', tools } }) },
  { name: 'batches', limit: REQUEST_LIST_TOTAL_MAX_ITEMS, reason: 'total', sample: 'hello', path: ['input', 'prompts'], request: (prompts) => ({ ...base, input: { type: 'prompt_batch', prompts } }) },
  { name: 'include', limit: REQUEST_CONTROL_MAX_ITEMS, reason: 'items', sample: 'fixture', path: ['include'], request: (include) => ({ ...base, include }) },
  { name: 'stop', limit: REQUEST_CONTROL_MAX_ITEMS, reason: 'items', sample: 'stop', path: ['stop'], request: (stop) => ({ ...base, stop }) },
  { name: 'modalities', limit: REQUEST_CONTROL_MAX_ITEMS, reason: 'items', sample: 'text', path: ['modalities'], request: (modalities) => ({ ...base, modalities }) },
  { name: 'context management', limit: REQUEST_CONTROL_MAX_ITEMS, reason: 'items', sample: {}, path: ['contextManagement'], request: (contextManagement) => ({ ...base, contextManagement }) },
  { name: 'Anthropic betas', limit: REQUEST_CONTROL_MAX_ITEMS, reason: 'items', sample: 'fixture', path: ['providerOptions', 'anthropic', 'betas'], request: (betas) => ({ ...base, providerOptions: { anthropic: { betas } } }) },
  { name: 'Google safety settings', limit: REQUEST_CONTROL_MAX_ITEMS, reason: 'items', sample: {}, path: ['providerOptions', 'google', 'safetySettings'], request: (safetySettings) => ({ ...base, providerOptions: { google: { safetySettings } } }) },
];

function recursiveIssueCount(issues: readonly ZodIssue[]): number {
  return issues.reduce((count, issue) => count + 1 + (issue.code === 'invalid_union'
    ? issue.errors.reduce((sum, branch) => sum + recursiveIssueCount(branch), 0) : 0), 0);
}

function trapped(length: number): unknown[] {
  const values = Array<unknown>(length).fill(null);
  Object.defineProperty(values, 0, { get() { throw new Error('array element was read'); } });
  return values;
}

function nested(depth: number, leaf: unknown = null): unknown {
  let value = leaf;
  for (let level = 0; level < depth; level++) value = [value];
  return value;
}

function assertOneIssueAt(request: unknown, path: readonly (string | number)[]): void {
  const parsed = CanonicalResponseRequestSchema.safeParse(request);
  assert.equal(parsed.success, false);
  if (parsed.success) return;
  assert.equal(recursiveIssueCount(parsed.error.issues), 1);
  assert.deepEqual(parsed.error.issues[0]?.path, path);
}

const tokens = (length: number, id: unknown = 1) => ({ type: 'token_ids', tokenIds: Array<unknown>(length).fill(id) });
const tokenPositions: readonly { request: (tokenInput: unknown) => unknown; path: (string | number)[]; text: string }[] = [
  { request: (tokenInput) => ({ ...base, input: tokenInput }), path: ['input', 'tokenIds'], text: '$.input.tokenIds' },
  { request: (tokenInput) => ({ ...base, input: { type: 'prompt_batch', prompts: ['hello', tokenInput] } }), path: ['input', 'prompts', 1, 'tokenIds'], text: '$.input.prompts[1].tokenIds' },
];

describe('canonical request bounds', () => {
  for (const testCase of cases) {
    it(`admits ${testCase.name} at its limit and refuses one more without reading an element`, () => {
      assert.doesNotThrow(() => assertCanonicalRequestBounds(testCase.request(Array<unknown>(testCase.limit).fill(testCase.sample))));
      const request = testCase.request(trapped(testCase.limit + 1));
      const parsed = CanonicalResponseRequestSchema.safeParse(request);
      assert.equal(parsed.success, false);
      if (parsed.success) return;
      assert.equal(recursiveIssueCount(parsed.error.issues), 1);
      assert.deepEqual(parsed.error.issues[0]?.path, testCase.path);
      const maximum = testCase.reason === 'total' ? REQUEST_LIST_TOTAL_MAX_ITEMS : testCase.limit;
      assert.throws(() => assertCanonicalResponseRequest(request), (error: unknown) =>
        error instanceof RequestBoundsError && error.reason === testCase.reason && error.maximum === maximum);
    });
  }


  it('names the field, and that restored history counts, in the refusal', () => {
    assert.throws(() => assertCanonicalResponseRequest({ ...base, input: trapped(REQUEST_LIST_TOTAL_MAX_ITEMS + 1) }), {
      message: `$.input: brings the request past ${REQUEST_LIST_TOTAL_MAX_ITEMS} list items in all, including any conversation history restored for this request`,
    });
    assert.throws(() => assertCanonicalResponseRequest({ ...base, include: trapped(REQUEST_CONTROL_MAX_ITEMS + 1) }), {
      message: `$.include: has more than ${REQUEST_CONTROL_MAX_ITEMS} items`,
    });
  });

  it('collects one issue for JSON invalid control arrays of any size', () => {
    for (const length of [REQUEST_CONTROL_MAX_ITEMS + 1, REQUEST_CONTROL_MAX_ITEMS * 64]) {
      const request: unknown = JSON.parse(JSON.stringify({ ...base, include: Array<number>(length).fill(0) }));
      const result = CanonicalResponseRequestSchema.safeParse(request);
      assert.equal(result.success, false);
      if (!result.success) assert.equal(recursiveIssueCount(result.error.issues), 1);
    }
  });


  it('keeps token ids out of the list total, under their own limit, including inside batches', () => {
    for (const position of tokenPositions) {
      assert.doesNotThrow(() => assertCanonicalResponseRequest(position.request(tokens(REQUEST_TOKEN_IDS_MAX_LENGTH))));
      const over = position.request({ type: 'token_ids', tokenIds: trapped(REQUEST_TOKEN_IDS_MAX_LENGTH + 1) });
      assertOneIssueAt(over, position.path);
      assert.throws(() => assertCanonicalResponseRequest(over), (error: unknown) => error instanceof RequestBoundsError && error.reason === 'items');
    }
  });

  it('refuses the first invalid token id with one issue, not one per id', () => {
    for (const position of tokenPositions) assert.doesNotThrow(() => assertCanonicalResponseRequest(position.request(tokens(2, Number.MAX_SAFE_INTEGER))));
    for (const position of tokenPositions) for (const id of [-1, 1.5, '1', null, 2 ** 53, 1e300]) {
      const invalid = position.request(tokens(REQUEST_TOKEN_IDS_MAX_LENGTH, id));
      assertOneIssueAt(invalid, [...position.path, 0]);
      assert.throws(() => assertCanonicalResponseRequest(invalid), { message: `${position.text}[0]: token id must be a non-negative safe integer` });
    }
  });


  it('counts history items and their content parts in one total', () => {
    const parts = 4;
    const items = REQUEST_LIST_TOTAL_MAX_ITEMS / (parts + 1);
    const history = (extra: number) => Array.from({ length: items }, (_, index) => ({
      ...message, content: Array<unknown>(parts + (index === items - 1 ? extra : 0)).fill({ type: 'input_text', text: 'hello' }),
    }));
    assert.doesNotThrow(() => assertCanonicalResponseRequest({ ...base, input: history(0) }));
    assert.throws(() => assertCanonicalRequestBounds({ ...base, input: history(1) }), (error: unknown) =>
      error instanceof RequestBoundsError && error.reason === 'total' && error.path === `$.input[${items - 1}].content`);
  });


  it('refuses nesting deeper than the limit without reading below it', () => {
    assert.doesNotThrow(() => assertJsonStructureBounds(nested(REQUEST_MAX_DEPTH - 1)));
    const trap = { get below(): never { throw new Error('nesting was read past the limit'); } };
    assert.throws(() => assertJsonStructureBounds(nested(REQUEST_MAX_DEPTH, trap)), (error: unknown) =>
      error instanceof RequestBoundsError && error.reason === 'depth' && error.path === '$[0][0][0][0][0][0][0][0]…');
    assert.doesNotThrow(() => assertCanonicalResponseRequest({ ...base, extensions: { fixture: { v: nested(REQUEST_MAX_DEPTH - 3) } } }));
    assert.throws(() => assertCanonicalResponseRequest({ ...base, extensions: { fixture: { v: nested(REQUEST_MAX_DEPTH - 2) } } }), {
      message: `$.extensions.fixture.v[0][0][0][0][0]…: nesting is deeper than ${REQUEST_MAX_DEPTH} levels`,
    });
  });

  it('refuses non-finite numbers anywhere, including opaque JSON', () => {
    assert.throws(() => assertJsonStructureBounds(Number.POSITIVE_INFINITY), { message: '$: number must be finite' });
    for (const [request, path] of [
      [{ ...base, temperature: Number.NaN }, '$.temperature'],
      [{ ...base, tools: [{ ...tool, parameters: { x: [[1, Number.POSITIVE_INFINITY]] } }] }, '$.tools[0].parameters.x[0][1]'],
      [{ ...base, extensions: { ['k'.repeat(10_000)]: { v: [Number.NaN] } } }, `$.extensions["${'k'.repeat(40)}…"].v[0]`],
      [JSON.parse('{"model":"m","input":"x","extensions":{"f":{"v":[1e400]}}}'), '$.extensions.f.v[0]'],
    ] as const) {
      assert.throws(() => assertCanonicalRequestBounds(request), (error: unknown) =>
        error instanceof RequestBoundsError && error.reason === 'number' && error.path === path);
    }
  });



  it('skips a cycle without skipping an oversized sibling', () => {
    const cycle: Record<string, unknown> = {};
    cycle['self'] = cycle;
    assert.doesNotThrow(() => assertCanonicalRequestBounds({ ...base, tools: [{ ...tool, nested: cycle }] }));
    assert.throws(() => assertCanonicalRequestBounds({ ...base, tools: [{ ...tool, nested: cycle }, { ...tool, list: trapped(REQUEST_LIST_TOTAL_MAX_ITEMS + 1) }] }), {
      message: `$.tools[1].list: brings the request past ${REQUEST_LIST_TOTAL_MAX_ITEMS} list items in all, including any conversation history restored for this request`,
    });
  });


  it('leaves provider output and accumulated history schemas unbounded', () => {
    const logprobs = Array<{ token: string; logprob: number }>(5_000).fill({ token: 'x', logprob: -0.1 });
    const response = { id: 'response', object: 'response', provider: 'fixture', model: 'fixture-model', createdAt: 1, status: 'completed' };
    assert.equal(CanonicalResponseSchema.safeParse({ ...response,
      output: [{ type: 'message', id: 'message', assistantMessageId: 'assistant', role: 'assistant',
        content: [{ type: 'output_text', text: 'hello', annotations: [], logprobs }] }],
    }).success, true);
    assert.equal(JsonValueSchema.safeParse({ outer: [{ inner: [Array<null>(5_000).fill(null)] }] }).success, true);
    for (const control of [
      { include: Array<string>(5_000).fill('fixture'), stop: Array<string>(5_000).fill('stop'), modalities: Array<string>(5_000).fill('text') },
      { providerOptions: { google: { safetySettings: Array<unknown>(5_000).fill({}) } } },
    ]) assert.equal(CanonicalResponseSchema.safeParse({ ...response, output: [], ...control }).success, true);
    const output = Array.from({ length: REQUEST_CONTROL_MAX_ITEMS + 1 }, (_, index) => ({
      type: 'message', id: `message_${index}`, assistantMessageId: 'assistant', role: 'assistant', content: 'hello',
    }));
    assert.equal(CanonicalResponseSchema.safeParse({ ...response, output }).success, true);
    assert.equal(CanonicalInputSchema.safeParse(Array<unknown>(REQUEST_LIST_TOTAL_MAX_ITEMS + 1).fill(message)).success, true);
  });
});
