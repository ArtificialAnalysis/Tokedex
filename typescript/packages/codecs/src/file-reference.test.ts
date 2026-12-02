import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  FidelityError,
  fidelityDecision,
  fidelityReport,
  providerEgressContext,
  type BinarySource,
  type CanonicalResponseRequest,
  type InputContentPart,
  type ProviderProfile,
} from '@tokedex/core/ir';
import { analyzeAnthropicRequest, ANTHROPIC_MESSAGES_PROFILE, encodeAnthropicRequest } from './anthropic/canonical.js';
import { decodeCompiledAnthropicRequest } from './anthropic/compiled-native.js';
import { ANTHROPIC_FILES_API_BETA, withAnthropicFilesApiBeta } from './anthropic/files-api.js';
import { encodeGeminiRequest, GEMINI_PROFILE } from './google/canonical.js';
import { encodeOpenAiChatRequest, OPENAI_CHAT_PROFILE, type OpenAiChatHostConventions } from './openai-chat/provider-canonical.js';
import { encodeResponsesRequest, OPENAI_RESPONSES_PROFILE } from './responses/canonical.js';
import { encodeXaiResponsesRequest, XAI_RESPONSES_PROFILE } from './responses/xai.js';
import { carriesFileReference, FOREIGN_FILE_REFERENCE_CODE, providerFileUrlOwner, requestedFileReferences } from './shared/file-reference.js';
import { PROVIDER_FILE_URL_ORIGINS } from './shared/provider-file-url-schemes.generated.js';

// Provider-owned file references: the wire that fixes an owner sets it, each
// encoder sends only references its own provider holds, and a provider file
// URL reaches only the host that reads it.

const ASSOCIATION = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' } as const;
const context = (profile: ProviderProfile) => providerEgressContext(profile, 'https://provider.test/v1', undefined, fidelityDecision(profile, fidelityReport(), 'strict'), 1024);
const request = (...content: InputContentPart[]): CanonicalResponseRequest => ({ model: 'm', input: [{ type: 'message', role: 'user', content }] });
const fileId = (id: string, provider?: string, mediaType?: string): BinarySource => ({ type: 'file_id', fileId: id, ...(provider === undefined ? {} : { provider }), ...(mediaType === undefined ? {} : { mediaType }) });
const document = (source: BinarySource, filename?: string): InputContentPart => ({ type: 'input_file', source, ...(filename === undefined ? {} : { filename }) });
const image = (source: BinarySource): InputContentPart => ({ type: 'input_image', source });

function userParts(decoded: CanonicalResponseRequest): readonly InputContentPart[] {
  const [item] = Array.isArray(decoded.input) ? decoded.input : [];
  assert.ok(item?.type === 'message' && Array.isArray(item.content));
  return item.content;
}

const encoded = {
  chat: (part: InputContentPart, conventions: OpenAiChatHostConventions = {}) => ((encodeOpenAiChatRequest(request(part), context(OPENAI_CHAT_PROFILE), conventions) as { messages: { content: unknown[] }[] }).messages[0]!.content[0]),
  responses: (part: InputContentPart) => ((encodeResponsesRequest(request(part), context(OPENAI_RESPONSES_PROFILE)) as { input: { content: unknown[] }[] }).input[0]!.content[0]),
  xai: (part: InputContentPart) => ((encodeXaiResponsesRequest(request(part), context(XAI_RESPONSES_PROFILE)) as { input: { content: unknown[] }[] }).input[0]!.content[0]),
  anthropic: (part: InputContentPart) => ((encodeAnthropicRequest(request(part), context(ANTHROPIC_MESSAGES_PROFILE)) as { messages: { content: unknown[] }[] }).messages[0]!.content[0]),
  gemini: (part: InputContentPart) => ((encodeGeminiRequest(request(part), context(GEMINI_PROFILE)) as { contents: { parts: unknown[] }[] }).contents[0]!.parts[0]),
};

function refusedAsForeign(encode: () => unknown): void {
  assert.throws(encode, (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.code === FOREIGN_FILE_REFERENCE_CODE));
}

