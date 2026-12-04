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
