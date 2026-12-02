import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  CanonicalStreamAccumulator,
  CanonicalValidationError,
  SensitiveValueError,
  assertCanonicalResponse,
  assertModelInvocationResult,
  assertModelStreamEvent,
  canonicalJson,
  canonicalStringify,
  createInvocationSecretRegistry,
  fidelityDecision,
  fidelityReport,
  outputText,
  providerEgressContext,
  reasoningText,
  sameToolArguments,
  declaredToolArgumentDefaults,
  withoutEchoedArgumentDefaults,
  type CanonicalResponse,
  type CanonicalStreamEvent,
  type JsonValue,
  type ToolArgumentDefaults,
} from './index.js';

function response(output: CanonicalResponse['output']): CanonicalResponse {
  return {
    id: 'resp_test', object: 'response', provider: 'test', model: 'model', createdAt: 1,
    status: 'completed', output,
  };
}

describe('canonical IR invariants', () => {
  it('preserves ordered, interleaved items and derives flattened readers only on demand', () => {
    const value = response([
      { type: 'reasoning', id: 'rs_1', assistantMessageId: 'am_1', content: [{ type: 'reasoning_text', text: 'first' }], summary: [] },
      { type: 'message', id: 'msg_1', assistantMessageId: 'am_1', role: 'assistant', content: [{ type: 'output_text', text: 'A', annotations: [] }] },
      { type: 'function_call', id: 'fc_1', assistantMessageId: 'am_1', callId: 'call_1', callIdSource: 'provider', name: 'lookup', arguments: '{}' },
      { type: 'reasoning', id: 'rs_2', assistantMessageId: 'am_1', content: [{ type: 'reasoning_text', text: 'second' }], summary: [] },
      { type: 'message', id: 'msg_2', assistantMessageId: 'am_1', role: 'assistant', content: [{ type: 'output_text', text: 'B', annotations: [] }] },
    ]);
    assertCanonicalResponse(value);
    assert.deepEqual(value.output.map((item) => item.type), ['reasoning', 'message', 'function_call', 'reasoning', 'message']);
    assert.equal(outputText(value), 'AB');
    assert.equal(reasoningText(value), 'firstsecond');
  });

  it('rejects invalid output roles, duplicate item IDs, and coordinate aliases', () => {
    assert.throws(() => assertCanonicalResponse(response([
      { type: 'message', id: 'msg_1', role: 'user', content: 'not output' },
    ] as unknown as CanonicalResponse['output'])), CanonicalValidationError);
    assert.throws(() => assertCanonicalResponse(response([
      { type: 'reasoning', id: 'same', assistantMessageId: 'am_1', content: [], summary: [] },
      { type: 'message', id: 'same', assistantMessageId: 'am_1', role: 'assistant', content: 'x' },
    ])), CanonicalValidationError);
    assert.throws(() => assertModelInvocationResult({
      responses: [response([]), { ...response([]), id: 'resp_2' }],
      coordinates: [
        { responseIndex: 0, inputIndex: 0, candidateIndex: 0 },
        { responseIndex: 1, inputIndex: 0, candidateIndex: 0 },
      ],
    }), CanonicalValidationError);
  });

  it('validates the coordinate-free invocation terminal envelope', () => {
    const terminal = {
      event: {
        type: 'invocation.completed', sequenceNumber: 0,
        result: {
          invocation: { id: 'invoke_1' }, responses: [], coordinates: [],
          extensions: { 'google.gemini': { promptFeedback: { blockReason: 'SAFETY' } } },
        },
      },
    };
    assert.doesNotThrow(() => assertModelStreamEvent(terminal));
    assert.throws(() => assertModelStreamEvent({ ...terminal, responseIndex: 0 }), CanonicalValidationError);
    assert.throws(() => assertModelStreamEvent({ ...terminal, event: { ...terminal.event, sequenceNumber: 1 } }), CanonicalValidationError);
    assert.throws(() => assertModelStreamEvent({ ...terminal, event: { ...terminal.event, result: { ...terminal.event.result, invocation: undefined } } }), CanonicalValidationError);
    assert.throws(() => assertModelStreamEvent({ ...terminal, event: { ...terminal.event, result: { ...terminal.event.result, extensions: {} } } }), CanonicalValidationError);
  });






  it('never lets a property named - alias an array-element default', () => {
    const element = declaredToolArgumentDefaults({
      type: 'object',
      properties: { list: { type: 'array', items: { type: 'object', properties: { a: { default: 1 } } } } },
    });
    const member = declaredToolArgumentDefaults({
      type: 'object',
      properties: { list: { type: 'object', properties: { '-': { type: 'object', properties: { a: { default: 1 } } } } } },
    });
    assert.deepEqual(element, { '/list/~2/a': 1 });
    assert.deepEqual(member, { '/list/-/a': 1 });
    const same = (echoed: string, recorded: string, defaults: ToolArgumentDefaults | undefined): boolean =>
      sameToolArguments(withoutEchoedArgumentDefaults(echoed, recorded, defaults), recorded);
    // Each schema forgives only the position it declared.
    assert.equal(same('{"list":[{"a":1}]}', '{"list":[{}]}', element), true);
    assert.equal(same('{"list":{"-":{"a":1}}}', '{"list":{"-":{}}}', element), false);
    assert.equal(same('{"list":{"-":{"a":1}}}', '{"list":{"-":{}}}', member), true);
    assert.equal(same('{"list":[{"a":1}]}', '{"list":[{}]}', member), false);
  });

  it('captures nothing from a schema whose defaults outgrow the record bounds', () => {
    const nested = (depth: number): JsonValue => {
      let schema: JsonValue = { type: 'object', properties: { leaf: { type: 'boolean', default: false } } };
      for (let level = 0; level < depth; level += 1) {
        schema = { type: 'object', properties: { nested: schema, flag: { type: 'boolean', default: false } } };
      }
      return schema;
    };
    assert.deepEqual(declaredToolArgumentDefaults(nested(2)), {
      '/flag': false, '/nested/flag': false, '/nested/nested/leaf': false,
    });
    assert.equal(declaredToolArgumentDefaults(nested(1000)), undefined);
    const wide = (count: number): JsonValue => ({
      type: 'object',
      properties: Object.fromEntries(Array.from({ length: count }, (_entry, index) => [`p${index}`, { default: false }])),
    });
    assert.equal(Object.keys(declaredToolArgumentDefaults(wide(256)) ?? {}).length, 256);
    assert.equal(declaredToolArgumentDefaults(wide(257)), undefined);
    assert.equal(
      declaredToolArgumentDefaults({ type: 'object', properties: { blob: { default: 'x'.repeat(17 * 1024) } } }),
      undefined,
    );
  });


  it('counts a __proto__ member as a member and never pollutes Object.prototype', () => {
    assert.equal(sameToolArguments('{"b":2}', '{"b":2,"__proto__":{"x":1}}'), false);
    assert.equal(
      sameToolArguments('{"__proto__":{"x":1}}', '{"__proto__":{"x":2}}'),
      false,
    );
    assert.equal(
      sameToolArguments('{"b":2,"__proto__":{"x":1}}', '{"__proto__":{"x":1},"b":2}'),
      true,
    );
    const polluted = canonicalJson(JSON.parse('{"__proto__":{"x":1}}') as unknown) as Record<string, unknown>;
    assert.deepEqual(Object.keys(polluted), ['__proto__']);
    assert.equal(Object.getPrototypeOf(polluted), Object.prototype);
    assert.equal(({} as { x?: unknown }).x, undefined);
  });

  it('keeps secret cleartext outside the canonical graph and destroys it deterministically', () => {
    const registry = createInvocationSecretRegistry(() => 'fixed');
    const reference = registry.reference('Bearer secret');
    const secondReference = registry.reference('Bearer second');
    assert.equal(registry.resolve(reference), 'Bearer secret');
    assert.equal(registry.resolve(secondReference), 'Bearer second');
    assert.notEqual(secondReference.handle, reference.handle);
    assert.throws(() => canonicalStringify({ authorization: reference }), SensitiveValueError);
    registry.dispose();
    assert.equal(registry.disposed, true);
    assert.throws(() => registry.resolve(reference), SensitiveValueError);
  });

  it('rejects another registry reference even when its public handle collides', () => {
    const first = createInvocationSecretRegistry(() => 'collision');
    const second = createInvocationSecretRegistry(() => 'collision');
    const firstReference = first.store('first synthetic secret');
    const secondReference = second.store('second synthetic secret');
    assert.equal(firstReference.handle, secondReference.handle);
    assert.equal(first.resolve(firstReference), 'first synthetic secret');
    assert.equal(second.resolve(secondReference), 'second synthetic secret');
    for (const [registry, foreign] of [[first, secondReference], [second, firstReference]] as const) {
      assert.throws(() => registry.resolve(foreign), (error: unknown) => {
        assert.ok(error instanceof SensitiveValueError);
        assert.match(error.message, /does not belong to this invocation/);
        assert.doesNotMatch(error.message, /synthetic secret/);
        return true;
      });
    }
    first.dispose();
    second.dispose();
  });

  it('binds secret resolution to one validated provider target and request registry', () => {
    const registry = createInvocationSecretRegistry(() => 'request-one');
    const reference = registry.store('Bearer secret');
    const profile = { id: 'openai:test', provider: 'openai', dialect: 'openai.responses', capabilities: {}, usage: { inputTokens: 'cache_inclusive' as const, outputTokens: 'reasoning_inclusive' as const, streaming: 'cumulative' as const } };
    const decision = fidelityDecision(profile, fidelityReport());
    const context = providerEgressContext(profile, 'https://api.example.test/v1/responses?beta=1', registry, decision);
    assert.deepEqual(context.target, { profileId: 'openai:test', origin: 'https://api.example.test', endpoint: '/v1/responses?beta=1' });
    assert.equal(context.sensitiveValues.resolve(reference), 'Bearer secret');
    assert.throws(() => providerEgressContext(profile, 'file:///tmp/provider', undefined, decision));
    assert.throws(() => providerEgressContext(profile, 'https://user:secret@api.example.test/v1/responses', undefined, decision));
    assert.throws(() => providerEgressContext(profile, 'https://api.example.test/v1/responses', undefined, {
      ...decision,
      providerProfileId: 'other:profile',
    }), /belongs to/);
    registry.dispose();
  });

  it('accumulates item-addressed text, reasoning summaries, signatures, tools, and terminal snapshots', () => {
    const accumulator = new CanonicalStreamAccumulator();
    const events: CanonicalStreamEvent[] = [
      { type: 'response.created', sequenceNumber: 0, responseId: 'resp_1', response: { ...response([]), id: 'resp_1', status: 'in_progress' } },
      { type: 'response.output_item.added', sequenceNumber: 1, responseId: 'resp_1', outputIndex: 0, item: { type: 'reasoning', id: 'rs_1', assistantMessageId: 'am_1', status: 'in_progress', content: [{ type: 'reasoning_text', text: '' }], summary: [] } },
      { type: 'response.reasoning_text.delta', sequenceNumber: 2, responseId: 'resp_1', itemId: 'rs_1', outputIndex: 0, contentIndex: 0, delta: 'why' },
      { type: 'response.reasoning_summary_part.added', sequenceNumber: 3, responseId: 'resp_1', itemId: 'rs_1', outputIndex: 0, summaryIndex: 0, part: { type: 'summary_text', text: '' } },
      { type: 'response.reasoning_summary_text.delta', sequenceNumber: 4, responseId: 'resp_1', itemId: 'rs_1', outputIndex: 0, contentIndex: 0, summaryIndex: 0, delta: 'brief' },
      { type: 'response.provider_replay_state.added', sequenceNumber: 5, responseId: 'resp_1', itemId: 'rs_1', outputIndex: 0, contentIndex: 0, state: { type: 'google.thought_signature', signature: 'c2ln', encoding: 'base64' } },
      { type: 'response.output_item.done', sequenceNumber: 6, responseId: 'resp_1', outputIndex: 0, item: { type: 'reasoning', id: 'rs_1', assistantMessageId: 'am_1', status: 'completed', content: [{ type: 'reasoning_text', text: 'why', providerState: [{ type: 'google.thought_signature', signature: 'c2ln', encoding: 'base64' }] }], summary: [{ type: 'summary_text', text: 'brief' }] } },
      { type: 'response.output_item.added', sequenceNumber: 7, responseId: 'resp_1', outputIndex: 1, item: { type: 'function_call', id: 'fc_1', assistantMessageId: 'am_1', status: 'in_progress', callId: 'call_1', callIdSource: 'provider', name: 'lookup', arguments: '' } },
      { type: 'response.function_call_arguments.delta', sequenceNumber: 8, responseId: 'resp_1', itemId: 'fc_1', outputIndex: 1, delta: '{"q"' },
      { type: 'response.function_call_arguments.delta', sequenceNumber: 9, responseId: 'resp_1', itemId: 'fc_1', outputIndex: 1, delta: ':1}' },
      { type: 'response.output_item.done', sequenceNumber: 10, responseId: 'resp_1', outputIndex: 1, item: { type: 'function_call', id: 'fc_1', assistantMessageId: 'am_1', status: 'completed', callId: 'call_1', callIdSource: 'provider', name: 'lookup', arguments: '{"q":1}' } },
    ];
    for (const event of events) accumulator.apply(event);
    const terminal = { ...response(accumulator.current()?.output ?? []), id: 'resp_1' };
    accumulator.apply({ type: 'response.completed', sequenceNumber: 11, responseId: 'resp_1', response: terminal });
    assert.deepEqual(accumulator.value().output, terminal.output);
    assert.equal((terminal.output[0]?.type === 'reasoning' ? terminal.output[0].summary[0]?.text : undefined), 'brief');
    assert.equal((terminal.output[1]?.type === 'function_call' ? terminal.output[1].arguments : undefined), '{"q":1}');
  });
});
