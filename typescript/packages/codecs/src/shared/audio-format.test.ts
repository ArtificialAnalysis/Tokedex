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
  type ProviderProfile,
} from '@tokedex/core/ir';
import { encodeGeminiRequest } from '../google/provider/encode-request.js';
import { GEMINI_PROFILE } from '../google/provider/profile.js';
import { assertCompiledOpenAiResponsesCustomTools } from '../responses/provider/custom-tools.js';
import { encodeResponsesRequest } from '../responses/provider/encode-request.js';
import { OPENAI_RESPONSES_PROFILE } from '../responses/provider/profile.js';
import { decodeCanonicalResponsesRequest } from '../responses/public/decode-request.js';
import { WireParseError } from './errors.js';

// OpenAI wires name an audio clip's encoding by format; the canonical source
// carries the MIME type every other provider reads.

const WAV = 'UklGRg==';
const context = (profile: ProviderProfile) => providerEgressContext(profile, 'https://provider.test/v1', undefined, fidelityDecision(profile, fidelityReport()), 1024);
const request = (part: InputContentPart): CanonicalResponseRequest => ({ model: 'm', input: [{ type: 'message', role: 'user', content: [part] }] });

function decodeResponses(format: string): CanonicalResponseRequest {
  const sensitiveValues = createInvocationSecretRegistry(() => 'audio-format-test');
  try {
    return decodeCanonicalResponsesRequest({ model: 'm', input: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: WAV, format } }] }] }, {
      request: { dialect: 'openai.responses', clientProfile: 'openai-sdk', endpoint: '/v1/responses', transport: 'json', fidelityPolicy: 'strict', apiVersion: '2026-08-01' },
      sensitiveValues,
    }).value.request;
  } finally {
    sensitiveValues.dispose();
  }
}

function onlyPart(decoded: CanonicalResponseRequest): InputContentPart {
  const [item] = Array.isArray(decoded.input) ? decoded.input : [];
  assert.ok(item?.type === 'message' && Array.isArray(item.content));
  return item.content[0]!;
}

const gemini = (part: InputContentPart) => (encodeGeminiRequest(request(part), context(GEMINI_PROFILE)) as { contents: { parts: unknown[] }[] }).contents[0]!.parts[0];
const responses = (part: InputContentPart) => (encodeResponsesRequest(request(part), context(OPENAI_RESPONSES_PROFILE)) as { input: { content: unknown[] }[] }).input[0]!.content[0];

describe('input audio format', () => {
  it('decodes a Responses clip to its MIME type, keeping the format for OpenAI', () => {
    for (const [format, mediaType] of [['wav', 'audio/wav'], ['mp3', 'audio/mpeg']] as const) {
      const part = onlyPart(decodeResponses(format));
      assert.deepEqual(part, { type: 'input_audio', source: { type: 'base64', mediaType, data: WAV }, format });
      assert.deepEqual(gemini(part), { inlineData: { mimeType: mediaType, data: WAV } });
      assert.deepEqual(responses(part), { type: 'input_audio', input_audio: { data: WAV, format } });
    }
  });

  it('keeps a Responses clip whose format is already a MIME type, and refuses any other format', () => {
    const part = onlyPart(decodeResponses('audio/flac'));
    assert.deepEqual(part, { type: 'input_audio', source: { type: 'base64', mediaType: 'audio/flac', data: WAV }, format: 'audio/flac' });
    assert.deepEqual(gemini(part), { inlineData: { mimeType: 'audio/flac', data: WAV } });
    assert.throws(() => decodeResponses('flac'), (error: unknown) => error instanceof WireParseError
      && /input_audio\.format: expected wav, mp3 or a MIME type/u.test(error.message));
  });


  it('admits a decoded clip in a custom tool output, which survives the Responses wire, and refuses one that would not', () => {
    const output = (part: InputContentPart): CanonicalResponseRequest => ({ model: 'm', input: [{ type: 'custom_tool_call_output', callId: 'call_1', output: [part] }] });
    const decoded = onlyPart(decodeResponses('wav'));
    assert.doesNotThrow(() => assertCompiledOpenAiResponsesCustomTools(output(decoded), true));
    assert.doesNotThrow(() => assertCompiledOpenAiResponsesCustomTools(output(onlyPart(decodeResponses('audio/flac'))), true));
    const mismatched: InputContentPart = { type: 'input_audio', source: { type: 'base64', mediaType: 'audio/mpeg', data: WAV }, format: 'wav' };
    assert.throws(() => assertCompiledOpenAiResponsesCustomTools(output(mismatched), true), FidelityError);
  });

});
