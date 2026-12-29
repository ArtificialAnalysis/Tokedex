import type { ModelStreamEvent } from '@tokedex/core/ir';

/**
 * Whether the client's API has no failed response of its own, so a provider's
 * failed response is thrown as the provider's failure. Responses sends one as
 * it is, and Gemini ends the candidate with its finish reason.
 */
export function hidesFailedResponse(clientDialectId: string): boolean {
  return clientDialectId === 'openai.chat-completions' || clientDialectId === 'anthropic.messages';
}

/** Whether Core throws after this event, so the host writes the client's one error and the event has no frames. */
export function reportsFailure(event: ModelStreamEvent, failedResponseIsFailure: boolean): boolean {
  return event.event.type === 'error' || (failedResponseIsFailure && event.event.type === 'response.failed');
}
