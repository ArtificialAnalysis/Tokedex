/** Replay state for an OpenAI reasoning item. */
export interface OpenAIReasoningReplayState {
  /** Marks this state as OpenAI reasoning replay state. */
  readonly type: 'openai.reasoning';
  /** Id of the OpenAI reasoning item this state belongs to. */
  readonly itemId: string;
  /** Encrypted reasoning content to send back to OpenAI, when it was returned. */
  readonly encryptedContent?: string;
}

/** xAI's encrypted reasoning, readable only by xAI under the key that produced it. */
export interface XaiReasoningReplayState {
  /** Marks this state as xAI reasoning replay state. */
  readonly type: 'xai.reasoning';
  /** Encrypted reasoning content to send back to xAI. */
  readonly encryptedContent: string;
}

/** Replay state for audio that OpenAI generated in an earlier turn. */
export interface OpenAIAudioReplayState {
  /** Marks this state as OpenAI audio replay state. */
  readonly type: 'openai.audio';
  /** Id of the audio OpenAI generated, used to refer to it in later turns. */
  readonly audioId: string;
}

/** Replay state for an Anthropic thinking block. */
export interface AnthropicThinkingReplayState {
  /** Marks this state as Anthropic thinking replay state. */
  readonly type: 'anthropic.thinking';
  /** Signature Anthropic issued for the thinking block. */
  readonly signature: string;
}

/** Replay state for a MiniMax thinking block. */
export interface MiniMaxThinkingReplayState {
  /** Marks this state as MiniMax thinking replay state. */
  readonly type: 'minimax.thinking';
  /** Signature MiniMax issued for the thinking block. */
  readonly signature: string;
}

/** Replay state for an Anthropic redacted thinking block. */
export interface AnthropicRedactedThinkingReplayState {
  /** Marks this state as Anthropic redacted thinking replay state. */
  readonly type: 'anthropic.redacted_thinking';
  /** Opaque encrypted payload of the redacted thinking block. */
  readonly data: string;
}

/** Replay state for a signed Bedrock Converse reasoning block. */
export interface BedrockReasoningReplayState {
  /** Marks this state as Bedrock Converse reasoning replay state. */
  readonly type: 'bedrock.reasoning';
  /** Signature Bedrock issued for the reasoning text, bound to the history before it. */
  readonly signature: string;
}

/** Replay state for a Bedrock Converse redacted reasoning block. */
export interface BedrockRedactedReasoningReplayState {
  /** Marks this state as Bedrock Converse redacted reasoning replay state. */
  readonly type: 'bedrock.redacted_reasoning';
  /** The redacted reasoning bytes, base64-encoded exactly as Bedrock sent them. */
  readonly data: string;
}

/** Replay state for a Google thought signature. */
export interface GoogleThoughtSignatureReplayState {
  /** Marks this state as a Google thought signature. */
  readonly type: 'google.thought_signature';
  /** The thought signature, encoded as given by `encoding`. */
  readonly signature: string;
  /** Encoding of `signature`; always `base64`. */
  readonly encoding: 'base64';
}

/** Opaque provider state that must be returned unchanged when an item is sent back to its provider. */
export type ProviderReplayState =
  | OpenAIReasoningReplayState
  | XaiReasoningReplayState
  | OpenAIAudioReplayState
  | AnthropicThinkingReplayState
  | MiniMaxThinkingReplayState
  | AnthropicRedactedThinkingReplayState
  | BedrockReasoningReplayState
  | BedrockRedactedReasoningReplayState
  | GoogleThoughtSignatureReplayState;

/** Adds an optional single-entry provider replay state to a canonical item. */
export interface ProviderStateCarrier<State extends ProviderReplayState> {
  /** Replay state for this item, as a one-element tuple. */
  readonly providerState?: readonly [State];
}
