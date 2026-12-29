// Every request field of every client API, with values that ask for something
// and values that ask for nothing. The types name every field, so a field
// added to the public wire types fails the build until it is described here.
import type { ChatCompletionRequest, GeminiRequest, MessageCountTokensRequest, MessageRequest, ResponseRequest } from '@tokedex/codecs/public-wire';

import { chatTurns, geminiTurns, messageTurns, responseInputs, responseTurns, UNLISTED } from './request-turns.fixtures.js';

/** How to exercise one field. */
export type Field<Request, Value> =
  | {
    /** Values that ask the model or provider for something. */
    readonly asks?: readonly Value[];
    /** Values that mean the same as leaving the field out. */
    readonly neutral?: readonly Value[];
    /** Fields this one needs, sent with and without it. */
    readonly with?: Partial<Request>;
  }
  /** An object whose own fields are each described. */
  | { readonly fields: { readonly [Key in keyof Required<NonNullable<Value>>]: Field<Request, Required<NonNullable<Value>>[Key]> }; readonly with?: Partial<Request> }
  /** Read by Tokedex itself, so it never has to reach the provider. */
  | { readonly tokedex: string };
export type Fields<Request> = { readonly [Key in keyof Required<Request>]: Field<Request, Required<Request>[Key]> };

export const schema = { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false } as const;
const question = 'Reply ready.';

const chatTools = [{ type: 'function', function: { name: 'lookup', parameters: schema } }] as const;
export const chatFields: Fields<ChatCompletionRequest> = {
  task_type: { neutral: ['general'] },
  model: { tokedex: 'selects the route' },
  messages: { asks: Object.values(chatTurns), neutral: [[{ role: 'user', content: [{ type: 'text', text: question }] }],
    // OpenAI's SDKs send back every member of an answer, those it left empty too.
    [{ role: 'user', content: question }, { role: 'assistant', content: 'ready', ...{ refusal: null, reasoning_content: null, annotations: [], audio: null, function_call: null } }, { role: 'user', content: question }]] },
  stream: { neutral: [false] },
  stream_options: { tokedex: 'shapes the events Tokedex writes' },
  web_search_options: { with: {}, asks: [{}, { search_context_size: 'low' }], neutral: [null] },
  tools: { asks: [chatTools, [{ type: 'function', function: { name: 'lookup', parameters: schema, strict: true } }], [{ type: 'custom', custom: { name: 'patch' } }],
    [{ type: 'custom', custom: { name: 'patch', format: { type: 'grammar', grammar: { syntax: 'lark', definition: 'start: "ready"' } } } }],
    // Claude's providers get a mark of this kind without a "ttl" when the caller places none.
    ...[{ type: 'ephemeral', ttl: '1h' } as const].flatMap((cached) => [[{ ...chatTools[0], cache_control: cached }], [{ type: 'function', function: { ...chatTools[0].function, cache_control: cached } }],
      [{ type: 'custom', custom: { name: 'patch' }, cache_control: cached }]] as const)], neutral: [[]] },
  tool_choice: { with: { tools: chatTools }, asks: ['none', 'required', { type: 'function', function: { name: 'lookup' } }], neutral: ['auto'] },
  parallel_tool_calls: { with: { tools: chatTools }, asks: [false], neutral: [true] },
  temperature: { asks: [0.5], neutral: [null] },
  top_p: { asks: [0.5], neutral: [null] },
  max_completion_tokens: { asks: [64], neutral: [null] },
  max_tokens: { asks: [64], neutral: [null] },
  reasoning_effort: { asks: ['none', 'low', 'high', 'max'], neutral: [null] },
  prompt_cache_key: { asks: ['stable'], neutral: [null] },
  response_format: { asks: [{ type: 'json_object' }, { type: 'json_schema', json_schema: { name: 'answer', schema, strict: true } }], neutral: [{ type: 'text' }] },
  stop: { asks: ['END', ['END', 'STOP']], neutral: [null] },
  seed: { asks: [7], neutral: [null] },
  logprobs: { asks: [true], neutral: [false, null] },
  top_logprobs: { with: { logprobs: true }, asks: [2], neutral: [null] },
  logit_bias: { asks: [{ '50256': -100 }], neutral: [null, {}] },
  frequency_penalty: { asks: [0.5], neutral: [null, 0] },
  presence_penalty: { asks: [0.5], neutral: [null, 0] },
  n: { asks: [2], neutral: [1] },
  user: { asks: ['caller'] },
};

