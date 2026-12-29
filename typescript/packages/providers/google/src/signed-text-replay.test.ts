import assert from 'node:assert/strict';
import { test } from 'vitest';
import { RouterError, type ChatResponse } from '@tokedex/core';
import { newStreamAccumulator, snapshotToChatResponse } from '@tokedex/core/provider-utils';
import { google } from './index.js';

const model = 'gemini-3.5-flash';
const context = () => ({ signal: new AbortController().signal });
const request = { model, messages: [{ role: 'user' as const, content: 'Weather in Paris?' }] };
const envelope = (parts: readonly unknown[], finishReason = 'STOP') => ({
  modelVersion: model,
  candidates: [{ index: 0, content: { role: 'model', parts }, finishReason }],
  usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
});

async function consume(provider: ReturnType<typeof google>, stream: boolean): Promise<ChatResponse> {
  if (!stream) return provider.chat(request, context());
  const accumulator = newStreamAccumulator();
  for await (const delta of provider.stream(request, context())) accumulator.accumulate(delta);
  return snapshotToChatResponse(accumulator.snapshot(), { id: 'synthetic', provider: 'google', model });
}

function response(parts: readonly unknown[], stream: boolean, finishReason = 'STOP'): Response {
  if (!stream) return Response.json(envelope(parts, finishReason));
  const frames = parts.map((part, index) => index === parts.length - 1
    ? envelope([part], finishReason)
    : { modelVersion: model, candidates: [{ index: 0, content: { role: 'model', parts: [part] } }] });
  return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
}

for (const stream of [false, true]) {
  test(`direct Google ${stream ? 'streamed' : 'buffered'} preserves ordinary signed text and exact mixed replay`, async () => {
    for (const parts of [
      [{ text: 'alpha', thoughtSignature: 'TEXT==' }],
      [
        { text: '', thought: true, thoughtSignature: 'REASON==' },
        { text: 'Checking ', thoughtSignature: 'TEXT_ONE==' },
        { text: 'Paris.', thought: false, thoughtSignature: 'TEXT_TWO==' },
        { text: '', thoughtSignature: 'EMPTY_TEXT==' },
        { functionCall: { name: 'get_weather', args: { city: 'Paris' } }, thoughtSignature: 'TOOL==' },
      ],
    ]) {
      const bodies: Record<string, unknown>[] = [];
      const provider = google({ apiKey: 'synthetic', fetch: async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return bodies.length === 1 ? response(parts, stream) : Response.json(envelope([{ text: 'done' }]));
      } });
      const first = await consume(provider, stream);
      assert.ok(first.assistant?.replay);
      assert.equal(first.finishReason, parts.length === 1 ? 'stop' : 'tool_calls');
      assert.equal(first.text, parts.length === 1 ? 'alpha' : 'Checking Paris.');
      // The reasoning signature replays from `assistant`, below; it is not surfaced on its own.
      assert.equal(first.reasoningSignature, undefined);
      await provider.chat({ ...request, messages: [...request.messages, first.assistant,
        ...first.toolCalls.map(call => ({ role: 'tool' as const, toolCallId: call.id, content: '{"tempC":22}' })),
      ] }, context());
      const contents = bodies[1]?.contents as { role: string; parts: unknown[] }[];
      // thought:false is semantically ordinary text and has no native replay flag;
      // an empty, non-thought text part that only carries a signature is not replayed.
      const expected = parts
        .filter(part => !('text' in part && part.text === '' && !('thought' in part)))
        .map(part => 'thought' in part && part.thought === false
          ? Object.fromEntries(Object.entries(part).filter(([key]) => key !== 'thought')) : part);
      assert.deepEqual(contents.filter(item => item.role === 'model').map(item => item.parts), [expected]);
      assert.equal(bodies.length, 2);
    }
  });

  test(`direct Google ${stream ? 'streamed' : 'buffered'} still rejects malformed signed text`, async () => {
    for (const part of [
      ...['', 7, null, {}, []].map(thoughtSignature => ({ text: 'alpha', thoughtSignature })),
      { text: 'alpha', thoughtSignature: 'SIG==', thought: 'false' },
      { text: 'alpha', thoughtSignature: 'SIG==', functionCall: { name: 'f', args: {} } },
    ]) {
      const provider = google({ apiKey: 'synthetic', fetch: async () => response([part], stream) });
      await assert.rejects(consume(provider, stream), (error: unknown) => error instanceof RouterError
        && error.data.kind === 'Provider' && error.data.invalidResponse === true);
    }
  });

  test(`direct Google ${stream ? 'streamed' : 'buffered'} keeps signed text beside a member nobody has named`, async () => {
    const provider = google({ apiKey: 'synthetic', fetch: async () => response([{ text: 'alpha', thoughtSignature: 'SIG==', unknown: true }], stream) });
    const served = await consume(provider, stream);
    assert.equal(served.text, 'alpha');
    assert.ok(JSON.stringify(served.assistant?.replay).includes('SIG=='));
  });

  test(`direct Google ${stream ? 'streamed' : 'buffered'} incomplete signed text has no appendable assistant`, async () => {
    const provider = google({ apiKey: 'synthetic', fetch: async () => response([{ text: 'partial', thoughtSignature: 'TEXT==' }], stream, 'MAX_TOKENS') });
    const result = await consume(provider, stream);
    assert.equal(result.finishReason, 'length');
    assert.equal(result.text, 'partial');
    assert.equal(result.assistant, null);
  });
}
