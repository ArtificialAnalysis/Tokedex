import { ANTHROPIC_MESSAGES_PROFILE, compiledAnthropicWitnessHistory, type NativeRequestAssociation } from '@tokedex/codecs/anthropic';
import { canonicalJson, type JsonValue } from '@tokedex/provider-configuration/strategy';
import { canonicalStringify, continuationKeyId, continuationLookup, continuationLookupReferences, openContinuationFromResponse, FidelityError, type CanonicalResponseRequest, type ContinuationLeaseStore, type ContinuationLookupKey, type ContinuationNativeWitnessBlock, type JsonObject, type ProviderContinuationLease, type ProviderContinuationTarget } from '@tokedex/core/ir';
import { assertLeaseBounds, encodedLeaseKeys, MAX_LOOKUP_KEYS } from '../continuation/lease-bounds.js';
import { ContinuationLeaseBoundsError } from '../continuation/request-store.js';
import { MAX_BUFFERED_STREAM_BYTES } from '../continuation/response-store-limits.js';
import type { CompiledAdapterBinding } from '../bindings/compiled-bindings.js';
import { isNativeFallbackModelIdentity, type NamedFallbackTerminalObservation, type NativeFallbackMemberPlan } from '../groups/named-fallback-observation.js';
import type { ContinuationLookupReference } from '@tokedex/core/ir';

/** The conversation's fallback custody no longer fits the shared lease bounds. */
export class NativeFallbackCustodyCeilingError extends Error {
  constructor() {
    super('native fallback continuation custody ceiling reached');
    this.name = 'NativeFallbackCustodyCeilingError';
  }
}

function ceiling(error: unknown): unknown {
  return error instanceof ContinuationLeaseBoundsError ? new NativeFallbackCustodyCeilingError() : error;
}
function boundedLease(lease: ProviderContinuationLease): void {
  try { assertLeaseBounds(lease, encodedLeaseKeys(lease.keys)); } catch (error) { throw ceiling(error); }
}
async function putBounded(store: ContinuationLeaseStore, lease: ProviderContinuationLease): Promise<void> {
  try { await store.put(lease); } catch (error) { throw ceiling(error); }
}

/**
 * The conversation is larger than a proof can hash. Only a gateway whose
 * body cap an operator raised past that bound can admit such a request.
 */
export class NativeWitnessCapacityError extends FidelityError {
  constructor() {
    super([{ path: '$.messages', feature: 'native witness exceeds bounded proof capacity', fidelity: 'unsupported' }], 'request');
  }
}

