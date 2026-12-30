// A conversation for every kind of content block, part and item of the public
// wire types, with every member each one takes. A kind or member added to the
// types fails the build until a conversation here has it.
import type { ChatCompletionRequest, GeminiRequest, MessageRequest, ResponseRequest } from '@tokedex/codecs/public-wire';

type Element<List> = List extends readonly (infer Item)[] ? Item : never;
type Kind<Block, Type> = Block extends { readonly type: Type } ? Block : never;
/** Every kind of `Block`, each with all of its members but the ones named. */
type Every<Block extends { readonly type: string }, Without extends string = never> = { readonly [Type in Block['type']]: Required<Omit<Kind<Block, Type>, Without>> };

const PNG = 'data:image/png;base64,YWJj';
const PDF = 'JVBERi0xLjQK';
/** The bytes of "SIGNED": a signature the fixtures' providers accept. */
const SIGNATURE = 'U0lHTkVE';
const cached = { type: 'ephemeral' } as const;
const asked = (content: string) => ({ role: 'user', content }) as const;
/** A field no client API has, in a spelling that neither snake_case nor camelCase keeps. */
export const UNLISTED = { fixture_fieldName: 'kept' } as const;

type ChatMessage = ChatCompletionRequest['messages'][number];
type ChatPart<Role> = Element<Extract<ChatMessage, { readonly role: Role }>['content']>;
const chatParts: Every<ChatPart<'user'>> = {
  text: { type: 'text', text: 'Read this.', cache_control: cached },
  image_url: { type: 'image_url', image_url: { url: PNG, detail: 'low' } },
  input_audio: { type: 'input_audio', input_audio: { data: 'YWJj', format: 'wav' } },
  file: { type: 'file', file: { file_data: `data:application/pdf;base64,${PDF}`, filename: 'page.pdf' } },
};
const saidParts: Every<ChatPart<'assistant'>> = {
  text: { type: 'text', text: 'Looking.', cache_control: cached },
  refusal: { type: 'refusal', refusal: 'No.' },
};
const lookup = { id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"key":"a"}' } } as const;
const exec = { id: 'call_1', type: 'custom', custom: { name: 'exec', input: 'date' } } as const;
export const chatTurns: Readonly<Record<string, readonly ChatMessage[]>> = {
  ...Object.fromEntries(Object.entries(chatParts).map(([kind, part]) => [`a user's ${kind}`, [{ role: 'user', content: [{ type: 'text', text: 'Reply ready.' }, part] }]])),
  'a system message': [{ role: 'system', content: 'Be brief.' }, asked('Reply ready.')],
  'a developer message': [{ role: 'developer', content: 'Be brief.' }, asked('Reply ready.')],
  'a later system message': [asked('Do it.'), { role: 'assistant', content: 'Done.' }, { role: 'system', content: 'Be brief.' }, asked('Go on.')],
  "a user's name": [{ role: 'user', content: 'Reply ready.', name: 'casey' }],
  "an assistant's refusal": [asked('Do it.'), { role: 'assistant', content: [saidParts.refusal] }, asked('Why?')],
  "an assistant's thinking": [asked('Think.'), { role: 'assistant', content: 'Done.', reasoning_content: 'A thought.' }, asked('Go on.')],
  "an assistant's thinking as Copilot sends it": [asked('Think.'), { role: 'assistant', content: 'Done.', ...{ reasoning_text: 'A thought.' } }, asked('Go on.')],
  "an assistant's unknown field": [asked('Think.'), { role: 'assistant', content: 'Done.', ...UNLISTED }, asked('Go on.')],
  "a tool call's unknown field": [asked('Look it up.'), { role: 'assistant', tool_calls: [{ ...lookup, ...UNLISTED }] }, { role: 'tool', tool_call_id: 'call_1', content: 'found' }],
  'a function call': [asked('Look it up.'),
    { role: 'assistant', content: 'Looking.', tool_calls: [lookup] },
    { role: 'tool', tool_call_id: 'call_1', content: 'found' }],
  'a custom tool call': [asked('Run it.'), { role: 'assistant', content: null, tool_calls: [exec] },
    { role: 'tool', tool_call_id: 'call_1', content: 'done' }],
  'a name on every message': [{ role: 'system', content: 'Be brief.', name: 'lead' }, { role: 'user', content: 'Look it up.', name: 'casey' },
    { role: 'assistant', name: 'helper', tool_calls: [lookup] },
    { role: 'tool', tool_call_id: 'call_1', content: 'found', name: 'lookup' }],
  "a tool's other name": [asked('Look it up.'), { role: 'assistant', tool_calls: [lookup] }, { role: 'tool', tool_call_id: 'call_1', content: 'found', name: 'catalogue' }],
  "a custom tool's name": [asked('Run it.'), { role: 'assistant', tool_calls: [exec] }, { role: 'tool', tool_call_id: 'call_1', content: 'done', name: 'exec' }],
  'a name on an assistant that said nothing': [asked('Reply ready.'), { role: 'assistant', content: '', name: 'helper' }, asked('Go on.')],
  'cached instructions and tool results': [{ role: 'system', content: [{ type: 'text', text: 'Be brief.', cache_control: { type: 'ephemeral' } }] }, asked('Look it up.'),
    { role: 'assistant', content: 'Looking.', tool_calls: [lookup] },
    { role: 'tool', tool_call_id: 'call_1', content: [{ type: 'text', text: 'found', cache_control: { type: 'ephemeral' } }] }],
  "an assistant's cached text": [asked('Look it up.'), { role: 'assistant', content: [saidParts.text], tool_calls: [lookup] }, { role: 'tool', tool_call_id: 'call_1', content: 'found' }],
  'a cached message of every role': [{ role: 'system', content: 'Be brief.', cache_control: cached }, { ...asked('Look it up.'), cache_control: cached },
    { role: 'assistant', content: 'Looking.', cache_control: cached }, asked('Go on.'), { role: 'assistant', content: 'Looking.', tool_calls: [lookup] }, { role: 'tool', tool_call_id: 'call_1', content: 'found', cache_control: cached }],
  'a cached tool call': [asked('Look it up.'), { role: 'assistant', content: 'Looking.', tool_calls: [lookup], cache_control: cached }, { role: 'tool', tool_call_id: 'call_1', content: 'found' }],
  'a cached custom tool call and its result': [asked('Run it.'), { role: 'assistant', tool_calls: [exec], cache_control: cached }, { role: 'tool', tool_call_id: 'call_1', content: 'done', cache_control: cached }],
};

