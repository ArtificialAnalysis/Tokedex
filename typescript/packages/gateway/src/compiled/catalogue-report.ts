import { isDeepStrictEqual } from 'node:util';
import { GatewayError } from '@tokedex/engine';
import type { CatalogueUpgradeReport } from '@tokedex/gateway-dashboard/client';
import type { CompiledGatewayAuthoring } from './authoring.js';
import { authoringDigest } from './admin-configuration.js';
import { disabledAdminEntries, type AdminInstalledAuthority } from './admin-lifecycle.js';
import type { StoreState } from '../config/store-state.js';
import { CatalogueArtifactSchema } from '@tokedex/provider-configuration';
import { ModelMetadataArtifactSchema } from '@tokedex/provider-configuration/model-metadata';

/** Compare sealed catalogue facts, never runtime-maintained model or price tables. */
export function catalogueUpgradeReport(before: CompiledGatewayAuthoring, after: CompiledGatewayAuthoring, state: StoreState,
  facts: Pick<CatalogueUpgradeReport, 'id' | 'backup' | 'timestamp'>, installed: Pick<AdminInstalledAuthority, 'memberRoots' | 'admit' | 'detachedRouters'>): CatalogueUpgradeReport {
  const oldModels = new Set(CatalogueArtifactSchema.parse(before.catalogue).models.map((model) => model.modelId));
  const newModels = new Set(CatalogueArtifactSchema.parse(after.catalogue).models.map((model) => model.modelId));
  const prices = (authoring: CompiledGatewayAuthoring) => {
    const metadata = authoring.modelMetadata === undefined ? undefined : ModelMetadataArtifactSchema.parse(authoring.modelMetadata);
    return new Map((metadata?.endpoints ?? []).map((endpoint) => [endpoint.endpointId, {
      unit: metadata!.priceUnit,
      prices: endpoint.prices,
      schedule: endpoint.schedule.map(({ sources: _sources, offPeak, ...period }) => ({ ...period,
        ...(offPeak === undefined ? {} : { offPeak: { prices: offPeak.prices, windows: offPeak.windows, dates: offPeak.dates } }),
      })),
    }]));
  };
  const previous = prices(before);
  const next = prices(after);
  return { ...facts, source: authoringDigest(before), target: authoringDigest(after), acknowledgedAt: null,
    modelsAdded: [...newModels].filter((id) => !oldModels.has(id)).sort(),
    modelsRemoved: [...oldModels].filter((id) => !newModels.has(id)).sort(),
    priceChanges: [...new Set([...previous.keys(), ...next.keys()])].sort().filter((id) => !isDeepStrictEqual(previous.get(id), next.get(id)))
      .map((endpointId) => ({ endpointId, before: previous.get(endpointId) ?? null, after: next.get(endpointId) ?? null })),
    disabled: disabledAdminEntries(state, { authoring: after, admit: installed.admit,
      ...(installed.detachedRouters === undefined ? {} : { detachedRouters: installed.detachedRouters }),
      ...(installed.memberRoots === undefined ? {} : { memberRoots: installed.memberRoots }) }).map(({ kind, id, message }) => ({ kind, id, reason: message })),
  };
}

/** Acknowledgement names exactly one report; it never accepts a later unseen upgrade. */
export function acknowledgeCatalogueReport(state: StoreState, id: string): StoreState {
  if (!(state.catalogueReports ?? []).some((report) => report.id === id)) throw new GatewayError('BadRequest', 'unknown catalogue report ID; reload catalogue status');
  return { ...state, catalogueReports: state.catalogueReports!.map((report) => report.id === id && report.acknowledgedAt === null
    ? { ...report, acknowledgedAt: new Date().toISOString() } : report) };
}
