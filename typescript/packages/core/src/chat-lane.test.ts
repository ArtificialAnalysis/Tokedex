import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { ChatLane } from './chat-lane.js';
import { run } from './run.js';
import { runStream } from './run-stream.js';
import type { ChatDelta, ChatRequest, ChatResponse } from './types.js';

function response(model: string, text: string): ChatResponse {
  return {
    id: 'resp_lane', provider: 'lane-provider', model, text, assistant: { role: 'assistant', content: text, toolCalls: [] }, toolCalls: [], finishReason: 'stop',
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  };
}

function lane(text: string, requests: ChatRequest[]): ChatLane {
  return {
    provider: 'lane-provider',
    model: 'lane-model',
    chat: async (request) => {
      requests.push(request);
      return response(request.model, text);
    },
    async *stream(request): AsyncGenerator<ChatDelta, ChatResponse, void> {
      requests.push(request);
      yield { text };
      return response(request.model, text);
    },
  };
}

describe('chat lanes', () => {

  it('drive a run and a streamed run', async () => {
    const requests: ChatRequest[] = [];
    const completed = await run(lane('done', requests), 'go', { tools: [] });
    assert.equal(completed.terminationReason, 'completed');
    const events: string[] = [];
    for await (const event of runStream(lane('streamed', requests), 'go', { tools: [] })) events.push(event.type);
    assert.equal(events.at(-1), 'run.completed');
    assert.deepEqual(requests.map((request) => request.model), ['lane-model', 'lane-model']);
  });

  it('name the lane in a cancellation', async () => {
    const controller = new AbortController();
    controller.abort();
    const events = [];
    for await (const event of runStream(lane('never', []), 'go', { tools: [] }, { signal: controller.signal })) events.push(event);
    assert.equal(events[0]?.type, 'run.cancelled');
  });
});
