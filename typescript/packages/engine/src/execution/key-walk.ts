import type { ProviderClient, RouterErrorData } from '@tokedex/core';
import type { KeyAttempt } from '../credentials/health/index.js';
import { routerErrorData } from '../credentials/provider-failures.js';
import { type CanonicalResponseRequest, markCandidateLocalRefusal, FidelityError, type ModelInvocationResult } from '@tokedex/core/ir';
import { type RequestAttemptBudget, nativeCalls, countNativeCall, budgetExhausted, chargeAttempt, MAX_NATIVE_CALLS_PER_REQUEST } from '../contracts/attempt-budget.js';
import type { NamedFallbackObservationSession } from '../groups/named-fallback-observation.js';
import type { CompiledAdapterBinding } from '../bindings/compiled-bindings.js';
import type { SearchReplay } from '../continuation/search-replay.js';
import { CompiledGroupError, unsupportedRequestError } from '../groups/compiled-group-errors.js';
import { dispatchesAdmittedCapability } from '../admission/behaviour-admission.js';
import { issueNativeRequestPreservationPermit, revokeNativeRequestPreservationPermit } from '@tokedex/core/internal/native-request-preservation';

/** One attempt on one key: its provider, and the function it reports through where the key's health is tracked. */
interface KeyedAttempt {
  readonly provider: ProviderClient;
  readonly report: KeyAttempt | undefined;
}

/** The keys one call into a deployment walks: what its first attempt reports through, and the key it moves to next, if one is left. */
interface KeyWalk {
  readonly report: KeyAttempt | undefined;
  next(): KeyedAttempt | undefined;
}

function reportKeyFailure(report: KeyAttempt | undefined, error: unknown): void {
  const data = routerErrorData(error);
  report?.(data === undefined ? undefined : { error: data });
}

/**
 * One deployment's provider over several keys, tried in order. A failure
 * `mayMove` admits moves to the next key, which spends the attempt `charge`
 * takes; any other failure stands as the deployment's. A stream that has
 * sent an event stays on its key. A count uses the first key only. Where key
 * health is tracked, each attempt reports its outcome: a buffered response or
 * a stream's first event is the key working, and a stream that ends without
 * an event says nothing of its key.
 */
export function candidateProvider(first: ProviderClient, walk: () => KeyWalk, mayMove: (error: unknown) => boolean, charge: () => void, onRetry?: (error: RouterErrorData) => void): ProviderClient {
  const following = (keys: KeyWalk, error: unknown): KeyedAttempt | undefined => {
    if (!mayMove(error)) return undefined;
    // Picked and built before the attempt is charged, so a key whose provider cannot be built costs nothing.
    const next = keys.next();
    if (next !== undefined) {
      charge();
      const data = routerErrorData(error);
      if (data !== undefined) {
        try { onRetry?.(data); } catch { /* observation cannot change execution */ }
      }
    }
    return next;
  };
  return {
    ...first,
    ...(first.invoke === undefined ? {} : {
      invoke: async (...args: Parameters<NonNullable<ProviderClient['invoke']>>) => {
        const keys = walk();
        for (let attempt: KeyedAttempt = { provider: first, report: keys.report }; ;) {
          try {
            const result = await attempt.provider.invoke!.call(attempt.provider, ...args);
            attempt.report?.({ ok: true });
            return result;
          } catch (error) {
            reportKeyFailure(attempt.report, error);
            const next = following(keys, error);
            if (next === undefined) throw error;
            attempt = next;
          }
        }
      },
    }),
    ...(first.streamEvents === undefined ? {} : {
      streamEvents: async function* (...args: Parameters<NonNullable<ProviderClient['streamEvents']>>) {
        const [request, context] = args;
        const capture = context.captureRawEvent;
        const keys = walk();
        for (let attempt: KeyedAttempt = { provider: first, report: keys.report }; ;) {
          const { provider, report } = attempt;
          // Only the key that serves reaches the caller's audit record.
          const held: unknown[] = [];
          let started = false;
          // A stream has an outcome by its first event, so one its caller then stops reading holds no trial.
          const start = (outcome?: { readonly ok: true }): void => {
            started = true;
            report?.(outcome);
            for (const raw of held.splice(0)) capture?.(raw);
          };
          try {
            for await (const event of provider.streamEvents!.call(provider, request, capture === undefined ? context : {
              ...context, captureRawEvent: (raw: unknown) => { if (started) capture(raw); else held.push(raw); },
            })) {
              if (!started) start({ ok: true });
              yield event;
            }
            if (!started) start();
            return;
          } catch (error) {
            reportKeyFailure(report, error);
            const next = started ? undefined : following(keys, error);
            if (next === undefined) throw error;
            attempt = next;
          }
        }
      },
    }),
  };
}

/** A count on a pooled key: it claims no trial and is never refused, and reports its outcome as any attempt does. */
export function countingProvider(provider: ProviderClient, attempt: () => KeyAttempt | undefined): ProviderClient {
  const count = provider.countInputTokens;
  if (count === undefined) return provider;
  return {
    ...provider,
    countInputTokens: async (...args: Parameters<NonNullable<ProviderClient['countInputTokens']>>) => {
      const report = attempt();
      try {
        const counted = await count.call(provider, ...args);
        report?.({ ok: true });
        return counted;
      } catch (error) {
        reportKeyFailure(report, error);
        throw error;
      }
    },
  };
}

/** Readies a request's documents for one member; it throws `DocumentInputError` for a document it cannot. */
export type DocumentPreparation = (request: CanonicalResponseRequest, signal: AbortSignal | undefined) => Promise<CanonicalResponseRequest>;

/**
 * Reserve both the request-wide and the current Group's actual provider entry.
 * Documents are prepared first, so a document that cannot be read costs no
 * native attempt and is never counted against the member's keys.
 */
