import type { CanonicalResponseRequest, InputItem } from '@tokedex/core/ir';
import { pathedItems } from './pathed-items.js';

export function isInstruction(item: InputItem): boolean {
  return item.type === 'message' && (item.role === 'system' || item.role === 'developer');
}

/** Whether an item opens the conversation; a state-free compaction marker does not. */
export function opensConversation(item: InputItem): boolean {
  return !isInstruction(item) && !(item.type === 'context_compaction' && item.encryptedContent === undefined);
}

/** Whether a system or developer message follows a turn, in `instructions` as in `input`. */
export function hasNonLeadingInstruction(request: CanonicalResponseRequest): boolean {
  let started = false;
  return pathedItems(request).some(({ item }) => {
    if (isInstruction(item)) return started;
    started ||= opensConversation(item);
    return false;
  });
}
