import type {
  Annotation, CanonicalResponseRequest, FidelityIssue, FidelityPolicy, InputContentPart, InputItem, OutputContentPart, OutputTextPart, ProviderDegradationRule,
  ProviderProfile, ProviderRequestAnalysis, ProviderRequestFeature,
} from '@tokedex/core/ir';
import { withLoss } from './approved-loss.js';
import { isPublicSearchUrl } from './public-wire.js';
import { withoutNullSettings } from './request-fields.js';
import { namesCaller, withoutCaller } from './tool-caller.js';
import { asksPdfDetail } from './file-detail.js';
import { cacheControl as messagesCacheBreakpoint } from '../anthropic/native/cache-control.js';

export { withoutCacheBreakpoints } from './foreign-cache-breakpoint.js';
export { namesCaller } from './tool-caller.js';

// What a conversation can hold that only some APIs have a place for: what made
// a tool call, a refusal's own part, a provider's search, a block that says
// which model answered. The caller didn't choose any of it for this target. It
// is what an earlier turn returned, often from another provider.
//
// Best effort sends the conversation without it, keeps every text in it as
// ordinary text and names each place in the report. Strict refuses the target.

type OmittedCode = `provider.degradation.${string}.conversation_detail_omitted`;
type SearchItem = Extract<InputItem, { readonly type: 'web_search_call' }>;

/** The APIs that take a null setting, so one is sent as the caller wrote it. */
const TAKES_NULL: ReadonlySet<string> = new Set(['openai.responses', 'xai.responses', 'anthropic.messages']);

/** What a target's API has a place for. Anything it doesn't name is left out. */
export interface ConversationPlaces {
  /** The API whose own items go back as they came. */
  readonly dialect: string;
  readonly toolCallers?: boolean;
  readonly refusals?: boolean;
  readonly pdfDetail?: boolean;
  readonly customToolCalls?: boolean;
  /** Whether a past call can name the namespace its tool is in. */
  readonly toolNamespaces?: boolean;
  readonly searches?: (item: SearchItem) => boolean;
  /** The annotations an earlier answer's text goes back with. Its log probabilities go back only where every annotation does. */
  readonly citations: (annotation: Annotation) => boolean;
  /** For an API with a place for a message's reasoning, and for a provider's state on its text. */
  readonly reasoningText?: boolean;
  readonly textState?: boolean;
  /** For an API that takes only text in a tool's result. */
  readonly textToolResults?: boolean;
  /** For an API that takes no past tool call unless the request declares tools. */
  readonly toolHistoryNeedsTools?: boolean;
}

const FEATURE: ProviderRequestFeature = 'input.conversation_detail';
// The one path a compiled degradation decision can name.
const PATH = '$.input';
const NAME = 'conversation detail';

export const CONVERSATION_DETAIL_FEATURE_ID = 'operational.conversation-detail';

/** A past search as text: what was searched and the public pages it returned, without the provider's own state. */
function searchText({ status, action }: SearchItem): string {
  const { type, query, queries, url, sources } = action;
  const urls = Array.isArray(sources) ? sources.flatMap((source) =>
    typeof source === 'object' && source !== null && 'url' in source && isPublicSearchUrl(source.url) ? [source.url] : []) : [];
  return `Web search (${status ?? 'completed'}): ${JSON.stringify({
    type: typeof type === 'string' ? type : undefined, query: typeof query === 'string' ? query : undefined,
    queries: Array.isArray(queries) ? queries.filter((entry) => typeof entry === 'string') : undefined,
    url: isPublicSearchUrl(url) ? url : undefined, urls,
  })}`;
}

const spoken = ({ assistantMessageId }: { readonly assistantMessageId: string }, content: string | readonly OutputContentPart[]): InputItem =>
  ({ type: 'message', role: 'assistant', assistantMessageId, content });

