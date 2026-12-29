import type { CanonicalResponseRequest, FidelityIssue, FidelityPolicy, InputItem } from '@tokedex/core/ir';
import { pathedItems } from '../../shared/pathed-items.js';

type ToolCall = Extract<InputItem, { type: 'function_call' }>;
type ReasoningItem = Extract<InputItem, { type: 'reasoning' }>;

// Reasoning state OpenAI made, or that is refused where the item is written.
const ANSWERED_REASONING: ReadonlySet<string> = new Set(['openai.reasoning', 'xai.reasoning', 'minimax.thinking', 'bedrock.reasoning', 'bedrock.redacted_reasoning']);

const SIGNED = {
  text: ['signed text', 'content part'],
  tool_call: ['signed tool call', 'tool call'],
  reasoning: ['signed reasoning', 'reasoning item'],
} as const;

function signatureOmitted(paths: readonly string[], kind: keyof typeof SIGNED): FidelityIssue[] {
  const [feature, noun] = SIGNED[kind];
  if (paths.length === 0) return [];
  return [{
    code: `provider.openai.${kind}_signature_omitted`, path: paths[0]!, feature, fidelity: 'lossless_transform',
    reason: `The Responses API has no field for another provider's signature, so ${paths.length === 1 ? `one signed ${noun} is` : `${paths.length} signed ${noun}s are`} sent without it.`,
  }];
}

/** The one signature another Tokedex gateway takes back on a tool call. */
export function gatewaySignature(call: ToolCall): string | undefined {
  const state = call.providerState?.length === 1 ? call.providerState[0] : undefined;
  return state?.type === 'google.thought_signature' ? state.signature : undefined;
}

/** What the assistant wrote goes whole without the signature another provider put on it, and that is reported once. */
export function omittedTextSignatureIssues(request: CanonicalResponseRequest): FidelityIssue[] {
  const signed = pathedItems(request).flatMap(({ item, path }) => item.type === 'message' && item.role === 'assistant' && Array.isArray(item.content)
    ? item.content.flatMap((part, index) => 'providerState' in part && part.providerState !== undefined && part.providerState.length > 0 ? [`${path}.content[${index}].providerState`] : [])
    : []);
  return signatureOmitted(signed, 'text');
}

/**
 * Best effort sends a tool call or reasoning without the signature another
 * provider put on it, so a conversation can move here, and reports that once
 * for each. Strict refuses.
 */
export function signedItemIssues(request: CanonicalResponseRequest, policy: FidelityPolicy, takesSignature: (item: ToolCall | ReasoningItem) => boolean): FidelityIssue[] {
  const signed = pathedItems(request).flatMap(({ item, path }) => {
    if (item.type !== 'function_call' && item.type !== 'reasoning') return [];
    const state = item.providerState?.[0]?.type;
    return state === undefined || item.type === 'reasoning' && ANSWERED_REASONING.has(state) || takesSignature(item) ? []
      : [{ path: `${path}.providerState`, kind: item.type === 'reasoning' ? 'reasoning' as const : 'tool_call' as const }];
  });
  if (policy === 'best_effort') return (['tool_call', 'reasoning'] as const).flatMap((kind) => signatureOmitted(signed.filter((entry) => entry.kind === kind).map((entry) => entry.path), kind));
  return signed.map(({ path, kind }) => ({ path, feature: SIGNED[kind][0], fidelity: 'unsupported', reason: `The Responses API has no field for another provider's signature on a ${SIGNED[kind][1]}.` }));
}
