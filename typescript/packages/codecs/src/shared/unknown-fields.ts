import type { CanonicalResponseRequest, FidelityIssue, ProviderDegradationRule, ProviderProfile, ProviderRequestFeature } from '@tokedex/core/ir';
import { pathedItems } from './pathed-items.js';
import { unsentRawFields, type ProviderApi } from './request-fields.js';

// Fields the router has no name for, and raw ones the target API has no place
// for. It can't tell what one asks for, so it never leaves one out without a word.
//
// A Responses host is sent what a Responses caller added. Everywhere else the
// place decides. In a setting, such as a tool or the output format, the field
// may ask for a capability, so it is refused. In the conversation it is far more
// often a client's own label, or a provider's field echoed back: best effort
// sends the message without it and names it in the report, and strict refuses.

type OmittedCode = `provider.degradation.${string}.unknown_field_omitted`;
type Extended = { readonly extensions?: Readonly<Record<string, Readonly<Record<string, unknown>>>> } | null | undefined;
interface Located { readonly node: Extended; readonly path: string }
interface Placed extends Located { readonly place: 'item' | 'part' }

const RESPONSES = 'openai.responses';
const FEATURE: ProviderRequestFeature = 'input.unknown_field';
// The one path a compiled degradation decision can name.
const PATH = '$.input';
const NAME = 'unknown field';

/** Where the Chat decoder lists the unknown fields of a conversation: no target takes one, so it keeps only their paths. */
export const UNKNOWN_FIELDS_EXTENSION = 'tokedex.unknown-fields';

// A report travels in a header, so it names each kind of place once and few names.
const MAX_NAMED = 16;
const PLAIN_NAME = /^[\w.$-]{1,64}$/u;

/** The path of an unknown field with every position left open, so a field on each message is one entry. */
export function unknownFieldPath(owner: string, name: string): string {
  return `${owner.replace(/\[\d+\]/gu, '[*]')}.${PLAIN_NAME.test(name) ? name : '?'}`;
}

function located(values: unknown, path: string): readonly Located[] {
  return Array.isArray(values) ? values.map((node, index) => ({ node: node as Extended, path: `${path}[${index}]` })) : [];
}

function settings(request: CanonicalResponseRequest): readonly Located[] {
  // The other kinds of tool have checks of their own.
  const tools = located(request.tools, '$.tools').filter((_, index) => ['function', 'custom'].includes(request.tools![index]!.type));
  return [{ node: request, path: '$' }, { node: request.text, path: '$.text' }, { node: request.reasoning, path: '$.reasoning' }, ...tools];
}

function conversation(request: CanonicalResponseRequest): readonly Placed[] {
  const parts = (values: unknown, path: string): readonly Placed[] => located(values, path).map((part) => ({ ...part, place: 'part' }));
  return pathedItems(request).flatMap(({ item, path }): readonly Placed[] => {
    const own = { node: item as Extended, path, place: 'item' } as const;
    if (item.type === 'message') return [own, ...parts(item.content, `${path}.content`)];
    if (item.type === 'reasoning') return [own, ...parts(item.content, `${path}.content`), ...parts(item.summary, `${path}.summary`)];
    if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') return [own, ...parts(item.output, `${path}.output`)];
    return item.type === 'function_call' || item.type === 'custom_tool_call' ? [own] : [];
  });
}

/** The raw Responses fields at a place. One set to null asks for nothing. */
const rawResponsesFields = (node: Extended): readonly string[] =>
  Object.entries(node?.extensions?.[RESPONSES] ?? {}).flatMap(([key, value]) => value === null ? [] : [key]);

/** The refusal of each raw Responses field on a setting, for a target that takes none there. */
export const rawSettingIssues = (node: Extended, path: string, reason: string): readonly FidelityIssue[] =>
  rawResponsesFields(node).map((key) => ({ path: `${path}.extensions.${RESPONSES}.${key}`, feature: `raw Responses field ${key}`, fidelity: 'unsupported', reason }));

const UNREAD_EXTENSIONS = {
  providerOptions: (request: CanonicalResponseRequest): Extended => request.providerOptions,
  'providerOptions.openai': (request: CanonicalResponseRequest): Extended => request.providerOptions?.openai,
  'providerOptions.anthropic': (request: CanonicalResponseRequest): Extended => request.providerOptions?.anthropic,
  'providerOptions.google': (request: CanonicalResponseRequest): Extended => request.providerOptions?.google,
};