describe('provider file references at ingress', () => {

  it('decodes Messages image and document file sources as Anthropic-owned references, in a tool result too', () => {
    const decoded = decodeCompiledAnthropicRequest({ model: 'm', max_tokens: 16, tools: [{ name: 'fetch', input_schema: { type: 'object' } }], messages: [
      { role: 'user', content: [
        { type: 'image', source: { type: 'file', file_id: 'file_image' } },
        { type: 'document', title: 'report.pdf', source: { type: 'file', file_id: 'file_document' } },
      ] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'fetch', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'image', source: { type: 'file', file_id: 'file_result' } }] }] },
    ] });
    assert.deepEqual(userParts(decoded), [
      { type: 'input_image', source: { type: 'file_id', fileId: 'file_image', provider: 'anthropic' } },
      { type: 'input_file', filename: 'report.pdf', source: { type: 'file_id', fileId: 'file_document', provider: 'anthropic', mediaType: 'application/pdf' } },
    ]);
    assert.deepEqual(requestedFileReferences(decoded).map(({ path, part, kind, provider }) => ({ path, part, kind, provider })), [
      { path: '$.input[0].content[0].source', part: 'input_image', kind: 'image', provider: 'anthropic' },
      { path: '$.input[0].content[1].source', part: 'input_file', kind: 'file', provider: 'anthropic' },
      { path: '$.input[2].output[0].source', part: 'input_image', kind: 'image', provider: 'anthropic' },
    ]);
  });

  it('refuses a malformed Messages file source', () => {
    const decode = (source: unknown) => decodeCompiledAnthropicRequest({ model: 'm', max_tokens: 16, messages: [{ role: 'user', content: [{ type: 'image', source }] }] });
    assert.throws(() => decode({ type: 'file', file_id: '' }), /file_id: expected a non-empty string/);
    assert.throws(() => decode({ type: 'file', file_id: 'file_1', media_type: 'image/png' }), /media_type/);
    assert.throws(() => decode({ type: 'file' }), /file_id/);
  });
});

describe('provider file references at each upstream', () => {

  it('refuses a file ID on a Chat host that reads no provider files, and one another provider holds', () => {
    assert.throws(() => encoded.chat(document(fileId('file-abc'))), FidelityError);
    refusedAsForeign(() => encoded.chat(document(fileId('file-abc', 'openai'))));
    refusedAsForeign(() => encoded.chat(document(fileId('file_abc', 'anthropic')), { fileReferences: 'openai' }));
  });

  it('keeps the Responses file ID path, and refuses there a reference another provider holds', () => {
    for (const owner of [undefined, 'openai']) {
      assert.deepEqual(encoded.responses(document(fileId('file-abc', owner))), { type: 'input_file', file_id: 'file-abc' });
      assert.deepEqual(encoded.responses(image(fileId('file-abc', owner))), { type: 'input_image', file_id: 'file-abc' });
    }
    refusedAsForeign(() => encoded.responses(document(fileId('file_abc', 'anthropic'))));
    assert.deepEqual(encoded.xai(document(fileId('file-xai', 'xai'))), { type: 'input_file', file_id: 'file-xai' });
    refusedAsForeign(() => encoded.xai(document(fileId('file-abc', 'openai'))));
  });

  it('sends Anthropic its own images and documents by Files API ID, and never another provider\'s', () => {
    for (const owner of [undefined, 'anthropic']) {
      assert.deepEqual(encoded.anthropic(image(fileId('file_image', owner))), { type: 'image', source: { type: 'file', file_id: 'file_image' } });
      assert.deepEqual(encoded.anthropic(document(fileId('file_document', owner, 'application/pdf'), 'report.pdf')), { type: 'document', source: { type: 'file', file_id: 'file_document' }, title: 'report.pdf' });
    }
    // An OpenAI file ID once leaked to Anthropic as a Files API source.
    refusedAsForeign(() => encoded.anthropic(document(fileId('file-abc', 'openai'))));
    refusedAsForeign(() => encoded.anthropic(image(fileId('file-abc', 'openai'))));
    const result = analyzeAnthropicRequest({ model: 'm', input: [
      { type: 'function_call', assistantMessageId: 'a', callId: 'call', callIdSource: 'provider', name: 'fetch', arguments: '{}' },
      { type: 'function_call_output', callId: 'call', output: [document(fileId('file-abc', 'openai'))] },
    ] });
    assert.ok(result.issues.some((issue) => issue.code === FOREIGN_FILE_REFERENCE_CODE && issue.path === '$.input[1].output[0].source'));
  });

});

