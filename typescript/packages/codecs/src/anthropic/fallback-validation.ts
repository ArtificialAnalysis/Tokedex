import { hasAnthropicUsage, validateAnthropicMessageResponse } from './response-validation.js';
import { isUnknownAnthropicEvent, validateAnthropicStreamEvent } from './stream-validation.js';
import { isUnknownStopReason } from './terminal-reason.js';

// What an answer from Anthropic's own server-side fallback must hold on top of
// an ordinary one. Tokedex checks which models ran and what each attempt used,
// and returns the answer as Anthropic's own, so it cannot serve a part it does
// not understand with a report beside it.

function requireNamed(stopReason: unknown): void {
  if (isUnknownStopReason(stopReason)) throw new TypeError('Anthropic fallback stop reason is unsupported');
}

function requireUsage(usage: unknown): void {
  if (!hasAnthropicUsage(usage)) throw new TypeError('Anthropic fallback usage is missing');
}

export function validateAnthropicFallbackMessage(raw: unknown): void {
  validateAnthropicMessageResponse(raw);
  const message = raw as Readonly<Record<string, unknown>>;
  requireNamed(message['stop_reason']);
  requireUsage(message['usage']);
}

export function validateAnthropicFallbackStreamEvent(eventName: string | undefined, raw: unknown): void {
  validateAnthropicStreamEvent(eventName, raw);
  const event = raw as Readonly<Record<string, unknown>>;
  if (typeof event['type'] !== 'string' || isUnknownAnthropicEvent(event['type'])) throw new TypeError('Anthropic fallback stream event is unsupported');
  if (event['type'] === 'message_start') requireUsage((event['message'] as Readonly<Record<string, unknown>>)['usage']);
  if (event['type'] === 'message_delta') {
    requireNamed((event['delta'] as Readonly<Record<string, unknown>>)['stop_reason']);
    requireUsage(event['usage']);
  }
}
