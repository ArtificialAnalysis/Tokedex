/** The Chat Completions file authority: the upstream reads a document itself. */
export const NATIVE_CHAT_FILE_INPUT_CONTRACT = 'behavior.chat.file-input.v1';

// The Chat Completions file part carries a document only as inline data, so
// a native reader on that wire is sent a document URL's bytes.
const INLINE_DOCUMENT_DIALECTS: ReadonlySet<string> = new Set(['openai.chat-completions']);

/** Whether a native reader on this provider dialect needs document URLs fetched for it. */
export function documentUrlsFetchedFor(providerDialectId: string): boolean {
  return INLINE_DOCUMENT_DIALECTS.has(providerDialectId);
}

/**
 * The reviewed fact that a deployment reads image bytes only inline, never a
 * remote image URL: the Engine fetches a public image URL and sends its bytes.
 */
export const INLINE_IMAGE_ONLY_CAPABILITY = 'input.image.inline-only';