/** A past search as an assistant message. Its cache mark stays at the end of the text. */
export function searchMessage(item: SearchItem): InputItem {
  const text = searchText(item);
  const { cache_control: own, call, result } = item.extensions?.['anthropic.messages'] ?? {};
  const ofBlock = (block: unknown): unknown => typeof block === 'object' && block !== null && 'cache_control' in block ? block.cache_control : undefined;
  const mark = messagesCacheBreakpoint(own ?? ofBlock(result) ?? ofBlock(call), PATH);
  return spoken(item, mark === undefined ? text : [{ type: 'output_text', text, annotations: [], promptCacheBreakpoint: mark }]);
}

type ToolItem = Extract<InputItem, { readonly type: 'function_call' | 'custom_tool_call' | 'function_call_output' | 'custom_tool_call_output' }>;
const TOOL_ITEMS: ReadonlySet<string> = new Set(['function_call', 'custom_tool_call', 'function_call_output', 'custom_tool_call_output']);
export const isToolItem = (item: InputItem): item is ToolItem => TOOL_ITEMS.has(item.type);

/** The past calls whose tool is in a namespace. The result of one may leave the namespace out. */
export const namespacedCalls = (request: Pick<CanonicalResponseRequest, 'input' | 'instructions'>): ReadonlySet<string> => new Set([request.instructions, request.input]
  .flatMap((items) => (Array.isArray(items) ? items as readonly InputItem[] : []))
  .flatMap((item) => (isToolItem(item) && 'namespace' in item && item.namespace !== undefined ? [item.callId] : [])));

/** A past tool call or its result as text, for a target that can't be sent one. Its cache mark stays at the end of the text. */
function toolText(item: ToolItem): InputItem {
  const message = toolMessage(item);
  if (item.promptCacheBreakpoint === undefined || message.type !== 'message' || message.role !== 'assistant' && message.role !== 'user') return message;
  const mark = { promptCacheBreakpoint: item.promptCacheBreakpoint };
  if (message.role === 'assistant') return typeof message.content !== 'string' ? message : { ...message, content: [{ type: 'output_text', text: message.content, annotations: [], ...mark }] };
  const said = typeof message.content === 'string' ? [{ type: 'input_text' as const, text: message.content }] : message.content;
  return { ...message, content: said.map((part, index) => index === said.length - 1 ? { ...part, ...mark } : part) };
}

function toolMessage(item: ToolItem): InputItem {
  if (item.type === 'function_call' || item.type === 'custom_tool_call') {
    const input = item.type === 'function_call' ? item.arguments : item.input;
    return spoken(item, `Tool call ${item.callId} (${item.namespace === undefined ? '' : `${item.namespace}.`}${item.name}): ${input}`);
  }
  const failed = 'isError' in item && item.isError === true;
  const label = `Tool result ${item.callId}${failed ? ' (failed)' : ''}: `;
  const { output } = item;
  return { type: 'message', role: 'user', content: typeof output === 'string' ? `${label}${output}` : [{ type: 'input_text', text: label }, ...output] };
}

/** The conversation with each past search and tool call that `asText` names as ordinary text, and where those were. */
export function conversationAsText(request: CanonicalResponseRequest, asText: (item: InputItem) => boolean): { readonly request: CanonicalResponseRequest; readonly relatedPaths: readonly string[] } {
  const paths: string[] = [];
  const carried = (field: 'input' | 'instructions'): Partial<CanonicalResponseRequest> => {
    const items = request[field];
    if (!Array.isArray(items) || !(items as readonly InputItem[]).some(asText)) return {};
    return { [field]: (items as readonly InputItem[]).map((item, index) => {
      if (!asText(item) || !(item.type === 'web_search_call' || isToolItem(item))) return item;
      paths.push(`$.${field}[${index}]`);
      return item.type === 'web_search_call' ? searchMessage(item) : toolText(item);
    }) };
  };
  const conversation = { ...carried('instructions'), ...carried('input') };
  return paths.length === 0 ? { request, relatedPaths: [] } : { request: { ...request, ...conversation }, relatedPaths: openPaths(paths) };
}

