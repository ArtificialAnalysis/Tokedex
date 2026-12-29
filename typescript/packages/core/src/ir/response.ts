import type { CanonicalNode, JsonObject } from './values.js';
import type { ResponseControls, ConversationReference, PromptReference, ProviderOptions } from './request.js';
import type { OutputItem, InputItem } from './items.js';
import type { FidelityDecision } from './fidelity-types.js';

/** Lifecycle state of a response. */
export type ResponseStatus =
  | 'queued'
  | 'in_progress'
  | 'completed'
  | 'incomplete'
  | 'failed'
  | 'cancelled';

/** Breakdown of input tokens counted in `Usage.inputTokens`. */
export interface InputUsageDetails extends CanonicalNode {
  /** Input tokens served from the prompt cache. */
  readonly cachedTokens?: number;
  /** Input tokens written to the prompt cache. */
  readonly cacheWriteTokens?: number;
  /** Input tokens counted for tool-use prompts, a subset of `Usage.inputTokens`. The Google decoder fills it from the tool-use prompt count. */
  readonly toolUseTokens?: number;
}

/** Breakdown of output tokens counted in `Usage.outputTokens`. */
export interface OutputUsageDetails extends CanonicalNode {
  /** Output tokens spent on reasoning. */
  readonly reasoningTokens?: number;
  /** Predicted output tokens that appeared in the final output. */
  readonly acceptedPredictionTokens?: number;
  /** Predicted output tokens that did not appear in the final output. */
  readonly rejectedPredictionTokens?: number;
  /** Output tokens for the visible answer, excluding reasoning. */
  readonly answerTokens?: number;
}

/** Token counts for one response or invocation. */
export interface Usage extends CanonicalNode {
  /** Tokens in the input, including cached and cache-write tokens. */
  readonly inputTokens: number;
  /** Tokens generated, including reasoning tokens. */
  readonly outputTokens: number;
  /** Input plus output tokens. Validation rejects any other value. */
  readonly totalTokens: number;
  /** Breakdown of the input tokens. Each count is a subset of `inputTokens`. */
  readonly inputTokensDetails?: InputUsageDetails;
  /** Breakdown of the output tokens. Each count is a subset of `outputTokens`. */
  readonly outputTokensDetails?: OutputUsageDetails;
}

/** Provider-neutral reason a generation ended. */
export type PortableTerminationReason =
  | 'stop'
  | 'length'
  | 'tool_calls'
  | 'content_filter'
  | 'error'
  | 'cancelled'
  | 'pause'
  | 'unknown';

/** Why generation ended, as a portable reason plus the provider's own detail. */
export interface Termination extends CanonicalNode {
  /** Portable reason generation ended. */
  readonly reason: PortableTerminationReason;
  /** The provider's own stop reason, as it spelled it. */
  readonly nativeReason?: string | null;
  /** The stop sequence that ended generation, when one did. */
  readonly stopSequence?: string | null;
  /** Additional native termination details as JSON. */
  readonly details?: JsonObject;
}

/** An error reported on a response. */
export interface ResponseError extends CanonicalNode {
  /** Machine-readable error code. */
  readonly code: string;
  /** Human-readable error message. */
  readonly message: string;
  /** Name of the request parameter that caused the error, when there is one. */
  readonly param?: string | null;
}

