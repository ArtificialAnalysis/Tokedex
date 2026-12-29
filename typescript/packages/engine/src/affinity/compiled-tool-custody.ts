import { itemsWithoutCacheBreakpoints, itemsWithoutMessageNames } from '@tokedex/codecs/google';
import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import {
  CanonicalInputSchema,
  continuationKeyId,
  continuationLookup,
  FidelityError,
  type CanonicalResponseRequest,
  type ContinuationLeaseStore,
  type InputItem,
  type ModelInvocationResult,
  type ProviderContinuationLease,
} from '@tokedex/core/ir';
import {
  MAX_RESPONSE_CONTINUATION_RECORD_BYTES,
  ResponseContinuationBoundsError,
  ResponseContinuationCapacityError,
  ResponseContinuationConfigurationError,
  ResponseContinuationCorruptError,
  ResponseContinuationKeyError,
  ResponseContinuationStoreUnavailableError,
  hasPublicToolReplayHandles,
  parsePublicToolCallId,
  preparePublicToolReplayFromCanonical,
  publicToolTurnExceedsRecord,
  reservePublicToolReplay,
  restorePublicToolReplayFromCanonical,
  PublicToolReplayHistoryMismatchError,
  PublicToolTurnTooLargeError,
  type PublicToolReplayReservation,
  type PublicToolReplayRootAuthority,
  type PublicToolReplayStore,
  type RestoredPublicToolReplay,
} from '../continuation/index.js';
import { isClientToolCall } from '../continuation/public-tool-replay.js';
import {
  CompiledPublicModelGroup,
  compiledModelGroupCandidates,
  type CompiledPublicGroup,
} from '../groups/approved-groups.js';
import type { CompiledServingReceipt, CompiledDeploymentServingReceipt } from '../contracts/receipts.js';
import {
  CompiledFidelityRefusal,
  CompiledGroupError,
} from '../groups/compiled-group-errors.js';
import { TOOL_FAMILIES } from '../contracts/tool-families.js';

/**
 * The code-owned continuation tuple that can retain a Google signed tool
 * turn behind a standard Chat or Messages public projection.  This is a
 * protocol/contract admission, never a provider or model-name switch.
 */
const PUBLIC_TOOL_CUSTODY_OPERATION = Object.freeze({
  replayContractId: 'google.generate-content.replay.v1',
  responseContractId: 'google.generate-content.response.v1',
  continuationPolicyId: 'canonical-history',
  functionBehaviorId: 'behavior.google.generate-content.function-roundtrip.v1',
  signedContinuationBehaviorId: 'behavior.google.generate-content.opaque-signed-tool-continuation.v1',
});

const PUBLIC_TOOL_CUSTODY_DIALECTS = new Set([
  'openai.chat-completions',
  'anthropic.messages',
]);

export interface CompiledToolCustodyOptions {
  /** Exact sealed public Group already resolved by the compiled configuration. */
  readonly group: CompiledPublicGroup;
  /** The decoded public request before the normal compiled request preparation. */
  readonly request: CanonicalResponseRequest;
  /** Stable authenticated principal; gateways never pass anonymous or master ownership here. */
  readonly ownerKey: string;
  readonly publicToolStore: PublicToolReplayStore;
  readonly nativeContinuationStore: ContinuationLeaseStore;
  /** Engine-owned exact namespace from the resolved compiled Group. */
  readonly continuationNamespace: string;
  /** The ModelGroup the request addressed, when the Group serves as one of its candidates. */
  readonly modelGroup?: Pick<CompiledPublicModelGroup, 'modelGroupId' | 'publicModelId' | 'tenantId' | 'configurationRevision' | 'configurationContentDigest'>;
  readonly now: () => number;
  /** Must equal the Core continuation lease TTL used for this invocation. */
  readonly leaseTtlMs: number;
}

export interface CompiledToolCustodyFinalizeInput {
  /** Original native result, retained unchanged for observation and state. */
  readonly result: ModelInvocationResult;
  /** Receipt emitted only after the compiled Engine selected the serving target. */
  readonly servingReceipt: CompiledServingReceipt;
}

