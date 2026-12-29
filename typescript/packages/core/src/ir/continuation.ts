import type { CanonicalResponse, ModelInvocationResult } from './response.js';
import type { CanonicalResponseRequest } from './request.js';
import type {
  ContinuationLeaseLookup,
  ContinuationLookupKey,
  ContinuationReason,
  ContinuationToolCallReplay,
  ProviderContinuationLease,
  ContinuationLeaseStore,
} from './continuation-types.js';
import type { InputItem, OutputItem } from './items.js';
import { continuationKeyId } from '../internal/continuation-key.js';
import { ProviderReplayStateSchema } from './schemas.js';
import { assertContinuationNativeWitnessLease, cloneProviderContinuationLease, pruneContinuationNativeWitness } from './native-witness.js';

/** A continuation key found in a request, with the path of the input item that carries it. */
export interface ContinuationLookupReference {
  /** Key that identifies the pending tool call or provider handle being continued. */
  readonly key: ContinuationLookupKey;
  /** JSON path of the request input item the key was read from, such as `$.input[2]`. */
  readonly path: string;
}

/** What a response leaves open for a later request to continue from. */
export interface OpenContinuation {
  /** Why the turn can be continued: client tool calls, a provider pause, or a provider handle. */
  readonly reason: ContinuationReason;
  /** Lookup keys a follow-up request can present to resume this turn. */
  readonly keys: readonly ContinuationLookupKey[];
  /** Function calls to replay with their provider state; absent when no call carries any. */
  readonly replayItems?: readonly ContinuationToolCallReplay[];
}

function ownedKey(ownerKey: string, publicModelGroup: string, key: ContinuationLookupKey): string {
  return `${ownerKey}\u0000${publicModelGroup}\u0000${continuationKeyId(key)}`;
}

function assertNonEmpty(name: string, value: string): void {
  if (value.trim().length === 0) throw new TypeError(`${name} must be non-empty`);
}

function assertOnlyKeys(name: string, value: object, allowed: readonly string[]): void {
  const allowedKeys = new Set(allowed);
  const unexpected = Object.keys(value).find((key) => !allowedKeys.has(key));
  if (unexpected !== undefined) throw new TypeError(`${name} contains forbidden field "${unexpected}"`);
}

function assertLookupKey(key: ContinuationLookupKey): void {
  if (key.type === 'tool_call') {
    assertOnlyKeys('Continuation lookup key', key, ['type', 'callId']);
    assertNonEmpty('Continuation tool call ID', key.callId);
  }
  else {
    assertOnlyKeys('Continuation lookup key', key, ['type', 'provider', 'handle']);
    assertNonEmpty('Continuation provider', key.provider);
    assertNonEmpty('Continuation provider handle', key.handle);
  }
}

/** Validate an optional opaque credential pin read from continuation storage. */
export function assertCredentialAffinity(value: unknown): asserts value is string | undefined {
  if (value !== undefined && (typeof value !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(value))) {
    throw new TypeError('Continuation credential affinity is malformed.');
  }
}

