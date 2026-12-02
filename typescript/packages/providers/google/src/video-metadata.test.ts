import assert from 'node:assert/strict';
import { test } from 'vitest';
import { RouterError, type ChatRequest, type VideoMetadata } from '@tokedex/core';
import { google } from './index.js';

const envelope = { modelVersion: 'synthetic-gemini', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'A clip.' }] }, finishReason: 'STOP' }] };
const request = (videoMetadata: VideoMetadata): ChatRequest => ({
  model: 'synthetic-gemini',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'summarize this clip' }, { type: 'video', source: { type: 'url', url: 'gs://bucket/clip.mp4', mediaType: 'video/mp4' }, videoMetadata }] }],
});

function capture() {
  const bodies: Record<string, unknown>[] = [];
  // The synthetic model is not reviewed, so the client declares video input.
  const provider = google({ apiKey: 'synthetic', inputModalities: ['video'], fetch: async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Response.json(envelope);
  } });
  return { provider, bodies };
}

test('Google sends a video part its per-clip controls on the native Part', async () => {
  const videoMetadata = { fps: 2, startOffset: '10s', endOffset: '42.5s' };
  const { provider, bodies } = capture();
  await provider.chat(request(videoMetadata), { signal: new AbortController().signal });
  assert.deepEqual((bodies[0]?.['contents'] as { parts: unknown[] }[])[0]?.parts, [
    { text: 'summarize this clip' },
    { fileData: { mimeType: 'video/mp4', fileUri: 'gs://bucket/clip.mp4' }, videoMetadata },
  ]);
});

test('Google refuses malformed video controls before dispatch', async () => {
  for (const videoMetadata of [{ startOffset: '10' }, { fps: 0 }, { fps: 2, frameCount: 9 } as VideoMetadata, ...[null, [], 2, true].map((value) => value as unknown as VideoMetadata)]) {
    const { provider, bodies } = capture();
    await assert.rejects(provider.chat(request(videoMetadata), { signal: new AbortController().signal }), RouterError, JSON.stringify(videoMetadata));
    assert.equal(bodies.length, 0);
  }
});
