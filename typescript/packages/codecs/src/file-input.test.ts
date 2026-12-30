import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  FidelityError,
  fidelityDecision,
  fidelityReport,
  providerEgressContext,
  type CanonicalResponseRequest,
  type FidelityPolicy,
  type InputContentPart,
  type ProviderProfile,
} from '@tokedex/core/ir';
import { analyzeAnthropicRequest } from './anthropic/provider/analyze-request.js';
import { ANTHROPIC_MESSAGES_PROFILE } from './anthropic/provider/profile.js';
import { encodeAnthropicRequest } from './anthropic/provider/encode-request.js';
import { decodeCompiledAnthropicRequest } from './anthropic/native/decode-request.js';
import { encodeGeminiRequest } from './google/provider/encode-request.js';
import { GEMINI_PROFILE } from './google/provider/profile.js';
import { decodeChatSdkRequest } from './openai-chat/sdk/decode-request.js';
import { decodeRequest as decodeChatRequest } from './openai-chat/decode-request.js';
import { encodeOpenAiChatRequest } from './openai-chat/provider/encode-request.js';
import { OPENAI_CHAT_PROFILE } from './openai-chat/provider/profile.js';
import { encodeCompiledResponsesRequest, encodeResponsesRequest } from './responses/provider/encode-request.js';
import { OPENAI_RESPONSES_PROFILE } from './responses/provider/profile.js';
import { encodeXaiResponsesRequest, XAI_RESPONSES_PROFILE } from './responses/xai.js';

// Inline files travel as canonical `input_file` parts: each ingress decodes its
// native file shape, and each upstream encodes the part its API accepts.

const PDF = 'JVBERi0xLjQ=';
// PNG bytes: an image-only carrier refuses PDF bytes, whatever type they declare.
const PIXEL = 'iVBORw0KGgo=';
const HELLO = 'SGVsbG8=';
const pdfSource = { type: 'base64', mediaType: 'application/pdf', data: PDF } as const;
const pdf: InputContentPart = { type: 'input_file', filename: 'report.pdf', source: pdfSource };

function userParts(request: CanonicalResponseRequest): readonly InputContentPart[] {
  const [item] = Array.isArray(request.input) ? request.input : [];
  assert.ok(item?.type === 'message' && Array.isArray(item.content), 'expected one user message with parts');
  return item.content;
}


const context = (profile: ProviderProfile, policy?: FidelityPolicy) => providerEgressContext(profile, 'https://provider.test/v1', undefined, fidelityDecision(profile, fidelityReport(), policy), 1024);
const request = (...content: InputContentPart[]): CanonicalResponseRequest => ({ model: 'm', input: [{ type: 'message', role: 'user', content }] });
const messages = (...content: unknown[]) => ({ model: 'm', max_tokens: 16, messages: [{ role: 'user', content }] });

const upstream = {
  anthropic: (part: InputContentPart, policy?: FidelityPolicy) => ((encodeAnthropicRequest(request(part), context(ANTHROPIC_MESSAGES_PROFILE, policy)) as { messages: { content: unknown[] }[] }).messages[0]!.content[0]),
  chat: (part: InputContentPart, policy?: FidelityPolicy) => ((encodeOpenAiChatRequest(request(part), context(OPENAI_CHAT_PROFILE, policy)) as { messages: { content: unknown[] }[] }).messages[0]!.content[0]),
  responses: (part: InputContentPart) => ((encodeResponsesRequest(request(part), context(OPENAI_RESPONSES_PROFILE)) as { input: { content: unknown[] }[] }).input[0]!.content[0]),
  gemini: (part: InputContentPart, policy?: FidelityPolicy) => ((encodeGeminiRequest(request(part), context(GEMINI_PROFILE, policy)) as { contents: { parts: unknown[] }[] }).contents[0]!.parts[0]),
  xai: (part: InputContentPart, policy?: FidelityPolicy) => ((encodeXaiResponsesRequest(request(part), context(XAI_RESPONSES_PROFILE, policy)) as { input: { content: unknown[] }[] }).input[0]!.content[0]),
};
const file = (mediaType: string, data = PDF): Extract<InputContentPart, { type: 'input_file' }> => ({ type: 'input_file', source: { type: 'base64', mediaType, data } });

