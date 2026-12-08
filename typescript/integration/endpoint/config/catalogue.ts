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

function freeze<Value>(value: Value): Value {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

// Frozen because every reader of a path in the process shares its value. A
// path is read once: a file rewritten in place is not read again.
const contentsByPath = new Map<string, CatalogueContents>();
const routeViewsByPath = new Map<string, CompiledAuthorityDocument>();

/**
 * Read a routing view, including installed detached routers only for the
 * default catalogue. Shared and frozen like the contents.
 */
export function readCatalogue(
  path: string | undefined,
  view: "routes",
): CompiledAuthorityDocument;
/**
 * The reviewed catalogue file, through its full-file boundary, so the
 * `compiled` section is hydrated. Every call for a path returns the same
 * deep-frozen value: a caller that edits what it reads takes
 * `structuredClone` of it.
 */
export function readCatalogue(path?: string): CatalogueContents;
export function readCatalogue(path = CATALOGUE_PATH, view?: "routes") {
  return view === "routes"
    ? readEndpointAuthority(path)
    : readCatalogueFile(path);
}

function readCatalogueFile(path: string): CatalogueContents {
  let contents = contentsByPath.get(path);
  if (contents === undefined) {
    contents = freeze(
      validateCatalogueFile(JSON.parse(readFileSync(path, "utf8"))),
    );
    contentsByPath.set(path, contents);
  }
  return contents;
}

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

/** The default catalogue's compiled section, with the installed detached routers. */
function installedCompiled(): CatalogueContents["compiled"] {
  const { compiled, registries, modelMetadata } =
    readCatalogueFile(CATALOGUE_PATH);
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
  return {
    ...compiled,
    modelGroups: [...getInstalledRouterPlan().modelGroups],
  };
}

/** Routing evidence only, not a sealed input to any runtime. */
function readEndpointAuthority(path: string) {
  let view = routeViewsByPath.get(path);
  if (view === undefined) {
    view = freeze(
      routeView(
        path === CATALOGUE_PATH
          ? installedCompiled()
          : readCatalogueFile(path).compiled,
      ),
    );
    routeViewsByPath.set(path, view);
  }
  return view;
}