type Message = MessageRequest['messages'][number];
type MessageBlock = Element<Message['content']>;
const messageBlocks: Every<MessageBlock, 'citations' | 'caller' | 'toolset_name' | 'trigger'> = {
  text: { type: 'text', text: 'Read this.', cache_control: cached },
  image: { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJj' }, cache_control: cached },
  document: { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: PDF }, title: 'Page', context: 'A page.', cache_control: cached },
  tool_result: { type: 'tool_result', tool_use_id: 'toolu_1', content: 'not found', is_error: true, cache_control: cached },
  thinking: { type: 'thinking', thinking: 'A thought.', signature: SIGNATURE },
  redacted_thinking: { type: 'redacted_thinking', data: SIGNATURE },
  tool_use: { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { key: 'a' }, signature: SIGNATURE, cache_control: cached },
  server_tool_use: { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'ready' }, cache_control: cached },
  web_search_tool_result: { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [{ type: 'web_search_result', url: 'https://example.com', title: 'Example', encrypted_content: SIGNATURE, page_age: '1 day' }], cache_control: cached },
  fallback: { type: 'fallback', from: { model: 'first' }, to: { model: 'second' } },
};
const { tool_use: call, tool_result: result, server_tool_use: search, web_search_tool_result: searched } = messageBlocks;
const unmarked = <Block extends { readonly cache_control?: unknown }>({ cache_control: _mark, ...block }: Block): Omit<Block, 'cache_control'> => block;
const saidBefore = (...content: readonly MessageBlock[]): readonly Message[] => [asked('Think.'), { role: 'assistant', content }, asked('Go on.')];
export const messageTurns: Readonly<Record<string, readonly Message[]>> = {
  ...Object.fromEntries(['text', 'image', 'document'].map((kind) => [`a user's ${kind}`, [{ role: 'user', content: [{ type: 'text', text: 'Reply ready.' }, messageBlocks[kind as 'text']] }]])),
  'signed thinking': saidBefore(messageBlocks.thinking, { type: 'text', text: 'Done.' }),
  "another model's thinking": saidBefore({ type: 'thinking', thinking: 'A thought.', signature: `tokedex.messages-thinking.v1:${JSON.stringify({ provider: 'fixture', continuationDomain: 'anthropic.messages.fixture', model: 'fixture/another', kind: 'anthropic.thinking', bytes: SIGNATURE })}` }, { type: 'text', text: 'Done.' }),
  'unsigned thinking': saidBefore({ type: 'thinking', thinking: 'A thought.', signature: '' }, { type: 'text', text: 'Done.' }),
  'redacted thinking': saidBefore(messageBlocks.redacted_thinking, { type: 'text', text: 'Done.' }),
  'a hosted search': saidBefore(unmarked(search), unmarked(searched), { type: 'text', text: 'Done.' }),
  'a cached hosted search': saidBefore(search, searched, { type: 'text', text: 'Done.' }),
  'a fallback': saidBefore(messageBlocks.fallback, { type: 'text', text: 'Done.' }),
  'a signed tool call that failed': [asked('Look it up.'), { role: 'assistant', content: [messageBlocks.thinking, call] }, { role: 'user', content: [result] }],
  'an image a tool returned': [asked('Look it up.'), { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJj' } }] }] }],
};

type ResponseItem = Exclude<ResponseRequest['input'], string | undefined>[number];
type ResponsePart = Element<Extract<ResponseItem, { readonly role: string }>['content']>;
const responseParts: { readonly [Type in 'input_text' | 'input_image' | 'input_file' | 'input_audio']: Kind<ResponsePart, Type> } = {
  input_text: { type: 'input_text', text: 'Read this.', prompt_cache_breakpoint: { mode: 'explicit' } },
  input_image: { type: 'input_image', image_url: PNG, detail: 'low' },
  input_file: { type: 'input_file', file_data: `data:application/pdf;base64,${PDF}`, filename: 'page.pdf', detail: 'low' },
  input_audio: { type: 'input_audio', input_audio: { data: 'YWJj', format: 'wav' } },
};
/** Items that Responses takes in `instructions` as well as in `input`. */
export const responseTurns: Readonly<Record<string, readonly ResponseItem[]>> = {
  'a system message': [{ role: 'system', content: 'Be brief.' }],
  'a developer message': [{ role: 'developer', content: 'Be brief.' }],
  'a later system message': [asked('Do it.'), { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }, { role: 'system', content: 'Be brief.' }],
  'a function call': [asked('Look it up.'), { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{"key":"a"}', status: 'completed' },
    { type: 'function_call_output', call_id: 'call_1', output: 'found' }],
  'an image a function returned': [asked('Look it up.'), { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call_1', output: [{ type: 'input_image', image_url: PNG }] }],
  'a custom tool call': [asked('Run it.'), { type: 'custom_tool_call', call_id: 'call_custom', name: 'exec', input: 'date' },
    { type: 'custom_tool_call_output', call_id: 'call_custom', output: 'done' }],
  'a call Gemini signed': [asked('Look it up.'), { type: 'function_call', call_id: 'call_signed', name: 'lookup', arguments: '{}', extra_content: { google: { thought_signature: SIGNATURE } } },
    { type: 'function_call_output', call_id: 'call_signed', output: 'found' }],
  'reasoning Claude signed': [asked('Think.'), { type: 'reasoning', id: 'rs_fixture', summary: [{ type: 'summary_text', text: 'A thought.' }], encrypted_content: `tokedex.anthropic-thinking.v1:${SIGNATURE}` },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }],
  'reasoning OpenAI encrypted': [asked('Think.'), { type: 'reasoning', id: 'rs_fixture', summary: [], encrypted_content: SIGNATURE },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }],
  'an unfinished function call': [asked('Look it up.'), { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{"key":"a"}', status: 'incomplete' },
    { type: 'function_call_output', call_id: 'call_1', output: 'found', status: 'incomplete' }],
  'an unfinished answer': [asked('Do it.'), { type: 'message', id: 'msg_1', role: 'assistant', status: 'incomplete', content: [{ type: 'output_text', text: 'Do', annotations: [] }] }],
  "a message's unknown field": [{ ...asked('Do it.'), ...UNLISTED }],
  "a part's unknown field": [{ role: 'user', content: [{ type: 'input_text', text: 'Do it.', ...UNLISTED }] }],
  "a function call's unknown field": [asked('Look it up.'), { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{}', ...UNLISTED }, { type: 'function_call_output', call_id: 'call_1', output: 'found' }],
  "a function result's unknown field": [asked('Look it up.'), { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{}' }, { type: 'function_call_output', call_id: 'call_1', output: 'found', ...UNLISTED }],
  "a custom tool call's unknown field": [asked('Run it.'), { type: 'custom_tool_call', call_id: 'call_custom', name: 'exec', input: 'date', ...UNLISTED }, { type: 'custom_tool_call_output', call_id: 'call_custom', output: 'done' }],
  "an assistant's refusal": [asked('Do it.'), { type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'No.' }] }],
};
const program = { caller: { type: 'program', caller_id: 'prog_1' } } as const;
/** The same items before a question, and the user's own content and a program's calls, which `instructions` has no place for. */
export const responseInputs: Readonly<Record<string, readonly ResponseItem[]>> = {
  ...Object.fromEntries(Object.entries(responseTurns).map(([name, items]) => [name, [...items, asked('Reply ready.')]])),
  ...Object.fromEntries(Object.entries(responseParts).map(([kind, part]) => [`a user's ${kind}`, [{ role: 'user', content: [{ type: 'input_text', text: 'Reply ready.' }, part] }]])),
  'a hosted search': [asked('Search.'), { type: 'web_search_call', id: 'ws_1', status: 'completed', action: { type: 'search', query: 'ready', ...UNLISTED } },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }, asked('Go on.')],
  "a summary of the router's own reasoning": [asked('Think.'), { type: 'reasoning', id: 'rs_tokedex_0123456789abcdef0123456789abcdef', summary: [{ type: 'summary_text', text: 'A thought.' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }, asked('Go on.')],
  'reasoning in a message': [asked('Think.'), { type: 'message', role: 'assistant', content: [{ type: 'reasoning_text', text: 'A thought.' }, { type: 'output_text', text: 'Done.' }] }, asked('Go on.')],
  "reasoning's unknown field": [asked('Think.'), { type: 'reasoning', id: 'rs_fixture', summary: [{ type: 'summary_text', text: 'A thought.' }], ...UNLISTED }, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }, asked('Go on.')],
  'a function call a program made': [asked('Look it up.'), { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"key":"a"}', ...program },
    { type: 'function_call_output', call_id: 'call_1', output: 'found', ...program }],
  'a custom tool call a program made': [asked('Run it.'), { type: 'custom_tool_call', call_id: 'call_custom', name: 'exec', input: 'date', ...program },
    { type: 'custom_tool_call_output', call_id: 'call_custom', output: 'done', ...program }],
};

type GeminiContent = GeminiRequest['contents'][number];
export const geminiTurns: Readonly<Record<string, readonly GeminiContent[]>> = {
  'an image': [{ role: 'user', parts: [{ text: 'Reply ready.' }, { inlineData: { mimeType: 'image/png', data: 'YWJj' } }] }],
  'an earlier answer': [{ role: 'user', parts: [{ text: 'Reply ready.' }] }, { role: 'model', parts: [{ text: 'ready' }] }, { role: 'user', parts: [{ text: 'Again.' }] }],
  'a signed function call': [{ role: 'user', parts: [{ text: 'Look it up.' }] },
    { role: 'model', parts: [{ functionCall: { id: 'call_1', name: 'lookup', args: { key: 'a' } }, thoughtSignature: SIGNATURE }] },
    { role: 'user', parts: [{ functionResponse: { id: 'call_1', name: 'lookup', response: { output: 'found' } } }] }],
  'code Gemini ran and a search it made': [{ role: 'user', parts: [{ text: 'Work it out.' }] },
    { role: 'model', parts: [{ executableCode: { language: 'PYTHON', code: 'print(1)' } }, { codeExecutionResult: { outcome: 'OUTCOME_OK', output: '1' } },
      { toolCall: { id: 'search_1', toolType: 'GOOGLE_SEARCH_WEB', args: { queries: ['ready'] } } }, { toolResponse: { id: 'search_1', toolType: 'GOOGLE_SEARCH_WEB', response: {} } }, { text: 'ready' }] },
    { role: 'user', parts: [{ text: 'Go on.' }] }],
};
