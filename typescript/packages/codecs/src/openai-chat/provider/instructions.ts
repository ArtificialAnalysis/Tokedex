
export const NON_LEADING_INSTRUCTION = 'non-leading system or developer instruction';

/** Instructions held for a host whose chat template takes system messages only at the start. */
export interface InstructionHoist {
  started: boolean;
  /** Later instructions with no user turn to go in, sent in the leading system message. */
  readonly leftover: unknown[];
}

export function textParts(content: unknown): unknown[] {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : [...content as readonly unknown[]];
}

/** Message contents as one: strings joined by a blank line, otherwise their parts in order. */
export function joinedContent(contents: readonly unknown[]): unknown {
  return contents.every((content) => typeof content === 'string') ? contents.join('\n\n') : contents.flatMap(textParts);
}

export function withoutBlankText(content: unknown): unknown {
  if (typeof content === 'string') return content.trim() === '' ? undefined : content;
  const parts = (content as readonly { readonly type?: unknown; readonly text?: unknown }[])
    .filter((part) => !(part.type === 'text' && typeof part.text === 'string' && part.text.trim() === ''));
  return parts.length === 0 ? undefined : parts;
}

/** How many messages open the request as unnamed instructions. */
export function leadingInstructions(messages: readonly Record<string, unknown>[]): number {
  const end = messages.findIndex((message) => (message['role'] !== 'system' && message['role'] !== 'developer') || message['name'] !== undefined);
  return end === -1 ? messages.length : end;
}

const TOOL_CALL_FORMAT_SENTENCE = 'To call a function, respond with only the function call(s) in the format [func_name1(...), …] and no other text. After you get the results, call more functions or answer the user.';

const UNFENCED_TOOL_CALL_INSTRUCTION = 'When using a function, emit the bare tool-call syntax. Markdown code fences, backticks, explanations, and an example tool call prevent execution. Output only the call, then wait for the tool result.';

export function withToolCallFormat(messages: readonly Record<string, unknown>[], role: string, unfenced: boolean): Record<string, unknown>[] {
  const instruction = unfenced ? `${TOOL_CALL_FORMAT_SENTENCE}\n\n${UNFENCED_TOOL_CALL_INSTRUCTION}` : TOOL_CALL_FORMAT_SENTENCE;
  const [first, ...rest] = messages;
  if (first === undefined || (first['role'] !== 'system' && first['role'] !== 'developer')) return [{ role, content: instruction }, ...messages];
  const content = first['content'];
  return [{ ...first, content: typeof content === 'string' ? `${content}\n\n${instruction}` : [...content as unknown[], { type: 'text', text: instruction }] }, ...rest];
}

const JSON_TOOL_CALL_FORMAT_SENTENCE = 'To call a function, respond with only the function call in the format {"name": function name, "parameters": dictionary of argument name and its value} and no other text. After you get the results, call more functions or answer the user.';

export function withJsonToolCallFormat(messages: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  const first = messages.findIndex((message) => message['role'] === 'user');
  return messages.map((message, index) => {
    if (index !== first) return message;
    const content = message['content'];
    return { ...message, content: typeof content === 'string' ? `${JSON_TOOL_CALL_FORMAT_SENTENCE}\n\n${content}` : [{ type: 'text', text: JSON_TOOL_CALL_FORMAT_SENTENCE }, ...content as unknown[]] };
  });
}

/** Content whose parts are all bare text as one string, the parts joined by a blank line. */
export function plainText(content: unknown): unknown {
  if (typeof content === 'string') return content;
  const parts = content as readonly Record<string, unknown>[];
  return parts.every((part) => part['type'] === 'text' && typeof part['text'] === 'string' && Object.keys(part).length === 2)
    ? parts.map((part) => part['text']).join('\n\n') : content;
}

/** The leading instructions, and any later one left without a user turn, as one system message. */
export function withLeadingSystem(messages: readonly Record<string, unknown>[], leftover: readonly unknown[]): Record<string, unknown>[] {
  const leading = leadingInstructions(messages);
  const contents = [...messages.slice(0, leading).map((message) => message['content']), ...leftover];
  // Parasail's Llama 4 template reads only a system message's first part.
  return contents.length === 0 ? [...messages] : [{ role: 'system', content: plainText(joinedContent(contents)) }, ...messages.slice(leading)];
}