const responseTools = [{ type: 'function', name: 'lookup', parameters: schema, strict: false }] as const;
export const responseFields: Fields<ResponseRequest> = {
  task_type: { neutral: ['general'] },
  model: { tokedex: 'selects the route' },
  input: { asks: [
    ...Object.values(responseInputs),
  ], neutral: [[{ role: 'user', content: question }], [{ role: 'user', content: [{ type: 'input_text', text: question }] }]] },
  instructions: { asks: ['Be brief.', ...Object.values(responseTurns)], neutral: [null] },
  stream: { neutral: [false] },
  stream_options: { neutral: [null] },
  store: { neutral: [false] },
  previous_response_id: { neutral: [null] },
  conversation: { asks: ['conv_fixture'], neutral: [null] },
  background: { asks: [true], neutral: [false, null] },
  tools: { asks: [responseTools, [{ ...responseTools[0], strict: true }], [{ type: 'custom', name: 'patch' }],
    [{ type: 'custom', name: 'patch', format: { type: 'grammar', syntax: 'lark', definition: 'start: "ready"' } }], [{ type: 'web_search' }], [{ ...responseTools[0], ...UNLISTED }]], neutral: [[], null] },
  tool_choice: { with: { tools: responseTools }, asks: ['none', 'required', { type: 'function', name: 'lookup' }], neutral: ['auto', null] },
  parallel_tool_calls: { with: { tools: responseTools }, asks: [false], neutral: [true, null] },
  max_tool_calls: { with: { tools: responseTools }, asks: [1], neutral: [null] },
  temperature: { asks: [0.5], neutral: [null] },
  top_p: { asks: [0.5], neutral: [null] },
  max_output_tokens: { asks: [64], neutral: [null] },
  reasoning: { fields: {
    mode: { asks: ['adaptive'] },
    budget_tokens: { asks: [2048], neutral: [null] },
    effort: { asks: ['none', 'low', 'high', 'max'], neutral: [null] },
    summary: { asks: ['auto', 'detailed'], neutral: [null] },
    context: { asks: ['all_turns'], neutral: [null] },
  } },
  text: { fields: {
    format: { asks: [{ type: 'json_object' }, { type: 'json_schema', name: 'answer', schema, strict: true }], neutral: [{ type: 'text' }] },
    verbosity: { asks: ['low'], neutral: [null] },
  } },
  include: { asks: [['reasoning.encrypted_content'], ['message.output_text.logprobs']], neutral: [null, []] },
  top_logprobs: { asks: [2], neutral: [null] },
  metadata: { asks: [{ tag: 'fixture' }], neutral: [null, {}] },
  service_tier: { asks: ['flex', 'priority'], neutral: [null, 'auto'] },
  context_management: { asks: [[{ type: 'compaction', compact_threshold: 100000 }]], neutral: [null, []] },
  modalities: { asks: [['text', 'audio']], neutral: [null, ['text']] },
  audio: { asks: [{ voice: 'alloy', format: 'wav' }], neutral: [null] },
  seed: { asks: [7], neutral: [null] },
  truncation: { asks: ['auto'], neutral: ['disabled', null] },
  prompt_cache_key: { asks: ['stable'], neutral: [null] },
  prompt_cache_retention: { asks: ['24h'], neutral: [null] },
  prompt_cache_options: { asks: [{ mode: 'explicit' }] },
  user: { asks: ['caller'], neutral: [null] },
  safety_identifier: { asks: ['caller'], neutral: [null] },
  prompt: { asks: [{ id: 'pmpt_fixture' }], neutral: [null] },
  moderation: { asks: [{ mode: 'strict' }], neutral: [null] },
};
/** The same field no client API has, at the root and in each object the table describes field by field. */
export const responseUnlisted = {
  fixture_fieldName: { asks: [UNLISTED.fixture_fieldName], neutral: [null] }, text: { fields: { fixture_fieldName: { asks: [UNLISTED.fixture_fieldName] } } }, reasoning: { fields: { fixture_fieldName: { asks: [UNLISTED.fixture_fieldName] } } },
  prompt_cache_options: { fields: { fixture_fieldName: { asks: [UNLISTED.fixture_fieldName] } } },
};

