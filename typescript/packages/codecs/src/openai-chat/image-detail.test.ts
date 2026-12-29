import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  FidelityError,
  fidelityDecision,
  fidelityReport,
  providerEgressContext,
  type CanonicalResponseRequest,
  type ProviderProfile,
} from '@tokedex/core/ir';
import { analyzeAnthropicRequest } from '../anthropic/provider/analyze-request.js';
import { ANTHROPIC_MESSAGES_PROFILE } from '../anthropic/provider/profile.js';
import { analyzeGeminiRequest } from '../google/provider/analyze-request.js';
import { GEMINI_PROFILE } from '../google/provider/profile.js';
import { encodeResponsesRequest } from '../responses/provider/encode-request.js';
import { OPENAI_RESPONSES_PROFILE } from '../responses/provider/profile.js';
import { analyzeXaiResponsesRequest, XAI_RESPONSES_PROFILE } from '../responses/xai.js';
import { decodeChatSdkRequest } from './sdk/decode-request.js';
import { decodeRequest } from './decode-request.js';
import { analyzeOpenAiChatRequest } from './provider/analyze-request.js';
import { encodeOpenAiChatRequest } from './provider/encode-request.js';
import { OPENAI_CHAT_PROFILE } from './provider/profile.js';
import type { OpenAiChatHostConventions } from './provider/host-conventions.js';

// An image's `detail` is a processing control the caller chose: every value
// OpenAI documents reaches OpenAI as sent, and a target not reviewed for
// "original" is refused it rather than sent the image at another detail.

const IMAGE_URL = 'data:image/png;base64,iVBORw0KGgo=';
const context = (profile: ProviderProfile) => providerEgressContext(profile, 'https://provider.test/v1', undefined, fidelityDecision(profile, fidelityReport()), 1024);

function chatIngress(detail: string): CanonicalResponseRequest {
  return decodeChatSdkRequest(decodeRequest({
    model: 'm',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'colour?' }, { type: 'image_url', image_url: { url: IMAGE_URL, detail } }] }],
  }).request);
}

function chatEgressImage(request: CanonicalResponseRequest, conventions: OpenAiChatHostConventions): unknown {
  const body = encodeOpenAiChatRequest(request, context(OPENAI_CHAT_PROFILE), conventions) as { messages: { content: unknown[] }[] };
  return body.messages[0]!.content[1];
}

describe('Chat image detail', () => {
  it('carries every detail from Chat ingress to OpenAI Chat and Responses unchanged', () => {
    for (const detail of ['auto', 'low', 'high', 'original']) {
      const request = chatIngress(detail);
      assert.deepEqual(chatEgressImage(request, { imageDetailOriginal: true }), { type: 'image_url', image_url: { url: IMAGE_URL, detail } }, detail);
      const responses = encodeResponsesRequest(request, context(OPENAI_RESPONSES_PROFILE)) as { input: { content: unknown[] }[] };
      assert.deepEqual(responses.input[0]!.content[1], { type: 'input_image', image_url: IMAGE_URL, detail }, detail);
      assert.equal(analyzeOpenAiChatRequest(request, OPENAI_CHAT_PROFILE, 'strict', { imageDetailOriginal: true }).fidelity, 'native', detail);
    }
  });

  it('refuses original detail, under either policy, to a Chat host not reviewed for it, and sends the other values', () => {
    for (const detail of ['auto', 'low', 'high']) {
      assert.deepEqual(chatEgressImage(chatIngress(detail), {}), { type: 'image_url', image_url: { url: IMAGE_URL, detail } }, detail);
    }
    const request = chatIngress('original');
    for (const policy of ['strict', 'best_effort'] as const) {
      const analysis = analyzeOpenAiChatRequest(request, OPENAI_CHAT_PROFILE, policy, {});
      assert.equal(analysis.fidelity, 'unsupported', policy);
      assert.deepEqual(analysis.issues.map(({ path, feature }) => ({ path, feature })), [{ path: '$.input[0].content[1].detail', feature: 'original image detail' }], policy);
    }
    assert.throws(() => chatEgressImage(request, {}), (error: unknown) => error instanceof FidelityError
      && error.issues.some((issue) => issue.path === '$.input[0].content[1].detail'));
  });

  it('refuses original detail to Anthropic, Gemini and xAI under either policy', () => {
    const analyses = {
      anthropic: (request: CanonicalResponseRequest, policy: 'strict' | 'best_effort') => analyzeAnthropicRequest(request, ANTHROPIC_MESSAGES_PROFILE, policy),
      gemini: (request: CanonicalResponseRequest, policy: 'strict' | 'best_effort') => analyzeGeminiRequest(request, GEMINI_PROFILE, policy),
      xai: (request: CanonicalResponseRequest, policy: 'strict' | 'best_effort') => analyzeXaiResponsesRequest(request, XAI_RESPONSES_PROFILE, policy),
    };
    const toolResult: CanonicalResponseRequest = { model: 'm', input: [
      { type: 'function_call', assistantMessageId: 'am_1', callId: 'call_1', callIdSource: 'provider', name: 'look', arguments: '{}' },
      { type: 'function_call_output', callId: 'call_1', output: [{ type: 'input_image', source: { type: 'url', url: 'https://example.test/a.png' }, detail: 'original' }] },
    ] };
    for (const [target, analyze] of Object.entries(analyses)) {
      for (const policy of ['strict', 'best_effort'] as const) {
        const analysis = analyze(chatIngress('original'), policy);
        assert.equal(analysis.fidelity, 'unsupported', `${target} ${policy}`);
        assert.ok(analysis.issues.some((issue) => issue.path === '$.input[0].content[1].detail' && issue.feature === 'original image detail'), `${target} ${policy}`);
        assert.ok(analyze(toolResult, policy).issues.some((issue) => issue.path === '$.input[1].output[0].detail'), `${target} ${policy} tool result`);
      }
      for (const detail of ['auto', 'low', 'high']) {
        assert.ok(!analyze(chatIngress(detail), 'strict').issues.some((issue) => issue.feature === 'original image detail'), `${target} ${detail}`);
      }
    }
  });

});
