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
}

/** Validate the durable/HTTP report DTO before rendering or carrying it forward. */
export function parseCatalogueReports(value: unknown): readonly CatalogueUpgradeReport[] {
  const object = (entry: unknown): entry is Record<string, unknown> => entry !== null && typeof entry === 'object' && !Array.isArray(entry);
  const strings = (entry: unknown): entry is string[] => Array.isArray(entry) && entry.every((item) => typeof item === 'string');
  if (!Array.isArray(value)) throw new Error('invalid catalogue reports');
  for (const report of value) {
    if (!object(report) || !['id', 'source', 'target', 'timestamp', 'backup'].every((key) => typeof report[key] === 'string') ||
      !(report['acknowledgedAt'] === null || typeof report['acknowledgedAt'] === 'string') ||
      !strings(report['modelsAdded']) || !strings(report['modelsRemoved']) ||
      !Array.isArray(report['priceChanges']) || !report['priceChanges'].every((change) => object(change) && typeof change['endpointId'] === 'string' && Object.hasOwn(change, 'before') && Object.hasOwn(change, 'after')) ||
      !Array.isArray(report['disabled']) || !report['disabled'].every((entry) => object(entry) && ['kind', 'id', 'reason'].every((key) => typeof entry[key] === 'string'))) {
      throw new Error('invalid catalogue report');
    }
  }
  return value as CatalogueUpgradeReport[];
}
