import { estimateCanonicalInputTokens } from '@tokedex/core';
import { nativeRequestPreservationCapability, type CanonicalResponseRequest, type InputItem } from '@tokedex/core/ir';
import type { CompiledGroupMember } from '../groups/approved-groups.js';

interface Node { readonly type: string; readonly extensions?: unknown; readonly providerState?: unknown }

const plain = (node: Node): boolean => !('providerState' in node) && node.extensions === undefined;
const textParts = (parts: readonly Node[], types: readonly string[]): boolean => parts.every((part) => types.includes(part.type) && plain(part));
const text = (content: string | readonly Node[]): boolean => typeof content === 'string' || textParts(content, ['input_text', 'output_text']);

// Core's estimator assigns flat media costs and omits opaque state. Restrict
// preference to self-contained text: messages, function calls and their text
// results, and reasoning without encrypted or replay state. Remote media,
// stored prompts and native continuation history are not estimated.
function textItem(item: InputItem): boolean {
  if (!plain(item)) return false;
  switch (item.type) {
    case 'message': return text(item.content);
    case 'function_call': return true;
    case 'function_call_output': return text(item.output);
    case 'reasoning': return item.encryptedContent == null
      && textParts(item.content, ['reasoning_text']) && textParts(item.summary, ['summary_text']);
    default: return false;
  }
}

function textOnly(input: CanonicalResponseRequest['input'] | null | undefined): boolean {
  if (input == null || typeof input === 'string') return true;
  return Array.isArray(input) && input.every(textItem);
}

/**
 * The members of an already eligible, strategy-ordered same-model Group that a
 * self-contained text request, tool-call history included, fits, in order. A
 * request that fits none, or whose size cannot be estimated, keeps every member.
 */
export function contextFitMembers(request: CanonicalResponseRequest, members: readonly CompiledGroupMember[]): readonly CompiledGroupMember[] {
  if (members.length < 2 || request.previousResponseId != null || request.conversation != null || request.prompt != null
    || request.contextManagement != null || request.providerOptions !== undefined || request.extensions !== undefined
    || nativeRequestPreservationCapability(request) !== undefined
    || !textOnly(request.input) || !textOnly(request.instructions)
    || request.tools?.some((tool) => tool.type !== 'function' || tool.extensions !== undefined)) return members;
  const windows = members.map((member) => member.binding.deployment.limits.contextWindowTokens);
  if (windows.some((window) => window === undefined)) return members;
  const required = estimateCanonicalInputTokens(request) + (request.maxOutputTokens ?? 0);
  if (!Number.isFinite(required)) return members;
  const fits = members.filter((_member, index) => required <= windows[index]!);
  if (fits.length === 0 || fits.length === members.length) return members;
  return fits;
}
