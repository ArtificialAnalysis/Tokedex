// What each provider API may answer, as its buffered body. A caller sends every
// answer back as the history of its next turn, so the SDKs are given each one,
// whole and as a stream, and compared on the request that follows.
import { converseToAwsEventStream, sseToAwsEventStream } from '../../../../llm-replay/src/aws-event-stream.js';
import { synthesizeStream, type JsonRecord } from '@tokedex/llm-replay';

import { EVERY_ITEM } from './provider-items.fixtures.js';
import { nativeFixture } from './upstream.fixtures.js';

type Members = Readonly<Record<string, unknown>>;
/** An answer to give a caller, and what the caller adds to it on its next turn. */
export interface ProviderAnswer {
  readonly body: Members;
  /** The same answer as a stream, in base64 where it is binary. */
  readonly stream: string | { readonly base64: string };
  readonly then: readonly Members[];
}
/** A part of an answer, or text that may come back under another name. */
export type Said = Members | string;
interface Kind {
  /** What the request asks for that lets the provider answer this. */
  readonly asks?: Members;
  /** The provider's own content. */
  readonly says: readonly Members[];
  /** What its next request must hold unchanged, where that isn't the content as it came. */
  readonly holds?: readonly Said[];
  readonly then?: readonly Members[];
}

const SEALED = 'c2VhbGVk';
const question = { type: 'message', role: 'user', content: 'Reply ready.' };
const again = { type: 'message', role: 'user', content: 'Go on.' };
const schema = { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false };
const lookup = { type: 'function', name: 'lookup', parameters: schema };
const exec = { type: 'custom', name: 'exec' };
const found = (callId: string): Members => ({ type: 'function_call_output', callId, output: 'found' });
const ran = { type: 'custom_tool_call_output', callId: 'call_2', output: 'done' };
const raw = (dialect: string, tools: readonly Members[]): Members => ({ extensions: { [dialect]: { tools } } });

const page = { type: 'web_search_result', url: 'https://example.com/ready', title: 'Ready', encrypted_content: SEALED, page_age: null };
/** A tool Claude runs itself: its call and the result, then what it says of it. */
const claudeRan = (name: string, input: Members, result: string, content: unknown): readonly Members[] => [
  { type: 'server_tool_use', id: 'srvtoolu_1', name, input }, { type: result, tool_use_id: 'srvtoolu_1', content }, { type: 'text', text: 'ready' }];
const MESSAGES: Readonly<Record<string, Kind>> = {
  text: { says: [{ type: 'text', text: 'ready' }] },
  'signed reasoning, text and a tool call': { asks: { tools: [lookup] }, then: [found('toolu_1')],
    says: [{ type: 'thinking', thinking: 'A thought.', signature: SEALED }, { type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { key: 'a' } }] },
  'two tool calls': { asks: { tools: [lookup] }, then: [found('toolu_1'), found('toolu_2')],
    says: ['toolu_1', 'toolu_2'].map((id) => ({ type: 'tool_use', id, name: 'lookup', input: { key: id } })) },
  'reasoning only the provider can read': { says: [{ type: 'redacted_thinking', data: SEALED }, { type: 'text', text: 'ready' }] },
  'a web search': { asks: { tools: [{ type: 'web_search' }] }, says: [
    ...claudeRan('web_search', { query: 'ready' }, 'web_search_tool_result', [page]).slice(0, 2),
    { type: 'text', text: 'ready', citations: [{ type: 'web_search_result_location', url: page.url, title: page.title, encrypted_index: SEALED, cited_text: 'ready' }] }] },
  'a failed web search': { asks: { tools: [{ type: 'web_search' }] }, says: claudeRan('web_search', { query: 'ready' }, 'web_search_tool_result', { type: 'web_search_tool_result_error', error_code: 'unavailable' }) },
  'a web fetch': { asks: raw('anthropic.messages', [{ type: 'web_fetch_20250910', name: 'web_fetch' }]), says: claudeRan('web_fetch', { url: page.url }, 'web_fetch_tool_result',
    { type: 'web_fetch_result', url: page.url, content: { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'ready' } }, retrieved_at: '2026-01-02T00:00:00Z' }) },
  'a code run': { asks: raw('anthropic.messages', [{ type: 'code_execution_20250825', name: 'code_execution' }]), says: claudeRan('bash_code_execution', { command: 'date' }, 'bash_code_execution_tool_result',
    { type: 'bash_code_execution_result', stdout: 'ready\n', stderr: '', return_code: 0, content: [] }) },
};

