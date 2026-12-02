// The health replication port. The in-process tracker stays authoritative
// and synchronous for selection; when a fleet runs more than one replica,
// each replica publishes the provider key cooldowns it holds on a timer and
// reads the others' back, and the selection snapshot folds them in. Only a
// cooldown's expiry is shared: each replica runs its own recovery trial.
//
// Nothing in the request path awaits the store: publish and fetch run on an
// unreferenced timer, a failed round trip degrades to per-replica state with
// a rate-limited warning, and a replica that stops publishing ages out.

/** One replica's cooldown of one provider key scope, as published. */
export interface ReplicaKeyCooldown {
  readonly cooledDownUntil: number;
}

/** The other replicas' cooldowns of one provider key scope, merged by the store. */
export interface RemoteKeyCooldown {
  /** The latest cooldown expiry any other replica holds. */
  readonly cooledDownUntil: number;
}

export interface HealthStateStore {
  /** Replace this replica's published view. Milliseconds since the epoch. */
  publish(replicaId: string, view: Readonly<Record<string, ReplicaKeyCooldown>>, at: number): Promise<void>;
  /** Every OTHER live replica's view, merged per key scope. */
  fetch(excludeReplicaId: string, at: number): Promise<ReadonlyMap<string, RemoteKeyCooldown>>;
  close?(): Promise<void>;
}

export interface HealthReplicationOptions {
  readonly store: HealthStateStore;
  readonly replicaId: string;
  /** Publish-and-fetch cadence; default 250 ms. */
  readonly intervalMs?: number;
  /** A replica silent for this many intervals is dropped; default 10. */
  readonly staleAfterIntervals?: number;
  readonly warn?: (message: string, error: unknown) => void;
}

interface PublishedView {
  readonly at: number;
  readonly view: Readonly<Record<string, ReplicaKeyCooldown>>;
}

/**
 * Merge several replicas' cooldowns of one key scope the way every backend
 * must: the latest expiry. No views report no cooldown.
 */
export function mergeReplicaViews(views: ReadonlyArray<ReplicaKeyCooldown>): RemoteKeyCooldown | undefined {
  return views.length === 0 ? undefined : { cooledDownUntil: Math.max(...views.map((view) => view.cooledDownUntil)) };
}

export interface InMemoryHealthStateOptions {
  /** Views older than this are dropped from `fetch`; default 2.5 s. */
  readonly staleAfterMs?: number;
}

/**
 * The reference store: one map shared by every tracker in the process, so
 * two trackers built over it behave like two replicas.
 */
export function createInMemoryHealthStateStore(options: InMemoryHealthStateOptions = {}): HealthStateStore {
  const staleAfterMs = options.staleAfterMs ?? 2_500;
  const views = new Map<string, PublishedView>();
  return {
    async publish(replicaId, view, at) {
      views.set(replicaId, { at, view });
    },
    async fetch(excludeReplicaId, at) {
      const perScope = new Map<string, ReplicaKeyCooldown[]>();
      for (const [replicaId, published] of views) {
        if (replicaId === excludeReplicaId || at - published.at > staleAfterMs) continue;
        for (const [id, cooldown] of Object.entries(published.view)) {
          const list = perScope.get(id) ?? [];
          list.push(cooldown);
          perScope.set(id, list);
        }
      }
      const merged = new Map<string, RemoteKeyCooldown>();
      for (const [id, list] of perScope) {
        const cooldown = mergeReplicaViews(list);
        if (cooldown !== undefined) merged.set(id, cooldown);
      }
      return merged;
    },
  };
}
