// The request-path half of the User Management contract.
//
// Everything the data plane may know about an access key lives here, and only
// here: `control-plane/hot-path-isolation.test.ts` forbids the request path from
// importing `access/**`, and it counts type-only imports. So this module
// imports nothing but other `auth/*` modules and the request-path limits
// types, and the control-side contract (`access/contract/**`) re-exports these
// types rather than the reverse.
//
// Without user management (a `--config` gateway) the request path never builds
// a snapshot and `authenticate` returns only the `master` and `virtual` arms
// below. With it, the gateway hands `authenticate` an `InferenceAuthContext` and
// `/v1` answers only the `inference` arm.

import type { LimitsSnapshot } from '../limits/snapshot.js';

/** The real default workspace, also used by declarative legacy keys. */
export const DEFAULT_WORKSPACE_ID = 'ws_default';

export type KeyType = 'inference' | 'management';

/** Stored status. `expired` and `awaiting_pickup` are derived, never stored. */
export type KeyStatus = 'active' | 'disabled' | 'revoked';

export type KeyOwnerKind = 'personal' | 'service' | 'none';

/**
 * Who a key belongs to.
 *
 * `userId` is a PRINCIPAL id from a registered prefix, never a free-form label:
 * `usr_…` for a personal key, null for a service key or an unowned key. Every
 * site that needs "the person who holds this key" asks `personalKeyHolder`,
 * so `userId` never means two things.
 *
 * `workspaceId` is the CONTAINER slot: a `ws_…` workspace, or null. It feeds
 * grant scopes, list filters and span attribution.
 */
export interface KeyOwner {
  readonly kind: KeyOwnerKind;
  readonly userId: string | null;
  readonly workspaceId: string | null;
}

/** A registered permission name (`<family>.<verb>`); the registry validates it. */
export type PermissionName = string;

/**
 * Where a grant statement applies. Every present dimension must match (they are
 * conjunctive); an absent dimension does not restrict. An EMPTY list matches
 * nothing — a restriction is never read as a grant.
 */
export interface GrantScope {
  readonly workspaceIds?: readonly string[];
  readonly userIds?: readonly string[];
  readonly self?: true;
}

export interface GrantStatement {
  readonly permissions: readonly PermissionName[];
  readonly scope: GrantScope;
}

// ── Model scope ──────────────────────────────────────────────────────────────

/** At most org, workspace guardrail, workspace rules and key. */
export const MAX_MODEL_LAYERS = 4;

/**
 * Conjunctive model scope: a model is admitted when EVERY layer admits it. No
 * layers means every model (the explicit "All models" choice); an empty layer
 * admits nothing. Public model ids are their own comparison key, so a layer
 * lists the ids it admits and every check is literal.
 */
export type ModelLayers = readonly (readonly string[])[];

/**
 * Each model layer as the Set of its ids, keyed by the layer array itself. A
 * layer is immutable snapshot data, and the org's, a guardrail's and a rules
 * layer are the policy records' own arrays, shared by every key under them,
 * so each Set is built once, on the first request that needs it, and every
 * later request through that layer pays only the lookup; a new snapshot
 * carries new layer arrays, so nothing here can go stale.
 */
const LAYER_SETS = new WeakMap<readonly string[], ReadonlySet<string>>();

function layerSet(layer: readonly string[]): ReadonlySet<string> {
  let allowed = LAYER_SETS.get(layer);
  if (allowed === undefined) {
    allowed = new Set(layer);
    LAYER_SETS.set(layer, allowed);
  }
  return allowed;
}

export function modelLayersAdmit(layers: ModelLayers, requestedModel: string): boolean {
  return layers.every((layer) => layerSet(layer).has(requestedModel));
}

/**
 * The public model ids an organisation has kept from a key's workspace
 * (restricted to other workspaces), whatever its layers allow. Empty, the
 * shared `NO_DENIED_MODELS`, for most keys. Like a layer, it is immutable
 * snapshot data shared by every key in the workspace, so its Set is built
 * once (`layerSet`).
 */
export type DeniedModels = readonly string[];

export const NO_DENIED_MODELS: DeniedModels = Object.freeze([]);

export function modelDenied(denied: DeniedModels, requestedModel: string): boolean {
  return denied.length > 0 && layerSet(denied).has(requestedModel);
}

/**
 * The upstream providers (a deployment's `providerId`) an organisation has
 * turned off in a key's workspace: the Engine treats their deployments as not
 * ready for the key's calls, so a model another provider serves routes there
 * instead. Shared and immutable like `DeniedModels`.
 */
export type DeniedProviders = readonly string[];