export interface CompiledToolCustodyFinalized {
  /** The complete native result; no provider state was stripped or changed. */
  readonly nativeResult: ModelInvocationResult;
  /** The current public assistant projection, already sliced after original public input. */
  readonly publicOutput: readonly InputItem[];
  /** Public opaque tool IDs and visible output, for the gateway's dialect projection. */
  /** Present only when this result opened a new public tool turn. */
  readonly publicTurn?: ReturnType<typeof preparePublicToolReplayFromCanonical>['record']['publicTurn'];
}

export interface CompiledToolCustodyTransaction {
  /** Restored native request, or the original request where no public handle was supplied. */
  readonly request: CanonicalResponseRequest;
  /** Decoded public input is retained separately for the next visible projection. */
  readonly originalPublicInput: readonly InputItem[];
  /** Every restored immutable record becomes ancestry of the next reserved turn. */
  readonly ancestry: readonly string[];
  /** A stored Engine-issued receipt pins continuation routing before credentials. */
  readonly requiredServingReceipt?: CompiledDeploymentServingReceipt;
  /** The immutable create-only reservation made before provider dispatch. */
  readonly reservation: PublicToolReplayReservation;
  finalize(input: CompiledToolCustodyFinalizeInput): Promise<CompiledToolCustodyFinalized>;
  /** Idempotently releases an uncommitted reservation on failure, cancellation, or no tool calls. */
  release(): Promise<void>;
}

const lossPointTransactions = new WeakSet<CompiledToolCustodyTransaction>();

/** True only for a transaction whose owned history the custody resolver found rewritten. */
export function compiledToolCustodyLossPoint(transaction: CompiledToolCustodyTransaction | undefined): boolean {
  return transaction !== undefined && lossPointTransactions.has(transaction);
}

/** True for a transaction that restored a recorded tool turn from signed history, so its call resumes engine-held state. */
export function compiledToolCustodyRestored(transaction: CompiledToolCustodyTransaction | undefined): boolean {
  return transaction?.requiredServingReceipt !== undefined;
}

function unsupported(message: string): CompiledGroupError {
  return new CompiledGroupError(message, { kind: 'UnsupportedRequest' });
}

function requestError(message: string): CompiledGroupError {
  return new CompiledGroupError(message, { kind: 'Request' });
}

function retainedStoreError(error: unknown): boolean {
  return error instanceof ResponseContinuationBoundsError
    || error instanceof ResponseContinuationCapacityError
    || error instanceof ResponseContinuationConfigurationError
    || error instanceof ResponseContinuationCorruptError
    || error instanceof ResponseContinuationKeyError
    || error instanceof ResponseContinuationStoreUnavailableError;
}

const REPLAYED_TOOL_SIGNATURE_FEATURE = 'operational.replayed-tool-signature';

/**
 * A strict request whose echo no longer matches custody's record (a client
 * that compacted its history, for one) would replay its handled calls without
 * the signatures custody holds. Where the Group reviews the provider's
 * placeholder for best effort, strict refuses here, naming each call and how
 * to get the request served.
 */
function unrestorableSignatureRefusal(
  group: CompiledPublicGroup,
  request: CanonicalResponseRequest,
  input: readonly InputItem[],
): CompiledFidelityRefusal | undefined {
  if (request.fidelity !== 'strict') return undefined;
  const reviewed = singleWireOperation(group.group).fidelityAdmission.degradationDecisions.some((decision) => (
    decision.when.semanticFeatureId === REPLAYED_TOOL_SIGNATURE_FEATURE
  )) === true;
  if (!reviewed) return undefined;
  const issues = input.flatMap((item, index) => (
    item.type === 'function_call' && parsePublicToolCallId(item.callId) !== undefined
      ? [{
        code: 'provider.fidelity.google.thought_signature_replay',
        path: `$.input[${index}].providerState`,
        feature: 'Google thought-signature replay',
        fidelity: 'unsupported' as const,
        reason: 'The conversation before this tool call changed since the router returned it, so custody cannot restore its signature.',
      }]
      : []
  ));
  return issues.length === 0 ? undefined : new CompiledFidelityRefusal(issues, 'replayed-tool-signature-requires-best-effort');
}

