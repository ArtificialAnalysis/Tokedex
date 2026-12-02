// The provider key cooling store. Selection reads it through `snapshot`, and
// writes it only through `attemptKey`: a request that picks a provider key for
// its next attempt may claim that key's recovery trial, and reports the
// attempt's outcome, which may cool the key. A trial claim is local to this
// replica, is never a cooldown expiry and is never published. Replica sync
// only shares provider key cooldown expiries.
import type { RouterErrorData } from '@tokedex/core';
import { keyFailureScope } from './failure-scope.js';
import { KEY_COOLDOWN_POLICY } from './key-cooldown-policy.js';
import type { KeyScopeHealth, HealthSnapshot } from './types.js';
import type { HealthReplicationOptions, RemoteKeyCooldown, ReplicaKeyCooldown } from './health-state.js';

/**
 * One provider key a request picked for its next attempt on one deployment.
 * Every id is opaque to the tracker. The caller builds the two key ids from
 * the key's id and health generation, so a replaced or re-enabled key starts
 * with no state.
 */
export interface KeyPick {
  /** The key across every deployment of its credential slot. */
  readonly slot: string;
  /** The key on this deployment. */
  readonly route: string;
  /** False for a pinned request and for a count: they claim no trial and are never refused. */
  readonly claims: boolean;
}

/**
 * Reports what happened to the attempt and releases every trial it holds.
 * Without an argument the attempt ended with nothing to say about the key.
 * A stream reports success at its first chunk and may report a failure later.
 */
export type KeyAttempt = (outcome?: { readonly ok: true } | { readonly error: RouterErrorData }) => void;

export interface HealthTracker {
  // The selection read-model: each provider key scope's cooldown and trial,
  // RESOLVED against `now()` at call time.
  snapshot(): HealthSnapshot;
  // The one write selection makes. Call it when a request picks a provider key
  // for its next attempt, in the same synchronous step as the call into the
  // provider client. It claims every recovery trial the pick awaits and
  // returns the function the attempt reports through. Undefined refuses the
  // pick: another attempt holds a trial this one would have claimed, and
  // nothing was claimed.
  attemptKey(pick: KeyPick): KeyAttempt | undefined;
  /** Stop the replication timer, if any. Idempotent. */
  close(): void;
}

export interface HealthTrackerDeps {
  readonly limits?: {
    // A memory bound, not routing policy. Above it the provider key state
    // written longest ago is forgotten, which makes a key that was cooling
    // usable again before its cooldown ends.
    readonly maxKeyScopes?: number;
  };
  // Injectable clock (ms). Tests advance it to drive cooldown elapse
  // deterministically; production passes Date.now. A host gives the engine
  // and its tracker one clock: the engine compares the expiries it reads here
  // with its own time.
  readonly now?: () => number;
  /**
   * Fleet replication (see `health-state.ts`). The local record stays
   * authoritative and synchronous; the provider key cooldowns the other
   * replicas report are folded into the selection snapshot.
   */
  readonly replication?: HealthReplicationOptions;
}

const DEFAULT_REPLICATION_INTERVAL_MS = 250;
const DEFAULT_STALE_AFTER_INTERVALS = 10;

// A provider key at one scope: across its slot, or on one deployment.
interface KeyScopeRecord {
  // This replica's cooldown. It is kept after it ends: the scope then awaits its trial.
  until?: number;
  // Whether the step set that cooldown, so that a refused trial after it doubles the step.
  byStep: boolean;
  stepMs: number;
  // An attempt holding the trial has met a rate limit since the cooldown ended: the next refusal does not double.
  rateLimited: boolean;
  // The attempt holding the trial.
  holder?: object;
  // When a trial last succeeded here. A cooldown another replica still reports that had ended by then is settled on this replica.
  clearedAt?: number;
}

