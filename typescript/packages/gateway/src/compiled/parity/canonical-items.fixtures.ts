// Every kind of conversation item, content part and tool of the canonical
// request types, with every member each one takes. A kind or member added to
// the types fails the build until it is described here.
import type { InputContentPart, InputItem, OutputContentPart, SensitiveReference, ToolDefinition } from '@tokedex/core/ir';

import { schema } from './request-fields.fixtures.js';

/** The member of a union that takes this value, though it may take others too. */
type Taking<Union, Key extends PropertyKey, Value> = Union extends { readonly [Name in Key]: infer Values } ? Value extends Values ? Union : never : never;
type Kind<Union, Type> = Taking<Union, 'type', Type>;
type Optional<Value> = { readonly [Key in keyof Value as undefined extends Value[Key] ? Key : never]-?: Exclude<Value[Key], undefined> };
/** A member that holds a secret names it by a handle of the process that made it, so no recorded request can carry one. */
type Secret<Value> = { [Key in keyof Value]-?: Exclude<Value[Key], undefined> extends SensitiveReference | Readonly<Record<string, SensitiveReference>> ? Key : never }[keyof Value];
type Needed<Value> = { readonly [Key in keyof Value as undefined extends Value[Key] ? never : Key]: Value[Key] };
/** What a value must have, and a value for everything else it may. */
interface Described<Value> { readonly needs: Needed<Value>; readonly takes: Omit<Optional<Value>, 'type' | Secret<Value>> }

const SIGNATURE = 'U0lHTkVE';
const breakpoint = { type: 'prompt_cache_breakpoint' } as const;
/** A raw member that no wire has, addressed to each wire that reads raw members. */
export const unknownRaw = Object.fromEntries(['openai.responses', 'openai.chat', 'anthropic.messages', 'google.gemini'].map((dialect) => [dialect, { fixture_field: 1 }]));
const png = { type: 'base64', mediaType: 'image/png', data: 'YWJj' } as const;
const pdf = { type: 'base64', mediaType: 'application/pdf', data: 'JVBERi0xLjQK' } as const;
const wav = { type: 'base64', mediaType: 'audio/wav', data: 'YWJj' } as const;

const inputParts: { readonly [Type in InputContentPart['type']]: Described<Kind<InputContentPart, Type>> } = {
  input_text: { needs: { type: 'input_text', text: 'Read this.' }, takes: { promptCacheBreakpoint: breakpoint, extensions: unknownRaw } },
  input_image: { needs: { type: 'input_image', source: png }, takes: { detail: 'low', promptCacheBreakpoint: breakpoint, extensions: unknownRaw } },
  input_file: { needs: { type: 'input_file', source: pdf }, takes: { filename: 'page.pdf', detail: 'low', promptCacheBreakpoint: breakpoint, extensions: unknownRaw } },
  input_audio: { needs: { type: 'input_audio', source: wav }, takes: { format: 'wav', extensions: unknownRaw } },
  input_video: { needs: { type: 'input_video', source: { type: 'base64', mediaType: 'video/mp4', data: 'YWJj' } }, takes: { extensions: unknownRaw } },
};
const thought = { type: 'google.thought_signature', signature: SIGNATURE, encoding: 'base64' } as const;
const outputParts: { readonly [Type in OutputContentPart['type']]: Described<Kind<OutputContentPart, Type>> } = {
  output_text: { needs: { type: 'output_text', text: 'Looking.', annotations: [] },
    takes: { logprobs: [{ token: 'Looking', logprob: -0.1 }], promptCacheBreakpoint: breakpoint, providerState: [thought], extensions: unknownRaw } },
  refusal: { needs: { type: 'refusal', refusal: 'No.' }, takes: { extensions: unknownRaw } },
  reasoning_text: { needs: { type: 'reasoning_text', text: 'A thought.' }, takes: { providerState: [thought], extensions: unknownRaw } },
  output_audio: { needs: { type: 'output_audio' },
    takes: { id: 'audio_1', data: 'YWJj', transcript: 'Ready.', expiresAt: 1, format: 'wav', providerState: [{ type: 'openai.audio', audioId: 'audio_1' }], extensions: unknownRaw } },
  output_media: { needs: { type: 'output_media', modality: 'image', source: png }, takes: { extensions: unknownRaw } },
};

