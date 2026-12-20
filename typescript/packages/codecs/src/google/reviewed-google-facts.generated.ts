// Generated file; do not edit.

/** Each reviewed Gemini API model's thinking levels, lowest first. */
export const REVIEWED_GEMINI_THINKING_LEVELS: ReadonlyMap<string, readonly string[]> = new Map([
  ['gemini-3.1-pro-preview', ['low', 'medium', 'high']],
  ['gemini-3.5-flash-lite', ['minimal', 'low', 'medium', 'high']],
  ['gemini-3.8-flash', ['low', 'medium', 'high']],
  ['gemini-4-argon', ['low', 'medium', 'high']],
  ['gemini-4-carbon', ['low', 'medium', 'high']],
  ['gemini-4-hydrogen', ['low', 'medium', 'high', 'xhigh']],
  ['gemini-4-neon', ['low', 'medium', 'high', 'xhigh']],
  ['gemini-helium', ['minimal', 'low', 'medium', 'high', 'xhigh']],
  ['gemma-4-26b-a4b-it', ['minimal', 'high']],
  ['gemma-4-31b-it', ['minimal', 'high']],
]);

/** The generation controls each reviewed Gemini API model refuses with an error. */
export const REVIEWED_GEMINI_REFUSED_CONTROLS: ReadonlyMap<string, readonly ('penalties' | 'logprobs')[]> = new Map([
  ['gemini-3.1-pro-preview', ['penalties', 'logprobs']],
  ['gemini-3.5-flash-lite', ['penalties', 'logprobs']],
  ['gemini-3.8-flash', ['penalties', 'logprobs']],
  ['gemini-4-argon', ['penalties']],
  ['gemini-4-carbon', ['penalties']],
  ['gemini-4-hydrogen', ['penalties']],
  ['gemini-4-neon', ['penalties']],
  ['gemini-helium', ['penalties', 'logprobs']],
  ['gemma-4-26b-a4b-it', ['penalties', 'logprobs']],
  ['gemma-4-31b-it', ['penalties', 'logprobs']],
]);
