import type { ChatRequest, Message, AssistantMessage, MessageContent } from '../types.js';
import type { PreSubmitHook } from '../internal/hooks.js';

// Some providers 400 when a message has empty/whitespace content; swap in
// a placeholder string.

/** Which messages get the placeholder: blank ones without tool calls, or every blank one. */
export type EmptyResponsePatchMode = 'empty_without_tools' | 'empty_always';

/** Options for `emptyResponsePatch`. */
export interface EmptyResponsePatchOptions {
  /** Which blank messages to patch; defaults to `empty_without_tools`. */
  readonly mode?: EmptyResponsePatchMode;
  /** Text that replaces blank content; defaults to a short placeholder. */
  readonly placeholder?: string;
}

/** Creates a pre-submit hook that replaces blank message content with a placeholder. Tool results are never patched. */
export function emptyResponsePatch(opts: EmptyResponsePatchOptions = {}): PreSubmitHook {
  const mode: EmptyResponsePatchMode = opts.mode ?? 'empty_without_tools';
  const placeholder = opts.placeholder ?? '(no text)';

  return function emptyResponsePatchHook(req: ChatRequest): ChatRequest {
    // Defer to the provider's strategy method when present — keeps
    // per-provider quirks (e.g. "empty content with tool calls is fine on
    // Anthropic, broken on OpenAI") out of this generic factory.
    //
    //
    // ctx is intentionally unused here; the second arg satisfies the
    // PreSubmitHook signature without us needing ctx for the generic path.
    const patched = patchMessages(req.messages, mode, placeholder);
    if (patched === req.messages) return req;
    return { ...req, messages: patched };
  };
}

function patchMessages(
  messages: ReadonlyArray<Message>,
  mode: EmptyResponsePatchMode,
  placeholder: string
): ReadonlyArray<Message> {
  let dirty = false;
  const out: Message[] = [];
  for (const message of messages) {
    const patched = maybePatch(message, mode, placeholder);
    if (patched !== message) dirty = true;
    out.push(patched);
  }
  return dirty ? out : messages;
}

function maybePatch(message: Message, mode: EmptyResponsePatchMode, placeholder: string): Message {
  // Tool result messages can legitimately carry empty content ("no rows",
  // void-return functions, success ack with no payload). Never patch.
  if (message.role === 'tool') return message;
  if (!isBlankStringContent(message.content)) return message;
  if (mode === 'empty_without_tools' && hasToolCalls(message)) return message;
  return withContent(message, placeholder);
}

function isBlankStringContent(content: MessageContent): boolean {
  return typeof content === 'string' && content.trim() === '';
}

function hasToolCalls(message: Message): message is AssistantMessage {
  return message.role === 'assistant' && message.toolCalls !== undefined && message.toolCalls.length > 0;
}

function withContent(message: Message, content: string): Message {
  switch (message.role) {
    case 'system':
      return { ...message, content };
    case 'user':
      return { ...message, content };
    case 'assistant':
      return { ...message, content };
    case 'tool':
      return { ...message, content };
  }
}
