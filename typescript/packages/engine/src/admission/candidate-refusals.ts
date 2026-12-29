import type { CompiledGroupMember, CompiledPublicGroup, CompiledPublicModelGroup } from '../groups/approved-groups.js';
import { CompiledInputModalityRefusal } from '../groups/compiled-group-errors.js';
import { CoolingRefusals } from '../credentials/health/key-cooling-refusal.js';
import type { ModelGroupScope } from '../groups/model-group-scope.js';
import { PublicToolTurnTooLargeError } from '../continuation/response-store-limits.js';

export type MemberRefusal = { readonly member: CompiledGroupMember; readonly error: unknown };

/** The same refusal under the public model the caller addressed, such as a ModelGroup alias. */
export function addressedRefusal<T>(error: T, publicModelId: string | undefined): T | CompiledInputModalityRefusal {
  return publicModelId !== undefined && error instanceof CompiledInputModalityRefusal && error.publicModelId !== publicModelId
    ? new CompiledInputModalityRefusal(error.publicReason, publicModelId, error.mediaType, error.scope)
    : error;
}

/**
 * Refusals a ModelGroup walk answers with in place of an unavailable ranking:
 * the walk may still try its reasoning-off ranking, as for NotFound.
 */
const unreadyWalkRefusals = new WeakSet<object>();

export function markUnreadyWalkRefusal<T>(error: T): T {
  if (typeof error === 'object' && error !== null) unreadyWalkRefusals.add(error);
  return error;
}

export function unreadyWalkRefusal(error: unknown): boolean {
  return typeof error === 'object' && error !== null && unreadyWalkRefusals.has(error);
}

/**
 * The refusal a ModelGroup answers with when no candidate can serve: that of
 * the candidate first in authored order, so the answer does not depend on how
 * the strategy ranked the candidates.
 */
export class AuthoredFirstRefusal {
  readonly #authored: readonly CompiledPublicGroup[];
  #first: { readonly index: number; readonly error: unknown } | undefined;

  constructor(authored: readonly CompiledPublicGroup[]) {
    this.#authored = authored;
  }

  note(candidate: CompiledPublicGroup, error: unknown): void {
    const index = this.#authored.indexOf(candidate);
    if (this.#first === undefined || index < this.#first.index) this.#first = { index, error };
  }

  get refused(): { readonly error: unknown } | undefined {
    return this.#first;
  }
}

/** An earlier ModelGroup member's failure, kept beside the failure that ended the walk. */
export interface EarlierWalkFailure {
  readonly model: string;
  readonly error: unknown;
}

const earlierWalkFailures = new WeakMap<object, EarlierWalkFailure>();

/**
 * The fallback-class failure of an earlier member when a later member's own
 * failure, such as a provider 400, ended the walk. The later failure still
 * decides the answer; the earlier one is reported beside it, not hidden.
 */
export function earlierWalkFailure(error: unknown): EarlierWalkFailure | undefined {
  return typeof error === 'object' && error !== null ? earlierWalkFailures.get(error) : undefined;
}

/**
 * What a ModelGroup walk that every candidate failed answers with: the last
 * provider failure, or, when no candidate reached a provider, the authored-first
 * refusal, as admission answers when none admits. A tool turn too large for a
 * candidate's custody record comes first: smaller files would let it serve.
 * Where that refusal is for key cooling, it speaks for every candidate that
 * was refused for it.
 */
export class WalkFailures {
  #lastAttempted: { readonly model: string; readonly error: unknown } | undefined;
  #tooLargeToKeep: { readonly error: unknown } | undefined;
  readonly #refusals: AuthoredFirstRefusal;
  readonly #cooling: CoolingRefusals;
  readonly #handle: CompiledPublicModelGroup;

  constructor(handle: CompiledPublicModelGroup, authored: readonly CompiledPublicGroup[], now: () => number) {
    this.#handle = handle;
    this.#refusals = new AuthoredFirstRefusal(authored);
    this.#cooling = new CoolingRefusals(now);
  }

  record(scope: ModelGroupScope, candidate: CompiledPublicGroup, error: unknown): void {
    if (scope.lastDeployment !== undefined) this.#lastAttempted = { model: candidate.group.publicModelId, error };
    else if (error instanceof PublicToolTurnTooLargeError) this.#tooLargeToKeep ??= { error };
    else {
      this.#refusals.note(candidate, error);
      this.#cooling.note(error);
    }
  }

  /** The failure that ends the walk, carrying the last attempted member's earlier failure. */
  ending(error: unknown): unknown {
    const earlier = this.#lastAttempted;
    if (earlier !== undefined && typeof error === 'object' && error !== null && error !== earlier.error) earlierWalkFailures.set(error, earlier);
    return error;
  }

  surfaced(): unknown {
    const attempted = this.#lastAttempted ?? this.#tooLargeToKeep;
    if (attempted !== undefined) return attempted.error;
    return this.#cooling.surfaced(this.#refusals.refused?.error, this.#handle.publicModelId, `ModelGroup ${this.#handle.modelGroupId}`);
  }
}
