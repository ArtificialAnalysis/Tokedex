import { POST_SDK_ADAPTIVE_CONTINUATION_OPT_IN_V2, POST_SDK_ADAPTIVE_CONTINUATION_CASE_ID_V2, POST_SDK_ADAPTIVE_CONTINUATION_IMPLEMENTATION_PATHS_V2, createPostSdkAdaptiveContinuationManifestV2, authorizePostSdkAdaptiveContinuationPlanV2 } from "./adaptive-continuation-v2.js";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { getCompiledProviderConfiguration } from "@tokedex/provider-runtime-assets/compiled-runtime-authority";
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
import { contentDigest } from "@tokedex/provider-configuration";
import { planInstalledScenariosV2 as planScenarios } from './installed-plan-v2.js';
import { EXTERNAL_GATEWAY_EXECUTOR_IMPLEMENTATION_PATHS_V2, externalGatewayExecutorClosureDigestFromRecordsV2 } from "./external-gateway-contract-v2.js";
import { createPostSdkCombinedScenarioManifestV2 } from "./rich-scenarios-v2.js";
import { POST_SDK_GATEWAY_CELLS_V2, POST_SDK_RICH_SCENARIOS_V2 } from "./cohort-v2.js";
import { nativeResponseForGatewayCellV2, publicRequestForGatewayCellV2, assertGatewayCellNativeOutputCapV2 } from "./gateway-cell-fixtures-v2.js";
import { assertPublicGatewayResponseV2 } from "./public-response-v2.js";
import { prepareDockerStateV2, reclaimDockerStateV2 } from "./built-docker-gateway-v2.js";
import { authorizePostSdkCombinedPlanV2 } from "./combined-authority-v2.js";
import { createRunAuthorization } from "../framework/authorization.js";
import {
  POST_SDK_ADAPTIVE_CONTINUATION_LIVE_AUTHORITY_ENV_NAMES_V2,
  parsePostSdkAdaptiveContinuationLiveAuthorityV2,
  runPostSdkAdaptiveContinuationLiveWithDependenciesV2,
  POST_SDK_LIVE_AUTHORITY_ENV_NAMES_V2,
  POST_SDK_LIVE_OPT_IN_V2,
  postSdkEvidenceDestinationIdV2,
  parsePostSdkLiveAuthorityV2,
  resolvePostSdkCredentialV2,
  runPostSdkLiveWithDependenciesV2,
  runPreparedPostSdkLiveWithDependenciesV2,
  validatePostSdkCredentialReferenceOverridesV2,
  POST_SDK_ADAPTIVE_DIAGNOSTIC_LIVE_AUTHORITY_ENV_NAMES_V2,
  POST_SDK_ADAPTIVE_DIAGNOSTIC_LIVE_OPT_IN_V2,
  parsePostSdkAdaptiveDiagnosticLiveAuthorityV2,
  runPostSdkAdaptiveDiagnosticLiveWithDependenciesV2,
  isPostSdkTrustedCheckoutRootV2,
} from "./live-run-v2.js";
import {
  POST_SDK_ADAPTIVE_DIAGNOSTIC_IMPLEMENTATION_PATHS_V2,
  createPostSdkAdaptiveDiagnosticManifestV2,
} from "./adaptive-diagnostic-manifest-v2.js";
import { implementationClosureDigest } from "../framework/implementation-closure.js";
import { validateFinalEvidenceV2 } from './run-controller-v2.js';
import { HISTORY_DIAGNOSTIC_FAILURE_KINDS_V2, isCombinedAnthropicHistoryFailureAuthorityV2 } from './history-diagnostic-v2.js';

const runPostSdkLiveV2 = runPostSdkLiveWithDependenciesV2;

test("Docker state preparation changes only the disposable state mount ownership", async () => {
  const commands: string[][] = [];
  await prepareDockerStateV2({
    tag: "tokedex-post-sdk-test:state",
    state: "/tmp/tokedex-post-sdk-test/state",
    dockerCommand: async (args) => { commands.push([...args]); return ""; },
  });
  assert.deepEqual(commands, [[
    "run", "--rm", "--network", "none", "--user", "0:0",
    "--mount", "type=bind,src=/tmp/tokedex-post-sdk-test/state,dst=/state",
    "--entrypoint", "sh", "tokedex-post-sdk-test:state", "-c",
    "chown node:node /state && chmod 700 /state",
  ]]);
});

test("Docker state reclaimer mounts only the state parent and deletes only state", async () => {
  const commands: string[][] = [];
  const sources: (string | undefined)[] = [];
  await reclaimDockerStateV2({
    tag: "tokedex-post-sdk-test:reclaimer",
    state: "/tmp/tokedex-post-sdk-test/state",
    dockerCommand: async (args, source) => {
      commands.push([...args]);
      sources.push(source);
      return "";
    },
  });
  assert.match(commands[0]![4]!, /^tokedex-post-sdk-state-[0-9-]+$/u);
  assert.match(sources[0] ?? "", /"?path"?: "\/qa\/state"/u);
  assert.match(sources[0] ?? "", /"?operation"?: "remove"/u);
  assert.deepEqual(commands, [[
    "run",
    "--rm",
    "-i",
    "--name",
    commands[0]![4],
    "--network",
    "none",
    "--user",
    "0:0",
    "--mount",
    "type=bind,src=/tmp/tokedex-post-sdk-test,dst=/qa",
    "--entrypoint",
    "node",
    "tokedex-post-sdk-test:reclaimer",
    "--input-type=module",
    "-",
  ]]);
});

type SyntheticDependencies = Parameters<
  typeof runPostSdkLiveWithDependenciesV2
>[0]["dependencies"];

function syntheticDependencies(
  overrides: Partial<SyntheticDependencies>,
): SyntheticDependencies {
  const unavailable = async (): Promise<never> => {
    throw new Error("synthetic dependency was not configured");
  };
  return {
    verifySource: () => {
      throw new Error("synthetic source verifier was not configured");
    },
    credential: () => undefined,
    fetch: unavailable,
    skipDockerSetup: true,
    buildDockerImage: unavailable,
    dockerCommand: unavailable,
    nativeFetch: unavailable,
    gatewayExecution: () => ({ execute: unavailable }),
    ...overrides,
  };
}

const digest = `sha256:${"a".repeat(64)}`;

function authorityEnvironment(): Record<(typeof POST_SDK_LIVE_AUTHORITY_ENV_NAMES_V2)[number], string> {
  return {
    AA_ROUTER_POST_SDK_LIVE_RUN: POST_SDK_LIVE_OPT_IN_V2,
    AA_ROUTER_POST_SDK_AUTHORIZATION_ID: "authorization.post-sdk.live",
    AA_ROUTER_POST_SDK_RUN_ID: "run.post-sdk.live",
    AA_ROUTER_POST_SDK_EVIDENCE_ID: "evidence.post-sdk.live",
    AA_ROUTER_POST_SDK_EVIDENCE_DESTINATION_ID: postSdkEvidenceDestinationIdV2("/tmp/tokedex-post-sdk-evidence"),
    AA_ROUTER_POST_SDK_EVIDENCE_DIRECTORY: "/tmp/tokedex-post-sdk-evidence",
    AA_ROUTER_POST_SDK_BUDGET_ID: "budget.post-sdk.live",
    AA_ROUTER_POST_SDK_REVIEWED_SOURCE_DIGEST: digest,
    AA_ROUTER_POST_SDK_COMPILED_CONFIGURATION_REVISION: digest,
    AA_ROUTER_POST_SDK_COMPILED_CONFIGURATION_DIGEST: digest,
    AA_ROUTER_POST_SDK_MANIFEST_DIGEST: digest,
    AA_ROUTER_POST_SDK_SCENARIO_CONTRACT_REGISTRY_DIGEST: digest,
    AA_ROUTER_POST_SDK_PLAN_DIGEST: digest,
    AA_ROUTER_POST_SDK_SOURCE_REPOSITORY_ID: "ArtificialAnalysis/aa-router",
    AA_ROUTER_POST_SDK_SOURCE_OBJECT_FORMAT: "sha1",
    AA_ROUTER_POST_SDK_SOURCE_COMMIT_OID: "b".repeat(40),
    AA_ROUTER_POST_SDK_SOURCE_TREE_OID: "c".repeat(40),
  };
}

test("post-SDK live authority consumes only its closed non-secret vocabulary", () => {
  const values = authorityEnvironment();
  const reads: string[] = [];
  const parsed = parsePostSdkLiveAuthorityV2((name) => {
    reads.push(name);
    return values[name];
  });
  assert.deepEqual(reads, POST_SDK_LIVE_AUTHORITY_ENV_NAMES_V2);
  assert.equal(parsed.optIn, POST_SDK_LIVE_OPT_IN_V2);
  assert.equal(parsed.evidenceDirectory, values.AA_ROUTER_POST_SDK_EVIDENCE_DIRECTORY);
  assert.ok(reads.every((name) => !/(?:API_KEY|TOKEN|SECRET|CREDENTIAL)/u.test(name)));
});

test("post-SDK live authority rejects incomplete, loose, and escaping preflight values before gateway composition", () => {
  const directory = "/tmp/tokedex-post-sdk-evidence";
  const v2Destination = `destination.post-sdk.${contentDigest("post-sdk-live-evidence-destination.v2", { directory } as never).slice("sha256:".length)}`;
  for (const patch of [
    { AA_ROUTER_POST_SDK_LIVE_RUN: "1" },
    { AA_ROUTER_POST_SDK_LIVE_RUN: "post-sdk.combined-43.v2" },
    { AA_ROUTER_POST_SDK_PLAN_DIGEST: "" },
    { AA_ROUTER_POST_SDK_EVIDENCE_DIRECTORY: "relative/evidence" },
    { AA_ROUTER_POST_SDK_EVIDENCE_DIRECTORY: "/tmp/evidence/../escape" },
    { AA_ROUTER_POST_SDK_EVIDENCE_DESTINATION_ID: "destination.post-sdk.wrong" },
    { AA_ROUTER_POST_SDK_EVIDENCE_DESTINATION_ID: v2Destination },
  ]) {
    const values = { ...authorityEnvironment(), ...patch };
    assert.throws(() => parsePostSdkLiveAuthorityV2((name) => values[name]));
  }
});

