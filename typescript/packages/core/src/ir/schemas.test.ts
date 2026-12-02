import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import * as z from 'zod';
import { createRouter } from '../router.js';
import { respond, streamResponse } from '../responses.js';
import { ProviderError } from '../errors.js';
import type { ProviderClient } from '../provider.js';
import {
  CanonicalResponseRequestSchema,
  CanonicalResponseSchema,
  CanonicalStreamEventSchema,
  CanonicalValidationError,
  ModelInvocationResultSchema,
  ModelStreamEventSchema,
  assertCanonicalResponse,
  assertCanonicalResponseRequest,
  assertCanonicalInvocationRequest,
  assertCanonicalStreamEvent,
  type CanonicalResponse,
  type ModelInvocationResult,
  type ModelStreamEvent,
  type OutputItem,
} from './index.js';

function recursiveIssueCount(issues: readonly z.ZodIssue[]): number {
  return issues.reduce((count, issue) => count + 1 + (issue.code === 'invalid_union'
    ? issue.errors.reduce((sum, branch) => sum + recursiveIssueCount(branch), 0) : 0), 0);
}

function response(output: readonly OutputItem[] = []): CanonicalResponse {
  return {
    id: 'resp_1',
    object: 'response',
    provider: 'fixture',
    model: 'fixture-model',
    createdAt: 1,
    status: 'completed',
    output,
  };
}





