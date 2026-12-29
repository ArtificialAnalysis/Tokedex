import catalogueRuntime from "../generated/runtime.v1.json" with { type: "json" };
import { assertSecretFreeArtifact, freezeJson } from "@tokedex/provider-configuration";
import { assertArtifactDigest } from "@tokedex/provider-configuration/artifact-digests";
import { CATALOGUE_RUNTIME_SCHEMA_VERSION, readCatalogueRuntime, type CatalogueRuntime } from "@tokedex/provider-configuration/catalogue-file";
import { ModelGroupStrategyRegistrySnapshotSchema, type ModelGroupStrategyRegistrySnapshot } from "@tokedex/provider-configuration/schemas";
import type { ModelMetadataArtifact } from "@tokedex/provider-configuration/model-metadata";
import { shippedBuildValidatedAuthority } from "./installed-build-validated.js";

type InstalledCatalogueRuntime = CatalogueRuntime & {
  readonly registries: CatalogueRuntime['registries'] & { readonly modelGroupStrategy: ModelGroupStrategyRegistrySnapshot };
  readonly modelMetadata: ModelMetadataArtifact;
};

function freeze<Value>(value: Value): Value {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

let runtime: InstalledCatalogueRuntime | undefined;
let modelGroupStrategies: ModelGroupStrategyRegistrySnapshot | undefined;

/**
 * Admit the complete installed authority before any production factory uses
 * it. Every section is parsed and checked against its own seal on each first
 * read. The compiled document's complete validation is taken from the package
 * build when its record names this document's content digest; a document the
 * build did not prove, or one changed since, is validated in full here.
 */
export function getInstalledRuntime(): InstalledCatalogueRuntime {
  if (runtime !== undefined) return runtime;
  try {
    const buildValidated = shippedBuildValidatedAuthority();
    const reviewed = readCatalogueRuntime(catalogueRuntime,
      buildValidated === undefined ? {} : { buildValidatedCompiledDigest: buildValidated.compiledContentDigest });
    const strategies = reviewed.registries.modelGroupStrategy;
    const metadata = reviewed.modelMetadata;
    if (strategies === undefined || metadata === undefined) {
      throw new Error("installed catalogue lacks its ModelGroup strategy registry or model metadata");
    }
    if (modelGroupStrategies !== undefined && modelGroupStrategies.contentDigest !== strategies.contentDigest) {
      throw new Error("installed ModelGroup strategies changed after their first read");
    }
    modelGroupStrategies ??= freeze(strategies);
    // The gateway reads this document as one immutable value rather than cloning it for each reader.
    freezeJson(reviewed.compiled);
    runtime = freeze({
      ...reviewed,
      registries: { ...reviewed.registries, modelGroupStrategy: modelGroupStrategies },
      modelMetadata: metadata,
    });
    return runtime;
  } catch (error) {
    // Validation messages can include input values; emit only a bounded class.
    console.error(JSON.stringify({
      event: 'catalogue_admission_failed',
      errorClass: error instanceof Error ? error.name === 'ZodError' ? 'ZodError' : 'Error' : 'UnknownError',
    }));
    throw error;
  }
}

/** Admin choices need only this sealed section; serving still validates the complete runtime. */
export function getInstalledModelGroupStrategies(): ModelGroupStrategyRegistrySnapshot {
  if (modelGroupStrategies !== undefined) return modelGroupStrategies;
  if (catalogueRuntime.schemaVersion !== CATALOGUE_RUNTIME_SCHEMA_VERSION) {
    throw new Error("installed catalogue has an unsupported runtime schema");
  }
  const reviewed = ModelGroupStrategyRegistrySnapshotSchema.parse(catalogueRuntime.registries.modelGroupStrategy);
  assertArtifactDigest("model-group-strategy-registry-snapshot.v1", reviewed);
  assertSecretFreeArtifact(reviewed);
  if (reviewed.contentDigest !== (catalogueRuntime.compiled.revisionInputs as { readonly modelGroupStrategyRegistryDigest?: string }).modelGroupStrategyRegistryDigest) {
    throw new Error("catalogue file compiled ModelGroup strategy registry digest does not match its sibling section");
  }
  modelGroupStrategies = freeze(reviewed);
  return modelGroupStrategies;
}
