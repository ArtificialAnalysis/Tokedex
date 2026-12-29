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
import { analyzeAnthropicRequest } from './provider/analyze-request.js';
import { ANTHROPIC_MESSAGES_PROFILE } from './provider/profile.js';
import { encodeAnthropicRequest } from './provider/encode-request.js';
import { decodeCompiledAnthropicRequest } from './native/decode-request.js';
import { rehydrateCompiledAnthropicRequest } from './native/rehydrate-request.js';
import { messagesWireForModel } from './messages-wire.fixtures.js';

// A Messages document's context, citations switch and content source reach
// Anthropic as the caller sent them, on the preserved lane and the canonical
// one. Other upstreams read the context as text before the document, are never
// asked for citations, and replay cited history without its citations.

const MODEL = 'claude-sonnet-fixture';
const PDF = 'JVBERi0xLjQ=';
const PNG = 'iVBORw0KGgo=';
const association = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' } as const;
// Both gateways decode Messages with their association, which admits block cache controls.
const decode = (body: unknown) => decodeCompiledAnthropicRequest(body, association);
const context = (profile: ProviderProfile, policy: FidelityPolicy = 'strict') => providerEgressContext(profile, 'https://provider.test/v1', undefined, fidelityDecision(profile, fidelityReport([], policy)), 1024);
const messages = (...content: unknown[]) => ({ model: MODEL, max_tokens: 64, messages: [{ role: 'user', content }] });
const base64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

function userContent(request: CanonicalResponseRequest): readonly InputContentPart[] {
  const [item] = Array.isArray(request.input) ? request.input : [];
  assert.ok(item?.type === 'message' && Array.isArray(item.content), 'expected one user message with parts');
  return item.content as readonly InputContentPart[];
}

const anthropicMessages = (request: CanonicalResponseRequest) => (encodeAnthropicRequest(request, context(ANTHROPIC_MESSAGES_PROFILE), messagesWireForModel(MODEL)) as { messages: { content: unknown[] }[] }).messages;

type Analyze = (request: CanonicalResponseRequest, policy?: FidelityPolicy) => { readonly fidelity: string; readonly issues: readonly FidelityIssue[] };
const OTHERS: Record<string, { analyze: Analyze; content: (request: CanonicalResponseRequest, policy?: FidelityPolicy) => unknown; code: string }> = {
  chat: {
    analyze: (request, policy) => analyzeOpenAiChatRequest(request, OPENAI_CHAT_PROFILE, policy),
    content: (request, policy) => (encodeOpenAiChatRequest(request, context(OPENAI_CHAT_PROFILE, policy)) as { messages: { content: unknown }[] }).messages[0]!.content,
    code: 'provider.openai',
  },
  responses: {
    analyze: (request, policy) => analyzeResponsesRequest(request, OPENAI_RESPONSES_PROFILE, policy),
    content: (request, policy) => (encodeResponsesRequest(request, context(OPENAI_RESPONSES_PROFILE, policy)) as { input: { content: unknown }[] }).input[0]!.content,
    code: 'provider.openai',
  },
  xai: {
    analyze: (request, policy) => analyzeXaiResponsesRequest(request, undefined, policy),
    content: (request, policy) => (encodeXaiResponsesRequest(request, context(XAI_RESPONSES_PROFILE, policy)) as { input: { content: unknown }[] }).input[0]!.content,
    code: 'provider.openai',
  },
  gemini: {
    analyze: (request, policy) => analyzeGeminiRequest(request, undefined, policy),
    content: (request, policy) => (encodeGeminiRequest(request, context(GEMINI_PROFILE, policy)) as { contents: { parts: unknown }[] }).contents[0]!.parts,
    code: 'provider.google',
  },
};

const pdfDocument = { type: 'document', title: 'report.pdf', context: 'Q3 board pack', citations: { enabled: true }, source: { type: 'base64', media_type: 'application/pdf', data: PDF } };
const handbook = {
  type: 'document', title: 'Handbook', context: 'HR policy', citations: { enabled: true }, cache_control: { type: 'ephemeral' },
  source: { type: 'content', content: [{ type: 'text', text: 'Leave: 25 days.' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }, { type: 'text', text: 'Remote: 2 days.' }] },
};
const citation = { type: 'content_block_location', cited_text: 'Leave: 25 days.', document_index: 0, document_title: 'Handbook', start_block_index: 0, end_block_index: 1 };

