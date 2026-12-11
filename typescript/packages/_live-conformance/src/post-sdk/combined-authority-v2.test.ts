import assert from "node:assert/strict";
import { test } from "vitest";
import { getCompiledProviderConfiguration } from "@tokedex/provider-runtime-assets/compiled-runtime-authority";
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
import { planInstalledScenariosV2 as planScenarios } from "./installed-plan-v2.js";
import {
  POST_SDK_COMBINED_CALL_CAPS_V2,
  authorizePostSdkCombinedPlanV2,
} from "./combined-authority-v2.js";
import {
  EXTERNAL_GATEWAY_EXECUTOR_IMPLEMENTATION_PATHS_V2,
  externalGatewayExecutorClosureDigestFromRecordsV2,
} from "./external-gateway-contract-v2.js";
import { createPostSdkCombinedScenarioManifestV2 } from "./rich-scenarios-v2.js";
import { createPostSdkCurrentConfigManifestV2 } from "./manifest-v2.js";
import { POST_SDK_GATEWAY_CELLS_V2 } from "./cohort-v2.js";
import { createScenarioManifest } from "../framework/scenario-manifest.js";
import { createScenarioContractRegistrySnapshot } from "../framework/scenario-contract-registry.js";
import { isCombinedAnthropicHistoryFailureAuthorityV2 } from "./history-diagnostic-v2.js";

function withoutDigest<T extends { readonly contentDigest: string }>(
  value: T,
): Omit<T, "contentDigest"> {
  const { contentDigest: _digest, ...body } = value;
  return body;
}

function compositionInput() {
  const sources = sourceRecords();
  return {
    compiled: COMPILED_PROVIDER_CONFIGURATION,
    reviewId: "review.post-sdk.combined-authority.test",
    implementationClosureDigest:
      externalGatewayExecutorClosureDigestFromRecordsV2(sources),
    externalGatewayImplementationSources: sources,
  };
}

function injectedManifests() {
  const input = compositionInput();
  return POST_SDK_GATEWAY_CELLS_V2.map((cell) => {
    const group = input.compiled.deploymentGroups.find(
      (item) => item.groupId === cell.groupId,
    )!;
    const operation = input.compiled.deployments.find(
      (item) => item.deploymentId === group.deploymentIds[0],
    )!.operations[0]!;
    return createPostSdkCurrentConfigManifestV2({
      ...input,
      caseId: `post-sdk.worker.${cell.id}.v5`,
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
    });
  });
}

function sourceRecords() {
  return EXTERNAL_GATEWAY_EXECUTOR_IMPLEMENTATION_PATHS_V2.map(
    (repoRelativePath) => ({
      repoRelativePath,
      sourceText: `fixture ${repoRelativePath}`,
    }),
  );
}

function authorityFor(plan: ReturnType<typeof planScenarios>) {
  return {
    authorizationId: "authorization.post-sdk.combined",
    runId: "run.post-sdk.combined",
    evidenceId: "evidence.post-sdk.combined",
    evidenceDestinationId: "destination.post-sdk.combined",
    sourceRevision: {
      kind: "git" as const,
      repositoryId: "ArtificialAnalysis/aa-router",
      objectFormat: "sha1" as const,
      commitOid: "a".repeat(40),
      treeOid: "b".repeat(40),
      checkoutState: "clean" as const,
    },
    reviewedSourceDigest: plan.source.reviewedSourceDigest,
    compiledConfigurationRevision: plan.source.compiledConfigurationRevision,
    compiledConfigurationDigest: plan.source.compiledConfigurationDigest,
    manifestDigest: plan.manifestDigest,
    scenarioContractRegistryDigest: plan.scenarioContractRegistryDigest,
    planDigest: plan.planDigest,
  };
}

