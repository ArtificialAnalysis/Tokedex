import type { ModelInvocationResult } from '@tokedex/core/ir';

type CanonicalTerminationReason = NonNullable<ModelInvocationResult['responses'][number]['termination']>['reason'];

/** The canonical termination reason each Anthropic native stop reason implies. */
export const ANTHROPIC_NATIVE_TERMINATION_REASONS: ReadonlyMap<string, CanonicalTerminationReason> = new Map([
  ['end_turn', 'stop'], ['stop_sequence', 'stop'], ['max_tokens', 'length'],
  ['model_context_window_exceeded', 'length'], ['tool_use', 'tool_calls'],
  ['refusal', 'content_filter'], ['pause_turn', 'pause'],
]);

/** The Anthropic stop reason for a canonical termination with no native reason or stop sequence. */
export function anthropicStopReason(reason: CanonicalTerminationReason | undefined): { readonly stop_reason: string | null; readonly stop_sequence: null } {
  switch (reason) {
    case 'stop': return { stop_reason: 'end_turn', stop_sequence: null };
    case 'length': return { stop_reason: 'max_tokens', stop_sequence: null };
    case 'tool_calls': return { stop_reason: 'tool_use', stop_sequence: null };
    case 'content_filter': return { stop_reason: 'refusal', stop_sequence: null };
    case 'pause': return { stop_reason: 'pause_turn', stop_sequence: null };
    case 'error':
    case 'cancelled':
    case 'unknown':
    case undefined: return { stop_reason: null, stop_sequence: null };
  }
}