function assertLease(lease: ProviderContinuationLease): void {
  assertOnlyKeys('Continuation lease', lease, [
    'schemaVersion', 'leaseId', 'ownerKey', 'publicModelGroup', 'routerAuthority', 'target', 'credentialAffinity', 'reason', 'keys', 'replayItems', 'nativeWitness', 'createdAt', 'expiresAt',
  ]);
  assertOnlyKeys('Continuation target', lease.target, [
    'originDeploymentId', 'providerProfileId', 'provider', 'continuationDomain', 'model',
  ]);
  if (lease.schemaVersion !== 1) throw new TypeError('Continuation lease schemaVersion must be 1');
  assertNonEmpty('Continuation lease ID', lease.leaseId);
  assertNonEmpty('Continuation owner key', lease.ownerKey);
  assertNonEmpty('Continuation public model group', lease.publicModelGroup);
  if (lease.routerAuthority !== undefined) assertNonEmpty('Continuation router authority', lease.routerAuthority);
  assertCredentialAffinity(lease.credentialAffinity);
  assertNonEmpty('Continuation origin deployment ID', lease.target.originDeploymentId);
  assertNonEmpty('Continuation provider profile ID', lease.target.providerProfileId);
  assertNonEmpty('Continuation provider', lease.target.provider);
  assertNonEmpty('Continuation domain', lease.target.continuationDomain);
  assertNonEmpty('Continuation model', lease.target.model);
  if (lease.keys.length === 0) throw new TypeError('Continuation lease must contain at least one lookup key');
  for (const key of lease.keys) assertLookupKey(key);
  const toolCallIds = new Set(lease.keys.flatMap((key) => key.type === 'tool_call' ? [key.callId] : []));
  const replayCallIds = new Set<string>();
  for (const replay of lease.replayItems ?? []) {
    assertOnlyKeys('Continuation replay item', replay, ['type', 'callId', 'name', 'arguments', 'providerState']);
    if (replay.type !== 'function_call') throw new TypeError('Continuation replay item type is invalid');
    assertNonEmpty('Continuation replay call ID', replay.callId);
    assertNonEmpty('Continuation replay call name', replay.name);
    if (typeof replay.arguments !== 'string') throw new TypeError('Continuation replay arguments must be a string');
    if (!toolCallIds.has(replay.callId)) throw new TypeError('Continuation replay item has no matching lookup key');
    if (replayCallIds.has(replay.callId)) throw new TypeError('Continuation replay call IDs must be unique');
    replayCallIds.add(replay.callId);
    if (!Array.isArray(replay.providerState) || replay.providerState.length !== 1) {
      throw new TypeError('Continuation replay provider state must contain exactly one item');
    }
    const state = ProviderReplayStateSchema.parse(replay.providerState[0]);
    if (state.type !== 'google.thought_signature') {
      throw new TypeError('Continuation tool-call replay state must be a Google thought signature');
    }
  }
  if (!Number.isFinite(lease.createdAt) || !Number.isFinite(lease.expiresAt) || lease.expiresAt <= lease.createdAt) {
    throw new TypeError('Continuation lease expiry must be finite and later than creation');
  }
  assertContinuationNativeWitnessLease(lease);
}

/** Process-local lease storage for SDK use. Distributed gateways supply shared storage. */
export function createInMemoryContinuationLeaseStore(
  options: { readonly now?: () => number } = {},
): ContinuationLeaseStore {
  const now = options.now ?? Date.now;
  const leases = new Map<string, ProviderContinuationLease>();
  const keyIndex = new Map<string, string>();

  const removeLease = (leaseId: string): void => {
    const lease = leases.get(leaseId);
    if (lease === undefined) return;
    leases.delete(leaseId);
    for (const key of lease.keys) {
      const indexed = ownedKey(lease.ownerKey, lease.publicModelGroup, key);
      if (keyIndex.get(indexed) === leaseId) keyIndex.delete(indexed);
    }
  };

  return {
    async put(lease) {
      assertLease(lease);
      removeLease(lease.leaseId);
      const copy = cloneProviderContinuationLease(lease);
      leases.set(copy.leaseId, copy);
      for (const key of copy.keys) {
        const indexed = ownedKey(copy.ownerKey, copy.publicModelGroup, key);
        const replaced = keyIndex.get(indexed);
        if (replaced !== undefined && replaced !== copy.leaseId) removeLease(replaced);
        keyIndex.set(indexed, copy.leaseId);
      }
    },

    async resolve(lookup) {
      assertNonEmpty('Continuation owner key', lookup.ownerKey);
      assertNonEmpty('Continuation public model group', lookup.publicModelGroup);
      const found = new Map<string, ProviderContinuationLease>();
      for (const key of lookup.keys) {
        assertLookupKey(key);
        const leaseId = keyIndex.get(ownedKey(lookup.ownerKey, lookup.publicModelGroup, key));
        if (leaseId === undefined) continue;
        const lease = leases.get(leaseId);
        if (lease === undefined) continue;
        if (lease.expiresAt <= now()) {
          removeLease(leaseId);
          continue;
        }
        found.set(leaseId, lease);
      }
      return [...found.values()].map(cloneProviderContinuationLease);
    },

    async consume(lookup) {
      const consumed = new Map<string, Set<string>>();
      for (const key of lookup.keys) {
        const indexed = ownedKey(lookup.ownerKey, lookup.publicModelGroup, key);
        const leaseId = keyIndex.get(indexed);
        if (leaseId === undefined) continue;
        keyIndex.delete(indexed);
        const keys = consumed.get(leaseId) ?? new Set<string>();
        keys.add(continuationKeyId(key));
        consumed.set(leaseId, keys);
      }
      for (const [leaseId, removed] of consumed) {
        const lease = leases.get(leaseId);
        if (lease === undefined) continue;
        const keys = lease.keys.filter((key) => !removed.has(continuationKeyId(key)));
        if (keys.length === 0) removeLease(leaseId);
        else {
          const remainingCallIds = new Set(keys.flatMap((key) => key.type === 'tool_call' ? [key.callId] : []));
          const replayItems = lease.replayItems?.filter((item) => remainingCallIds.has(item.callId));
          leases.set(leaseId, pruneContinuationNativeWitness({ ...lease, keys, ...(replayItems === undefined ? {} : { replayItems }) }));
        }
      }
    },
  };
}