test("credential reference overrides are exact, selected, and read once without fallback", () => {
  const googleDeployment = COMPILED_PROVIDER_CONFIGURATION.deployments.find(
    (deployment) => deployment.credentialResolverRef.kind === "environment" && deployment.credentialResolverRef.reference === "GEMINI_API_KEY",
  );
  assert.ok(googleDeployment !== undefined);
  const reads: string[] = [];
  assert.equal(
    resolvePostSdkCredentialV2(googleDeployment, "google.api-key", (name) => {
      reads.push(name);
      return name === "GOOGLE_AI_API_KEY" ? "mapped-google-credential" : "original-google-credential";
    }),
    "mapped-google-credential",
  );
  assert.deepEqual(reads, ["GOOGLE_AI_API_KEY"]);

  for (const mappedValue of [undefined, ""] as const) {
    const missingReads: string[] = [];
    assert.equal(
      resolvePostSdkCredentialV2(googleDeployment, "google.api-key", (name) => {
        missingReads.push(name);
        return mappedValue;
      }),
      undefined,
    );
    assert.deepEqual(missingReads, ["GOOGLE_AI_API_KEY"]);
  }

  for (const [references, overrides] of [
    [[{ kind: "environment", reference: "OPENAI_API_KEY" }], { GEMINI_API_KEY: "GOOGLE_AI_API_KEY" }],
    [[{ kind: "sealed", reference: "GEMINI_API_KEY" }], { GEMINI_API_KEY: "GOOGLE_AI_API_KEY" }],
    [[{ kind: "environment", reference: "GEMINI_API_KEY" }], { GEMINI_API_KEY: "" }],
  ] as const) {
    assert.throws(() => validatePostSdkCredentialReferenceOverridesV2(references, overrides));
  }
});

