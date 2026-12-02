import type { Hono } from 'hono';
import type { EnvSource } from '@tokedex/engine';

// Release identity and readiness for a Node gateway. The host composition
// supplies required state-backend probes; embedded apps need only construct
// successfully and validate their configuration.

export interface ReleaseIdentity {
  readonly environment: string;
  readonly commit_sha?: string;
}

const ENVIRONMENT_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const COMMIT_SHA = /^[0-9a-f]{40}$/;

export function releaseIdentity(env: EnvSource): ReleaseIdentity {
  const environment = env['TOKEDEX_ENVIRONMENT'];
  const commit = env['TOKEDEX_COMMIT_SHA'];
  return {
    environment: environment !== undefined && ENVIRONMENT_NAME.test(environment) ? environment : 'local',
    ...(commit !== undefined && COMMIT_SHA.test(commit) ? { commit_sha: commit } : {}),
  };
}

export interface StatusRouteDeps {
  readonly release: ReleaseIdentity;
  /** Fresh, bounded host checks: what keeps this gateway from being ready, by name only (readiness is unauthenticated). */
  readonly readiness?: () => Promise<readonly string[]>;
  /** The capabilities document, when this gateway serves a catalogue. */
  readonly capabilities?: {
    /** Throws the gateway's own error when the caller is not authenticated. */
    readonly authenticate: (authorization: string | undefined) => void;
    readonly document: () => Record<string, unknown>;
  };
  /**
   * Components serving in a reduced state, by name only (readiness is
   * unauthenticated). The gateway stays ready: reviewed serving is unaffected.
   */
  readonly degraded?: () => readonly string[];
}

export const SERVICE_NAME = 'tokedex';

export function registerStatusRoutes(app: Hono, deps: StatusRouteDeps): void {
  app.get('/healthz', (c) => c.json({ ok: true, service: SERVICE_NAME }));
  app.get('/readyz', async (c) => {
    const unavailable = await deps.readiness?.() ?? [];
    const degraded = deps.degraded?.() ?? [];
    return c.json({ ok: unavailable.length === 0, release: deps.release, service: SERVICE_NAME,
      ...(degraded.length === 0 ? {} : { degraded: [...degraded] }),
      ...(unavailable.length === 0 ? {} : { unavailable: [...unavailable] }),
    }, unavailable.length === 0 ? 200 : 503, { 'Cache-Control': 'no-store' });
  });
  app.get('/version', (c) => c.json({ release: deps.release, service: SERVICE_NAME }));
  if (deps.capabilities !== undefined) {
    const capabilities = deps.capabilities;
    // The deployment inventory is authenticated discovery, like `/v1/models`.
    app.get('/v1/router/capabilities', (c) => {
      capabilities.authenticate(c.req.header('authorization'));
      return c.json(capabilities.document());
    });
  }
}
