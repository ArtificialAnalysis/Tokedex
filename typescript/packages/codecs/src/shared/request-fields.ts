// The canonical fields each provider API sends, or answers for in a check of
// its own. A field missing here is refused by name. A field added to the
// canonical request is refused until a codec sends it, so no codec can leave
// it out unnoticed. The same goes for a raw field beside the canonical ones,
// in the `extensions` of the API's own name: one on a setting is refused here,
// and one in the conversation is reported with its unknown fields.
import type { CanonicalResponseRequest, FidelityIssue } from '@tokedex/core/ir';

export type ProviderApi =
  | 'openai.chat-completions' | 'openai.responses' | 'anthropic.messages'
  | 'google.generate-content' | 'bedrock.converse' | 'cohere.chat';

type Fields = Readonly<Record<string, unknown>>;

/** A part of the request that has fields of its own. */
interface Node {
  readonly place: 'request' | 'control' | 'tool' | 'item' | 'part';
  readonly kind: string;
  readonly fields: Fields;
  readonly path: string;
  /** Whether it is part of the conversation, where a raw field is reported with the unknown ones. */
  readonly conversation?: boolean;
}

// Where an item came from. None of it asks the provider for anything.
const PROVENANCE: ReadonlySet<string> = new Set([
  'type', 'id', 'idSource', 'status', 'phase', 'assistantMessageId', 'callIdSource', 'argumentsMalformed', 'createdBy',
]);

const REQUEST: ReadonlySet<string> = new Set<keyof CanonicalResponseRequest>([
  'model', 'input', 'instructions', 'stream', 'streamOptions', 'tools', 'toolChoice', 'parallelToolCalls', 'temperature', 'topP',
  'maxOutputTokens', 'stop', 'text', 'reasoning', 'promptCache', 'metadata', 'contextManagement', 'candidateCount', 'logprobs',
  'providerOptions', 'fidelity', 'extensions',
]);

const empty = (value: unknown): boolean => typeof value === 'object' && value !== null && Object.keys(value).length === 0;
// What every API does anyway, so one with no field for the setting loses nothing.
const USUAL: { readonly [K in keyof CanonicalResponseRequest]?: (value: NonNullable<CanonicalResponseRequest[K]>) => boolean } = {
  background: (value) => !value,
  candidateCount: (value) => value === 1,
  contextManagement: empty,
  include: empty,
  logitBias: empty,
  logprobs: (value) => value.enabled === false,
  modalities: (value) => value.every((modality) => modality === 'text'),
  store: (value) => !value,
  serviceTier: (value) => value === 'auto',
  truncation: (value) => value === 'disabled',
};

/** Whether a setting asks for anything beyond what an API does without it. */
export function asksFor<K extends keyof CanonicalResponseRequest>(request: CanonicalResponseRequest, setting: K): boolean {
  const value = request[setting];
  return value !== undefined && value !== null && USUAL[setting]?.(value) !== true;
}

const SETTINGS = ['reasoning', 'text', 'promptCache', 'logprobs', 'streamOptions', 'providerOptions'] as const;
const OPTIONS = ['openai', 'anthropic', 'google'] as const;

/** The settings without their null members. Null leaves a setting to the provider, as leaving it out does. */
function stated<T extends object>(settings: T): T | undefined {
  const kept = Object.entries(settings).filter(([, value]) => value !== null && value !== undefined);
  if (kept.length === 0) return undefined;
  return kept.length === Object.keys(settings).length ? settings : Object.fromEntries(kept) as T;
}

/** The request without the settings it leaves to the provider, which no API needs a field for. */
export function withoutNullSettings(request: CanonicalResponseRequest): CanonicalResponseRequest {
  const result: Record<string, unknown> = { ...request };
  let changed = false;
  const settle = (into: Record<string, unknown>, name: string): void => {
    const value = into[name];
    if (typeof value !== 'object' || value === null) return;
    const kept = stated(value);
    if (kept === value) return;
    changed = true;
    if (kept === undefined) delete into[name]; else into[name] = kept;
  };
  if (request.providerOptions != null) {
    const options: Record<string, unknown> = { ...request.providerOptions };
    for (const name of OPTIONS) settle(options, name);
    if (changed) result['providerOptions'] = options;
  }
  for (const name of SETTINGS) settle(result, name);
  return changed ? result as unknown as CanonicalResponseRequest : request;
}

const CONTROLS: Readonly<Record<string, readonly string[]>> = {
  reasoning: ['mode', 'effort', 'summary', 'context', 'budgetTokens', 'display', 'includeThoughts'],
  text: ['format', 'verbosity'],
  promptCache: ['key', 'retention', 'mode', 'ttl'],
  logprobs: ['enabled', 'topLogprobs'],
  streamOptions: ['includeUsage', 'includeObfuscation'],
};

