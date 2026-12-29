import type { CanonicalNode, JsonObject, Dialect } from './values.js';
import type { CanonicalResponse, ResponseError, InvocationMetadataDelta, ModelInvocationResult } from './response.js';
import type { OutputItem, HostedCallType } from './items.js';
import type { OutputContentPart, TokenLogprob, SummaryTextPart, Annotation } from './content.js';
import type { ProviderReplayState } from './replay-state.js';
import type { FidelityDecision } from './fidelity-types.js';

/** Fields shared by every streaming event. */
export interface EventBase extends CanonicalNode {
  /** Event type name. */
  readonly type: string;
  /** Sequence number of the event. The stream accumulator rejects an event whose number does not exceed the previous one. */
  readonly sequenceNumber: number;
  /** Id of the response the event belongs to. */
  readonly responseId: string;
  /** Obfuscation string carried by the event. The public Responses encoder rejects an event that has one. */
  readonly obfuscation?: string;
}

/** An event reporting a change in a response's lifecycle status. */
export interface ResponseLifecycleEvent extends EventBase {
  /** Lifecycle transition the event reports. */
  readonly type:
    | 'response.created'
    | 'response.queued'
    | 'response.in_progress'
    | 'response.completed'
    | 'response.incomplete'
    | 'response.failed';
  /** The response as of this event. */
  readonly response: CanonicalResponse;
}

/** An event reporting that an output item was added or finished. */
export interface OutputItemEvent extends EventBase {
  /** Whether the item was added or is done. */
  readonly type: 'response.output_item.added' | 'response.output_item.done';
  /** Position of the item in the response output. */
  readonly outputIndex: number;
  /** The item as of this event. */
  readonly item: OutputItem;
}

/** An event reporting that a content part was added or finished. */
export interface ContentPartEvent extends EventBase {
  /** Whether the part was added or is done. */
  readonly type: 'response.content_part.added' | 'response.content_part.done';
  /** Id of the item holding the part. */
  readonly itemId: string;
  /** Position of the item in the response output. */
  readonly outputIndex: number;
  /** Position of the part within the item's content. */
  readonly contentIndex: number;
  /** The content part as of this event. */
  readonly part: OutputContentPart;
}

/** An event carrying output text, as an increment or as the finished text. */
export interface TextDeltaEvent extends EventBase {
  /** Whether this is a text increment or the finished text. */
  readonly type: 'response.output_text.delta' | 'response.output_text.done';
  /** Id of the item holding the text. */
  readonly itemId: string;
  /** Position of the item in the response output. */
  readonly outputIndex: number;
  /** Position of the text part within the item's content. */
  readonly contentIndex: number;
  /** The new text, on a delta event. */
  readonly delta?: string;
  /** The complete text, on a done event. */
  readonly text?: string;
  /** Token log probabilities for the text. */
  readonly logprobs?: readonly TokenLogprob[];
}

/** An event carrying refusal text, as an increment or as the finished text. */
export interface RefusalDeltaEvent extends EventBase {
  /** Whether this is a refusal increment or the finished refusal. */
  readonly type: 'response.refusal.delta' | 'response.refusal.done';
  /** Id of the item holding the refusal. */
  readonly itemId: string;
  /** Position of the item in the response output. */
  readonly outputIndex: number;
  /** Position of the refusal part within the item's content. */
  readonly contentIndex: number;
  /** The new refusal text, on a delta event. */
  readonly delta?: string;
  /** The complete refusal text, on a done event. */
  readonly refusal?: string;
}

/** An event carrying reasoning or reasoning summary text, as an increment or finished text. */
export interface ReasoningDeltaEvent extends EventBase {
  /** Whether this carries reasoning text or summary text, and whether it is an increment or finished. */
  readonly type:
    | 'response.reasoning_text.delta'
    | 'response.reasoning_text.done'
    | 'response.reasoning_summary_text.delta'
    | 'response.reasoning_summary_text.done';
  /** Id of the reasoning item. */
  readonly itemId: string;
  /** Position of the item in the response output. */
  readonly outputIndex: number;
  /** Position of the part within the item's content. */
  readonly contentIndex: number;
  /** Position of the summary part. The accumulator uses it on summary text events and falls back to `contentIndex` when it is absent. */
  readonly summaryIndex?: number;
  /** The new text, on a delta event. */
  readonly delta?: string;
  /** The complete text, on a done event. */
  readonly text?: string;
}

