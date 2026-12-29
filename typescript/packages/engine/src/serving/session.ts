import { openSearches, searchKey, SearchReplay } from '../continuation/search-replay.js';
import { isSchemaFailure } from '@tokedex/codecs/anthropic';
import { fidelityReportWarranted } from '../admission/fidelity.js';
import { answerEncodingError } from '../admission/unrequested-output.js';
import { cancelledRequest, whileActive } from '@tokedex/core/internal/cancellation';
import { publicJson } from '@tokedex/codecs/internal/public-wire';
import { withInlineDataUrls } from '@tokedex/codecs/internal/input-modalities';
import type { CanonicalResponseRequest, FidelityDecision, InputItem, JsonValue, ModelInvocationResult } from '@tokedex/core/ir';
import type {
  CompiledInputTokenCount,
} from '../groups/approved-groups.js';
import type {
  CompiledExecutionContext,
  CompiledExposureScope,
  CompiledProjectedStreamEvent,
  CompiledPublicAddress,
} from '../host/execution-context.js';
import { receiptMember, type CompiledServingReceipt } from '../contracts/receipts.js';
import {
  MAX_RESPONSE_CONTINUATION_RECORD_BYTES,
  ResponseContinuationCapacityError,
  ResponseContinuationStoreUnavailableError,
} from '../continuation/response-store-limits.js';
import {
  responseContinuationInputExceedsRecord,
  type ReservableResponseContinuationStore,
  type ResponseContinuationWriteReservation,
  type StoredResponseContinuation,
} from '../continuation/response-store.js';
import { projectStoredCanonicalResponse, withoutOpaqueContentReplayState } from '../continuation/stored-response-projection.js';
import type { CompiledEngine } from '../engine.js';
import { GatewayError } from '../contracts/errors.js';
import {
  canonicalResponseHistory,
  canonicalResponseHistoryRecord,
  continuationFor,
  continuationPolicy,
  continuationRoot,
  nativeResponseHandle,
  nativeResponseHandleRecord,
  replayableInput,
  storageDefaulted,
  type ContinuationPolicy,
} from './continuation.js';
import type { DialectBinding, DialectRoutePlan } from './dialect-bindings.js';
import type { CompiledRouteTarget } from './target.js';
import { snapshotProviderConfinement, type ProviderConfinementLayer } from '../contracts/provider-confinement.js';

// One compiled turn as every host serves it, once the host has authenticated,
// decoded and resolved the request: how the turn continues, its stored turn,
// its write reservation, the Engine call and what it persists. HTTP, public
// errors, logging, audit and spend stay with the host.

/** Host callbacks merged into every execution context the session builds. */
export type CompiledServingContext = Omit<
  CompiledExecutionContext,
  | 'ownerKey' | 'exposureScope' | 'excludedProviders' | 'excludedDeployments' | 'providerConfinement' | 'providerOrder' | 'remainingMs' | 'signal' | 'lookupReferences'
  | 'requiredServingReceipt' | 'storedTurnExceedsCanonicalHistory'
  | 'canonicalHistoryStorage' | 'publicToolReplayStorage' | 'searchReplay'
>;

/**
 * Why the session refused or failed a turn. The host answers each in its own
 * public error, so codes and messages stay per host.
 */
export type CompiledServingRefusal =
  /** A Responses request whose target has no continuation policy. */
  | { readonly kind: 'continuation-not-authorized' }
  /** `previous_response_id` on a dialect without continuation. */
  | { readonly kind: 'previous-response-unsupported' }
  | { readonly kind: 'previous-response-not-found'; readonly policy: ContinuationPolicy }
  /** `previous_response_id` with input that cannot be replayed. */
  | { readonly kind: 'unreplayable-input' }
  /** A storage choice on a dialect that stores nothing. */
  | { readonly kind: 'storage-not-installed' }
  /**
   * The store failed to reserve or commit, or the turn ran past its
   * reservation. A lookup outage is not one of these: it reaches the host as
   * the store threw it, as do capacity and bounds errors.
   */
  | { readonly kind: 'continuation-unavailable'; readonly stage: 'reservation' | 'deadline' | 'commit' }
  /**
   * The served turn cannot be stored: no serving receipt, no provider
   * response id, or native output before the provider named its response.
   */
  | { readonly kind: 'missing-serving-handle'; readonly policy: ContinuationPolicy | undefined; readonly stage: 'commit' | 'stream-output' };

