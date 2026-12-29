import type { CanonicalNode, Dialect, JsonObject } from './values.js';
import type { ProviderStateForbidden } from './provider-state-forbidden.js';
import type { ProviderStateCarrier, GoogleThoughtSignatureReplayState, OpenAIAudioReplayState } from './replay-state.js';

/** Where binary content comes from: a URL, inline base64 data, or a provider file id. */
export type BinarySource =
  | { readonly type: 'url'; readonly url: string; readonly mediaType?: string | null }
  | { readonly type: 'base64'; readonly mediaType: string; readonly data: string }
  | {
      readonly type: 'file_id';
      readonly fileId: string;
      readonly mediaType?: string | null;
      /**
       * The provider whose file store issued the ID, in the catalogue's
       * provider vocabulary (`openai`, `anthropic`, ...), when the wire it
       * arrived on fixes it. Admission binds every reference to that
       * provider's account before dispatch; an unset owner is bound there too.
       */
      readonly provider?: string;
    };

/** Marks a point in the prompt up to which the provider may cache. */
export interface PromptCacheBreakpoint extends CanonicalNode {
  /** Marks this node as a prompt cache breakpoint. */
  readonly type: 'prompt_cache_breakpoint';
  /** Cache time to live, as a provider-defined string. */
  readonly ttl?: string;
}

/** A text part of the input. */
export interface InputTextPart extends CanonicalNode, ProviderStateForbidden {
  /** Marks this part as input text. */
  readonly type: 'input_text';
  /** The text. */
  readonly text: string;
  /** Cache breakpoint placed after this part. */
  readonly promptCacheBreakpoint?: PromptCacheBreakpoint;
}

/** An image part of the input. */
export interface InputImagePart extends CanonicalNode, ProviderStateForbidden {
  /** Marks this part as an input image. */
  readonly type: 'input_image';
  /** Where the image comes from. */
  readonly source: BinarySource;
  /** Level of detail to process the image at. */
  readonly detail?: 'auto' | 'low' | 'high' | 'original' | null;
  /** Cache breakpoint placed after this part. */
  readonly promptCacheBreakpoint?: PromptCacheBreakpoint;
}

/** A file part of the input. */
export interface InputFilePart extends CanonicalNode, ProviderStateForbidden {
  /** Marks this part as an input file. */
  readonly type: 'input_file';
  /** Where the file comes from. */
  readonly source: BinarySource;
  /** Name of the file. */
  readonly filename?: string | null;
  /** Level of detail to process the file at. */
  readonly detail?: 'auto' | 'low' | 'high' | null;
  /** Cache breakpoint placed after this part. */
  readonly promptCacheBreakpoint?: PromptCacheBreakpoint;
}

/** An audio part of the input. */
export interface InputAudioPart extends CanonicalNode, ProviderStateForbidden {
  /** Marks this part as input audio. */
  readonly type: 'input_audio';
  /** Where the audio comes from. */
  readonly source: BinarySource;
  /** Audio format name. */
  readonly format?: string;
}

/** A video part of the input. */
export interface InputVideoPart extends CanonicalNode, ProviderStateForbidden {
  /** Marks this part as input video. */
  readonly type: 'input_video';
  /** Where the video comes from. */
  readonly source: BinarySource;
}

/** Any content part that can appear in an input message. */
export type InputContentPart =
  | InputTextPart
  | InputImagePart
  | InputFilePart
  | InputAudioPart
  | InputVideoPart;

/** A reference attached to output text: a file, URL, container file, file path or provider citation. */
export type Annotation =
  | { readonly type: 'file_citation'; readonly fileId: string; readonly filename: string; readonly index: number }
  | {
      readonly type: 'url_citation';
      readonly url: string;
      readonly title: string;
      readonly startIndex: number;
      readonly endIndex: number;
    }
  | {
      readonly type: 'container_file_citation';
      readonly containerId: string;
      readonly fileId: string;
      readonly filename: string;
      readonly startIndex: number;
      readonly endIndex: number;
    }
  | { readonly type: 'file_path'; readonly fileId: string; readonly index: number }
  | { readonly type: 'provider_citation'; readonly dialect: Dialect; readonly citation: JsonObject };

/** One generated token with its log probability. */
export interface TokenLogprob extends CanonicalNode {
  /** The token text. */
  readonly token: string;
  /** Log probability of this token. */
  readonly logprob: number;
  /** Byte values of the token, or null when the provider gives none. */
  readonly bytes?: readonly number[] | null;
  /** Most likely alternatives at this position. */
  readonly topLogprobs?: readonly TokenLogprob[];
  /** Offset of the token within the output text, as the Responses wire `text_offset`, which may be null. */
  readonly textOffset?: number | null;
}

/** A span of model-generated text in an assistant message. */
export interface OutputTextPart
  extends CanonicalNode,
    ProviderStateCarrier<GoogleThoughtSignatureReplayState> {
  /** Marks this part as generated text. */
  readonly type: 'output_text';
  /** The generated text. */
  readonly text: string;
  /** Citations and other annotations attached to the text. */
  readonly annotations: readonly Annotation[];
  /** Per-token log probabilities for the text, when returned. */
  readonly logprobs?: readonly TokenLogprob[];
  /** A breakpoint after this text, when it is sent back as history. */
  readonly promptCacheBreakpoint?: PromptCacheBreakpoint;
}

/** A model refusal in place of an answer. */
export interface RefusalPart extends CanonicalNode, ProviderStateForbidden {
  /** Marks this part as a refusal. */
  readonly type: 'refusal';
  /** The refusal message. */
  readonly refusal: string;
}

/** Raw reasoning text produced by the model. */
export interface ReasoningTextPart
  extends CanonicalNode,
    ProviderStateCarrier<GoogleThoughtSignatureReplayState> {
  /** Marks this part as reasoning text. */
  readonly type: 'reasoning_text';
  /** The reasoning text. */
  readonly text: string;
}

/** A summary of the model's reasoning. */
export interface SummaryTextPart extends CanonicalNode, ProviderStateForbidden {
  /** Marks this part as a reasoning summary. */
  readonly type: 'summary_text';
  /** The summary text. */
  readonly text: string;
}

/** Audio generated by the model. */
export interface OutputAudioPart
  extends CanonicalNode,
    ProviderStateCarrier<OpenAIAudioReplayState> {
  /** Marks this part as generated audio. */
  readonly type: 'output_audio';
  /** Provider id of the audio, or null when absent. */
  readonly id?: string | null;
  /** Encoded audio data, or null when the provider returned none. */
  readonly data?: string | null;
  /** Text transcript of the audio, or null when absent. */
  readonly transcript?: string | null;
  /** Expiry of the audio as the wire's `expires_at` number, passed through without conversion; null when the wire gave null. */
  readonly expiresAt?: number | null;
  /** Audio format name, or null when not reported. */
  readonly format?: string | null;
}

/** Image, audio, video or file content generated by the model. */
export interface OutputMediaPart extends CanonicalNode, ProviderStateForbidden {
  /** Marks this part as generated media. */
  readonly type: 'output_media';
  /** Kind of media the source holds. */
  readonly modality: 'image' | 'audio' | 'video' | 'file';
  /** Where the media bytes come from. */
  readonly source: BinarySource;
}

/** Any content part a model can emit in an assistant message. */
export type OutputContentPart =
  | OutputTextPart
  | RefusalPart
  | ReasoningTextPart
  | OutputAudioPart
  | OutputMediaPart;
