import { FidelityError, type OpaqueStreamEvent } from '@tokedex/core/ir';

/** How each API names the stream events that carry the answer itself. */
const CONTENT_EVENTS: Readonly<Record<string, RegExp>> = {
  'anthropic.messages': /^content_block/u,
  'bedrock.converse': /^contentBlock/u,
  'cohere.chat': /^(?:content|tool)-/u,
  'openai.chat-completions': /\.delta$/u,
  'openai.responses': /\.delta$/u,
};

/** Whether a stream event nobody has named carries part of the answer, by its name. One that does is refused, never left out. */
export function carriesContent(dialect: string, type: string): boolean {
  return CONTENT_EVENTS[dialect]?.test(type) === true;
}

/** Leaves an event nobody has named out of a client's stream, because it may say what the operator pays. The fidelity report names it. */
export function leaveOutEvent(event: OpaqueStreamEvent): [] {
  if (carriesContent(event.dialect, event.nativeType)) {
    throw new FidelityError([{ path: '$.stream', feature: `provider stream event ${event.nativeType}`, fidelity: 'unsupported' }]);
  }
  return [];
}