function asPreDispatchError(error: unknown): never {
  if (error instanceof CompiledGroupError || retainedStoreError(error)) throw error;
  if (error instanceof TypeError) throw requestError('public tool replay request is invalid');
  throw error;
}

function asPostResponseError(error: unknown): never {
  if (error instanceof CompiledGroupError || retainedStoreError(error) || error instanceof FidelityError) throw error;
  if (error instanceof TypeError) throw unsupported('public tool replay result is not representable on this client dialect');
  throw error;
}

export function compiledToolCustodyAuthority(
  group: CompiledPublicGroup,
  modelGroup?: CompiledToolCustodyOptions['modelGroup'],
): PublicToolReplayRootAuthority {
  const operation = singleWireOperation(group.group);
  // A router's member can belong to another configuration, such as a custom model's; its receipts carry the router's authority.
  const addressed = modelGroup ?? group;
  return Object.freeze({
    tenantId: addressed.tenantId,
    configurationRevision: addressed.configurationRevision,
    configurationContentDigest: addressed.configurationContentDigest,
    groupId: group.group.groupId,
    clientDialectId: group.group.clientDialectId,
    publicModelId: modelGroup?.publicModelId ?? group.group.publicModelId,
    semanticOperationId: operation.operationId,
    nativeOperationId: operation.nativeOperationId,
    continuationDomainId: operation.continuationDomainId,
    continuationPolicyId: group.group.continuationPolicyId,
    ...(modelGroup === undefined ? {} : { modelGroupId: modelGroup.modelGroupId }),
  });
}

/**
 * A sealed Group must opt into the exact public-tool custody contract. A Model
 * Group holds custody when any candidate can; the Engine opens it per candidate.
 */
export function supportsCompiledToolCustody(target: CompiledPublicGroup | CompiledPublicModelGroup): boolean {
  if (target instanceof CompiledPublicModelGroup) return compiledModelGroupCandidates(target).some(supportsCompiledToolCustody);
  const group = target;
  // Custody retains one replay contract, so a Group on several wires has none.
  if (group.group.operations.length !== 1) return false;
  const operation = singleWireOperation(group.group);
  if (!PUBLIC_TOOL_CUSTODY_DIALECTS.has(group.group.clientDialectId)) return false;
  if (group.group.clientDialectId === operation.providerDialectId) return false;
  if (
    operation.replayContractId !== PUBLIC_TOOL_CUSTODY_OPERATION.replayContractId
    || operation.responseContractId !== PUBLIC_TOOL_CUSTODY_OPERATION.responseContractId
    || group.group.continuationPolicyId !== PUBLIC_TOOL_CUSTODY_OPERATION.continuationPolicyId
  ) return false;
  const selected = new Set(operation.effectiveBehaviorBindings.map((binding) => binding.behaviorContractId));
  return selected.has(PUBLIC_TOOL_CUSTODY_OPERATION.functionBehaviorId)
    && selected.has(PUBLIC_TOOL_CUSTODY_OPERATION.signedContinuationBehaviorId);
}

/**
 * Custody can only retain a native turn that a public tool handle carries, and
 * an assistant turn without tool calls is never recorded.  A request that can
 * neither open nor continue such a turn therefore needs no reservation and no
 * buffered public stream.
 */
export function requiresCompiledToolCustody(request: CanonicalResponseRequest): boolean {
  if (request.tools !== undefined && request.tools !== null && request.tools.length > 0) return true;
  return hasPublicToolReplayHandles(request.input);
}

/** Only a request that offers the model a tool can produce a turn custody records. */
function opensToolTurn(request: CanonicalResponseRequest): boolean {
  return request.tools !== undefined && request.tools !== null && request.tools.length > 0 && request.toolChoice !== 'none';
}