/** An event reporting that a reasoning summary part was added or finished. */
export interface ReasoningSummaryPartEvent extends EventBase {
  /** Whether the summary part was added or is done. */
  readonly type: 'response.reasoning_summary_part.added' | 'response.reasoning_summary_part.done';
  /** Id of the reasoning item. */
  readonly itemId: string;
  /** Position of the item in the response output. */
  readonly outputIndex: number;
  /** Position of the summary part within the item. */
  readonly summaryIndex: number;
  /** The summary part as of this event. */
  readonly part: SummaryTextPart;
}

/** An event carrying audio data, as an increment or as the finished audio. */
export interface AudioDeltaEvent extends EventBase {
  /** Whether this is an audio increment or the finished audio. */
  readonly type: 'response.audio.delta' | 'response.audio.done';
  /** Id of the item holding the audio. */
  readonly itemId: string;
  /** Position of the item in the response output. */
  readonly outputIndex: number;
  /** Position of the audio part within the item's content. */
  readonly contentIndex: number;
  /** The new audio data, on a delta event. */
  readonly delta?: string;
  /** The complete audio data, on a done event. */
  readonly audio?: string;
}

/** An event carrying an audio transcript, as an increment or as the finished transcript. */
export interface AudioTranscriptDeltaEvent extends EventBase {
  /** Whether this is a transcript increment or the finished transcript. */
  readonly type: 'response.audio.transcript.delta' | 'response.audio.transcript.done';
  /** Id of the item holding the audio. */
  readonly itemId: string;
  /** Position of the item in the response output. */
  readonly outputIndex: number;
  /** Position of the audio part within the item's content. */
  readonly contentIndex: number;
  /** The new transcript text, on a delta event. */
  readonly delta?: string;
  /** The complete transcript, on a done event. */
  readonly transcript?: string;
}

/** Streams or finishes the payload of a function, custom tool, MCP or code interpreter call. */
export interface ToolPayloadDeltaEvent extends EventBase {
  /** Selects which tool payload this event carries and whether it is a delta or the final value. */
  readonly type:
    | 'response.function_call_arguments.delta'
    | 'response.function_call_arguments.done'
    | 'response.custom_tool_call_input.delta'
    | 'response.custom_tool_call_input.done'
    | 'response.mcp_call_arguments.delta'
    | 'response.mcp_call_arguments.done'
    | 'response.code_interpreter_call_code.delta'
    | 'response.code_interpreter_call_code.done';
  /** Id of the output item whose payload this event updates. */
  readonly itemId: string;
  /** Position of the item in the response's output list. */
  readonly outputIndex: number;
  /** Function name. Required on response.function_call_arguments.done, where the accumulator requires it to match the call, and rejected on every other type. */
  readonly name?: string;
  /** Fragment appended to the payload; required on delta events. */
  readonly delta?: string;
  /** Complete payload that replaces the accumulated one; required on done events. */
  readonly value?: string;
}

/** Adds an annotation, such as a citation, to an output text part. */
export interface AnnotationAddedEvent extends EventBase {
  /** Marks this event as an annotation added to an output text part. */
  readonly type: 'response.output_text.annotation.added';
  /** Id of the output item that holds the annotated part. */
  readonly itemId: string;
  /** Position of the item in the response's output list. */
  readonly outputIndex: number;
  /** Position of the annotated part within the item's content. */
  readonly contentIndex: number;
  /** Position of the annotation in the part's annotation list; it may not leave a gap. */
  readonly annotationIndex: number;
  /** The annotation to store at annotationIndex. */
  readonly annotation: Annotation;
}