/** The text with only the annotations `keeps` names, and the public pages the others cited after it. */
export function withCitedPages(part: OutputTextPart, keeps: (annotation: Annotation) => boolean): OutputTextPart {
  const pages = part.annotations.flatMap((entry) => !keeps(entry) && entry.type === 'url_citation' && isPublicSearchUrl(entry.url) && !part.text.includes(entry.url) ? [entry.url] : []);
  return { ...part, text: [part.text, ...new Set(pages)].join('\n'), annotations: part.annotations.filter(keeps) };
}

export const EVERY_CITATION = (): boolean => true;

function assistantPart(whole: OutputContentPart, places: ConversationPlaces, searched: boolean): OutputContentPart | undefined {
  if (whole.type === 'reasoning_text') return places.reasoningText === true ? whole : undefined;
  if (whole.type === 'output_text' && whole.providerState !== undefined && places.textState !== true) {
    const { providerState: _state, ...text } = whole;
    return assistantPart(text, places, searched);
  }
  const part = whole;
  if (part.type === 'refusal') return places.refusals === true ? part : { type: 'output_text', text: part.refusal, annotations: [] };
  if (part.type !== 'output_text' || places.citations === EVERY_CITATION) return part;
  const { logprobs, ...rest } = part;
  if (part.annotations.every(places.citations) && logprobs === undefined) return part;
  // The search that goes back beside it names the pages.
  return searched ? { ...rest, annotations: part.annotations.filter(places.citations) } : withCitedPages(rest, places.citations);
}

function inputPart(part: InputContentPart, places: ConversationPlaces, toolResult: boolean): InputContentPart {
  if (toolResult && places.textToolResults === true && part.type !== 'input_text') return { type: 'input_text', text: `[The tool also returned ${part.type.slice('input_'.length)} content that this model can't be sent in a tool result.]` };
  if (places.pdfDetail === true || !asksPdfDetail(part)) return part;
  const { detail: _detail, ...rest } = part;
  return rest;
}

function parts<Part>(values: string | readonly Part[], path: string, omitted: string[], carried: (part: Part) => Part | undefined, suffix: (part: Part) => string = () => ''): string | readonly Part[] {
  if (typeof values === 'string') return values;
  let changed = false;
  const kept = values.flatMap((part, index) => {
    const next = carried(part);
    if (next === part) return [part];
    changed = true;
    omitted.push(`${path}[${index}]${suffix(part)}`);
    return next === undefined ? [] : [next];
  });
  return changed ? kept : values;
}

const pdfSuffix = (part: InputContentPart): string => part.type === 'input_file' ? '.detail' : '';

function carriedItem(item: InputItem, path: string, places: ConversationPlaces, omitted: string[], searched: ReadonlySet<string>, namespaced: ReadonlySet<string>): readonly InputItem[] {
  if (item.type === 'opaque' && item.dialect !== places.dialect) { omitted.push(path); return []; }
  if (item.type === 'web_search_call' && places.searches?.(item) !== true) { omitted.push(path); return [searchMessage(item)]; }
  if (item.type === 'message' && item.role === 'assistant') {
    const content = parts<OutputContentPart>(item.content, `${path}.content`, omitted, (part) => assistantPart(part, places, searched.has(item.assistantMessageId)));
    return content === item.content ? [item] : content.length === 0 ? [] : [{ ...item, content }];
  }
  if (item.type === 'message') {
    const content = parts<InputContentPart>(item.content, `${path}.content`, omitted, (part) => inputPart(part, places, false), pdfSuffix);
    return content === item.content ? [item] : [{ ...item, content }];
  }
  if (!isToolItem(item)) return [item];
  if (places.customToolCalls !== true && item.type.startsWith('custom_') || namespaced.has(item.callId)) { omitted.push(path); return [toolText(item)]; }
  let kept: InputItem = item;
  if (places.toolCallers !== true && namesCaller(item)) { omitted.push(`${path}.caller`); kept = withoutCaller(item); }
  if (kept.type !== 'function_call_output' && kept.type !== 'custom_tool_call_output') return [kept];
  const output = parts<InputContentPart>(kept.output, `${path}.output`, omitted, (part) => inputPart(part, places, true), places.textToolResults === true ? undefined : pdfSuffix);
  return [output === kept.output ? kept : { ...kept, output }];
}

