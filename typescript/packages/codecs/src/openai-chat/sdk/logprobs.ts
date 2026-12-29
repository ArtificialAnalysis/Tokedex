import type { CanonicalResponse, TokenLogprob } from '@tokedex/core/ir';
import type { ResponseLogprobs, AssistantReplayItem } from '@tokedex/core';

export function responseLogprobs(response: CanonicalResponse): ResponseLogprobs | undefined {
  const parts = response.output.flatMap((item) => item.type === "message" && item.role === "assistant" && typeof item.content !== "string"
    ? item.content.filter((part) => part.type === "output_text")
    : []);
  for (const part of parts) {
    const logprobs = chatLogprobs(part);
    if (logprobs !== undefined) return logprobs;
  }
  // Another API's token logprobs: Chat's one choice carries every text part's tokens in order.
  const tokens = parts.flatMap((part) => part.logprobs ?? []);
  return tokens.length === 0 ? undefined : chatLogprobsFromTokens(tokens);
}

/** One canonical token as a Chat `logprobs.content` entry, or undefined when Chat has no field for part of it. */
function chatTokenLogprob(token: TokenLogprob, alternative: boolean): Record<string, unknown> | undefined {
  if (token.extensions !== undefined && Object.keys(token.extensions).length > 0) return undefined;
  if (alternative && token.topLogprobs !== undefined && token.topLogprobs.length > 0) return undefined;
  const top = alternative ? [] : (token.topLogprobs ?? []).map((entry) => chatTokenLogprob(entry, true));
  if (top.some((entry) => entry === undefined)) return undefined;
  return { token: token.token, logprob: token.logprob, bytes: token.bytes ?? null, ...(alternative ? {} : { top_logprobs: top }) };
}

/**
 * Token logprobs from another API (Responses `output_text.logprobs`) as Chat's
 * `choices[].logprobs`, whose `content` entries have the same shape. A token
 * whose alternatives have alternatives of their own, or that carries fields of
 * another dialect, has no Chat carrier.
 */
export function chatLogprobsFromTokens(tokens: readonly TokenLogprob[]): ResponseLogprobs | undefined {
  const content = tokens.map((token) => chatTokenLogprob(token, false));
  return content.some((entry) => entry === undefined) ? undefined : { content, refusal: null };
}

/** The verbatim OpenAI `choices[].logprobs` object carried by the dialect extension. */
export function chatLogprobs(value: {
  readonly extensions?: Readonly<Record<string, unknown>>;
}): ResponseLogprobs | undefined {
  const extension = value.extensions?.["openai.chat"];
  if (typeof extension !== "object" || extension === null) return undefined;
  const logprobs = (extension as Record<string, unknown>)["logprobs"];
  return typeof logprobs === "object" && logprobs !== null && !Array.isArray(logprobs)
    ? (logprobs as ResponseLogprobs)
    : undefined;
}

// Token logprobs describe how the answer was sampled, not what it said; no
// target takes them back as history.
export function withoutTokenLogprobs(item: AssistantReplayItem): AssistantReplayItem {
  if (item.type !== "message" || !Array.isArray(item.content)) return item;
  if (!item.content.some((part) => part.type === "output_text" && (part.logprobs !== undefined || part.extensions?.["openai.chat"]?.logprobs !== undefined))) return item;
  return {
    ...item,
    content: item.content.map((part) => {
      if (part.type !== "output_text") return part;
      const { logprobs: _logprobs, extensions, ...rest } = part;
      const { logprobs: _raw, ...chat } = extensions?.["openai.chat"] ?? {};
      const kept = { ...extensions, ...(Object.keys(chat).length > 0 ? { "openai.chat": chat } : {}) };
      if (Object.keys(chat).length === 0) delete kept["openai.chat"];
      return { ...rest, ...(Object.keys(kept).length > 0 ? { extensions: kept } : {}) };
    }),
  };
}
