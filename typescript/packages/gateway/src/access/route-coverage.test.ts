// Every route the standalone root serves under `/control` and
// `/observability` is authorized by the single gate, and every route under
// `/auth` by the auth plane's gate, each from exactly one row of the route
// table, exactly once, whatever order the sub-apps are mounted in. The
// runtime's own order is assembled by `assembleStandaloneApp` itself and every
// other order under its gates (`standaloneGates`), so what is proved here is
// what the standalone server serves.
//
// The enumeration reads the assembled root's own route list, so a handler
// added anywhere without a row fails here: it is reported as uncovered, and
// the gate refuses it at runtime. The only middleware allowed under a gated
// prefix is its gate, registered on the root before any mount. And no GET
// changes anything: a GET carries no CSRF token, so one that wrote would be
// a write any page could trigger. That includes the page Slack sends the
// browser back to from Add to Slack, a static page every write of which
// happens later, on the control plane.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { Hono } from 'hono';
import { SLACK_INSTALL_REDIRECT_PATH } from '@tokedex/gateway-dashboard/alert-slack-install-codes';
import { assembleGatedRoot } from '../control-plane/assemble.js';
import { createDashboardApp } from '../dashboard/serve.js';
import { loadDashboardAssets } from '../runtime/dashboard.js';
import { USER_MANAGEMENT_REVEAL_ROUTES } from '../sentinel-canary.fixtures.js';
import { matchRoute, normalizeRoutePattern, routeCoverage } from './contract/index.js';
import {
  AUTH_GATED_PREFIXES,
  PROJECT_WORKSPACE,
  DEFAULT_MOUNT_ORDER,
  GATED_PREFIXES,
  MASTER_AUTH,
  ORIGIN,
  bearer,
  accessHarness,
  mintManagementKey,
  signIn,
  type AccessHarness,
  type MountName,
} from './control-plane.fixtures.js';

const GATED = GATED_PREFIXES;

const SAMPLE_PARAMS: Readonly<Record<string, string>> = {
  keyId: '01J9ZX0000000000000000ABCD',
  generation: '0',
  workspaceId: PROJECT_WORKSPACE,
};

function permutations<T>(items: readonly T[]): readonly (readonly T[])[] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]));
}