describe('canonical IR companion Zod schemas', () => {
  it('preserves omitted, null, false, and true structured-output strictness', () => {
    const parse = (strict: boolean | null | undefined) => CanonicalResponseRequestSchema.parse({
      model: 'm', input: 'hi', text: { format: {
        type: 'json_schema', name: 'answer', schema: { type: 'object' },
        ...(strict !== undefined ? { strict } : {}),
      } },
    }).text?.format;
    const omitted = parse(undefined);
    const nullable = parse(null);
    const disabled = parse(false);
    const enabled = parse(true);
    assert.equal(Object.prototype.hasOwnProperty.call(omitted ?? {}, 'strict'), false);
    assert.equal(nullable?.type === 'json_schema' ? nullable.strict : undefined, null);
    assert.equal(disabled?.type === 'json_schema' ? disabled.strict : undefined, false);
    assert.equal(enabled?.type === 'json_schema' ? enabled.strict : undefined, true);
  });

  it('preserves distinct function parameter omission, null, empty, type-less, and object states', () => {
    const variants = [
      { type: 'function' as const, name: 'omitted' },
      { type: 'function' as const, name: 'null', parameters: null },
      { type: 'function' as const, name: 'empty', parameters: {} },
      { type: 'function' as const, name: 'typeless', parameters: { anyOf: [{ type: 'string' }] } },
      { type: 'function' as const, name: 'object', parameters: { type: 'object', properties: {} } },
    ];
    const parsed = CanonicalResponseRequestSchema.parse({ model: 'm', input: 'hi', tools: variants });
    assert.equal(Object.prototype.hasOwnProperty.call(parsed.tools?.[0], 'parameters'), false);
    assert.equal(parsed.tools?.[1]?.type === 'function' ? parsed.tools[1].parameters : undefined, null);
    assert.deepEqual(parsed.tools?.slice(2).map((tool) => tool.type === 'function' ? tool.parameters : undefined), [
      {}, { anyOf: [{ type: 'string' }] }, { type: 'object', properties: {} },
    ]);
  });



  it('preserves omitted versus null and rejects explicit undefined at every depth', () => {
    assert.deepEqual(CanonicalResponseRequestSchema.parse({ model: 'm', input: 'hi', store: null }), { model: 'm', input: 'hi', store: null });
    assert.equal('store' in CanonicalResponseRequestSchema.parse({ model: 'm', input: 'hi' }), false);
    assert.throws(
      () => CanonicalResponseRequestSchema.parse({ model: 'm', input: 'hi', store: undefined }),
      z.ZodError,
    );
    assert.throws(
      () => CanonicalResponseRequestSchema.parse({ model: 'm', input: [{ type: 'message', role: 'user', content: 'hi', name: undefined }] }),
      z.ZodError,
    );
  });

  it('rejects unknown canonical fields and malformed nested values instead of stripping them', () => {
    assert.throws(() => CanonicalResponseRequestSchema.parse({ model: 'm', input: 'hi', futureField: true }), z.ZodError);
    assert.throws(() => CanonicalResponseRequestSchema.parse({ model: 'm', input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', source: { type: 'base64', data: 'x' } }] }] }), z.ZodError);
    assert.throws(() => CanonicalResponseSchema.parse({ ...response(), output: [{ type: 'message', id: 'msg', role: 'user', content: 'bad' }] }), z.ZodError);
    assert.throws(() => CanonicalStreamEventSchema.parse({ type: 'response.output_text.delta', sequenceNumber: 0, responseId: 'r', itemId: 'i', outputIndex: -1, contentIndex: 0, delta: 'x' }), z.ZodError);
  });

  it('checks an invalid item, tool, part or annotation against its own type only', () => {
    // A plain union parses every branch and makes about 155 issues for one invalid item.
    const count = 1_000;
    const many = <T>(make: (index: number) => T): T[] => Array.from({ length: count }, (_, index) => make(index));
    const base = { model: 'fixture-model', input: 'hello' };
    const message = (role: string, content: unknown) => ({ type: 'message', role, ...(role === 'assistant' ? { assistantMessageId: 'assistant' } : {}), content });
    for (const [name, request] of [
      ['items', { ...base, input: many(() => ({ type: 'computer_call', assistantMessageId: 'assistant', callId: 5, pendingSafetyChecks: [] })) }],
      ['unknown item types', { ...base, input: many(() => ({ type: 'fixture_unknown' })) }],
      ['unknown message roles', { ...base, input: many(() => ({ type: 'message', role: 'fixture_role', content: 'hello' })) }],
      ['tools', { ...base, tools: many((index) => ({ type: 'function', name: `lookup_${index}`, allowedCallers: [0] })) }],
      ['content parts', { ...base, input: [message('user', many(() => ({ type: 'input_text', text: 5 })))] }],
      ['output parts', { ...base, input: [message('assistant', many(() => ({ type: 'output_text', text: 5, annotations: [] })))] }],
      ['binary sources', { ...base, input: [message('user', many(() => ({ type: 'input_image', source: { type: 'fixture_unknown' } })))] }],
      ['annotations', { ...base, input: [message('assistant', [{ type: 'output_text', text: 'hello',
        annotations: many(() => ({ type: 'url_citation', url: 5, title: 'fixture', startIndex: 0, endIndex: 1 })) }])] }],
    ] as const) {
      const parsed = CanonicalResponseRequestSchema.safeParse(request);
      assert.equal(parsed.success, false, name);
      if (parsed.success) continue;
      const issues = recursiveIssueCount(parsed.error.issues);
      assert.ok(issues >= count && issues <= 2 * count, `${name}: ${issues} issues for ${count} invalid elements`);
    }
    const unknown = CanonicalResponseRequestSchema.safeParse({ ...base, input: [{ type: 'fixture_unknown' }] });
    const leaves = (issues: readonly z.core.$ZodIssue[], path: readonly PropertyKey[]): string[] => issues.flatMap((issue) =>
      issue.code === 'invalid_union' && issue.errors.length > 0
        ? issue.errors.flatMap((branch) => leaves(branch, [...path, ...issue.path]))
        : [`${issue.code} ${[...path, ...issue.path].join('.')}`]);
    // A union with no branch errors is the discriminator miss.
    assert.ok(!unknown.success && leaves(unknown.error.issues, []).includes('invalid_union input.0.type'));
  });



  it('allows replay state only on its carrier-specific item or content leaf', () => {
    const anthropic = [{ type: 'anthropic.thinking', signature: 'sig' }] as const;
    const google = [{ type: 'google.thought_signature', signature: 'c2ln', encoding: 'base64' }] as const;
    assert.doesNotThrow(() => CanonicalResponseSchema.parse({
      ...response([{
        type: 'reasoning', id: 'rs_1', assistantMessageId: 'am_1', content: [{ type: 'reasoning_text', text: 'why', providerState: google }], summary: [], providerState: anthropic,
      }]),
    }));

    const xaiReasoning = (encryptedContent: string) => ({
      ...response([{
        type: 'reasoning', id: 'rs_xai', assistantMessageId: 'am_1', content: [], summary: [],
        providerState: [{ type: 'xai.reasoning', encryptedContent }],
      }]),
    });
    assert.doesNotThrow(() => CanonicalResponseSchema.parse(xaiReasoning('xai-blob')));
    assert.throws(() => CanonicalResponseSchema.parse(xaiReasoning('')), z.ZodError);
    assert.throws(() => CanonicalResponseRequestSchema.parse({
      model: 'm', input: [{ type: 'function_call', assistantMessageId: 'am_1', callId: 'call_1', callIdSource: 'provider', name: 'f', arguments: '{}', providerState: [{ type: 'xai.reasoning', encryptedContent: 'xai-blob' }] }],
    }), z.ZodError);

    const invalidCarrierStates = [
      [],
      [
        { type: 'anthropic.thinking', signature: 'sig-a' },
        { type: 'anthropic.thinking', signature: 'sig-b' },
      ],
      [
        { type: 'anthropic.thinking', signature: 'sig' },
        { type: 'anthropic.redacted_thinking', data: 'opaque' },
      ],
    ];
    for (const providerState of invalidCarrierStates) {
      assert.throws(() => CanonicalResponseSchema.parse({
        ...response(),
        output: [{
          type: 'reasoning', id: 'rs_invalid', assistantMessageId: 'am_1',
          content: [{ type: 'reasoning_text', text: 'why' }], summary: [], providerState,
        }],
      }), z.ZodError);
    }

    const misplaced = [
      { model: 'm', input: 'hi', providerState: anthropic },
      { model: 'm', input: 'hi', reasoning: { effort: 'high', providerState: anthropic } },
      { model: 'm', input: 'hi', tools: [{ type: 'function', name: 'f', parameters: null, providerState: anthropic }] },
      { model: 'm', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello', providerState: anthropic }] }] },
      { model: 'm', input: [{ type: 'item_reference', id: 'item_1', status: 'searching' }] },
      { model: 'm', input: [{ type: 'item_reference', id: 'item_1', providerState: anthropic }] },
      { model: 'm', input: [{ type: 'function_call', assistantMessageId: 'am_1', callId: 'call_1', callIdSource: 'provider', name: 'f', arguments: '{}', providerState: anthropic }] },
    ];
    for (const value of misplaced) assert.throws(() => CanonicalResponseRequestSchema.parse(value), z.ZodError);
    assert.throws(() => CanonicalResponseSchema.parse({ ...response(), providerState: anthropic }), z.ZodError);
    assert.throws(() => CanonicalResponseSchema.parse({
      ...response(), usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, providerState: anthropic },
    }), z.ZodError);
    assert.throws(() => ModelInvocationResultSchema.parse({
      providerState: anthropic, responses: [response()], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
    }), z.ZodError);
    assert.throws(() => ModelStreamEventSchema.parse({
      providerState: anthropic, responseIndex: 0, inputIndex: 0, candidateIndex: 0,
      event: { type: 'response.completed', sequenceNumber: 0, responseId: 'resp_1', response: response() },
    }), z.ZodError);
  });


  it('preserves Anthropic reasoning display omission and null while rejecting invalid values', () => {
    assert.equal('display' in (CanonicalResponseRequestSchema.parse({ model: 'm', input: 'hi', reasoning: {} }).reasoning ?? {}), false);
    assert.equal(CanonicalResponseRequestSchema.parse({ model: 'm', input: 'hi', reasoning: { display: null } }).reasoning?.display, null);
    assert.equal(CanonicalResponseRequestSchema.parse({ model: 'm', input: 'hi', reasoning: { display: 'summarized' } }).reasoning?.display, 'summarized');
    assert.equal(CanonicalResponseRequestSchema.parse({ model: 'm', input: 'hi', reasoning: { display: 'omitted' } }).reasoning?.display, 'omitted');
    for (const display of ['summary', 1, ['summarized'], {}]) {
      assert.throws(() => CanonicalResponseRequestSchema.parse({ model: 'm', input: 'hi', reasoning: { display } }), z.ZodError);
    }
  });

  it('preserves absent, false, and true thought-summary controls distinctly', () => {
    const parse = (includeThoughts: boolean | undefined) => CanonicalResponseRequestSchema.parse({
      model: 'm', input: 'hi', reasoning: includeThoughts === undefined ? {} : { includeThoughts },
    }).reasoning;
    assert.equal('includeThoughts' in (parse(undefined) ?? {}), false);
    assert.equal(parse(false)?.includeThoughts, false);
    assert.equal(parse(true)?.includeThoughts, true);
  });

  it('applies explicit semantic refinements after structural parsing', () => {
    assert.throws(() => assertCanonicalResponseRequest({ model: 'm', input: 'hi', previousResponseId: 'r', conversation: 'c' }), CanonicalValidationError);
    assert.throws(() => assertCanonicalResponseRequest({ model: 'm', input: 'hi', candidateCount: 0 }), CanonicalValidationError);
    assert.throws(() => assertCanonicalResponseRequest({ model: 'm', input: 'hi', logprobs: { enabled: false, topLogprobs: 1 } }), CanonicalValidationError);
    assert.throws(() => assertCanonicalResponseRequest({ model: 'm', input: 'hi', audio: { format: 'wav', voice: 'v' } }), CanonicalValidationError);
    assert.throws(() => assertCanonicalResponseRequest({ model: 'm', input: 'hi', toolChoice: { type: 'function', name: 'missing' } }), CanonicalValidationError);
    assert.throws(() => assertCanonicalResponseRequest({ model: 'm', input: 'hi', tools: [{ type: 'function', name: 'f', parameters: null }], toolChoice: { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'function', name: 'missing' }] } }), CanonicalValidationError);
    assert.throws(() => assertCanonicalInvocationRequest({ request: { model: 'm', input: 'hi', bestOf: 2 }, ingress: { dialect: 'openai.chat_completions', clientProfile: 'generic', endpoint: '/v1/chat/completions', transport: 'json' } }), CanonicalValidationError);
    assert.doesNotThrow(() => assertCanonicalInvocationRequest({ request: { model: 'm', input: 'hi', bestOf: 2 }, ingress: { dialect: 'openai.completions', clientProfile: 'generic', endpoint: '/v1/completions', transport: 'json' } }));
    assert.throws(() => assertCanonicalResponse({ ...response(), output: [
      { type: 'message', id: 'same', role: 'assistant', content: 'a' },
      { type: 'reasoning', id: 'same', content: [], summary: [] },
    ] }), CanonicalValidationError);
    assert.throws(() => assertCanonicalStreamEvent({ type: 'response.completed', sequenceNumber: 0, responseId: 'wrong', response: response() }), CanonicalValidationError);
    assert.throws(() => assertCanonicalStreamEvent({ type: 'response.function_call_arguments.done', sequenceNumber: 0, responseId: 'r', itemId: 'call_1', outputIndex: 0, value: '{}' }), /name/);
    assert.doesNotThrow(() => assertCanonicalStreamEvent({ type: 'response.function_call_arguments.done', sequenceNumber: 0, responseId: 'r', itemId: 'call_1', outputIndex: 0, name: 'lookup', value: '{}' }));
    assert.throws(() => assertCanonicalStreamEvent({ type: 'response.custom_tool_call_input.done', sequenceNumber: 0, responseId: 'r', itemId: 'call_1', outputIndex: 0, name: 'lookup', value: '{}' }), /name/);
    assert.throws(() => assertCanonicalStreamEvent({ type: 'response.output_text.delta', sequenceNumber: 0, responseId: 'r', itemId: 'msg_1', outputIndex: 0, contentIndex: 0 }), /delta/);
    assert.throws(() => assertCanonicalStreamEvent({ type: 'response.audio.transcript.delta', sequenceNumber: 0, responseId: 'r', itemId: 'msg_1', outputIndex: 0, contentIndex: 0 }), /delta/);
    assert.throws(() => assertCanonicalStreamEvent({ type: 'response.reasoning_text.done', sequenceNumber: 0, responseId: 'r', itemId: 'rs_1', outputIndex: 0, contentIndex: 0 }), /text/);
    assert.throws(() => assertCanonicalStreamEvent({ type: 'response.refusal.done', sequenceNumber: 0, responseId: 'r', itemId: 'msg_1', outputIndex: 0, contentIndex: 0 }), /refusal/);
    assert.throws(() => assertCanonicalStreamEvent({ type: 'response.mcp_call_arguments.done', sequenceNumber: 0, responseId: 'r', itemId: 'mcp_1', outputIndex: 0 }), /value/);
    assert.doesNotThrow(() => assertCanonicalStreamEvent({ type: 'response.audio.done', sequenceNumber: 0, responseId: 'r', itemId: 'msg_1', outputIndex: 0, contentIndex: 0 }));
  });


  it('validates provider results and events before exposing them through canonical execution', async () => {
    const provider: ProviderClient = {
      name: 'invalid-provider',
      capabilities: new Set(),
      async chat() { throw new Error('legacy chat is unused'); },
      async invoke() {
        return {
          responses: [{ ...response(), output: [{ type: 'message', id: 'msg', role: 'assistant', content: [{ type: 'output_text', text: 'x' }] }] }],
          coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
        } as unknown as ModelInvocationResult;
      },
      async *streamEvents() {
        yield {
          responseIndex: 0,
          inputIndex: 0,
          candidateIndex: 0,
          event: { type: 'response.output_text.delta', sequenceNumber: 0, responseId: 'r', itemId: 'i', outputIndex: -1, contentIndex: 0, delta: 'x' },
        } as ModelStreamEvent;
      },
    };
    const router = createRouter({ routes: [{ provider, model: 'm' }], retries: { maxAttempts: 1 } });
    await assert.rejects(respond(router, { model: 'm', input: 'hi' }));
    const iterator = streamResponse(router, { model: 'm', input: 'hi' })[Symbol.asyncIterator]();
    await assert.rejects(iterator.next());
  });

  it('maps terminal canonical stream error codes to providerCode', async () => {
    const provider: ProviderClient = {
      name: 'error-provider',
      capabilities: new Set(),
      async chat() { throw new Error('legacy chat is unused'); },
      async *streamEvents() {
        yield {
          responseIndex: 0,
          inputIndex: 0,
          candidateIndex: 0,
          event: {
            type: 'error',
            sequenceNumber: 0,
            responseId: 'r',
            error: { code: 'server_error', message: 'provider failed' },
          },
        };
      },
    };
    const router = createRouter({ routes: [{ provider, model: 'm' }], retries: { maxAttempts: 1 } });
    await assert.rejects(
      async () => {
        for await (const _event of streamResponse(router, { model: 'm', input: 'hi' })) void _event;
      },
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.data.providerCode, 'server_error');
        assert.equal(error.data.providerType, undefined);
        return true;
      },
    );
  });
});

describe('tool_search_output assistant membership', () => {
  const call = { type: 'tool_search_call', id: 'item_ts', assistantMessageId: 'am_1', callId: null, execution: 'server', arguments: { paths: ['orders'] } } as const;
  const functionCall = { type: 'function_call', id: 'item_fc', assistantMessageId: 'am_1', callId: 'call_order', callIdSource: 'provider', name: 'get_order_status', arguments: '{}' } as const;


  it('refuses assistant membership on a client-executed search output', () => {
    const output = { type: 'tool_search_output', id: 'item_tso', assistantMessageId: 'am_1', callId: 'call_ts', execution: 'client', tools: [] } as const;
    assert.throws(
      () => assertCanonicalResponse(response([{ ...call, callId: 'call_ts', execution: 'client' }, output])),
      /output\[1\]\.assistantMessageId: only a provider-executed tool search output belongs to an assistant message/,
    );
  });
});