describe('inline file input', () => {


  it('decodes a public Chat document URL to a canonical URL file, typed a PDF by its name or path', () => {
    const [part] = userParts(decodeChatSdkRequest(decodeChatRequest({
      model: 'm', messages: [{ role: 'user', content: [{ type: 'file', file: { file_data: 'https://files.test/report.pdf' } }] }],
    }).request));
    assert.deepEqual(part, { type: 'input_file', source: { type: 'url', url: 'https://files.test/report.pdf', mediaType: 'application/pdf' } });
    assert.deepEqual(upstream.responses(part), { type: 'input_file', file_url: 'https://files.test/report.pdf' });
    assert.deepEqual(upstream.anthropic(part), { type: 'document', source: { type: 'url', url: 'https://files.test/report.pdf' } });
  });

  it('decodes Messages URL and plain-text documents, and refuses document sources and fields it does not carry', () => {
    const url = decodeCompiledAnthropicRequest(messages({ type: 'document', source: { type: 'url', url: 'https://files.test/report.pdf' } }));
    assert.deepEqual(userParts(url), [{ type: 'input_file', source: { type: 'url', url: 'https://files.test/report.pdf', mediaType: 'application/pdf' } }]);
    // A plain-text document is its UTF-8 bytes, and reaches Anthropic as the same text.
    const text = decodeCompiledAnthropicRequest(messages({ type: 'document', title: 'notes.txt', source: { type: 'text', media_type: 'text/plain', data: 'Grüße ✓' } }));
    const [part] = userParts(text);
    assert.deepEqual(part, { type: 'input_file', filename: 'notes.txt', source: { type: 'base64', mediaType: 'text/plain', data: 'R3LDvMOfZSDinJM=' } });
    assert.deepEqual(upstream.anthropic(part), { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'Grüße ✓' }, title: 'notes.txt' });
    assert.deepEqual(upstream.responses(part), { type: 'input_file', file_data: 'data:text/plain;base64,R3LDvMOfZSDinJM=', filename: 'notes.txt' });
    const decode = (document: Record<string, unknown>) => decodeCompiledAnthropicRequest(messages({ type: 'document', ...document }));
    assert.throws(() => decode({ source: { type: 'text', media_type: 'text/csv', data: 'a,b' } }), /media_type: expected "text\/plain"/);
    // An uploaded document is Anthropic's own file reference; file-reference.test.ts covers where it may go.
    assert.deepEqual(userParts(decode({ source: { type: 'file', file_id: 'file_1' } })), [{ type: 'input_file', source: { type: 'file_id', fileId: 'file_1', provider: 'anthropic', mediaType: 'application/pdf' } }]);
    assert.throws(() => decode({ source: { type: 'base64', media_type: 'application/pdf', data: PDF }, page_range: '1-2' }), /page_range: parameter is not installed/);
    // Image blocks keep their own sources.
    assert.throws(() => decodeCompiledAnthropicRequest(messages({ type: 'image', source: { type: 'text', media_type: 'text/plain', data: 'Hello' } })), /source: expected/);
  });


  it('encodes a canonical PDF as each upstream document part', () => {
    assert.deepEqual(upstream.anthropic(pdf), { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: PDF }, title: 'report.pdf' });
    assert.deepEqual(upstream.chat(pdf), { type: 'file', file: { filename: 'report.pdf', file_data: `data:application/pdf;base64,${PDF}` } });
    assert.deepEqual(upstream.responses(pdf), { type: 'input_file', file_data: `data:application/pdf;base64,${PDF}`, filename: 'report.pdf' });
    assert.deepEqual(upstream.gemini(pdf), { inlineData: { mimeType: 'application/pdf', data: PDF } });
    // xAI's schema takes bare base64 with the type beside it, not a data URL.
    assert.deepEqual(upstream.xai(pdf), { type: 'input_file', file_data: PDF, mime_type: 'application/pdf', filename: 'report.pdf' });
  });


  it('leaves out PDF detail under best effort and refuses it under strict, on upstreams with no reviewed document detail field', () => {
    const part = file('application/pdf');
    for (const encode of [upstream.anthropic, upstream.chat, upstream.gemini, upstream.xai]) {
      assert.throws(() => encode({ ...part, detail: 'low' }, 'strict'), (error) => error instanceof FidelityError
        && error.issues.some((issue) => issue.path === '$.input[0].content[0].detail' && issue.feature === 'PDF detail'));
      assert.deepEqual(encode({ ...part, detail: 'low' }, 'best_effort'), encode(part));
      assert.deepEqual(encode({ ...part, detail: 'auto' }), encode(part));
    }
  });


  it('keeps the media type of a Chat SDK URL file, so an image URL is sent as an image', () => {
    const [part] = userParts(decodeChatSdkRequest({
      model: 'm', messages: [{ role: 'user', content: [{ type: 'file', source: { type: 'url', url: 'https://example.test/asset', mediaType: 'image/png' } }] }],
    }));
    assert.deepEqual(part, { type: 'input_file', source: { type: 'url', url: 'https://example.test/asset', mediaType: 'image/png' } });
    assert.deepEqual(upstream.chat(part), { type: 'image_url', image_url: { url: 'https://example.test/asset' } });
    assert.deepEqual(upstream.gemini(part), { fileData: { mimeType: 'image/png', fileUri: 'https://example.test/asset' } });
  });

  it('sends an image file to Responses as the image it is, including its cache breakpoint', () => {
    const image = (source: Extract<InputContentPart, { type: 'input_file' }>['source'], detail?: 'low'): InputContentPart => ({ type: 'input_file', filename: 'pixel.png', source, ...(detail ? { detail } : {}) });
    assert.deepEqual(upstream.responses(image({ type: 'base64', mediaType: ' IMAGE/PNG ', data: PIXEL }, 'low')), { type: 'input_image', image_url: `data:image/png;base64,${PIXEL}`, detail: 'low' });
    assert.deepEqual(upstream.xai(image({ type: 'base64', mediaType: 'image/png', data: PIXEL })), { type: 'input_image', image_url: `data:image/png;base64,${PIXEL}` });
    assert.deepEqual(upstream.responses(image({ type: 'url', url: 'https://files.test/pixel.png', mediaType: 'image/png' })), { type: 'input_image', image_url: 'https://files.test/pixel.png' });
    assert.deepEqual(upstream.responses(image({ type: 'file_id', fileId: 'file_1', mediaType: 'image/png' })), { type: 'input_image', file_id: 'file_1' });
    const marked = { ...file('image/png', PIXEL), promptCacheBreakpoint: { type: 'prompt_cache_breakpoint' as const } };
    const cached = { ...request(marked), promptCache: { mode: 'explicit', ttl: '30m' } } satisfies CanonicalResponseRequest;
    const policy = { mode: 'explicit', ttl: '30m', placements: ['message.input_image'], maxBreakpoints: 4 } as const;
    const body = encodeCompiledResponsesRequest(cached, context(OPENAI_RESPONSES_PROFILE), policy) as { input: { content: unknown[] }[] };
    assert.deepEqual(body.input[0]!.content[0], { type: 'input_image', image_url: `data:image/png;base64,${PIXEL}`, prompt_cache_breakpoint: { mode: 'explicit' } });
    assert.throws(() => encodeCompiledResponsesRequest(cached, context(OPENAI_RESPONSES_PROFILE), { ...policy, placements: ['message.input_text'] }), FidelityError);
  });

  it('sends image and text files as each upstream native part, and refuses what an upstream cannot carry', () => {
    const url: InputContentPart = { type: 'input_file', source: { type: 'url', url: 'https://files.test/report.pdf', mediaType: 'application/pdf' } };
    assert.deepEqual(upstream.anthropic(file('image/png', PIXEL)), { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PIXEL } });
    assert.deepEqual(upstream.chat(file('image/png', PIXEL)), { type: 'image_url', image_url: { url: `data:image/png;base64,${PIXEL}` } });
    assert.deepEqual(upstream.chat({ ...file('image/png', PIXEL), detail: 'low' }), { type: 'image_url', image_url: { url: `data:image/png;base64,${PIXEL}`, detail: 'low' } });
    assert.deepEqual(upstream.anthropic(url), { type: 'document', source: { type: 'url', url: 'https://files.test/report.pdf' } });
    // Anthropic takes UTF-8 text of any text, JSON or XML type as a plain-text document.
    for (const mediaType of ['text/plain', 'text/csv', 'text/markdown', 'application/json', 'application/vnd.api+json', 'text/plain; charset=UTF-8']) {
      assert.deepEqual(upstream.anthropic(file(mediaType, HELLO)), { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'Hello' } }, mediaType);
    }
    // Chat has no text-file part, so a text file is sent as its text.
    assert.deepEqual(upstream.chat({ ...file('text/markdown', HELLO), filename: 'notes.md' }), { type: 'text', text: '<file name="notes.md">\nHello\n</file>' });
    for (const refused of [
      () => upstream.anthropic(file('application/vnd.openxmlformats-officedocument.wordprocessingml.document')),
      () => upstream.anthropic(file('application/octet-stream')),
      () => upstream.anthropic(file('text/plain; charset=utf-16', HELLO)),
      () => upstream.anthropic(file('text/plain', '%%%')),
      () => upstream.chat(file('text/plain; charset=utf-16', HELLO)),
      () => upstream.chat(file('application/octet-stream')),
      () => upstream.chat(url),
    ]) {
      assert.throws(refused, FidelityError);
    }
  });

  it('refuses files where Anthropic takes only text instructions', () => {
    const encode = (content: InputContentPart[]) => encodeAnthropicRequest({
      model: 'm', maxOutputTokens: 16, input: [{ type: 'message', role: 'developer', content }, { type: 'message', role: 'user', content: 'Summarise.' }],
    }, context(ANTHROPIC_MESSAGES_PROFILE));
    assert.throws(() => encode([pdf]), /non-text system instruction/);
    assert.deepEqual((encode([{ type: 'input_text', text: 'Be brief.' }]) as { system: unknown }).system, [{ type: 'text', text: 'Be brief.' }]);
    // After an assistant prefill a best-effort instruction falls back to system, which still takes no file.
    const prefilled = (content: InputContentPart[]): CanonicalResponseRequest => ({ model: 'm', maxOutputTokens: 16, input: [
      { type: 'message', role: 'user', content: 'Hi.' },
      { type: 'message', role: 'assistant', content: 'Sure', assistantMessageId: 'am_1' },
      { type: 'message', role: 'developer', content },
    ] });
    const features = (content: InputContentPart[]) => analyzeAnthropicRequest(prefilled(content), ANTHROPIC_MESSAGES_PROFILE, 'best_effort').issues.map((issue) => issue.feature);
    assert.ok(features([pdf]).includes('non-text system instruction'));
    assert.ok(!features([{ type: 'input_text', text: 'Be brief.' }]).includes('non-text system instruction'));
  });
});