function gated(path: string): boolean {
  return GATED.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

function samplePath(pattern: string): string {
  return pattern.split('/').map((segment) => (segment.startsWith(':') ? SAMPLE_PARAMS[segment.slice(1)] ?? 'x' : segment)).join('/');
}

interface Registered {
  readonly method: string;
  readonly path: string;
}

/** The handlers the root serves under a gated prefix, and the middleware registered there. */
function enumerate(app: Hono): { readonly handlers: readonly Registered[]; readonly middleware: readonly string[] } {
  const handlers = new Map<string, Registered>();
  const middleware: string[] = [];
  for (const route of app.routes) {
    if (!gated(route.path) && !GATED.some((prefix) => route.path === `${prefix}/*`)) continue;
    if (route.method === 'ALL') middleware.push(route.path);
    else handlers.set(`${route.method} ${route.path}`, { method: route.method, path: route.path });
  }
  return { handlers: [...handlers.values()], middleware };
}

// The dashboard's own pages: the only handlers under `/observability` but
// outside its API, so outside the gate.
const DASHBOARD_ROUTES = new Set(createDashboardApp(loadDashboardAssets()).routes.map((route) => `${route.method} ${route.path}`));

/**
 * `fallback`: the disabled observability plane's catch-all, which answers
 * 404 for every API path it does not serve. It is registered under
 * `/observability/v1/*`, behind the gate and after it, and is the only other
 * `ALL` route under `/observability`; a sub-app gate there would be one too.
 */
async function assertEveryRouteGatedOnce(harness: AccessHarness, label: string, fallback = false): Promise<number> {
  const { handlers, middleware } = enumerate(harness.app);
  // The gate, once per gated prefix, and nothing else but the fallback.
  const expected = fallback ? ['/control/*', '/observability/v1/*', '/observability/v1/*'] : ['/control/*', '/observability/v1/*'];
  assert.deepEqual([...middleware].sort(), expected, `${label}: only the root gate is middleware under a gated prefix`);
  const observabilityAll = harness.app.routes.filter((route) => route.method === 'ALL' && route.path.startsWith('/observability'));
  assert.equal(observabilityAll[0]?.handler, harness.plane.gate.middleware, `${label}: the gate runs before anything else under /observability`);
  assert.deepEqual(observabilityAll.filter((route) => !gated(route.path)).map((route) => route.path), [], `${label}: nothing answers every path under /observability outside the gate`);
  const ungated = harness.app.routes.filter((route) => route.path.startsWith('/observability') && !gated(route.path));
  assert.deepEqual(
    ungated.filter((route) => !DASHBOARD_ROUTES.has(`${route.method} ${route.path}`)).map((route) => `${route.method} ${route.path}`),
    [],
    `${label}: nothing but the dashboard's page serves under /observability outside its gated API`,
  );

  const coverage = routeCoverage(harness.plane.table, handlers);
  assert.deepEqual(coverage.uncovered, [], `${label}: a served route has no row`);

  // Every served route that reveals a secret once is in the canary's registry,
  // so the canary lane scans what it reveals.
  const served = new Set(handlers.map((route) => `${route.method} /${normalizeRoutePattern(route.path)}`));
  const revealing = harness.plane.table
    .filter((row) => row.reveals === true && served.has(`${row.method} /${normalizeRoutePattern(row.pattern)}`))
    .map((row) => `${row.method} ${row.pattern}`)
    .sort();
  assert.deepEqual(revealing, USER_MANAGEMENT_REVEAL_ROUTES.map((route) => `${route.method} ${route.pattern}`).sort(), `${label}: the canary registers every served reveal`);

  // A key that may read status and nothing else: most rows refuse it, so no
  // handler with a side effect runs, and every request still meets the gate.
  const { token } = await mintManagementKey(harness, [{ permissions: ['status.read'], scope: {} }]);
  for (const route of handlers) {
    const shape = `${route.method} /${normalizeRoutePattern(route.path)}`;
    const rows = harness.plane.table.filter((row) => `${row.method} /${normalizeRoutePattern(row.pattern)}` === shape);
    assert.equal(rows.length, 1, `${label}: ${shape} resolves to exactly one row`);
    const path = samplePath(route.path);
    assert.equal(matchRoute(harness.plane.table, route.method, path)?.row, rows[0], `${label}: ${route.method} ${path} matches its own row`);

    const before = harness.decisions.length;
    const response = await harness.request(path, { method: route.method, headers: bearer(token), ...(route.method === 'GET' ? {} : { body: '{}' }) });
    await response.arrayBuffer();
    const seen = harness.decisions.slice(before);
    assert.equal(seen.length, 1, `${label}: ${route.method} ${path} met the gate ${seen.length} times`);
    assert.equal(seen[0]?.row, rows[0], `${label}: ${route.method} ${path} was judged by its own row`);
  }
  return handlers.length;
}

/** The same for the `/auth/v1` plane: its own gate, its own rows, once per request. */
async function assertEveryAuthRouteGatedOnce(harness: AccessHarness, label: string): Promise<void> {
  const underAuth = harness.app.routes.filter((route) => route.path === '/auth' || route.path.startsWith('/auth/'));
  assert.deepEqual(underAuth.filter((route) => route.method === 'ALL').map((route) => route.path), AUTH_GATED_PREFIXES.map((prefix) => `${prefix}/*`), `${label}: only the auth gate is middleware under /auth`);
  const handlers = underAuth.filter((route) => route.method !== 'ALL').map((route) => ({ method: route.method, path: route.path }));
  const authTable = harness.plane.table.filter((row) => row.plane === 'auth');
  assert.deepEqual(routeCoverage(authTable, handlers).uncovered, [], `${label}: a served /auth route has no row`);
  assert.deepEqual(handlers.map((route) => `${route.method} ${route.path}`).sort(), authTable.map((row) => `${row.method} ${row.pattern}`).sort(), `${label}: the auth plane serves every /auth row, and nothing else`);

  // Every row: each request meets the auth gate once and is judged by its own row.
  for (const row of authTable) {
    const path = samplePath(row.pattern);
    const before = harness.decisions.length;
    const response = await harness.request(path, {
      method: row.method,
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      ...(row.method === 'GET' ? {} : { body: '{}' }),
    });
    await response.arrayBuffer();
    const seen = harness.decisions.slice(before);
    assert.equal(seen.length, 1, `${label}: ${row.method} ${path} met the auth gate ${seen.length} times`);
    assert.equal(seen[0]?.row, row, `${label}: ${row.method} ${path} was judged by its own row`);
  }
}

describe('route coverage (workspaces)', () => {
  for (const mounts of permutations<MountName>(DEFAULT_MOUNT_ORDER)) {
    it(`gates every control, observability and auth route exactly once when mounted ${mounts.join(', ')}`, async () => {
      const harness = await accessHarness({ mounts });
      try {
        const served = await assertEveryRouteGatedOnce(harness, mounts.join('/'));
        assert.ok(served > 40, `sanity: the enumeration found the routes (${served})`);
        await assertEveryAuthRouteGatedOnce(harness, mounts.join('/'));
      } finally {
        await harness.close();
      }
    });
  }

  it('gates the disabled observability plane the same way', async () => {
    const harness = await accessHarness({ observability: 'disabled' });
    try {
      await assertEveryRouteGatedOnce(harness, 'observability off', true);
      const status = await harness.request('/observability/v1/status', { headers: MASTER_AUTH });
      assert.equal(status.status, 200);
      assert.equal((await harness.request('/observability/v1/traces', { headers: MASTER_AUTH })).status, 404);
      // A stranger learns nothing of the store: the API is gated, and a
      // path outside it is not the plane's to answer.
      assert.equal((await harness.request('/observability/v1/anything')).status, 401);
      for (const path of ['/observability/anything', '/observability/v2/status']) {
        const response = await harness.request(path);
        assert.doesNotMatch(await response.text(), /observability store is disabled/, path);
      }
    } finally {
      await harness.close();
    }
  });
});

describe('route coverage: a route added without a row', () => {
  it('is reported as uncovered, and the gate refuses it', async () => {
    const harness = await accessHarness();
    try {
      const stray = new Hono();
      stray.get('/v1/unlisted', (c) => c.json({ served: true }));
      stray.post('/unlisted-too', (c) => c.json({ served: true }));
      const { handlers } = enumerate(harness.app);
      const root = assembleGatedRoot(
        { state: () => { throw new Error('unused'); }, prepare: () => { throw new Error('unused'); }, activate: () => undefined, apply: () => undefined, fetch: () => new Response(null, { status: 404 }) },
        [{ prefix: '/control', app: stray }],
        [{ middleware: harness.plane.gate.middleware, prefixes: GATED_PREFIXES }],
      );
      const strayRoutes = enumerate(root).handlers;
      assert.deepEqual(routeCoverage(harness.plane.table, [...handlers, ...strayRoutes]).uncovered, ['GET /control/v1/unlisted', 'POST /control/unlisted-too']);
      for (const [method, path] of [['GET', '/control/v1/unlisted'], ['POST', '/control/unlisted-too']] as const) {
        const refused = await root.request(`http://gateway.test${path}`, { method, headers: MASTER_AUTH });
        assert.equal(refused.status, 403, `${method} ${path}`);
      }
    } finally {
      await harness.close();
    }
  });
});

describe('route coverage: every GET is free of side effects', () => {
  it('changes neither the access store nor the journal, whoever asks', async () => {
    const harness = await accessHarness();
    try {
      const master = await signIn(harness, null);
      const { token } = await mintManagementKey(harness, [{ permissions: ['status.read'], scope: {} }]);
      const revision = (await harness.store.revision()).revision;
      const changes = (await harness.journal()).filter((record) => String(record['eventType']).startsWith('control.change.')).length;
      const gets = harness.app.routes
        .filter((route) => route.method === 'GET' && (gated(route.path) || route.path.startsWith('/auth/')))
        // A stream never ends; it is a GET of the same events list.
        .filter((route) => !route.path.endsWith('/events/stream'));
      assert.ok(gets.length > 15, `sanity: the enumeration found the reads (${gets.length})`);
      for (const route of gets) {
        for (const headers of [master, MASTER_AUTH, bearer(token)]) {
          const response = await harness.request(samplePath(route.path), { headers });
          await response.arrayBuffer();
        }
      }
      assert.equal((await harness.store.revision()).revision, revision, 'a GET wrote to the access store');
      assert.equal((await harness.journal()).filter((record) => String(record['eventType']).startsWith('control.change.')).length, changes, 'a GET journaled a change');
    } finally {
      await harness.close();
    }
  });

  it('serves the page Slack sends the browser back to as the static export, writing nothing, signed in or not', async () => {
    const harness = await accessHarness();
    try {
      const master = await signIn(harness, null);
      const revision = (await harness.store.revision()).revision;
      const changes = (await harness.journal()).filter((record) => String(record['eventType']).startsWith('control.change.')).length;
      const code = '1234.5678.landingcode';
      for (const headers of [{}, master]) {
        const response = await harness.request(`${SLACK_INSTALL_REDIRECT_PATH}?code=${code}&state=${'A'.repeat(43)}`, { headers });
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type') ?? '', /^text\/html/);
        assert.equal(response.headers.get('referrer-policy'), 'no-referrer', 'what Slack sent never leaves in a Referer');
        assert.equal(response.headers.get('set-cookie'), null);
        const html = await response.text();
        assert.match(html, /Returning to the gateway/);
        assert.ok(!html.includes(code), 'the page holds no value Slack sent');
      }
      assert.equal((await harness.store.revision()).revision, revision, 'the landing wrote to the access store');
      assert.equal((await harness.journal()).filter((record) => String(record['eventType']).startsWith('control.change.')).length, changes, 'the landing journaled a change');
    } finally {
      await harness.close();
    }
  });
});