describe('provider file URLs', () => {
  const kimiImage = image({ type: 'url', url: 'ms://kimi-file-1' });

  it('recognizes a Moonshot file URL as a Kimi-owned reference, and nothing else', () => {
    assert.equal(providerFileUrlOwner('ms://kimi-file-1'), 'kimi');
    assert.equal(providerFileUrlOwner('MS://kimi-file-1'), 'kimi');
    for (const url of ['https://example.test/ms://x', 'msx://file', 'ms:/file', 'mſ://file', ' ms://file', 'data:image/png;base64,AAAA']) assert.equal(providerFileUrlOwner(url), undefined, url);
    assert.deepEqual(requestedFileReferences(request(kimiImage)).map(({ carrier, provider, kind }) => ({ carrier, provider, kind })), [{ carrier: 'url', provider: 'kimi', kind: 'image' }]);
  });

});

describe('provider file origins', () => {
  const [origin, owner] = [...PROVIDER_FILE_URL_ORIGINS][0]!;
  const host = new URL(origin).host;
  const fileUri = `${origin}/v1beta/files/fixture-file`;


  it('is sent as fileData by its owner\'s Gemini wire and refused by every other encoder', () => {
    const video: InputContentPart = { type: 'input_video', source: { type: 'url', url: fileUri, mediaType: 'video/mp4' } };
    assert.deepEqual(encoded.gemini(video), { fileData: { mimeType: 'video/mp4', fileUri } });
    refusedAsForeign(() => encoded.chat(image({ type: 'url', url: fileUri })));
    refusedAsForeign(() => encoded.responses(image({ type: 'url', url: fileUri })));
    refusedAsForeign(() => encoded.anthropic(image({ type: 'url', url: fileUri })));
  });
});

describe('which provider wire carries a reference', () => {
  const reference = (part: InputContentPart) => requestedFileReferences(request(part))[0]!;
  const target = (providerId: string, providerDialectId: string) => ({ providerId, providerDialectId });
  const [originOrigin, originOwner] = [...PROVIDER_FILE_URL_ORIGINS][0]!;
  const originFile = `${originOrigin}/v1beta/files/f`;


  it('finds references in instructions, tool outputs, screenshots and replayed media', () => {
    const found = requestedFileReferences({ model: 'm', instructions: [{ type: 'message', role: 'system', content: [image(fileId('a'))] }], input: [
      { type: 'computer_call_output', callId: 'c', output: { type: 'computer_screenshot', source: fileId('b') } },
      { type: 'message', role: 'assistant', assistantMessageId: 'a1', content: [{ type: 'output_media', modality: 'image', source: fileId('c') }] },
      { type: 'custom_tool_call_output', callId: 'd', output: [document({ type: 'url', url: 'ms://d' })] },
      { type: 'message', role: 'user', content: [document({ type: 'url', url: 'https://files.test/report.pdf' })] },
    ] } as CanonicalResponseRequest);
    assert.deepEqual(found.map(({ path, part }) => [path, part]), [
      ['$.instructions[0].content[0].source', 'input_image'],
      ['$.input[0].output.source', 'computer_screenshot'],
      ['$.input[1].content[0].source', 'output_media'],
      ['$.input[2].output[0].source', 'input_file'],
    ]);
  });
});

describe('the Anthropic Files API beta', () => {
  it('joins the caller\'s betas only when the request sends an Anthropic file reference', () => {
    const anthropicFile = request(document(fileId('file_a', 'anthropic')));
    assert.deepEqual(withAnthropicFilesApiBeta(anthropicFile, undefined), [ANTHROPIC_FILES_API_BETA]);
    assert.deepEqual(withAnthropicFilesApiBeta(anthropicFile, ['caller-beta']), ['caller-beta', ANTHROPIC_FILES_API_BETA]);
    assert.deepEqual(withAnthropicFilesApiBeta(anthropicFile, [ANTHROPIC_FILES_API_BETA]), [ANTHROPIC_FILES_API_BETA]);
    assert.deepEqual(withAnthropicFilesApiBeta(request(document(fileId('file_a'))), undefined), [ANTHROPIC_FILES_API_BETA]);
    assert.equal(withAnthropicFilesApiBeta(request(document(fileId('file-a', 'openai'))), undefined), undefined);
    assert.deepEqual(withAnthropicFilesApiBeta(request({ type: 'input_text', text: 'hi' }), ['caller-beta']), ['caller-beta']);
  });

});

