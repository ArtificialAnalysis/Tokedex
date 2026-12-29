import { type ContinuationLookupReference, continuationLookup, continuationLookupReferences, continuationHistoryReferences } from '../ir/continuation.js';
import type { ProviderContinuationTarget, ContinuationToolCallReplay } from '../ir/continuation-types.js';
import type { FidelityIssue } from '../ir/fidelity-types.js';
import type { CanonicalResponseRequest } from '../ir/request.js';
import type { FunctionCallItem, InputItem } from '../ir/items.js';
import type { ResponseContinuationOptions } from './options.js';
import { continuationKeyId } from '../internal/continuation-key.js';
import type { TokedexRouter } from '../router.js';
import { FidelityError } from '../ir/errors.js';
import { sameLeaseTarget } from './route-target.js';
import { declaredToolArgumentDefaults, sameToolArguments, withoutEchoedArgumentDefaults } from '../ir/serialize.js';
import { assertCanonicalResponseRequest } from '../ir/validate.js';

/** What the store says about the earlier turns a request refers to. */
export interface ContinuationResolution {
  /** Set when the request returns tool calls that no lease covers. */
  readonly unleasedToolCalls?: true;
  /** The earlier turns and calls the request names, with where it names them. */
  readonly references: readonly ContinuationLookupReference[];
  /** The query the leases were looked up with: the owner, the public model group and the keys. */
  readonly lookup?: ReturnType<typeof continuationLookup>;
  /** The provider target the leases pin this request to. */
  readonly target?: ProviderContinuationTarget;
  /** Signed tool calls the request must return, from the leases. */
  readonly replayItems?: readonly ContinuationToolCallReplay[];
  /** Signed tool calls from older turns, restored where the request still matches them. */
  readonly historicalReplayItems?: readonly ContinuationToolCallReplay[];
}

/** The fidelity issue for a continuation that cannot be honoured. */
export function continuationIssue(
  code:
    | "router.continuation.affinity_missing"
    | "router.continuation.affinity_conflict"
    | "router.continuation.affinity_unavailable",
  path: string,
  reason: string,
  relatedPaths?: readonly string[],
  providerProfileId?: string,
): FidelityIssue {
  return {
    code,
    path,
    ...(relatedPaths !== undefined && relatedPaths.length > 0
      ? { relatedPaths }
      : {}),
    feature: "provider continuation affinity",
    fidelity: "unsupported",
    reason,
    ...(providerProfileId !== undefined ? { providerProfileId } : {}),
  };
}

function sameContinuationReplay(
  left: ContinuationToolCallReplay,
  right: ContinuationToolCallReplay,
): boolean {
  return (
    left.callId === right.callId &&
    left.name === right.name &&
    left.arguments === right.arguments &&
    left.providerState[0].signature === right.providerState[0].signature &&
    left.providerState[0].encoding === right.providerState[0].encoding
  );
}

