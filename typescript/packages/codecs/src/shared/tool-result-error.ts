import type { CanonicalResponseRequest, FidelityIssue } from '@tokedex/core/ir';
import { pathedItems } from './pathed-items.js';

/** A failed tool result's text, for an API whose tool results have no error flag. */
export const failedResultText = (text: string): string => (text === '' ? 'Error' : `Error: ${text}`);

/** The failed tool results sent with their error as text, reported once at the first one's path. */
export function inlinedErrorIssues(request: CanonicalResponseRequest, noFlag: string): FidelityIssue[] {
  const failed = pathedItems(request).filter(({ item }) => item.type === 'function_call_output' && item.isError === true);
  if (failed.length === 0) return [];
  return [{
    code: 'provider.openai.tool_error_flag_inlined', path: `${failed[0]!.path}.isError`, feature: 'tool-result error flag', fidelity: 'lossless_transform',
    reason: `${noFlag} no error flag, so ${failed.length === 1 ? 'one failed tool result is' : `${failed.length} failed tool results are`} sent with "Error: " before the result.`,
  }];
}
