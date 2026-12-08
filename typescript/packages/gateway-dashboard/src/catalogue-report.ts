/** Durable, secret-free account of an installed catalogue adoption. */
export interface CatalogueUpgradeReport {
  readonly id: string;
  readonly source: string;
  readonly target: string;
  readonly timestamp: string;
  readonly backup: string;
  readonly acknowledgedAt: string | null;
  readonly modelsAdded: readonly string[];
  readonly modelsRemoved: readonly string[];
  readonly priceChanges: readonly { readonly endpointId: string; readonly before: unknown; readonly after: unknown }[];
  readonly disabled: readonly { readonly kind: string; readonly id: string; readonly reason: string }[];
  /** This build could not read the replaced catalogue, so the model and price lists are empty. */
  readonly comparisonUnavailable?: true;
  /** Whether the review allowed adoption without a person, and why not. Absent on reports from earlier builds. */
  readonly verdict?: 'automatic' | 'review';
  readonly reasons?: readonly string[];
  /** Each built-in router protocol whose members or ranking changed. */
  readonly routerChanges?: readonly CatalogueRouterChange[];
  /** Behaviour this build retired, replaced in the adopted catalogue. */
  readonly retiredBehaviour?: readonly { readonly shape: string; readonly change: string; readonly retiredBy: string; readonly groupIds: readonly string[] }[];
  /** Catalogue data outside the model rows that changed, by path and record id. */
  readonly dependencyChanges?: readonly { readonly path: string; readonly count: number; readonly ids: readonly string[] }[];
  /** Removed `<model> on <protocol>` addresses that no key's scope names. */
  readonly removedUnscoped?: readonly string[];
  /** What changed for each public model: hosts, prices, limits and capabilities. Absent on reports from earlier builds. */
  readonly modelChanges?: readonly CatalogueModelChange[];
}

/** One public model's change on the protocols it applies to, in words a person reads. */
export interface CatalogueModelChange {
  readonly publicModelId: string;
  readonly clientDialectIds: readonly string[];
  readonly change: 'added' | 'removed' | 'changed';
  readonly details: readonly string[];
}

/** One line per model change, as the check, the recovery page, the log and the dashboard print it. */
export function catalogueChangeLine({ publicModelId, clientDialectIds, change, details }: CatalogueModelChange): string {
  return `${publicModelId} (${clientDialectIds.join(', ')}): ${change}${details.length === 0 ? '' : `: ${details.join('; ')}`}`;
}

/** A changed model whose change none of the compared facts explain, as the description words it. */
export const CATALOGUE_REQUEST_HANDLING_ONLY = 'request handling only';

function isCatalogueModelChanges(value: unknown): value is readonly CatalogueModelChange[] {
  const strings = (entry: unknown): entry is string[] => Array.isArray(entry) && entry.every((item) => typeof item === 'string');
  return Array.isArray(value) && value.every((entry: unknown) => entry !== null && typeof entry === 'object' && !Array.isArray(entry) &&
    typeof (entry as Record<string, unknown>)['publicModelId'] === 'string' && strings((entry as Record<string, unknown>)['clientDialectIds']) &&
    ['added', 'removed', 'changed'].includes((entry as Record<string, unknown>)['change'] as string) && strings((entry as Record<string, unknown>)['details']));
}

/** The described model changes of a review or report, or undefined when the value is not a valid list. */
export function parseCatalogueModelChanges(value: unknown): readonly CatalogueModelChange[] | undefined {
  return isCatalogueModelChanges(value) ? value : undefined;
}

/**
 * The changes a person reads one by one, and the models that changed only in request handling, folded into one
 * list of ids: there can be a hundred of them, each saying the same thing.
 */
