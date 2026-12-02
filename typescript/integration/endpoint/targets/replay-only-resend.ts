// No Worker imports: workspace unit tests load this module without the
// Worker's packed dependencies.

/** The worker target's dev Worker; it resends a dropped POST only when replay-only. */
export function devWorkerOptions<Credentials>({
  credentials,
  port,
  replayOnly = false,
}: {
  credentials: Credentials;
  port: number;
  replayOnly?: boolean;
}) {
  return {
    credentials,
    label: "endpoint-mock",
    // Only this harness, not the developer `local:dev` command: an
    // unexpected exit's stdout banner can be empty, and Wrangler's own
    // debug-level output is the next place a thrown value might surface.
    logLevel: "debug",
    port,
    resendDroppedPost: replayOnly,
  };
}

/**
 * The fixture's whole environment: no inherited provider keys, and the dev
 * proxy's dropped-POST resend only when the provider proxy replays fixtures.
 */
export function fixtureEnvironment({ replayOnly = false } = {}) {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    WRANGLER_SEND_METRICS: "false",
    ...(replayOnly ? { WRANGLER_PROXY_RESEND_DROPPED_POST: "1" } : {}),
  };
}