export const NO_DENIED_PROVIDERS: DeniedProviders = Object.freeze([]);

export function providerDenied(denied: DeniedProviders, providerId: string): boolean {
  return denied.length > 0 && layerSet(denied).has(providerId);
}

// ── Snapshot ─────────────────────────────────────────────────────────────────

/**
 * Why a key's holder or container currently may not use it. Projected into
 * the snapshot at build time, so suspending never writes a key record and
 * resuming restores exactly the previous state. `holder_no_authority` is a
 * management key whose holder no longer holds every grant it holds.
 */
export type SuspensionReason =
  | 'holder_inactive'
  | 'holder_no_authority'
  | 'container_paused'
  | 'no_role'
  | 'awaiting_pickup';

/** A live secret generation: a non-null verifier. Retired ones never reach the snapshot. */
export interface SnapshotSecret {
  readonly generation: number;
  readonly verifier: string;
  /** Grace end for a superseded generation; null for the current one. */
  readonly notAfterMs: number | null;
}

/** Structurally identical to `@tokedex/ports` `SpendScope`, which this module may not import. */
export interface LimitScopeRef {
  readonly kind: 'key' | 'member' | 'user' | 'workspace' | 'org' | 'model';
  readonly id: string;
}

export interface RateLimitRule {
  readonly scope: LimitScopeRef;
  readonly perMinute: number;
  readonly burst?: number;
}

/**
 * How a reader may see money for one spend scope: as it is, or withheld.
 * The control plane's reads get one from the workspaces `redactMoney`.
 */
export type MoneyView = { readonly mode: 'raw' } | { readonly mode: 'hidden' };

export const RAW_MONEY: MoneyView = { mode: 'raw' };

/** Amounts are integer nano-USD. */
export const NANO_USD_PER_USD = 1_000_000_000;

/** An amount as a view shows it; null when hidden. */
export function applyMoneyView(nanoUsd: number, view: MoneyView): number | null {
  return view.mode === 'raw' ? nanoUsd : null;
}

/**
 * The spend chain a request is charged to. `userId` charges the holder's
 * `user` scope; `workspaceId` charges the container; both together also
 * charge the holder's `member` scope there, their spend in that workspace.
 */
export interface LimitSubject {
  readonly keyId: string;
  readonly userId?: string;
  readonly workspaceId?: string;
}

export const ORG_SCOPE_ID = 'org_default';

/**
 * The `member` scope's id: one person's spend in one workspace. Workspace and
 * user ids never hold a colon, so the pair reads back unambiguously.
 */
export function memberScopeId(workspaceId: string, userId: string): string {
  return `${workspaceId}:${userId}`;
}

/** The workspace and person of a `member` scope's id; undefined for an id that is not one. */
export function memberOfScopeId(id: string): { readonly workspaceId: string; readonly userId: string } | undefined {
  const at = id.indexOf(':');
  if (at <= 0 || at === id.length - 1 || id.indexOf(':', at + 1) !== -1) return undefined;
  return { workspaceId: id.slice(0, at), userId: id.slice(at + 1) };
}

/**
 * The `model` scope's id: the spend on one public model in one workspace, or
 * across the organisation (`ORG_SCOPE_ID`). Workspace ids never hold a colon,
 * so the first colon ends the container whatever the model id holds.
 */
export function modelScopeId(containerId: string, publicModelId: string): string {
  return `${containerId}:${publicModelId}`;
}

/** The workspace (null: across the organisation) and model of a `model` scope's id; undefined for an id that is not one. */
export function modelOfScopeId(id: string): { readonly workspaceId: string | null; readonly publicModelId: string } | undefined {
  const at = id.indexOf(':');
  if (at <= 0 || at === id.length - 1) return undefined;
  const container = id.slice(0, at);
  return { workspaceId: container === ORG_SCOPE_ID ? null : container, publicModelId: id.slice(at + 1) };
}

/**
 * The scopes a request naming a public model is charged to beside its key's
 * chain: that model's spend in the key's workspace, then across the organisation.
 */
export function modelScopes(subject: LimitSubject, publicModelId: string): readonly LimitScopeRef[] {
  const scopes: LimitScopeRef[] = [];
  if (subject.workspaceId !== undefined) scopes.push({ kind: 'model', id: modelScopeId(subject.workspaceId, publicModelId) });
  scopes.push({ kind: 'model', id: modelScopeId(ORG_SCOPE_ID, publicModelId) });
  return scopes;
}

/**
 * Every scope a request is charged to, narrowest first: the key's chain, and
 * once the request names its model (`publicModelId`), that model's scopes.
 */
