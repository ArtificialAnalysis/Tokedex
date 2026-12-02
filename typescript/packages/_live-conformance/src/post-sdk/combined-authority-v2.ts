import {
  createRunAuthorization,
  type RunAuthorization,
} from "../framework/authorization.js";
import {
  validateConstructedConformancePlan,
  type ConstructedConformancePlan,
} from "../framework/plan.js";
import type { SourceRevision } from "../framework/types.js";
import {
  POST_SDK_GATEWAY_CELLS_V2,
  POST_SDK_RICH_SCENARIOS_V2,
} from "./cohort-v2.js";

/** Fixed public rich SDK plus Node/Docker allowance. */
export const POST_SDK_COMBINED_CALL_CAPS_V2 = Object.freeze({
  openai: 17,
  anthropic: 10,
  google: 9,
  global: 36,
});

export interface PostSdkCombinedAuthorityV2 {
  readonly authorizationId: string;
  readonly runId: string;
  readonly evidenceId: string;
  readonly evidenceDestinationId: string;
  readonly sourceRevision: SourceRevision;
  readonly reviewedSourceDigest: string;
  readonly compiledConfigurationRevision: string;
  readonly compiledConfigurationDigest: string;
  readonly manifestDigest: string;
  readonly scenarioContractRegistryDigest: string;
  readonly planDigest: string;
}

function assertAuthorityMatchesPlan(
  plan: ConstructedConformancePlan,
  authority: PostSdkCombinedAuthorityV2,
): void {
  const values: readonly [string, string, string][] = [
    [
      "reviewed source digest",
      plan.source.reviewedSourceDigest,
      authority.reviewedSourceDigest,
    ],
    [
      "compiled configuration revision",
      plan.source.compiledConfigurationRevision,
      authority.compiledConfigurationRevision,
    ],
    [
      "compiled configuration digest",
      plan.source.compiledConfigurationDigest,
      authority.compiledConfigurationDigest,
    ],
    ["manifest digest", plan.manifestDigest, authority.manifestDigest],
    [
      "scenario contract registry digest",
      plan.scenarioContractRegistryDigest,
      authority.scenarioContractRegistryDigest,
    ],
    ["plan digest", plan.planDigest, authority.planDigest],
  ];
  for (const [label, actual, expected] of values)
    if (actual !== expected)
      throw new Error(`post-SDK combined ${label} does not match authority`);
}

function assertExactCohort(plan: ConstructedConformancePlan): void {
  const cohort = [
    ...POST_SDK_RICH_SCENARIOS_V2.map((scenario) => ({
      caseId: scenario.id,
      minCalls: scenario.minCalls,
      maxCalls: scenario.maxCalls,
    })),
    ...(["node", "docker"] as const).flatMap((runtime) =>
      POST_SDK_GATEWAY_CELLS_V2.map((cell) => ({
        caseId: `post-sdk.${runtime}.${cell.id}.v5`,
        minCalls: 1,
        maxCalls: 1,
      })),
    ),
  ];
  const calls = new Map<string, number>();
  for (const entry of plan.orderedCases) {
    const providerId = entry.scenario.route.providerId;
    calls.set(
      providerId,
      (calls.get(providerId) ?? 0) + entry.scenario.maxCalls,
    );
  }
  const expected = POST_SDK_COMBINED_CALL_CAPS_V2;
  if (
    plan.orderedCases.length !== cohort.length ||
    plan.orderedCases.some((entry, index) => {
      const expectedCase = cohort[index];
      return (
        expectedCase === undefined ||
        entry.scenario.caseId !== expectedCase.caseId ||
        entry.scenario.minCalls !== expectedCase.minCalls ||
        entry.scenario.maxCalls !== expectedCase.maxCalls
      );
    }) ||
    [...calls.values()].reduce((sum, value) => sum + value, 0) !==
      expected.global ||
    calls.get("openai") !== expected.openai ||
    calls.get("anthropic") !== expected.anthropic ||
    calls.get("google") !== expected.google ||
    [...calls.keys()].some(
      (providerId) =>
        providerId !== "openai" &&
        providerId !== "anthropic" &&
        providerId !== "google",
    )
  ) {
    throw new Error(
      "post-SDK live authority requires the exact public 36-call cohort",
    );
  }
}

/**
 * Pure authority construction. The caller must have already built and sealed
 * the complete rich-SDK plus Node/Docker plan; this helper neither
 * reads the environment nor performs a provider request.
 */
export function authorizePostSdkCombinedPlanV2(
  planInput: ConstructedConformancePlan,
  authority: PostSdkCombinedAuthorityV2,
): RunAuthorization {
  const plan = validateConstructedConformancePlan(planInput);
  assertExactCohort(plan);
  assertAuthorityMatchesPlan(plan, authority);
  return createRunAuthorization({
    schemaVersion: "live-conformance-run-authorization.v1",
    authorizationId: authority.authorizationId,
    planDigest: plan.planDigest,
    manifestDigest: plan.manifestDigest,
    scenarioContractRegistryDigest: plan.scenarioContractRegistryDigest,
    source: plan.source,
    sourceRevision: authority.sourceRevision,
    orderedCases: plan.orderedCases,
    providerCaps: [
      { providerId: "openai", callCap: POST_SDK_COMBINED_CALL_CAPS_V2.openai },
      {
        providerId: "anthropic",
        callCap: POST_SDK_COMBINED_CALL_CAPS_V2.anthropic,
      },
      { providerId: "google", callCap: POST_SDK_COMBINED_CALL_CAPS_V2.google },
    ],
    globalCallCap: POST_SDK_COMBINED_CALL_CAPS_V2.global,
    runId: authority.runId,
    evidenceId: authority.evidenceId,
    evidenceDestinationId: authority.evidenceDestinationId,
  });
}
