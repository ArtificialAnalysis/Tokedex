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

/**
 * The routes only the recovery listener serves, while the gateway is stopped for a catalogue review. They are not
 * table rows, because the gates never serve them; their refusals are journaled under these names.
 */
const RECOVERY_ROUTE_TEMPLATES = ['/recovery/v1/review', '/recovery/v1/approve'] as const;

/** Every route template the table declares, and the recovery listener's: the only thing a journaled denial may name. */
export const ROUTE_TEMPLATES: ReadonlySet<string> = new Set([...ROUTE_TABLE.map((row) => row.pattern), ...RECOVERY_ROUTE_TEMPLATES]);
