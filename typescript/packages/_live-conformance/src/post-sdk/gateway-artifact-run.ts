import { deploymentOperation } from "@tokedex/provider-configuration/group-operations";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getCompiledProviderConfiguration } from "@tokedex/provider-runtime-assets/compiled-runtime-authority";
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
import { createCallBudget } from "../framework/call-budget.js";
import { deepFreeze } from "../framework/deep-freeze.js";
import { planInstalledScenariosV2 as planScenarios } from "./installed-plan-v2.js";
import { authorizationForPlan } from "../framework/testing/harness.js";
import type { ScenarioParameterValue } from "../framework/types.js";
import {
  createPostSdkRunBindingV2,
  createPostSdkV2Authorization,
} from "./binding-v2.js";
import {
  EXTERNAL_GATEWAY_EXECUTOR_IMPLEMENTATION_PATHS_V2,
  externalGatewayExecutorClosureDigestFromRecordsV2,
  type ExternalGatewayImplementationSourceRecordV2,
} from "./external-gateway-contract-v2.js";
import type { ExternalGatewayExecutorPortsV2 } from "./external-gateway-executor-v2.js";
import { postSdkReachableDeploymentsV2 } from "./binding-v2.js";
import { admitCompiledAuthorityV2 } from "./compiled-authority-v2.js";
import { createPostSdkCurrentConfigManifestV2 } from "./manifest-v2.js";
import { createPrerequisitePortV2 } from "./ports-v2.js";
import {
  createFinalEvidenceV2,
  createRunControllerV2,
} from "./run-controller-v2.js";

const REPOSITORY_ROOT = dirname(
  fileURLToPath(new URL("../../../../../package.json", import.meta.url)),
);

async function readGatewayArtifactInputs(
  supplied?: readonly ExternalGatewayImplementationSourceRecordV2[],
) {
  // Capture plain values before yielding; neither later mutation nor another
  // caller's closure may change the sources sealed into this binding.
  const snapshot = supplied?.map(({ repoRelativePath, sourceText }) => {
    if (typeof repoRelativePath !== "string" || typeof sourceText !== "string")
      throw new Error("implementation sources must contain plain strings");
    return { repoRelativePath, sourceText };
  });
  if (snapshot !== undefined)
    externalGatewayExecutorClosureDigestFromRecordsV2(snapshot);
  // An admitted snapshot, so the seams this binding is handed to take it as
  // it is instead of each validating the whole configuration again.
  const compiled = admitCompiledAuthorityV2(COMPILED_PROVIDER_CONFIGURATION);
  const externalGatewayImplementationSources =
    snapshot ??
    (await Promise.all(
      EXTERNAL_GATEWAY_EXECUTOR_IMPLEMENTATION_PATHS_V2.map(
        async (repoRelativePath) => ({
          repoRelativePath,
          sourceText: await readFile(
            join(REPOSITORY_ROOT, repoRelativePath),
            "utf8",
          ),
        }),
      ),
    ));
  return deepFreeze({
    compiled,
    externalGatewayImplementationSources,
    implementationClosureDigest:
      externalGatewayExecutorClosureDigestFromRecordsV2(
        externalGatewayImplementationSources,
      ),
  });
}

// Every cell of a process binds against the same installed authority and the
// same sources on disk, so they are validated and digested once per process.
// A failed read is not kept, and supplied sources never are.
let installedInputs: ReturnType<typeof readGatewayArtifactInputs> | undefined;
function readInstalledGatewayArtifactInputs() {
  installedInputs ??= readGatewayArtifactInputs().catch((error: unknown) => {
    installedInputs = undefined;
    throw error;
  });
  return installedInputs;
}

export type GatewayArtifactBinding = Awaited<
  ReturnType<typeof createGatewayArtifactBinding>
>;