export interface CompiledServingInput {
  /** Also cancels opening a continuation, before an execution session exists. */
  readonly signal?: AbortSignal;
  readonly engine: CompiledEngine;
  readonly plan: DialectRoutePlan;
  readonly binding: DialectBinding;
  readonly address: CompiledPublicAddress;
  readonly target: CompiledRouteTarget;
  /** The same declarations compiled for the other output-limit choice. Only canonical history can cross APIs. */
  readonly pairedTarget?: CompiledRouteTarget | undefined;
  /** Decoded, with the caller's fidelity policy applied. */
  readonly request: CanonicalResponseRequest;
  /** The continuation owner: stored turns are read and written under it. */
  readonly ownerKey: string;
  /** Stable across gateway replicas that share the same continuation owner. */
  readonly searchReplaySecret?: () => string;
  readonly exposureScope: CompiledExposureScope;
  /** Upstream providers the caller's authority may not reach; every call of the turn routes around them. */
  readonly excludedProviders?: readonly string[];
  /** Deployments, by id, every call of the turn routes around: members another engine serves that this turn may not use. */
  readonly excludedDeployments?: readonly string[];
  /** Trusted provider authority; callbacks cannot replace these layers. */
  readonly providerConfinement?: readonly ProviderConfinementLayer[];
  /** The caller's provider order (`x-tokedex-provider-order`); every call of the turn applies it, and callbacks cannot replace it. */
  readonly providerOrder?: readonly string[];
  /**
   * Milliseconds left before the caller's own deadline, when the host knows
   * one. Every call of the turn reads it, or the stored turn's reservation
   * when that ends sooner, so an in-place retry never waits past either.
   */
  readonly remainingMs?: () => number;
  readonly toolCustody?: NonNullable<CompiledExecutionContext['publicToolReplayStorage']>;
  readonly continuation: {
    readonly store: ReservableResponseContinuationStore;
    readonly now: () => number;
    /** How long a stored turn stays resumable. */
    readonly ttlMs: number;
    /** The write lease; the Engine call's deadline falls just inside it. */
    readonly reservationTtlMs: number;
  };
  readonly context?: CompiledServingContext;
  /** Invocation-owned resources released with this session, including wire credentials. */
  readonly dispose?: () => void;
  /** Scrub provider failures before releasing their invocation's secret scope. */
  readonly sanitizeError?: (error: unknown) => unknown;
  /** Scrub host observations while invocation credentials are still live. */
  readonly redact?: (value: unknown) => unknown;
  readonly refusal: (reason: CompiledServingRefusal) => Error;
}

export interface CompiledServedResponse {
  /** The encoded public body. */
  readonly json: string;
  /** Structured public body, projected once before transport framing. */
  readonly body: JsonValue;
  readonly publicResult: ModelInvocationResult;
  readonly nativeResult: ModelInvocationResult;
  /** The Engine's checked native encoding produced the body, not the binding's codec. */
  readonly finalized: boolean;
}

type ServedTokenCount = CompiledInputTokenCount & { readonly fidelity?: FidelityDecision };

export interface CompiledServingSession {
  /** Count the admitted input without generation, continuation writes or tool replay restoration. */
  countTokens(signal: AbortSignal, context?: CompiledServingContext): Promise<ServedTokenCount>;
  /** Buffered: runs, persists in order, and returns the encoded public body. */
  respond(signal: AbortSignal, context?: CompiledServingContext): Promise<CompiledServedResponse>;
  /** Streamed: yields the Engine's projected packets and persists at the terminal one. */
  stream(signal: AbortSignal, context?: CompiledServingContext): AsyncGenerator<CompiledProjectedStreamEvent, void, void>;
  /**
   * Gives back the write reservation and stops the deadline. `respond` and a
   * finished stream close themselves; a host closes a stream it abandons, and
   * a session it opened but never served. Closing twice does nothing.
   */
  close(): Promise<void>;
  readonly receipt: () => CompiledServingReceipt | undefined;
  readonly fidelityDecision: () => FidelityDecision | undefined;
}