export async function nativeWitnessDigest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalStringify(value));
  if (bytes.byteLength > MAX_BUFFERED_STREAM_BYTES) throw new NativeWitnessCapacityError();
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return `sha256:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}
export function nativeWitnessTarget(binding: CompiledAdapterBinding): ProviderContinuationTarget {
  return { originDeploymentId: binding.deployment.deploymentId, providerProfileId: ANTHROPIC_MESSAGES_PROFILE.id, provider: ANTHROPIC_MESSAGES_PROFILE.provider, continuationDomain: ANTHROPIC_MESSAGES_PROFILE.continuationDomain ?? binding.deployment.deploymentId, model: binding.deployment.upstreamModelId };
}
export function nativeWitnessObservedTarget(primary: CompiledAdapterBinding, model: string): ProviderContinuationTarget {
  return { ...nativeWitnessTarget(primary), model };
}
export function nativeWitnessAccount(binding: CompiledAdapterBinding): unknown {
  const deployment = binding.deployment;
  return { providerApiId: deployment.providerApiId, providerApiOrigin: deployment.providerApiOrigin, providerTenantId: deployment.providerTenantId, credentialResolverRef: deployment.credentialResolverRef,
    ...(deployment.slots === undefined ? {} : { slots: canonicalJson(deployment.slots as JsonValue), slotResolverRefs: canonicalJson(deployment.slotResolverRefs ?? null) }),
  };
}
// Serving attribution is recorded, not checked against the current chain, but
// it must still name an Anthropic Messages model.
function recordedServing(target: ProviderContinuationTarget | undefined): boolean {
  return target !== undefined && target.provider === ANTHROPIC_MESSAGES_PROFILE.provider && target.providerProfileId === ANTHROPIC_MESSAGES_PROFILE.id && isNativeFallbackModelIdentity(target.model);
}
function ownedBlock(block: JsonObject): boolean { return block.type === 'thinking' || block.type === 'redacted_thinking' || block.type === 'tool_use'; }
function contentBlocks(message: JsonObject): JsonObject[] {
  return Array.isArray(message.content) ? message.content.filter((raw): raw is JsonObject => raw !== null && typeof raw === 'object' && !Array.isArray(raw)) : [];
}
interface Proof {
  readonly block: JsonObject;
  readonly blockDigest: string;
  readonly echoPrefixDigest: string;
  readonly lookupHandle: string;
}
// Anthropic accepts history whose fallback blocks were moved or dropped, and
// they carry no authority here, so proofs leave them out.
function withoutBoundaries(message: JsonObject): JsonObject {
  return Array.isArray(message.content) ? { ...message, content: message.content.filter((block) => (block as JsonObject | null)?.type !== 'fallback') } : message;
}
async function proof(block: JsonObject, prefix: JsonObject, messages: readonly JsonObject[], preceding: readonly JsonObject[]): Promise<Proof> {
  const [blockDigest, echoPrefixDigest] = await Promise.all([
    nativeWitnessDigest(block), nativeWitnessDigest({ ...prefix, messages: [...messages, { role: 'assistant', content: preceding }].map(withoutBoundaries) }),
  ]);
  // Lookup indexes the owned full block and prefix, never a caller's model claim.
  const handle = await nativeWitnessDigest({ blockDigest, echoPrefixDigest });
  return { block, blockDigest, echoPrefixDigest, lookupHandle: `native-witness:${handle}` };
}

export interface NativeFallbackWitnessContext {
  readonly request: CanonicalResponseRequest;
  readonly association: NativeRequestAssociation;
  readonly authorityDigest: string;
  readonly members: readonly NativeFallbackMemberPlan[];
  readonly store: ContinuationLeaseStore;
  readonly ownerKey: string;
  readonly namespace: string;
  readonly now: () => number;
  readonly ttlMs: number;
  readonly randomUuid: () => string;
  readonly signal?: AbortSignal;
  readonly lookupReferences?: readonly ContinuationLookupReference[];
}

/** Request-scoped owned proof. No response model, hash or marker adds authority. */
export class NativeFallbackWitness {
  readonly #prior = new Map<string, ContinuationNativeWitnessBlock>();
  #dispatch: ProviderContinuationTarget | undefined;
  #accountDigest = '';
  #commitStarted = false;
  constructor(readonly context: NativeFallbackWitnessContext) {}
  get dispatchTarget(): ProviderContinuationTarget | undefined { return this.#dispatch === undefined ? undefined : structuredClone(this.#dispatch); }
  get commitStarted(): boolean { return this.#commitStarted; }
  async admit(): Promise<void> {
    const c = this.context;
    if (!Number.isFinite(c.ttlMs) || c.ttlMs <= 0) throw new FidelityError([{ path: '$.messages', feature: 'native continuation has no finite positive custody lifetime', fidelity: 'unsupported' }], 'request');
    if (c.members.every((member) => member.kind === 'credit')) {
      const references = [...continuationLookupReferences(c.request), ...(c.lookupReferences ?? [])];
      if (references.length === 0) return;
      const leases = await c.store.resolve(continuationLookup(c.ownerKey, c.namespace, references));
      c.signal?.throwIfAborted();
      for (const reference of references) {
        const matches = leases.filter((lease) => lease.keys.some((key) => continuationKeyId(key) === continuationKeyId(reference.key)));
        const lease = matches[0];
        if (matches.length !== 1 || lease === undefined || lease.ownerKey !== c.ownerKey || lease.publicModelGroup !== c.namespace || lease.expiresAt <= c.now()
          || !c.members.some((member) => canonicalStringify(nativeWitnessTarget(member.primary)) === canonicalStringify(lease.target))
          || this.#dispatch !== undefined && canonicalStringify(this.#dispatch) !== canonicalStringify(lease.target)) this.#refuse();
        this.#dispatch = structuredClone(lease.target);
      }
      return;
    }
    const history = compiledAnthropicWitnessHistory(c.request, c.association);
    // Only the last assistant message with owned blocks needs a proof: each
    // proof hashes its block with the whole prefix, and that prefix was the
    // admitted history of the turn that produced it.
    const last = history.messages.findLastIndex((message) => message.role === 'assistant' && contentBlocks(message).some(ownedBlock));
    if (last < 0) return;
    // A latest turn no lease could hold is refused before hashing or dispatch.
    if (contentBlocks(history.messages[last]!).filter(ownedBlock).length > MAX_LOOKUP_KEYS) throw new NativeFallbackCustodyCeilingError();
    const selected: Proof[] = [];
    const preceding: JsonObject[] = [];
    for (const block of contentBlocks(history.messages[last]!)) {
      if (ownedBlock(block)) selected.push(await proof(block, history.prefix, history.messages.slice(0, last), preceding));
      preceding.push(block);
    }
    const keys: ContinuationLookupKey[] = selected.map((entry) => ({ type: 'provider_handle', provider: 'anthropic', handle: entry.lookupHandle }));
    const leases = await c.store.resolve(continuationLookup(c.ownerKey, c.namespace, keys.map((key) => ({ key, path: '$.messages' }))));
    c.signal?.throwIfAborted();
    for (const candidate of selected) {
      const matches = leases.filter((entry) => entry.keys.some((key) => continuationKeyId(key) === continuationKeyId({ type: 'provider_handle', provider: 'anthropic', handle: candidate.lookupHandle })));
      if (matches.length !== 1) this.#refuse();
      const lease = matches[0];
      const witness = lease?.nativeWitness;
      const block = witness?.blocks.find((entry) => entry.lookupHandle === candidate.lookupHandle);
      const member = c.members.find((entry) => canonicalStringify(nativeWitnessTarget(entry.primary)) === canonicalStringify(witness?.dispatchTarget));
      const accountDigest = member === undefined ? undefined : await nativeWitnessDigest(nativeWitnessAccount(member.primary));
      if (lease === undefined || lease.ownerKey !== c.ownerKey || lease.publicModelGroup !== c.namespace || lease.expiresAt <= c.now()
        || witness === undefined || block === undefined || member === undefined || !recordedServing(block.segmentTarget) || !recordedServing(lease.target)
        || witness.authorityDigest !== c.authorityDigest || witness.accountDigest !== accountDigest
        || block.blockDigest !== candidate.blockDigest || block.echoPrefixDigest !== candidate.echoPrefixDigest
        || this.#dispatch !== undefined && canonicalStringify(this.#dispatch) !== canonicalStringify(witness.dispatchTarget)) this.#refuse();
      // Neither the fallback list nor the producing model is bound: the turn
      // goes back to the same primary, and which model reads owned blocks is
      // Anthropic's decision.
      this.#dispatch = structuredClone(witness.dispatchTarget);
      this.#accountDigest = accountDigest!;
      this.#prior.set(candidate.lookupHandle, structuredClone(block));
    }
  }
  #refuse(): never { throw new FidelityError([{ path: '$.messages', feature: 'native continuation lacks current owned exact-prefix authority', fidelity: 'unsupported' }], 'request'); }
  async commit(observation: NamedFallbackTerminalObservation): Promise<void> {
    const c = this.context;
    if (observation.member.kind === 'credit') {
      const open = openContinuationFromResponse(observation.response, 'anthropic');
      if (open === undefined || open.keys.length === 0) return;
      const createdAt = c.now();
      const lease: ProviderContinuationLease = { schemaVersion: 1, leaseId: c.randomUuid(), ownerKey: c.ownerKey, publicModelGroup: c.namespace,
        target: nativeWitnessTarget(observation.member.primary), reason: open.reason, keys: structuredClone(open.keys),
        ...(open.replayItems === undefined ? {} : { replayItems: structuredClone(open.replayItems) }), createdAt, expiresAt: createdAt + c.ttlMs };
      boundedLease(lease);
      c.signal?.throwIfAborted();
      this.#commitStarted = true;
      await putBounded(c.store, lease);
      c.signal?.throwIfAborted();
      return;
    }
    const history = compiledAnthropicWitnessHistory(c.request, c.association);
    const blocks = observation.blocks;
    const lastBoundary = blocks.findLastIndex((entry) => entry.type === 'fallback');
    // Preserve text and boundaries while applying only the documented cleanup
    // to declined client-owned thinking/tool blocks before the final handoff.
    const cleaned = blocks.filter((entry, index) => index > lastBoundary || !ownedBlock(entry));
    const keys: ContinuationLookupKey[] = [];
    const records: ContinuationNativeWitnessBlock[] = [];
    const before: JsonObject[] = [];
    const servingTarget = observation.serving === undefined ? nativeWitnessObservedTarget(observation.member.primary, observation.servingModel) : nativeWitnessTarget(observation.serving);
    for (const block of cleaned) {
      if (ownedBlock(block)) {
        const captured = await proof(block, history.prefix, history.messages, before);
        records.push({ lookupHandle: captured.lookupHandle, segmentTarget: servingTarget, blockDigest: captured.blockDigest, echoPrefixDigest: captured.echoPrefixDigest });
        if (block.type === 'tool_use') keys.push({ type: 'tool_call', callId: block.id as string });
      }
      before.push(block);
    }
    // A turn without owned blocks keeps proving the history through the
    // previous owned turn; otherwise the new turn's proofs cover it.
    if (records.length === 0) records.push(...[...this.#prior.values()].map((entry) => structuredClone(entry)));
    const unique = [...new Map(records.map((entry) => [entry.lookupHandle, entry])).values()];
    for (const block of unique) keys.push({ type: 'provider_handle', provider: block.segmentTarget.provider, handle: block.lookupHandle });
    if (keys.length === 0) return;
    const createdAt = c.now();
    const lease: ProviderContinuationLease = {
      schemaVersion: 1, leaseId: c.randomUuid(), ownerKey: c.ownerKey, publicModelGroup: c.namespace,
      target: servingTarget, reason: keys.some((key) => key.type === 'tool_call') ? 'client_tool_calls' : 'provider_continuation_handle',
      keys, createdAt, expiresAt: createdAt + c.ttlMs,
      nativeWitness: { version: 1, dispatchTarget: observation.dispatchTarget, authorityDigest: c.authorityDigest, accountDigest: this.#accountDigest || await nativeWitnessDigest(nativeWitnessAccount(observation.member.primary)), blocks: unique },
    };
    boundedLease(lease);
    c.signal?.throwIfAborted();
    // Once the store sees the write, its asynchronous outcome may be uncertain.
    // The surrounding walk must never retry across this custody boundary.
    this.#commitStarted = true;
    await putBounded(c.store, lease);
    c.signal?.throwIfAborted();
  }
}
