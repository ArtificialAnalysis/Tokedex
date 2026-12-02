import type { CanonicalResponseRequest, InputContentPart, InputItem } from '@tokedex/core/ir';

// A wire that carries a tool result's text apart from its images and files is
// read text first. That keeps the result's order unless some text follows an
// attachment, so such a result is sent whole, in order, where its attachments
// go: a live probe on 2026-10-31 had OpenAI Chat and Gemini read the parts of
// a split result text first however the attachments were marked in the text.

/** Whether some text in a tool result follows one of its attachments; empty text carries nothing to misplace. */
export function textFollowsAttachment(output: string | readonly InputContentPart[]): boolean {
  if (typeof output === 'string') return false;
  const first = output.findIndex((part) => part.type !== 'input_text');
  return first >= 0 && output.slice(first + 1).some((part) => part.type === 'input_text' && part.text !== '');
}

/** The output path of every tool result sent whole to keep its order. */
export function wholeToolResultPaths(request: CanonicalResponseRequest, sentWhole: (item: InputItem) => boolean = () => true): string[] {
  const scan = (items: unknown, root: string): string[] => Array.isArray(items)
    ? (items as readonly InputItem[]).flatMap((item, index) => (item.type === 'function_call_output' || item.type === 'custom_tool_call_output')
      && textFollowsAttachment(item.output) && sentWhole(item) ? [`${root}[${index}].output`] : [])
    : [];
  return [...scan(request.instructions, '$.instructions'), ...scan(request.input, '$.input')];
}
