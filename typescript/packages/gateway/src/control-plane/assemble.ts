// Standalone root: one Hono app fronting the data plane and the control plane. The control plane is
// mounted under a prefix (default `/control`); the getting-started dashboard
// (standalone-only — never on the embeddable data-plane app) is mounted on its
// fixed asset paths; everything else is delegated to the controller's CURRENT
// data-plane handler, so a control-plane mutation (which swaps that handler) is
// immediately visible on `/v1/*`. The control + dashboard routes are registered
// before the catch-all so they are never shadowed by it; the dashboard only
// owns fixed paths, so non-dashboard paths still fall through to the data plane.
//
// The gates are registered on this root BEFORE any sub-app is mounted, so they
// run first for every request under them whatever order the sub-apps are
// mounted in. User management's single authorization gate covers the control
// plane and the observability API: `/observability/v1`, where its API lives,
// and not the dashboard's own `/observability` page. The public `/auth/v1`
// plane is mounted at `/auth`, before the dashboard, with a gate of its own
// registered the same way, and the leak report answers its one `/v1` path
// ahead of the data plane. The SCIM plane, where identity providers push their
// people, is mounted at `/scim` with its own gate too.

import { Hono, type MiddlewareHandler } from 'hono';
import { hasGateDecision } from '../access/control-gate.js';
import { UPDATE_HEADER } from '../status/update-check.js';
import type { GatewayController } from './controller.js';

export const DEFAULT_CONTROL_PREFIX = '/control';

export const DEFAULT_OBSERVABILITY_PREFIX = '/observability';

export const AUTH_PREFIX = '/auth';

export const SCIM_PREFIX = '/scim';

export interface StandaloneAppOptions {
  readonly controlPrefix?: string;
  readonly observabilityPrefix?: string;
  // The dashboard sub-app (built by the runtime, which owns the fs read).
  // Omitted in tests that exercise only the data/control planes.
  readonly dashboard?: Hono;
  // The observability read plane (`/observability/v1/*`), present only when the
  // embedded store is enabled. Like control, registered before the catch-all.
  readonly observability?: Hono;
  // User management's single gate, one middleware for both gated planes.
  readonly gate: MiddlewareHandler;
  // User management's `/auth/v1` plane and its own gate.
  readonly auth: { readonly app: Hono; readonly gate: MiddlewareHandler };
  // The SCIM plane (`/scim/v2/<providerId>`) and its own gate.
  readonly scim: { readonly app: Hono; readonly gate: MiddlewareHandler };
  // User management's `POST /v1/keys/report-compromised`, which authenticates
  // nothing (possession of the reported key is its authority), registered at
  // its absolute path before the data-plane catch-all.
  readonly leakReport: Hono;
  // The `Tokedex-Update` value while a newer release is out, sent only on
  // control-plane responses the gate authorized; never on model requests.
  readonly updateNotice?: () => string | undefined;
}

export interface StandaloneMount {
  readonly prefix: string;
  readonly app: Hono;
}

/** Middleware registered on the root for each prefix (`<prefix>/*` matches the bare prefix too). */
export interface GateMount {
  readonly middleware: MiddlewareHandler;
  readonly prefixes: readonly string[];
}

/**
 * The root with the gates first and the sub-apps in the order given. The
 * standalone runtime mounts control, auth, dashboard, then observability; the
 * route coverage test permutes that order to prove authorization does not
 * depend on it.
 */
export function assembleGatedRoot(
  controller: GatewayController,
  mounts: readonly StandaloneMount[],
  gates: readonly GateMount[] = [],
): Hono {
  const root = new Hono();
  for (const gate of gates) {
    for (const prefix of gate.prefixes) root.use(`${prefix}/*`, gate.middleware);
  }
  for (const mount of mounts) root.route(mount.prefix, mount.app);
  root.all('*', (c) => controller.fetch(c.req.raw));
  return root;
}

/**
 * Where the standalone root registers its gates. The route coverage test
 * permutes the mounts under exactly these, so the prefixes it proves are the
 * runtime's own.
 */
export function standaloneGates(options: Pick<StandaloneAppOptions, 'controlPrefix' | 'observabilityPrefix' | 'gate' | 'auth' | 'scim'>): readonly GateMount[] {
  const controlPrefix = options.controlPrefix ?? DEFAULT_CONTROL_PREFIX;
  const observabilityPrefix = options.observabilityPrefix ?? DEFAULT_OBSERVABILITY_PREFIX;
  return [
    { middleware: options.gate, prefixes: [controlPrefix, `${observabilityPrefix}/v1`] },
    { middleware: options.auth.gate, prefixes: [AUTH_PREFIX] },
    { middleware: options.scim.gate, prefixes: [SCIM_PREFIX] },
  ];
}

export function assembleStandaloneApp(
  controller: GatewayController,
  controlPlane: Hono,
  options: StandaloneAppOptions
): Hono {
  const controlPrefix = options.controlPrefix ?? DEFAULT_CONTROL_PREFIX;
  const observabilityPrefix = options.observabilityPrefix ?? DEFAULT_OBSERVABILITY_PREFIX;
  const mounts: StandaloneMount[] = [{ prefix: controlPrefix, app: controlPlane }, { prefix: AUTH_PREFIX, app: options.auth.app }, { prefix: SCIM_PREFIX, app: options.scim.app }];
  if (options.dashboard !== undefined) mounts.push({ prefix: '/', app: options.dashboard });
  if (options.observability !== undefined) mounts.push({ prefix: observabilityPrefix, app: options.observability });
  mounts.push({ prefix: '/', app: options.leakReport });
  const updateNotice = options.updateNotice;
  const notices: GateMount[] = updateNotice === undefined ? [] : [{
    prefixes: [controlPrefix],
    middleware: async (c, next) => {
      await next();
      const value = updateNotice();
      if (value !== undefined && hasGateDecision(c)) c.header(UPDATE_HEADER, value);
    },
  }];
  return assembleGatedRoot(controller, mounts, [...standaloneGates(options), ...notices]);
}