test("a missing mapped Google credential closes its reserved case before transport", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-post-sdk-live-mapped-google-missing-"));
  const credentialReads: string[] = [];
  const calls = new Map<string, number>();
  try {
    await assert.rejects(
      runPostSdkLiveV2({
        authority: await sealedAuthority(directory),
        dependencies: syntheticDependencies({
          verifySource: () => undefined,
          credential: (name) => {
            credentialReads.push(name);
            return name === "GOOGLE_AI_API_KEY" ? undefined : `synthetic-${name}`;
          },
          skipDockerSetup: true,
          dockerCommand: async () => "",
          nativeFetch: async ({ caseBinding }) => {
            assert.notEqual(
              caseBinding.authority.scenario.route.authProfileId,
              "google.api-key",
              "missing mapped Google credential must prevent native transport",
            );
            const scenario = POST_SDK_RICH_SCENARIOS_V2.find(
              (candidate) => candidate.id === caseBinding.authority.scenario.caseId,
            );
            assert.ok(scenario !== undefined, "Google failure occurs before gateway execution");
            const call = (calls.get(scenario.id) ?? 0) + 1;
            calls.set(scenario.id, call);
            const cell = POST_SDK_GATEWAY_CELLS_V2.find(
              (candidate) => candidate.id === scenario.cellId,
            );
            assert.ok(cell !== undefined);
            return richSyntheticResponse({ scenario, call, model: cell.model });
          },
          gatewayExecution: () => ({
            execute: async () => {
              throw new Error("gateway must not launch before mapped Google credential failure");
            },
          }),
        }),
      }),
      /missing-credential/,
    );
    assert.equal(credentialReads.filter((name) => name === "GOOGLE_AI_API_KEY").length, 1);
    assert.equal(credentialReads.filter((name) => name === "GEMINI_API_KEY").length, 0);
    const files = await readdir(directory);
    assert.equal(files.length, 1);
    const evidence = JSON.parse(await readFile(join(directory, files[0]!), "utf8")) as {
      rows: readonly {
        phase: string;
        reason?: string;
        caseId: string;
      }[];
      status: string;
      reason: string;
    };
    const failed = evidence.rows.find(
      (row) => row.phase === "terminal" && row.reason === "missing-credential",
    );
    assert.ok(failed !== undefined);
    assert.equal(evidence.status, "blocked");
    assert.equal(evidence.reason, "missing-credential");
    assert.equal(
      evidence.rows.filter((row) => row.caseId === failed.caseId && row.phase === "reserved").length,
      1,
    );
    assert.equal(
      evidence.rows.filter((row) => row.caseId === failed.caseId && row.phase === "attempted").length,
      0,
    );
    assert.equal(
      evidence.rows.filter((row) => row.caseId === failed.caseId && row.phase === "settled").length,
      0,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// planScenarios deeply freezes its constructed artifacts. Only those immutable
// inputs are shared; each run still parses its own destination authority and
// constructs fresh budgets, controllers and evidence through the real runner.
let combinedFixturePlan: Promise<ReturnType<typeof planScenarios>> | undefined;

async function sealedAuthority(directory: string) {
  const plan = await (combinedFixturePlan ??= (async () => {
    const root = new URL("../../../../../package.json", import.meta.url);
    const repositoryRoot = new URL(".", root);
    const sources = await Promise.all(EXTERNAL_GATEWAY_EXECUTOR_IMPLEMENTATION_PATHS_V2.map(async (repoRelativePath) => ({ repoRelativePath, sourceText: await readFile(new URL(repoRelativePath, repositoryRoot), "utf8") })));
    return planScenarios(createPostSdkCombinedScenarioManifestV2({ compiled: COMPILED_PROVIDER_CONFIGURATION, reviewId: "review.post-sdk.public-36.v1", implementationClosureDigest: externalGatewayExecutorClosureDigestFromRecordsV2(sources), externalGatewayImplementationSources: sources }), COMPILED_PROVIDER_CONFIGURATION);
  })());
  return parsePostSdkLiveAuthorityV2((name) => ({
    ...authorityEnvironment(),
    AA_ROUTER_POST_SDK_EVIDENCE_DIRECTORY: directory,
    AA_ROUTER_POST_SDK_EVIDENCE_DESTINATION_ID: postSdkEvidenceDestinationIdV2(directory),
    AA_ROUTER_POST_SDK_REVIEWED_SOURCE_DIGEST: plan.source.reviewedSourceDigest,
    AA_ROUTER_POST_SDK_COMPILED_CONFIGURATION_REVISION: plan.source.compiledConfigurationRevision,
    AA_ROUTER_POST_SDK_COMPILED_CONFIGURATION_DIGEST: plan.source.compiledConfigurationDigest,
    AA_ROUTER_POST_SDK_MANIFEST_DIGEST: plan.manifestDigest,
    AA_ROUTER_POST_SDK_SCENARIO_CONTRACT_REGISTRY_DIGEST: plan.scenarioContractRegistryDigest,
    AA_ROUTER_POST_SDK_PLAN_DIGEST: plan.planDigest,
  })[name]);
}

function adaptiveDiagnosticAuthorityEnvironment() {
  const digest = `sha256:${"a".repeat(64)}`;
  return {
    AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_LIVE_RUN: POST_SDK_ADAPTIVE_DIAGNOSTIC_LIVE_OPT_IN_V2,
    AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_AUTHORIZATION_ID: "authorization.post-sdk.adaptive-diagnostic",
    AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_RUN_ID: "run.post-sdk.adaptive-diagnostic",
    AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_EVIDENCE_ID: "evidence.post-sdk.adaptive-diagnostic",
    AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_EVIDENCE_DESTINATION_ID: "destination.post-sdk.pending",
    AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_EVIDENCE_DIRECTORY: "/tmp/tokedex-post-sdk-adaptive-diagnostic-evidence",
    AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_BUDGET_ID: "budget.post-sdk.adaptive-diagnostic",
    AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_REVIEWED_SOURCE_DIGEST: digest,
    AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_COMPILED_CONFIGURATION_REVISION: digest,
    AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_COMPILED_CONFIGURATION_DIGEST: digest,
    AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_MANIFEST_DIGEST: digest,
    AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_SCENARIO_CONTRACT_REGISTRY_DIGEST: digest,
    AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_PLAN_DIGEST: digest,
    AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_SOURCE_REPOSITORY_ID: "ArtificialAnalysis/aa-router",
    AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_SOURCE_OBJECT_FORMAT: "sha1",
    AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_SOURCE_COMMIT_OID: "b".repeat(40),
    AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_SOURCE_TREE_OID: "c".repeat(40),
  };
}

let adaptiveDiagnosticFixturePlan: Promise<ReturnType<typeof planScenarios>> | undefined;

async function sealedAdaptiveDiagnosticAuthority(directory: string) {
  const plan = await (adaptiveDiagnosticFixturePlan ??= (async () => {
    const root = new URL("../../../../../package.json", import.meta.url);
    const repositoryRoot = new URL(".", root);
    const sources = await Promise.all(POST_SDK_ADAPTIVE_DIAGNOSTIC_IMPLEMENTATION_PATHS_V2.map(async (repoRelativePath) => ({ repoRelativePath, sourceText: await readFile(new URL(repoRelativePath, repositoryRoot), "utf8") })));
    const closure = implementationClosureDigest(sources.map((record) => ({ repoRelativePath: record.repoRelativePath, contentDigest: contentDigest("live-conformance-implementation-source.v1", record) })));
    return planScenarios(createPostSdkAdaptiveDiagnosticManifestV2({ compiled: COMPILED_PROVIDER_CONFIGURATION, reviewId: "review.post-sdk.anthropic.adaptive-diagnostic.initial.v5", implementationClosureDigest: closure }), COMPILED_PROVIDER_CONFIGURATION);
  })());
  return parsePostSdkAdaptiveDiagnosticLiveAuthorityV2((name) => ({
    ...adaptiveDiagnosticAuthorityEnvironment(),
    AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_EVIDENCE_DIRECTORY: directory,
    AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_EVIDENCE_DESTINATION_ID: postSdkEvidenceDestinationIdV2(directory),
    AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_REVIEWED_SOURCE_DIGEST: plan.source.reviewedSourceDigest,
    AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_COMPILED_CONFIGURATION_REVISION: plan.source.compiledConfigurationRevision,
    AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_COMPILED_CONFIGURATION_DIGEST: plan.source.compiledConfigurationDigest,
    AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_MANIFEST_DIGEST: plan.manifestDigest,
    AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_SCENARIO_CONTRACT_REGISTRY_DIGEST: plan.scenarioContractRegistryDigest,
    AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_PLAN_DIGEST: plan.planDigest,
  })[name]);
}

test("adaptive diagnostic authority has a distinct closed vocabulary", () => {
  const values = adaptiveDiagnosticAuthorityEnvironment();
  const reads: string[] = [];
  assert.throws(() => parsePostSdkAdaptiveDiagnosticLiveAuthorityV2((name) => {
    reads.push(name);
    return values[name];
  }));
  assert.deepEqual(reads, POST_SDK_ADAPTIVE_DIAGNOSTIC_LIVE_AUTHORITY_ENV_NAMES_V2);
  assert.ok(reads.every((name) => !/(?:API_KEY|TOKEN|SECRET|CREDENTIAL)/u.test(name)));
});

test("adaptive diagnostic closure includes common composition and changes on source mutation", async () => {
  assert.ok(POST_SDK_ADAPTIVE_DIAGNOSTIC_IMPLEMENTATION_PATHS_V2.includes("typescript/packages/_live-conformance/src/post-sdk/binding-v2.ts"));
  assert.ok(POST_SDK_ADAPTIVE_DIAGNOSTIC_IMPLEMENTATION_PATHS_V2.includes("typescript/packages/_live-conformance/src/post-sdk/evidence-persistence-v2.ts"));
  assert.ok(POST_SDK_ADAPTIVE_DIAGNOSTIC_IMPLEMENTATION_PATHS_V2.includes("typescript/packages/_live-conformance/src/post-sdk/rich-scenarios-v2.ts"));
  assert.ok(POST_SDK_ADAPTIVE_DIAGNOSTIC_IMPLEMENTATION_PATHS_V2.includes("typescript/packages/_live-conformance/src/post-sdk/external-gateway-contract-v2.ts"));
  const root = new URL("../../../../../package.json", import.meta.url);
  const repositoryRoot = new URL(".", root);
  const sources = await Promise.all(POST_SDK_ADAPTIVE_DIAGNOSTIC_IMPLEMENTATION_PATHS_V2.map(async (repoRelativePath) => ({ repoRelativePath, sourceText: await readFile(new URL(repoRelativePath, repositoryRoot), "utf8") })));
  const closure = (records: readonly { readonly repoRelativePath: string; readonly sourceText: string }[]) => implementationClosureDigest(records.map((record) => ({ repoRelativePath: record.repoRelativePath, contentDigest: contentDigest("live-conformance-implementation-source.v1", record) })));
  const sealed = closure(sources);
  for (const [index, source] of sources.entries()) {
    const mutated = [...sources];
    mutated[index] = { ...source, sourceText: `${source.sourceText}\n// mutation` };
    assert.notEqual(closure(mutated), sealed, source.repoRelativePath);
  }
});

test("adaptive diagnostic source rejection occurs before credential acquisition", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-post-sdk-adaptive-source-"));
  try {
    const authority = await sealedAdaptiveDiagnosticAuthority(directory);
    let credentialReads = 0;
    await assert.rejects(runPostSdkAdaptiveDiagnosticLiveWithDependenciesV2({
      authority,
      dependencies: { verifySource: () => { throw new Error("wrong source"); }, credential: () => { credentialReads += 1; return "synthetic"; }, fetch: globalThis.fetch },
    }), /wrong source/u);
    assert.equal(credentialReads, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function sse(frames: readonly Record<string, unknown>[]): Response {
  return new Response(
    [...frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`), "data: [DONE]\n\n"].join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function richSyntheticResponse(input: {
  readonly scenario: (typeof POST_SDK_RICH_SCENARIOS_V2)[number];
  readonly call: number;
  readonly model: string;
  readonly adaptiveToolOnFirstCall?: boolean;
  readonly adaptiveNeverTool?: boolean;
}): Response {
  const { scenario, call, model } = input;
  const tool = scenario.kind.includes("function") || scenario.kind.includes("signed-tool");
  const stream = scenario.kind.includes("stream") || scenario.kind.includes("function-encrypted-state") || scenario.cellId === "google-generate-content-streamed";
  if (scenario.cellId.startsWith("openai-responses")) {
    const responseTool = scenario.kind === "function-encrypted-state-three-turn-tool-roundtrip-low" ? call === 2 : tool && call === 1;
    const reasoning = { type: "reasoning", id: "rs-1", status: "completed", content: [], summary: [{ type: "summary_text", text: "reasoned" }], encrypted_content: "encrypted-state" };
    const functionCall = { type: "function_call", id: "fc-1", call_id: "call_weather", name: "get_weather", arguments: '{"city":"Paris"}', status: "completed" };
    const message = { type: "message", id: "msg-1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "alpha", annotations: [] }] };
    const response = { id: `resp-${call}`, object: "response", created_at: 1, model, status: "completed", output: responseTool ? [reasoning, functionCall] : [reasoning, message], usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } };
    if (!stream) return Response.json(response);
    const output = responseTool
      ? [{ type: "response.output_item.added", sequence_number: 1, output_index: 0, item: { ...reasoning, status: "in_progress", summary: [] } }, { type: "response.output_item.done", sequence_number: 2, output_index: 0, item: reasoning }, { type: "response.output_item.added", sequence_number: 3, output_index: 1, item: { ...functionCall, status: "in_progress" } }, { type: "response.function_call_arguments.done", sequence_number: 4, output_index: 1, item_id: "fc-1", name: "get_weather", arguments: '{"city":"Paris"}' }, { type: "response.output_item.done", sequence_number: 5, output_index: 1, item: functionCall }]
      : [{ type: "response.output_item.done", sequence_number: 1, output_index: 0, item: reasoning }, { type: "response.output_text.delta", sequence_number: 2, output_index: 1, item_id: "msg-1", content_index: 0, delta: "alpha", logprobs: [] }, { type: "response.output_item.done", sequence_number: 3, output_index: 1, item: message }];
    return sse([{ type: "response.created", sequence_number: 0, response: { ...response, status: "in_progress", output: [] } }, ...output, { type: "response.completed", sequence_number: responseTool ? 6 : 4, response }]);
  }
  if (scenario.cellId.startsWith("openai-chat")) {
    // The Chat Group is translated onto Responses: the upstream answers in Responses.
    const functionCall = { type: "function_call", id: "fc-1", call_id: "call_weather", name: "get_weather", arguments: '{"city":"Paris"}', status: "completed" };
    const message = { type: "message", id: "msg-1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "alpha", annotations: [] }] };
    const response = { id: `resp-${call}`, object: "response", created_at: 1, model, status: "completed", output: [tool && call === 1 ? functionCall : message], usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } };
    if (!scenario.cellId.endsWith("streamed")) return Response.json(response);
    const part = { type: "output_text", text: "", annotations: [] };
    return sse([
      { type: "response.created", sequence_number: 0, response: { ...response, status: "in_progress", output: [] } },
      { type: "response.output_item.added", sequence_number: 1, output_index: 0, item: { ...message, status: "in_progress", content: [] } },
      { type: "response.content_part.added", sequence_number: 2, output_index: 0, item_id: "msg-1", content_index: 0, part },
      { type: "response.output_text.delta", sequence_number: 3, output_index: 0, item_id: "msg-1", content_index: 0, delta: "alpha", logprobs: [] },
      { type: "response.output_text.done", sequence_number: 4, output_index: 0, item_id: "msg-1", content_index: 0, text: "alpha", logprobs: [] },
      { type: "response.content_part.done", sequence_number: 5, output_index: 0, item_id: "msg-1", content_index: 0, part: message.content[0] },
      { type: "response.output_item.done", sequence_number: 6, output_index: 0, item: message },
      { type: "response.completed", sequence_number: 7, response },
    ]);
  }
  if (scenario.cellId.startsWith("anthropic")) {
    const adaptive = scenario.kind === "adaptive-signed-tool-continuation";
    const toolResponse = tool && (adaptive
      ? input.adaptiveNeverTool ? false : input.adaptiveToolOnFirstCall ? call === 1 : call === 2
      : call === 1);
    const content = toolResponse ? [{ type: "thinking", thinking: "reasoned", signature: "anthropic-signature" }, { type: "tool_use", id: "toolu_weather", name: "get_weather", input: { city: "Paris" } }] : scenario.id === "anthropic-buffered-adaptive-signed-state-xhigh-math" ? [{ type: "thinking", thinking: "", signature: "anthropic-signature" }, { type: "text", text: "1199, no" }] : scenario.kind.includes("reasoning") || adaptive ? [{ type: "thinking", thinking: "reasoned", signature: "anthropic-signature" }, { type: "text", text: "alpha" }] : [{ type: "text", text: "alpha" }];
    const adaptiveReplayCall = input.adaptiveNeverTool
      ? -1
      : input.adaptiveToolOnFirstCall ? 2 : 3;
    if ((stream || (adaptive && call === adaptiveReplayCall)) && (!adaptive || call === adaptiveReplayCall)) return new Response([
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg-stream", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 2, output_tokens: 0 } } })}\n\n`,
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"alpha"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":1}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join(""), { headers: { "content-type": "text/event-stream" } });
    return Response.json({ id: `msg-${call}`, type: "message", role: "assistant", model, content, stop_reason: toolResponse ? "tool_use" : "end_turn", stop_sequence: null, usage: { input_tokens: 2, output_tokens: 1 } });
  }
  const functionCall = tool && call === 1;
  const parts = functionCall ? [{ functionCall: { name: "get_weather", args: { city: "Paris" } }, thoughtSignature: "google-signature" }] : [...(scenario.kind.includes("reasoning") ? [{ text: "reasoned", thought: true, thoughtSignature: "google-signature" }] : []), { text: "alpha" }];
  const body = { responseId: `google-${call}`, modelVersion: model, candidates: [{ index: 0, content: { role: "model", parts }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, thoughtsTokenCount: scenario.kind.includes("reasoning") ? 1 : 0, totalTokenCount: scenario.kind.includes("reasoning") ? 4 : 3 } };
  return stream ? new Response(`data: ${JSON.stringify(body)}\n\n`, { headers: { "content-type": "text/event-stream" } }) : Response.json(body);
}

test('combined Anthropic history retains closed failure labels without changing requests or stop-first accounting', async () => {
  for (const [target, failure, expectedReason, expectedCalls] of [
    ['anthropic-buffered-history', 'malformed', 'provider-return-failed', 10],
    ['anthropic-buffered-history', 'formatting', 'history-text-mismatch-formatting', 10],
    ['openai-chat-buffered-history', 'malformed', 'executor-rejected', 1],
  ] as const) {
    const directory = await mkdtemp(join(tmpdir(), 'aa-post-sdk-history-classification-'));
    try {
      const authority = await sealedAuthority(directory);
      const calls = new Map<string, number>(); let credentialReads = 0; let gatewayCalls = 0;
      await assert.rejects(runPostSdkLiveV2({ authority, dependencies: syntheticDependencies({
        verifySource: () => undefined,
        credential: () => { credentialReads += 1; return 'synthetic'; },
        gatewayExecution: () => ({ execute: async () => { gatewayCalls += 1; throw new Error('gateway must not launch'); } }),
        nativeFetch: async ({ caseBinding, request }) => {
          const caseId = caseBinding.authority.scenario.caseId;
          const call = (calls.get(caseId) ?? 0) + 1; calls.set(caseId, call);
          const scenario = POST_SDK_RICH_SCENARIOS_V2.find(item => item.id === caseId)!;
          const model = caseBinding.authority.scenario.route.upstreamModelId;
          if (caseId !== target) return richSyntheticResponse({ scenario, call, model });
          if (target === 'anthropic-buffered-history') {
            assert.deepEqual(await request.json(), {
              model: 'claude-sonnet-5', max_tokens: 1024, stream: false,
              messages: [
                { role: 'user', content: 'The agreed retrieval code is alpha.' },
                { role: 'assistant', content: [{ type: 'text', text: 'I will retain the agreed retrieval code.' }] },
                { role: 'user', content: 'What retrieval code did we agree on? Reply only with it.' },
              ],
            });
          }
          if (failure === 'malformed') return Response.json({ invalid: 'synthetic payload must not escape' });
          return Response.json({ id: 'synthetic-id', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: '**ALPHA**' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 2, output_tokens: 1 } });
        },
      }) }), new RegExp(expectedReason, 'u'));
      const files = await readdir(directory); assert.equal(files.length, 1);
      const serialized = await readFile(join(directory, files[0]!), 'utf8');
      const evidence = validateFinalEvidenceV2(JSON.parse(serialized));
      assert.equal(evidence.status, 'failed'); assert.equal(evidence.reason, expectedReason);
      assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls, credentialReads, gatewayCalls], [expectedCalls, expectedCalls, expectedCalls, expectedCalls, 0]);
      assert.equal(evidence.rows.find(row => row.caseId === target && row.phase === 'terminal')?.reason, expectedReason);
      assert.equal(evidence.diagnostic, undefined);
      assert.equal(evidence.rows.filter(row => row.reason === 'not-run-stop-first').length, target === 'anthropic-buffered-history' ? 23 : 29);
      assert.ok(!serialized.includes('must not escape'));
      const { contentDigest: _digest, ...body } = evidence;
      const reseal = (value: typeof body) => ({ ...value, contentDigest: contentDigest('live-conformance-evidence.v3', value as never) });
      if (target === 'anthropic-buffered-history' && failure === 'malformed') {
        const input = { orderedCases: evidence.orderedCases, providerCaps: evidence.providerCalls, globalCallCap: evidence.globalCallCap, caseId: target, groupId: 'anthropic-claude-sonnet-5-messages' };
        assert.equal(isCombinedAnthropicHistoryFailureAuthorityV2(input), true);
        for (const mutation of [
          { ...input, caseId: 'anthropic-streaming-text' },
          { ...input, groupId: 'google-gemini-3-5-flash-lite-generate-content' },
          { ...input, globalCallCap: 45 },
          { ...input, orderedCases: input.orderedCases.map(item => item.scenario.caseId === target ? { ...item, scenario: { ...item.scenario, route: { ...item.scenario.route, providerId: 'google' } } } : item) },
          { ...input, orderedCases: input.orderedCases.map(item => item.scenario.caseId === target ? { ...item, executorContractId: 'executor.post-sdk.anthropic.history-diagnostic.buffered.v2' } : item) },
        ]) assert.equal(isCombinedAnthropicHistoryFailureAuthorityV2(mutation), false);
        const wrongProvider = { ...body, orderedCases: body.orderedCases.map(item => item.scenario.caseId === target ? { ...item, scenario: { ...item.scenario, route: { ...item.scenario.route, providerId: 'google' } } } : item) };
        assert.throws(() => validateFinalEvidenceV2(reseal(wrongProvider)));
        const fakeDiagnostic = { ...body, status: 'diagnostic-completed' as const, reason: 'diagnostic-observed' as const, rows: body.rows.map(row => row.caseId === target ? { ...row, ...(row.executor === 'rejected' ? { executor: 'completed' as const } : {}), ...(row.phase === 'terminal' ? { reason: 'diagnostic-observed' as const } : {}) } : row) };
        assert.throws(() => validateFinalEvidenceV2(reseal(fakeDiagnostic)));
      } else if (target === 'openai-chat-buffered-history') {
        for (const reason of HISTORY_DIAGNOSTIC_FAILURE_KINDS_V2) {
          const wrongCase = { ...body, reason, rows: body.rows.map(row => row.caseId === target && row.phase === 'terminal' ? { ...row, reason } : row) };
          assert.throws(() => validateFinalEvidenceV2(reseal(wrongCase)), /history failure reason requires/);
        }
      }
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
});

test("actual live runner records a missing first credential as 1/0/0 without gateway or fetch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-post-sdk-live-runner-"));
  try {
    let gateways = 0; let fetches = 0;
    await assert.rejects(runPostSdkLiveV2({
      authority: await sealedAuthority(directory),
      dependencies: syntheticDependencies({ verifySource: () => undefined, credential: () => undefined, skipDockerSetup: true, dockerCommand: async () => "", nativeFetch: async () => { fetches += 1; return new Response("unexpected"); }, gatewayExecution: () => ({ execute: async () => { gateways += 1; throw new Error("gateway must not launch"); } }) }),
    }), /missing-credential/);
    assert.equal(gateways, 0); assert.equal(fetches, 0);
    const files = await readdir(directory);
    assert.equal(files.length, 1);
    const evidence = JSON.parse(await readFile(join(directory, files[0]!), "utf8")) as { reservedCalls: number; attemptedCalls: number; settledCalls: number };
    assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [1, 0, 0]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("actual live runner persists a settled failed native fetch without launching a gateway", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-post-sdk-live-runner-"));
  try {
    let gateways = 0;
    await assert.rejects(
      runPostSdkLiveV2({
        authority: await sealedAuthority(directory),
        dependencies: syntheticDependencies({
          verifySource: () => undefined,
          credential: () => "test-credential",
          skipDockerSetup: true,
          dockerCommand: async () => "",
          nativeFetch: async () => {
            throw new Error("synthetic native transport failure");
          },
          gatewayExecution: () => ({
            execute: async () => {
              gateways += 1;
              throw new Error("gateway must not launch before rich failure");
            },
          }),
        }),
      }),
      /network/,
    );
    assert.equal(gateways, 0);
    const files = await readdir(directory);
    assert.equal(files.length, 1);
    const evidence = JSON.parse(await readFile(join(directory, files[0]!), "utf8")) as {
      reservedCalls: number;
      attemptedCalls: number;
      settledCalls: number;
    };
    assert.deepEqual(
      [evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls],
      [1, 1, 1],
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("actual live runner rejects final 307/308 redirects before the loopback target", async () => {
  for (const status of [307, 308]) {
    const directory = await mkdtemp(join(tmpdir(), "aa-post-sdk-live-redirect-"));
    let redirectHits = 0;
    let targetHits = 0;
    let observedSyntheticAuth: string | undefined;
    const server = createServer((request, response) => {
      if (request.url === "/target") {
        targetHits += 1;
        response.end("unexpected target");
        return;
      }
      redirectHits += 1;
      const auth =
        request.headers.authorization ??
        request.headers["x-api-key"] ??
        request.headers["x-goog-api-key"];
      observedSyntheticAuth = typeof auth === "string" ? auth : undefined;
      response.writeHead(status, { location: "/target" });
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address !== null && typeof address !== "string");
    const redirectOrigin = `http://127.0.0.1:${address.port}`;
    try {
      const { nativeFetch: _nativeFetch, ...dependenciesWithoutNativeFetch } = syntheticDependencies({
        verifySource: () => undefined,
        credential: () => "test-credential",
        skipDockerSetup: true,
        dockerCommand: async () => "",
        fetch: async (_request, init) => globalThis.fetch(`${redirectOrigin}/redirect`, init),
        gatewayExecution: () => ({
          execute: async () => {
            throw new Error("gateway must not launch before redirect rejection");
          },
        }),
      });
      await assert.rejects(
        runPostSdkLiveV2({
          authority: await sealedAuthority(directory),
          dependencies: dependenciesWithoutNativeFetch,
        }),
        /network/,
      );
      assert.equal(redirectHits, 1, `final ${status} request must stop at the first redirect response`);
      assert.equal(targetHits, 0, `final ${status} redirect must not reach its target`);
      assert.ok(observedSyntheticAuth?.includes("test-credential"), "synthetic credential is observed only in memory at the redirect responder");
      const files = await readdir(directory);
      assert.equal(files.length, 1);
      const serializedEvidence = await readFile(join(directory, files[0]!), "utf8");
      assert.doesNotMatch(serializedEvidence, /test-credential/);
      assert.doesNotMatch(serializedEvidence, new RegExp(redirectOrigin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      const evidence = JSON.parse(serializedEvidence) as {
        reservedCalls: number;
        attemptedCalls: number;
        settledCalls: number;
        status: string;
        reason: string;
      };
      assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [1, 1, 1]);
      assert.deepEqual([evidence.status, evidence.reason], ["failed", "network"]);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error === undefined ? resolve() : reject(error)));
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test("actual live runner persists cancellation after a final fetch and removes its signal listener", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-post-sdk-live-runner-"));
  const initialListeners = process.listenerCount("SIGINT");
  try {
    await assert.rejects(
      runPostSdkLiveV2({
        authority: await sealedAuthority(directory),
        dependencies: syntheticDependencies({
          verifySource: () => undefined,
          credential: () => "test-credential",
          dockerCommand: async () => "",
          nativeFetch: async () => {
            process.emit("SIGINT");
            return new Response("synthetic late response", { status: 200 });
          },
        }),
      }),
      /cancelled/,
    );
    assert.equal(process.listenerCount("SIGINT"), initialListeners);
    const files = await readdir(directory);
    assert.equal(files.length, 1);
    const evidence = JSON.parse(await readFile(join(directory, files[0]!), "utf8")) as {
      status: string;
      reservedCalls: number;
      attemptedCalls: number;
      settledCalls: number;
    };
    assert.equal(evidence.status, "cancelled");
    assert.deepEqual(
      [evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls],
      [1, 1, 1],
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("actual live runner cleans setup-enabled Docker resources on credential failure", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-post-sdk-live-runner-"));
  try {
    const dockerCommands: string[][] = [];
    let builds = 0;
    await assert.rejects(
      runPostSdkLiveV2({
        authority: await sealedAuthority(directory),
        dependencies: syntheticDependencies({
          verifySource: () => undefined,
          credential: () => undefined,
          skipDockerSetup: false,
          buildDockerImage: async () => {
            builds += 1;
          },
          dockerCommand: async (args) => {
            dockerCommands.push([...args]);
            return "";
          },
        }),
      }),
      /missing-credential/,
    );
    assert.equal(builds, 1);
    assert.deepEqual(dockerCommands.map((args) => args.slice(0, 3)), [
      ["network", "create", "--internal"],
      ["network", "rm", dockerCommands[1]?.[2]],
      ["run", "--rm", "-i"],
      ["image", "rm", "--force"],
    ]);
    const reclaimer = dockerCommands[2]!;
    assert.match(reclaimer[4]!, /^tokedex-post-sdk-state-[0-9-]+$/u);
    assert.deepEqual(reclaimer.slice(5, 10), ["--network", "none", "--user", "0:0", "--mount"]);
    assert.match(reclaimer[10]!, /^type=bind,src=.+,dst=\/qa$/u);
    assert.deepEqual(reclaimer.slice(11), ["--entrypoint", "node", reclaimer[13], "--input-type=module", "-"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("actual live runner reports a state-reclaimer failure after image cleanup", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-post-sdk-live-runner-"));
  try {
    const dockerCommands: string[][] = [];
    await assert.rejects(
      runPostSdkLiveV2({
        authority: await sealedAuthority(directory),
        dependencies: syntheticDependencies({
          verifySource: () => undefined,
          credential: () => undefined,
          skipDockerSetup: false,
          buildDockerImage: async () => undefined,
          dockerCommand: async (args) => {
            dockerCommands.push([...args]);
            if (args[0] === "run" && args[1] === "--rm")
              throw new Error("synthetic state-reclaimer failure");
            return "";
          },
        }),
      }),
      /post-SDK live resource cleanup failed/u,
    );
    assert.deepEqual(dockerCommands.map((args) => args.slice(0, 3)), [
      ["network", "create", "--internal"],
      ["network", "rm", dockerCommands[1]?.[2]],
      ["run", "--rm", "-i"],
      ["image", "rm", "--force"],
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("actual live runner removes an image after partial Docker setup failure", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-post-sdk-live-runner-"));
  try {
    const dockerCommands: string[][] = [];
    await assert.rejects(
      runPostSdkLiveV2({
        authority: await sealedAuthority(directory),
        dependencies: syntheticDependencies({
          verifySource: () => undefined,
          credential: () => "must-not-read",
          skipDockerSetup: false,
          buildDockerImage: async () => undefined,
          dockerCommand: async (args) => {
            dockerCommands.push([...args]);
            if (args[0] === "network" && args[1] === "create")
              throw new Error("synthetic network setup failure");
            return "";
          },
        }),
      }),
      /synthetic network setup failure/,
    );
    assert.deepEqual(dockerCommands.map((args) => args.slice(0, 3)), [
      ["network", "create", "--internal"],
      ["run", "--rm", "-i"],
      ["image", "rm", "--force"],
    ]);
    assert.deepEqual(dockerCommands[1]!.slice(5, 9), [
      "--network",
      "none",
      "--user",
      "0:0",
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("actual live runner rejects bad authority before credential, fetch, gateway, or Docker setup", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-post-sdk-live-runner-"));
  try {
    const authority = await sealedAuthority(directory);
    let credentials = 0; let fetches = 0; let sources = 0; let gateways = 0;
    await assert.rejects(runPostSdkLiveV2({
      authority: { ...authority, planDigest: `sha256:${"0".repeat(64)}` },
      dependencies: syntheticDependencies({ verifySource: () => { sources += 1; }, credential: () => { credentials += 1; return "unexpected"; }, skipDockerSetup: true, nativeFetch: async () => { fetches += 1; return new Response("unexpected"); }, gatewayExecution: () => ({ execute: async () => { gateways += 1; return "passed"; } }) }),
    }), /plan digest/u);
    assert.deepEqual([credentials, fetches, sources, gateways], [0, 0, 0, 0]);
    const plan = await combinedFixturePlan!;
    const authorization = authorizePostSdkCombinedPlanV2(plan, authority);
    const prepared = { authority, compiled: COMPILED_PROVIDER_CONFIGURATION, plan, authorization, extraGatewayExecutions: [] };
    const { contentDigest: _digest, ...authorizationBody } = authorization;
    const contradictory = createRunAuthorization({ ...authorizationBody, orderedCases: authorization.orderedCases.map((entry, index) => index === 0 ? { ...entry, executorContractRevision: `sha256:${"0".repeat(64)}` } : entry) });
    const reducedGlobal = createRunAuthorization({ ...authorizationBody, globalCallCap: authorization.globalCallCap - 1 });
    const flexibleProvider = authorization.providerCaps.find((cap) => authorization.orderedCases.filter((entry) => entry.scenario.route.providerId === cap.providerId).reduce((sum, entry) => sum + entry.scenario.minCalls, 0) < cap.callCap)!;
    assert.ok(flexibleProvider);
    const reducedProvider = createRunAuthorization({ ...authorizationBody, providerCaps: authorization.providerCaps.map((cap) => cap === flexibleProvider ? { ...cap, callCap: cap.callCap - 1 } : cap), globalCallCap: authorization.globalCallCap - 1 });
    const dependencies = syntheticDependencies({
      verifySource: () => { sources += 1; },
      credential: () => { credentials += 1; return "unexpected"; },
      gatewayExecution: () => { gateways += 1; return { execute: async () => "passed" }; },
    });
    await assert.rejects(runPreparedPostSdkLiveWithDependenciesV2({ ...prepared, authorization: { ...authorization } }, dependencies), /authorization-required/);
    await assert.rejects(runPreparedPostSdkLiveWithDependenciesV2({ ...prepared, plan: { ...plan } }, dependencies), /plan-required/);
    await assert.rejects(runPreparedPostSdkLiveWithDependenciesV2({ ...prepared, authorization: contradictory }, dependencies), /ordered cases/);
    for (const mismatched of [reducedGlobal, reducedProvider]) await assert.rejects(runPreparedPostSdkLiveWithDependenciesV2({ ...prepared, authorization: mismatched }, dependencies), /call caps/);
    await assert.rejects(runPreparedPostSdkLiveWithDependenciesV2({ ...prepared, authority: { ...authority, runId: "run.forged" } }, dependencies), /does not match authorization/);
    await assert.rejects(runPreparedPostSdkLiveWithDependenciesV2({ ...prepared, authority: { ...authority, sourceRevision: { ...authority.sourceRevision, treeOid: "0".repeat(40) } } }, dependencies), /source or destination/);
    assert.deepEqual([credentials, fetches, sources, gateways], [0, 0, 0, 0]);
    assert.deepEqual(await readdir(directory), []);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("actual live runner composes the 30-case cohort through isolated credential relay and final evidence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-post-sdk-live-runner-"));
  try {
    const calls = new Map<string, number>();
    const credentialReads: string[] = [];
    const observedCredentials = new Set<string>();
    const dockerCommands: string[][] = [];
    let credentialSerial = 0;
    let gatewayStarts = 0;
    const evidencePath = await runPostSdkLiveV2({
      authority: await sealedAuthority(directory),
      dependencies: syntheticDependencies({
        verifySource: () => undefined,
        credential: (name) => {
          credentialReads.push(name);
          credentialSerial += 1;
          return `live-credential-${name}-${credentialSerial}`;
        },
        skipDockerSetup: true,
        dockerCommand: async (args) => {
          dockerCommands.push([...args]);
          return "";
        },
        nativeFetch: async ({ caseBinding, request }) => {
          const authName =
            caseBinding.authority.scenario.route.authProfileId ===
            "openai.bearer"
              ? "authorization"
              : caseBinding.authority.scenario.route.authProfileId ===
                  "anthropic.api-key"
                ? "x-api-key"
                : "x-goog-api-key";
          const supplied = request.headers.get(authName);
          assert.ok(supplied?.includes("live-credential-"));
          observedCredentials.add(supplied!);
          assert.equal(request.redirect, "error");
          assert.equal(request.headers.get("x-tokedex-post-sdk-relay-capability"), null);
          const native = await request.clone().json() as Record<string, unknown>;
          const protocol = caseBinding.authority.scenario.route.providerDialectId;
          const key = protocol === 'google.generate-content' ? 'generationConfig' : protocol === 'anthropic.messages' ? 'max_tokens' : protocol === 'openai.responses' ? 'max_output_tokens' : 'max_completion_tokens';
          for (const other of ['generationConfig', 'max_tokens', 'max_output_tokens', 'max_completion_tokens']) if (other !== key) assert.equal(native[other], undefined);
          const cap = key === 'generationConfig' ? (native[key] as Record<string, unknown> | undefined)?.maxOutputTokens : native[key];
          assert.ok(typeof cap === 'number' && Number.isInteger(cap) && cap > 0 && cap <= 4096);
          const caseId = caseBinding.authority.scenario.caseId;
          const rich = POST_SDK_RICH_SCENARIOS_V2.find((scenario) => scenario.id === caseId);
          if (rich !== undefined) {
            const call = (calls.get(caseId) ?? 0) + 1;
            calls.set(caseId, call);
            const cell = POST_SDK_GATEWAY_CELLS_V2.find((item) => item.id === rich.cellId);
            assert.ok(cell !== undefined);
            return richSyntheticResponse({ scenario: rich, call, model: cell.model });
          }
          const cell = POST_SDK_GATEWAY_CELLS_V2.find((item) => caseId.endsWith(`.${item.id}.v5`));
          assert.ok(cell !== undefined);
          await assertGatewayCellNativeOutputCapV2(cell, request);
          assert.equal(credentialReads.length, 20 + gatewayStarts);
          const response = nativeResponseForGatewayCellV2(cell);
          assertPublicGatewayResponseV2({ providerDialectId: cell.providerDialectId, stream: cell.stream }, await response.clone().text());
          return response;
        },
        gatewayExecution: ({ runtime, cell }) => ({
          execute: async (input) => {
            gatewayStarts += 1;
            const headers = new Headers({
              "content-type": "application/json",
              "x-tokedex-post-sdk-relay-capability": input.relayCapability,
              "x-tokedex-post-sdk-auth-shape": "validated",
            });
            headers.set(
              input.nativeRequestPredicate.authorizationHeader,
              input.nativeRequestPredicate.authorizationScheme === "Bearer"
                ? "Bearer synthetic-gateway-shape"
                : "synthetic-gateway-shape",
            );
            const response = await fetch(
              runtime === "docker"
                ? input.proxyEndpoint.replace("//post-sdk-relay:", "//127.0.0.1:")
                : input.proxyEndpoint,
              {
                method: "POST",
                headers,
                // Stands in for the gateway's upstream request, in the provider's dialect and naming the native model.
                body: JSON.stringify({
                  ...JSON.parse(publicRequestForGatewayCellV2({ model: cell.model, publicModelId: cell.publicModelId, providerDialectId: cell.providerDialectId, stream: cell.stream }, 'synthetic-gateway-key').body),
                  ...(input.nativeRequestPredicate.modelLocation === 'body' ? { model: input.nativeRequestPredicate.model } : {}),
                }),
                signal: input.signal,
              },
            );
            assert.equal(response.status, 200);
            await response.text();
            return "passed";
          },
        }),
      }),
    });
    const evidence = validateFinalEvidenceV2(JSON.parse(await readFile(evidencePath, "utf8")));
    assert.equal(evidence.accounting.calls.length, 36);
    assert.equal(evidence.accounting.total.pricedCalls + evidence.accounting.total.unpricedCalls, 36);
    assert.equal(new Set(evidence.orderedCases.map(c => c.scenario.route.providerDialectId)).size, 3);
    assert.deepEqual(
      [evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls],
      [36, 36, 36],
    );
    assert.equal(evidence.orderedCases.length, 30);
    assert.equal(calls.get("anthropic-adaptive-reasoning-signed-tool-continuation"), 3);
    assert.equal(credentialReads.length, 36);
    assert.ok(credentialReads.includes("GOOGLE_AI_API_KEY"));
    assert.ok(!credentialReads.includes("GEMINI_API_KEY"));
    assert.ok(credentialReads.includes("OPENAI_API_KEY"));
    assert.ok(credentialReads.includes("ANTHROPIC_API_KEY"));
    assert.equal(observedCredentials.size, 36);
    assert.deepEqual(dockerCommands, []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("actual live runner permits the bounded 35-call first-tool adaptive path", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-post-sdk-live-runner-"));
  try {
    const calls = new Map<string, number>();
    let serial = 0;
    const evidencePath = await runPostSdkLiveV2({
      authority: await sealedAuthority(directory),
      dependencies: syntheticDependencies({
        verifySource: () => undefined,
        credential: (name) => `test-credential-${name}-${++serial}`,
        skipDockerSetup: true,
        dockerCommand: async () => "",
        nativeFetch: async ({ caseBinding }) => {
          const caseId = caseBinding.authority.scenario.caseId;
          const rich = POST_SDK_RICH_SCENARIOS_V2.find((scenario) => scenario.id === caseId);
          if (rich !== undefined) {
            const call = (calls.get(caseId) ?? 0) + 1;
            calls.set(caseId, call);
            const cell = POST_SDK_GATEWAY_CELLS_V2.find((item) => item.id === rich.cellId);
            assert.ok(cell !== undefined);
            return richSyntheticResponse({
              scenario: rich,
              call,
              model: cell.model,
              adaptiveToolOnFirstCall: true,
            });
          }
          const cell = POST_SDK_GATEWAY_CELLS_V2.find((item) =>
            caseId.endsWith(`.${item.id}.v5`),
          );
          assert.ok(cell !== undefined);
          return nativeResponseForGatewayCellV2(cell);
        },
        gatewayExecution: ({ runtime }) => ({
          execute: async (input) => {
            const headers = new Headers({
              "content-type": "application/json",
              "x-tokedex-post-sdk-relay-capability": input.relayCapability,
              "x-tokedex-post-sdk-auth-shape": "validated",
            });
            headers.set(
              input.nativeRequestPredicate.authorizationHeader,
              input.nativeRequestPredicate.authorizationScheme === "Bearer"
                ? "Bearer synthetic-gateway-shape"
                : "synthetic-gateway-shape",
            );
            const response = await fetch(
              runtime === "docker"
                ? input.proxyEndpoint.replace("//post-sdk-relay:", "//127.0.0.1:")
                : input.proxyEndpoint,
              {
                method: "POST",
                headers,
                body: JSON.stringify({
                  model: input.nativeRequestPredicate.model,
                  stream: input.nativeRequestPredicate.stream,
                }),
                signal: input.signal,
              },
            );
            assert.equal(response.status, 200);
            await response.text();
            return "passed";
          },
        }),
      }),
    });
    const evidence = JSON.parse(await readFile(evidencePath, "utf8")) as {
      reservedCalls: number;
      attemptedCalls: number;
      settledCalls: number;
      orderedCases: readonly unknown[];
    };
    assert.deepEqual(
      [evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls],
      [35, 35, 35],
    );
    assert.equal(evidence.orderedCases.length, 30);
    assert.equal(calls.get("anthropic-adaptive-reasoning-signed-tool-continuation"), 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("actual live runner stops after two adaptive no-tool selections without a third credential reservation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-post-sdk-live-runner-"));
  try {
    const calls = new Map<string, number>();
    let credentialReads = 0;
    let gatewayStarts = 0;
    await assert.rejects(
      runPostSdkLiveV2({
        authority: await sealedAuthority(directory),
        dependencies: syntheticDependencies({
          verifySource: () => undefined,
          credential: () => `test-credential-${++credentialReads}`,
          skipDockerSetup: true,
          dockerCommand: async () => "",
          nativeFetch: async ({ caseBinding }) => {
            const rich = POST_SDK_RICH_SCENARIOS_V2.find(
              (scenario) => scenario.id === caseBinding.authority.scenario.caseId,
            );
            assert.ok(rich !== undefined, "gateway cells must not start after adaptive exhaustion");
            const call = (calls.get(rich.id) ?? 0) + 1;
            calls.set(rich.id, call);
            const cell = POST_SDK_GATEWAY_CELLS_V2.find(
              (item) => item.id === rich.cellId,
            );
            assert.ok(cell !== undefined);
            return richSyntheticResponse({
              scenario: rich,
              call,
              model: cell.model,
              adaptiveNeverTool: true,
            });
          },
          gatewayExecution: () => ({
            execute: async () => {
              gatewayStarts += 1;
              throw new Error("gateway must not launch after adaptive exhaustion");
            },
          }),
        }),
      }),
      /executor-rejected/u,
    );
    assert.equal(
      calls.get("anthropic-adaptive-reasoning-signed-tool-continuation"),
      2,
    );
    assert.equal(credentialReads, 14);
    assert.equal(gatewayStarts, 0);
    const files = await readdir(directory);
    assert.equal(files.length, 1);
    const evidence = JSON.parse(
      await readFile(join(directory, files[0]!), "utf8"),
    ) as {
      reservedCalls: number;
      attemptedCalls: number;
      settledCalls: number;
      rows: readonly { caseId: string; phase: string; reason?: string }[];
    };
    assert.deepEqual(
      [evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls],
      [14, 14, 14],
    );
    const adaptiveRows = evidence.rows.filter(
      (row) =>
        row.caseId ===
        "anthropic-adaptive-reasoning-signed-tool-continuation",
    );
    assert.equal(
      adaptiveRows.filter((row) => row.phase === "reserved").length,
      2,
    );
    assert.ok(
      adaptiveRows.some(
        (row) =>
          row.phase === "terminal" && row.reason === "executor-rejected",
      ),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("adaptive diagnostic reserves and dispatches its exact initial request once", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-post-sdk-adaptive-diagnostic-"));
  try {
    const authority = await sealedAdaptiveDiagnosticAuthority(directory);
    let credentialReads = 0;
    let nativeCalls = 0;
    const evidencePath = await runPostSdkAdaptiveDiagnosticLiveWithDependenciesV2({
      authority,
      dependencies: {
        verifySource: () => undefined,
        credential: () => { credentialReads += 1; return "synthetic-anthropic"; },
        fetch: globalThis.fetch,
        nativeFetch: async ({ caseBinding, request }) => {
          nativeCalls += 1;
          assert.equal(request.redirect, "error");
          assert.equal(caseBinding.authority.scenario.caseId, "post-sdk.anthropic.adaptive-diagnostic.initial.v5");
          const scenario = POST_SDK_RICH_SCENARIOS_V2.find((item) => item.id === "anthropic-adaptive-reasoning-signed-tool-continuation");
          assert.ok(scenario !== undefined);
          return richSyntheticResponse({ scenario, call: 1, model: "claude-sonnet-5", adaptiveToolOnFirstCall: true });
        },
      },
    });
    assert.deepEqual([credentialReads, nativeCalls], [1, 1]);
    const evidence = JSON.parse(await readFile(evidencePath, "utf8")) as {
      status: string; reason: string; reservedCalls: number; attemptedCalls: number; settledCalls: number;
      diagnostic?: { caseId: string; observation: { reachedStage: string } };
      rows: readonly { phase: string; reason?: string }[];
    };
    assert.equal(evidence.status, "diagnostic-completed");
    assert.equal(evidence.reason, "diagnostic-observed");
    assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [1, 1, 1]);
    assert.equal(evidence.diagnostic?.caseId, "post-sdk.anthropic.adaptive-diagnostic.initial.v5");
    assert.equal(evidence.diagnostic?.observation.reachedStage, "reasoning-content");
    assert.ok(!evidence.rows.some((row) => row.reason === "case-passed"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("adaptive diagnostic allows absent reasoning without claiming an ordinary signed witness", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aa-post-sdk-adaptive-diagnostic-missing-reasoning-"));
  try {
    const authority = await sealedAdaptiveDiagnosticAuthority(directory);
    let nativeCalls = 0;
    await runPostSdkAdaptiveDiagnosticLiveWithDependenciesV2({
      authority,
      dependencies: {
        verifySource: () => undefined,
        credential: () => "synthetic-anthropic",
        fetch: globalThis.fetch,
        nativeFetch: async () => {
          nativeCalls += 1;
          return Response.json({ id: "msg-diagnostic", type: "message", role: "assistant", model: "claude-sonnet-5", content: [{ type: "text", text: "alpha" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 2, output_tokens: 1 } });
        },
      },
    });
    assert.equal(nativeCalls, 1);
    const [file] = await readdir(directory);
    assert.ok(file !== undefined);
    const evidence = JSON.parse(await readFile(join(directory, file), "utf8")) as {
      status: string; reason: string; reservedCalls: number; attemptedCalls: number; settledCalls: number;
      diagnostic?: { observation: { reachedStage: string; engineReturned: boolean; reasoningPresent: boolean; toolPresent: string } };
    };
    assert.equal(evidence.status, "diagnostic-completed");
    assert.equal(evidence.reason, "diagnostic-observed");
    assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [1, 1, 1]);
    assert.deepEqual(evidence.diagnostic?.observation, { reachedStage: "no-tool-visible", engineReturned: true, positiveUsage: true, nativeReasoningPresent: false, reasoningPresent: false, toolPresent: false, associatedSignedReasoningPresent: "not-observed", reasoningPartsValid: "not-observed", visibleNoToolMessagePresent: true });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("adaptive diagnostic closes missing credentials and native failures without retries", async () => {
  for (const [credential, expected, calls] of [
    [undefined, "missing-credential", [1, 0, 0]],
    ["synthetic-anthropic", "network", [1, 1, 1]],
  ] as const) {
    const directory = await mkdtemp(join(tmpdir(), "aa-post-sdk-adaptive-diagnostic-failure-"));
    try {
      const authority = await sealedAdaptiveDiagnosticAuthority(directory);
      let nativeCalls = 0;
      await assert.rejects(runPostSdkAdaptiveDiagnosticLiveWithDependenciesV2({
        authority,
        dependencies: {
          verifySource: () => undefined,
          credential: () => credential,
          fetch: globalThis.fetch,
          nativeFetch: async () => { nativeCalls += 1; throw new Error("synthetic transport failure"); },
        },
      }), new RegExp(expected, "u"));
      assert.equal(nativeCalls, credential === undefined ? 0 : 1);
      const [file] = await readdir(directory);
      assert.ok(file !== undefined);
      const evidence = JSON.parse(await readFile(join(directory, file), "utf8")) as { reason: string; reservedCalls: number; attemptedCalls: number; settledCalls: number };
      assert.equal(evidence.reason, expected);
      assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], calls);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test('adaptive diagnostic and combined initial request are identical and both reject zero usage', async () => {
  const requests: { method: string; url: string; headers: [string, string][]; body: string }[] = [];
  const target = 'anthropic-adaptive-reasoning-signed-tool-continuation';
  for (const diagnostic of [false, true]) {
    const directory = await mkdtemp(join(tmpdir(), 'aa-adaptive-usage-parity-'));
    try {
      let calls = 0; let credentials = 0; const caseCalls = new Map<string, number>();
      const nativeFetch: NonNullable<Parameters<typeof syntheticDependencies>[0]>['nativeFetch'] = async ({ caseBinding, request }) => {
        calls += 1;
        const caseId = caseBinding.authority.scenario.caseId;
        const call = (caseCalls.get(caseId) ?? 0) + 1; caseCalls.set(caseId, call);
        const scenario = POST_SDK_RICH_SCENARIOS_V2.find(item => item.id === (diagnostic ? target : caseId))!;
        const response = richSyntheticResponse({ scenario, call, model: caseBinding.authority.scenario.route.upstreamModelId, adaptiveToolOnFirstCall: true });
        if (!diagnostic && caseId !== target) return response;
        requests.push({ method: request.method, url: request.url, headers: [...request.headers], body: await request.text() });
        const body = await response.json() as Record<string, unknown>;
        return Response.json({ ...body, usage: { input_tokens: 0, output_tokens: 1 } });
      };
      const credential = () => { credentials += 1; return 'synthetic'; };
      if (diagnostic) await assert.rejects(runPostSdkAdaptiveDiagnosticLiveWithDependenciesV2({ authority: await sealedAdaptiveDiagnosticAuthority(directory), dependencies: { verifySource: () => undefined, credential, fetch: globalThis.fetch, nativeFetch } }), /executor-rejected/);
      else await assert.rejects(runPostSdkLiveV2({ authority: await sealedAuthority(directory), dependencies: syntheticDependencies({ verifySource: () => undefined, credential, nativeFetch, gatewayExecution: () => ({ execute: async () => { throw new Error('gateway must not launch'); } }) }) }), /executor-rejected/);
      const files = await readdir(directory); assert.equal(files.length, 1);
      const evidence = validateFinalEvidenceV2(JSON.parse(await readFile(join(directory, files[0]!), 'utf8')));
      assert.equal(evidence.status, 'failed'); assert.equal(evidence.reason, 'executor-rejected');
      const expectedCalls = diagnostic ? 1 : 13;
      assert.deepEqual([calls, credentials, evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], Array(5).fill(expectedCalls));
      if (diagnostic) assert.deepEqual(evidence.diagnostic?.observation, { reachedStage: 'usage', engineReturned: true, positiveUsage: false, nativeReasoningPresent: true, reasoningPresent: 'not-observed', toolPresent: 'not-observed', associatedSignedReasoningPresent: 'not-observed', reasoningPartsValid: 'not-observed', visibleNoToolMessagePresent: 'not-observed' });
      else assert.equal(evidence.diagnostic, undefined);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
  assert.equal(requests.length, 2); assert.deepEqual(requests[0], requests[1]);
});

let adaptiveContinuationFixturePlan: Promise<ReturnType<typeof planScenarios>> | undefined;

async function sealedAdaptiveContinuationAuthority(directory: string) {
  const plan = await (adaptiveContinuationFixturePlan ??= (async () => {
    const repositoryRoot = new URL('.', new URL('../../../../../package.json', import.meta.url));
    const sources = await Promise.all(POST_SDK_ADAPTIVE_CONTINUATION_IMPLEMENTATION_PATHS_V2.map(async repoRelativePath => ({ repoRelativePath, sourceText: await readFile(new URL(repoRelativePath, repositoryRoot), 'utf8') })));
    const closure = implementationClosureDigest(sources.map(record => ({ repoRelativePath: record.repoRelativePath, contentDigest: contentDigest('live-conformance-implementation-source.v1', record) })));
    return planScenarios(createPostSdkAdaptiveContinuationManifestV2({ compiled: COMPILED_PROVIDER_CONFIGURATION, reviewId: 'review.post-sdk.anthropic.adaptive-continuation.v4', implementationClosureDigest: closure }), COMPILED_PROVIDER_CONFIGURATION);
  })());
  const base = {
    ...authorityEnvironment(), AA_ROUTER_POST_SDK_LIVE_RUN: POST_SDK_ADAPTIVE_CONTINUATION_OPT_IN_V2,
    AA_ROUTER_POST_SDK_EVIDENCE_DIRECTORY: directory, AA_ROUTER_POST_SDK_EVIDENCE_DESTINATION_ID: postSdkEvidenceDestinationIdV2(directory),
    AA_ROUTER_POST_SDK_REVIEWED_SOURCE_DIGEST: plan.source.reviewedSourceDigest, AA_ROUTER_POST_SDK_COMPILED_CONFIGURATION_REVISION: plan.source.compiledConfigurationRevision,
    AA_ROUTER_POST_SDK_COMPILED_CONFIGURATION_DIGEST: plan.source.compiledConfigurationDigest, AA_ROUTER_POST_SDK_MANIFEST_DIGEST: plan.manifestDigest,
    AA_ROUTER_POST_SDK_SCENARIO_CONTRACT_REGISTRY_DIGEST: plan.scenarioContractRegistryDigest, AA_ROUTER_POST_SDK_PLAN_DIGEST: plan.planDigest,
  };
  const environment = Object.fromEntries(Object.entries(base).map(([name, value]) => [name.replace('AA_ROUTER_POST_SDK_', 'AA_ROUTER_POST_SDK_ADAPTIVE_CONTINUATION_'), value]));
  return { authority: parsePostSdkAdaptiveContinuationLiveAuthorityV2(name => environment[name]), environment, plan };
}

test('isolated adaptive qualifier preserves cap-three rich authority, exact stimulus and signed replay', async () => {
  const prompt = 'Weather in Paris?';
  for (const toolFirst of [true, false]) {
    const directory = await mkdtemp(join(tmpdir(), 'aa-adaptive-continuation-'));
    try {
      const { authority, plan } = await sealedAdaptiveContinuationAuthority(directory);
      const authorization = authorizePostSdkAdaptiveContinuationPlanV2(plan, authority);
      assert.deepEqual(authorization.providerCaps, [{ providerId: 'anthropic', callCap: 3 }]); assert.equal(authorization.globalCallCap, 3);
      assert.deepEqual(plan.orderedCases.map(item => [item.scenario.caseId, item.scenario.minCalls, item.scenario.maxCalls]), [[POST_SDK_ADAPTIVE_CONTINUATION_CASE_ID_V2, 2, 3]]);
      let calls = 0; let credentials = 0;
      const result = await runPostSdkAdaptiveContinuationLiveWithDependenciesV2({ authority, dependencies: {
        verifySource: () => undefined, credential: () => { credentials += 1; return 'synthetic'; }, fetch: globalThis.fetch,
        nativeFetch: async ({ caseBinding, request }) => {
          calls += 1;
          assert.equal(caseBinding.authority.scenario.caseId, POST_SDK_ADAPTIVE_CONTINUATION_CASE_ID_V2);
          assert.equal(request.method, 'POST'); assert.equal(request.url, 'https://api.anthropic.com/v1/messages'); assert.equal(request.redirect, 'error');
          const body = await request.json() as { messages: Record<string, unknown>[]; thinking: unknown; output_config: unknown; tool_choice?: unknown; stream: boolean };
          assert.deepEqual(body.messages[0], { role: 'user', content: [{ type: 'text', text: prompt }] });
          assert.deepEqual(body.thinking, { type: 'adaptive' }); assert.deepEqual(body.output_config, { effort: 'high' }); assert.equal(body.tool_choice, undefined);
          const replay = calls === (toolFirst ? 2 : 3);
          assert.equal(body.stream, replay); assert.equal(body.messages.length, replay ? 3 : 1);
          if (replay) {
            assert.deepEqual(body.messages[1], { role: 'assistant', content: [{ type: 'thinking', thinking: 'reasoned', signature: 'anthropic-signature' }, { type: 'tool_use', id: 'toolu_weather', name: 'get_weather', input: { city: 'Paris' } }] });
            assert.deepEqual(body.messages[2], { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_weather', content: '{"tempC":22}' }] });
          }
          return richSyntheticResponse({ scenario: POST_SDK_RICH_SCENARIOS_V2.find(item => item.id === POST_SDK_ADAPTIVE_CONTINUATION_CASE_ID_V2)!, call: calls, model: 'claude-sonnet-5', adaptiveToolOnFirstCall: toolFirst });
        },
      } });
      const evidence = validateFinalEvidenceV2(JSON.parse(await readFile(result, 'utf8')));
      assert.equal(evidence.status, 'passed'); assert.equal(evidence.reason, 'case-passed'); assert.equal(evidence.diagnostic, undefined);
      assert.deepEqual([calls, credentials, evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], Array(5).fill(toolFirst ? 2 : 3));
      assert.equal(evidence.globalCallCap, 3); assert.equal(evidence.orderedCases.length, 1);
      const persistedBefore = await readFile(result, 'utf8');
      await assert.rejects(runPostSdkAdaptiveContinuationLiveWithDependenciesV2({ authority, dependencies: { verifySource: () => undefined, credential: () => { credentials += 1; return 'synthetic'; }, fetch: globalThis.fetch, nativeFetch: async () => { calls += 1; return Response.json({}); } } }));
      assert.equal(await readFile(result, 'utf8'), persistedBefore, 'create-only custody preserves the original receipt');
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
});

test('isolated adaptive qualifier stops after failed selection, never-tool exhaustion, missing credentials or transport', async () => {
  for (const [failure, expected, counts] of [['state', 'executor-rejected', [1, 1, 1]], ['replay', 'executor-rejected', [2, 2, 2]], ['never-tool', 'executor-rejected', [2, 2, 2]], ['credential', 'missing-credential', [1, 0, 0]], ['network', 'network', [1, 1, 1]]] as const) {
    const directory = await mkdtemp(join(tmpdir(), 'aa-adaptive-continuation-failed-'));
    try {
      const { authority } = await sealedAdaptiveContinuationAuthority(directory); let calls = 0;
      await assert.rejects(runPostSdkAdaptiveContinuationLiveWithDependenciesV2({ authority, dependencies: { verifySource: () => undefined, credential: () => failure === 'credential' ? undefined : 'synthetic', fetch: globalThis.fetch, nativeFetch: async () => {
        calls += 1;
        if (failure === 'network') throw new Error('synthetic');
        if (failure === 'replay' && calls === 2) return Response.json({ invalid: 'synthetic-visible' });
        if (failure === 'state') return Response.json({ id: 'synthetic', type: 'message', role: 'assistant', model: 'claude-sonnet-5', content: [{ type: 'thinking', thinking: 'synthetic-visible', signature: '' }, { type: 'text', text: 'synthetic-visible' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 2, output_tokens: 1 } });
        return richSyntheticResponse({ scenario: POST_SDK_RICH_SCENARIOS_V2.find(item => item.id === POST_SDK_ADAPTIVE_CONTINUATION_CASE_ID_V2)!, call: calls, model: 'claude-sonnet-5', adaptiveNeverTool: failure === 'never-tool', adaptiveToolOnFirstCall: failure === 'replay' });
      } } }), new RegExp(expected));
      const files = await readdir(directory); assert.equal(files.length, 1);
      const serialized = await readFile(join(directory, files[0]!), 'utf8'); const evidence = validateFinalEvidenceV2(JSON.parse(serialized));
      assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], counts); assert.equal(calls, counts[1]);
      assert.equal(evidence.status, failure === 'credential' ? 'blocked' : 'failed'); assert.equal(evidence.reason, expected); assert.equal(evidence.diagnostic, undefined);
      assert.ok(!serialized.includes('synthetic-visible'));
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
});

test('isolated adaptive qualifier rejects source, authority, destination and opt-in mismatches before credentials', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aa-adaptive-continuation-preflight-'));
  try {
    const { authority, environment } = await sealedAdaptiveContinuationAuthority(directory);
    const reads: string[] = [];
    parsePostSdkAdaptiveContinuationLiveAuthorityV2(name => { reads.push(name); return environment[name]; });
    assert.deepEqual([...reads].sort(), [...POST_SDK_ADAPTIVE_CONTINUATION_LIVE_AUTHORITY_ENV_NAMES_V2].sort());
    for (const optIn of [undefined, POST_SDK_LIVE_OPT_IN_V2, POST_SDK_ADAPTIVE_DIAGNOSTIC_LIVE_OPT_IN_V2]) assert.throws(() => parsePostSdkAdaptiveContinuationLiveAuthorityV2(name => name.endsWith('_LIVE_RUN') ? optIn : environment[name]));
    for (const failure of ['source', 'plan', 'destination'] as const) {
      let calls = 0; let credentials = 0;
      await assert.rejects(runPostSdkAdaptiveContinuationLiveWithDependenciesV2({ authority: failure === 'plan' ? { ...authority, planDigest: `sha256:${'0'.repeat(64)}` } : failure === 'destination' ? { ...authority, evidenceDestinationId: 'destination.wrong' } : authority, dependencies: { verifySource: () => { if (failure === 'source') throw new Error('synthetic mismatch'); }, credential: () => { credentials += 1; return 'synthetic'; }, fetch: globalThis.fetch, nativeFetch: async () => { calls += 1; return Response.json({}); } } }));
      assert.deepEqual([calls, credentials], [0, 0]); assert.deepEqual(await readdir(directory), []);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('ordinary adaptive coverage cannot borrow signed reasoning from an unselected turn', async () => {
  for (const signedNoToolFirst of [false, true]) {
    const directory = await mkdtemp(join(tmpdir(), 'aa-adaptive-conditional-'));
    try {
      const { authority } = await sealedAdaptiveContinuationAuthority(directory);
      let calls = 0;
      const result = await runPostSdkAdaptiveContinuationLiveWithDependenciesV2({ authority, dependencies: {
        verifySource: () => undefined, credential: () => 'synthetic', fetch: globalThis.fetch,
        nativeFetch: async ({ request }) => {
          calls += 1;
          const replay = calls === (signedNoToolFirst ? 3 : 2);
          const body = await request.json() as { messages: { content: { type: string }[] }[] };
          if (replay) assert.deepEqual(body.messages[1]?.content.map(item => item.type), ['tool_use']);
          const response = richSyntheticResponse({ scenario: POST_SDK_RICH_SCENARIOS_V2.find(item => item.id === POST_SDK_ADAPTIVE_CONTINUATION_CASE_ID_V2)!, call: calls, model: 'claude-sonnet-5', adaptiveToolOnFirstCall: !signedNoToolFirst });
          if (replay || (signedNoToolFirst && calls === 1)) return response;
          const value = await response.json() as { content: { type: string }[] };
          return Response.json({ ...value, content: value.content.filter(item => item.type !== 'thinking') });
        },
      } });
      const evidence = validateFinalEvidenceV2(JSON.parse(await readFile(result, 'utf8')));
      assert.equal(evidence.status, 'passed');
      assert.equal(evidence.diagnostic, undefined);
      const coverage = evidence.adaptiveCoverage!;
      assert.equal(coverage.length, calls);
      assert.deepEqual(coverage.slice(-2).map(item => item.observation), [
        { phase: 'selection', toolSelected: true, reasoningPresent: false, signedState: 'not-observed', signedReplay: 'not-observed' },
        { phase: 'replay', toolSelected: true, reasoningPresent: false, signedState: 'not-observed', signedReplay: 'not-observed' },
      ]);
      if (signedNoToolFirst) assert.deepEqual(coverage[0]?.observation, { phase: 'selection', toolSelected: false, reasoningPresent: true, signedState: 'observed', signedReplay: 'not-observed' });
      const { contentDigest: _digest, ...body } = evidence;
      const reseal = (value: typeof body) => ({ ...value, contentDigest: contentDigest('live-conformance-evidence.v3', value as never) });
      const { adaptiveCoverage: _coverage, ...unobserved } = body;
      assert.throws(() => validateFinalEvidenceV2(reseal(unobserved)), /requires explicit observed or unobserved coverage/);
      const last = coverage.at(-1)!;
      if (signedNoToolFirst) {
        const replacementSelection = [{ ...coverage[0]!, observation: { ...coverage[0]!.observation, toolSelected: true } }, ...coverage.slice(1)];
        assert.throws(() => validateFinalEvidenceV2(reseal({ ...body, adaptiveCoverage: replacementSelection })), /selection cannot replace captured tool turn/);
      }
      for (const forged of [
        [...coverage.slice(0, -1), { ...last, observation: { ...last.observation, reasoningPresent: true, signedState: 'observed' as const, signedReplay: 'observed' as const } }],
        [...coverage, last],
        [...coverage.slice(0, -1), { ...last, caseId: 'anthropic-buffered-history' }],
        [...coverage.slice(0, -1), { ...last, callId: 'unreserved-call' }],
      ]) assert.throws(() => validateFinalEvidenceV2(reseal({ ...body, adaptiveCoverage: forged })));
      const wrongProvider = { ...body, orderedCases: body.orderedCases.map(item => ({ ...item, scenario: { ...item.scenario, route: { ...item.scenario.route, providerId: 'google' } } })) };
      assert.throws(() => validateFinalEvidenceV2(reseal(wrongProvider)));
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
});

test('known native reasoning lost during decoding fails ordinary and diagnostic adaptive runs', async () => {
  for (const diagnostic of [false, true]) {
    const directory = await mkdtemp(join(tmpdir(), 'aa-adaptive-decoded-loss-'));
    try {
      let calls = 0;
      const dependencies = { verifySource: () => undefined, credential: () => 'synthetic', fetch: globalThis.fetch, nativeFetch: async () => {
        calls += 1;
        const signed = await richSyntheticResponse({ scenario: POST_SDK_RICH_SCENARIOS_V2.find(item => item.id === POST_SDK_ADAPTIVE_CONTINUATION_CASE_ID_V2)!, call: 1, model: 'claude-sonnet-5', adaptiveToolOnFirstCall: true }).json() as { content: { type: string }[] };
        // Synthetic decoder-loss seam: the bounded native reader sees supplied
        // thinking while the consumed body has lost it. No provider egress.
        const response = Response.json({ ...signed, content: signed.content.filter(item => item.type !== 'thinking') });
        Object.defineProperty(response, 'clone', { value: () => Response.json(signed) });
        return response;
      } };
      if (diagnostic) await assert.rejects(runPostSdkAdaptiveDiagnosticLiveWithDependenciesV2({ authority: await sealedAdaptiveDiagnosticAuthority(directory), dependencies }), /executor-rejected/);
      else await assert.rejects(runPostSdkAdaptiveContinuationLiveWithDependenciesV2({ authority: (await sealedAdaptiveContinuationAuthority(directory)).authority, dependencies }), /executor-rejected/);
      assert.equal(calls, 1);
      const [file] = await readdir(directory);
      const evidence = validateFinalEvidenceV2(JSON.parse(await readFile(join(directory, file!), 'utf8')));
      assert.equal(evidence.status, 'failed'); assert.equal(evidence.reason, 'executor-rejected'); assert.equal(evidence.adaptiveCoverage, undefined);
      if (diagnostic) {
        assert.equal(evidence.diagnostic?.observation.nativeReasoningPresent, true);
        assert.equal(evidence.diagnostic?.observation.reasoningPresent, false);
        const { contentDigest: _digest, ...body } = evidence;
        const forged = { ...body, status: 'diagnostic-completed', reason: 'diagnostic-observed', rows: body.rows.map(row => ({ ...row, ...(row.executor === 'rejected' ? { executor: 'completed' } : {}), ...(row.phase === 'terminal' ? { reason: 'diagnostic-observed' } : {}) })) };
        assert.throws(() => validateFinalEvidenceV2({ ...forged, contentDigest: contentDigest('live-conformance-evidence.v3', forged as never) }), /successful sealed observation/);
      }
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
});

test("the trusted source check reads the aa-router checkout that holds this tree as tokedex/", () => {
  assert.equal(isPostSdkTrustedCheckoutRootV2("/work/aa-router", "/work/aa-router/tokedex"), true);
  assert.equal(isPostSdkTrustedCheckoutRootV2("/work/aa-router/", "/work/aa-router/tokedex/"), true);
  assert.equal(isPostSdkTrustedCheckoutRootV2("/work/tokedex", "/work/tokedex"), false, "a checkout of the tree alone is not aa-router");
  assert.equal(isPostSdkTrustedCheckoutRootV2("/work/aa-router", "/work/aa-router/vendor/tokedex"), false);
  assert.equal(isPostSdkTrustedCheckoutRootV2("/work/other", "/work/aa-router/tokedex"), false);
});