const messageTools = [{ name: 'lookup', input_schema: schema }] as const;
export const messageFields: Fields<MessageRequest> = {
  task_type: { neutral: ['general'] },
  model: { tokedex: 'selects the route' },
  messages: { asks: Object.values(messageTurns), neutral: [[{ role: 'user', content: [{ type: 'text', text: question }] }]] },
  max_tokens: { asks: [32] },
  system: { asks: ['Be brief.', [{ type: 'text', text: 'Be brief.', cache_control: { type: 'ephemeral' } }]], neutral: [null] },
  stream: { neutral: [false] },
  temperature: { asks: [0.5] },
  top_p: { asks: [0.5] },
  top_k: { asks: [5], neutral: [null] },
  cache_control: { asks: [{ type: 'ephemeral' }], neutral: [null] },
  stop_sequences: { asks: [['END']], neutral: [[]] },
  tools: { asks: [messageTools, [{ ...messageTools[0], strict: true }], [{ type: 'web_search_20250305', name: 'web_search' }],
    [{ type: 'web_search_20250305', name: 'web_search', cache_control: { type: 'ephemeral' } }],
    [{ ...messageTools[0], cache_control: { type: 'ephemeral' } }], [{ ...messageTools[0], cache_control: { type: 'ephemeral' } }, { type: 'web_search_20250305', name: 'web_search' }]], neutral: [[]] },
  mcp_servers: { asks: [[{ type: 'url', name: 'docs', url: 'https://mcp.example.com' }]], neutral: [[]] },
  tool_choice: { with: { tools: messageTools }, asks: [{ type: 'none' }, { type: 'any' }, { type: 'tool', name: 'lookup' }, { type: 'auto', disable_parallel_tool_use: true }], neutral: [{ type: 'auto' }, { type: 'auto', disable_parallel_tool_use: false }] },
  thinking: { with: { max_tokens: 4096 }, asks: [{ type: 'enabled', budget_tokens: 2048 }, { type: 'adaptive' }, { type: 'disabled' }] },
  output_config: { fields: {
    effort: { asks: ['low', 'high', 'max'] },
    format: { asks: [{ type: 'json_schema', schema }] },
  } },
  metadata: { asks: [{ user_id: 'caller' }], neutral: [null, {}] },
  context_management: { asks: [{ edits: [{ type: 'clear_tool_uses_20250919' }] }], neutral: [null, { edits: [] }] },
  speed: { asks: ['fast'], neutral: ['standard'] },
  fallbacks: { asks: ['default'], neutral: [null, []] },
  fallback_credit_token: { asks: ['credit_fixture'], neutral: [null] },
  container: { asks: ['container_fixture'], neutral: [null] },
  service_tier: { asks: ['standard_only'], neutral: ['auto', null] },
  inference_geo: { asks: ['us'] },
};

/** The fields a token count takes too. */
const counted: Readonly<Record<keyof MessageCountTokensRequest, true>> = { model: true, messages: true, system: true, tools: true, tool_choice: true, thinking: true, context_management: true, output_config: true, mcp_servers: true, task_type: true };
export const isCounted = (field: string): boolean => Object.hasOwn(counted, field.split('.')[0]!);

