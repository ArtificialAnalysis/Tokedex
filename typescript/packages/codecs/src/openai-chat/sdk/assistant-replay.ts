import type { FunctionCallItem, CanonicalResponse, ProviderReplayState } from '@tokedex/core/ir';
import type { AssistantReplayItem, AssistantReplay } from '@tokedex/core';
import { withoutTokenLogprobs } from './logprobs.js';

export function signatureFor(item: FunctionCallItem): string | undefined {
  const state = item.providerState?.[0];
  return state?.type === "google.thought_signature"
    ? state.signature
    : undefined;
}

/** Chat has one reasoning lane: retain content when present, otherwise summary. */
export function reasoningConvenienceText(
  items: ReadonlyArray<Extract<AssistantReplayItem, { type: "reasoning" }>>,
): string {
  return items.flatMap((item) =>
    (item.content.some((part) => part.text !== "") ? item.content : item.summary).map((part) => part.text),
  ).join("");
}

export function assistantReplay(response: CanonicalResponse): AssistantReplay | null {
  // A response which did not complete cannot safely be appended as model
  // history, even if its visible convenience text is inspectable.
  if (response.status !== "completed" || response.termination?.reason === "error" || response.termination?.reason === "cancelled") return null;
  const items: AssistantReplayItem[] = [];
  let assistantMessageId: string | undefined;
  for (const item of response.output) {
    if (
      !((item.type === "message" && item.role === "assistant") ||
        item.type === "reasoning" || item.type === "function_call")
    ) return null;
    const id = item.assistantMessageId;
    if (assistantMessageId === undefined) assistantMessageId = id;
    if (assistantMessageId !== id) return null;
    if (item.status !== undefined && item.status !== "completed") return null;
    items.push(withoutTokenLogprobs(item));
  }
  if (assistantMessageId === undefined || items.length === 0) return null;
  return { schemaVersion: 1, assistantMessageId, items: returnedUnsignedByGemini(response, items) };
}

// A Gemini model that does not think returns its calls with no thought
// signature, and takes them back that way. Marking them with the model that
// returned them lets a later turn to that model replay them as they arrived
// instead of treating them as unproven history.
function returnedUnsignedByGemini(response: CanonicalResponse, items: AssistantReplayItem[]): AssistantReplayItem[] {
  if (response.extensions?.["google.gemini"] === undefined) return items;
  const signed = items.some((item) => (item.type === "function_call" || item.type === "reasoning" || item.type === "message")
    && JSON.stringify(item).includes('"google.thought_signature"'));
  if (signed) return items;
  return items.map((item) => item.type !== "function_call" ? item
    : { ...item, extensions: { ...item.extensions, "google.gemini": { ...item.extensions?.["google.gemini"], returnedUnsigned: response.model } } });
}

export function unambiguousReasoningSignature(response: CanonicalResponse): string | undefined {
  const signatures = response.output.flatMap((item) => item.type === "reasoning" && (item.providerState?.[0]?.type === "anthropic.thinking" || item.providerState?.[0]?.type === "minimax.thinking")
    ? [item.providerState[0].signature] : []);
  return signatures.length === 1 ? signatures[0] : undefined;
}

export function sameReplayState(
  left: ProviderReplayState,
  right: ProviderReplayState,
): boolean {
  if (left.type !== right.type) return false;
  if (left.type === "anthropic.thinking" && right.type === "anthropic.thinking")
    return left.signature === right.signature;
  if (left.type === "minimax.thinking" && right.type === "minimax.thinking")
    return left.signature === right.signature;
  if (
    left.type === "anthropic.redacted_thinking" &&
    right.type === "anthropic.redacted_thinking"
  )
    return left.data === right.data;
  if (
    left.type === "google.thought_signature" &&
    right.type === "google.thought_signature"
  )
    return (
      left.signature === right.signature && left.encoding === right.encoding
    );
  if (left.type === "openai.reasoning" && right.type === "openai.reasoning")
    return (
      left.itemId === right.itemId &&
      left.encryptedContent === right.encryptedContent
    );
  if (left.type === "openai.audio" && right.type === "openai.audio")
    return left.audioId === right.audioId;
  return false;
}
