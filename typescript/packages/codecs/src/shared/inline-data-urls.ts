import type { BinarySource, CanonicalResponseRequest, InputItem } from '@tokedex/core/ir';
import { parseBase64DataUrl } from './data-url.js';

// A data URL is inline bytes whatever slot carries it. The wire decoders turn
// one into a base64 source as they parse; a canonical request authored in
// process (the SDK's) can still hold one as a `url` source, which an encoder
// would send as a remote reference (Gemini as a file URI) and its provider
// would refuse. This gives every host the decoders' reading.

function inlined(source: BinarySource): BinarySource {
  const inline = source.type === 'url' ? parseBase64DataUrl(source.url) : undefined;
  return inline === undefined ? source : { type: 'base64', ...inline };
}

function withSource<T extends { readonly source: BinarySource }>(part: T): T {
  const source = inlined(part.source);
  return source === part.source ? part : { ...part, source };
}

function parts<T>(content: T): T {
  if (!Array.isArray(content)) return content;
  let changed = false;
  const next = content.map((part: unknown) => {
    if (typeof part !== 'object' || part === null || !('source' in part)) return part;
    const updated = withSource(part as { readonly source: BinarySource });
    if (updated !== part) changed = true;
    return updated;
  });
  return (changed ? next : content) as T;
}

function item(entry: InputItem): InputItem {
  switch (entry.type) {
    case 'message': {
      const content = parts(entry.content);
      return content === entry.content ? entry : { ...entry, content } as InputItem;
    }
    case 'function_call_output':
    case 'custom_tool_call_output': {
      const output = parts(entry.output);
      return output === entry.output ? entry : { ...entry, output } as InputItem;
    }
    case 'computer_call_output': {
      const output = withSource(entry.output);
      return output === entry.output ? entry : { ...entry, output };
    }
    default:
      return entry;
  }
}

function items<T>(value: T): T {
  if (!Array.isArray(value)) return value;
  let changed = false;
  const next = (value as readonly InputItem[]).map((entry) => {
    const updated = item(entry);
    if (updated !== entry) changed = true;
    return updated;
  });
  return (changed ? next : value) as T;
}

/** The request with every base64 data URL in a `url` source carried as inline bytes; the same object when it has none. */
export function withInlineDataUrls(request: CanonicalResponseRequest): CanonicalResponseRequest {
  const instructions = items(request.instructions);
  const input = items(request.input);
  return instructions === request.instructions && input === request.input
    ? request
    : { ...request, ...(instructions === undefined ? {} : { instructions }), input };
}