const TOOLS: Readonly<Record<string, readonly string[]>> = {
  function: ['name', 'description', 'parameters', 'strict', 'promptCacheBreakpoint'],
  // Where a function that takes one string stands in for it.
  custom: ['name', 'description', 'format', 'promptCacheBreakpoint'],
};
const CALL = ['callId', 'name', 'namespace', 'caller', 'promptCacheBreakpoint'];
const ITEMS: Readonly<Record<string, readonly string[]>> = {
  message: ['role', 'content', 'name'],
  reasoning: ['content', 'summary', 'encryptedContent', 'providerState'],
  function_call: [...CALL, 'arguments', 'providerState'],
  function_call_output: [...CALL, 'output', 'isError'],
  custom_tool_call: [...CALL, 'input'],
  custom_tool_call_output: [...CALL, 'output'],
};
const PARTS: Readonly<Record<string, readonly string[]>> = {
  input_text: ['text', 'promptCacheBreakpoint'],
  input_image: ['source', 'detail', 'promptCacheBreakpoint'],
  input_file: ['source', 'filename', 'detail', 'promptCacheBreakpoint'],
  input_audio: ['source', 'format'],
  input_video: ['source'],
  // Each codec that can't send text's replay state or probabilities says so itself.
  output_text: ['text', 'annotations', 'logprobs', 'promptCacheBreakpoint', 'providerState'],
  refusal: ['refusal'],
  reasoning_text: ['text', 'providerState'],
  summary_text: ['text'],
};
// What only Responses takes back.
const RESPONSES_ITEMS: Readonly<Record<string, readonly string[]>> = {
  computer_call_output: ['callId', 'output', 'acknowledgedSafetyChecks'],
  additional_tools: ['role', 'tools'],
  item_reference: [],
  compaction: ['encryptedContent'],
  context_compaction: ['encryptedContent'],
  compaction_trigger: ['payload'],
};
const RESPONSES_PARTS: Readonly<Record<string, readonly string[]>> = {
  output_audio: ['data', 'transcript', 'expiresAt', 'format', 'providerState'],
};

/** The name an API's raw fields go by in `extensions`. */
const RAW_NAMESPACE: Readonly<Record<ProviderApi, string>> = {
  'openai.chat-completions': 'openai.chat',
  'openai.responses': 'openai.responses',
  'anthropic.messages': 'anthropic.messages',
  'google.generate-content': 'google.gemini',
  'bedrock.converse': 'bedrock.converse',
  'cohere.chat': 'cohere.chat',
};

const DOCUMENT = ['context', 'citations', 'contentSource', 'title'];
// The raw fields each API sends from below the top of the request, or answers
// for there. The top has a merge of its own, except on Cohere, which takes none.
// The raw fields of a prompt cache hint are never here: where the hint is left
// out whole, so are they, and a codec that sends the hint says what it leaves out.
const RAW: Readonly<Record<ProviderApi, Readonly<Record<string, readonly string[] | 'any'>>>> = {
  'openai.chat-completions': { 'part output_text': ['logprobs'] },
  'openai.responses': { 'control reasoning': 'any', 'control text': 'any', tool: 'any', item: 'any', part: 'any' },
  'anthropic.messages': {
    'control reasoning': 'any',
    'tool web_search': 'any',
    // Claude's own search and its results, and the deployment that answered.
    'item web_search_call': ['call', 'result', 'deployment'],
    'part input_image': DOCUMENT,
    'part input_file': DOCUMENT,
  },
  'google.generate-content': {
    'tool function': ['functionParametersField'],
    'item message': ['returnedUnsigned'],
    'item reasoning': ['returnedUnsigned'],
    'item function_call': ['returnedUnsigned'],
    'item custom_tool_call': ['returnedUnsigned'],
    'item function_call_output': ['functionResponse', 'functionResponseIdPresent'],
    'item custom_tool_call_output': ['functionResponse', 'functionResponseIdPresent'],
    // Gemini's own check of an attachment says which of them it takes.
    'part input_image': 'any',
    'part input_file': 'any',
    'part input_audio': 'any',
    'part input_video': 'any',
  },
  'bedrock.converse': {},
  'cohere.chat': {},
};

function own<Value>(table: Readonly<Record<string, Value>>, key: string): Value | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

