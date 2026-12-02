/** Fits inside the healthcheck command's two-second HTTP deadline. */
export const BACKEND_READINESS_TIMEOUT_MS = 1_000;

export interface BackendProbe {
  readonly name: 'postgres' | 'redis';
  /** Aborting must close the probe's connection, including while connecting. */
  readonly check: (signal: AbortSignal) => Promise<void>;
}

/**
 * Only concurrent callers share work. A completed result is never cached, and
 * every check owns connections that its deadline can close without affecting
 * admitted requests or leaving queued commands behind after an outage.
 */
export function createBackendReadiness(probes: readonly BackendProbe[], timeoutMs = BACKEND_READINESS_TIMEOUT_MS): () => Promise<readonly string[]> {
  let pending: Promise<readonly string[]> | undefined;
  const check = (probe: BackendProbe): Promise<boolean> => new Promise((resolve) => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
      resolve(false);
    }, timeoutMs);
    void Promise.resolve().then(() => probe.check(controller.signal)).then(
      () => { clearTimeout(timer); resolve(true); },
      () => { clearTimeout(timer); resolve(false); },
    );
  });
  return () => {
    pending ??= Promise.all(probes.map(check)).then((available) => probes.filter((_, index) => !available[index]).map((probe) => probe.name)).finally(() => {
      pending = undefined;
    });
    return pending;
  };
}
