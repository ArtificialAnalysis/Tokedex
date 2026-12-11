import shipped from '../generated/worker.v1.json' with { type: 'json' };
import type { AdmittedCompiledGroupPlan } from '@tokedex/engine';
import { restoreBuildValidatedCompiledGroups } from '@tokedex/engine/internal/build-validated-groups';
import type { CatalogueRuntime } from '@tokedex/provider-configuration/catalogue-file';
import { createBuildValidatedRuntimeComposition, createRuntimeComposition } from './runtime-composition.js';
import { restoreWorkerArtifact, type PackedWorkerArtifact, type WorkerArtifactData } from './worker-artifact-data.js';
import { restoreInstalledRouters } from './installed-routers.js';

export { resolveAuthProfile, trustedBindingCredentials, workloadIdentityOf } from './trusted-adapters.js';
export { installedRouterAddresses } from './installed-routers.js';

let runtime: CatalogueRuntime | undefined;
let data: WorkerArtifactData | undefined;
let plan: AdmittedCompiledGroupPlan | undefined;

function freeze<Value>(value: Value): Value {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

/** This entry consumes only the exact projection checked by both package and release builds. */
export function getWorkerRuntime(): CatalogueRuntime {
  if (runtime !== undefined) return runtime;
  const artifact = shipped as unknown as PackedWorkerArtifact;
  if (artifact.schemaVersion !== 'worker-catalogue.v1') {
    console.error(JSON.stringify({ event: 'catalogue_admission_failed', errorClass: 'Error' }));
    throw new Error('Worker catalogue was not prepared by a validated build');
  }
  data = restoreWorkerArtifact(artifact);
  runtime = freeze(data.runtime);
  return runtime;
}

export const getCompiledProviderConfiguration = () => getWorkerRuntime().compiled;
export const getModelMetadataSnapshot = () => getWorkerRuntime().modelMetadata!;

export function getWorkerCompiledPlan(): AdmittedCompiledGroupPlan {
  if (plan !== undefined) return plan;
  const runtime = getWorkerRuntime();
  if (data!.routers === undefined) throw new Error('Worker catalogue was not prepared with its installed routers');
  return plan = restoreInstalledRouters(restoreBuildValidatedCompiledGroups(runtime.compiled,
    data!.groups, createBuildValidatedRuntimeComposition(runtime)), data!.routers);
}

/** Caller-supplied configurations always take full ordinary validation and Group admission. */
export function createWorkerSuppliedComposition() {
  return createRuntimeComposition(getWorkerRuntime());
}
