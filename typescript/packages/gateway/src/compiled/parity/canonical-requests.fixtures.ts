// Every request the three SDKs are compared on: each field of the SDKs' own
// request type with values that ask for something and values that ask for
// nothing, each kind of item and tool, raw fields for the provider API, and
// tool settings that affect each other.
import type { CanonicalResponseRequest, ToolChoice, ToolDefinition } from '@tokedex/core/ir';

import { canonicalInputs, canonicalTools, unknownRaw } from './canonical-items.fixtures.js';
import { chatFields, fieldRows, geminiFields, messageFields, responseFields, schema, type Fields } from './request-fields.fixtures.js';

type Request = Readonly<Record<string, unknown>>;
/** One request, by a name that says what it adds to the plain question. */
export interface CanonicalRow { readonly name: string; readonly request: Request }

const question = 'Reply ready.';
const lookup = { type: 'function', name: 'lookup', parameters: schema } as const;
const exec = { type: 'custom', name: 'exec' } as const;
const named: ReadonlyMap<unknown, string> = new Map<unknown, string>([...Object.entries(canonicalInputs), ...Object.entries(canonicalTools)].map(([name, value]) => [value, name]));

const canonicalFields: Fields<CanonicalResponseRequest> = {
  model: { tokedex: 'selects the route' },
  input: { asks: [...Object.values(canonicalInputs), { type: 'token_ids', tokenIds: [1, 2] }, { type: 'prompt_batch', prompts: ['One.', 'Two.'] }], neutral: ['', []] },
  instructions: { asks: ['Be brief.', [{ type: 'message', role: 'developer', content: 'Be brief.' }]], neutral: [null, '', []] },
  stream: { neutral: [false, null] },
  streamOptions: { fields: { includeObfuscation: { asks: [false], neutral: [true] }, includeUsage: { asks: [false], neutral: [true] } } },
  fidelity: { tokedex: 'the policy each request is sent under' },
  background: { asks: [true], neutral: [false, null] },
  store: { asks: [true], neutral: [false, null] },
  previousResponseId: { asks: ['resp_1'], neutral: [null] },
  conversation: { asks: ['conv_1', { id: 'conv_1' }, { type: 'new' }], neutral: [null] },
  prompt: { asks: [{ id: 'pmpt_1', version: '2', variables: { key: 'a' } }], neutral: [null] },
  truncation: { asks: ['auto'], neutral: ['disabled', null] },
  contextManagement: { asks: [[{ type: 'compaction', compact_threshold: 100000 }]], neutral: [null, []] },
  user: { asks: ['caller'], neutral: [null] },
  tools: { asks: Object.values(canonicalTools).map((tool) => [tool]), neutral: [[], null] },
  toolChoice: { with: { tools: [lookup] }, asks: ['none', 'required', { type: 'function', name: 'lookup' }, { type: 'web_search' }], neutral: ['auto', null] },
  parallelToolCalls: { with: { tools: [lookup] }, asks: [false], neutral: [true, null] },
  maxToolCalls: { with: { tools: [lookup] }, asks: [1], neutral: [null] },
  temperature: { asks: [0.5], neutral: [null] },
  topP: { asks: [0.5], neutral: [null] },
  maxOutputTokens: { asks: [64], neutral: [null] },
  stop: { asks: ['END', ['END', 'STOP']], neutral: [null, []] },
  topK: { asks: [5], neutral: [null] },
  frequencyPenalty: { asks: [0.5], neutral: [null, 0] },
  presencePenalty: { asks: [0.5], neutral: [null, 0] },
  logitBias: { asks: [{ 50256: -100 }], neutral: [null, {}] },
  seed: { asks: [7], neutral: [null] },
  logprobs: { asks: [{ enabled: true }, { enabled: true, topLogprobs: 2 }], neutral: [null, { enabled: false }] },
  text: { fields: {
    format: { asks: [{ type: 'json_object' }, { type: 'json_schema', name: 'answer', schema }, { type: 'json_schema', name: 'answer', schema, strict: true, description: 'The answer.' }, { type: 'grammar', syntax: 'lark', definition: 'start: "ready"' }, { type: 'python' }], neutral: [{ type: 'text' }, null] },
    verbosity: { asks: ['low'], neutral: [null] },
    extensions: { asks: [unknownRaw] },
  } },
  reasoning: { fields: {
    mode: { asks: ['adaptive', 'pro'], neutral: [null] },
    effort: { asks: ['none', 'low', 'high', 'max', 50], neutral: [null] },
    summary: { asks: ['auto', 'detailed'], neutral: [null] },
    context: { asks: ['all_turns'], neutral: [null] },
    budgetTokens: { asks: [2048], neutral: [null] },
    display: { asks: ['summarized', 'omitted'], neutral: [null] },
    includeThoughts: { asks: [true, false] },
    extensions: { asks: [unknownRaw] },
  } },
  modalities: { asks: [['text', 'audio']], neutral: [null, ['text']] },
  audio: { with: { modalities: ['text', 'audio'] }, asks: [{ format: 'wav', voice: 'alloy' }], neutral: [null] },
  include: { asks: [['reasoning.encrypted_content'], ['message.output_text.logprobs'], ['file_search_call.results']], neutral: [null, []] },
  metadata: { asks: [{ tag: 'fixture' }], neutral: [null, {}] },
  serviceTier: { asks: ['flex', 'priority'], neutral: [null, 'auto'] },
  promptCache: { fields: {
    key: { asks: ['stable'], neutral: [null] },
    retention: { asks: ['24h'], neutral: [null] },
    mode: { asks: ['explicit'], neutral: [null] },
    ttl: { asks: ['1h'], neutral: [null] },
    extensions: { asks: [unknownRaw] },
  } },
  candidateCount: { asks: [2], neutral: [null, 1] },
  bestOf: { asks: [2], neutral: [null, 1] },
  echo: { asks: [true], neutral: [null, false] },
  suffix: { asks: ['END'], neutral: [null] },
  providerOptions: { fields: {
    openai: { fields: {
      prediction: { asks: [{ type: 'content', content: 'ready' }], neutral: [null] },
      moderation: { asks: [{ mode: 'strict' }], neutral: [null] },
      safetyIdentifier: { asks: ['caller'], neutral: [null] },
      extensions: { asks: [unknownRaw] },
    } },
    anthropic: { fields: {
      betas: { asks: [['fixture-beta']], neutral: [[]] },
      container: { asks: ['container_1', { id: 'container_1' }], neutral: [null] },
      mcpServers: { asks: [[{ type: 'url', name: 'docs', url: 'https://mcp.example.com' }]], neutral: [null, []] },
      outputConfig: { asks: [{ effort: 'low' }], neutral: [null, {}] },
      extensions: { asks: [unknownRaw] },
    } },
    google: { fields: {
      safetySettings: { asks: [[{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' }]], neutral: [null, []] },
      cachedContent: { asks: ['cachedContents/1'], neutral: [null] },
      extensions: { asks: [unknownRaw] },
    } },
    other: { asks: [{ elsewhere: { fixture_field: 1 } }], neutral: [{}, { elsewhere: {} }] },
    extensions: { asks: [unknownRaw] },
  } },
  extensions: { asks: [{ elsewhere: { fixture_field: 1 } }], neutral: [{}, { elsewhere: {} }] },
};

const label = (value: unknown): string => named.get(value) ?? (Array.isArray(value) && value.length === 1 ? named.get(value[0]) : undefined) ?? JSON.stringify(value);
const row = (name: string, fields: Request): CanonicalRow => ({ name, request: { input: question, ...fields } });
const fieldRequests = fieldRows(canonicalFields).map(({ field, value, fields }) => row(`${field}: ${label(value)}`, fields));

const choices: Readonly<Record<string, ToolChoice | undefined>> = {
  absent: undefined, auto: 'auto', none: 'none', required: 'required', 'the function': { type: 'function', name: 'lookup' }, 'the custom tool': { type: 'custom', name: 'lookup' },
  'allowed tools': { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'function', name: 'lookup' }] },
};
const toolSets: Readonly<Record<string, readonly ToolDefinition[] | undefined>> = { 'no tools': undefined, 'an empty list': [], 'one function': [lookup], 'one name for both kinds': [lookup, { ...exec, name: 'lookup' }] };
/** Tools, the choice between them and parallel calls, in every combination. */
const toolRequests = Object.entries(toolSets).flatMap(([set, offered]) => Object.entries(choices).flatMap(([choice, toolChoice]) => [undefined, true, false].map((parallel) =>
  row(`${set}, choice ${choice}, parallel ${parallel ?? 'absent'}`, { ...(offered === undefined ? {} : { tools: offered }), ...(toolChoice === undefined ? {} : { toolChoice }), ...(parallel === undefined ? {} : { parallelToolCalls: parallel }) }))));

/** Where a caller writes raw fields for each provider API, and the fields that API has. */
const RAW: Readonly<Record<string, { readonly extension: string; readonly other: string; readonly fields: Readonly<Record<string, unknown>> }>> = {
  'openai.responses': { extension: 'openai.responses', other: 'openai', fields: responseFields },
  'openai.chat-completions': { extension: 'openai.chat', other: 'openai', fields: chatFields },
  'anthropic.messages': { extension: 'anthropic.messages', other: 'anthropic', fields: messageFields },
  'google.generate-content': { extension: 'google.gemini', other: 'google', fields: geminiFields },
};
/** Fields the tables leave to Tokedex, and names no request type has, which a raw bag can hold all the same. */
const unlisted: Request = { model: 'another', stream: true, stream_options: { include_usage: true }, headers: { 'x-fixture': 'a' }, fixture_field: 1 };
const rawFields = ({ fields }: { readonly fields: Readonly<Record<string, unknown>> }): Request => ({
  ...Object.fromEntries(fieldRows(fields).toReversed().map(({ field, fields: { [field.split('.')[0]!]: value } }) => [field.split('.')[0]!, value])), ...unlisted,
});
/** Raw fields one at a time, in each bag a caller can put them in, for the API that serves the request, and two fields for each of the others. */
function rawRequests(api: string): readonly CanonicalRow[] {
  const own = RAW[api];
  const inExtension = (name: string, fields: Request) => Object.entries(fields).map(([field, value]) => row(`raw ${field} in extensions.${name}`, { extensions: { [name]: { [field]: value } } }));
  const inOption = (name: string, fields: Request) => Object.entries(fields).map(([field, value]) => row(`raw ${field} in providerOptions.other.${name}${own === undefined ? '' : ` for ${api}`}`, { providerOptions: { other: { [name]: { [field]: value } } } }));
  const fields = own === undefined ? unlisted : rawFields(own);
  return [
    ...(own === undefined ? [] : inExtension(own.extension, fields)),
    ...inOption('$provider', fields),
    ...Object.values(RAW).filter((each) => each !== own).flatMap((other) => inExtension(other.extension, { fixture_field: 1, metadata: rawFields(other)['metadata'] ?? { tag: 'fixture' } })),
    ...['openai', 'anthropic', 'google'].flatMap((name) => inOption(name, name === own?.other ? fields : { fixture_field: 1 })),
  ];
}

/** The plain question, which every other request adds something to. */
export const PLAIN = 'a question';
/** Every request to compare on one provider API. `$provider` stands for the provider that serves it. */
export const canonicalRequests = (api: string): readonly CanonicalRow[] => [row(PLAIN, {}), ...fieldRequests, ...toolRequests, ...rawRequests(api)];