function isFields(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The fields an API sends of a part of the request, or undefined where its codec sends them all or refuses the kind whole. */
function sentFields(api: ProviderApi, { place, kind }: Node): readonly string[] | undefined {
  const responses = api === 'openai.responses';
  switch (place) {
    case 'control': return own(CONTROLS, kind);
    case 'tool':
      if (responses) return undefined;
      return kind.startsWith('web_search') && api === 'anthropic.messages' ? ['userLocation'] : own(TOOLS, kind);
    case 'item': return own(ITEMS, kind) ?? (responses ? own(RESPONSES_ITEMS, kind) : undefined);
    case 'part': return own(PARTS, kind) ?? (responses ? own(RESPONSES_PARTS, kind) : undefined);
    default: return undefined;
  }
}

function entries(value: unknown): readonly (readonly [number, Fields])[] {
  return Array.isArray(value) ? value.flatMap((entry: unknown, index) => isFields(entry) ? [[index, entry] as const] : []) : [];
}

function nodesOf(request: Fields, api: ProviderApi): Node[] {
  const nodes: Node[] = api === 'cohere.chat' ? [{ place: 'request', kind: '', fields: request, path: '$' }] : [];
  for (const kind of Object.keys(CONTROLS)) {
    const fields = request[kind];
    if (isFields(fields)) nodes.push({ place: 'control', kind, fields, path: `$.${kind}` });
  }
  const add = (place: Node['place'], fields: Fields, path: string, conversation = false): void => {
    if (typeof fields['type'] === 'string') nodes.push({ place, kind: fields['type'], fields, path, conversation });
  };
  for (const [index, tool] of entries(request['tools'])) add('tool', tool, `$.tools[${index}]`);
  for (const list of ['instructions', 'input']) {
    for (const [index, item] of entries(request[list])) {
      const conversation = typeof item['type'] === 'string' && Object.hasOwn(ITEMS, item['type']);
      add('item', item, `$.${list}[${index}]`, conversation);
      for (const content of ['content', 'summary', 'output']) {
        for (const [position, part] of entries(item[content])) add('part', part, `$.${list}[${index}].${content}[${position}]`, conversation);
      }
    }
  }
  return nodes;
}

/** The raw fields in the API's own name that it is not sent from a part of the request. One set to null asks for nothing. */
export function unsentRawFields(api: ProviderApi, place: Node['place'], fields: Fields, kind = typeof fields['type'] === 'string' ? fields['type'] : ''): readonly string[] {
  const extensions = fields['extensions'];
  const raw = isFields(extensions) ? extensions[RAW_NAMESPACE[api]] : undefined;
  const taken = own(RAW[api], `${place} ${kind}`) ?? own(RAW[api], place) ?? [];
  if (!isFields(raw) || taken === 'any' || kind === 'promptCache') return [];
  return Object.entries(raw).flatMap(([field, value]) => value === null || taken.includes(field) ? [] : [field]);
}

function rawIssues(api: ProviderApi, { place, kind, fields, path, conversation }: Node): FidelityIssue[] {
  return conversation === true ? [] : unsentRawFields(api, place, fields, kind).map((field) => ({
    path: `${path}.extensions.${RAW_NAMESPACE[api]}.${field}`, feature: field, fidelity: 'unsupported',
    reason: 'The provider API has no reviewed place for this raw field here.',
  }));
}

/**
 * Every field the caller set that the provider API neither gets nor has a
 * check for. `answered` holds the top-level fields the codec sends or refuses
 * besides those every API does, and `issues` what it has refused already: a
 * tool, item or part refused whole needs no second refusal.
 */
export function unsentFieldIssues(
  request: CanonicalResponseRequest,
  api: ProviderApi,
  answered: readonly (keyof CanonicalResponseRequest)[],
  issues: readonly FidelityIssue[],
): FidelityIssue[] {
  const top: Fields = { ...request };
  const whole = new Set(issues.filter((issue) => issue.fidelity === 'unsupported').map((issue) => issue.path));
  const refused = (path: string, field: string): FidelityIssue => ({ path: `${path}.${field}`, feature: field, fidelity: 'unsupported' });
  return [
    ...Object.entries(top)
      .filter(([field]) => asksFor(request, field as keyof CanonicalResponseRequest) && !REQUEST.has(field) && !answered.some((known) => known === field))
      .map(([field]) => refused('$', field)),
    ...nodesOf(top, api).filter((node) => !whole.has(node.path) || node.place === 'control').flatMap((node) => {
      const sent = sentFields(api, node);
      return [
        ...rawIssues(api, node),
        ...(sent === undefined ? [] : Object.entries(node.fields)
          .filter(([field, value]) => value != null && field !== 'extensions' && !sent.includes(field) && !PROVENANCE.has(field))
          .map(([field]) => refused(node.path, field))),
      ];
    }),
  ];
}