function assertOptions(options: CompiledToolCustodyOptions): readonly InputItem[] {
  if (!supportsCompiledToolCustody(options.group)) {
    throw unsupported('public tool replay custody is outside the admitted continuation contract');
  }
  if (options.ownerKey.length === 0) throw requestError('public tool replay custody requires an authenticated owner');
  if (options.continuationNamespace.length === 0) throw new TypeError('Compiled tool custody continuation namespace is invalid.');
  if (!Number.isSafeInteger(options.leaseTtlMs) || options.leaseTtlMs <= 0) {
    throw new TypeError('Compiled tool custody lease TTL is invalid.');
  }
  const input = CanonicalInputSchema.parse(options.request.input);
  if (!Array.isArray(input)) throw unsupported('public tool replay custody requires ordered public input history');
  return Object.freeze(input);
}

function nativeCallIds(records: readonly RestoredPublicToolReplay['records'][number][]): readonly string[] {
  return Object.freeze(records.flatMap((record) => record.publicTurn.toolCalls.map((call) => call.nativeCallId)));
}

const refusedPublicToolCallTypes = new Set(TOOL_FAMILIES.filter((family) => family.pairsClientCalls && family.id !== 'function')
  .flatMap((family) => family.callItemTypes));

function outputCallIds(result: ModelInvocationResult, clientDialectId: string): readonly string[] {
  if (result.responses.length !== 1) throw unsupported('public tool replay custody requires one canonical response');
  const response = result.responses[0];
  if (response === undefined) throw unsupported('public tool replay custody requires one canonical response');
  const ids: string[] = [];
  for (const item of response.output) {
    // Of the two dialects, only Chat Completions can carry a custom tool's call.
    if (item.type === 'function_call' || (item.type === 'custom_tool_call' && clientDialectId === 'openai.chat-completions')) ids.push(item.callId);
    else if (refusedPublicToolCallTypes.has(
      item.type === 'opaque' && item.dialect === 'openai.responses' ? item.nativeType : item.type,
    )) throw unsupported('public tool replay custody cannot project a non-function tool call');
  }
  return Object.freeze(ids);
}

function lookupLeases(
  store: ContinuationLeaseStore,
  ownerKey: string,
  namespace: string,
  callIds: readonly string[],
): Promise<readonly ProviderContinuationLease[]> {
  return store.resolve(continuationLookup(ownerKey, namespace, callIds.map((callId, index) => ({
    key: { type: 'tool_call' as const, callId },
    path: `$.input[tool-custody:${index}]`,
  }))));
}

function minimumLeaseExpiry(
  leases: readonly ProviderContinuationLease[],
  callIds: readonly string[],
): number {
  let expiry = Number.POSITIVE_INFINITY;
  for (const callId of callIds) {
    const lease = leases.find((candidate) => candidate.keys.some((key) => (
      key.type === 'tool_call' && continuationKeyId(key) === continuationKeyId({ type: 'tool_call', callId })
    )));
    if (lease === undefined) throw new CompiledGroupError('public tool replay native continuation lease is missing', { kind: 'UnsupportedRequest', publicReason: 'continuation-state-unavailable' });
    expiry = Math.min(expiry, lease.expiresAt);
  }
  return expiry;
}

function ancestry(records: readonly RestoredPublicToolReplay['records'][number][]): readonly string[] {
  const ids: string[] = [];
  for (const record of records) {
    for (const id of [...record.ancestry, record.recordId]) {
      if (!ids.includes(id)) ids.push(id);
    }
  }
  return Object.freeze(ids);
}

function fullNativeHistory(request: CanonicalResponseRequest, result: ModelInvocationResult): readonly InputItem[] {
  const input = CanonicalInputSchema.parse(request.input);
  if (!Array.isArray(input)) throw unsupported('public tool replay custody requires ordered native history');
  if (result.responses.length !== 1 || result.responses[0] === undefined) {
    throw unsupported('public tool replay custody requires one canonical response');
  }
  const response = result.responses[0];
  return Object.freeze(CanonicalInputSchema.parse([...comparable(input), ...response.output]) as readonly InputItem[]);
}

/**
 * The caller's history without what it can change between turns and Gemini is
 * never sent: a caching client moves its marks, and one that names its
 * participants adds a name to the turn it was answered with.
 */
function comparable(input: readonly InputItem[]): readonly InputItem[] {
  return itemsWithoutMessageNames(itemsWithoutCacheBreakpoints(input));
}

