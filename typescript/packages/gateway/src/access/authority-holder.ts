// The one reference the gateway reads the access snapshot through. The
// standalone runtime creates it once and hands the same object to every app
// build, so a configuration rebuild never replaces it and
// a key mutation never rebuilds an app: it swaps the snapshot here and the next
// request sees it.

import type { AccessAuthorityHolder, AccessSnapshot, KeyUsageRecorder } from './contract/index.js';

export function createAccessAuthorityHolder<S>(initial: AccessSnapshot<S>, usage?: KeyUsageRecorder): AccessAuthorityHolder<S> {
  let current = initial;
  return Object.freeze({
    current: () => current,
    ...(usage === undefined ? {} : { usage }),
    swap(next: AccessSnapshot<S>) {
      current = next;
    },
  });
}
