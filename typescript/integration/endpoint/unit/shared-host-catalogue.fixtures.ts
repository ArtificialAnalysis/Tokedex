import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sealArtifact } from "@tokedex/provider-configuration/artifact-digests";
import { composeCatalogueFile } from "@tokedex/provider-configuration/catalogue-file";
import { compileProviderConfiguration } from "@tokedex/provider-configuration/compiler";

import { readCatalogue } from "../config/catalogue.ts";
import { TEST_CATALOGUE_PATH } from "../config/paths.ts";

/** The invented public Group two hosts share. */
const SHARED_SLUG = "fixture/shared";
/** Its DeepInfra member admits efforts none through max. */
const WIDE_HOST = "deepinfra";
/** Its Fireworks member admits only low, medium and high. */
const NARROW_HOST = "fireworks";

let path: string | undefined;

/**
 * The test catalogue with one listed Chat Group, fixture/shared, on a
 * DeepInfra and a Fireworks member whose effort domains differ: the Group
 * takes DeepInfra's wider domain, so an effort of none or max reaches only
 * DeepInfra, and xhigh reaches neither.
 */
function sharedHostCatalogue(): string {
  if (path !== undefined) return path;
  const source = structuredClone(readCatalogue(TEST_CATALOGUE_PATH));
  const {
    revision: _revision,
    contentDigest: _digest,
    ...tenant
  } = source.tenantConfiguration;
  const groups = tenant.deploymentGroups;
  const shared = groups.find(
    (group) => group.groupId === "fixture-multi-host-chat",
  )!;
  const wide = groups.find(
    (group) =>
      group.groupId === "deepinfra-fixture-deepinfra-chat-chat-completions",
  )!;
  shared.publicModelId = SHARED_SLUG;
  const effort = (group: typeof shared) =>
    group.behaviorSelections.find(
      (selection) =>
        selection.behaviorContractId ===
        "behavior.openai.chat-completions.reasoning.v1",
    )!;
  Object.assign(effort(shared), structuredClone(effort(wide)));
  const tenantConfiguration = sealArtifact("tenant-configuration.v1", tenant);
  const compiled = compileProviderConfiguration({
    catalogue: source.catalogue,
    tenantConfiguration,
    adapterRegistry: source.registries.adapter,
    behaviorContractRegistry: source.registries.behaviorContract,
    projectionContractRegistry: source.registries.projectionContract,
    routingStrategyRegistry: source.registries.routingStrategy,
    modelGroupStrategyRegistry: source.registries.modelGroupStrategy,
    modelMetadata: source.modelMetadata,
  });
  const directory = mkdtempSync(join(tmpdir(), "shared-host-catalogue-"));
  process.once("exit", () =>
    rmSync(directory, { recursive: true, force: true }),
  );
  path = join(directory, "catalogue.json");
  writeFileSync(
    path,
    JSON.stringify(
      composeCatalogueFile({ ...source, tenantConfiguration, compiled }),
    ),
  );
  return path;
}

/** Options that resolve a scope over the shared-host catalogue alone. */
const sharedHostScope = (environment: NodeJS.ProcessEnv = {}) =>
  ({
    cataloguePath: sharedHostCatalogue(),
    slugs: [SHARED_SLUG],
    targetKind: "gateway-compiled",
    environment,
    pinnedCells: [],
    fidelityRules: [],
    parityExceptions: [],
  }) as const;

/** A cell id on the shared Group. */
const sharedCell = (scenario: string, client: string) =>
  `${scenario}::${client}::chat-completions::${SHARED_SLUG}::best_effort`;

export {
  NARROW_HOST,
  WIDE_HOST,
  sharedCell,
  sharedHostCatalogue,
  sharedHostScope,
};