/**
 * Restored history with one of the caller's cache marks and one of its message
 * names back on it. Where they sit decides nothing: they are there for the
 * encoder to report, or under strict to refuse.
 */
function withUnsentFields(restored: readonly InputItem[], asked: readonly InputItem[]): readonly InputItem[] {
  const last = restored.findLastIndex((item) => isClientToolCall(item));
  const call = restored[last];
  if (call === undefined || !isClientToolCall(call)) return restored;
  const name = asked.flatMap((item) => item.type === 'message' && item.name !== undefined ? [item.name] : [])[0];
  const named: readonly InputItem[] = name === undefined ? [] : [{ type: 'message', role: 'assistant', assistantMessageId: call.assistantMessageId, name, content: [] }];
  const marked: InputItem = itemsWithoutCacheBreakpoints(asked) === asked ? call : { ...call, promptCacheBreakpoint: { type: 'prompt_cache_breakpoint' } };
  // Where Chat ingress puts the name of a turn that is only calls: before the first of them.
  const first = restored.findIndex((item) => isClientToolCall(item) && item.assistantMessageId === call.assistantMessageId);
  return [...restored.slice(0, first), ...named, ...restored.slice(first, last), marked, ...restored.slice(last + 1)];
}

function assistantMessageId(result: ModelInvocationResult): string {
  const response = result.responses[0];
  if (response === undefined) throw unsupported('public tool replay custody requires one canonical response');
  const calls = response.output.filter((item) => isClientToolCall(item));
  const first = calls[0];
  if (first === undefined || calls.some((item) => item.assistantMessageId !== first.assistantMessageId)) {
    throw unsupported('public tool replay custody requires one assistant tool turn');
  }
  return first.assistantMessageId;
}

function servingAuthority(authority: PublicToolReplayRootAuthority, receipt: CompiledServingReceipt) {
  if (receipt.kind === 'provider-managed') throw unsupported('provider-managed receipt cannot authorize public tool replay');
  return Object.freeze({
    ...authority,
    servingGroupId: receipt.serving.groupId,
    deploymentId: receipt.serving.deploymentId,
  });
}

function receiptMatchesRoot(receipt: CompiledServingReceipt, authority: PublicToolReplayRootAuthority): boolean {
  return receipt.kind !== 'provider-managed' && receipt.authority.tenantId === authority.tenantId
    && receipt.authority.configurationRevision === authority.configurationRevision
    && receipt.authority.configurationContentDigest === authority.configurationContentDigest
    && receipt.root.groupId === authority.groupId
    && receipt.root.clientDialectId === authority.clientDialectId
    && receipt.root.publicModelId === authority.publicModelId
    && receipt.serving.modelGroupId === authority.modelGroupId;
}

/**
 * Begins custody before provider dispatch.  It restores existing public handles
 * before credentials, then reserves a fresh immutable slot even for a restored
 * request so every later tool turn receives a distinct public handle.
 */