interface Carried { readonly request: CanonicalResponseRequest; readonly issue?: FidelityIssue }

function carry(request: CanonicalResponseRequest, profile: ProviderProfile, policy: FidelityPolicy, places: ConversationPlaces): Carried {
  const rule = policy === 'best_effort' ? profile.degradations?.find((entry) => entry.when.all?.includes(FEATURE)) : undefined;
  if (rule === undefined) return { request };
  const omitted: string[] = [];
  const untooled = places.toolHistoryNeedsTools === true && (request.tools?.length ?? 0) === 0;
  const namespaced = places.toolNamespaces === true ? new Set<string>() : namespacedCalls(request);
  const carried = (field: 'input' | 'instructions'): Partial<CanonicalResponseRequest> => {
    const items = request[field];
    if (!Array.isArray(items)) return {};
    const searched = new Set((items as readonly InputItem[]).flatMap((item) => (item.type === 'web_search_call' && places.searches?.(item) === true ? [item.assistantMessageId] : [])));
    return { [field]: (items as readonly InputItem[]).flatMap((item, index) => {
      const path = `$.${field}[${index}]`;
      if (!untooled || !isToolItem(item)) return carriedItem(item, path, places, omitted, searched, namespaced);
      omitted.push(path);
      return [toolText(item)];
    }) };
  };
  const conversation = { ...carried('instructions'), ...carried('input') };
  if (omitted.length === 0) return { request };
  return {
    request: { ...request, ...conversation },
    issue: { code: rule.code, path: PATH, relatedPaths: openPaths(omitted), feature: NAME, fidelity: 'unsupported', reason: rule.reason },
  };
}

/**
 * The request with the conversation this target can be sent. Strict, and a
 * profile without the reviewed rule, get the request back as it is: the codec
 * then refuses each detail where it finds it.
 */
export function carriedConversation(request: CanonicalResponseRequest, profile: ProviderProfile, policy: FidelityPolicy, places: ConversationPlaces): CanonicalResponseRequest {
  return carry(TAKES_NULL.has(places.dialect) ? request : withoutNullSettings(request), profile, policy, places).request;
}

/** A codec's analysis of the conversation its target is sent, with what was left out of it. */
export function analyzedConversation(
  request: CanonicalResponseRequest, profile: ProviderProfile, policy: FidelityPolicy, places: ConversationPlaces, analyze: (request: CanonicalResponseRequest) => ProviderRequestAnalysis,
): ProviderRequestAnalysis {
  const { request: carried, issue } = carry(withoutNullSettings(request), profile, policy, places);
  const analysis = analyze(carried);
  return issue === undefined ? analysis : withLoss(analysis, profile, policy, FEATURE, issue);
}

/** Each kind of place once, with its position left open: a report travels in a header. */
export function openPaths(paths: readonly string[]): readonly string[] {
  return [...new Set(paths.map((path) => path.replace(/\[\d+\]/gu, '[*]')))];
}

export function conversationDetailDegradation(code: OmittedCode, target: string): ProviderDegradationRule {
  return {
    code, when: { all: [FEATURE] }, path: PATH, namesRelatedPaths: true, feature: NAME, action: 'omit', semantic: 'operational',
    source: FEATURE, target: 'provider_default', reason: conversationDetailReason(target),
  };
}

export const conversationDetailReason = (target: string): string => `${target} has no field for this part of the conversation, so it is left out. Any text in it is sent as ordinary text, except reasoning.`;
