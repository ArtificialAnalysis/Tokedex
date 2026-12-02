// When each key generation was last used, kept coarse so the request path
// pays a map lookup and the store a write per key per half-minute at most.
//
// The request path calls `record` through `AccessAuthority.usage`: O(1), and
// it never throws. An entry moves only when the use is more than a minute
// newer than the one already noted, which is all the grace UI ("old secret
// last used 3 min ago") and the idle filter need. The flusher drains the
// noted uses into `KeyUsageStore.touch`, a max-merge, every 30 seconds and at
// shutdown; a failed flush is logged and its entries retried with the next,
// and nothing about it ever reaches a request.

import type { KeyUsageEntry, KeyUsageStore } from '@tokedex/ports';
import { describeError, iso, type KeyUsageRecorder } from './contract/index.js';

export const USAGE_GRANULARITY_MS = 60_000;
export const USAGE_FLUSH_INTERVAL_MS = 30_000;

interface NotedUse {
  readonly keyId: string;
  readonly generation: number;
  readonly atMs: number;
}

export interface CoarseUsageRecorder extends KeyUsageRecorder {
  /** Uses noted since the last drain, removed from the recorder. */
  drain(nowMs: number): readonly KeyUsageEntry[];
  /** Put back uses a failed flush could not write, unless newer ones were noted meanwhile. */
  restore(entries: readonly KeyUsageEntry[]): void;
}

export function createCoarseUsageRecorder(): CoarseUsageRecorder {
  const noted = new Map<string, number>();
  const pending = new Map<string, NotedUse>();
  return {
    record(keyId, generation, nowMs) {
      try {
        const id = `${keyId}:${generation}`;
        const previous = noted.get(id);
        if (previous !== undefined && nowMs - previous <= USAGE_GRANULARITY_MS) return;
        noted.set(id, nowMs);
        pending.set(id, { keyId, generation, atMs: nowMs });
      } catch {
        // Noting a use must never fail the request that made it.
      }
    },
    drain(nowMs) {
      const entries = [...pending.values()].map((use) => ({ keyId: use.keyId, generation: use.generation, lastUsedAt: iso(use.atMs) }));
      pending.clear();
      // A use older than the granularity would be noted again anyway, so its
      // marker can go: the map stays the size of the recently used keys.
      for (const [id, atMs] of noted) {
        if (nowMs - atMs > USAGE_GRANULARITY_MS) noted.delete(id);
      }
      return entries;
    },
    restore(entries) {
      for (const entry of entries) {
        const id = `${entry.keyId}:${entry.generation}`;
        if (!pending.has(id)) pending.set(id, { keyId: entry.keyId, generation: entry.generation, atMs: Date.parse(entry.lastUsedAt) });
      }
    },
  };
}

export interface UsageFlusher {
  flush(): Promise<void>;
  /** Stops the timer and writes what is left. */
  stop(): Promise<void>;
}

export interface UsageFlusherOptions {
  readonly recorder: CoarseUsageRecorder;
  readonly store: KeyUsageStore;
  readonly intervalMs?: number;
  readonly now?: () => number;
  readonly warn?: (message: string) => void;
}

export function startUsageFlusher(options: UsageFlusherOptions): UsageFlusher {
  const now = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  let running: Promise<void> | undefined;

  function flush(): Promise<void> {
    // One flush at a time; a tick that finds one running waits for it rather
    // than writing the same entries twice.
    running ??= (async () => {
      const entries = options.recorder.drain(now());
      if (entries.length === 0) return;
      try {
        await options.store.touch(entries);
      } catch (error) {
        options.recorder.restore(entries);
        warn(`[tokedex] could not record access key last use (${entries.length} key(s)); retrying with the next flush: ${describeError(error)}`);
      }
    })().finally(() => {
      running = undefined;
    });
    return running;
  }

  const timer = setInterval(() => void flush(), options.intervalMs ?? USAGE_FLUSH_INTERVAL_MS);
  timer.unref?.();
  return {
    flush,
    async stop() {
      clearInterval(timer);
      // A flush already running drained before the latest uses were noted.
      await flush();
      await flush();
    },
  };
}
