import { type ToolAttachmentNoun, toolAttachmentNoun, toolMessageText, toolAttachmentLabel, toolContentEnd } from '../tool-attachments.js';
import { type LocatedInputPart, inputParts } from '../../shared/input-parts.js';
import type { InputContentPart, FidelityIssue, CanonicalResponseRequest } from '@tokedex/core/ir';
import { textFollowsAttachment, wholeToolResultPaths } from '../../shared/tool-result-order.js';
import { failedResultText, inlinedErrorIssues } from '../../shared/tool-result-error.js';
import { isImagePart, chatInlinedTextFile, inputPart } from './content-parts.js';
import type { OpenAiChatHostConventions } from './host-conventions.js';
import { withDocumentContext } from '../../shared/anthropic-document.js';

export interface ToolAttachments {
  readonly callId: string;
  readonly noun: ToolAttachmentNoun;
  readonly parts: readonly LocatedInputPart[];
}

/**
 * A tool result as its tool message's text, and the attachments that follow
 * the tool run: the whole result, in order, when text follows an attachment.
 */
export function toolResult(callId: string, output: string | readonly InputContentPart[], path: string, isError: boolean): { readonly content: string; readonly attachments?: ToolAttachments } {
  const parts: LocatedInputPart[] = typeof output === 'string' ? [] : output.map((part, index) => ({ part, path: `${path}[${index}]`, carrier: 'output' }));
  const text = parts.map(({ part }) => (part.type === 'input_text' ? part.text : '')).join('');
  const whole = textFollowsAttachment(output);
  const attached = whole ? parts : parts.filter(({ part }) => part.type !== 'input_text');
  const noun = whole ? 'content part' : toolAttachmentNoun(attached.every(({ part }) => isImagePart(part)));
  const content = typeof output === 'string' ? output : attached.length === 0 ? text : toolMessageText(whole ? '' : text, attached.length, noun);
  return {
    content: isError ? failedResultText(content) : content,
    ...(attached.length === 0 ? {} : { attachments: { callId, noun, parts: attached } }),
  };
}

// Each reshaping is disclosed once per request, at its first path with a
// count, so a long conversation cannot outgrow the fidelity report header.
function reshapingIssue(code: string, paths: readonly string[], feature: string, reason: (count: string) => string): FidelityIssue[] {
  if (paths.length === 0) return [];
  return [{ code, path: paths[0]!, feature, fidelity: 'lossless_transform', reason: reason(paths.length === 1 ? 'one' : String(paths.length)) }];
}

export function chatReshapingIssues(request: CanonicalResponseRequest): FidelityIssue[] {
  const located = inputParts(request);
  return [
    ...reshapingIssue('provider.openai.text_file_inlined', located.flatMap(({ part, path }) => chatInlinedTextFile(part) ? [path] : []), 'text file',
      (count) => `Chat Completions has no text-file part, so ${count} text file${count === 'one' ? ' is' : 's are'} sent as text inside a <file> tag.`),
    ...reshapingIssue('provider.openai.tool_attachments_relocated', located.flatMap(({ part, path, carrier }) => carrier === 'output' && part.type !== 'input_text' ? [path] : []), 'tool-result attachments',
      (count) => `Chat Completions tool messages take text only, so ${count} tool-result attachment${count === 'one' ? ' is' : 's are'} sent in a user message after the tool messages.`),
    ...reshapingIssue('provider.openai.tool_result_relocated', wholeToolResultPaths(request), 'tool-result text',
      (count) => `A tool message's text is read before the attachments that follow it, so ${count} tool result${count === 'one' ? '' : 's'} with text after an attachment ${count === 'one' ? 'is' : 'are'} sent whole, in order, in the user message after the tool messages.`),
    ...inlinedErrorIssues(request, 'Chat Completions tool messages have'),
  ];
}

export function toolAttachmentContent(pending: readonly ToolAttachments[], conventions: OpenAiChatHostConventions): unknown[] {
  return pending.flatMap(({ callId, noun, parts }) => [
    { type: 'text', text: toolAttachmentLabel(callId, noun) },
    ...withDocumentContext(parts.map(({ part }) => part), (part, index) => inputPart(part, parts[index]!.path, conventions), (text) => ({ type: 'text', text })),
    ...(noun === 'content part' ? [{ type: 'text', text: toolContentEnd(callId) }] : []),
  ]);
}
