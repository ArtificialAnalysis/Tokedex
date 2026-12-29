import type { CanonicalResponse } from '@tokedex/core/ir';

// Providers add members to their answers over time. No client is sent one that
// Tokedex does not read, because it may say what the operator pays. One inside
// what the model said could be content, so the fidelity report names it. One
// anywhere else, such as in the usage, is left out without a word. A member
// that is known to hold content, and that Tokedex cannot deliver, is a loss.

type Members = Readonly<Record<string, unknown>>;

/** A place inside what the model said, and the members read there. */
interface Place {
  /** Its path from the answer or from one stream event. `[*]` is every entry of a list. */
  readonly at: string;
  /** Its path in the finished answer, where a stream event names it otherwise. */
  readonly as?: string;
  readonly known: ReadonlySet<string>;
  /** Members that hold content no answer of ours has a place for. */
  readonly undelivered?: ReadonlySet<string>;
  /** The types read member by member, where one of another type is kept whole. */
  readonly types?: ReadonlySet<string>;
}

const names = (...members: readonly string[]): ReadonlySet<string> => new Set(members);
/** The same members read in several places, each written as `at` or as `at -> as`. */
const inPlaces = (known: ReadonlySet<string>, places: readonly string[], types?: ReadonlySet<string>): readonly Place[] =>
  places.map((place) => {
    const [at = '', as] = place.split(' -> ');
    return { at, known, ...(as === undefined ? {} : { as }), ...(types === undefined ? {} : { types }) };
  });

/** `undelivered` are the message's members that hold content nobody asked the host for. */
function chatPlaces(message: ReadonlySet<string>, undelivered: ReadonlySet<string>): readonly Place[] {
  return ['choices[*].message', 'choices[*].delta'].flatMap((at) => [
    ['', message, undelivered],
    ['.content[*]', names('type', 'text', 'thinking', 'signature', 'closed')],
    ['.content[*].thinking[*]', names('type', 'text')],
    ['.tool_calls[*]', names('index', 'id', 'type', 'function', 'extra_content')],
    ['.tool_calls[*].function', names('name', 'arguments')],
  ].map(([inside, known, content]) => ({
    at: `${at}${inside as string}`, as: `choices[*].message${inside as string}`, known: known as ReadonlySet<string>,
    ...(content === undefined ? {} : { undelivered: content as ReadonlySet<string> }),
  })));
}
// `channel` labels the text beside it as reasoning or answer, which the member that holds the text says already.
const CHAT_MESSAGE = ['role', 'content', 'refusal', 'reasoning', 'reasoning_content', 'tool_calls', 'channel'] as const;
export const CHAT_PLACES = chatPlaces(names(...CHAT_MESSAGE), names('annotations', 'audio', 'function_call'));
/** For a host whose own search says what it did beside the message. */
export const CHAT_SEARCH_PLACES = chatPlaces(names(...CHAT_MESSAGE, 'annotations', 'server_tool_calls'), names('audio', 'function_call'));

export const MESSAGES_PLACES: readonly Place[] = [
  // `caller` says that the model made the call itself: no request this API takes lets code make one.
  ...inPlaces(names('type', 'text', 'citations', 'thinking', 'signature', 'data', 'id', 'name', 'input', 'caller'), ['content[*]', 'content_block -> content[*]'],
    names('text', 'thinking', 'redacted_thinking', 'tool_use')),
  ...inPlaces(names('type', 'text', 'thinking', 'signature', 'partial_json', 'citation'), ['delta -> content[*]']),
];

const RESPONSES_ITEM = names(
  'type', 'id', 'status', 'role', 'phase', 'content', 'summary', 'encrypted_content', 'created_by', 'caller', 'call_id', 'name', 'namespace', 'arguments', 'input', 'output', 'is_error',
  'queries', 'results', 'action', 'actions', 'pending_safety_checks', 'acknowledged_safety_checks', 'container_id', 'code', 'outputs', 'result', 'server_label', 'error', 'tools',
  'approval_request_id', 'approve', 'reason', 'environment', 'max_output_length', 'operation', 'execution', 'fingerprint',
);
const RESPONSES_ITEM_TYPES = names(
  'message', 'reasoning', 'function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output', 'file_search_call', 'web_search_call', 'computer_call', 'computer_call_output',
  'code_interpreter_call', 'image_generation_call', 'mcp_call', 'mcp_list_tools', 'mcp_approval_request', 'mcp_approval_response', 'local_shell_call', 'local_shell_call_output', 'shell_call',
  'shell_call_output', 'apply_patch_call', 'apply_patch_call_output', 'tool_search_call', 'tool_search_output', 'additional_tools', 'compaction', 'context_compaction', 'program', 'program_output',
);
const RESPONSES_PART = names('type', 'text', 'annotations', 'logprobs', 'refusal', 'id', 'data', 'transcript', 'expires_at');
export const RESPONSES_PLACES: readonly Place[] = ['output[*]', 'response.output[*] -> output[*]', 'item -> output[*]'].flatMap((place) => {
  const [at, as = at] = place.split(' -> ');
  return [
    ...inPlaces(RESPONSES_ITEM, [`${at} -> ${as}`], RESPONSES_ITEM_TYPES),
    ...inPlaces(RESPONSES_PART, [`${at}.content[*] -> ${as}.content[*]`]),
    ...inPlaces(names('type', 'text'), [`${at}.summary[*] -> ${as}.summary[*]`]),
  ];
}).concat(inPlaces(RESPONSES_PART, ['part -> output[*].content[*]']));
/** An event that names the item it adds to. */
export const RESPONSES_DELTA_PLACES: readonly Place[] = [...RESPONSES_PLACES, ...inPlaces(names(
  'type', 'sequence_number', 'response_id', 'item_id', 'output_index', 'content_index', 'summary_index', 'annotation_index', 'item', 'part', 'annotation',
  'delta', 'text', 'refusal', 'logprobs', 'obfuscation', 'name', 'call_id', 'arguments', 'input', 'code',
), [' -> output[*]'])];

