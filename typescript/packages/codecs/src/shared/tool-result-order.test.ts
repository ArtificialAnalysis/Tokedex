import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  fidelityDecision,
  providerEgressContext,
  type CanonicalResponseRequest,
  type FidelityReport,
  type InputContentPart,
  type ProviderProfile,
} from '@tokedex/core/ir';
import { analyzeAnthropicRequest } from '../anthropic/provider/analyze-request.js';
import { ANTHROPIC_MESSAGES_PROFILE } from '../anthropic/provider/profile.js';
import { encodeAnthropicRequest } from '../anthropic/provider/encode-request.js';
import { analyzeGeminiRequest } from '../google/provider/analyze-request.js';
import { encodeGeminiRequest } from '../google/provider/encode-request.js';
import { GEMINI_PROFILE } from '../google/provider/profile.js';
import { analyzeOpenAiChatRequest } from '../openai-chat/provider/analyze-request.js';
import { encodeOpenAiChatRequest } from '../openai-chat/provider/encode-request.js';
import { OPENAI_CHAT_PROFILE } from '../openai-chat/provider/profile.js';
import { analyzeResponsesRequest } from '../responses/provider/analyze-request.js';
import { encodeResponsesRequest } from '../responses/provider/encode-request.js';
import { OPENAI_RESPONSES_PROFILE } from '../responses/provider/profile.js';
import { analyzeXaiResponsesRequest, encodeXaiResponsesRequest, XAI_RESPONSES_PROFILE } from '../responses/xai.js';
import { textFollowsAttachment, wholeToolResultPaths } from './tool-result-order.js';

// Every upstream reads a tool result's text and files in the order the tool
// returned them, whatever its wire does with text beside attachments.

const marker = (code: string) => Buffer.from(`%PDF ${code}`).toString('base64');
const text = (code: string): InputContentPart => ({ type: 'input_text', text: `<${code}>` });
const pdf = (code: string): InputContentPart => ({ type: 'input_file', source: { type: 'base64', mediaType: 'application/pdf', data: marker(code) } });
// Gemini replays a call with its thought signature, which Anthropic refuses.
const history = (output: InputContentPart[], profile?: ProviderProfile): CanonicalResponseRequest => ({
  model: 'm',
  input: [
    { type: 'message', role: 'user', content: 'Fetch the audit data.' },
    { type: 'function_call', assistantMessageId: 'am_1', callId: 'call_1', callIdSource: 'provider', name: 'fetch_docs', arguments: '{}',
      ...(profile === GEMINI_PROFILE ? { providerState: [{ type: 'google.thought_signature', signature: 'sig', encoding: 'base64' }] } : {}) },
    { type: 'function_call_output', callId: 'call_1', name: 'fetch_docs', output },
  ],
});

/** The order a codec's body sends each text and file marker in. */
function readingOrder(body: unknown, codes: readonly string[]): string {
  const wire = JSON.stringify(body);
  return codes
    .map((code) => [code, Math.max(wire.indexOf(`<${code}>`), wire.indexOf(marker(code)))] as const)
    .filter(([, at]) => at >= 0)
    .sort((a, b) => a[1] - b[1])
    .map(([code]) => code)
    .join('');
}

const codecs: readonly [string, ProviderProfile, (request: CanonicalResponseRequest) => FidelityReport, (request: CanonicalResponseRequest, context: ReturnType<typeof providerEgressContext>) => unknown][] = [
  ['OpenAI Chat', OPENAI_CHAT_PROFILE, (request) => analyzeOpenAiChatRequest(request, OPENAI_CHAT_PROFILE, 'strict'), encodeOpenAiChatRequest],
  ['Gemini', GEMINI_PROFILE, (request) => analyzeGeminiRequest(request, GEMINI_PROFILE, 'strict'), encodeGeminiRequest],
  ['Anthropic', ANTHROPIC_MESSAGES_PROFILE, (request) => analyzeAnthropicRequest(request, ANTHROPIC_MESSAGES_PROFILE, 'strict'), encodeAnthropicRequest],
  ['OpenAI Responses', OPENAI_RESPONSES_PROFILE, (request) => analyzeResponsesRequest(request, OPENAI_RESPONSES_PROFILE, 'strict'), encodeResponsesRequest],
  ['xAI Responses', XAI_RESPONSES_PROFILE, (request) => analyzeXaiResponsesRequest(request, XAI_RESPONSES_PROFILE, 'strict'), encodeXaiResponsesRequest],
];

function encodeStrict(request: CanonicalResponseRequest, profile: ProviderProfile, analyze: (request: CanonicalResponseRequest) => FidelityReport, encode: (request: CanonicalResponseRequest, context: ReturnType<typeof providerEgressContext>) => unknown) {
  const report = analyze(request);
  assert.notEqual(report.fidelity, 'unsupported', JSON.stringify(report.issues));
  return { report, body: encode(request, providerEgressContext(profile, 'https://provider.test/v1', undefined, fidelityDecision(profile, report, 'strict'), 1024)) };
}

describe('tool-result order', () => {

  it('keeps an interleaved result and the same parts with the text first distinguishable', () => {
    for (const [name, profile, analyze, encode] of codecs) {
      const interleaved = encodeStrict(history([text('A'), pdf('B'), text('C')], profile), profile, analyze, encode).body;
      const collapsed = encodeStrict(history([text('A'), text('C'), pdf('B')], profile), profile, analyze, encode).body;
      assert.notDeepEqual(interleaved, collapsed, name);
      assert.equal(readingOrder(collapsed, ['A', 'B', 'C']), 'ACB', name);
    }
  });

  it('moves a result whole only when text follows an attachment', () => {
    assert.equal(textFollowsAttachment('text'), false);
    assert.equal(textFollowsAttachment([text('A'), text('B')]), false);
    assert.equal(textFollowsAttachment([text('A'), pdf('B'), pdf('C')]), false);
    assert.equal(textFollowsAttachment([pdf('A'), text('B')]), true);
    assert.equal(textFollowsAttachment([pdf('A'), { type: 'input_text', text: '' }]), false);
    assert.equal(textFollowsAttachment([text('A'), pdf('B'), text('C')]), true);
    const request = { ...history([pdf('A'), text('B')]), instructions: [{ type: 'function_call_output', callId: 'call_0', output: [text('A'), pdf('B'), text('C')] }] } as CanonicalResponseRequest;
    assert.deepEqual(wholeToolResultPaths(request), ['$.instructions[0].output', '$.input[2].output']);
  });
});
