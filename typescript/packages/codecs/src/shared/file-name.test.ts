import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  fidelityDecision,
  fidelityReport,
  providerEgressContext,
  type CanonicalResponseRequest,
  type FidelityIssue,
  type FidelityPolicy,
  type InputContentPart,
  type ProviderProfile,
} from '@tokedex/core/ir';
import { analyzeAnthropicRequest } from '../anthropic/provider/analyze-request.js';
import { ANTHROPIC_MESSAGES_PROFILE } from '../anthropic/provider/profile.js';
import { encodeAnthropicRequest } from '../anthropic/provider/encode-request.js';
import { analyzeGeminiRequest } from '../google/provider/analyze-request.js';
import { analyzeOpenAiChatRequest } from '../openai-chat/provider/analyze-request.js';
import { encodeOpenAiChatRequest } from '../openai-chat/provider/encode-request.js';
import { OPENAI_CHAT_PROFILE } from '../openai-chat/provider/profile.js';
import { analyzeResponsesRequest } from '../responses/provider/analyze-request.js';
import { encodeResponsesRequest } from '../responses/provider/encode-request.js';
import { OPENAI_RESPONSES_PROFILE } from '../responses/provider/profile.js';
import { analyzeXaiResponsesRequest, encodeXaiResponsesRequest, XAI_RESPONSES_PROFILE } from '../responses/xai.js';

// A name the target has no field for is dropped and disclosed, and the file
// is served under either policy.

const PDF = 'JVBERi0=';
const PNG = 'iVBORw0KGgo=';
const context = (profile: ProviderProfile) => providerEgressContext(profile, 'https://provider.test/v1', undefined, fidelityDecision(profile, fidelityReport()), 1024);
const userContent = (...content: InputContentPart[]): CanonicalResponseRequest => ({ model: 'm', maxOutputTokens: 64, input: [{ type: 'message', role: 'user', content }] });
const urlPdf = (filename: string | null = 'report.pdf'): InputContentPart => ({ type: 'input_file', source: { type: 'url', url: 'https://example.test/report.pdf', mediaType: 'application/pdf' }, filename });
const idPdf: InputContentPart = { type: 'input_file', source: { type: 'file_id', fileId: 'file_1' }, filename: 'upload.pdf' };
const inlinePdf: InputContentPart = { type: 'input_file', source: { type: 'base64', mediaType: 'application/pdf', data: PDF }, filename: 'inline.pdf' };
const imageFile: InputContentPart = { type: 'input_file', source: { type: 'base64', mediaType: 'image/png', data: PNG }, filename: 'chart.png' };

type Analyze = (request: CanonicalResponseRequest, policy: FidelityPolicy) => { readonly fidelity: string; readonly issues: readonly FidelityIssue[] };
const ANALYSES: Record<string, Analyze> = {
  responses: (request, policy) => analyzeResponsesRequest(request, OPENAI_RESPONSES_PROFILE, policy),
  xai: (request, policy) => analyzeXaiResponsesRequest(request, undefined, policy),
  chat: (request, policy) => analyzeOpenAiChatRequest(request, OPENAI_CHAT_PROFILE, policy),
  anthropic: (request, policy) => analyzeAnthropicRequest(request, ANTHROPIC_MESSAGES_PROFILE, policy),
  gemini: (request, policy) => analyzeGeminiRequest(request, undefined, policy),
};

function nameIssues(target: string, request: CanonicalResponseRequest, policy: FidelityPolicy = 'strict'): FidelityIssue[] {
  return ANALYSES[target]!(request, policy).issues.filter((issue) => issue.feature === 'file name');
}