type PersistedResponse = { readonly termination?: { readonly nativeReason?: string | null } | null; readonly id: string; readonly providerResponseId?: string | null; readonly output?: readonly InputItem[] };

/**
 * Opens a compiled turn: chooses how it continues, loads the stored turn it
 * resumes and reserves its write, so a refusal or a store outage surfaces
 * before the host commits to a response. The host then calls `respond` or
 * `stream` once.
 */
export async function serveCompiled(input: CompiledServingInput): Promise<CompiledServingSession> {
  const { engine, plan, binding, address, target, refusal } = input;
  const providerConfinement = snapshotProviderConfinement(input.providerConfinement);
  const { store, now, ttlMs } = input.continuation;
  const owner = input.ownerKey;
  const signal = input.signal;
  const cancelled = () => cancelledRequest('tokedex', input.request.model, signal);
  const active = <T>(work: () => Promise<T>): Promise<T> => signal ? whileActive(signal, work, cancelled) : work();
  if (signal?.aborted) throw cancelled();
  // A canonical request authored in process may carry a data URL as a `url`
  // source; every host serves it as the inline bytes the wire decoders read.
  let request = withInlineDataUrls(input.request);
  const continuation = continuationFor(target, binding);
  // Canonical replay sets `store: false` only on the reconstructed upstream
  // call. The caller's own storage choice decides whether this turn is kept.
  const persistRequested = request.store !== false;
  // `store: true` is the public default the Agents SDK sends explicitly. A
  // canonical-history target codec admits no storage control at all, so the
  // default must reach it the way an omitted one does.
  if ((continuation === 'canonical' || continuation === 'model-group') && request.store === true) request = storageDefaulted(request);
  if (binding.continuation?.kind === 'responses' && continuation === undefined) throw refusal({ kind: 'continuation-not-authorized' });
  const replayable = (items: CanonicalResponseRequest['input']): readonly InputItem[] => {
    const replay = replayableInput(items);
    if (replay === undefined) throw refusal({ kind: 'unreplayable-input' });
    return replay;
  };
  const root = continuationRoot(target);
  let requiredServingReceipt: CompiledServingReceipt | undefined;
  let restoredNativeHandle = false;
  if (request.previousResponseId !== undefined && request.previousResponseId !== null) {
    if (continuation === undefined) throw refusal({ kind: 'previous-response-unsupported' });
    const previousId = request.previousResponseId;
    const stored = await active(() => store.get(previousId, owner));
    if (continuation === 'native' || (continuation === 'model-group' && stored?.compiledNativeHandle !== undefined)) {
      const handle = nativeResponseHandle(stored, now, owner, root, request.previousResponseId);
      if (handle === undefined) throw refusal({ kind: 'previous-response-not-found', policy: 'native' });
      restoredNativeHandle = true;
      requiredServingReceipt = handle.receipt;
      request = { ...request, previousResponseId: handle.nativeResponseId };
    } else {
      const prior = canonicalResponseHistory(stored, now, owner, root, request.previousResponseId,
        input.pairedTarget === undefined ? undefined : continuationRoot(input.pairedTarget));
      if (prior === undefined) throw refusal({ kind: 'previous-response-not-found', policy: 'canonical' });
      requiredServingReceipt = prior.receipt;
      const { previousResponseId: _previousResponseId, ...statelessRequest } = request;
      // A persisted continuation still commits its own record, so the
      // reconstructed call must not claim the caller asked for no state.
      request = {
        ...statelessRequest, input: [...prior.history, ...replayable(request.input)],
        ...(persistRequested ? {} : { store: false as const }),
      };
    }
  }
  const replayKey = searchKey(root.tenantId, owner, input.searchReplaySecret);
  await openSearches(request, replayKey);
  if (persistRequested && continuation === undefined && request.store !== undefined) throw refusal({ kind: 'storage-not-installed' });
  const persists = continuation !== undefined && persistRequested;
  // A native handle stores no history, so the Engine serves a stored turn
  // too large for canonical history only from a target that keeps native state.
  const storedTurnExceedsCanonicalHistory = persists && !restoredNativeHandle
    && (typeof request.input === 'string' || Array.isArray(request.input))
    && responseContinuationInputExceedsRecord(replayable(request.input));

  let reservation: ResponseContinuationWriteReservation | undefined;
  let reservationExpiresAt = 0;
  let deadline: AbortController | undefined;
  let expired: Error | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (persists) {
    reservationExpiresAt = now() + input.continuation.reservationTtlMs;
    try {
      await active(async () => {
        const acquired = await store.reserveWrite({ ownerKey: owner, maximumBytes: MAX_RESPONSE_CONTINUATION_RECORD_BYTES, expiresAt: reservationExpiresAt });
        // The backend may grant the reservation after the caller has already left.
        if (signal?.aborted) { await acquired.release(); return; }
        reservation = acquired;
      });
    } catch (error) {
      if (signal?.aborted) {
        await reservation?.release().catch(() => undefined);
        throw cancelled();
      }
      // A full store is a capacity classification of its own; only an outage
      // is reported as one.
      if (error instanceof ResponseContinuationCapacityError) throw error;
      throw refusal({ kind: 'continuation-unavailable', stage: 'reservation' });
    }
    const remainingMs = reservationExpiresAt - now();
    if (remainingMs <= 1) {
      await reservation?.release().catch(() => undefined);
      throw refusal({ kind: 'continuation-unavailable', stage: 'reservation' });
    }
    // The upstream receives a deadline strictly inside the reservation lease,
    // so a terminal commit cannot race its own expired capacity.
    const lease = new AbortController();
    deadline = lease;
    timer = setTimeout(() => {
      expired ??= refusal({ kind: 'continuation-unavailable', stage: 'deadline' });
      lease.abort(expired);
    }, remainingMs - 1);
  }
  // The time left is the caller's or the reservation's, whichever ends first.
  const callerRemaining = input.remainingMs;
  const leaseRemaining = deadline === undefined ? undefined : () => reservationExpiresAt - 1 - now();
  const remainingMs = callerRemaining === undefined ? leaseRemaining
    : leaseRemaining === undefined ? callerRemaining : () => Math.min(callerRemaining(), leaseRemaining());
  // A provider reports the deadline's abort as its own aborted call, and Core
  // ends a call whose time ran out before the deadline's timer fired as a
  // Timeout, so the host would blame the provider or the caller. A caller
  // that cancelled keeps its cancellation.
  const deadlineOr = (error: unknown, signal: AbortSignal): unknown => {
    if (signal.aborted) return error;
    if (expired === undefined && leaseRemaining !== undefined && leaseRemaining() <= 0) expired = refusal({ kind: 'continuation-unavailable', stage: 'deadline' });
    return expired ?? error;
  };

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (timer !== undefined) clearTimeout(timer);
    input.dispose?.();
    await reservation?.release().catch(() => undefined);
  };

  let receipt: CompiledServingReceipt | undefined;
  let decision: FidelityDecision | undefined;
  const executionContext = (signal: AbortSignal, call: CompiledServingContext | undefined): CompiledExecutionContext => {
    // A per-call callback takes the place of the host's, as every other field does.
    // The turn's own order and deadline are never a callback's to set.
    const { providerOrder: _order, remainingMs: _remaining, ...observing }: CompiledServingContext & Pick<CompiledExecutionContext, 'providerOrder' | 'remainingMs'> = { ...input.context, ...call };
    return {
      ...observing,
      ...(observing.observer === undefined || input.redact === undefined ? {} : {
        observer: (event) => observing.observer!(input.redact!(event) as typeof event),
      }),
      ownerKey: owner,
      searchReplay: (deployment) => new SearchReplay(replayKey, deployment, request.tools),
      exposureScope: input.exposureScope,
      // Set even when absent: untyped callback fields must not inject authority.
      providerConfinement: providerConfinement ?? [],
      ...(input.providerOrder === undefined ? {} : { providerOrder: input.providerOrder }),
      // A follow-up's in-place retry never waits past the caller's deadline or the reservation's.
      ...(remainingMs === undefined ? {} : { remainingMs }),
      ...(input.excludedProviders === undefined ? {} : { excludedProviders: input.excludedProviders }),
      ...(input.excludedDeployments === undefined ? {} : { excludedDeployments: input.excludedDeployments }),
      signal: deadline === undefined ? signal : AbortSignal.any([signal, deadline.signal]),
      ...(input.toolCustody === undefined ? {} : { publicToolReplayStorage: input.toolCustody }),
      ...(requiredServingReceipt === undefined ? {} : { requiredServingReceipt }),
      ...(storedTurnExceedsCanonicalHistory ? { storedTurnExceedsCanonicalHistory } : {}),
      onServingReceipt: (value) => {
        receipt = value;
        observing.onServingReceipt?.(value);
      },
      onFidelityDecision: (value) => {
        decision = value;
        observing.onFidelityDecision?.(value);
      },
      onResponseProjectionReport: (value) => {
        decision = value;
        observing.onResponseProjectionReport?.(value);
      },
    };
  };

  // A ModelGroup's serving candidate decides how its turn is stored. Its
  // admitted row is enough, and reading current availability would probe the
  // credentials of providers this caller excludes. The plan holds only its own
  // configuration's Groups; a router's custom member is among its candidates.
  const servingGroup = () => {
    if (receipt === undefined) return undefined;
    const { groupId } = receiptMember(receipt);
    return plan.admittedGroup(groupId)
      ?? (target.kind === 'model-group' ? target.candidates.find((candidate) => candidate.groupId === groupId) : undefined);
  };
  const servingPolicy = (): ContinuationPolicy | undefined => {
    if (continuation !== 'model-group') return continuation;
    const serving = servingGroup();
    return serving === undefined ? undefined : continuationPolicy(serving, binding);
  };
  const encode = (result: ModelInvocationResult) => {
    try {
      return binding.codec.encode(result, request.model, request,
        request.include?.includes('reasoning.encrypted_content') ? servingGroup()?.clientProfile?.providerDialectIds[0] : undefined);
    } catch (error) {
      const serving = receipt === undefined ? undefined : receiptMember(receipt).deploymentId;
      const provider = engine.deploymentProfiles().find(({ deploymentId }) => deploymentId === serving)?.providerId;
      throw answerEncodingError(error, request, result.responses.flatMap(({ output }) => output), provider ?? 'provider');
    }
  };
  const commit = async (record: StoredResponseContinuation): Promise<void> => {
    try {
      await reservation!.commit(record);
    } catch (error) {
      if (error instanceof ResponseContinuationStoreUnavailableError) throw refusal({ kind: 'continuation-unavailable', stage: 'commit' });
      throw error;
    }
  };
  const persist = async (response: PersistedResponse | undefined): Promise<StoredResponseContinuation | undefined> => {
    if (!persists) return undefined;
    const policy = servingPolicy();
    if (policy === 'native') {
      const record = nativeResponseHandleRecord({ now, ttlMs, owner, root, receipt, response });
      if (record === undefined) throw refusal({ kind: 'missing-serving-handle', policy, stage: 'commit' });
      await commit(record);
      return undefined;
    }
    if (policy === 'canonical') {
      const record = canonicalResponseHistoryRecord({
        now, ttlMs, owner, root, receipt, input: replayable(request.input),
        response: response?.output === undefined ? undefined : { id: response.id, output: isSchemaFailure(response.termination?.nativeReason) ? [] : response.output },
      });
      if (record === undefined) throw refusal({ kind: 'missing-serving-handle', policy, stage: 'commit' });
      await commit(record);
      return record;
    }
    throw refusal({ kind: 'missing-serving-handle', policy, stage: 'commit' });
  };

  let served = false;
  const serveOnce = (): void => {
    if (served || closed) throw new GatewayError('Configuration', 'a compiled serving session serves one call');
    served = true;
  };

  return Object.freeze({
    async countTokens(signal: AbortSignal, call?: CompiledServingContext): Promise<ServedTokenCount> {
      serveOnce();
      try {
        const count = await engine.countTokens(address, request, executionContext(signal, call));
        return fidelityReportWarranted(decision, request.fidelity) ? { ...count, fidelity: decision } : count;
      } catch (error) {
        const failure = deadlineOr(error, signal);
        throw input.sanitizeError?.(failure) ?? failure;
      } finally {
        await close();
      }
    },
    async respond(signal: AbortSignal, call?: CompiledServingContext): Promise<CompiledServedResponse> {
      serveOnce();
      try {
        const { nativeResult, publicResult: projected, finalizeNativeResponseObject } = await engine.respondProjected(address, request, executionContext(signal, call));
        // A canonical record is committed before the response is encoded, so
        // the body can name the stored turn; a native handle only after it.
        const record = servingPolicy() === 'canonical' && persists ? await persist(nativeResult.responses[0]) : undefined;
        const publicResult = record === undefined || isSchemaFailure(nativeResult.responses[0]?.termination?.nativeReason) ? withoutOpaqueContentReplayState(projected) : projectStoredCanonicalResponse(nativeResult, record);
        const body = publicJson(finalizeNativeResponseObject === undefined ? encode(publicResult) : await finalizeNativeResponseObject(publicResult));
        if (record === undefined) await persist(nativeResult.responses[0]);
        return Object.freeze({ get json() { return JSON.stringify(body); }, body, publicResult, nativeResult, finalized: finalizeNativeResponseObject !== undefined });
      } catch (error) {
        const failure = deadlineOr(error, signal);
        throw input.sanitizeError?.(failure) ?? failure;
      } finally {
        await close();
      }
    },
    async *stream(signal: AbortSignal, call?: CompiledServingContext): AsyncGenerator<CompiledProjectedStreamEvent, void, void> {
      serveOnce();
      // Native state is resumable only from the provider's response id, so a
      // stored native turn may publish nothing before the provider names it.
      let nativeHandleEligible = !persistRequested || (continuation !== 'native' && continuation !== 'model-group');
      const context = executionContext(signal, call);
      try {
        const packets = engine.streamProjected(address, request, {
          ...context,
          ...((continuation === 'canonical' || continuation === 'model-group') && reservation !== undefined ? {
            canonicalHistoryStorage: { ownerKey: owner, reservation, now, ttlMs, reservationExpiresAt },
          } : {}),
        });
        for await (const packet of packets) {
          const lifecycle = packet.event.event;
          if (!nativeHandleEligible && lifecycle.type === 'response.created') {
            const providerResponseId = lifecycle.response.providerResponseId;
            if (servingPolicy() === 'native' && (providerResponseId === undefined || providerResponseId === null || providerResponseId.length === 0)) {
              throw refusal({ kind: 'missing-serving-handle', policy: 'native', stage: 'stream-output' });
            }
            nativeHandleEligible = true;
          }
          if (!nativeHandleEligible && packet.publicEvents.length > 0) {
            throw refusal({ kind: 'missing-serving-handle', policy: servingPolicy(), stage: 'stream-output' });
          }
          const completed = lifecycle.type === 'response.completed' || lifecycle.type === 'response.incomplete';
          if (completed && packet.canonicalHistoryPersisted !== true) await persist(lifecycle.response);
          yield packet;
        }
      } catch (error) {
        const failure = deadlineOr(error, signal);
        throw input.sanitizeError?.(failure) ?? failure;
      } finally {
        await close();
      }
    },
    close,
    receipt: () => receipt,
    fidelityDecision: () => decision,
  });
}
