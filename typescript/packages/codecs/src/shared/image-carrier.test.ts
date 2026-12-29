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
import { analyzeAnthropicRequest } from '../anthropic/provider/analyze-request.js';
import { ANTHROPIC_MESSAGES_PROFILE } from '../anthropic/provider/profile.js';
import { encodeAnthropicRequest } from '../anthropic/provider/encode-request.js';
import { analyzeGeminiRequest } from '../google/provider/analyze-request.js';
import { encodeGeminiRequest } from '../google/provider/encode-request.js';
import { GEMINI_PROFILE } from '../google/provider/profile.js';
import { decodeChatSdkRequest } from '../openai-chat/sdk/decode-request.js';
import { analyzeOpenAiChatRequest } from '../openai-chat/provider/analyze-request.js';
import { encodeOpenAiChatRequest } from '../openai-chat/provider/encode-request.js';
import { OPENAI_CHAT_PROFILE } from '../openai-chat/provider/profile.js';
import { analyzeResponsesRequest } from '../responses/provider/analyze-request.js';
import { encodeResponsesRequest } from '../responses/provider/encode-request.js';
import { OPENAI_RESPONSES_PROFILE } from '../responses/provider/profile.js';
import { withInlineDataUrls } from './inline-data-urls.js';

// An image part's bytes are an image on every carrier that holds only images;
// a data URL is inline bytes in whatever slot an in-process caller puts it.

const PDF = 'JVBERi0xLjQKJcOkw7zDtsOf';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const request = (...content: InputContentPart[]): CanonicalResponseRequest => ({ model: 'm', input: [{ type: 'message', role: 'user', content }] });
const context = (profile: ProviderProfile) => providerEgressContext(profile, 'https://provider.test/v1', undefined, fidelityDecision(profile, fidelityReport(), 'strict'), 1024);
const image = (mediaType: string, data: string): InputContentPart => ({ type: 'input_image', source: { type: 'base64', mediaType, data } });

const IMAGE_ONLY = [
  { name: 'Chat Completions', encode: (part: InputContentPart) => encodeOpenAiChatRequest(request(part), context(OPENAI_CHAT_PROFILE)), analyze: (part: InputContentPart) => analyzeOpenAiChatRequest(request(part)) },
  { name: 'Responses', encode: (part: InputContentPart) => encodeResponsesRequest(request(part), context(OPENAI_RESPONSES_PROFILE)), analyze: (part: InputContentPart) => analyzeResponsesRequest(request(part)) },
  { name: 'Anthropic Messages', encode: (part: InputContentPart) => encodeAnthropicRequest(request(part), context(ANTHROPIC_MESSAGES_PROFILE)), analyze: (part: InputContentPart) => analyzeAnthropicRequest(request(part)) },
] as const;

const documentInImage = (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.code === 'provider.document_input.in_image_url' && issue.path === '$.input[0].content[0]');

