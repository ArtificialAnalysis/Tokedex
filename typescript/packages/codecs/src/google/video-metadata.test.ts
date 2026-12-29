import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  FidelityError,
  fidelityDecision,
  fidelityReport,
  providerEgressContext,
  type CanonicalResponseRequest,
  type InputContentPart,
  type ProviderProfile,
} from '@tokedex/core/ir';
import { decodeChatSdkRequest } from '../openai-chat/sdk/decode-request.js';
import { encodeGeminiRequest } from './provider/encode-request.js';
import { GEMINI_PROFILE } from './provider/profile.js';
import { decodeCompiledGoogleGenerateContentRequest } from './compiled-native.js';

// Gemini's per-clip video controls ride a canonical video part's Gemini
// extension from the SDK and the native ingress to Gemini's Part, and every
// other target refuses the part rather than dropping them.

const videoMetadata = { fps: 2, startOffset: '10s', endOffset: '42.5s' };
const inline = { mimeType: 'video/mp4', data: 'AAEC' };
const controlled: InputContentPart = {
  type: 'input_video',
  source: { type: 'base64', mediaType: 'video/mp4', data: 'AAEC' },
  extensions: { 'google.gemini': { videoMetadata } },
};

const context = (profile: ProviderProfile) => providerEgressContext(profile, 'https://provider.test/v1', undefined, fidelityDecision(profile, fidelityReport()), 1024);
const request = (part: InputContentPart): CanonicalResponseRequest => ({ model: 'm', input: [{ type: 'message', role: 'user', content: [part] }] });
const geminiPart = (part: InputContentPart) => (encodeGeminiRequest(request(part), context(GEMINI_PROFILE)) as { contents: { parts: unknown[] }[] }).contents[0]!.parts[0];
const decodeNative = (part: unknown) => decodeCompiledGoogleGenerateContentRequest({ contents: [{ role: 'user', parts: [part] }] }, { publicModelId: 'native-video-test', stream: false });

function onlyPart(decoded: CanonicalResponseRequest): InputContentPart {
  const [item] = Array.isArray(decoded.input) ? decoded.input : [];
  assert.ok(item?.type === 'message' && Array.isArray(item.content) && item.content.length === 1, 'expected one user part');
  return item.content[0]!;
}

function refusedAt(path: string) {
  return (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.path === path);
}

describe('Gemini video controls', () => {

  it('carry an SDK video part to Gemini', () => {
    for (const source of [
      { type: 'bytes', mediaType: 'video/mp4', data: new Uint8Array([0, 1, 2]) },
      { type: 'url', url: 'gs://bucket/clip.mp4', mediaType: 'video/mp4' },
    ] as const) {
      const part = onlyPart(decodeChatSdkRequest({ model: 'm', messages: [{ role: 'user', content: [{ type: 'video', source, videoMetadata }] }] }));
      assert.deepEqual(part.extensions, { 'google.gemini': { videoMetadata } });
      assert.deepEqual(geminiPart(part), source.type === 'url'
        ? { fileData: { mimeType: 'video/mp4', fileUri: 'gs://bucket/clip.mp4' }, videoMetadata }
        : { inlineData: inline, videoMetadata });
    }
    // A JavaScript caller's non-object is refused, not spread into empty controls.
    for (const malformed of [null, [], 2, true, 'fps=2']) {
      const content = [{ type: 'video', source: { type: 'url', url: 'gs://bucket/clip.mp4', mediaType: 'video/mp4' }, videoMetadata: malformed }];
      assert.throws(() => decodeChatSdkRequest({ model: 'm', messages: [{ role: 'user', content: content as never }] }), { message: '$.messages[].content[].videoMetadata: expected an object' }, JSON.stringify(malformed));
    }
  });


  it('refuse malformed controls before dispatch', () => {
    const at = '$.input[0].content[0].extensions.google.gemini';
    const withExtension = (extension: Record<string, unknown>): InputContentPart => ({ ...controlled, extensions: { 'google.gemini': extension as never } });
    for (const [extension, path] of [
      [{ videoMetadata: { startOffset: '10' } }, `${at}.videoMetadata.startOffset`],
      [{ videoMetadata: { endOffset: '-1s' } }, `${at}.videoMetadata.endOffset`],
      [{ videoMetadata: { fps: 0 } }, `${at}.videoMetadata.fps`],
      [{ videoMetadata: { fps: '2' } }, `${at}.videoMetadata.fps`],
      [{ videoMetadata: { frameCount: 9 } }, `${at}.videoMetadata.frameCount`],
      [{ videoMetadata: [] }, `${at}.videoMetadata`],
      [{ mediaResolution: 'MEDIA_RESOLUTION_LOW' }, `${at}.mediaResolution`],
    ] as const) assert.throws(() => geminiPart(withExtension(extension)), refusedAt(path), path);

    const nativePath = '$.contents[0].parts[0].videoMetadata';
    for (const [part, message] of [
      [{ inlineData: { mimeType: 'image/png', data: 'AAEC' }, videoMetadata }, `${nativePath}: applies only to a part with a video mimeType`],
      [{ fileData: { fileUri: 'gs://bucket/clip.mp4' }, videoMetadata }, `${nativePath}: applies only to a part with a video mimeType`],
      [{ inlineData: inline, videoMetadata: { startOffset: 10 } }, `${nativePath}.startOffset: expected a duration in seconds such as "12.5s"`],
      [{ inlineData: inline, videoMetadata: { fps: -1 } }, `${nativePath}.fps: expected a positive number`],
      [{ inlineData: inline, videoMetadata: { fps: 2, frameCount: 9 } }, `${nativePath}.frameCount: is not a Gemini video control`],
      [{ inlineData: inline, videoMetadata: 'fps=2' }, `${nativePath}: expected an object`],
      [{ text: 'clip', videoMetadata }, '$.contents[0].parts[0].videoMetadata: parameter is not installed on this gateway'],
    ] as const) assert.throws(() => decodeNative(part), { message: message }, message);
  });
});
