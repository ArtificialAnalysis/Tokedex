import { estimateCanonicalInputTokens } from '@tokedex/core';
import { nativeRequestPreservationCapability, type CanonicalResponseRequest, type InputItem } from '@tokedex/core/ir';
import type { CompiledGroupMember } from './compiled-groups.js';

// Core's estimator assigns flat media costs and omits opaque state. Restrict
// preference to self-contained text, rather than treating those estimates as
// knowledge of remote media, stored prompts or native continuation history.
function textOnly(input: CanonicalResponseRequest['input'] | null | undefined): boolean {
  if (input == null || typeof input === 'string') return true;
  if (!Array.isArray(input)) return false;
  return input.every((item: InputItem) => item.type === 'message'
    && !('providerState' in item) && item.extensions === undefined
    && (typeof item.content === 'string' || item.content.every((part) =>
      (part.type === 'input_text' || part.type === 'output_text')
      && !('providerState' in part) && part.extensions === undefined)));
}

/**
 * The members of an already eligible, strategy-ordered same-model Group that a
 * self-contained text request fits, in order. A request that fits none, or
 * whose size cannot be estimated, keeps every member.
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