function combinedPlan(
  sources = sourceRecords(),
  reviewId = "review.post-sdk.combined-authority.test",
) {
  return planScenarios(
    createPostSdkCombinedScenarioManifestV2({
      compiled: COMPILED_PROVIDER_CONFIGURATION,
      reviewId,
      implementationClosureDigest:
        externalGatewayExecutorClosureDigestFromRecordsV2(sources),
      externalGatewayImplementationSources: sources,
    }),
    COMPILED_PROVIDER_CONFIGURATION,
  );
}

test("public post-SDK authority seals the exact 30-case, 36-call allowance", () => {
  const sources = sourceRecords();
  const plan = combinedPlan(sources);
  const authorization = authorizePostSdkCombinedPlanV2(
    plan,
    authorityFor(plan),
  );
  assert.equal(plan.orderedCases.length, 30);
  assert.equal(
    authorization.globalCallCap,
    POST_SDK_COMBINED_CALL_CAPS_V2.global,
  );
  assert.deepEqual(authorization.providerCaps, [
    { providerId: "openai", callCap: 17 },
    { providerId: "anthropic", callCap: 10 },
    { providerId: "google", callCap: 9 },
  ]);
});

test("sealed additional gateway data composes 38 cases but cannot obtain public authorization", () => {
  const manifest = createPostSdkCombinedScenarioManifestV2({
    ...compositionInput(),
    additionalGatewayCases: injectedManifests(),
  });
  const plan = planScenarios(manifest, COMPILED_PROVIDER_CONFIGURATION);
  assert.equal(plan.orderedCases.length, 38);
  assert.equal(
    plan.orderedCases.reduce((sum, item) => sum + item.scenario.maxCalls, 0),
    44,
  );
  assert.throws(
    () => authorizePostSdkCombinedPlanV2(plan, authorityFor(plan)),
    /exact public/,
  );
  const appended = planScenarios(
    createPostSdkCombinedScenarioManifestV2({
      ...compositionInput(),
      additionalGatewayCases: injectedManifests().slice(0, 1),
    }),
    COMPILED_PROVIDER_CONFIGURATION,
  );
  assert.throws(
    () => authorizePostSdkCombinedPlanV2(appended, authorityFor(appended)),
    /exact public/,
  );
});

test("composer rejects mismatched source, review, closure, and malformed sealed data", () => {
  const original = injectedManifests()[0]!;
  const variants = [
    createScenarioManifest({
      ...withoutDigest(original),
      source: {
        ...original.source,
        reviewedSourceDigest: `sha256:${"a".repeat(64)}`,
      },
    }),
    createScenarioManifest({
      ...withoutDigest(original),
      review: { ...original.review, reviewId: "review.other" },
    }),
    createScenarioManifest({
      ...withoutDigest(original),
      scenarioContractRegistry: createScenarioContractRegistrySnapshot({
        ...withoutDigest(original.scenarioContractRegistry),
        executionContracts:
          original.scenarioContractRegistry.executionContracts.map(
            (contract) => ({
              ...contract,
              implementationClosureDigest: `sha256:${"b".repeat(64)}`,
            }),
          ),
      }),
    }),
    { ...original, contentDigest: `sha256:${"c".repeat(64)}` },
    { ...original, contentDigest: "malformed" },
  ];
  for (const manifest of variants)
    assert.throws(() =>
      createPostSdkCombinedScenarioManifestV2({
        ...compositionInput(),
        additionalGatewayCases: [manifest],
      }),
    );
});

