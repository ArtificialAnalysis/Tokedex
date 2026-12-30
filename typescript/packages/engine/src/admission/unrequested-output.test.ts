import { describe, expect, test } from 'vitest';
import { ProviderError } from '@tokedex/core';
import { FidelityError, type CanonicalResponseRequest, type OutputItem } from '@tokedex/core/ir';
import { answerEncodingError } from './unrequested-output.js';

const REQUEST: CanonicalResponseRequest = { model: 'fixture-model', input: 'Say ready.' };
const TEXT: OutputItem = { type: 'message', id: 'msg_1', assistantMessageId: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ready', annotations: [] }] };
const gemini = (part: Record<string, unknown>): OutputItem => ({ type: 'opaque', id: 'item_1', dialect: 'google.gemini', nativeType: Object.keys(part)[0]!, data: part } as OutputItem);
const claude = (type: string): OutputItem => ({ type: 'opaque', id: 'item_1', dialect: 'anthropic.messages', nativeType: type, data: { type } });
const RUN = gemini({ executableCode: { language: 'PYTHON', code: '1' } });
const RESULT = gemini({ codeExecutionResult: { outcome: 'OUTCOME_OK' } });
const SEARCH = gemini({ toolCall: { toolType: 'GOOGLE_SEARCH_WEB' } });
const NEW_TOOL = gemini({ toolResponse: { toolType: 'NEW_TOOL' } });
const INTERPRETER = { type: 'code_interpreter_call', id: 'ci_1', status: 'completed', containerId: 'cntr_1', code: '1', outputs: null } as OutputItem;
const message = (...content: object[]): OutputItem => ({ ...TEXT, content } as OutputItem);
const IMAGE = message({ type: 'output_media', mimeType: 'image/png', data: 'AA==' });
const AUDIO = message({ type: 'output_audio', data: 'AA==', transcript: 'ready' });
const call = (fields: object): OutputItem => ({ type: 'function_call', id: 'fc_1', assistantMessageId: 'msg_1', callId: 'call_1', callIdSource: 'provider', name: 'lookup', arguments: '{}', ...fields });
const COMPACTION = { type: 'compaction', id: 'cmp_1', encryptedContent: 'state' } as OutputItem;
const builtIn = (...tools: string[]): CanonicalResponseRequest => ({ ...REQUEST, extensions: { 'google.gemini.built-in-tools': { tools: tools.map((name) => ({ [name]: {} })) } } });

const refused = new FidelityError([{ path: '$.output[0]', feature: 'opaque', fidelity: 'unsupported' }]);
const reported = (request: CanonicalResponseRequest, ...items: OutputItem[]): unknown => answerEncodingError(refused, request, [TEXT, ...items], 'google');

type Case = readonly [name: string, request: CanonicalResponseRequest, item: OutputItem];

describe('an answer the client API cannot hold', () => {
  test.each<Case>([
    ['a Gemini code run', REQUEST, RUN], ['what a Gemini code run printed', REQUEST, RESULT],
    ['a Gemini search', REQUEST, SEARCH], ['a Gemini tool nobody has named', REQUEST, NEW_TOOL],
    ['a Gemini code run beside the search that was asked for', builtIn('googleSearch'), RUN],
    ['a Gemini search beside the code run that was asked for', builtIn('codeExecution'), SEARCH],
    ['a Claude hosted tool', REQUEST, claude('server_tool_use')], ['a Claude hosted tool result', REQUEST, claude('code_execution_tool_result')],
    ['an OpenAI hosted tool', REQUEST, INTERPRETER],
    ['an image', REQUEST, IMAGE], ['audio', REQUEST, AUDIO], ['compacted history', REQUEST, COMPACTION],
    ['a call to a tool in a namespace', REQUEST, call({ namespace: 'crm' })], ['a call a program made', REQUEST, call({ caller: { type: 'program', callerId: 'call_0' } })],
    ['the result of a call', REQUEST, { type: 'function_call_output', id: 'fco_1', callId: 'call_1', output: 'found' }],
    ['an OpenAI hosted tool beside another that was asked for', { ...REQUEST, tools: [{ type: 'web_search' }] }, INTERPRETER],
  ])('is an invalid provider response when it holds %s nobody asked for', (_name, request, item) => {
    const error = reported(request, item);
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).data).toMatchObject({ kind: 'Provider', provider: 'google', model: 'fixture-model', invalidResponse: true });
  });

  test.each<Case>([
    ['the code run was asked for', builtIn('codeExecution'), RUN], ['the search was asked for', builtIn('googleSearch'), SEARCH],
    ['a built-in tool was asked for and the item names none it knows', builtIn('urlContext'), NEW_TOOL],
    ['the hosted tool was declared', { ...REQUEST, tools: [{ type: 'code_interpreter', container: 'cntr_1' }] }, INTERPRETER],
    ['raw fields may have enabled it', { ...REQUEST, providerOptions: { other: { google: { tools: [{ codeExecution: {} }] } } } }, RUN],
    ['an MCP server was named', { ...REQUEST, providerOptions: { anthropic: { mcpServers: [{ type: 'url', name: 'docs', url: 'https://example.test' }] } } }, claude('mcp_tool_use')],
    ['audio was asked for', { ...REQUEST, modalities: ['text', 'audio'] }, AUDIO],
    ['compaction was asked for', { ...REQUEST, contextManagement: [{ type: 'compaction', compactThreshold: 1000 }] }, COMPACTION],
    ['the call is to a tool of the caller', { ...REQUEST, tools: [{ type: 'function', name: 'lookup', parameters: {} }] }, call({})],
    ['the answer holds only text', REQUEST, TEXT],
  ])('keeps its own error when %s', (_name, request, item) => {
    expect(reported(request, item)).toBe(refused);
  });

  test('keeps an error that is not about the answer', () => {
    const request = new FidelityError(refused.issues, 'request');
    const other = new TypeError('broken');
    expect([request, other].map((error) => answerEncodingError(error, REQUEST, [RUN], 'google'))).toEqual([request, other]);
  });
});
