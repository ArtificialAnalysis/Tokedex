import { deploymentOperation } from "@tokedex/provider-configuration/group-operations";
import type { CompiledProviderConfiguration } from "@tokedex/provider-configuration";
import {
  canonicalJson,
  contentDigest,
} from "@tokedex/provider-configuration";
import { createScenarioContractRegistrySnapshot } from "../framework/scenario-contract-registry.js";
import {
  createScenarioManifest,
  parseScenarioManifest,
} from "../framework/scenario-manifest.js";
import type { ScenarioManifest } from "../framework/types.js";
import {
  POST_SDK_GATEWAY_CELLS_V2,
  POST_SDK_RICH_SCENARIOS_V2,
} from "./cohort-v2.js";
import type { ExternalGatewayImplementationSourceRecordV2 } from "./external-gateway-contract-v2.js";
import { postSdkReachableDeploymentsV2 } from "./binding-v2.js";
import { createPostSdkCurrentConfigManifestV2 } from "./manifest-v2.js";

/**
 * Turns the reviewed semantic inventory into one planner-admitted manifest per
 * scenario. This is intentionally a sealed projection of `cohort-v2`, not a
 * second hand-maintained list of routes, parameter values, or call bounds.
 */
export function createPostSdkRichScenarioManifestsV2(input: {
  readonly compiled: CompiledProviderConfiguration;
  readonly reviewId: string;
  readonly implementationClosureDigest: string;
  readonly boundary?: "in-artifact-sdk" | "external-proxy";
  readonly externalGatewayImplementationSources?: readonly ExternalGatewayImplementationSourceRecordV2[];
}): readonly ScenarioManifest[] {
  const cells = new Map(
    POST_SDK_GATEWAY_CELLS_V2.map((cell) => [cell.id, cell]),
  );
  return Object.freeze(
    POST_SDK_RICH_SCENARIOS_V2.map((scenario) => {
      const cell = cells.get(scenario.cellId);
      if (cell === undefined)
        throw new Error(
          `post-SDK rich scenario ${scenario.id} references an unknown gateway cell`,
        );
      return createPostSdkCurrentConfigManifestV2({
        compiled: input.compiled,
        reviewId: input.reviewId,
        implementationClosureDigest: input.implementationClosureDigest,
        caseId: scenario.id,
        groupId: cell.groupId,
        behaviorContractIds: scenario.behaviorContractIds,
        parameterValues: scenario.parameterValues,
        minCalls: scenario.minCalls,
        maxCalls: scenario.maxCalls,
        externalNativeStream: cell.stream,
        ...(input.boundary === undefined ? {} : { boundary: input.boundary }),
        ...(input.externalGatewayImplementationSources === undefined
          ? {}
          : {
              externalGatewayImplementationSources:
                input.externalGatewayImplementationSources,
            }),
      });
    }),
  );
}

/** One ordered authority and budget for the complete 18--19 call cohort. */
export function createPostSdkRichScenarioManifestV2(
  input: Parameters<typeof createPostSdkRichScenarioManifestsV2>[0],
): ScenarioManifest {
  const manifests = createPostSdkRichScenarioManifestsV2(input);
  const first = manifests[0];
  if (first === undefined)
    throw new Error("post-SDK rich cohort cannot be empty");
  const executionContracts = manifests
    .flatMap((manifest) => manifest.scenarioContractRegistry.executionContracts)
    .filter(
      (contract, index, all) =>
        all.findIndex(
          (candidate) =>
            candidate.executorContractId === contract.executorContractId,
        ) === index,
    );
  const scenarioContracts = manifests.flatMap(
    (manifest) => manifest.scenarioContractRegistry.scenarioContracts,
  );
  return createScenarioManifest({
    schemaVersion: "live-conformance-scenario-manifest.v1",
    // This cohort adds a reviewed model-specific behavior. Keep every future
    // evidence artifact distinct from the sealed v2 cohort.
    manifestId: "post-sdk.rich-consumed-sdk.v14",
    review: first.review,
    source: first.source,
    scenarioContractRegistry: createScenarioContractRegistrySnapshot({
      schemaVersion: "live-conformance-scenario-contract-registry.v1",
      registryRevision: contentDigest(
        "registry.post-sdk.rich-consumed-sdk.v14",
        {
          executionContractIds: executionContracts.map(
            (item) => item.executorContractId,
          ),
          scenarioContractIds: scenarioContracts.map(
            (item) => item.scenarioContractId,
          ),
        },
      ),
      executionContracts,
      scenarioContracts,
    }),
    cases: manifests.flatMap((manifest) => manifest.cases),
  });
}

