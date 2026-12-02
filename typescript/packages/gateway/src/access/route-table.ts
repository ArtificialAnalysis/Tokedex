// The one table the gates enforce: the foundation's rows, the workspaces
// rows and the spend-alert rows. A test checks it as a whole
// (`routeTableProblems`), so a row that clashes with another group's fails CI
// rather than shadowing it, and a coverage test holds every registered
// handler to a row.

import { SPEND_ALERT_ROUTE_ROWS } from './alerts/route-rows.js';
import { FOUNDATION_ROUTE_ROWS, type RouteRow } from './contract/index.js';
import { WORKSPACE_ROUTE_ROWS } from './workspaces/route-rows.js';

export const ROUTE_TABLE: readonly RouteRow[] = [...FOUNDATION_ROUTE_ROWS, ...WORKSPACE_ROUTE_ROWS, ...SPEND_ALERT_ROUTE_ROWS,
  { method: 'POST', pattern: '/control/v1/qualification-device/start', plane: 'control', access: 'public' },
  { method: 'POST', pattern: '/control/v1/qualification-device/redeem', plane: 'control', access: 'public' },
  { method: 'POST', pattern: '/control/v1/cli-sign-in/start', plane: 'control', access: 'public' },
  { method: 'POST', pattern: '/control/v1/cli-sign-in/redeem', plane: 'control', access: 'public' },
];

/** Every route template the table declares: the only thing a journaled denial may name. */
export const ROUTE_TEMPLATES: ReadonlySet<string> = new Set(ROUTE_TABLE.map((row) => row.pattern));
