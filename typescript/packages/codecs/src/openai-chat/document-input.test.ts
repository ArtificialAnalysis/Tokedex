import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { CanonicalResponseRequest, InputContentPart, ProviderProfile } from '@tokedex/core/ir';
import { analyzeOpenAiChatRequest } from './provider/analyze-request.js';
import { OPENAI_CHAT_PROFILE } from './provider/profile.js';

// A host's reviewed file authority says whether it reads documents as Chat
// file parts, which then need no image input.

const PDF: InputContentPart = { type: 'input_file', filename: 'report.pdf', source: { type: 'base64', mediaType: 'application/pdf', data: 'JVBERi0xLjQ=' } };
const TEXT_ONLY: ProviderProfile = { ...OPENAI_CHAT_PROFILE, id: 'host:openai-chat', capabilities: { ...OPENAI_CHAT_PROFILE.capabilities, multimodal: 'unsupported' } };

function withDocuments(count: number): CanonicalResponseRequest {
  return {
    model: 'host-model',
    instructions: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Be brief.' }, PDF] }],
    input: Array.from({ length: count }, (_, index) => ({ type: 'message' as const, role: 'user' as const, content: [{ type: 'input_text' as const, text: `turn ${index}` }, PDF] })),
  };
}

describe('OpenAI Chat document input conventions', () => {
  it('lets a native host take a PDF without vision, while an image still needs it', () => {
    assert.equal(analyzeOpenAiChatRequest(withDocuments(1), TEXT_ONLY, 'strict', { documentInput: 'native' }).fidelity, 'native');
    assert.equal(analyzeOpenAiChatRequest(withDocuments(1), TEXT_ONLY, 'strict').fidelity, 'unsupported');
    const image: CanonicalResponseRequest = { model: 'host-model', input: [{ type: 'message', role: 'user', content: [{ type: 'input_file', source: { type: 'base64', mediaType: 'image/png', data: 'iVBORw0KGgo=' } }] }] };
    assert.equal(analyzeOpenAiChatRequest(image, TEXT_ONLY, 'strict', { documentInput: 'native' }).fidelity, 'unsupported');
  });

  it('refuses a document that asks for citations under strict, which no Chat host returns, and best effort sends it without them', () => {
    const cited: CanonicalResponseRequest = { model: 'host-model', input: [{ type: 'message', role: 'user', content: [
      { ...PDF, extensions: { 'anthropic.messages': { citations: { enabled: true } } } },
      { type: 'input_text', text: 'Quote it.' },
    ] }] };
    const refused = analyzeOpenAiChatRequest(cited, TEXT_ONLY, 'strict', { documentInput: 'native' });
    assert.equal(refused.fidelity, 'unsupported');
    assert.ok(refused.issues.some((issue) => issue.code === 'provider.degradation.openai.document_citations_omitted' && issue.path === '$.input'), JSON.stringify(refused.issues));
    const served = analyzeOpenAiChatRequest(cited, TEXT_ONLY, 'best_effort', { documentInput: 'native' });
    assert.equal(served.fidelity, 'lossy_transform');
    assert.deepEqual(served.degradations.map(({ code, path }) => ({ code, path })), [{ code: 'provider.degradation.openai.document_citations_omitted', path: '$.input' }]);
  });
});
