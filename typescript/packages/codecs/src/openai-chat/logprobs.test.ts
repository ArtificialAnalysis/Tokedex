import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import type { ChatDelta, ChatResponse, EncodeMeta } from '@tokedex/core';
import { encodeResponse, encodeStream } from './encode.js';

// Response-side logprobs egress. Request-side logprobs (`logprobs`/
// `top_logprobs` forwarded upstream) and their provider decode are covered
// elsewhere; this file pins the egress: it re-emits the carried logprobs
// verbatim (non-stream + streaming), and the absent case stays `null` (the
// pre-existing wire default) — a passthrough, never normalized.

const META: EncodeMeta = { id: 'chatcmpl-x', model: 'gpt-4o', created: 1_700_000_000 };

// A representative OpenAI logprobs object (`content` entries + a `refusal` slot).
const SAMPLE_LOGPROBS = {
  content: [
    {
      token: 'Hello',
      logprob: -0.3172,
      bytes: [72, 101, 108, 108, 111],
      top_logprobs: [
        { token: 'Hello', logprob: -0.3172, bytes: [72, 101, 108, 108, 111] },
        { token: 'Hi', logprob: -1.51, bytes: [72, 105] },
      ],
    },
  ],
  refusal: null,
};

async function collect(stream: AsyncGenerator<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const frame of stream) out.push(frame);
  return out;
}

// Parse the `data:` JSON payloads out of the framed SSE chunks (drops [DONE]).
function parseFrames(frames: string[]): Array<Record<string, unknown>> {
  return frames
    .map((f) => f.replace(/^data: /, '').trim())
    .filter((p) => p !== '' && p !== '[DONE]')
    .map((p) => JSON.parse(p) as Record<string, unknown>);
}

describe('openai-chat encodeResponse: per-choice logprobs egress', () => {
  const base: ChatResponse = {
    id: 'chatcmpl-x',
    provider: 'openai',
    model: 'gpt-4o',
    text: 'Hello',
    assistant: { role: 'assistant', content: 'Hello', toolCalls: [] },
    toolCalls: [],
    finishReason: 'stop',
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  };

  it('emits the carried logprobs verbatim on the choice', () => {
    const wire = encodeResponse({ ...base, logprobs: SAMPLE_LOGPROBS }, META);
    assert.deepEqual(wire.choices[0]?.logprobs, SAMPLE_LOGPROBS);
  });

  it('absent-stays-null: a response without logprobs keeps the wire default (null)', () => {
    const wire = encodeResponse(base, META);
    assert.equal(wire.choices[0]?.logprobs, null);
  });
});

describe('openai-chat encodeStream: per-chunk logprobs egress', () => {
  it('encodeStream re-emits the logprobs at the choice level (sibling of delta), verbatim', async () => {
    async function* deltas(): AsyncGenerator<ChatDelta> {
      yield { text: 'Hello' };
      yield { logprobs: SAMPLE_LOGPROBS };
      yield { finishReason: 'stop' };
    }
    const payloads = parseFrames(await collect(encodeStream(deltas(), META)));
    const lpChunk = payloads.find((p) => {
      const choices = p['choices'] as Array<Record<string, unknown>> | undefined;
      return choices?.[0]?.['logprobs'] !== undefined;
    });
    assert.ok(lpChunk, 'a chunk carries the logprobs fragment');
    const choice = (lpChunk['choices'] as Array<Record<string, unknown>>)[0];
    assert.deepEqual(choice?.['logprobs'], SAMPLE_LOGPROBS, 'passed through verbatim at the choice level');
    assert.deepEqual(choice?.['delta'], {}, 'logprobs rides its own chunk with an empty delta');
  });

  it('no logprobs in the stream → no choice carries a logprobs key', async () => {
    async function* deltas(): AsyncGenerator<ChatDelta> {
      yield { text: 'Hello' };
      yield { finishReason: 'stop' };
    }
    const payloads = parseFrames(await collect(encodeStream(deltas(), META)));
    for (const p of payloads) {
      const choices = p['choices'] as Array<Record<string, unknown>> | undefined;
      const choice = choices?.[0];
      if (choice !== undefined) assert.equal('logprobs' in choice, false);
    }
  });
});