/** The continuation references in a request, with any the caller supplied. */
export function mergedContinuationReferences(
  request: CanonicalResponseRequest,
  context: ResponseContinuationOptions | undefined,
): readonly ContinuationLookupReference[] {
  const references = [
    ...continuationLookupReferences(request),
    ...(context?.lookupReferences ?? []),
  ];
  const seen = new Set<string>();
  return references.filter((reference) => {
    const id = continuationKeyId(reference.key);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/**
 * Older tool calls carry no wire state back, and an expired ledger record is
 * not a broken continuation, so this restore never fails the request.
 */
async function resolveHistoricalReplay(
  request: CanonicalResponseRequest,
  context: ResponseContinuationOptions | undefined,
  resolved: readonly ContinuationLookupReference[],
): Promise<Pick<ContinuationResolution, "historicalReplayItems">> {
  if (context === undefined) return {};
  const seen = new Set(resolved.map((reference) => continuationKeyId(reference.key)));
  const references = continuationHistoryReferences(request).filter(
    (reference) => !seen.has(continuationKeyId(reference.key)),
  );
  if (references.length === 0) return {};
  const leases = await context.store.resolve(
    continuationLookup(context.ownerKey, context.publicModelGroup, references),
  );
  const wanted = new Set(references.map((reference) => continuationKeyId(reference.key)));
  const replayItems = leases
    .flatMap((lease) => lease.replayItems ?? [])
    .filter((replay) => wanted.has(continuationKeyId({ type: "tool_call", callId: replay.callId })));
  return replayItems.length === 0 ? {} : { historicalReplayItems: replayItems };
}

/** Looks up the leases a request continues and the single target they agree on. */
export async function resolveContinuation(
  router: TokedexRouter,
  request: CanonicalResponseRequest,
  context: ResponseContinuationOptions | undefined,
): Promise<ContinuationResolution> {
  const references = mergedContinuationReferences(request, context);
  if (references.length === 0) return { references, ...await resolveHistoricalReplay(request, context, references) };
  if (context === undefined) {
    if (router.routes.length === 1) return { references };
    throw new FidelityError([
      continuationIssue(
        "router.continuation.affinity_missing",
        references[0]?.path ?? "$.input",
        "a heterogeneous route group requires an owner-scoped continuation lease",
      ),
    ], "request");
  }
  const lookup = continuationLookup(
    context.ownerKey,
    context.publicModelGroup,
    references,
  );
  const leases = await context.store.resolve(lookup);
  if (context.unleasedToolCalls === 'unpinned' && leases.length === 0) {
    const unsupported = references.find((reference) => reference.key.type !== 'tool_call');
    if (unsupported !== undefined) throw new FidelityError([
      continuationIssue('router.continuation.affinity_missing', unsupported.path, 'No continuation lease resolves this item.'),
    ], 'request');
    return { references, lookup, unleasedToolCalls: true };
  }
  const missing = references.find(
    (reference) =>
      !(context.toolCallLossPoint === true && leases.length > 0 && reference.key.type === "tool_call") &&
      !leases.some((lease) =>
        lease.keys.some(
          (key) => continuationKeyId(key) === continuationKeyId(reference.key),
        ),
      ),
  );
  if (missing !== undefined) {
    if (context.unleasedToolCalls === undefined && router.routes.length === 1 && leases.length === 0)
      return { references, lookup, ...await resolveHistoricalReplay(request, context, references) };
    throw new FidelityError([
      continuationIssue(
        "router.continuation.affinity_missing",
        missing.path,
        "no unexpired continuation lease exists for this owner and public model group",
      ),
    ], "request");
  }
  const historical = await resolveHistoricalReplay(request, context, references);
  const target = leases[0]?.target;
  if (target === undefined) return { references, lookup, ...historical };
  const conflict = leases.find(
    (lease) => !sameLeaseTarget(lease.target, target),
  );
  if (conflict !== undefined) {
    const conflictPaths = references
      .filter((reference) =>
        conflict.keys.some(
          (key) => continuationKeyId(key) === continuationKeyId(reference.key),
        ),
      )
      .map((reference) => reference.path);
    throw new FidelityError([
      continuationIssue(
        "router.continuation.affinity_conflict",
        conflictPaths[0] ?? references[0]?.path ?? "$.input",
        "returned continuation keys resolve to different provider targets",
        references.map((reference) => reference.path),
      ),
    ], "request");
  }
  const replayItems = new Map<string, ContinuationToolCallReplay>();
  for (const lease of leases) {
    for (const replay of lease.replayItems ?? []) {
      const existing = replayItems.get(replay.callId);
      if (existing !== undefined && !sameContinuationReplay(existing, replay)) {
        throw new FidelityError([
          continuationIssue(
            "router.continuation.affinity_conflict",
            references.find(
              (reference) =>
                reference.key.type === "tool_call" &&
                reference.key.callId === replay.callId,
            )?.path ?? "$.input",
            "returned continuation leases contain conflicting provider replay state",
          ),
        ], "request");
      }
      replayItems.set(replay.callId, replay);
    }
  }
  return {
    references,
    lookup,
    target,
    ...historical,
    ...(replayItems.size === 0
      ? {}
      : { replayItems: [...replayItems.values()] }),
  };
}

/**
 * Whether the client sent back the call the provider signed. A client that
 * writes a call from its own tool schema fills in that schema's defaults,
 * which changes nothing about the call: the signed arguments are what goes back.
 */
function echoesSignedCall(
  item: FunctionCallItem,
  replay: ContinuationToolCallReplay,
  tools: CanonicalResponseRequest["tools"],
): boolean {
  if (item.name !== replay.name) return false;
  if (sameToolArguments(item.arguments, replay.arguments)) return true;
  const tool = tools?.find((entry) => entry.type === "function" && entry.name === item.name);
  const defaults = tool?.type === "function" ? declaredToolArgumentDefaults(tool.parameters) : undefined;
  return sameToolArguments(withoutEchoedArgumentDefaults(item.arguments, replay.arguments, defaults), replay.arguments);
}

/** The request with its tool calls' signed provider state put back from the leases. */
export function materializeContinuationReplay(
  request: CanonicalResponseRequest,
  resolution: ContinuationResolution,
): CanonicalResponseRequest {
  if (!Array.isArray(request.input)) return request;
  const historicalByCallId = new Map(
    (resolution.historicalReplayItems ?? []).map((item) => [item.callId, item]),
  );
  if (resolution.replayItems === undefined) {
    return historicalByCallId.size === 0
      ? request
      : restoredHistoricalReplay(request, historicalByCallId);
  }
  const replayByCallId = new Map(
    resolution.replayItems.map((item) => [item.callId, item]),
  );
  const seen = new Set<string>();
  const input = request.input.map((item, index) => {
    if (item.type !== "function_call") return item;
    const replay = replayByCallId.get(item.callId);
    if (replay === undefined) return historicalItem(item, historicalByCallId, request.tools);
    seen.add(item.callId);
    if (!echoesSignedCall(item, replay, request.tools)) {
      throw new FidelityError([
        continuationIssue(
          "router.continuation.affinity_conflict",
          `$.input[${index}]`,
          "the replayed tool call does not match the provider-signed continuation state",
        ),
      ], "request");
    }
    if (item.providerState !== undefined) {
      const state = item.providerState[0];
      const expected = replay.providerState[0];
      if (
        state.type !== expected.type ||
        state.signature !== expected.signature ||
        state.encoding !== expected.encoding
      ) {
        throw new FidelityError([
          continuationIssue(
            "router.continuation.affinity_conflict",
            `$.input[${index}].providerState`,
            "the client-supplied provider replay state conflicts with the continuation lease",
          ),
        ], "request");
      }
      return { ...item, arguments: replay.arguments };
    }
    return { ...item, arguments: replay.arguments, providerState: replay.providerState };
  });
  const missing = resolution.replayItems.find((item) => !seen.has(item.callId));
  if (missing !== undefined) {
    throw new FidelityError([
      continuationIssue(
        "router.continuation.affinity_missing",
        resolution.references.find(
          (reference) =>
            reference.key.type === "tool_call" &&
            reference.key.callId === missing.callId,
        )?.path ?? "$.input",
        "the client omitted the provider-signed tool call required by this continuation",
      ),
    ], "request");
  }
  const materialized = { ...request, input };
  assertCanonicalResponseRequest(materialized);
  return materialized;
}

/**
 * A historical call the ledger no longer holds keeps its signature-less shape;
 * the target's own dialect decides whether that is fatal or degradable.
 */
function historicalItem(
  item: InputItem,
  replayItems: ReadonlyMap<string, ContinuationToolCallReplay>,
  tools: CanonicalResponseRequest["tools"],
): InputItem {
  if (item.type !== "function_call" || item.providerState !== undefined)
    return item;
  const replay = replayItems.get(item.callId);
  if (replay === undefined || !echoesSignedCall(item, replay, tools))
    return item;
  return { ...item, arguments: replay.arguments, providerState: replay.providerState };
}

function restoredHistoricalReplay(
  request: CanonicalResponseRequest,
  replayItems: ReadonlyMap<string, ContinuationToolCallReplay>,
): CanonicalResponseRequest {
  if (!Array.isArray(request.input)) return request;
  const original = request.input;
  const input = original.map((item) => historicalItem(item, replayItems, request.tools));
  if (input.every((item, index) => item === original[index])) return request;
  const materialized = { ...request, input };
  assertCanonicalResponseRequest(materialized);
  return materialized;
}