/** Composes sealed scenario data; composition does not authorize execution. */
export function createPostSdkCombinedScenarioManifestV2(input: {
  readonly compiled: CompiledProviderConfiguration;
  readonly reviewId: string;
  readonly implementationClosureDigest: string;
  readonly externalGatewayImplementationSources: readonly ExternalGatewayImplementationSourceRecordV2[];
  readonly additionalGatewayCases?: readonly ScenarioManifest[];
}): ScenarioManifest {
  const rich = createPostSdkRichScenarioManifestsV2(input);
  const gatewayManifests = (["node", "docker"] as const).flatMap((runtime) =>
    POST_SDK_GATEWAY_CELLS_V2.map((cell) => {
      const group = input.compiled.deploymentGroups.find(
        (item) => item.groupId === cell.groupId,
      );
      const deployment =
        group === undefined
          ? undefined
          : postSdkReachableDeploymentsV2(input.compiled, group)[0];
      const operation = deployment === undefined ? undefined : deploymentOperation(deployment);
      if (
        group === undefined ||
        deployment === undefined ||
        operation === undefined
      )
        throw new Error(`post-SDK gateway cell ${cell.id} is not compiled`);
      return createPostSdkCurrentConfigManifestV2({
        compiled: input.compiled,
        reviewId: input.reviewId,
        implementationClosureDigest: input.implementationClosureDigest,
        caseId: `post-sdk.${runtime}.${cell.id}.v5`,
        groupId: cell.groupId,
        behaviorContractIds: operation.effectiveBehaviorBindings
          .map((item) => item.behaviorContractId)
          .filter(
            (id) =>
              id.endsWith(".history.v1") ||
              (cell.stream && id.endsWith(".streaming.v1")),
          ),
        externalNativeStream: cell.stream,
        boundary: "external-proxy",
        externalGatewayImplementationSources:
          input.externalGatewayImplementationSources,
      });
    }),
  );
  const manifests = [
    ...rich,
    ...gatewayManifests,
    ...(input.additionalGatewayCases ?? []).map(parseScenarioManifest),
  ];
  const first = manifests[0];
  if (first === undefined)
    throw new Error("post-SDK combined cohort cannot be empty");
  for (const manifest of manifests) {
    if (
      canonicalJson(manifest.source) !== canonicalJson(first.source) ||
      canonicalJson(manifest.review) !== canonicalJson(first.review)
    )
      throw new Error("post-SDK combined manifest authority mismatch");
    for (const contract of manifest.scenarioContractRegistry.executionContracts)
      if (
        contract.implementationClosureDigest !==
        input.implementationClosureDigest
      )
        throw new Error("post-SDK combined implementation closure mismatch");
  }
  const executionContracts = manifests
    .flatMap((manifest) => manifest.scenarioContractRegistry.executionContracts)
    .filter((contract, index, all) => {
      const firstIndex = all.findIndex(
        (candidate) =>
          candidate.executorContractId === contract.executorContractId,
      );
      if (canonicalJson(all[firstIndex]!) !== canonicalJson(contract))
        throw new Error("post-SDK combined execution contract conflict");
      return firstIndex === index;
    });
  const scenarioContracts = manifests.flatMap(
    (manifest) => manifest.scenarioContractRegistry.scenarioContracts,
  );
  return createScenarioManifest({
    schemaVersion: "live-conformance-scenario-manifest.v1",
    manifestId: "post-sdk.combined-44.v21",
    review: first.review,
    source: first.source,
    scenarioContractRegistry: createScenarioContractRegistrySnapshot({
      schemaVersion: "live-conformance-scenario-contract-registry.v1",
      registryRevision: contentDigest("registry.post-sdk.combined-44.v21", {
        executionContractIds: executionContracts.map(
          (item) => item.executorContractId,
        ),
        scenarioContractIds: scenarioContracts.map(
          (item) => item.scenarioContractId,
        ),
      }),
      executionContracts,
      scenarioContracts,
    }),
    cases: manifests.flatMap((manifest) => manifest.cases),
  });
}
