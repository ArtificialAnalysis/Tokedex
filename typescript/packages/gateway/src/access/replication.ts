// Following other replicas' access writes. Only a shared store (Postgres)
// needs it: an embedded store has one writer, this process, whose commits swap
// the snapshot as they land.
//
// Every poll reads the store revision and, when it moved, applies the change
// log since the model's revision; a log that no longer reaches back that far,
// or a different store id (the database was replaced), reloads everything. A
// poll runs inside the access serialiser, so it never interleaves with a local
// mutation planning on the same snapshot. A failed poll keeps serving the last
// snapshot: revocations elsewhere then wait for the next good poll, which is
// the propagation bound `snapshotAgeMs` reports. The failure is warned once,
// and the recovery once.
//
// A poll asked for while another runs joins it, which is all the timer needs.
// A catch-up must bring in every commit made before it was asked for, which a
// running poll that has already read the store revision may miss, so it waits
// for a poll that starts reading after it; every catch-up asked for meanwhile
// waits for that same one.

import type { AccessService } from './service.js';

export interface AccessReplication {
  /** How long ago the snapshot last matched the store. */
  snapshotAgeMs(): number;
  /** One poll, serialised with local mutations; resolves when it finishes, successful or not. */
  poll(): Promise<void>;
  /**
   * A poll that reads the store after this call, so a good one leaves the
   * model holding every commit made before it; resolves when it finishes,
   * successful or not.
   */
  catchUp(): Promise<void>;
  stop(): void;
}

export interface AccessReplicationOptions {
  readonly service: AccessService;
  /** 0 starts no timer: every poll is one the caller drives, through `poll()` or `catchUp()`. */
  readonly intervalMs: number;
  readonly now?: () => number;
  readonly warn?: (message: string) => void;
}

interface RunningPoll {
  readonly done: Promise<void>;
  /** Whether it has begun reading the store, which it does once the serialiser lets it. */
  readonly progress: { reading: boolean };
}

export function startAccessReplication(options: AccessReplicationOptions): AccessReplication {
  const { service } = options;
  const now = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  let failing = false;
  let running: RunningPoll | undefined;
  // The one poll queued behind a running poll that had already begun reading.
  let following: Promise<void> | undefined;

  function start(): Promise<void> {
    const progress = { reading: false };
    const done = service.serialiser
      .run(() => {
        progress.reading = true;
        return service.refreshUnserialized();
      })
      .then(
        () => {
          if (failing) warn('[tokedex] access store replication resumed');
          failing = false;
        },
        (error: unknown) => {
          if (!failing) {
            warn(`[tokedex] access store replication poll failed; serving the last access snapshot until it recovers: ${error instanceof Error ? error.message : String(error)}`);
          }
          failing = true;
        },
      )
      .finally(() => {
        running = undefined;
      });
    running = { done, progress };
    return done;
  }

  function poll(): Promise<void> {
    return running?.done ?? start();
  }

  function catchUp(): Promise<void> {
    // A poll still waiting for the serialiser reads the store after this call.
    if (running === undefined || !running.progress.reading) return poll();
    following ??= running.done.then(() => {
      following = undefined;
      return poll();
    });
    return following;
  }

  const timer = options.intervalMs > 0 ? setInterval(() => void poll(), options.intervalMs) : undefined;
  timer?.unref?.();
  return {
    snapshotAgeMs: () => Math.max(0, now() - service.syncedAt()),
    poll,
    catchUp,
    stop() {
      if (timer !== undefined) clearInterval(timer);
    },
  };
}