type Message<Role> = Taking<Kind<InputItem, 'message'>, 'role', Role>;
const base = { id: 'item_1', idSource: 'provider', extensions: unknownRaw } as const;
const caller = { type: 'direct' } as const;
const said = { assistantMessageId: 'msg_1' } as const;
type Spoken = Exclude<InputItem['type'], 'message' | 'additional_tools'>;
const items: { readonly [Type in Spoken]: Described<Kind<InputItem, Type>> } = {
  reasoning: { needs: { type: 'reasoning', ...said, content: [], summary: [{ type: 'summary_text', text: 'A thought.' }] },
    takes: { ...base, status: 'completed', encryptedContent: SIGNATURE, providerState: [{ type: 'anthropic.thinking', signature: SIGNATURE }] } },
  function_call: { needs: { type: 'function_call', ...said, callId: 'call_1', callIdSource: 'provider', name: 'lookup', arguments: '{"key":"a"}' },
    takes: { ...base, status: 'completed', argumentsMalformed: true, namespace: 'crm', caller, promptCacheBreakpoint: breakpoint, providerState: [thought] } },
  function_call_output: { needs: { type: 'function_call_output', callId: 'call_1', output: 'found' },
    takes: { ...base, status: 'completed', isError: true, name: 'lookup', namespace: 'crm', caller, createdBy: 'model', promptCacheBreakpoint: breakpoint } },
  custom_tool_call: { needs: { type: 'custom_tool_call', ...said, callId: 'call_1', callIdSource: 'provider', name: 'exec', input: 'date' },
    takes: { ...base, status: 'completed', namespace: 'crm', caller, promptCacheBreakpoint: breakpoint } },
  custom_tool_call_output: { needs: { type: 'custom_tool_call_output', callId: 'call_1', output: 'done' },
    takes: { ...base, status: 'completed', name: 'exec', caller, createdBy: 'model', promptCacheBreakpoint: breakpoint } },
  item_reference: { needs: { type: 'item_reference', id: 'item_1' }, takes: { extensions: unknownRaw } },
  file_search_call: { needs: { type: 'file_search_call', ...said, queries: ['ready'] }, takes: { ...base, status: 'completed', results: [] } },
  web_search_call: { needs: { type: 'web_search_call', ...said, action: { type: 'search', query: 'ready' } }, takes: { ...base, status: 'completed' } },
  computer_call: { needs: { type: 'computer_call', ...said, callId: 'call_1', pendingSafetyChecks: [] }, takes: { ...base, status: 'completed', action: { type: 'wait' }, actions: [{ type: 'wait' }] } },
  computer_call_output: { needs: { type: 'computer_call_output', callId: 'call_1', output: { source: png } }, takes: { ...base, status: 'completed', acknowledgedSafetyChecks: [], createdBy: 'model' } },
  code_interpreter_call: { needs: { type: 'code_interpreter_call', ...said, containerId: 'cntr_1' }, takes: { ...base, status: 'completed', code: '1', outputs: [] } },
  image_generation_call: { needs: { type: 'image_generation_call', ...said }, takes: { ...base, status: 'completed', result: 'YWJj' } },
  mcp_call: { needs: { type: 'mcp_call', ...said, serverLabel: 'docs', name: 'read', arguments: '{}' }, takes: { ...base, status: 'completed', output: 'found', error: null, approvalRequestId: null } },
  mcp_list_tools: { needs: { type: 'mcp_list_tools', ...said, serverLabel: 'docs', tools: [] }, takes: { ...base, status: 'completed', error: null } },
  mcp_approval_request: { needs: { type: 'mcp_approval_request', ...said, serverLabel: 'docs', name: 'read', arguments: '{}' }, takes: { ...base, status: 'completed' } },
  mcp_approval_response: { needs: { type: 'mcp_approval_response', approvalRequestId: 'mcpr_1', approve: true }, takes: { ...base, status: 'completed', reason: 'fine' } },
  local_shell_call: { needs: { type: 'local_shell_call', ...said, callId: 'call_1', action: { type: 'exec', command: ['date'], env: {} } }, takes: { ...base, status: 'completed' } },
  local_shell_call_output: { needs: { type: 'local_shell_call_output', callId: 'call_1', output: 'done' }, takes: { ...base, status: 'completed' } },
  shell_call: { needs: { type: 'shell_call', ...said, callId: 'call_1', action: { commands: ['date'] }, environment: { type: 'local' } }, takes: { ...base, status: 'completed', caller, createdBy: 'model' } },
  shell_call_output: { needs: { type: 'shell_call_output', callId: 'call_1', output: [], maxOutputLength: 10 }, takes: { ...base, status: 'completed', caller, createdBy: 'model' } },
  apply_patch_call: { needs: { type: 'apply_patch_call', ...said, callId: 'call_1', operation: { type: 'delete_file', path: 'a' } }, takes: { ...base, status: 'completed', caller, createdBy: 'model' } },
  apply_patch_call_output: { needs: { type: 'apply_patch_call_output', callId: 'call_1' }, takes: { ...base, status: 'completed', output: 'done', caller, createdBy: 'model' } },
  tool_search_call: { needs: { type: 'tool_search_call', ...said, callId: 'call_1', execution: 'server', arguments: {} }, takes: { ...base, status: 'completed', createdBy: 'model' } },
  tool_search_output: { needs: { type: 'tool_search_output', callId: 'call_1', execution: 'server', tools: [] }, takes: { ...base, ...said, status: 'completed', createdBy: 'model' } },
  program: { needs: { type: 'program', ...said, callId: 'call_1', code: '1', fingerprint: 'a' }, takes: { ...base, status: 'completed' } },
  program_output: { needs: { type: 'program_output', callId: 'call_1', result: '1' }, takes: { ...base, status: 'completed' } },
  compaction: { needs: { type: 'compaction', ...said, encryptedContent: SIGNATURE }, takes: { ...base, status: 'completed', createdBy: 'model' } },
  context_compaction: { needs: { type: 'context_compaction', ...said }, takes: { ...base, status: 'completed', encryptedContent: SIGNATURE } },
  compaction_trigger: { needs: { type: 'compaction_trigger', payload: {} }, takes: base },
  opaque: { needs: { type: 'opaque', dialect: 'openai.responses', nativeType: 'fixture_item', data: { a: 1 } }, takes: { ...base, ...said } },
};

