import type { InputItem, OutputItem } from './items.js';
import type { CanonicalResponse } from './response.js';
import type { CanonicalNode } from './values.js';
import type { FidelityDecision } from './fidelity-types.js';
import type { CanonicalInput } from './request.js';
import type { CanonicalStreamEvent } from './stream-events.js';

/** Where a later request finds its earlier state: an upstream response, a stored router response, or replayed items. */
export type StateHandle =
  | {
      readonly type: 'upstream_response';
      readonly dialect: 'openai.responses';
      readonly provider: string;
      readonly providerResponseId: string;
      readonly ownerKey: string;
    }
  | { readonly type: 'router_response'; readonly responseId: string; readonly ownerKey: string }
  | { readonly type: 'stateless'; readonly replayItems: readonly InputItem[] };

/** Every response field except the output items, which are stored as separate blocks. */
export type StoredResponseSnapshot = Omit<CanonicalResponse, 'output'>;

/** Header record of a stored response. Its output items, request and events are stored as separate blocks. */
export interface StoredResponseHeader extends CanonicalNode {
  /** Storage format version; always 1. */
  readonly schemaVersion: 1;
  /** Public response id, repeated on each block of the response. */
  readonly responseId: string;
  /** Key of the caller that owns the response. */
  readonly ownerKey: string;
  /** The response without its output items. */
  readonly snapshot: StoredResponseSnapshot;
  /** Fidelity decision made for the request before dispatch, when one was recorded. */
  readonly fidelity?: FidelityDecision;
  /** Number of output item blocks stored for the response. */
  readonly outputItemCount: number;
  /** Handle to the state a later request continues from, when one is recorded. */
  readonly stateHandle?: StateHandle;
}

/** The request input of a stored response. */
export interface StoredRequestBlock extends CanonicalNode {
  /** Storage format version; always 1. */
  readonly schemaVersion: 1;
  /** Id of the response this block belongs to. */
  readonly responseId: string;
  /** Input the caller sent for this turn. */
  readonly input: CanonicalInput;
}

/** One output item of a stored response. */
export interface StoredItemBlock extends CanonicalNode {
  /** Storage format version; always 1. */
  readonly schemaVersion: 1;
  /** Id of the response this block belongs to. */
  readonly responseId: string;
  /** Position of the item in the response's output order. */
  readonly ordinal: number;
  /** The stored output item. */
  readonly item: OutputItem;
}

/** One stream event retained for a stored response. */
export interface StoredEventBlock extends CanonicalNode {
  /** Storage format version; always 1. */
  readonly schemaVersion: 1;
  /** Id of the response this block belongs to. */
  readonly responseId: string;
  /** Sequence number of the event within the response stream. */
  readonly sequenceNumber: number;
  /** The retained event. */
  readonly event: CanonicalStreamEvent;
}