export const COHERE_PLACES: readonly Place[] = [
  ...inPlaces(names('role', 'content', 'tool_plan', 'tool_calls', 'citations'), ['message', 'delta.message -> message']),
  ...inPlaces(names('type', 'text', 'thinking'), ['message.content[*]', 'delta.message.content -> message.content[*]']),
  ...inPlaces(names('id', 'type', 'function'), ['message.tool_calls[*]', 'delta.message.tool_calls -> message.tool_calls[*]']),
  ...inPlaces(names('name', 'arguments'), ['message.tool_calls[*].function', 'delta.message.tool_calls.function -> message.tool_calls[*].function']),
];

const CONVERSE_BLOCK = 'output.message.content[*]';
export const CONVERSE_PLACES: readonly Place[] = [
  ...inPlaces(names('role', 'content'), ['output.message']),
  ...inPlaces(names('toolUseId', 'name', 'input', 'type'), [`${CONVERSE_BLOCK}.toolUse`, `start.toolUse -> ${CONVERSE_BLOCK}.toolUse`, `delta.toolUse -> ${CONVERSE_BLOCK}.toolUse`]),
  ...inPlaces(names('text', 'signature'), [`${CONVERSE_BLOCK}.reasoningContent.reasoningText`]),
];

export const GEMINI_PLACES = inPlaces(names('role', 'parts'), ['candidates[*].content']);

const isMembers = (value: unknown): value is Members => typeof value === 'object' && value !== null && !Array.isArray(value);
/** Null, an empty text and an empty list or object say nothing, as leaving the member out does. */
const saysNothing = (value: unknown): boolean => value === undefined || value === null || value === ''
  || (typeof value === 'object' && Object.keys(value).length === 0);

function placed(value: unknown, path: string): readonly Members[] {
  const found = path === '' ? [value] : path.split('.').reduce<readonly unknown[]>((values, step) => {
    const list = step.endsWith('[*]');
    const name = list ? step.slice(0, -3) : step;
    return values.flatMap((entry) => {
      const member = isMembers(entry) ? entry[name] : undefined;
      return list ? (Array.isArray(member) ? member as readonly unknown[] : []) : [member];
    });
  }, [value]);
  return found.filter(isMembers);
}

const EXTENSION = 'tokedex.answer';

/** Collects the paths of the members inside what the model said that no client is sent. */
export class UnknownMembers {
  readonly #unknown = new Set<string>();
  readonly #undelivered = new Set<string>();

  /** Notes those that `answer`, a whole answer or one stream event, holds in `places`. */
  note(answer: unknown, places: readonly Place[]): void {
    for (const { at, as = at, known, undelivered, types } of places) {
      for (const value of placed(answer, at)) {
        if (types === undefined || types.has(value['type'] as string)) this.leaveOut(value, known, `$${as === '' ? '' : `.${as}`}`, undelivered);
      }
    }
  }

  /** `value` with its known members only. It notes the others. */
  leaveOut(value: Members, known: ReadonlySet<string>, path: string, undelivered?: ReadonlySet<string>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(value).filter(([name, member]) => {
      if (known.has(name)) return true;
      if (!saysNothing(member)) (undelivered?.has(name) ? this.#undelivered : this.#unknown).add(`${path}.${name}`);
      return false;
    }));
  }

  /** The canonical response with those paths on it, where the fidelity report finds them. */
  on(response: CanonicalResponse): CanonicalResponse {
    const paths = {
      ...(this.#unknown.size === 0 ? {} : { unknown_members: [...this.#unknown] }),
      ...(this.#undelivered.size === 0 ? {} : { undelivered_content: [...this.#undelivered] }),
    };
    return Object.keys(paths).length === 0 ? response : { ...response, extensions: { ...response.extensions, [EXTENSION]: paths } };
  }
}

function pathsOn(response: CanonicalResponse, kind: 'unknown_members' | 'undelivered_content'): readonly string[] {
  const paths = response.extensions?.[EXTENSION]?.[kind];
  return Array.isArray(paths) ? paths.filter((path): path is string => typeof path === 'string') : [];
}
export const unknownMemberPaths = (response: CanonicalResponse): readonly string[] => pathsOn(response, 'unknown_members');
export const undeliveredContentPaths = (response: CanonicalResponse): readonly string[] => pathsOn(response, 'undelivered_content');
