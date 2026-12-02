// A Chat Completions `role:"tool"` message takes text only, and OpenAI drops
// an image sent there without saying so. A tool result's images and files
// therefore follow the run of tool messages in a user message, under a label
// naming the call that returned them; a user message between two tool
// messages would break validators that want every call of a turn answered
// first. The tool message keeps its text and says where the rest went, unless
// text follows an attachment: that result goes to the user message whole, in
// order (see shared/tool-result-order.ts).

/**
 * `image` when a result returned only images, which keeps the long-standing
 * wording; `content part` when the whole result moved.
 */
export type ToolAttachmentNoun = 'image' | 'attachment' | 'content part';

export function toolAttachmentNoun(images: boolean): ToolAttachmentNoun {
  return images ? 'image' : 'attachment';
}

/** The tool message's text, followed by where its attachments went. */
export function toolMessageText(text: string, count: number, noun: ToolAttachmentNoun): string {
  const placeholder = `[tool returned ${count} ${noun}(s); see the following user message]`;
  return text === '' ? placeholder : `${text}\n${placeholder}`;
}

/**
 * The text that ends a call's whole result in the user message, so text the
 * caller sends after it is not read as the tool's.
 */
export function toolContentEnd(callId: string): string {
  return `End of content returned by tool call ${callId}.`;
}

/** The text that leads a call's attachments in the user message. */
export function toolAttachmentLabel(callId: string, noun: ToolAttachmentNoun): string {
  if (noun === 'content part') return `Content returned by tool call ${callId}, in order:`;
  return `${noun === 'image' ? 'Images' : 'Attachments'} returned by tool call ${callId}:`;
}