export function foldCatalogueChanges(changes: readonly CatalogueModelChange[]): { readonly listed: readonly CatalogueModelChange[]; readonly requestHandlingOnly: readonly string[] } {
  const only = (change: CatalogueModelChange) => change.change === 'changed' && change.details.length === 1 && change.details[0] === CATALOGUE_REQUEST_HANDLING_ONLY;
  // A model with another change listed did not change only in request handling: all its lines stay listed.
  const explained = new Set(changes.filter((change) => !only(change)).map(({ publicModelId }) => publicModelId));
  const folded = (change: CatalogueModelChange) => only(change) && !explained.has(change.publicModelId);
  return { listed: changes.filter((change) => !folded(change)), requestHandlingOnly: [...new Set(changes.filter(folded).map(({ publicModelId }) => publicModelId))] };
}

/** Distinct public models per kind of change. */
export function catalogueChangeCounts(changes: readonly CatalogueModelChange[]): Readonly<Record<CatalogueModelChange['change'], number>> {
  const count = (kind: CatalogueModelChange['change']) => new Set(changes.filter(({ change }) => change === kind).map(({ publicModelId }) => publicModelId)).size;
  return { added: count('added'), changed: count('changed'), removed: count('removed') };
}

/** One router protocol's members and ranking order before and after; null where it did not exist. */
export interface CatalogueRouterChange {
  readonly routerId: string;
  readonly clientDialectId: string;
  readonly before: CatalogueRouterRow | null;
  readonly after: CatalogueRouterRow | null;
}

export interface CatalogueRouterRow {
  readonly members: readonly string[];
  readonly ranking: readonly string[];
}

/** Validate the durable/HTTP report DTO before rendering or carrying it forward. */
export function parseCatalogueReports(value: unknown): readonly CatalogueUpgradeReport[] {
  const object = (entry: unknown): entry is Record<string, unknown> => entry !== null && typeof entry === 'object' && !Array.isArray(entry);
  const strings = (entry: unknown): entry is string[] => Array.isArray(entry) && entry.every((item) => typeof item === 'string');
  const row = (entry: unknown) => entry === null || (object(entry) && strings(entry['members']) && strings(entry['ranking']));
  if (!Array.isArray(value)) throw new Error('invalid catalogue reports');
  for (const report of value) {
    if (!object(report) || !['id', 'source', 'target', 'timestamp', 'backup'].every((key) => typeof report[key] === 'string') ||
      !(report['acknowledgedAt'] === null || typeof report['acknowledgedAt'] === 'string') ||
      !strings(report['modelsAdded']) || !strings(report['modelsRemoved']) ||
      !Array.isArray(report['priceChanges']) || !report['priceChanges'].every((change) => object(change) && typeof change['endpointId'] === 'string' && Object.hasOwn(change, 'before') && Object.hasOwn(change, 'after')) ||
      !Array.isArray(report['disabled']) || !report['disabled'].every((entry) => object(entry) && ['kind', 'id', 'reason'].every((key) => typeof entry[key] === 'string')) ||
      !(report['comparisonUnavailable'] === undefined || report['comparisonUnavailable'] === true) ||
      !(report['verdict'] === undefined || report['verdict'] === 'automatic' || report['verdict'] === 'review') ||
      !(report['reasons'] === undefined || strings(report['reasons'])) ||
      !(report['removedUnscoped'] === undefined || strings(report['removedUnscoped'])) ||
      !(report['modelChanges'] === undefined || isCatalogueModelChanges(report['modelChanges'])) ||
      !(report['routerChanges'] === undefined || (Array.isArray(report['routerChanges']) && report['routerChanges'].every((change) => object(change) &&
        typeof change['routerId'] === 'string' && typeof change['clientDialectId'] === 'string' && [change['before'], change['after']].every(row)))) ||
      !(report['retiredBehaviour'] === undefined || (Array.isArray(report['retiredBehaviour']) && report['retiredBehaviour'].every((entry) => object(entry) &&
        ['shape', 'change', 'retiredBy'].every((key) => typeof entry[key] === 'string') && strings(entry['groupIds'])))) ||
      !(report['dependencyChanges'] === undefined || (Array.isArray(report['dependencyChanges']) && report['dependencyChanges'].every((entry) => object(entry) &&
        typeof entry['path'] === 'string' && typeof entry['count'] === 'number' && strings(entry['ids']))))) {
      throw new Error('invalid catalogue report');
    }
  }
  return value as CatalogueUpgradeReport[];
}