const geminiTools = [{ functionDeclarations: [{ name: 'lookup', parametersJsonSchema: schema }] }] as const;
const json = { responseMimeType: 'application/json' } as const;
export const geminiFields: Fields<GeminiRequest> = {
  task_type: { neutral: ['general'] },
  contents: { asks: Object.values(geminiTurns) },
  // Google's SDKs send a string as the content of a user, whose role Gemini ignores.
  systemInstruction: { asks: [{ parts: [{ text: 'Be brief.' }] }, { role: 'user', parts: [{ text: 'Be brief.' }] }] },
  generationConfig: { fields: {
    temperature: { asks: [0.5] },
    topP: { asks: [0.5] },
    topK: { asks: [5] },
    seed: { asks: [7] },
    presencePenalty: { asks: [0.5], neutral: [0] },
    frequencyPenalty: { asks: [0.5], neutral: [0] },
    maxOutputTokens: { asks: [64] },
    stopSequences: { asks: [['END']], neutral: [[]] },
    candidateCount: { asks: [2], neutral: [1] },
    thinkingConfig: { asks: [{ thinkingBudget: 2048 }, { thinkingLevel: 'low' }, { includeThoughts: true }] },
    responseLogprobs: { asks: [true], neutral: [false] },
    logprobs: { asks: [2], with: { generationConfig: { responseLogprobs: true } } },
    responseMimeType: { asks: ['application/json'], neutral: ['text/plain'] },
    responseSchema: { asks: [{ type: 'OBJECT', properties: { key: { type: 'STRING' } } }], with: { generationConfig: json } },
    responseJsonSchema: { asks: [schema], with: { generationConfig: json } },
    responseModalities: { neutral: [['TEXT']] },
    mediaResolution: { asks: ['MEDIA_RESOLUTION_LOW'], neutral: ['MEDIA_RESOLUTION_UNSPECIFIED'] },
    enableEnhancedCivicAnswers: { asks: [true], neutral: [false] },
  } },
  tools: { asks: [geminiTools, [{ googleSearch: {} }]], neutral: [[]] },
  toolConfig: { with: { tools: geminiTools }, asks: [{ functionCallingConfig: { mode: 'NONE' } }, { functionCallingConfig: { mode: 'ANY' } }], neutral: [{ functionCallingConfig: { mode: 'AUTO' } }] },
  safetySettings: { asks: [[{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' }]], neutral: [[]] },
};

/** One request to compare with the same request without the field. */
export interface FieldRow {
  readonly field: string;
  readonly value: unknown;
  readonly neutral: boolean;
  /** The request without the field, and with it. */
  readonly without: Readonly<Record<string, unknown>>;
  readonly fields: Readonly<Record<string, unknown>>;
}

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value);
const merge = (left: Readonly<Record<string, unknown>>, right: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> =>
  ({ ...left, ...Object.fromEntries(Object.entries(right).map(([key, value]) => [key, isObject(left[key]) && isObject(value) ? merge(left[key], value) : value])) });

/** Every row a table describes, nested fields included. */
export function fieldRows(table: Readonly<Record<string, unknown>>, wrap: (value: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>> = (value) => value, prefix = '', inherited: Readonly<Record<string, unknown>> = {}): readonly FieldRow[] {
  return Object.entries(table as Readonly<Record<string, { readonly asks?: readonly unknown[]; readonly neutral?: readonly unknown[]; readonly with?: Readonly<Record<string, unknown>>; readonly fields?: Readonly<Record<string, unknown>> }>>).flatMap(([name, field]) => {
    const without = merge(inherited, field.with ?? {});
    if (field.fields !== undefined) return fieldRows(field.fields, (value) => wrap({ [name]: value }), `${prefix}${name}.`, without);
    const row = (neutral: boolean) => (value: unknown): FieldRow => ({ field: `${prefix}${name}`, value, neutral, without, fields: merge(without, wrap({ [name]: value })) });
    return [...(field.asks ?? []).map(row(false)), ...(field.neutral ?? []).map(row(true))];
  });
}

const names = new Map<unknown, string>([chatTurns, messageTurns, responseTurns, responseInputs, geminiTurns].flatMap((turns) => Object.entries(turns).map(([name, items]) => [items, name])));
/** A row as the ledger names it. */
export const rowName = (field: string, value: unknown): string => (names.has(value) ? `${field} with ${names.get(value)!}` : `${field}=${JSON.stringify(value)}`);

const isEmpty = (value: unknown): boolean => value === '' || (typeof value === 'object' && value !== null && Object.keys(value).length === 0);
interface Edited { readonly member: string; readonly value: unknown; readonly fields: Readonly<Record<string, unknown>> }
/** `fields` with one object inside `fields[name]` replaced, once for each edit of each such object. */
function* editedObjects(fields: Readonly<Record<string, unknown>>, name: string, edits: (object: Readonly<Record<string, unknown>>) => readonly { readonly key: string; readonly value: unknown; readonly edited: unknown }[]): Generator<Edited> {
  function* within(value: unknown, path: string): Generator<Omit<Edited, 'fields'> & { readonly edited: unknown }> {
    if (Array.isArray(value)) {
      for (const [index, item] of value.entries()) for (const inner of within(item, `${path}[${index}]`)) yield { ...inner, edited: value.with(index, inner.edited) };
    } else if (isObject(value)) {
      for (const { key, ...edit } of edits(value)) yield { member: `${path}.${key}`, ...edit };
      for (const [key, item] of Object.entries(value)) for (const inner of within(item, `${path}.${key}`)) yield { ...inner, edited: { ...value, [key]: inner.edited } };
    }
  }
  for (const { edited, ...what } of within(fields[name], name)) yield { ...what, fields: { ...fields, [name]: edited } };
}

/** The request less one member of an object inside `fields[name]`, for each such member that says anything. */
export const lessOneMember = (fields: Readonly<Record<string, unknown>>, name: string): Iterable<Edited> => editedObjects(fields, name, (object) =>
  Object.entries(object).filter(([, value]) => !isEmpty(value)).map(([key, value]) => ({ key, value, edited: Object.fromEntries(Object.entries(object).filter(([other]) => other !== key)) })));

/** The request with a member no client API has, for each object inside `fields[name]`. */
export const withUnlistedMember = (fields: Readonly<Record<string, unknown>>, name: string): Iterable<Edited> => editedObjects(fields, name, (object) =>
  Object.entries(UNLISTED).filter(([key]) => !(key in object)).map(([key, value]) => ({ key, value, edited: { ...object, [key]: value } })));