/** Seals one compiled current-config case for a gateway artifact test, bound to the external gateway executor closure as read from disk. */
export async function createGatewayArtifactBinding(
  input: Readonly<{
    artifact: string;
    reviewId: string;
    caseId: string;
    budgetId: string;
    groupId: string;
    stream: boolean;
    minCalls?: number;
    maxCalls?: number;
    behaviorContractIds?: readonly string[];
    parameterValues?: readonly ScenarioParameterValue[];
    externalGatewayImplementationSources?: readonly ExternalGatewayImplementationSourceRecordV2[];
  }>,
) {
  const {
    compiled,
    externalGatewayImplementationSources,
    implementationClosureDigest,
  } = await (input.externalGatewayImplementationSources === undefined
    ? readInstalledGatewayArtifactInputs()
    : readGatewayArtifactInputs(input.externalGatewayImplementationSources));
  const groupId = input.groupId;
  const reviewed = compiled.deploymentGroups.find(
    (group) => group.groupId === groupId,
  );
  // The member the run reaches; the manifest refuses a Group with more than one.
  const reached = (
    reviewed === undefined
      ? []
      : postSdkReachableDeploymentsV2(compiled, reviewed)
  )[0];
  const operation = reached === undefined ? undefined : deploymentOperation(reached);
  if (operation === undefined)
    throw new Error(
      `${input.artifact} cell is not an admitted compiled operation`,
    );
  const manifest = createPostSdkCurrentConfigManifestV2({
    compiled,
    reviewId: input.reviewId,
    implementationClosureDigest,
    caseId: input.caseId,
    groupId,
    behaviorContractIds:
      input.behaviorContractIds ??
      operation.effectiveBehaviorBindings
        .map((binding) => binding.behaviorContractId)
        .filter(
          (id) =>
            id.endsWith(".history.v1") ||
            (input.stream && id.endsWith(".streaming.v1")),
        ),
    ...(input.parameterValues === undefined
      ? {}
      : { parameterValues: input.parameterValues }),
    ...(input.minCalls === undefined ? {} : { minCalls: input.minCalls }),
    ...(input.maxCalls === undefined ? {} : { maxCalls: input.maxCalls }),
    externalNativeStream: input.stream,
    boundary: "external-proxy",
    externalGatewayImplementationSources,
  });
  const plan = planScenarios(manifest, compiled);
  const authorization = authorizationForPlan(plan);
  const budget = createCallBudget({ budgetId: input.budgetId, authorization });
  const v2Authorization = createPostSdkV2Authorization({
    plan,
    authorization,
    compiled,
    selections: [{ caseId: plan.orderedCases[0]!.scenario.caseId, groupId }],
  });
  const binding = createPostSdkRunBindingV2({
    plan,
    authorization,
    budget,
    compiled,
    v2Authorization,
    cases: plan.orderedCases.map((authority) => ({
      authority,
      groupId,
      deploymentId: authority.scenario.route.deploymentId,
      operationId: authority.scenario.route.operationId,
    })),
  });
  const caseBinding = binding.cases[0]!;
  return {
    compiled,
    binding,
    caseBinding,
    portBinding: Object.freeze({
      implementationId:
        caseBinding.authority.scenario.route.trustedImplementationId,
      revision: caseBinding.authority.executorContractRevision,
      implementationClosureDigest:
        caseBinding.authority.implementationClosureDigest,
      compiledConfigurationDigest: compiled.contentDigest,
      compiledConfigurationRevision: compiled.revision,
      groupId: caseBinding.groupId,
      groupAuthorityDigest: caseBinding.groupAuthorityDigest!,
    }),
  };
}

/**
 * Runs calls 1..n of the bound case through the external gateway ports, closes the gateway, and
 * asserts that every call was reserved, attempted and settled. `diagnostic` is appended to a run
 * failure so the gateway's own error reaches the test output.
 */
export async function runGatewayArtifactCalls(
  input: Readonly<{
    fixture: GatewayArtifactBinding;
    ports: Pick<ExternalGatewayExecutorPortsV2, "transport" | "executor">;
    calls: number;
    close?: () => Promise<void>;
    diagnostic?: () => string;
  }>,
): Promise<void> {
  const { fixture, ports } = input;
  const prerequisite = createPrerequisitePortV2({
    binding: fixture.portBinding,
    acquire: () => true,
  });
  const controller = createRunControllerV2({
    binding: fixture.binding,
    prerequisites: [prerequisite],
    transport: [ports.transport],
    executors: [ports.executor],
  });
  try {
    for (let callNumber = 1; callNumber <= input.calls; callNumber += 1) {
      await controller.run({
        caseId: fixture.caseBinding.authority.scenario.caseId,
        callNumber,
        validateRequest: () => undefined,
        signal: new AbortController().signal,
      });
    }
  } catch (error) {
    if (input.diagnostic === undefined) throw error;
    throw new Error(`${String(error)}; ${input.diagnostic()}`);
  } finally {
    await input.close?.();
  }
  controller.finalize();
  const evidence = createFinalEvidenceV2(controller);
  assert.deepEqual(
    [evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls],
    [input.calls, input.calls, input.calls],
  );
}