describe('a document in an image-only carrier', () => {
  for (const carrier of IMAGE_ONLY) {
    it(`${carrier.name} refuses PDF bytes declared as a PDF, or declared as an image`, () => {
      for (const part of [
        image('application/pdf', PDF),
        image('image/png', PDF),
        { type: 'input_image', source: { type: 'url', url: `data:application/pdf;base64,${PDF}` } } as const,
        // A file part typed as an image is sent in the image carrier too.
        { type: 'input_file', source: { type: 'base64', mediaType: 'image/png', data: PDF } } as const,
        // A URL's declared type is dropped on the wire, so the carrier would take a known document for an image.
        { type: 'input_image', source: { type: 'url', url: 'https://files.test/report', mediaType: 'application/pdf' } } as const,
      ] satisfies InputContentPart[]) {
        assert.throws(() => carrier.encode(part), documentInImage);
        assert.ok(carrier.analyze(part).issues.some((issue) => issue.code === 'provider.document_input.in_image_url'), 'the analysis refuses it before dispatch');
      }
    });

    it(`${carrier.name} refuses declared audio or video in an image part`, () => {
      const mismatch = (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.code === 'provider.media_input.carrier_mismatch' && issue.path === '$.input[0].content[0]');
      for (const part of [
        image('audio/wav', 'UklGRiQAAABXQVZF'),
        { type: 'input_image', source: { type: 'url', url: 'data:video/mp4;base64,AAAAGGZ0eXBtcDQy' } } as const,
        { type: 'input_image', source: { type: 'url', url: 'https://media.test/clip', mediaType: 'video/mp4' } } as const,
      ] satisfies InputContentPart[]) {
        assert.throws(() => carrier.encode(part), mismatch);
        assert.ok(carrier.analyze(part).issues.some((issue) => issue.code === 'provider.media_input.carrier_mismatch'));
      }
    });

    it(`${carrier.name} still sends an image, and the same PDF in a file part`, () => {
      assert.doesNotThrow(() => carrier.encode(image('image/png', PNG)));
      assert.doesNotThrow(() => carrier.encode({ type: 'input_file', filename: 'report.pdf', source: { type: 'base64', mediaType: 'application/pdf', data: PDF } }));
      assert.ok(!carrier.analyze(image('image/png', PNG)).issues.some((issue) => issue.code === 'provider.document_input.in_image_url'));
    });
  }

  it('Anthropic refuses a PDF among a content document\'s images', () => {
    const place = (block: number) => ({ extensions: { 'anthropic.messages': { contentSource: { block, blocks: 2 } } } });
    const document = request(
      { type: 'input_image', source: { type: 'base64', mediaType: 'image/png', data: PNG }, ...place(0) },
      { type: 'input_image', source: { type: 'base64', mediaType: 'image/png', data: PDF }, ...place(1) },
    );
    assert.throws(() => encodeAnthropicRequest(document, context(ANTHROPIC_MESSAGES_PROFILE)), (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.code === 'provider.document_input.in_image_url' && issue.path === '$.input[0].content[1]'));
  });

  it('Gemini keeps a PDF in a binary part as inline data', () => {
    const encoded = encodeGeminiRequest(request(image('application/pdf', PDF)), context(GEMINI_PROFILE)) as { contents: { parts: unknown[] }[] };
    assert.deepEqual(encoded.contents[0]!.parts[0], { inlineData: { mimeType: 'application/pdf', data: PDF } });
    assert.ok(!analyzeGeminiRequest(request(image('application/pdf', PDF))).issues.some((issue) => issue.code === 'provider.document_input.in_image_url'));
  });
});

describe('data URLs authored in process', () => {
  it('reach the canonical request as inline bytes from an SDK Chat URL source', () => {
    const decoded = decodeChatSdkRequest({
      model: 'm',
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'url', url: `data:image/png;base64,${PNG}` } },
        { type: 'image', source: { type: 'url', url: 'https://example.test/cat.png' } },
      ] }],
    });
    const [message] = decoded.input as readonly { content: readonly InputContentPart[] }[];
    assert.deepEqual(message!.content.map((part) => 'source' in part ? part.source : undefined), [
      { type: 'base64', mediaType: 'image/png', data: PNG },
      { type: 'url', url: 'https://example.test/cat.png' },
    ]);
  });

  it('become inline bytes in every slot of a canonical request, leaving remote URLs and other requests untouched', () => {
    const dataUrl = `data:image/png;base64,${PNG}`;
    const original: CanonicalResponseRequest = {
      model: 'm',
      instructions: [{ type: 'message', role: 'system', content: [{ type: 'input_image', source: { type: 'url', url: dataUrl } }] }],
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_image', source: { type: 'url', url: dataUrl } }, { type: 'input_image', source: { type: 'url', url: 'https://example.test/cat.png' } }] },
        { type: 'function_call_output', callId: 'c1', output: [{ type: 'input_image', source: { type: 'url', url: dataUrl } }] },
        { type: 'computer_call_output', callId: 'c2', output: { source: { type: 'url', url: dataUrl } } },
      ],
    };
    const inline = { type: 'base64', mediaType: 'image/png', data: PNG };
    const normalized = withInlineDataUrls(original);
    assert.deepEqual(JSON.parse(JSON.stringify(normalized)), JSON.parse(JSON.stringify({
      ...original,
      instructions: [{ type: 'message', role: 'system', content: [{ type: 'input_image', source: inline }] }],
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_image', source: inline }, { type: 'input_image', source: { type: 'url', url: 'https://example.test/cat.png' } }] },
        { type: 'function_call_output', callId: 'c1', output: [{ type: 'input_image', source: inline }] },
        { type: 'computer_call_output', callId: 'c2', output: { source: inline } },
      ],
    })));
    const remote = request({ type: 'input_image', source: { type: 'url', url: 'https://example.test/cat.png' } });
    assert.equal(withInlineDataUrls(remote), remote);
    // Gemini then sends inline data, not a file URI.
    const encoded = encodeGeminiRequest(withInlineDataUrls(request({ type: 'input_image', source: { type: 'url', url: dataUrl } })), context(GEMINI_PROFILE)) as { contents: { parts: unknown[] }[] };
    assert.deepEqual(encoded.contents[0]!.parts[0], { inlineData: { mimeType: 'image/png', data: PNG } });
  });
});
