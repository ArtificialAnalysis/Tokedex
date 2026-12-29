import type { CanonicalResponseRequest, FidelityIssue, InputItem, ProviderDegradationRule, ProviderRequestFeature } from '@tokedex/core/ir';
import { pathedItems } from './pathed-items.js';

// Chat Completions names the participant a message is from. No other API has a
// field for it, and some Chat hosts refuse it: best effort sends the message
// without its name and reports that, and strict refuses the target.
//
// Chat clients also name a tool result after the function that returned it.
// OpenAI documents no such field, and Gemini's own must repeat the call's name.
// The call already carries that name, so leaving it out loses nothing; any
// other name is lost.

type MessageItem = Extract<InputItem, { readonly type: 'message' }>;
type ToolResultItem = Extract<InputItem, { readonly type: 'function_call_output' | 'custom_tool_call_output' }>;
type OmittedCode = `provider.degradation.${string}.message_name_omitted`;

const FEATURE: ProviderRequestFeature = 'input.message_name';
// The one path a compiled degradation decision can name.
const PATH = '$.input';

const isToolResult = (item: InputItem): item is ToolResultItem => item.type === 'function_call_output' || item.type === 'custom_tool_call_output';

/**
 * The issues for the names this target is not sent, and the feature that lets a
 * reviewed rule omit them. A tool result named after the function it answers is
 * only noted. `namesUncalledResults` is for a target that is sent the name of a
 * result whose call the request leaves out.
 */
export function omittedMessageNames(
  request: CanonicalResponseRequest,
  code: OmittedCode,
  target: string,
  { omits = () => true, namesUncalledResults = false }: { readonly omits?: (item: MessageItem) => boolean; readonly namesUncalledResults?: boolean } = {},
): { readonly issues: readonly FidelityIssue[]; readonly features: readonly ProviderRequestFeature[] } {
  const relatedPaths: string[] = [];
  const restated: string[] = [];
  const callNames = new Map<string, string>();
  for (const { item, path } of pathedItems(request)) {
    if (item.type === 'function_call' || item.type === 'custom_tool_call') callNames.set(item.callId, item.name);
    else if (item.type === 'message' && item.name !== undefined && omits(item)) relatedPaths.push(`${path}.name`);
    // A result in a namespace is sent with its name or refused for its namespace.
    else if (isToolResult(item) && item.name !== undefined && !('namespace' in item)) {
      const called = callNames.get(item.callId);
      // Gemini's own callers must name every result, so theirs is not worth a note.
      if (called === item.name) { if (item.extensions?.['google.gemini'] === undefined) restated.push(`${path}.name`); }
      else if (called !== undefined || !namesUncalledResults) relatedPaths.push(`${path}.name`);
    }
  }
  return {
    issues: [
      ...(relatedPaths.length === 0 ? [] : [{ code, path: PATH, relatedPaths, feature: 'message name', fidelity: 'unsupported' as const, reason: `${target} takes no name on a message.` }]),
      ...(restated.length === 0 ? [] : [{
        code: `provider.${code.split('.')[2]!}.tool_result_name_implied` as const, path: PATH, relatedPaths: restated, feature: 'tool result name', fidelity: 'native' as const,
        reason: 'The call each tool result answers already names the function, so the name on the result adds nothing.',
      }]),
    ],
    features: relatedPaths.length === 0 ? [] : [FEATURE],
  };
}

export function messageNameDegradation(code: OmittedCode, target: string): ProviderDegradationRule {
  return {
    code, when: { all: [FEATURE] }, path: PATH, feature: 'message name', action: 'omit', semantic: 'operational',
    source: FEATURE, target: 'provider_default', reason: `${target} takes no name on a message, so the message is sent without it.`,
  };
}

/** An assistant message Chat ingress added only to hold the name of a turn with no text: a target that takes no names is not sent it. */
export function holdsOnlyAName(item: InputItem): boolean {
  return item.type === 'message' && item.role === 'assistant' && item.name !== undefined && item.content.length === 0;
}

function unnamedMessage(item: InputItem): readonly InputItem[] {
  if (item.type !== 'message' || item.name === undefined) return [item];
  if (holdsOnlyAName(item)) return [];
  const { name: _name, ...rest } = item;
  return [rest];
}

/** The items as they would be had the caller named no message. The same array when none is named. */
export function itemsWithoutMessageNames(items: readonly InputItem[]): readonly InputItem[] {
  return items.some((item) => item.type === 'message' && item.name !== undefined) ? items.flatMap(unnamedMessage) : items;
}

/** The request with no message or tool result named, for a target built on another API's encoder. */
export function withoutMessageNames(request: CanonicalResponseRequest): CanonicalResponseRequest {
  if (!pathedItems(request).some(({ item }) => (item.type === 'message' || isToolResult(item)) && item.name !== undefined)) return request;
  const unnamed = (item: InputItem): readonly InputItem[] => {
    if (!isToolResult(item) || item.name === undefined) return unnamedMessage(item);
    const { name: _name, ...rest } = item;
    return [rest];
  };
  return {
    ...request,
    ...(Array.isArray(request.instructions) ? { instructions: (request.instructions as readonly InputItem[]).flatMap(unnamed) } : {}),
    ...(Array.isArray(request.input) ? { input: (request.input as readonly InputItem[]).flatMap(unnamed) } : {}),
  };
}
