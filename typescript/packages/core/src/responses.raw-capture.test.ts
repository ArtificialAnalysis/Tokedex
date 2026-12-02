import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  createRouter,
  defineProvider,
  NetworkError,
  streamResponse,
  type ChatRequest,
  type ChatResponse,
  type CanonicalRequestContext,
  type ProviderClient,
} from './index.js';
import type {
  CanonicalResponse,
  CanonicalResponseRequest,
  ModelStreamEvent,
  ProviderProfile,
} from './ir/index.js';

// `captureRaw` and `captureRawEvent` hand an auditing caller the served
// attempt's native payload: the buffered body, or the stream's native events.

function profile(provider: string): ProviderProfile {
  return {
    id: `${provider}:test`, provider, dialect: `test.${provider}`, capabilities: {},
    usage: { inputTokens: 'cache_inclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' },
  };
}

function legacy(model: string): ChatResponse {
  return { id: 'legacy', provider: 'test', model, text: '', assistant: { role: 'assistant', content: '', toolCalls: [] }, toolCalls: [], finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
}

function response(model: string): CanonicalResponse {
  return {
    id: `resp_${model}`, object: 'response', provider: 'test', model, createdAt: 1, completedAt: 2, status: 'completed',
    output: [], usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 }, termination: { reason: 'stop' },
  };
}

const REQUEST: CanonicalResponseRequest = { model: 'group', input: 'hello' };

