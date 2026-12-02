// Vendor-agnostic codec + orchestration TYPES (no behavior).
//
// These name the seam between a wire DIALECT (a protocol's wire⇄IR
// transformation) and the gateway policy that drives a `decode → run →
// encode` round-trip. They are keyed by NOTHING dialect- or
// provider-specific, so core stays the low-level engine: `@tokedex/codecs`
// implements `Codec`, and the gateway-side composer (`runCodec`/
// `runCodecStream`) consumes these types. Core gains NO executable
// orchestration and NO change to HookCtx/hooks/sinks/observers — the runner
// stays the per-attempt/failover surface, untouched.

import type { TokedexRouter } from './router.js';
import type { ChatDelta, ChatRequest, ChatResponse } from './types.js';

/**
 * Gateway-minted response identity/timestamps the codec stamps onto wire
 * output. Opaque to core. `model` is the PUBLIC alias (dialect symmetry:
 * never the upstream id).
 */
export interface EncodeMeta {
  /** Identifier stamped on the response. */
  readonly id: string;
  /** Public model alias to report in the response. */
  readonly model: string;
  /** Creation time of the response, in unix seconds. */
  readonly created: number; // unix seconds
  /**
   * Provider-neutral permission to surface opaque reasoning continuity bytes.
   * Dialect ingress decides whether the caller opted in; codecs default closed.
   */
  readonly includeReasoningSignature?: boolean;
  /**
   * Provider-neutral permission to surface model reasoning as a summary. This
   * is distinct from requesting reasoning effort and defaults closed.
   */
  readonly includeReasoningSummary?: boolean;
}

/**
 * The lossless decode envelope. `request` is the @tokedex/core-format IR;
 * the other fields are pass-through lanes the policy layer interprets.
 * `Extra` carries the per-dialect side-band, typed by each codec — so core
 * never names a dialect-specific field.
 */
export interface Decoded<Extra> {
  /** The decoded request in the canonical chat format. */
  readonly request: ChatRequest;
  /** The inbound wire request as received. */
  readonly rawRequest: unknown; // `source` lane (verbatim inbound)
  /** Provider parameters collected from the wire request, not yet merged into `request`. */
  readonly providerParams?: Record<string, unknown>; // provider_params lane — COLLECTED, not merged
  /** Dialect-specific side-band data the codec decoded. */
  readonly extra: Extra; // dialect side-band, e.g. { previousResponseId?, store? }
}

/**
 * A protocol's SERVER-direction wire⇄IR transformation — the codec surface
 * the gateway composer consumes. Client directions (encodeRequest /
 * decodeResponse / chunkExtractor) stay free functions in `@tokedex/codecs`
 * for provider clients. Keyed by PROTOCOL, never provider; route-blind.
 */
export interface Codec<Extra, Wire> {
  /** Decodes a wire request into the canonical format plus its side lanes. */
  decodeRequest(raw: unknown): Decoded<Extra>; // wire → IR (+ lanes)
  /** Encodes a complete response as the wire body. */
  encodeResponse(response: ChatResponse, meta: EncodeMeta): Wire; // IR → wire (non-stream)
  /** Encodes a stream of deltas as server-sent event frames. */
  encodeStream(deltas: AsyncIterable<ChatDelta>, meta: EncodeMeta): AsyncGenerator<string>; // IR → SSE
}

/** The execution target produced by policy: provider chosen, IR finalized, ids minted. */
export interface RunPlan {
  /** Router that will run the request. */
  readonly router: TokedexRouter; // gateway built it (any provider — symmetry)
  /** Final canonical request, after policy has merged parameters and history. */
  readonly request: ChatRequest; // final IR after policy (provider_params merged, history materialized)
  /** Response identity to stamp onto the wire output. */
  readonly meta: EncodeMeta; // gateway-minted
}

/**
 * THE policy hook. Runs AFTER decode, BEFORE run. Throwing here (admit→4xx,
 * provider_param conflict→400, unresolved previous_response_id→404)
 * guarantees NO upstream call. Returns the plan to execute.
 */
export type ResolvePlan<Extra> = (decoded: Decoded<Extra>) => Promise<RunPlan> | RunPlan;
