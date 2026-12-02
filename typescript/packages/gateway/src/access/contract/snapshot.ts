// How a key record and its workspace's policy become the request path's
// `SnapshotKey`. Built on the control side at change time, so a request pays
// one map lookup; everything time-dependent (expiry, grace, access end) is
// kept as a timestamp and compared per request instead of folded in.

import {
  MAX_MODEL_LAYERS,
  type KeyAttribution,
  type LimitSubject,
  type DeniedModels,
  type DeniedProviders,
  type ModelLayers,
  type RateLimitRule,
  type SnapshotKey,
  type SnapshotSecret,
  type SuspensionReason,
} from '../../auth/access-types.js';
import type { AccessKeyRecord } from './keys.js';
import { isAwaitingPickup, liveSecrets } from './keys.js';

export type { SnapshotKey, SuspensionReason };

/**
 * What the workspaces model decides about one key (`requestPolicy`), without
 * I/O. The foundation adds the key's own model list as the last layer, its
 * own RPM, and the holder facts it owns.
 */
export interface RequestPolicy {
  readonly suspended: SuspensionReason | null;
  /** Policy layers, outermost first: org, then the workspace's guardrail, then its rules. */
  readonly modelLayers: ModelLayers;
  readonly providerConfinement?: readonly { readonly source: string; readonly providers: readonly string[] }[];
  /** The models the organisation keeps from the key's workspace (`modelDenied`). */
  readonly deniedModels: DeniedModels;
  /** The upstream providers the organisation turns off in the key's workspace (`providerDenied`). */
  readonly deniedProviders: DeniedProviders;
  readonly rateLimits: readonly RateLimitRule[];
  readonly limitSubject: Omit<LimitSubject, 'keyId'>;
  readonly attribution: Omit<KeyAttribution, 'principalKind'>;
  /**
   * This key's own access end, when its workspace ties it to one of the
   * holder's role assignments (a contractor's workspace role ending on their
   * last day). Only the role in the key's own workspace bounds it, so a user
   * with a temporary role in one workspace and a permanent one in another
   * keeps their other keys.
   */
  readonly notAfterMs: number | null;
}

/**
 * Facts the foundation owns about the key's holder: a personal key's
 * (`personalKeyHolder`), or whoever holds a management key's secret (its
 * `heldBy` stamp), read from the user records and their role assignments.
 */
export interface HolderFacts {
  /**
   * `holder_inactive` when the holder is not an active user; `no_role` when
   * nothing grants a personal holder keys; `holder_no_authority` when a
   * management key's holder no longer holds every grant it holds.
   */
  readonly suspended: SuspensionReason | null;
  /**
   * When the holder's access ends, or null while it is open-ended. For a
   * personal key it is their no-role boundary (`noRoleBoundary`): past it the
   * holder has no role at all, so the key ends there whatever its workspace
   * says, and anything narrower is `RequestPolicy.notAfterMs`. For a
   * management key it is the first role end past which they would no longer
   * hold every grant it holds (`secretHolderStanding`).
   */
  readonly accessEndsAtMs: number | null;
}

export const NO_HOLDER_FACTS: HolderFacts = { suspended: null, accessEndsAtMs: null };

export class SnapshotBuildError extends Error {
  constructor(keyId: string, message: string) {
    super(`cannot project key ${keyId} into the access snapshot: ${message}`);
    this.name = 'SnapshotBuildError';
  }
}

function earliest(...values: readonly (number | null)[]): number | null {
  let result: number | null = null;
  for (const value of values) {
    if (value !== null && (result === null || value < result)) result = value;
  }
  return result;
}

/**
 * Suspension precedence is foundation first (a disabled or deprovisioned
 * holder, or a management key's holder who no longer holds what it can do),
 * then the workspace's (paused or archived, no role there), then a
 * key still awaiting pickup — which cannot authenticate anyway, but is marked
 * so a listing never shows it as usable.
 */
export function composeSnapshotKey(record: AccessKeyRecord, policy: RequestPolicy, holder: HolderFacts): SnapshotKey {
  const layers: (readonly string[])[] = [...policy.modelLayers];
  if (record.allowedModels !== null) layers.push(record.allowedModels);
  if (layers.length > MAX_MODEL_LAYERS) throw new SnapshotBuildError(record.keyId, `${layers.length} model layers exceed ${MAX_MODEL_LAYERS}`);

  const secrets: SnapshotSecret[] = liveSecrets(record)
    .map((secret) => ({ generation: secret.generation, verifier: secret.verifier ?? '', notAfterMs: secret.notAfter }))
    .sort((left, right) => right.generation - left.generation);

  const rateLimits: RateLimitRule[] = [];
  if (record.limits.rpm !== null) rateLimits.push({ scope: { kind: 'key', id: record.keyId }, perMinute: record.limits.rpm });
  rateLimits.push(...policy.rateLimits);

  return {
    keyId: record.keyId,
    type: record.type,
    status: record.status,
    expiresAtMs: record.expiresAt,
    notAfterMs: earliest(record.expiresAt, policy.notAfterMs, holder.accessEndsAtMs),
    suspended: holder.suspended ?? policy.suspended ?? (isAwaitingPickup(record) ? 'awaiting_pickup' : null),
    secrets,
    modelLayers: layers,
    providerConfinement: [
      ...(policy.providerConfinement ?? []),
      ...(record.allowedProviders === null ? [] : [{ source: 'key', providers: record.allowedProviders }]),
    ],
    deniedModels: policy.deniedModels,
    deniedProviders: policy.deniedProviders,
    rateLimits,
    limitSubject: { ...policy.limitSubject, keyId: record.keyId },
    attribution: { ...policy.attribution, principalKind: record.owner.kind },
    owner: record.owner,
    grants: record.type === 'management' ? record.grants : null,
  };
}