export function limitScopeChain(subject: LimitSubject, publicModelId?: string): readonly LimitScopeRef[] {
  const chain: LimitScopeRef[] = [{ kind: 'key', id: subject.keyId }];
  if (subject.userId !== undefined && subject.workspaceId !== undefined) chain.push({ kind: 'member', id: memberScopeId(subject.workspaceId, subject.userId) });
  if (subject.userId !== undefined) chain.push({ kind: 'user', id: subject.userId });
  if (subject.workspaceId !== undefined) chain.push({ kind: 'workspace', id: subject.workspaceId });
  chain.push({ kind: 'org', id: ORG_SCOPE_ID });
  if (publicModelId !== undefined) chain.push(...modelScopes(subject, publicModelId));
  return chain;
}

/** What spans and the ledger record about the principal. Never taken from request headers. */
export interface KeyAttribution {
  readonly userId: string | null;
  readonly workspaceId: string | null;
  readonly principalKind: KeyOwnerKind;
}

export interface SnapshotKey {
  readonly keyId: string;
  readonly type: KeyType;
  readonly status: KeyStatus;
  readonly expiresAtMs: number | null;
  /** min(key expiry, holder access end); never later than `expiresAtMs`. */
  readonly notAfterMs: number | null;
  readonly suspended: SuspensionReason | null;
  /** Live generations only, at most two, newest first. */
  readonly secrets: readonly SnapshotSecret[];
  readonly modelLayers: ModelLayers;
  readonly providerConfinement?: readonly { readonly source: string; readonly providers: readonly string[] }[];
  /** Kept from the key's workspace whatever its layers allow (`modelDenied`). */
  readonly deniedModels: DeniedModels;
  readonly deniedProviders: DeniedProviders;
  readonly rateLimits: readonly RateLimitRule[];
  readonly limitSubject: LimitSubject;
  readonly attribution: KeyAttribution;
  readonly owner: KeyOwner;
  /** Management keys only; null for inference keys. */
  readonly grants: readonly GrantStatement[] | null;
}

export interface AccessSnapshot<S = unknown> {
  readonly storeId: string;
  readonly revision: number;
  readonly keys: ReadonlyMap<string, SnapshotKey>;
  /** The workspaces model's in-memory state; opaque to the request path. */
  readonly workspaces: S;
  /**
   * Budgets, price overrides and playground keys' fixed budgets, swapped with
   * the keys so a request is admitted against one consistent view.
   */
  readonly limits: LimitsSnapshot;
}

/** O(1) and never throws: a failure to note usage must never fail a request. */
export interface KeyUsageRecorder {
  record(keyId: string, generation: number, nowMs: number): void;
}

/**
 * The stable port the gateway is handed once. A mutation swaps the snapshot by
 * reference; nothing on the request path rebuilds or re-reads a store.
 */
export interface AccessAuthority<S = unknown> {
  current(): AccessSnapshot<S>;
  readonly usage?: KeyUsageRecorder;
}

export interface AccessAuthorityHolder<S = unknown> extends AccessAuthority<S> {
  swap(next: AccessSnapshot<S>): void;
}

/** Built once per app build. The clock is read per request so expiry needs no rebuild. */
export interface InferenceAuthContext {
  readonly authority: AccessAuthority;
  readonly now: () => number;
}

// ── Authentication result ────────────────────────────────────────────────────

/**
 * The user-management inference principal is a NEW arm rather than optional
 * fields on `virtual`, for three reasons:
 *
 *  1. The `virtual` arm reads "`allowedModels` absent" as "every model". Folding
 *     conjunctive `modelLayers` into that arm as another optional field would
 *     let any consumer that still reads only `allowedModels` widen a restricted
 *     key. Here every field is required, so there is no absent-means-all.
 *  2. A consumer that reads `allowedModels` off the union without narrowing is
 *     a compile error once this arm joins it, so wiring is driven by the type
 *     checker. The one pattern the checker cannot catch is a positive
 *     `kind === 'virtual'` guard: it skips this arm silently. The compiled
 *     gateway's model gates and tool-replay custody were such guards and now
 *     switch on the kind; a new guard must do the same.
 *  3. Without user management this arm is never produced, so `master` and
 *     `virtual` stay byte-identical; with it, `master` and `virtual` are never
 *     produced on `/v1`.
 *
 * The continuation owner stays `virtual:<keyId>` for this arm too, stable
 * across rotation.
 */