export function budgetedProvider(
  provider: ProviderClient,
  requestBudget: RequestAttemptBudget,
  groupBudget: RequestAttemptBudget,
  association: {
    readonly clientDialectId: string;
    readonly requestContractId: string;
  },
  upstreamModel: string,
  admittedCapability: object | undefined,
  onEntry: () => void,
  assertNamedPlan: (request: CanonicalResponseRequest) => void,
  namedObservation?: { readonly session: NamedFallbackObservationSession; readonly binding: CompiledAdapterBinding },
  prepareDocuments?: DocumentPreparation,
  pickKey?: () => () => void,
  searchReplay?: () => SearchReplay,
): ProviderClient {
  // The provider key is picked once an attempt is known to be left and before it is
  // charged, so a deployment left no key costs nothing. What the pick returns gives
  // the key up if the attempt ends before the provider is called. Core calls a
  // route again only to retry it in place on a follow-up turn: that retry is
  // part of the visit already charged, and counts only as a native call.
  let visited = false;
  const reserve = (): (() => void) | undefined => {
    if (visited) {
      if (nativeCalls(requestBudget) >= MAX_NATIVE_CALLS_PER_REQUEST) throw new CompiledGroupError('compiled request native-call ceiling exceeded');
      const abandon = pickKey?.();
      countNativeCall(requestBudget);
      return abandon;
    }
    if (budgetExhausted(requestBudget)) throw new CompiledGroupError('compiled request native-attempt ceiling exceeded');
    if (groupBudget.used >= groupBudget.maximum) throw new CompiledGroupError('compiled Group native-attempt ceiling exceeded');
    const abandon = pickKey?.();
    chargeAttempt(requestBudget, groupBudget);
    visited = true;
    onEntry();
    return abandon;
  };
  const invoke = provider.invoke;
  const streamEvents = provider.streamEvents;
  const countTokens = provider.countInputTokens;
  const analyze = provider.analyzeRequest;
  const preservationPermit = (request: CanonicalResponseRequest) => {
    if (!dispatchesAdmittedCapability(request, admittedCapability)) throw unsupportedRequestError('native request preservation capability was replaced before provider dispatch');
    if (admittedCapability === undefined) return undefined;
    if (request.model !== upstreamModel) throw unsupportedRequestError('native request preservation model was changed before provider dispatch');
    return issueNativeRequestPreservationPermit(request, association);
  };
  const revalidate = (request: CanonicalResponseRequest): void => {
    const analysis = analyze?.call(provider, request, request.fidelity ?? 'best_effort');
    if (analysis?.fidelity === 'unsupported') throw markCandidateLocalRefusal(new FidelityError(analysis.issues, 'request'));
  };
  return Object.freeze({
    ...provider,
    // Counting generates nothing, so it takes no native attempt from either
    // budget, but a preserved native request still needs its permit.
    ...(countTokens === undefined ? {} : {
      countInputTokens: async (...args: Parameters<NonNullable<ProviderClient['countInputTokens']>>) => {
        const [request, context] = args;
        assertNamedPlan(request);
        revalidate(request);
        const permit = preservationPermit(request);
        if (permit === undefined) return countTokens.call(provider, ...args);
        try {
          return await countTokens.call(provider, request, { ...context, nativeRequestPreservationPermit: permit });
        } finally {
          revokeNativeRequestPreservationPermit(permit);
        }
      },
    }),
    ...(invoke === undefined ? {} : {
      invoke: async (...args: Parameters<NonNullable<ProviderClient['invoke']>>) => {
        const [request, context] = args;
        assertNamedPlan(request);
        revalidate(request);
        const prepared = prepareDocuments === undefined || admittedCapability !== undefined ? request : await prepareDocuments(request, context.signal);
        const abandonKey = reserve();
        try {
          const permit = preservationPermit(request);
          let result: ModelInvocationResult;
          try {
            result = await invoke.call(provider, prepared, permit === undefined ? context : {
              ...context, nativeRequestPreservationPermit: permit,
              ...(namedObservation === undefined ? {} : { captureRaw: (raw: unknown) => namedObservation.session.capture(namedObservation.binding, provider, raw, false, context.captureRaw) }),
            });
          } finally {
            if (permit !== undefined) revokeNativeRequestPreservationPermit(permit);
          }
          const output = searchReplay === undefined ? result : await searchReplay().result(result);
          namedObservation?.session.bindResult(namedObservation.binding, output);
          return output;
        } finally {
          abandonKey?.();
        }
      },
    }),
    ...(streamEvents === undefined ? {} : {
      streamEvents: async function* (...args: Parameters<NonNullable<ProviderClient['streamEvents']>>) {
        const [request, context] = args;
        assertNamedPlan(request);
        revalidate(request);
        const prepared = prepareDocuments === undefined || admittedCapability !== undefined ? request : await prepareDocuments(request, context.signal);
        const abandonKey = reserve();
        try {
          const permit = preservationPermit(request);
          try {
            const events = streamEvents.call(provider, prepared, permit === undefined ? context : {
              ...context, nativeRequestPreservationPermit: permit,
              ...(namedObservation === undefined ? {} : { captureRawEvent: (raw: unknown) => namedObservation.session.capture(namedObservation.binding, provider, raw, true, context.captureRawEvent) }),
            });
            const output = searchReplay === undefined ? events : searchReplay().stream(events);
            if (namedObservation === undefined) return yield* output;
            for await (const event of output) {
              namedObservation?.session.bindEvent(namedObservation.binding, event);
              yield event;
            }
          } finally {
            if (permit !== undefined) revokeNativeRequestPreservationPermit(permit);
          }
        } finally {
          abandonKey?.();
        }
      },
    }),
  });
}
