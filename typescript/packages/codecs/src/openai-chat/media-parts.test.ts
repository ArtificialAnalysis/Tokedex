import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  createInvocationSecretRegistry,
  FidelityError,
  fidelityDecision,
  fidelityReport,
  providerEgressContext,
  type CanonicalResponseRequest,
  type InputContentPart,
} from '@tokedex/core/ir';
import { decodeCompiledAnthropicRequest } from '../anthropic/index.js';
import { decodeCanonicalResponsesRequest } from '../responses/index.js';
import { analyzeOpenAiChatRequest, encodeOpenAiChatRequest, OPENAI_CHAT_PROFILE, type OpenAiChatHostConventions } from './provider-canonical.js';

// A Chat host reads audio and video in the part its own documentation names,
// and only when its conventions say so: a deployment reviewed to read them.

const WAV = 'UklGRiQAAABXQVZF';
const MP4 = 'AAAAGGZ0eXBtcDQy';
const audio: InputContentPart = { type: 'input_audio', source: { type: 'base64', mediaType: 'audio/wav', data: WAV } };
const video: InputContentPart = { type: 'input_video', source: { type: 'base64', mediaType: 'video/mp4', data: MP4 } };
const request = (part: InputContentPart): CanonicalResponseRequest => ({ model: 'm', input: [{ type: 'message', role: 'user', content: [part, { type: 'input_text', text: 'what is it?' }] }] });
const context = providerEgressContext(OPENAI_CHAT_PROFILE, 'https://provider.test/v1', undefined, fidelityDecision(OPENAI_CHAT_PROFILE, fidelityReport(), 'strict'), 1024);
const sent = (part: InputContentPart, conventions: OpenAiChatHostConventions) =>
  (encodeOpenAiChatRequest(request(part), context, conventions) as { messages: { content: unknown[] }[] }).messages[0]!.content[0];

describe('Chat audio and video parts', () => {


  it('refuses audio and video to a host that does not read them, and a remote media URL to any host', () => {
    for (const [part, conventions] of [[audio, {}], [video, {}], [video, { audioInput: 'input-audio' }], [audio, { videoInput: 'video-url' }]] as const) {
      assert.throws(() => sent(part, conventions), FidelityError);
      assert.ok(analyzeOpenAiChatRequest(request(part), OPENAI_CHAT_PROFILE, 'strict', conventions).issues.some((issue) => issue.path === '$.input[0].content[0]'));
    }
    const remote: InputContentPart = { type: 'input_audio', source: { type: 'url', url: 'https://media.test/call.wav' } };
    assert.throws(() => sent(remote, { audioInput: 'audio-url' }), (error: unknown) => error instanceof FidelityError && error.issues[0]!.feature === 'non-inline audio');
  });
});

// A Responses input_file and a Messages document holding audio or video are
// that medium, as admission reads them: a reviewed host is sent its own media
// part, not a document part, and the dropped file name is disclosed.

const AUDIO_SHAPES = {
  'input-audio': { type: 'input_audio', input_audio: { data: WAV, format: 'wav' } },
  'input-audio-data-url': { type: 'input_audio', input_audio: { data: `data:audio/wav;base64,${WAV}` } },
  'audio-url': { type: 'audio_url', audio_url: { url: `data:audio/wav;base64,${WAV}` } },
} as const;

function publicResponses(part: unknown): CanonicalResponseRequest {
  const sensitiveValues = createInvocationSecretRegistry();
  try {
    return decodeCanonicalResponsesRequest({ model: 'm', input: [{ type: 'message', role: 'user', content: [part, { type: 'input_text', text: 'what is it?' }] }] }, { sensitiveValues, request: {
      dialect: 'openai.responses', clientProfile: 'fixture', endpoint: '/v1/responses', transport: 'json', fidelityPolicy: 'strict',
    } }).value.request;
  } finally { sensitiveValues.dispose(); }
}
const publicMessages = (block: unknown): CanonicalResponseRequest =>
  decodeCompiledAnthropicRequest({ model: 'm', max_tokens: 64, messages: [{ role: 'user', content: [block, { type: 'text', text: 'what is it?' }] }] });
const firstSent = (canonical: CanonicalResponseRequest, conventions: OpenAiChatHostConventions) =>
  (encodeOpenAiChatRequest(canonical, context, conventions) as { messages: { content: unknown[] }[] }).messages[0]!.content[0];

const CARRIERS = [
  { name: 'Responses input_file', audio: () => publicResponses({ type: 'input_file', filename: 'call.wav', file_data: `data:audio/wav;base64,${WAV}` }), video: () => publicResponses({ type: 'input_file', filename: 'clip.mp4', file_data: `data:video/mp4;base64,${MP4}` }) },
  { name: 'Messages document', audio: () => publicMessages({ type: 'document', title: 'call.wav', source: { type: 'base64', media_type: 'audio/wav', data: WAV } }), video: () => publicMessages({ type: 'document', title: 'clip.mp4', source: { type: 'base64', media_type: 'video/mp4', data: MP4 } }) },
  { name: 'canonical input_file', audio: () => request({ type: 'input_file', filename: 'call.wav', source: { type: 'base64', mediaType: 'audio/wav', data: WAV } }), video: () => request({ type: 'input_file', filename: 'clip.mp4', source: { type: 'base64', mediaType: 'video/mp4', data: MP4 } }) },
] as const;

