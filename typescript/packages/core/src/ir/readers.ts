import type { CanonicalResponse } from './response.js';
import type { FunctionCallItem, OutputItem, ReasoningItem } from './items.js';
import type { OutputContentPart, OutputTextPart } from './content.js';

function outputParts(item: OutputItem): readonly OutputContentPart[] {
  return item.type === 'message' && item.role === 'assistant' && Array.isArray(item.content)
    ? item.content
    : [];
}

/** Concatenated text of every assistant output text part in the response. */
export function outputText(response: CanonicalResponse): string {
  return response.output
    .flatMap(outputParts)
    .filter((part): part is OutputTextPart => part.type === 'output_text')
    .map((part) => part.text)
    .join('');
}

/** Concatenated refusal text of every assistant refusal part in the response. */
export function refusalText(response: CanonicalResponse): string {
  return response.output
    .flatMap(outputParts)
    .filter((part) => part.type === 'refusal')
    .map((part) => part.refusal)
    .join('');
}

/** Concatenated reasoning content text across the response's reasoning items. */
export function reasoningText(response: CanonicalResponse): string {
  return response.output
    .filter((item): item is ReasoningItem & { readonly id: string } => item.type === 'reasoning')
    .flatMap((item) => item.content)
    .map((part) => part.text)
    .join('');
}

/** Concatenated reasoning summary text across the response's reasoning items. */
export function reasoningSummaryText(response: CanonicalResponse): string {
  return response.output
    .filter((item): item is ReasoningItem & { readonly id: string } => item.type === 'reasoning')
    .flatMap((item) => item.summary)
    .map((part) => part.text)
    .join('');
}

/** The response's function call items, in output order. */
export function functionCalls(response: CanonicalResponse): readonly (FunctionCallItem & { readonly id: string })[] {
  return response.output.filter(
    (item): item is FunctionCallItem & { readonly id: string } => item.type === 'function_call',
  );
}