// A provider that reports each native event before yielding its canonical
// counterpart, and optionally fails after `failAfter` of them.
function nativeStreaming(name: string, contexts: CanonicalRequestContext[], failAfter?: number): ProviderClient {
  return defineProvider({
    name,
    capabilities: [] as const,
    profile: profile(name),
    async chat(request: ChatRequest): Promise<ChatResponse> { return legacy(request.model); },
    async invoke(request: CanonicalResponseRequest, ctx: CanonicalRequestContext) {
      contexts.push(ctx);
      ctx.captureRaw?.({ native: `${name}-body` });
      const value = response(request.model);
      return { responses: [value], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
    },
    async *streamEvents(request: CanonicalResponseRequest, ctx: CanonicalRequestContext): AsyncIterable<ModelStreamEvent> {
      contexts.push(ctx);
      const value = response(request.model);
      const events: ModelStreamEvent[] = [
        { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.output_text.delta', sequenceNumber: 0, responseId: value.id, itemId: 'message', outputIndex: 0, contentIndex: 0, delta: 'hi' } },
        { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.completed', sequenceNumber: 1, responseId: value.id, response: value } },
      ];
      for (const [index, event] of events.entries()) {
        if (index === failAfter) throw new NetworkError({ kind: 'Network', subkind: 'Other', provider: name, model: request.model, message: `${name} dropped` });
        ctx.captureRawEvent?.({ native: `${name}-${index}` });
        yield event;
      }
    },
  });
}

async function drain(stream: AsyncIterable<ModelStreamEvent>): Promise<ModelStreamEvent[]> {
  const events: ModelStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

describe('raw upstream capture', () => {


  it('hands a stream only the served attempt’s native events, discarding a failed pre-commit attempt', async () => {
    const contexts: CanonicalRequestContext[] = [];
    const router = createRouter({ routes: [
      { provider: nativeStreaming('a', contexts, 0), model: 'ma' },
      { provider: nativeStreaming('b', contexts), model: 'mb' },
    ] });
    const captured: unknown[] = [];
    const events = await drain(streamResponse(router, REQUEST, {
      captureRawEvent: (raw) => captured.push(raw),
      commitsPublicOutput: () => false,
    }));
    assert.equal(events.at(-1)?.event.type, 'response.completed');
    assert.deepEqual(captured, [{ native: 'b-0' }, { native: 'b-1' }]);
  });

  it('delivers a failed pre-commit attempt’s events to nobody, even after it captured some', async () => {
    const contexts: CanonicalRequestContext[] = [];
    const router = createRouter({ routes: [
      { provider: nativeStreaming('a', contexts, 1), model: 'ma' },
      { provider: nativeStreaming('b', contexts), model: 'mb' },
    ] });
    const captured: unknown[] = [];
    await drain(streamResponse(router, REQUEST, {
      captureRawEvent: (raw) => captured.push(raw),
      commitsPublicOutput: (event) => event.event.type === 'response.completed',
    }));
    assert.deepEqual(captured, [{ native: 'b-0' }, { native: 'b-1' }]);
  });

  it('streams a committed attempt’s events as they arrive, so a failure after commit keeps what came', async () => {
    const contexts: CanonicalRequestContext[] = [];
    const router = createRouter({ routes: [{ provider: nativeStreaming('a', contexts, 1), model: 'ma' }] });
    const captured: unknown[] = [];
    const seenAtFirstEvent: unknown[] = [];
    await assert.rejects(async () => {
      for await (const _event of streamResponse(router, REQUEST, { captureRawEvent: (raw) => captured.push(raw) })) {
        seenAtFirstEvent.push(...captured);
      }
    }, /a dropped/);
    assert.deepEqual(seenAtFirstEvent, [{ native: 'a-0' }], 'a committed event is delivered before it is yielded');
    assert.deepEqual(captured, [{ native: 'a-0' }]);
  });

  it('gives a stream provider no capture hook unless asked, whatever the budget', async () => {
    const contexts: CanonicalRequestContext[] = [];
    let truncations = 0;
    const events = await drain(streamResponse(createRouter({ routes: [{ provider: nativeStreaming('a', contexts), model: 'ma' }] }), REQUEST, {
      rawEventBudgetBytes: 1,
      onRawEventsTruncated: () => { truncations += 1; },
    }));
    assert.equal(events.at(-1)?.event.type, 'response.completed');
    assert.equal('captureRawEvent' in contexts[0]!, false);
    assert.equal(truncations, 0);
  });

  describe('byte budget', () => {
    // Reports `rawCount` native events of `size` bytes each before its first
    // canonical event, so a caller that commits only at completion holds them all.
    function chatty(name: string, rawCount: number, failAtEnd = false): ProviderClient {
      return defineProvider({
        name,
        capabilities: [] as const,
        profile: profile(name),
        async chat(request: ChatRequest): Promise<ChatResponse> { return legacy(request.model); },
        async *streamEvents(request: CanonicalResponseRequest, ctx: CanonicalRequestContext): AsyncIterable<ModelStreamEvent> {
          for (let index = 0; index < rawCount; index += 1) ctx.captureRawEvent?.({ n: `${name}${index}` });
          if (failAtEnd) throw new NetworkError({ kind: 'Network', subkind: 'Other', provider: name, model: request.model, message: `${name} dropped` });
          const value = response(request.model);
          yield { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.output_text.delta', sequenceNumber: 0, responseId: value.id, itemId: 'message', outputIndex: 0, contentIndex: 0, delta: 'hi' } };
          yield { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.completed', sequenceNumber: 1, responseId: value.id, response: value } };
        },
      });
    }
    const EVENT_BYTES = JSON.stringify({ n: 'a0' }).length;

    it('stops holding a long pre-commit phase past the budget, marks it truncated once, and still serves the stream', async () => {
      const captured: unknown[] = [];
      let truncations = 0;
      const events = await drain(streamResponse(createRouter({ routes: [{ provider: chatty('a', 6), model: 'ma' }] }), REQUEST, {
        captureRawEvent: (raw) => captured.push(raw),
        rawEventBudgetBytes: EVENT_BYTES * 3,
        onRawEventsTruncated: () => { truncations += 1; },
        commitsPublicOutput: (event) => event.event.type === 'response.completed',
      }));
      assert.deepEqual(events.map((event) => event.event.type), ['response.output_text.delta', 'response.completed']);
      assert.deepEqual(captured, [{ n: 'a0' }, { n: 'a1' }, { n: 'a2' }]);
      assert.equal(truncations, 1);
    });

    it('reports nothing for a failed attempt that outgrew the budget, only for the served one', async () => {
      for (const [servedRawCount, expectedTruncations] of [[2, 0], [5, 1]] as const) {
        const captured: unknown[] = [];
        let truncations = 0;
        await drain(streamResponse(createRouter({ routes: [
          { provider: chatty('a', 6, true), model: 'ma' },
          { provider: chatty('b', servedRawCount), model: 'mb' },
        ] }), REQUEST, {
          captureRawEvent: (raw) => captured.push(raw),
          rawEventBudgetBytes: EVENT_BYTES * 3,
          onRawEventsTruncated: () => { truncations += 1; },
          commitsPublicOutput: () => false,
        }));
        assert.deepEqual(captured, [{ n: 'b0' }, { n: 'b1' }, { n: 'b2' }].slice(0, Math.min(servedRawCount, 3)), `served ${servedRawCount}`);
        assert.equal(truncations, expectedTruncations, `served ${servedRawCount}`);
      }
    });
  });
});