const message = (content: readonly Members[]): Members => ({ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content });
const output = (text: string, more: Members = {}): Members => ({ type: 'output_text', text, annotations: [], ...more });
const RESPONSES: Readonly<Record<string, Kind>> = {
  text: { says: [message([output('ready')])] },
  'sealed reasoning, text and a tool call': { asks: { tools: [lookup] }, then: [found('call_1')], says: [
    { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'A thought.' }], encrypted_content: SEALED }, message([output('Looking.')]),
    { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{"key":"a"}', status: 'completed' }] },
  'a function call and a custom call': { asks: { tools: [lookup, exec] }, then: [found('call_1'), ran], says: [
    { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{"key":"a"}', status: 'completed' },
    { type: 'custom_tool_call', id: 'ctc_1', call_id: 'call_2', name: 'exec', input: 'date', status: 'completed' }] },
  'a custom tool called as a function': { asks: { tools: [exec] }, then: [ran], says: [{ type: 'function_call', id: 'fc_1', call_id: 'call_2', name: 'exec', arguments: '{"input":"date"}', status: 'completed' }] },
  'a web search': { asks: { tools: [{ type: 'web_search' }] }, says: [
    { type: 'web_search_call', id: 'ws_1', status: 'completed', action: { type: 'search', query: 'ready', queries: ['ready'] } },
    message([output('ready', { annotations: [{ type: 'url_citation', url: page.url, title: page.title, start_index: 0, end_index: 5 }] })])] },
  'a refusal': { says: [message([{ type: 'refusal', refusal: 'No.' }])] },
  // The result of a function or a custom tool is the caller's to send.
  ...Object.fromEntries([...new Set(EVERY_ITEM.map(({ type }) => String(type)))].filter((type) => type !== 'function_call_output' && type !== 'custom_tool_call_output')
    .map((type) => [`an item: ${type}`, { says: EVERY_ITEM.filter((item) => item.type === type) }])),
};

/** What one message says. A host has its own name for reasoning, so only the text of it is looked for in the next request. */
const chat = (members: Members, reasoning?: Readonly<Record<string, string>>): Pick<Kind, 'says' | 'holds'> => ({
  says: [{ role: 'assistant', content: null, ...members, ...reasoning }],
  holds: [...Object.entries(members).flatMap(([name, value]): readonly Said[] => (name === 'content' ? [String(value)] : name === 'tool_calls' ? value as readonly Members[] : [{ [name]: value }])), ...Object.values(reasoning ?? {})],
});
const call = (id: string): Members => ({ id, type: 'function', function: { name: 'lookup', arguments: '{"key":"a"}' } });
const CHAT: Readonly<Record<string, Kind>> = {
  text: { ...chat({ content: 'ready' }) },
  'a tool call': { asks: { tools: [lookup] }, then: [found('call_1')], ...chat({ tool_calls: [call('call_1')] }) },
  'reasoning, text and two tool calls': { asks: { tools: [lookup] }, then: [found('call_1'), found('call_2')], ...chat({ content: 'Looking.', tool_calls: [call('call_1'), call('call_2')] }, { reasoning_content: 'A thought.' }) },
  'reasoning under its other name': { ...chat({ content: 'ready' }, { reasoning: 'A thought.' }) },
  'a refusal': { ...chat({ refusal: 'No.' }) },
  'a cited page': { ...chat({ content: 'ready', annotations: [{ type: 'url_citation', url_citation: { url: page.url, title: page.title, start_index: 0, end_index: 5 } }] }) },
  'a custom tool called as a function': { asks: { tools: [exec] }, then: [ran], ...chat({ tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'exec', arguments: '{"input":"date"}' } }] }) },
};

const GEMINI: Readonly<Record<string, Kind>> = {
  text: { says: [{ text: 'ready' }] },
  'signed text': { says: [{ text: 'ready', thoughtSignature: SEALED }] },
  'a thought and a signed tool call': { asks: { tools: [lookup] }, then: [found('call_1')], says: [{ text: 'A thought.', thought: true }, { functionCall: { id: 'call_1', name: 'lookup', args: { key: 'a' } }, thoughtSignature: SEALED }] },
  'two tool calls, the first signed': { asks: { tools: [lookup] }, then: [found('call_1'), found('call_2')],
    says: [{ functionCall: { id: 'call_1', name: 'lookup', args: { key: 'a' } }, thoughtSignature: SEALED }, { functionCall: { id: 'call_2', name: 'lookup', args: { key: 'b' } } }] },
  'a code run': { asks: raw('google.gemini', [{ codeExecution: {} }]), says: [{ executableCode: { language: 'PYTHON', code: 'print("ready")', id: 'code_1' }, thoughtSignature: SEALED },
    { codeExecutionResult: { outcome: 'OUTCOME_OK', output: 'ready\n', id: 'code_1' } }, { text: 'ready' }] },
  'an image': { asks: { extensions: { 'google.gemini': { generationConfig: { responseModalities: ['TEXT', 'IMAGE'] } } } }, says: [{ text: 'ready' }, { inlineData: { mimeType: 'image/png', data: 'YWJj' } }] },
};