const messages: { readonly user: Described<Message<'user'>>; readonly assistant: Described<Message<'assistant'>> } = {
  user: { needs: { type: 'message', role: 'user', content: 'Read this.' }, takes: { ...base, name: 'caller' } },
  assistant: { needs: { type: 'message', role: 'assistant', ...said, content: 'Looking.' }, takes: { ...base, status: 'completed', phase: 'commentary', name: 'caller' } },
};
const offered: { readonly [Role in Kind<InputItem, 'additional_tools'>['role']]: Described<Taking<Kind<InputItem, 'additional_tools'>, 'role', Role>> } = {
  user: { needs: { type: 'additional_tools', role: 'user', tools: [] }, takes: base },
  system: { needs: { type: 'additional_tools', role: 'system', tools: [] }, takes: base },
  developer: { needs: { type: 'additional_tools', role: 'developer', tools: [] }, takes: base },
  assistant: { needs: { type: 'additional_tools', role: 'assistant', ...said, tools: [] }, takes: { ...base, status: 'completed' } },
};

const config = { fixture_field: 1 };
const place = { type: 'approximate', country: 'US' } as const;
const tools: { readonly [Type in ToolDefinition['type']]: Described<Kind<ToolDefinition, Type>> } = {
  function: { needs: { type: 'function', name: 'lookup' },
    takes: { description: 'Looks a key up.', parameters: schema, strict: true, outputSchema: schema, allowedCallers: ['direct'], deferLoading: true, promptCacheBreakpoint: breakpoint, extensions: unknownRaw } },
  custom: { needs: { type: 'custom', name: 'exec' },
    takes: { description: 'Runs a command.', format: { type: 'grammar', syntax: 'lark', definition: 'start: "ready"' }, promptCacheBreakpoint: breakpoint, extensions: unknownRaw } },
  web_search: { needs: { type: 'web_search' }, takes: { searchContextSize: 'low', userLocation: place, filters: { allowed_domains: ['example.com'] }, extensions: unknownRaw } },
  web_search_preview: { needs: { type: 'web_search_preview' }, takes: { searchContextSize: 'low', userLocation: place, filters: null, extensions: unknownRaw } },
  file_search: { needs: { type: 'file_search', vectorStoreIds: ['vs_1'] }, takes: { maxNumResults: 2, rankingOptions: { ranker: 'auto' }, filters: { type: 'eq', key: 'a', value: 'b' }, extensions: unknownRaw } },
  computer: { needs: { type: 'computer', displayWidth: 10, displayHeight: 10, environment: 'browser' }, takes: { extensions: unknownRaw } },
  computer_use_preview: { needs: { type: 'computer_use_preview', displayWidth: 10, displayHeight: 10, environment: 'browser' }, takes: { extensions: unknownRaw } },
  code_interpreter: { needs: { type: 'code_interpreter', container: { type: 'auto' } }, takes: { extensions: unknownRaw } },
  image_generation: { needs: { type: 'image_generation' },
    takes: { model: 'fixture-image', quality: 'low', size: '1024x1024', outputFormat: 'png', outputCompression: 50, background: 'opaque', inputFidelity: 'low', moderation: 'auto', extensions: unknownRaw } },
  mcp: { needs: { type: 'mcp', serverLabel: 'docs' }, takes: { serverUrl: 'https://mcp.example.com', connectorId: 'connector_1', allowedTools: ['read'], requireApproval: 'never', extensions: unknownRaw } },
  local_shell: { needs: { type: 'local_shell' }, takes: { extensions: unknownRaw } },
  function_shell: { needs: { type: 'function_shell', config }, takes: { extensions: unknownRaw } },
  apply_patch: { needs: { type: 'apply_patch', config }, takes: { extensions: unknownRaw } },
  programmatic: { needs: { type: 'programmatic', config }, takes: { extensions: unknownRaw } },
  namespace: { needs: { type: 'namespace', config }, takes: { extensions: unknownRaw } },
  tool_search: { needs: { type: 'tool_search', config }, takes: { extensions: unknownRaw } },
  deferred: { needs: { type: 'deferred', config }, takes: { extensions: unknownRaw } },
};