/** One complete model response in canonical form. */
export interface CanonicalResponse extends ResponseControls {
  /** Router-assigned response id, used for public responses and chaining. */
  readonly id: string;
  /** The provider's own response id, when it supplied one. */
  readonly providerResponseId?: string | null;
  /** Marks this object as a response. */
  readonly object: 'response';
  /** Provider that produced the response. */
  readonly provider: string;
  /** Model that produced the response. */
  readonly model: string;
  /** Creation time in seconds since the Unix epoch. */
  readonly createdAt: number;
  /** Completion time in seconds since the Unix epoch. Absent or null when the provider reported none. */
  readonly completedAt?: number | null;
  /** Lifecycle status of the response. */
  readonly status: ResponseStatus;
  /** Output items in order. */
  readonly output: readonly OutputItem[];
  /** Token usage for this response. Absent or null when not reported. */
  readonly usage?: Usage | null;
  /** Error details when the response failed. */
  readonly error?: ResponseError | null;
  /** Native details about why the response is incomplete. */
  readonly incompleteDetails?: JsonObject | null;
  /** Why generation ended. */
  readonly termination?: Termination | null;
  /** Instructions reported on the response, as text or items. The OpenAI Responses decoder does not fill it; the public Responses encoder writes it out when present. */
  readonly instructions?: string | readonly InputItem[] | null;
  /** Id of the earlier response this one continues. */
  readonly previousResponseId?: string | null;
  /** The conversation this response belongs to. */
  readonly conversation?: ConversationReference | null;
  /** The `store` setting reported on the response. The OpenAI Responses decoder does not fill it. */
  readonly store?: boolean | null;
  /** The `background` setting reported on the response. The OpenAI Responses decoder does not fill it. */
  readonly background?: boolean | null;
  /** The `truncation` setting reported on the response. The OpenAI Responses decoder does not fill it. */
  readonly truncation?: 'auto' | 'disabled' | null;
  /** Reference to the stored prompt template used. */
  readonly prompt?: PromptReference | null;
  /** End-user identifier attached to the request. */
  readonly user?: string | null;
  /** Provider-specific options attached to the response. */
  readonly providerOptions?: ProviderOptions;
}

/** Metadata that belongs to a whole wire invocation rather than to one candidate response. */
export interface InvocationMetadata extends CanonicalNode {
  /** Id of the invocation. A stream's invocation metadata must carry it before any other field. */
  readonly id: string;
  /** The provider's own top-level id, when it supplied one. */
  readonly providerInvocationId?: string | null;
  /** Model reported for the invocation. */
  readonly model?: string | null;
  /** Creation time in seconds since the Unix epoch. */
  readonly createdAt?: number | null;
  /** Aggregate usage for the whole invocation. When a result has more than one response, validation rejects usage on the responses themselves. */
  readonly usage?: Usage | null;
  /** Fidelity decision for the invocation. */
  readonly fidelity?: FidelityDecision;
}

/** Invocation metadata observed so far while decoding a stream; every field is optional. */
export interface InvocationMetadataDelta extends CanonicalNode {
  /** Invocation id, once known. */
  readonly id?: string;
  /** The provider's own top-level id, once known. */
  readonly providerInvocationId?: string | null;
  /** Model reported for the invocation. */
  readonly model?: string | null;
  /** Creation time in seconds since the Unix epoch. */
  readonly createdAt?: number | null;
  /** Aggregate usage for the whole invocation. */
  readonly usage?: Usage | null;
  /** Fidelity decision for the invocation. */
  readonly fidelity?: FidelityDecision;
}

/** Where one response sits among the candidates of a multi-response invocation. */
export interface ResponseCoordinate {
  /** Index of the response in `ModelInvocationResult.responses`. */
  readonly responseIndex: number;
  /** Index of the logical input. The codecs in this repository set it to zero. */
  readonly inputIndex: number;
  /** Index of the candidate within that input, such as a Gemini candidate's index. */
  readonly candidateIndex: number;
}

/** The result of one model call: one or more responses, each with a coordinate. */
export interface ModelInvocationResult extends CanonicalNode {
  /** Invocation-level metadata. Required when there is more than one response. */
  readonly invocation?: InvocationMetadata;
  /** Fidelity decision made before dispatch. */
  readonly fidelity?: FidelityDecision;
  /** The candidate responses. */
  readonly responses: readonly CanonicalResponse[];
  /** One coordinate per response, in the same order as `responses`. */
  readonly coordinates: readonly ResponseCoordinate[];
}
