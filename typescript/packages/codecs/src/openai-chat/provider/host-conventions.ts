import { FidelityError } from '@tokedex/core/ir';

/**
 * Conventions a trusted OpenAI-compatible host adapter opts into, from live
 * probes of such hosts. Without them the codec keeps its established
 * behaviour: `reasoning` wins over `reasoning_content`, and an empty assistant
 * text replays as null.
 */
export interface OpenAiChatHostConventions {
  /** Provider-run search for a deployment that admits the best-effort translation. */
  readonly webSearchTool?: 'deepseek_web_search' | 'web_search' | 'orchestrated';
  /** Take one copy of reasoning carried in both fields, and refuse a response whose two copies differ. */
  readonly exactReasoningAliases?: boolean;
  /** Replay an explicit empty assistant text as `""`, so a host continuing a reasoning or tool-call turn sees what it sent. */
  readonly preserveEmptyAssistantContent?: boolean;
  /** The host takes bare multipart text as a string with tools, and empty assistant text on a tool-only turn. */
  readonly toolMessageText?: true;
  /**
   * Send a custom tool as a function taking one string, `input`, and map its
   * calls back to custom tool calls. The approximation is reviewed: the
   * compiled admission decides who may use it, and reports it.
   */
  readonly customToolsAsStringFunctions?: boolean;
  /**
   * The host takes no prompt-cache hint in the request body, so best effort
   * drops one, reported, where the Group admits that; strict refuses it.
   */
  readonly omitPromptCacheHint?: boolean;
  /**
   * The request header this host's documentation names for keeping a
   * conversation on one cache. A hint that is only a key is then carried
   * there by the client, so it is neither dropped nor reported. The effect on
   * cache hits has not been measured.
   */
  readonly promptCacheKeyHeader?: string;
  /** The compatible Chat body carries the key alone, with its value scoped by the transport. */
  readonly promptCacheKeyBody?: true;
  /**
   * The host is OpenAI, whose Chat Completions takes the OpenAI request
   * options: a prompt-cache key and retention, a safety identifier and a
   * predicted output, all in the body. Moderation, a cache mode and a cache
   * TTL still have no Chat carrier.
   */
  readonly openAiRequestOptions?: boolean;
  /**
   * A per-call passthrough option or a default naming a field the encoder
   * writes replaces that field, as the legacy Chat translator let it. Only the
   * SDK's Chat lane sets this; every other caller has the collision refused.
   */
  readonly passthroughWins?: boolean;
  /**
   * Hand this host's reasoning back to a caller that asked for encrypted
   * reasoning as the router's plain envelope in encrypted_content, and replay
   * it from there. A client decodes responses with this set only when the
   * request asked for encrypted reasoning.
   */
  readonly plainReasoningEnvelope?: boolean;
  /**
   * The host takes back the reasoning_content a public Chat client echoed on an
   * assistant turn. Any other host is sent that turn without it.
   */
  readonly replayReasoningContentEcho?: boolean;
  /**
   * Where replayed reasoning goes: the assistant-message field it is written
   * to, `reasoning_content` unless set, or `thinking-chunk` for a thinking
   * chunk ahead of the text in the assistant content (Mistral), never a field.
   * `thinking-chunk` also keeps a thinking-only list beside `tool_calls`, and
   * sends a turn without reasoning as its text, or null.
   */
  readonly reasoningReplayField?: 'reasoning_content' | 'reasoning' | 'thinking-chunk';
  /**
   * The boolean request field, sent `true` on every request, that asks the
   * host for reasoning in a separate carrier rather than in the answer text:
   * Novita's `separate_reasoning`, MiniMax's `reasoning_split`.
   */
  readonly separateReasoningField?: 'separate_reasoning' | 'reasoning_split';
  /** The operation disables reasoning with enable_thinking: false. */
  readonly disableThinkingSwitch?: true;
  /** The reviewed request stays off without an effort field. */
  readonly reasoningOffByDefault?: true;
  /**
   * The host's accepted/rejected prediction token counts are not OpenAI
   * Predicted Outputs (the request sends no `prediction`, and their sum can
   * pass completion_tokens), so usage does not read them.
   */
  readonly predictionTokensNotPredictedOutputs?: true;
  /** The request field the caller's output token cap is written to; `max_completion_tokens` unless set. */
  readonly maxTokensField?: 'max_completion_tokens' | 'max_tokens';
  /**
   * The host refuses a named tool choice but honours `required`, so a named
   * choice is sent as `required` with the named tool the only one declared,
   * which forces the same call. It is disclosed once per request.
   */
  readonly namedToolChoiceAsRequired?: true;
  /**
   * The host does not honour a `required` tool choice while it thinks, and it
   * thinks unless reasoning effort is `none`. Such a choice is refused before
   * sending unless the request sets effort `none`; a named choice is sent.
   */
  readonly requiredToolChoiceRequiresReasoningOff?: true;
  /** The host refuses `stop`, so a request with stop sequences is refused before sending. */
  readonly stopRefused?: true;
  /** The host refuses a `none` tool choice, so such a choice is refused before sending. */
  readonly noneToolChoiceRefused?: true;
  /**
   * The host's `max_tokens` does not bound reasoning output, while its
   * `max_completion_tokens` does. A passthrough `max_tokens` is refused before
   * sending; the canonical output cap is the way to bound output.
   */
  readonly maxTokensDoesNotBoundReasoning?: true;
  /** The host takes an image's `detail: "original"`, as OpenAI documents; any other host is refused it. */
  readonly imageDetailOriginal?: boolean;
  /** How the host reads documents: `native` takes a PDF as a Chat file part, needing no image input. */
  readonly documentInput?: 'native';
  /**
   * The audio part this host reads, set only for a deployment reviewed to read
   * audio: OpenAI's `input_audio` with bare base64 and a format, `input_audio`
   * whose data is a data URL, or `audio_url` holding a data URL. Unset, Chat
   * refuses audio.
   */
  readonly audioInput?: OpenAiChatAudioInput;
  /** The video part this host reads (`video_url` holding a data URL), set only for a deployment reviewed to read video. */
  readonly videoInput?: OpenAiChatVideoInput;
  /**
   * The provider whose own file store this host reads, and how: `openai`
   * takes a file it holds by ID as a Chat file part, and `kimi` (Moonshot)
   * takes an `ms://` file URL where an image URL goes. A file reference owned
   * by any other provider is refused, as is every file ID on a host without
   * this.
   */
  readonly fileReferences?: string;
  /** The role instructions and developer input are sent as; `developer` unless set. */
  readonly instructionsRole?: 'system';
  /**
   * The host's chat template takes system messages only at the start. The
   * leading instructions go as one `system` message, and a later one as text
   * in the adjacent user turn, after any tool results; a named one is refused.
   * `merge-leading`: the host reads each leading instruction as its own system
   * turn, so two or more go as one `system` message; later ones stay in place.
   */
  readonly systemMessages?: 'leading-only' | 'merge-leading';
  /** The request field a seed is written to; `seed` unless set. */
  readonly seedField?: 'seed' | 'random_seed';
  /**
   * The host is sent no `stream_options`, so a stream cannot be asked to
   * leave usage out, and a body holding one is refused.
   */
  readonly omitStreamOptions?: true;
  /**
   * The host's message schema takes content as a string only (Sarvam's): a
   * message's text parts are joined into one string, and a message holding any
   * other part is refused before dispatch.
   */
  readonly stringMessageContent?: true;
  /**
   * Assistant content may be a list of `text` and `thinking` chunks, buffered
   * or streamed, read in order with thinking as reasoning. It also keeps an
   * explicit empty answer, and refuses a refusal or token logprobs beside a list.
   */
  readonly thinkingChunks?: true;
  /** Native finish reasons this host documents beyond OpenAI's, and the termination each ends a turn with. */
  readonly nativeFinishReasons?: Readonly<Record<string, 'length' | 'error'>>;
  /** A call's arguments may arrive as the object itself, read as its JSON. */
  readonly objectCallArguments?: true;
  /**
   * Each replayed tool call is sent under Kimi's own id, `functions.<name>:<n>`
   * with `n` counting calls from 0 in history order, and its results under the
   * same id; a result with no earlier call keeps its id. The model copies the id
   * form it sees in the history, and the host's tool parser drops a call in any
   * other form. Set only for a deployment whose operation binds it.
   */
  readonly kimiToolCallIds?: true;
  /** Send false when a function omits strict on an endpoint that otherwise enforces its schema. */
  readonly explicitFunctionStrictDefault?: true;
  /** Omit whitespace-only reasoning beside tool calls on a deployment whose tokenizer refuses that field. */
  readonly omitBlankToolReasoning?: true;
  /**
   * Llama 4's chat template keeps only a one-line call-format note under a
   * caller's own system prompt, so a request with tools restates the format
   * at the end of the leading system message.
   */
  readonly toolCallFormatInstruction?: true;
  /** The host reads a bracketed call inside Markdown as ordinary text. */
  readonly unfencedToolCalls?: true;
  /**
   * Llama 3.3 puts the tools in the first user turn and sometimes writes a
   * call in a form the host's parser drops, so a request with tools opens
   * that turn with the JSON call format.
   */
  readonly jsonToolCallFormatInstruction?: true;
  /**
   * The model's chat template takes one tool call in an assistant message, so
   * a replayed turn with several is sent as one assistant message a call, each
   * followed by that call's result.
   */
  readonly singleCallTurns?: true;
  /**
   * The host's complete request property list: its request and message
   * schemas refuse unknown fields, so anything the body or a message would
   * carry beyond them is refused before dispatch. `hostName` names the host
   * in that refusal. It also refuses an inline PDF, non-text system content,
   * assistant refusals and tool-call `providerState`, and is sent no message name.
   */
  readonly requestFields?: { readonly hostName: string; readonly fields: readonly string[] };
}

export const OMITTED_STREAM_OPTIONS = 'this host is sent no stream_options';

export function closedSchemaReason(schema: NonNullable<OpenAiChatHostConventions['requestFields']>): string {
  return `${schema.hostName}'s Chat Completions has no field for this and refuses unknown ones`;
}

export function closedSchemaRefusal(schema: NonNullable<OpenAiChatHostConventions['requestFields']>, path: string, feature: string): FidelityError {
  return new FidelityError([{ path, feature, fidelity: 'unsupported', reason: closedSchemaReason(schema) }]);
}

export type OpenAiChatAudioInput = 'input-audio' | 'input-audio-data-url' | 'audio-url';

export type OpenAiChatVideoInput = 'video-url';