describe('omitted file names', () => {
  it('reports a name sent beside a URL or file ID to the Responses API, under either policy, and sends the file', () => {
    for (const target of ['responses', 'xai']) {
      for (const policy of ['strict', 'best_effort'] as const) {
        const analysis = ANALYSES[target]!(userContent(urlPdf()), policy);
        assert.notEqual(analysis.fidelity, 'unsupported', `${target} ${policy}`);
        assert.deepEqual(nameIssues(target, userContent(urlPdf()), policy), [{
          code: 'provider.openai.file_name_omitted',
          path: '$.input[0].content[0].filename',
          feature: 'file name',
          fidelity: 'native',
          reason: 'The Responses API takes a file name only beside inline bytes, and sends an image file as an image, so one file is sent without its name.',
        }], `${target} ${policy}`);
      }
      assert.equal(nameIssues(target, userContent(idPdf)).length, 1, `${target} file ID`);
      assert.equal(nameIssues(target, userContent(imageFile)).length, 1, `${target} image file`);
      assert.deepEqual(nameIssues(target, userContent(inlinePdf)), [], `${target} inline`);
    }
    const body = encodeResponsesRequest(userContent(urlPdf()), context(OPENAI_RESPONSES_PROFILE)) as { input: { content: unknown[] }[] };
    assert.deepEqual(body.input[0]!.content[0], { type: 'input_file', file_url: 'https://example.test/report.pdf' });
    const xai = encodeXaiResponsesRequest(userContent(urlPdf()), context(XAI_RESPONSES_PROFILE)) as { input: { content: unknown[] }[] };
    assert.deepEqual(xai.input[0]!.content[0], { type: 'input_file', file_url: 'https://example.test/report.pdf' });
  });


  it('reports an image file sent to Chat or Anthropic as an image, and keeps a document name', () => {
    for (const target of ['chat', 'anthropic']) {
      assert.deepEqual(nameIssues(target, userContent(imageFile)).map((issue) => issue.fidelity), ['native'], target);
      assert.notEqual(ANALYSES[target]!(userContent(imageFile), 'strict').fidelity, 'unsupported', target);
      assert.deepEqual(nameIssues(target, userContent(inlinePdf)), [], `${target} inline PDF`);
    }
    assert.equal(nameIssues('chat', userContent(imageFile))[0]!.code, 'provider.openai.file_name_omitted');
    assert.equal(nameIssues('anthropic', userContent(imageFile))[0]!.code, 'provider.anthropic.file_name_omitted');
    assert.deepEqual(nameIssues('anthropic', userContent(urlPdf())), []);
    const chat = encodeOpenAiChatRequest(userContent(inlinePdf), context(OPENAI_CHAT_PROFILE)) as { messages: { content: unknown[] }[] };
    assert.deepEqual(chat.messages[0]!.content[0], { type: 'file', file: { filename: 'inline.pdf', file_data: `data:application/pdf;base64,${PDF}` } });
    const anthropic = encodeAnthropicRequest(userContent(urlPdf()), context(ANTHROPIC_MESSAGES_PROFILE)) as unknown as { messages: { content: unknown[] }[] };
    assert.deepEqual(anthropic.messages[0]!.content[0], { type: 'document', source: { type: 'url', url: 'https://example.test/report.pdf' }, title: 'report.pdf' });
  });

  it('reports every named file sent to Gemini, tool outputs included', () => {
    assert.equal(nameIssues('gemini', userContent(inlinePdf))[0]!.code, 'provider.google.file_name_omitted');
    const toolOutput: CanonicalResponseRequest = { model: 'm', input: [
      { type: 'function_call', assistantMessageId: 'am_1', callId: 'call_1', callIdSource: 'provider', name: 'fetch', arguments: '{}' },
      { type: 'function_call_output', callId: 'call_1', output: [inlinePdf] },
    ] };
    assert.deepEqual(nameIssues('gemini', toolOutput).map(({ path, fidelity }) => ({ path, fidelity })), [{ path: '$.input[1].output[0].filename', fidelity: 'native' }]);
    const instructions: CanonicalResponseRequest = { ...userContent({ type: 'input_text', text: 'summarise' }), instructions: [{ type: 'message', role: 'system', content: [inlinePdf] }] };
    assert.deepEqual(nameIssues('gemini', instructions).map((issue) => issue.path), ['$.instructions[0].content[0].filename']);
  });

  it('reports an image file a Chat tool output returns, which reaches the model as an image', () => {
    const toolOutput: CanonicalResponseRequest = { model: 'm', maxOutputTokens: 64, input: [
      { type: 'function_call', assistantMessageId: 'am_1', callId: 'call_1', callIdSource: 'provider', name: 'fetch', arguments: '{}' },
      { type: 'function_call_output', callId: 'call_1', output: [imageFile, inlinePdf] },
    ] };
    assert.notEqual(ANALYSES['chat']!(toolOutput, 'strict').fidelity, 'unsupported');
    assert.deepEqual(nameIssues('chat', toolOutput).map(({ path, fidelity }) => ({ path, fidelity })), [{ path: '$.input[1].output[0].filename', fidelity: 'native' }]);
  });


});