describe('Messages document fields', () => {
  it('carries a document\'s context and citations switch on its part, and sends them back to Anthropic', () => {
    const decoded = decode(messages(pdfDocument));
    assert.deepEqual(userContent(decoded), [{
      type: 'input_file', source: { type: 'base64', mediaType: 'application/pdf', data: PDF }, filename: 'report.pdf',
      extensions: { 'anthropic.messages': { context: 'Q3 board pack', citations: { enabled: true } } },
    }]);
    assert.deepEqual(anthropicMessages(decoded)[0]!.content, [pdfDocument]);
    const text = { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'Hello' }, context: 'notes', citations: { enabled: false } };
    assert.deepEqual(anthropicMessages(decode(messages(text)))[0]!.content, [text]);
    assert.equal(analyzeAnthropicRequest(decoded, ANTHROPIC_MESSAGES_PROFILE, 'strict', messagesWireForModel(MODEL)).fidelity, 'native');
    for (const [fields, refusal] of [
      [{ citations: { enabled: 'yes' } }, /citations\.enabled: expected a boolean/],
      [{ citations: { enabled: true, mode: 'strict' } }, /citations\.mode: parameter is not installed/],
      [{ context: 5 }, /context: expected a string/],
    ] as const) {
      assert.throws(() => decode(messages({ ...pdfDocument, ...fields })), refusal);
    }
  });

  it('decodes a content-source document as its blocks in order, and sends Anthropic the one document back', () => {
    const decoded = decode(messages({ type: 'text', text: 'Summarise.' }, handbook));
    const parts = userContent(decoded);
    assert.deepEqual(parts.map((part) => part.type), ['input_text', 'input_file', 'input_image', 'input_file']);
    assert.deepEqual(parts[1], {
      type: 'input_file', source: { type: 'base64', mediaType: 'text/plain', data: base64('Leave: 25 days.') }, filename: 'Handbook',
      extensions: { 'anthropic.messages': { contentSource: { block: 0, blocks: 3 }, context: 'HR policy', citations: { enabled: true }, title: 'Handbook' } },
    });
    assert.deepEqual(parts[2], { type: 'input_image', source: { type: 'base64', mediaType: 'image/png', data: PNG }, extensions: { 'anthropic.messages': { contentSource: { block: 1, blocks: 3 } } } });
    assert.deepEqual((parts[3] as { promptCacheBreakpoint?: unknown }).promptCacheBreakpoint, { type: 'prompt_cache_breakpoint' });
    assert.deepEqual(anthropicMessages(decoded)[0]!.content, [{ type: 'text', text: 'Summarise.' }, handbook]);
    const plain = { type: 'document', source: { type: 'content', content: 'Leave: 25 days.' } };
    assert.deepEqual(anthropicMessages(decode(messages(plain)))[0]!.content, [plain]);
    // Once a block is missing, each remaining part is sent as its own block.
    const broken: CanonicalResponseRequest = { ...decoded, input: [{ type: 'message', role: 'user', content: [parts[1], parts[3]!] }] };
    assert.deepEqual(anthropicMessages(broken)[0]!.content.map((block) => (block as { type: string }).type), ['document', 'document']);
    for (const [content, refusal] of [
      [[], /content: expected a string or a non-empty array/],
      [[{ type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'x' } }], /content\[0\]: expected a text or image block/],
      [[{ type: 'text', text: 'x', cache_control: { type: 'ephemeral' } }], /content\[0\]\.cache_control: parameter is not installed/],
    ] as const) {
      assert.throws(() => decode(messages({ type: 'document', source: { type: 'content', content } })), refusal);
    }
  });

  it('replays a same-native body with document fields and cited history verbatim, and the canonical lane sends the same blocks', () => {
    const body = {
      model: MODEL, max_tokens: 64,
      messages: [
        { role: 'user', content: [handbook, { type: 'text', text: 'What is the leave policy?' }] },
        { role: 'assistant', content: [{ type: 'text', text: '25 days.', citations: [citation] }] },
        { role: 'user', content: [{ type: 'text', text: 'And remote work?' }] },
      ],
    };
    const preserved = decode(body);
    assert.deepEqual(rehydrateCompiledAnthropicRequest(preserved, association, MODEL, undefined, messagesWireForModel(MODEL)), body);
    assert.equal(analyzeAnthropicRequest(preserved, ANTHROPIC_MESSAGES_PROFILE, 'strict', messagesWireForModel(MODEL)).fidelity, 'native');
    assert.deepEqual(anthropicMessages(decode(body)), body.messages);
    // A changed canonical request is no longer the body it preserves.
    assert.throws(() => rehydrateCompiledAnthropicRequest({ ...preserved, temperature: 0.2 }, association, MODEL), /integrity/);
  });

  it('sends a document\'s context to every other upstream as text just before it, disclosed once', () => {
    const { citations: _citations, ...document } = pdfDocument;
    const decoded = decode(messages(document, { ...document, context: 'Q4 board pack' }));
    const expected: Record<string, unknown> = {
      chat: [{ type: 'text', text: 'Q3 board pack' }, { type: 'file', file: { filename: 'report.pdf', file_data: `data:application/pdf;base64,${PDF}` } }],
      responses: [{ type: 'input_text', text: 'Q3 board pack' }, { type: 'input_file', file_data: `data:application/pdf;base64,${PDF}`, filename: 'report.pdf' }],
      xai: [{ type: 'input_text', text: 'Q3 board pack' }, { type: 'input_file', file_data: PDF, mime_type: 'application/pdf', filename: 'report.pdf' }],
      gemini: [{ text: 'Q3 board pack' }, { inlineData: { mimeType: 'application/pdf', data: PDF } }],
    };
    for (const [target, { analyze, content, code }] of Object.entries(OTHERS)) {
      assert.deepEqual((content(decoded) as unknown[]).slice(0, 2), expected[target], target);
      const analysis = analyze(decoded, 'strict');
      assert.notEqual(analysis.fidelity, 'unsupported', target);
      assert.deepEqual(analysis.issues.filter((issue) => issue.feature === 'document context'), [{
        code: `${code}.document_context_inlined`, path: '$.input[0].content[0].extensions.anthropic.messages.context', feature: 'document context', fidelity: 'lossless_transform',
        reason: `${target === 'gemini' ? 'Gemini' : target === 'chat' ? 'Chat Completions' : 'The Responses API'} has no document context field, so 2 documents' contexts are sent as text just before the document.`,
      }], target);
    }
  });

  it('never asks another upstream for citations into a document: strict refuses, best effort omits them and says so', () => {
    const cited = decode(messages(pdfDocument, { ...pdfDocument, context: 'Q4 board pack' }));
    const uncited = decode(messages({ ...pdfDocument, citations: { enabled: false } }));
    for (const [target, { analyze, content, code }] of Object.entries(OTHERS)) {
      const degradationCode = `${code.replace('provider.', 'provider.degradation.')}.document_citations_omitted`;
      const strict = analyze(cited, 'strict');
      assert.equal(strict.fidelity, 'unsupported', target);
      assert.deepEqual(strict.issues.filter((issue) => issue.feature === 'document citations').map(({ code: issueCode, path, relatedPaths, reason }) => ({ code: issueCode, path, relatedPaths, reason })), [{
        code: degradationCode, path: '$.input',
        relatedPaths: ['$.input[0].content[0].extensions.anthropic.messages.citations', '$.input[0].content[1].extensions.anthropic.messages.citations'],
        reason: `2 documents ask for citations, which only an Anthropic Messages upstream returns; ${target === 'gemini' ? 'Gemini' : target === 'chat' ? 'Chat Completions' : 'The Responses API'} cannot.`,
      }], target);
      const lenient = analyze(cited, 'best_effort') as ReturnType<Analyze> & { readonly degradations: readonly { readonly code: string; readonly path: string; readonly action: string }[] };
      assert.equal(lenient.fidelity, 'lossy_transform', target);
      assert.deepEqual(lenient.issues.filter((issue) => issue.feature === 'document citations'), [], target);
      assert.deepEqual(lenient.degradations.map(({ code: lossCode, path, action }) => ({ code: lossCode, path, action })), [{ code: degradationCode, path: '$.input', action: 'omit' }], target);
      // The documents go as they would without the switch.
      assert.deepEqual(content(cited, 'best_effort'), content(decode(messages({ ...pdfDocument, citations: { enabled: false } }, { ...pdfDocument, citations: { enabled: false }, context: 'Q4 board pack' }))), target);
      assert.notEqual(analyze(uncited).fidelity, 'unsupported', target);
    }
  });

  it('replays cited assistant text to other upstreams without its citations, disclosed once', () => {
    const decoded = decode({
      model: MODEL, max_tokens: 64,
      messages: [
        { role: 'user', content: 'What is the leave policy?' },
        { role: 'assistant', content: [{ type: 'text', text: '25 days. ', citations: [citation] }, { type: 'text', text: 'Remote: 2 days.', citations: [{ ...citation, cited_text: 'Remote: 2 days.' }] }] },
        { role: 'user', content: 'Thanks.' },
      ],
    });
    assert.deepEqual(Array.isArray(decoded.input) && decoded.input[1]?.type === 'message' ? decoded.input[1].content : undefined, [
      { type: 'output_text', text: '25 days. ', annotations: [{ type: 'provider_citation', dialect: 'anthropic.messages', citation }] },
    ]);
    const chat = encodeOpenAiChatRequest(decoded, context(OPENAI_CHAT_PROFILE)) as { messages: unknown[] };
    assert.deepEqual(chat.messages[1], { role: 'assistant', content: '25 days. Remote: 2 days.' });
    const responses = encodeResponsesRequest(decoded, context(OPENAI_RESPONSES_PROFILE)) as { input: { content?: unknown }[] };
    assert.deepEqual(responses.input[1]!.content, [{ type: 'output_text', text: '25 days. ', annotations: [] }]);
    for (const [target, { analyze, code }] of Object.entries(OTHERS)) {
      const issues = analyze(decoded, 'strict').issues.filter((issue) => issue.feature === 'replayed citations');
      assert.deepEqual(issues.map(({ code: issueCode, path, fidelity }) => ({ code: issueCode, path, fidelity })),
        [{ code: `${code}.replayed_citations_omitted`, path: '$.input[1].content[0].annotations', fidelity: 'lossless_transform' }], target);
      assert.match(issues[0]!.reason!, /so 2 cited texts are replayed without them\.$/u, target);
    }
  });
});
