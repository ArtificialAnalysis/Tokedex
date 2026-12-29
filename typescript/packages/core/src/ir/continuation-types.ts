import type { GoogleThoughtSignatureReplayState } from './replay-state.js';

/** The deployment and model a continuation is pinned to. */
export interface ProviderContinuationTarget {
  /** Id of the deployment that produced the continuation. */
  readonly originDeploymentId: string;
  /** Id of the provider profile, or the provider name when the route has no profile. */
  readonly providerProfileId: string;
  /** Name of the provider. */
  readonly provider: string;
  /** Domain whose deployments may resume the continuation; a route matches a lease on this, the provider and the model. */
  readonly continuationDomain: string;
  /** Model the provider ran. */
  readonly model: string;
}

/** Why a response can be continued: client tool calls, a provider pause, or a provider handle. */
export type ContinuationReason =
  | 'client_tool_calls'
  | 'provider_pause'
  | 'provider_continuation_handle';

/** Key a follow-up request presents to find its lease: a tool call id or a provider handle. */
export type ContinuationLookupKey =
  | { readonly type: 'tool_call'; readonly callId: string }
  | { readonly type: 'provider_handle'; readonly provider: string; readonly handle: string };

/** A function call kept with its provider state so a later request can replay it. */
export interface ContinuationToolCallReplay {
  /** Marks this record as a function call. */
  readonly type: 'function_call';
  /** Id of the function call; matches a tool_call lookup key on the same lease. */
  readonly callId: string;
  /** Name of the function that was called. */
  readonly name: string;
  /** The call's arguments as a JSON string. */
  readonly arguments: string;
  /** Google thought signature to replay with the call; exactly one entry. */
  readonly providerState: readonly [GoogleThoughtSignatureReplayState];
}

/** Owned native replay evidence. Digests carry no prompt or provider replay payload. */
export interface ContinuationNativeWitnessBlock {
  /** Handle of the provider_handle lookup key this block proves; has the form native-witness:sha256:<hex>. */
  readonly lookupHandle: string;
  /** Target that served this block, recorded as observed when the block was produced. */
  readonly segmentTarget: ProviderContinuationTarget;
  /** Sha256 digest of the block, as sha256:<hex>. */
  readonly blockDigest: string;
  /** Sha256 digest of the request prefix and the conversation up to this block, leaving out fallback boundary blocks, as sha256:<hex>. */
  readonly echoPrefixDigest: string;
}

/** Digest evidence that native provider history was produced by this router, kept in place of the history itself. */
export interface ContinuationNativeWitness {
  /** Witness format version; always 1. */
  readonly version: 1;
  /** Target of the primary the turn was dispatched to; a later request is accepted only when it resolves to a member whose primary has this target. */
  readonly dispatchTarget: ProviderContinuationTarget;
  /** Content digest of the router configuration the turn ran under, as sha256:<hex>; a later request must present the same one. */
  readonly authorityDigest: string;
  /** Sha256 digest of the dispatch primary's provider account identity (API id, origin, tenant, credential resolver reference and slots), as sha256:<hex>; a later request must match it. */
  readonly accountDigest: string;
  /** Evidence blocks, at most 64. Each must match a provider_handle key on the lease. */
  readonly blocks: readonly ContinuationNativeWitnessBlock[];
}

/** A stored record that lets a later request resume an open turn on the same deployment. */
export interface ProviderContinuationLease {
  /** Lease format version; always 1. */
  readonly schemaVersion: 1;
  /** Id of the lease; the in-memory store replaces an existing lease that has the same id. */
  readonly leaseId: string;
  /** Key of the caller that owns the lease; lookups only see leases with the same owner. */
  readonly ownerKey: string;
  /** Public model group the request used; lookups only see leases for the same group. */
  readonly publicModelGroup: string;
  /** Effective authority that issued a detached router lease. */
  readonly routerAuthority?: string;
  /** Where the turn must be resumed. */
  readonly target: ProviderContinuationTarget;
  /** An opaque credential pin for the exact deployment when its host requires one. */
  readonly credentialAffinity?: string;
  /** Why the turn is open. */
  readonly reason: ContinuationReason;
  /** Lookup keys that find this lease. The in-memory store requires at least one. */
  readonly keys: readonly ContinuationLookupKey[];
  /** Function calls to replay with their provider state. Each must match a tool_call key. */
  readonly replayItems?: readonly ContinuationToolCallReplay[];
  /** Digest evidence for native provider history, when the turn has any. */
  readonly nativeWitness?: ContinuationNativeWitness;
  /** Time the lease was created, in milliseconds since the Unix epoch. */
  readonly createdAt: number;
  /** Time the lease expires, in milliseconds since the Unix epoch. Must be later than createdAt. */
  readonly expiresAt: number;
}

/** Identifies the leases a request may continue. */
export interface ContinuationLeaseLookup {
  /** Key of the caller that owns the leases. */
  readonly ownerKey: string;
  /** Public model group the leases belong to. */
  readonly publicModelGroup: string;
  /** Keys to look up or consume. */
  readonly keys: readonly ContinuationLookupKey[];
}

/** Storage for continuation leases. */
export interface ContinuationLeaseStore {
  /** Stores a lease. The in-memory store replaces any lease with the same id and removes any other lease that held one of its keys. */
  put(lease: ProviderContinuationLease): Promise<void>;
  /** Returns the leases that hold any of the lookup keys. The in-memory store omits expired leases. */
  resolve(lookup: ContinuationLeaseLookup): Promise<readonly ProviderContinuationLease[]>;
  /** Removes the lookup keys from their leases. The in-memory store also drops a lease left with no keys. */
  consume(lookup: ContinuationLeaseLookup): Promise<void>;
}