type Members = Readonly<Record<string, unknown>>;
/** A value with only what it needs, then with one more member at a time. */
const oneMore = (name: string, { needs, takes }: { readonly needs: Members; readonly takes: Members }): readonly (readonly [string, Members])[] =>
  [[name, needs], ...Object.entries(takes).map(([member, value]): readonly [string, Members] => [`${name}.${member}`, { ...needs, [member]: value }])];
/** A value with only what it needs, and with everything. A hosted kind is mostly refused whole, so one request for each member would say little more. */
const all = (name: string, { needs, takes }: { readonly needs: Members; readonly takes: Members }): readonly (readonly [string, Members])[] =>
  [[name, needs], [`${name} with all it takes`, { ...needs, ...takes }]];

const asked = (content: unknown): Members => ({ type: 'message', role: 'user', content });
const answered = (content: unknown): Members => ({ ...messages.assistant.needs, content });
const again = asked('Go on.');
/** What makes a tool call or its answer part of a conversation a provider accepts. */
const around: Readonly<Record<string, (item: Members) => readonly Members[]>> = {
  function_call: (item) => [asked('Look it up.'), item, items.function_call_output.needs],
  function_call_output: (item) => [asked('Look it up.'), items.function_call.needs, item],
  custom_tool_call: (item) => [asked('Run it.'), item, items.custom_tool_call_output.needs],
  custom_tool_call_output: (item) => [asked('Run it.'), items.custom_tool_call.needs, item],
};
const PLAIN: ReadonlySet<string> = new Set(['reasoning', ...Object.keys(around)]);

const conversations: Readonly<Record<string, readonly object[]>> = Object.fromEntries([
  ...Object.entries(inputParts).flatMap(([type, part]) => oneMore(type, part).map(([name, value]) => [name, [asked([value])]] as const)),
  ...Object.entries(outputParts).flatMap(([type, part]) => oneMore(type, part).map(([name, value]) => [name, [asked('Go.'), answered([value]), again]] as const)),
  ...oneMore('user message', messages.user).map(([name, value]) => [name, [value]] as const),
  ...oneMore('assistant message', messages.assistant).map(([name, value]) => [name, [asked('Go.'), value, again]] as const),
  ...(['system', 'developer'] as const).map((role) => [`${role} message`, [{ ...messages.user.needs, role, content: 'Be brief.' }, again]] as const),
  ...Object.entries(items).flatMap(([type, item]) => (PLAIN.has(type) ? oneMore : all)(type, item)
    .map(([name, value]) => [name, around[type]?.(value) ?? [asked('Go.'), value, again]] as const)),
  ...Object.entries(offered).flatMap(([role, item]) => all(`${role} additional_tools`, item).map(([name, value]) => [name, [asked('Go.'), value, again]] as const)),
]);
const offers: Readonly<Record<string, object>> = Object.fromEntries(
  Object.entries(tools).flatMap(([type, tool]) => (type === 'function' || type === 'custom' || type === 'web_search' ? oneMore : all)(type, tool)));

// The tables above check each value. Adding its members one at a time only loses its type.
/** Conversations that each hold one kind of item or content part, named by it. */
export const canonicalInputs = conversations as Readonly<Record<string, readonly InputItem[]>>;
/** Each kind of tool, named by it. */
export const canonicalTools = offers as Readonly<Record<string, ToolDefinition>>;
