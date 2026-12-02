import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

import {
  validateCatalogueFile,
  type CatalogueContents,
} from "@tokedex/provider-configuration/catalogue-file";

import { CATALOGUE_PATH } from "./paths.ts";
import { getInstalledRuntime } from "../../../packages/provider-runtime-assets/dist/installed-runtime.js";
import { getInstalledRouterPlan } from "../../../packages/provider-runtime-assets/dist/trusted-composition.js";
import type { CompiledAuthorityDocument } from "../targets/compiled-route.ts";

const read = new Map<string, CatalogueContents>();

/** Read a routing view, including installed detached routers only for the default catalogue. */
export function readCatalogue(
  path: string | undefined,
  view: "routes",
): CompiledAuthorityDocument;
/**
 * The reviewed catalogue file, through its full-file boundary, so the
 * `compiled` section is hydrated. Each call returns a fresh copy.
 */
export function readCatalogue(path?: string): CatalogueContents;
export function readCatalogue(path = CATALOGUE_PATH, view?: "routes") {
  return view === "routes"
    ? readEndpointAuthority(path)
    : readCatalogueFile(path);
}

function readCatalogueFile(path: string): CatalogueContents {
  let contents = read.get(path);
  if (contents === undefined) {
    contents = validateCatalogueFile(JSON.parse(readFileSync(path, "utf8")));
    read.set(path, contents);
  }
  return structuredClone(contents);
}

let installedRouteView: CompiledAuthorityDocument | undefined;

function routeView(compiled: CatalogueContents["compiled"]) {
  const {
    deploymentGroups,
    deployments,
    modelGroups,
    behaviorContractDefinitions,
    parameterDomainDefinitions,
  } = compiled;
  return {
    deploymentGroups,
    deployments,
    modelGroups,
    behaviorContractDefinitions,
    parameterDomainDefinitions,
  } as CompiledAuthorityDocument;
}

/** Routing evidence only, not a sealed input to any runtime. */
function readEndpointAuthority(path: string) {
  if (path !== CATALOGUE_PATH)
    return routeView(readCatalogueFile(path).compiled);
  if (installedRouteView === undefined) {
    const { compiled, registries, modelMetadata } = readCatalogueFile(path);
    const installed = getInstalledRuntime();
    if (
      !isDeepStrictEqual(compiled, installed.compiled) ||
      !isDeepStrictEqual(registries, installed.registries) ||
      !isDeepStrictEqual(modelMetadata, installed.modelMetadata)
    ) {
      throw new Error(
        "Installed runtime differs from expected catalogue; rebuild runtime assets before resolving endpoint routes",
      );
    }
    installedRouteView = routeView({
      ...compiled,
      modelGroups: structuredClone([...getInstalledRouterPlan().modelGroups]),
    });
  }
  return structuredClone(installedRouteView);
}