describe('stored-prompt variables', () => {
  it('reads a file or image variable naming a file ID as a reference, wherever the prompt rides', () => {
    const variables = { report: { type: 'input_file', file_id: 'file-report' }, chart: { type: 'input_image', file_id: 'file-chart' }, topic: 'cats', link: { type: 'input_file', file_url: 'https://files.test/a.pdf' } };
    const references = (request: CanonicalResponseRequest) => requestedFileReferences(request).map(({ path, part, kind, carrier, provider }) => ({ path, part, kind, carrier, provider }));
    const expected = (root: string) => [
      { path: `${root}["report"]`, part: 'input_file', kind: 'file', carrier: 'file_id', provider: undefined },
      { path: `${root}["chart"]`, part: 'input_image', kind: 'image', carrier: 'file_id', provider: undefined },
    ];
    assert.deepEqual(references({ model: 'm', input: 'hi', prompt: { id: 'pmpt', variables } }), expected('$.prompt.variables'));
    assert.deepEqual(references({ model: 'm', input: 'hi', prompt: { id: 'pmpt', extensions: { 'openai.responses': { variables } } } }), expected('$.prompt.extensions.openai.responses.variables'));
    assert.deepEqual(references({ model: 'm', input: 'hi', extensions: { 'openai.responses': { prompt: { id: 'pmpt', variables } } } }), expected('$.extensions.openai.responses.prompt.variables'));
  });
});

describe('Code Interpreter container files', () => {
  const codeInterpreter = (container: unknown) => ({ type: 'code_interpreter', container });
  const references = (request: CanonicalResponseRequest) => requestedFileReferences(request).map(({ path, part, kind, carrier, provider }) => ({ path, part, kind, carrier, provider }));
  const containerFile = (path: string) => ({ path, part: 'code_interpreter_container', kind: 'file', carrier: 'file_id', provider: undefined });

  it('reads each file a container mounts as an owner-unset reference, in every place a tool is declared', () => {
    const found = references({
      model: 'm',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'chart it' }] },
        { type: 'additional_tools', role: 'developer', tools: [codeInterpreter({ type: 'auto', fileIds: ['file-added'] })] },
        { type: 'tool_search_output', callId: 'ts1', execution: 'client', tools: [codeInterpreter({ type: 'auto', file_ids: ['file-searched'] })] },
      ],
      tools: [
        codeInterpreter({ type: 'auto', fileIds: ['file-a', 'file-b'] }),
        codeInterpreter({ type: 'auto', file_ids: ['file-wire'] }),
        codeInterpreter('cntr_existing'),
        { type: 'namespace', config: { name: 'analysis', description: 'tools', tools: [codeInterpreter({ type: 'auto', fileIds: ['file-nested'] })] } },
      ],
      extensions: { 'openai.responses': { tools: [{ type: 'namespace', name: 'raw', tools: [codeInterpreter({ type: 'auto', file_ids: ['file-raw'] })] }] } },
    } as unknown as CanonicalResponseRequest);
    assert.deepEqual(found, [
      containerFile('$.input[1].tools[0].container.fileIds[0]'),
      containerFile('$.input[2].tools[0].container.file_ids[0]'),
      containerFile('$.tools[0].container.fileIds[0]'),
      containerFile('$.tools[0].container.fileIds[1]'),
      containerFile('$.tools[1].container.file_ids[0]'),
      containerFile('$.tools[3].config.tools[0].container.fileIds[0]'),
      containerFile('$.extensions.openai.responses.tools[0].tools[0].container.file_ids[0]'),
    ]);
    assert.deepEqual(references({ model: 'm', input: 'hi', tools: [codeInterpreter('cntr_existing') as never, codeInterpreter({ type: 'auto' }) as never] }), []);
  });


  it('is carried only by the Responses API, and asks no Anthropic beta', () => {
    const tooled = { model: 'm', input: 'chart it', tools: [codeInterpreter({ type: 'auto', fileIds: ['file-a'] })] } as unknown as CanonicalResponseRequest;
    const [reference] = requestedFileReferences(tooled);
    for (const [providerId, dialect, carried] of [
      ['openai', 'openai.responses', true], ['xai', 'openai.responses', true], ['openai', 'openai.chat-completions', false],
      ['anthropic', 'anthropic.messages', false], ['google', 'google.generate-content', false], ['kimi', 'openai.chat-completions', false],
    ] as const) assert.equal(carriesFileReference({ providerId, providerDialectId: dialect }, reference!), carried, `${providerId}/${dialect}`);
    assert.equal(withAnthropicFilesApiBeta(tooled, undefined), undefined);
  });
});