test("composer rejects duplicate cases and conflicting execution definitions", () => {
  const original = injectedManifests()[0]!;
  assert.throws(
    () =>
      createPostSdkCombinedScenarioManifestV2({
        ...compositionInput(),
        additionalGatewayCases: [original, original],
      }),
    /Duplicate/,
  );
  const conflictingScenario = createScenarioManifest({
    ...withoutDigest(original),
    cases: original.cases.map((scenario) => ({
      ...scenario,
      caseId: "post-sdk.conflicting-scenario",
    })),
  });
  assert.throws(
    () =>
      createPostSdkCombinedScenarioManifestV2({
        ...compositionInput(),
        additionalGatewayCases: [original, conflictingScenario],
      }),
    /Duplicate/,
  );
  const conflict = createScenarioManifest({
    ...withoutDigest(original),
    scenarioContractRegistry: createScenarioContractRegistrySnapshot({
      ...withoutDigest(original.scenarioContractRegistry),
      executionContracts:
        original.scenarioContractRegistry.executionContracts.map(
          (contract) => ({
            ...contract,
            evidencePredicateDefinitions:
              contract.evidencePredicateDefinitions.map((predicate) => ({
                ...predicate,
                requiredEvidencePredicateIds: [],
              })),
          }),
        ),
    }),
  });
  assert.throws(
    () =>
      createPostSdkCombinedScenarioManifestV2({
        ...compositionInput(),
        additionalGatewayCases: [conflict],
      }),
    /execution contract conflict/,
  );
});

test("public authorization refuses reordered cases, changed per-case budgets, and provider totals", () => {
  const manifest = createPostSdkCombinedScenarioManifestV2(compositionInput());
  const reordered = planScenarios(
    createScenarioManifest({
      ...withoutDigest(manifest),
      cases: [...manifest.cases].reverse(),
    }),
    COMPILED_PROVIDER_CONFIGURATION,
  );
  assert.throws(
    () => authorizePostSdkCombinedPlanV2(reordered, authorityFor(reordered)),
    /exact public/,
  );
  // A non-Google history case, so a Google history route stays admissible in its place.
  const historyOnly = (scenario: (typeof manifest.cases)[number]) =>
    scenario.behaviorContractIds.length === 1 && scenario.behaviorContractIds[0] === "behavior.chat.history.v1";
  const target = manifest.cases.findIndex((scenario) => scenario.route.providerId !== "google" && historyOnly(scenario));
  assert.ok(target >= 0);
  for (const change of ["budget", "provider"] as const) {
    const changed = createScenarioManifest({
      ...withoutDigest(manifest),
      cases: manifest.cases.map((scenario, index) =>
        index !== target
          ? scenario
          : change === "budget"
            ? { ...scenario, minCalls: 2, maxCalls: 2 }
            : {
                ...scenario,
                route: manifest.cases.find(
                  (item) => item.route.providerId === "google" && historyOnly(item),
                )!.route,
              },
      ),
    });
    const plan = planScenarios(changed, COMPILED_PROVIDER_CONFIGURATION);
    assert.throws(
      () => authorizePostSdkCombinedPlanV2(plan, authorityFor(plan)),
      /exact public/,
    );
  }
});

test("history classification recognizes only the two fixed authority shapes", () => {
  for (const additionalGatewayCases of [[], injectedManifests()]) {
    const plan = planScenarios(
      createPostSdkCombinedScenarioManifestV2({
        ...compositionInput(),
        additionalGatewayCases,
      }),
      COMPILED_PROVIDER_CONFIGURATION,
    );
    const caps =
      additionalGatewayCases.length === 0
        ? { openai: 17, anthropic: 10, google: 9, global: 36 }
        : { openai: 21, anthropic: 12, google: 11, global: 44 };
    const input = {
      orderedCases: plan.orderedCases,
      providerCaps: ["openai", "anthropic", "google"].map((providerId) => ({
        providerId,
        callCap: caps[providerId as "openai" | "anthropic" | "google"],
      })),
      globalCallCap: caps.global,
      caseId: "anthropic-buffered-history",
      groupId: POST_SDK_GATEWAY_CELLS_V2.find(
        (cell) => cell.id === "anthropic-messages-buffered",
      )!.groupId,
    };
    assert.equal(isCombinedAnthropicHistoryFailureAuthorityV2(input), true);
    assert.equal(
      isCombinedAnthropicHistoryFailureAuthorityV2({
        ...input,
        globalCallCap: caps.global + 1,
      }),
      false,
    );
    assert.equal(
      isCombinedAnthropicHistoryFailureAuthorityV2({
        ...input,
        orderedCases: [...input.orderedCases].reverse(),
      }),
      false,
    );
  }
});