/** Reports progress of a hosted tool call without changing the accumulated response. */
export interface HostedToolProgressEvent extends EventBase {
  /** Marks this event as a progress report from a hosted tool call. */
  readonly type: 'response.hosted_tool.progress';
  /** Id of the output item for the hosted tool call. */
  readonly itemId: string;
  /** Position of the item in the response's output list. */
  readonly outputIndex: number;
  /** Type of hosted call this progress belongs to. */
  readonly family: HostedCallType;
  /** Event type the provider sent for this progress report. */
  readonly nativeEventType: string;
  /** Provider's progress status. The OpenAI Responses decoder sets it to the part of the event type after the call family. */
  readonly status?: string;
  /** The provider's event body as JSON; the OpenAI Responses decoder keeps the whole event here. */
  readonly payload?: JsonObject;
}

/** Attaches provider replay state, such as a signature, to an item or content part already in the stream. */
export interface ProviderReplayStateEvent extends EventBase {
  /** Marks this event as provider replay state added to an item or content part. */
  readonly type: 'response.provider_replay_state.added';
  /** Id of the output item that receives the state. */
  readonly itemId: string;
  /** Position of the item in the response's output list. */
  readonly outputIndex: number;
  /** Position of the content part that receives the state; absent when the item itself does. */
  readonly contentIndex?: number;
  /** The replay state to attach. A target that already holds state rejects a second one. */
  readonly state: ProviderReplayState;
}

/** Reports an error that ends the stream. */
export interface ResponseErrorEvent extends EventBase {
  /** Marks this event as a stream error. */
  readonly type: 'error';
  /** The error that ended the stream. The accumulator treats it as terminal and refuses to produce a response. */
  readonly error: ResponseError;
}

/** Carries a provider event that has no canonical form; the accumulator ignores it. */
export interface OpaqueStreamEvent extends EventBase {
  /** Marks this event as a provider event carried unchanged. */
  readonly type: 'opaque';
  /** Dialect the event was received in. */
  readonly dialect: Dialect;
  /** The provider's own event type. */
  readonly nativeType: string;
  /** The provider's event body as JSON. */
  readonly data: JsonObject;
}

/** Every event a single response stream can carry, discriminated by `type`. */
export type CanonicalStreamEvent =
  | ResponseLifecycleEvent
  | OutputItemEvent
  | ContentPartEvent
  | TextDeltaEvent
  | RefusalDeltaEvent
  | ReasoningDeltaEvent
  | ReasoningSummaryPartEvent
  | AudioDeltaEvent
  | AudioTranscriptDeltaEvent
  | ToolPayloadDeltaEvent
  | AnnotationAddedEvent
  | HostedToolProgressEvent
  | ProviderReplayStateEvent
  | ResponseErrorEvent
  | OpaqueStreamEvent;

/** Existing per-candidate event envelope. Its field shape remains unchanged. */
export interface CandidateModelStreamEvent extends CanonicalNode {
  /** Position of this event's response in the invocation result's responses list. */
  readonly responseIndex: number;
  /** Index of the input this response answers. */
  readonly inputIndex: number;
  /** Index of the candidate among those generated for that input. */
  readonly candidateIndex: number;
  /** Invocation metadata observed with this event. Deltas merge, and an id must be seen before any other field. */
  readonly invocation?: InvocationMetadataDelta;
  /** Fidelity decision for the request. The core run loop sets it on the first event it passes on and replaces it on later events that already carry one. */
  readonly fidelity?: FidelityDecision;
  /** The response stream event for this candidate. */
  readonly event: CanonicalStreamEvent;
}

/** Provider-neutral terminal for an invocation with no candidate coordinate. */
export interface InvocationCompletedModelStreamEvent extends CanonicalNode {
  /** Terminal event; its sequence number is 0 and its result holds no responses or coordinates. */
  readonly event: {
    readonly type: 'invocation.completed';
    readonly sequenceNumber: number;
    readonly result: ModelInvocationResult;
  };
  /** Fidelity decision for the invocation, when present. */
  readonly fidelity?: FidelityDecision;
}

/** One event of a model invocation stream: a candidate event or the invocation terminal. */
export type ModelStreamEvent = CandidateModelStreamEvent | InvocationCompletedModelStreamEvent;

/** True for a per-candidate event and false for the invocation terminal. */
export function isCandidateModelStreamEvent(value: ModelStreamEvent): value is CandidateModelStreamEvent {
  return value.event.type !== 'invocation.completed';
}
