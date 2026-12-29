import { type OutputContentPart, FidelityError } from '@tokedex/core/ir';
import type { OpenAiChatHostConventions } from './host-conventions.js';
import { isAnthropicCitation } from '../../shared/anthropic-document.js';

export function assistantContent(content: string | readonly OutputContentPart[], path: string, conventions: OpenAiChatHostConventions): { content: string | null; refusal?: string } {
  if (typeof content === 'string') return { content };
  let text: string | null = null;
  let refusal = '';
  content.forEach((part, index) => {
    if (part.providerState !== undefined) throw new FidelityError([{ path: `${path}[${index}].providerState`, feature: 'signed content part', fidelity: 'unsupported' }]);
    if (part.type === 'output_text') {
      // Anthropic citations are dropped here; the request analysis reports them.
      if (part.annotations.some((annotation) => !isAnthropicCitation(annotation)) || part.logprobs !== undefined) throw new FidelityError([{ path: `${path}[${index}]`, feature: 'annotations/logprobs in replay', fidelity: 'unsupported' }]);
      text = `${text ?? ''}${part.text}`;
    } else if (part.type === 'refusal') refusal += part.refusal;
    else throw new FidelityError([{ path: `${path}[${index}]`, feature: part.type, fidelity: 'unsupported' }]);
  });
  const replayed = conventions.preserveEmptyAssistantContent === true || text !== '' ? text : null;
  return { content: replayed, ...(refusal !== '' ? { refusal } : {}) };
}

export function appendContentChunk(message: Record<string, unknown>, chunk: Record<string, unknown>): void {
  message['content'] = [...(Array.isArray(message['content']) ? message['content'] : []), chunk];
}

// Reasoning replayed as a thinking chunk sits in the content list; an
// assistant turn without one goes as its text, or null, as on any other host.
export function thinkingChunkAssistantMessage(message: Record<string, unknown>): Record<string, unknown> {
  const content = message['content'];
  if (!Array.isArray(content) || content.some((chunk: { readonly type: string }) => chunk.type === 'thinking')) return message;
  return { ...message, content: content.length === 0 ? null : content.map((chunk: { readonly text: string }) => chunk.text).join('') };
}