export function createHealthTracker(deps: HealthTrackerDeps = {}): HealthTracker {
  const now = deps.now ?? Date.now;
  const keyScopes = new Map<string, KeyScopeRecord>();
  const maxKeyScopes = deps.limits?.maxKeyScopes ?? 4_096;
  if (!Number.isInteger(maxKeyScopes) || maxKeyScopes < 1) throw new RangeError('maxKeyScopes must be a positive integer');

  // --- replication ------------------------------------------------------------
  // What the other replicas last told us, refreshed on the timer below. An
  // absent entry means no other replica reports a cooldown for that key
  // scope. A failed round trip keeps the previous view until it goes stale.
  const replication = deps.replication;
  let remote: ReadonlyMap<string, RemoteKeyCooldown> = new Map();
  let remoteAt: number | undefined;
  let syncing = false;
  let warnedAt: number | undefined;
  const intervalMs = replication?.intervalMs ?? DEFAULT_REPLICATION_INTERVAL_MS;
  const staleAfterMs = intervalMs * (replication?.staleAfterIntervals ?? DEFAULT_STALE_AFTER_INTERVALS);
  const warnReplication = (message: string, error: unknown): void => {
    const at = now();
    // One warning per stale window, not one per failed tick.
    if (warnedAt !== undefined && at - warnedAt < staleAfterMs) return;
    warnedAt = at;
    (replication?.warn ?? ((text: string, cause: unknown) => console.warn(text, cause)))(message, error);
  };
  const remoteOf = (id: string): RemoteKeyCooldown | undefined => {
    if (remoteAt === undefined || now() - remoteAt > staleAfterMs) return undefined;
    return remote.get(id);
  };
  async function sync(): Promise<void> {
    if (replication === undefined || syncing) return;
    syncing = true;
    try {
      const at = now();
      // Only a key's cooldown expiry is shared: its step, its trial and its rate-limit mark stay here.
      const view: Record<string, ReplicaKeyCooldown> = {};
      for (const [id, rec] of keyScopes) if (rec.until !== undefined) view[id] = { cooledDownUntil: rec.until };
      await replication.store.publish(replication.replicaId, view, at);
      remote = await replication.store.fetch(replication.replicaId, at);
      remoteAt = at;
    } catch (error) {
      warnReplication('[tokedex] health replication round trip failed; selecting on per-replica state until it recovers', error);
    } finally {
      syncing = false;
    }
  }
  let timer: ReturnType<typeof setInterval> | undefined;
  if (replication !== undefined) {
    timer = setInterval(() => void sync(), intervalMs);
    timer.unref?.();
  }

  // Every write to a key's state goes through this, so the state written longest ago is the first forgotten.
  function keyScopeFor(id: string): KeyScopeRecord {
    const rec = keyScopes.get(id) ?? { byStep: false, stepMs: KEY_COOLDOWN_POLICY.refusalStepMs, rateLimited: false };
    keyScopes.delete(id);
    keyScopes.set(id, rec);
    if (keyScopes.size > maxKeyScopes) keyScopes.delete(keyScopes.keys().next().value!);
    return rec;
  }
  // The cooldown another replica still reports for a key scope, unless a trial here has succeeded since it ended.
  function learnedUntil(id: string, rec: KeyScopeRecord | undefined): number | undefined {
    const learned = remoteOf(id)?.cooledDownUntil;
    return learned === undefined || (rec?.clearedAt !== undefined && learned <= rec.clearedAt) ? undefined : learned;
  }
  // When a key scope's cooldown ends or ended: the later of this replica's own and a learned one. Undefined: it never cooled, or a trial settled it.
  function keyCooldownEnd(id: string, rec: KeyScopeRecord | undefined): number | undefined {
    return Math.max(rec?.until ?? 0, learnedUntil(id, rec) ?? 0) || undefined;
  }

  const tracker: HealthTracker = {
    snapshot() {
      const at = now();
      return {
        get(id: string): KeyScopeHealth | undefined {
          const scope = keyScopes.get(id);
          const until = keyCooldownEnd(id, scope);
          if (scope === undefined && until === undefined) return undefined;
          // A key whose trial another attempt holds is passed over like a cooling one.
          const trialHeld = scope?.holder !== undefined;
          return {
            cooledDown: trialHeld || (until !== undefined && at < until),
            ...(until !== undefined ? { cooledDownUntil: until } : {}),
            ...(trialHeld ? { trialHeld } : {}),
          };
        },
      };
    },

    attemptKey(pick) {
      const scopes = [pick.slot, pick.route];
      const attempt = {};
      // The scopes this attempt is the trial of whose cooldown, just ended, this replica's own step set.
      const stepSet = new Set<string>();
      if (pick.claims) {
        const pickedAt = now();
        const awaited = scopes.filter((id) => {
          const until = keyCooldownEnd(id, keyScopes.get(id));
          return until !== undefined && pickedAt >= until;
        });
        // A held trial refuses the pick whatever is known of the cooldown it is of.
        if (scopes.some((id) => keyScopes.get(id)?.holder !== undefined)) return undefined;
        for (const id of awaited) {
          const known = keyScopes.get(id);
          // Where this replica's cooldown and a learned one overlap, the later one just ended; on a tie it is its own.
          if (known?.until !== undefined && known.byStep && known.until >= (learnedUntil(id, known) ?? 0)) stepSet.add(id);
          keyScopeFor(id).holder = attempt;
        }
      }
      const holds = (id: string): boolean => keyScopes.get(id)?.holder === attempt;
      // Until a trial succeeds, a scope that has cooled changes only through its trial: while one is held, through
      // no other attempt, though another replica has stopped reporting the cooldown the trial is of.
      const decides = (id: string): boolean => {
        const known = keyScopes.get(id);
        return known?.holder === undefined ? keyCooldownEnd(id, known) === undefined : known.holder === attempt;
      };
      return (outcome) => {
        const at = now();
        const held = scopes.filter(holds);
        if (outcome !== undefined && 'ok' in outcome) {
          // A success settles each trial it holds: that scope's state starts over.
          for (const id of held) {
            keyScopes.delete(id);
            keyScopeFor(id).clearedAt = at;
          }
        } else if (outcome !== undefined) {
          const failure = keyFailureScope(outcome.error);
          if (failure === 'rate-limit') {
            // A rate limit is not a refusal: it holds back the next doubling of each trial it interrupts and changes no step.
            for (const id of held) keyScopeFor(id).rateLimited = true;
            // Only a provider's retry-after cools the key, on this deployment, for at most the cap.
            const retryAfterMs = outcome.error.kind === 'Provider' ? outcome.error.retryAfterMs : undefined;
            if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0 && decides(pick.route)) {
              const rec = keyScopeFor(pick.route);
              rec.until = at + Math.min(retryAfterMs, KEY_COOLDOWN_POLICY.retryAfterCapMs);
              rec.byStep = false;
            }
          } else if (failure !== undefined) {
            const id = failure === 'slot' ? pick.slot : pick.route;
            if (decides(id)) {
              const doubles = holds(id) && stepSet.has(id);
              const rec = keyScopeFor(id);
              if (doubles && !rec.rateLimited) rec.stepMs = Math.min(rec.stepMs * KEY_COOLDOWN_POLICY.refusalStepFactor, KEY_COOLDOWN_POLICY.refusalStepCapMs);
              rec.until = at + rec.stepMs;
              rec.byStep = true;
              rec.rateLimited = false;
            }
          }
        }
        for (const id of held) if (holds(id)) delete keyScopeFor(id).holder;
      };
    },

    close() {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    },
  };
  return tracker;
}