const COHERE: Readonly<Record<string, Kind>> = {
  text: { says: [{ role: 'assistant', content: [{ type: 'text', text: 'ready' }] }] },
  'reasoning and a tool call': { asks: { tools: [lookup] }, then: [found('call_1')], says: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'A thought.' }], tool_calls: [call('call_1')] }] },
  'a plan and a tool call': { asks: { tools: [lookup] }, then: [found('call_1')], says: [{ role: 'assistant', tool_plan: 'Look it up.', tool_calls: [call('call_1')] }] },
};

const CONVERSE: Readonly<Record<string, Kind>> = {
  text: { says: [{ text: 'ready' }] },
  'signed reasoning and a tool call': { asks: { tools: [lookup] }, then: [found('call_1')], says: [{ reasoningContent: { reasoningText: { text: 'A thought.', signature: SEALED } } }, { toolUse: { toolUseId: 'call_1', name: 'lookup', input: { key: 'a' } } }] },
  'reasoning only the provider can read': { says: [{ reasoningContent: { redactedContent: SEALED } }, { text: 'ready' }] },
};

interface Api {
  readonly kinds: Readonly<Record<string, Kind>>;
  /** The name `synthesizeStream` has for the API. */
  readonly wire: string;
  /** The members of a plain answer that say this instead. */
  readonly body: (says: readonly Members[]) => Members;
}
const called = (says: readonly Members[]): boolean => /"(?:tool_calls|toolUse|tool_use)"/u.test(JSON.stringify(says));
const APIS: Readonly<Record<string, Api>> = {
  'anthropic.messages': { kinds: MESSAGES, wire: 'messages', body: (content) => ({ content, stop_reason: called(content) ? 'tool_use' : 'end_turn' }) },
  'openai.responses': { kinds: RESPONSES, wire: 'responses', body: (items) => ({ output: items }) },
  'openai.chat-completions': { kinds: CHAT, wire: 'chat-completions', body: (says) => ({ choices: [{ index: 0, message: says[0], finish_reason: called(says) ? 'tool_calls' : 'stop' }] }) },
  'google.generate-content': { kinds: GEMINI, wire: 'generate-content', body: (parts) => ({ candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: 'STOP' }] }) },
  'cohere.chat': { kinds: COHERE, wire: 'chat', body: (says) => ({ message: says[0], finish_reason: called(says) ? 'TOOL_CALL' : 'COMPLETE' }) },
  'bedrock.converse': { kinds: CONVERSE, wire: 'converse', body: (content) => ({ output: { message: { role: 'assistant', content } }, stopReason: called(content) ? 'tool_use' : 'end_turn' }) },
};

/** An answer, the request it answers, and what the next one must hold of it. */
export interface AnsweredRequest { readonly name: string; readonly request: Members; readonly answer: ProviderAnswer; readonly kind: string; readonly holds: readonly Said[] }
/** Every kind of answer one provider API gives, from a host that `framed` its stream as AWS events or one that didn't. */
export function answeredRequests({ api, framed }: { readonly api: string; readonly framed?: true }): readonly AnsweredRequest[] {
  const { kinds, wire, body: written } = APIS[api]!;
  return Object.entries(kinds).map(([kind, { asks, says, holds = says, then = [] }]) => {
    const body = { ...nativeFixture({ dialect: api, upstreamModelId: 'fixture-model' }, false).json, ...written(says) } as JsonRecord;
    const stream = synthesizeStream(wire, body);
    const frames = wire === 'converse' ? converseToAwsEventStream(stream) : framed ? sseToAwsEventStream(stream) : undefined;
    return { name: `${kind}, sent back to ${api}${framed ? ' in AWS frames' : ''}`, kind: `${kind} (${api})`, holds, request: { input: [question], ...asks },
      answer: { body, stream: frames === undefined ? stream : { base64: Buffer.from(frames).toString('base64') }, then: [...then, again] } };
  });
}