describe('Chat audio and video carried as files', () => {
  for (const carrier of CARRIERS) {

    it(`discloses a ${carrier.name}'s dropped name and refuses nothing else`, () => {
      for (const [canonical, conventions] of [[carrier.audio(), { audioInput: 'audio-url' }], [carrier.video(), { videoInput: 'video-url' }]] as const) {
        const analysis = analyzeOpenAiChatRequest(canonical, OPENAI_CHAT_PROFILE, 'strict', conventions);
        assert.notEqual(analysis.fidelity, 'unsupported', JSON.stringify(analysis.issues));
        const names = analysis.issues.filter((issue) => issue.code === 'provider.openai.file_name_omitted');
        if ((canonical.input as readonly { content: readonly InputContentPart[] }[])[0]!.content.some((part) => part.type === 'input_file' && part.filename)) {
          assert.deepEqual(names.map((issue) => [issue.path, issue.fidelity]), [['$.input[0].content[0].filename', 'native']]);
        }
      }
    });

    it(`refuses a ${carrier.name}'s medium to a host not reviewed to read it`, () => {
      for (const [canonical, conventions] of [[carrier.audio(), {}], [carrier.audio(), { videoInput: 'video-url' }], [carrier.video(), {}], [carrier.video(), { audioInput: 'input-audio' }]] as const) {
        assert.throws(() => firstSent(canonical, conventions), FidelityError);
        assert.ok(analyzeOpenAiChatRequest(canonical, OPENAI_CHAT_PROFILE, 'best_effort', conventions).issues.some((issue) => issue.path === '$.input[0].content[0]' && issue.fidelity === 'unsupported'));
      }
    });
  }

  it('refuses an audio or video file the host cannot be sent inline', () => {
    const conventions = { audioInput: 'audio-url', videoInput: 'video-url' } as const;
    for (const part of [
      { type: 'input_file', source: { type: 'url', url: 'https://media.test/call.wav', mediaType: 'audio/wav' } },
      { type: 'input_file', source: { type: 'file_id', fileId: 'file-clip', mediaType: 'video/mp4' } },
    ] satisfies InputContentPart[]) {
      assert.throws(() => sent(part, conventions), (error: unknown) => error instanceof FidelityError && /^non-inline (audio|video)$/u.test(error.issues[0]!.feature));
    }
  });

  it('refuses a carrier holding another kind of input, whatever the host reads', () => {
    const conventions = { audioInput: 'audio-url', videoInput: 'video-url' } as const;
    const mismatch = (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.code === 'provider.media_input.carrier_mismatch' && issue.path === '$.input[0].content[0]');
    for (const part of [
      { type: 'input_audio', source: { type: 'base64', mediaType: 'video/mp4', data: MP4 } },
      { type: 'input_audio', format: 'video/mp4', source: { type: 'base64', mediaType: 'application/octet-stream', data: MP4 } },
      { type: 'input_audio', source: { type: 'base64', mediaType: 'application/pdf', data: 'JVBERi0x' } },
      { type: 'input_video', source: { type: 'base64', mediaType: 'audio/wav', data: WAV } },
      { type: 'input_video', source: { type: 'base64', mediaType: 'image/png', data: 'iVBORw0K' } },
      { type: 'input_image', source: { type: 'base64', mediaType: 'audio/wav', data: WAV } },
      { type: 'input_image', source: { type: 'url', url: `data:video/mp4;base64,${MP4}` } },
    ] satisfies InputContentPart[]) {
      assert.throws(() => sent(part, conventions), mismatch, JSON.stringify(part));
      assert.ok(analyzeOpenAiChatRequest(request(part), OPENAI_CHAT_PROFILE, 'best_effort', conventions).issues.some((issue) => issue.code === 'provider.media_input.carrier_mismatch'));
    }
    // A clip of unknown binary type stays with its carrier.
    assert.deepEqual(sent({ type: 'input_audio', format: 'wav', source: { type: 'base64', mediaType: 'application/octet-stream', data: WAV } }, conventions), { type: 'audio_url', audio_url: { url: `data:application/octet-stream;base64,${WAV}` } });
  });

  it('keeps PDF, text and image files as they were on a host that reads audio and video', () => {
    const conventions = { audioInput: 'audio-url', videoInput: 'video-url' } as const;
    assert.deepEqual(sent({ type: 'input_file', filename: 'report.pdf', source: { type: 'base64', mediaType: 'application/pdf', data: 'JVBERi0x' } }, conventions), { type: 'file', file: { filename: 'report.pdf', file_data: 'data:application/pdf;base64,JVBERi0x' } });
    assert.deepEqual(sent({ type: 'input_file', filename: 'notes.txt', source: { type: 'base64', mediaType: 'text/plain', data: Buffer.from('hello').toString('base64') } }, conventions), { type: 'text', text: '<file name="notes.txt">\nhello\n</file>' });
    assert.deepEqual(sent({ type: 'input_file', filename: 'pixel.png', source: { type: 'base64', mediaType: 'image/png', data: 'iVBORw0K' } }, conventions), { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0K' } });
  });
});
