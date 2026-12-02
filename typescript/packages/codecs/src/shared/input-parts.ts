import type { CanonicalResponseRequest, InputContentPart, InputItem } from '@tokedex/core/ir';

export interface LocatedInputPart {
  readonly part: InputContentPart;
  readonly path: string;
  /** Message content, or a function or custom tool's output. */
  readonly carrier: 'content' | 'output';
}

function itemParts(item: InputItem, path: string): LocatedInputPart[] {
  const [field, carrier, parts] = item.type === 'message' ? ['content', 'content' as const, item.content]
    : item.type === 'function_call_output' || item.type === 'custom_tool_call_output' ? ['output', 'output' as const, item.output]
      : [undefined, undefined, undefined];
  if (field === undefined || !Array.isArray(parts)) return [];
  return (parts as readonly InputContentPart[]).map((part, index) => ({ part, path: `${path}.${field}[${index}]`, carrier }));
}

/** Every content part a request sends in its instructions and input, with its path. */
export function inputParts(request: CanonicalResponseRequest): LocatedInputPart[] {
  const scan = (items: unknown, root: string) => Array.isArray(items)
    ? (items as readonly InputItem[]).flatMap((item, index) => itemParts(item, `${root}[${index}]`))
    : [];
  return [...scan(request.instructions, '$.instructions'), ...scan(request.input, '$.input')];
}