export interface InferenceKeyAuth {
  readonly kind: 'inference';
  readonly keyId: string;
  readonly generation: number;
  readonly modelLayers: ModelLayers;
  readonly providerConfinement?: readonly { readonly source: string; readonly providers: readonly string[] }[];
  readonly deniedModels: DeniedModels;
  readonly deniedProviders: DeniedProviders;
  readonly rateLimits: readonly RateLimitRule[];
  readonly limitSubject: LimitSubject;
  readonly attribution: KeyAttribution;
}

export type AuthResult =
  | { readonly kind: 'master' }
  | { readonly kind: 'virtual'; readonly keyId: string; readonly allowedModels?: ReadonlyArray<string> };

export type AccessAuthResult = AuthResult | InferenceKeyAuth;

// ── `/v1` failure contract ───────────────────────────────────────────────────

/**
 * Before the HMAC matches, every failure is ONE byte-identical 401 (unknown
 * key, wrong secret, grace ended, retired or revoked generation, malformed or
 * mistyped token), so nobody without the secret learns a key's state. After it
 * matches, the holder may learn why their own key is refused — as a 403 that
 * never names an owner, client or workspace.
 */
export const INFERENCE_KEY_DENIALS = ['key_expired', 'key_disabled', 'key_suspended'] as const;

export type InferenceKeyDenial = (typeof INFERENCE_KEY_DENIALS)[number];

/** What the holder is told. The same text in every dialect. */
export const INFERENCE_KEY_DENIAL_MESSAGES: Readonly<Record<InferenceKeyDenial, string>> = Object.freeze({
  key_expired: 'this API key has expired',
  key_disabled: 'this API key is disabled',
  key_suspended: 'this API key is suspended; contact the gateway operator',
});

export function isInferenceKeyDenial(code: string): code is InferenceKeyDenial {
  return (INFERENCE_KEY_DENIALS as readonly string[]).includes(code);
}

/**
 * A key whose secret matched but whose state refuses it. Not a `GatewayError`:
 * the engine's error codes are one per kind, and this 403 must carry the
 * denial itself as its code, so the gateway maps it into each dialect's envelope.
 *
 * `key` is the key the secret identified, so the refusal is attributed to it
 * in usage reports. The gateway builds its responses from `code` and the fixed
 * message alone, so the key's owner and container never reach the caller.
 */
export class InferenceKeyDeniedError extends Error {
  readonly code: InferenceKeyDenial;
  readonly key: { readonly keyId: string; readonly attribution: KeyAttribution };

  constructor(code: InferenceKeyDenial, key: { readonly keyId: string; readonly attribution: KeyAttribution }) {
    super(INFERENCE_KEY_DENIAL_MESSAGES[code]);
    this.name = 'InferenceKeyDeniedError';
    this.code = code;
    this.key = key;
  }
}

/**
 * The 403 an inference key gets from the operator inventory
 * (`/v1/compiled/groups`, `/v1/compiled/custom-models`) while user management
 * is on. Those routes are master-key inventory, and the master key no longer
 * reaches `/v1`, so an operator reads the same inventory from the control
 * plane instead.
 */
export const OPERATOR_INVENTORY_REFUSAL =
  'operator inventory is not served to inference keys; with user management on, read it from /control/v1/catalogue/* with a management credential';

export type KeyDecision =
  | { readonly outcome: 'accept' }
  | { readonly outcome: 'unauthenticated' }
  | { readonly outcome: 'denied'; readonly code: InferenceKeyDenial };

/**
 * Whether a key's state lets it authenticate, whatever its type: judged only
 * once a live secret of it matched the presented token (`matchKeySecret`), or
 * of a key a session or an invite depends on.
 *
 * Precedence is most-permanent first: an expired key cannot become usable again
 * (the holder needs a new key), a disabled key is one admin action from working,
 * and a suspension belongs to the holder or container rather than the key.
 * `/v1` tells the holder a denial's code as its 403; the control plane and
 * sign-in answer every refusal with their one uniform 401.
 */
export function keyDecision(key: SnapshotKey, nowMs: number): KeyDecision {
  // Unreachable while revoked records hold no verifier; kept so a store bug
  // cannot turn a tombstone into a distinguishable answer.
  if (key.status === 'revoked') return { outcome: 'unauthenticated' };
  if (key.notAfterMs !== null && nowMs >= key.notAfterMs) return { outcome: 'denied', code: 'key_expired' };
  if (key.status === 'disabled') return { outcome: 'denied', code: 'key_disabled' };
  if (key.suspended !== null) return { outcome: 'denied', code: 'key_suspended' };
  return { outcome: 'accept' };
}

/** Whether a key can authenticate now: active, unsuspended and not past its end. */
export function keyUsable(key: SnapshotKey, nowMs: number): boolean {
  return keyDecision(key, nowMs).outcome === 'accept';
}