/**
 * The refusal of raw fields put in the `extensions` of a setting whose own fields a target is
 * sent one by one, so that no raw field of it ever is. An option of another provider is refused
 * whole.
 */
export const unreadExtensionIssues = (request: CanonicalResponseRequest, places: readonly (keyof typeof UNREAD_EXTENSIONS)[]): readonly FidelityIssue[] => places.flatMap((place) =>
  Object.values(UNREAD_EXTENSIONS[place](request)?.extensions ?? {}).some((fields) => Object.values(fields ?? {}).some((value) => value != null))
    ? [{ path: `$.${place}.extensions`, feature: 'raw fields nothing reads', fidelity: 'unsupported' as const, reason: 'Raw fields are sent only from the `extensions` of the request itself, or of an item, a tool or a setting the API takes them on.' }] : []);

/** The refusal of a raw `stream` for the API a target speaks: the call chooses how the answer is delivered, so a raw field can't. */
export const rawStreamIssues = (request: CanonicalResponseRequest, dialect: string): readonly FidelityIssue[] => request.extensions?.[dialect]?.['stream'] === undefined ? [] : [{
  path: `$.extensions.${dialect}.stream`, feature: 'raw stream field', fidelity: 'unsupported', reason: 'The call sets how the answer is delivered: use the streaming method, or `stream` on the request.',
}];

/** The refusal of each raw field in `extensions["openai.chat"]`, which no Chat Completions host is sent. */
export const rawChatIssues = (request: CanonicalResponseRequest): readonly FidelityIssue[] => Object.entries(request.extensions?.['openai.chat'] ?? {}).flatMap(([key, value]) => value === null ? [] : [{
  path: `$.extensions.openai.chat.${key}`, feature: `raw Chat Completions field ${key}`, fidelity: 'unsupported' as const, reason: 'A Chat Completions host is sent the raw fields in `providerOptions.other`, under its provider\'s name.',
}]);

export const responsesOnly = (target: string): string => `Only the Responses API is sent this field. ${target} has none for it.`;

/**
 * The issues for the unknown fields a target is not sent, and the feature that
 * lets its reviewed rule omit those in the conversation. There a raw field in
 * the API's own name that it has no place for is one of them.
 */
export function unknownFieldIssues(
  request: CanonicalResponseRequest,
  profile: ProviderProfile,
  api: ProviderApi,
  target: string,
): { readonly issues: readonly FidelityIssue[]; readonly features: readonly ProviderRequestFeature[] } {
  const listed = request.extensions?.[UNKNOWN_FIELDS_EXTENSION]?.['paths'];
  const paths = new Set(Array.isArray(listed) ? listed as readonly string[] : []);
  const issues: FidelityIssue[] = [];
  if (api !== RESPONSES) {
    // Codex labels its requests with `client_metadata`, which asks the model nothing.
    for (const { node, path } of settings(request)) issues.push(...rawSettingIssues(node, path, responsesOnly(target)).filter((issue) => issue.path !== `$.extensions.${RESPONSES}.client_metadata`));
    for (const { node, path, place } of conversation(request)) {
      // An item's status has a note of its own.
      const unsent = [...rawResponsesFields(node).filter((key) => key !== 'status'), ...unsentRawFields(api, place, { ...node })];
      for (const key of unsent) paths.add(unknownFieldPath(path, key));
    }
  }
  if (paths.size === 0) return { issues, features: [] };
  const named = [...paths].slice(0, MAX_NAMED);
  const more = paths.size > MAX_NAMED ? ` and ${paths.size - MAX_NAMED} more` : '';
  const code = profile.degradations?.find((rule) => rule.when.all?.includes(FEATURE))?.code;
  issues.push({ ...(code === undefined ? {} : { code }), path: PATH, relatedPaths: named, feature: NAME, fidelity: 'unsupported', reason: `${target} has no field for ${named.join(', ')}${more}.` });
  return { issues, features: [FEATURE] };
}

export function unknownFieldDegradation(code: OmittedCode, target: string): ProviderDegradationRule {
  return {
    code, when: { all: [FEATURE] }, path: PATH, namesRelatedPaths: true, feature: NAME, action: 'omit', semantic: 'operational',
    source: FEATURE, target: 'provider_default', reason: `${target} has no field for this, so the conversation is sent without it.`,
  };
}
