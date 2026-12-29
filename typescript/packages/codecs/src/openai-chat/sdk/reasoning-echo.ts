import { type InputItem, type CanonicalResponseRequest, FidelityError, unsupported } from '@tokedex/core/ir';
import { reasoningOrigin, withoutReasoningOrigin } from '../../shared/reasoning-origin.js';
import { cloneRequest } from '../../shared/strict-schema.js';
import { isChatReasoningEcho } from '../provider/reasoning-replay.js';

/**
 * What a cross-dialect Chat Group does with reasoning text a client echoes
 * back unsigned: replay it where the target takes unsigned reasoning text,
 * omit it where the public projection permits that omission, or refuse it.
 */
export type ChatReasoningEchoHandling = "replay" | "omit" | "refuse";

function carriedReasoningState(item: InputItem): boolean {
  if (item.type !== "reasoning" || reasoningOrigin(item) === undefined || item.providerState?.length !== 1) return false;
  const state = item.providerState[0];
  if (state.type === "openai.reasoning") return item.encryptedContent !== undefined && state.encryptedContent === item.encryptedContent && state.itemId === item.id;
  return item.encryptedContent === undefined && (
    state.type === "anthropic.thinking" || state.type === "anthropic.redacted_thinking"
    || state.type === "bedrock.reasoning" || state.type === "bedrock.redacted_reasoning"
  );
}

/** Refuses assistant history the canonical request has no place for, on a Chat target too: the decoder kept only the fact. */
export function assertChatHistoryCarried(request: CanonicalResponseRequest, reasoningEcho: ChatReasoningEchoHandling): void {
  const ingress = request.extensions?.['tokedex.chat-public'];
  const echoed = ingress?.['unsignedReasoningEcho'] === true;
  if (
    ingress?.['unrepresentableAssistantFields'] === true
    || (echoed && reasoningEcho === "refuse")
    // Only text echoed in reasoning_content reaches the input to be replayed.
    || (echoed && reasoningEcho === "replay" && ingress?.['replayable'] !== true)
  ) {
    throw new FidelityError([
      unsupported(
        "$.messages",
        "assistant reasoning or signed replay state on a Chat cross-dialect Group",
        "the public Chat wire has no verified carrier for target-specific reasoning replay",
      ),
    ]);
  }
}

/**
 * Admission for a Chat-public Group whose reviewed target uses another native
 * protocol. The public Chat decoder has already rejected its provider-parameter
 * lane, and the Group's sealed behavior bindings have already admitted any
 * reasoning control; refuse only replay state no Chat carrier can hold.
 */
export function canonicalizeCompiledOpenAiChatRequest(
  request: CanonicalResponseRequest,
  { reasoningEcho = "refuse" }: { readonly reasoningEcho?: ChatReasoningEchoHandling } = {},
): CanonicalResponseRequest {
  const echoed = request.extensions?.['tokedex.chat-public']?.['unsignedReasoningEcho'] === true;
  assertChatHistoryCarried(request, reasoningEcho);
  for (const item of Array.isArray(request.input) ? request.input : []) {
    if (item.type !== "reasoning" && item.type !== "function_call") continue;
    // A Chat client carries this state in reasoning_details to a
    // cross-dialect target, so it reaches this projection; the Engine has
    // admitted it for the identity and capability that produced it. Only the
    // exact state a carrier decodes to passes; any other tagged state is
    // refused like untagged state.
    if (carriedReasoningState(item)) continue;
    const signedGoogleToolCall = item.type === "function_call"
      && item.providerState?.length === 1
      && item.providerState[0]?.type === "google.thought_signature";
    if (
      (item.type === "reasoning" && item.encryptedContent !== undefined)
      || (item.providerState !== undefined && !signedGoogleToolCall)
    ) {
      throw new FidelityError([
        unsupported(
          "$.input",
          "typed reasoning or tool replay state on a Chat cross-dialect Group",
          "the public Chat wire carries only one reviewed opaque Google tool signature",
        ),
      ]);
    }
  }
  const cloned = cloneRequest(request);
  const clone = Array.isArray(cloned.input) ? { ...cloned, input: cloned.input.map(withoutReasoningOrigin) } : cloned;
  const { ['tokedex.chat-public']: _chatIngress, ...extensions } = clone.extensions ?? {};
  if (_chatIngress === undefined) return clone;
  // An echo admitted above is replayed as plain unsigned reasoning text, or
  // omitted where the Group reviews omitting it.
  const handled = !echoed || !Array.isArray(clone.input) ? clone
    : reasoningEcho === "omit" ? { ...clone, input: clone.input.filter((item) => !isChatReasoningEcho(item)) }
    : { ...clone, input: clone.input.map(withoutEchoMarker) };
  const { extensions: _ignored, ...withoutExtensions } = handled;
  return Object.keys(extensions).length > 0
    ? { ...withoutExtensions, extensions }
    : withoutExtensions;
}

function withoutEchoMarker(item: InputItem): InputItem {
  if (!isChatReasoningEcho(item) || item.type !== "reasoning") return item;
  const { ['tokedex.chat-public']: _marker, ...extensions } = item.extensions ?? {};
  const { extensions: _extensions, ...rest } = item;
  return Object.keys(extensions).length > 0 ? { ...rest, extensions } : rest;
}
