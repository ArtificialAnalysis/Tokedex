import type { CanonicalResponseRequest, FidelityIssue, InputItem } from '@tokedex/core/ir';
import { pathedItems } from './pathed-items.js';

const STATUS_ITEMS: ReadonlySet<string> = new Set(['message', 'reasoning', 'function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output']);

function itemStatus(item: InputItem): unknown {
  if ('status' in item && item.status !== undefined) return item.status;
  return 'extensions' in item ? item.extensions?.['openai.responses']?.['status'] : undefined;
}

/**
 * The note for each replayed item that says it is unfinished, for a target with no
 * field for that. The model still reads all the item holds. An item is taken as
 * finished unless it says otherwise, so `completed` needs no note.
 */
export function omittedItemStatusIssues(request: CanonicalResponseRequest, code: `provider.${string}.item_status_omitted`, target: string, omits: (item: InputItem) => boolean = () => true): FidelityIssue[] {
  return pathedItems(request).flatMap(({ item, path }): readonly FidelityIssue[] => {
    const status = STATUS_ITEMS.has(item.type) && omits(item) ? itemStatus(item) : undefined;
    return status == null || status === 'completed' ? [] : [{
      code, path: `${path}.status`, feature: 'item status', fidelity: 'native',
      reason: `${target} has no field for the status of a replayed item, so the item is sent without it.`,
    }];
  });
}