const RESULT_TYPES = new Set([
  'function_call_output',
  'custom_tool_call_output',
  'computer_call_output',
  'local_shell_call_output',
  'shell_call_output',
  'apply_patch_call_output',
  'tool_search_output',
  'program_output',
]);

const CALL_TYPES = new Set([
  'function_call',
  'custom_tool_call',
  'computer_call',
  'local_shell_call',
  'shell_call',
  'apply_patch_call',
  'tool_search_call',
  'program',
]);

function callId(value: InputItem | OutputItem): string | undefined {
  if (!('callId' in value) || typeof value.callId !== 'string' || value.callId.length === 0) return undefined;
  return value.callId;
}

function isAssistantBoundary(item: InputItem): boolean {
  return 'assistantMessageId' in item;
}

/** Locate only the trailing tool results that continue the most recent model turn. */
export function continuationLookupReferences(
  request: CanonicalResponseRequest,
): readonly ContinuationLookupReference[] {
  if (!Array.isArray(request.input)) return [];
  const references: ContinuationLookupReference[] = [];
  for (let index = request.input.length - 1; index >= 0; index -= 1) {
    const item = request.input[index];
    if (item === undefined) continue;
    if (isAssistantBoundary(item)) break;
    if (!RESULT_TYPES.has(item.type)) continue;
    const id = callId(item);
    if (id !== undefined) references.push({ key: { type: 'tool_call', callId: id }, path: `$.input[${index}]` });
  }
  return references.reverse();
}

/**
 * Every replayed tool call still in the history, trailing or not. The signed
 * state of an older call survives only in the ledger, because no public wire
 * carries it back once a later assistant turn has closed the tool block.
 */
export function continuationHistoryReferences(
  request: CanonicalResponseRequest,
): readonly ContinuationLookupReference[] {
  if (!Array.isArray(request.input)) return [];
  const references: ContinuationLookupReference[] = [];
  request.input.forEach((item, index) => {
    if (item.type !== 'function_call' || item.providerState !== undefined) return;
    const id = callId(item);
    if (id !== undefined) references.push({ key: { type: 'tool_call', callId: id }, path: `$.input[${index}]` });
  });
  return references;
}

function outputCallKeys(response: CanonicalResponse): ContinuationLookupKey[] {
  const keys: ContinuationLookupKey[] = [];
  for (const item of response.output) {
    if (!CALL_TYPES.has(item.type)) continue;
    const id = callId(item);
    if (id !== undefined) keys.push({ type: 'tool_call', callId: id });
  }
  return keys;
}

