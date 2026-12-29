import type { ModelInvocationResult, Termination } from '@tokedex/core/ir';
import { namedReason } from '../shared/termination.js';
import { toWire } from '../shared/wire.js';

type CanonicalTerminationReason = NonNullable<ModelInvocationResult['responses'][number]['termination']>['reason'];

/** The canonical termination reason each Anthropic native stop reason implies. */
export const ANTHROPIC_NATIVE_TERMINATION_REASONS: ReadonlyMap<string, CanonicalTerminationReason> = new Map([
  ['end_turn', 'stop'], ['stop_sequence', 'stop'], ['max_tokens', 'length'],
  ['model_context_window_exceeded', 'length'], ['tool_use', 'tool_calls'],
  ['refusal', 'content_filter'], ['pause_turn', 'pause'],
  // Output that never matched the caller's schema. Anthropic's own Chat Completions endpoint reports it as `length`.
  ['schema_enforcement_failed', 'length'],
]);

/** Whether the termination states a reason Anthropic has not documented yet. */
export function isUnknownStopReason(stopReason: unknown): boolean {
  return typeof stopReason === 'string' && stopReason !== '' && !ANTHROPIC_NATIVE_TERMINATION_REASONS.has(stopReason);
}

/** The `stop_details` Anthropic sent: a refusal's in its documented form, and those of an unknown reason as they came. */
export function stopDetails(termination: Termination | null | undefined): { readonly stop_details?: Record<string, unknown> } {
  if (termination?.details === undefined) return {};
  if (isUnknownStopReason(termination.nativeReason)) return { stop_details: termination.details };
  return termination.nativeReason === 'refusal' ? { stop_details: toWire(termination.details) as Record<string, unknown> } : {};
}

/** The Anthropic stop reason for a response with no native reason or stop sequence. */
export function anthropicStopReason(response: Parameters<typeof namedReason>[0]): { readonly stop_reason: string | null; readonly stop_sequence: null } {
  switch (namedReason(response)) {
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