export async function beginCompiledToolCustody(
  options: CompiledToolCustodyOptions,
): Promise<CompiledToolCustodyTransaction> {
  let askedPublicInput: readonly InputItem[];
  let originalPublicInput: readonly InputItem[];
  try {
    askedPublicInput = assertOptions(options);
    originalPublicInput = Object.freeze(comparable(askedPublicInput));
  } catch (error) {
    return asPreDispatchError(error);
  }
  const authority = compiledToolCustodyAuthority(options.group, options.modelGroup);
  const scope = Object.freeze({ ownerKey: options.ownerKey, authority, now: options.now });
  let restored: RestoredPublicToolReplay | undefined;
  let lossPoint = false;
  try {
    restored = await restorePublicToolReplayFromCanonical(scope, { input: originalPublicInput }, options.publicToolStore);
  } catch (error) {
    // A history that differs from the recorded projection never receives the
    // recorded native turn. Strict refuses by name where the Group reviews the
    // placeholder; otherwise the request goes on as the caller sent it, and
    // best effort sends the provider's documented placeholder.
    if (!(error instanceof PublicToolReplayHistoryMismatchError)) return asPreDispatchError(error);
    const refusal = unrestorableSignatureRefusal(options.group, options.request, originalPublicInput);
    if (refusal !== undefined) throw refusal;
    restored = undefined;
    lossPoint = true;
  }
  // The record keeps the native history so far and the public one beside it,
  // so a turn that cannot fit them is refused before anything is dispatched;
  // output can still overflow it at commit.
  try {
    if (opensToolTurn(options.request) && publicToolTurnExceedsRecord(restored?.input ?? originalPublicInput, originalPublicInput)) {
      throw new PublicToolTurnTooLargeError();
    }
  } catch (error) {
    return asPreDispatchError(error);
  }
  const retainedCallIds = restored === undefined ? [] : nativeCallIds(restored.records);
  const retainedLeases = retainedCallIds.length === 0
    ? []
    : await lookupLeases(options.nativeContinuationStore, options.ownerKey, options.continuationNamespace, retainedCallIds);
  const retainedExpiry = retainedCallIds.length === 0
    ? Number.POSITIVE_INFINITY
    : minimumLeaseExpiry(retainedLeases, retainedCallIds);
  const now = options.now();
  const expiresAt = Math.min(now + options.leaseTtlMs, retainedExpiry);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) {
    throw new CompiledGroupError('public tool replay native continuation lease is expired', { kind: 'NotFound' });
  }
  const reservation = await reservePublicToolReplay({ ...scope, expiresAt }, MAX_RESPONSE_CONTINUATION_RECORD_BYTES, options.publicToolStore);
  const restoredRequest = restored === undefined ? options.request
    : Object.freeze({ ...options.request, input: withUnsentFields(restored.input, askedPublicInput) });
  const restoredAncestry = restored === undefined ? [] : ancestry(restored.records);
  let settled = false;
  const release = async (): Promise<void> => {
    if (settled) return;
    settled = true;
    await reservation.release();
  };
  const transaction = Object.freeze({
    request: restoredRequest,
    originalPublicInput,
    ancestry: restoredAncestry,
    ...(restored === undefined ? {} : { requiredServingReceipt: restored.servingReceipt }),
    reservation,
    release,
    async finalize(input: CompiledToolCustodyFinalizeInput): Promise<CompiledToolCustodyFinalized> {
      const calls = outputCallIds(input.result, authority.clientDialectId);
      if (calls.length === 0) {
        await release();
        return Object.freeze({ nativeResult: input.result, publicOutput: Object.freeze([]) });
      }
      if (input.servingReceipt.kind === 'provider-managed' || !receiptMatchesRoot(input.servingReceipt, authority)) {
        await release();
        throw new CompiledGroupError('public tool replay serving receipt is outside the addressed authority', { kind: 'NotFound' });
      }
      try {
        const allCallIds = Object.freeze([...retainedCallIds, ...calls]);
        const leases = await lookupLeases(options.nativeContinuationStore, options.ownerKey, options.continuationNamespace, allCallIds);
        const leaseExpiry = minimumLeaseExpiry(leases, allCallIds);
        if (reservation.scope.expiresAt > leaseExpiry) {
          throw new CompiledGroupError('public tool replay reservation exceeds native continuation lease', { kind: 'NotFound' });
        }
        const prepared = preparePublicToolReplayFromCanonical({
          reservation,
          publicInput: originalPublicInput,
          nativeTurn: {
            history: fullNativeHistory(restoredRequest, input.result),
            assistantMessageId: assistantMessageId(input.result),
            authority: servingAuthority(authority, input.servingReceipt),
            servingReceipt: input.servingReceipt,
            nativeLeaseExpiresAt: leaseExpiry,
            ancestry: restoredAncestry,
            ...(options.request.tools === undefined ? {} : { tools: options.request.tools }),
          },
        });
        await reservation.commit(prepared.record);
        settled = true;
        const publicOutput = Object.freeze(prepared.record.publicTurn.visibleHistory.slice(originalPublicInput.length));
        return Object.freeze({ nativeResult: input.result, publicOutput, publicTurn: prepared.record.publicTurn });
      } catch (error) {
        await release();
        return asPostResponseError(error);
      }
    },
  });
  if (lossPoint) lossPointTransactions.add(transaction);
  return transaction;
}