/** Open continuation for one output item; undefined unless the item is a call with an id. */
export function openContinuationFromOutputItem(item: OutputItem): OpenContinuation | undefined {
  if (!CALL_TYPES.has(item.type)) return undefined;
  const id = callId(item);
  return id === undefined
    ? undefined
    : {
      reason: 'client_tool_calls',
      keys: [{ type: 'tool_call', callId: id }],
      ...(item.type === 'function_call' && item.providerState !== undefined ? {
        replayItems: [{
          type: 'function_call', callId: item.callId, name: item.name, arguments: item.arguments,
          providerState: item.providerState,
        }],
      } : {}),
    };
}

/** Open continuation for one response: its tool calls, or a paused provider handle; otherwise undefined. */
export function openContinuationFromResponse(
  response: CanonicalResponse,
  provider: string,
): OpenContinuation | undefined {
  const keys = outputCallKeys(response);
  if (keys.length > 0) {
    const replayItems = response.output.flatMap((item) =>
      item.type === 'function_call' && item.providerState !== undefined
        ? [{
          type: 'function_call' as const, callId: item.callId, name: item.name, arguments: item.arguments,
          providerState: item.providerState,
        }]
        : []);
    return { reason: 'client_tool_calls', keys, ...(replayItems.length === 0 ? {} : { replayItems }) };
  }
  if (
    response.termination?.reason === 'pause'
    && typeof response.providerResponseId === 'string'
    && response.providerResponseId.length > 0
  ) {
    return {
      reason: 'provider_pause',
      keys: [{ type: 'provider_handle', provider, handle: response.providerResponseId }],
    };
  }
  return undefined;
}

/**
 * A turn cut short only by the output-token limit emitted real items and may be
 * continued from them; a failed, cancelled or filtered turn forfeits its
 * continuation.
 */
export function continuableTerminalResponse(response: CanonicalResponse): boolean {
  return response.status === 'completed'
    // Anthropic requires a turn that never matched its schema to stay out of the history.
    || (response.status === 'incomplete' && response.termination?.reason === 'length' && response.termination.nativeReason !== 'schema_enforcement_failed');
}

/** Merges the open continuations of every continuable response in a result; undefined when none is open. */
export function openContinuationFromResult(
  result: ModelInvocationResult,
  provider: string,
): OpenContinuation | undefined {
  const continuations = result.responses
    .filter(continuableTerminalResponse)
    .map((response) => openContinuationFromResponse(response, provider))
    .filter((value): value is OpenContinuation => value !== undefined);
  if (continuations.length === 0) return undefined;
  const keys = new Map<string, ContinuationLookupKey>();
  const replayItems = new Map<string, ContinuationToolCallReplay>();
  for (const continuation of continuations) for (const key of continuation.keys) keys.set(continuationKeyId(key), key);
  for (const continuation of continuations) {
    for (const replay of continuation.replayItems ?? []) replayItems.set(replay.callId, replay);
  }
  const reason = continuations.some((continuation) => continuation.reason === 'client_tool_calls')
    ? 'client_tool_calls'
    : continuations[0]?.reason ?? 'provider_continuation_handle';
  return {
    reason,
    keys: [...keys.values()],
    ...(replayItems.size === 0 ? {} : { replayItems: [...replayItems.values()] }),
  };
}

/** True when the result has responses and every one of them can be continued. */
export function continuableTerminalResult(result: ModelInvocationResult): boolean {
  return result.responses.length > 0 && result.responses.every(continuableTerminalResponse);
}

/** Builds the lease lookup for an owner and public model group from the references found in a request. */
export function continuationLookup(
  ownerKey: string,
  publicModelGroup: string,
  references: readonly ContinuationLookupReference[],
): ContinuationLeaseLookup {
  return { ownerKey, publicModelGroup, keys: references.map((reference) => reference.key) };
}
