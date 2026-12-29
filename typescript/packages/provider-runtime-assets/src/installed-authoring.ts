import catalogueAuthoring from "../generated/authoring.v1.json" with { type: "json" };
import predecessors from "../generated/predecessors.v1.json" with { type: "json" };
import { freezeJson } from "@tokedex/provider-configuration";
import { readCatalogueAuthoring } from "@tokedex/provider-configuration/catalogue-file";
import { buildValidatedFor } from "./installed-build-validated.js";
import { getInstalledRuntime } from "./installed-runtime.js";

/** Exact sealed predecessor identities, bound to the installed target closure. */
export function getSupportedCataloguePredecessors() {
  return freeze(structuredClone(predecessors));
}

function freeze<Value>(value: Value): Value {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function readInstalledAuthoring() {
  const runtime = getInstalledRuntime();
  const authoring = readCatalogueAuthoring(catalogueAuthoring);
  if (
    authoring.catalogue.contentDigest !== runtime.compiled.revisionInputs.catalogueDigest
    || authoring.tenantConfiguration.contentDigest !== runtime.compiled.revisionInputs.tenantConfigurationDigest
  ) {
    throw new Error("installed authoring documents are not the ones the installed compiled authority was compiled from");
  }
  const closure = {
    schemaVersion: "compiled-gateway-authoring.v1" as const,
    catalogue: authoring.catalogue,
    tenantConfiguration: authoring.tenantConfiguration,
    adapterRegistry: runtime.registries.adapter,
    behaviorContractRegistry: runtime.registries.behaviorContract,
    projectionContractRegistry: runtime.registries.projectionContract,
    routingStrategyRegistry: runtime.registries.routingStrategy,
    modelGroupStrategyRegistry: runtime.registries.modelGroupStrategy,
    modelMetadata: runtime.modelMetadata,
  };
  // Every gateway start and admin edit reads this closure and its sections many times over.
  for (const section of Object.values(closure)) freezeJson(section);
  return freezeJson(closure);
}

let authoring: ReturnType<typeof readInstalledAuthoring> | undefined;

/** The gateway's initial source closure, validated against the same installed runtime. */
export function getInstalledAuthoring(): ReturnType<typeof readInstalledAuthoring> {
  return authoring ??= readInstalledAuthoring();
}

/**
 * Whether a full package build proved that the installed authoring compiles to
 * exactly the installed compiled document. The record names the compiled
 * document and the model metadata; the compiled document names the catalogue,
 * the tenant configuration and every registry, and each is read on its seal.
 */
export function isInstalledAuthoringBuildValidated(): boolean {
  getInstalledAuthoring();
  return buildValidatedFor(getInstalledRuntime()) !== undefined;
}
