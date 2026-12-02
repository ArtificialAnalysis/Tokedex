import { admitCompiledAuthorityV2 } from './compiled-authority-v2.js';
import { assertAccountingPlanV3 } from './call-accounting-v3.js';
import { POST_SDK_ADAPTIVE_CONTINUATION_OPT_IN_V2, POST_SDK_ADAPTIVE_CONTINUATION_CASE_ID_V2, POST_SDK_ADAPTIVE_CONTINUATION_IMPLEMENTATION_PATHS_V2, createPostSdkAdaptiveContinuationManifestV2, authorizePostSdkAdaptiveContinuationPlanV2 } from "./adaptive-continuation-v2.js";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as z from "zod";
import {
  getCompiledProviderConfiguration,
} from "@tokedex/provider-runtime-assets/compiled-runtime-authority";
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
import {
  contentDigest,
  type CompiledDeployment,
} from "@tokedex/provider-configuration";
import { createCallBudget } from "../framework/call-budget.js";
import { validateConstructedRunAuthorization } from "../framework/authorization.js";
import { validateConstructedConformancePlan } from "../framework/plan.js";
import { deepFreeze } from "../framework/deep-freeze.js";
import { implementationClosureDigest } from "../framework/implementation-closure.js";
import { planInstalledScenariosV2 as planScenarios } from './installed-plan-v2.js';
import { createPostSdkRunBindingV2, createPostSdkV2Authorization } from "./binding-v2.js";
import { authorizePostSdkCombinedPlanV2, POST_SDK_COMBINED_CALL_CAPS_V2 } from "./combined-authority-v2.js";
import { POST_SDK_GATEWAY_CELLS_V2, POST_SDK_RICH_SCENARIOS_V2 } from "./cohort-v2.js";
import { createConsumedSdkRichExecutionV2, createConsumedSdkRichCasePortsV2, assertConsumedSdkRichNativeRequestV2, type ConsumedSdkRichStateV2 } from "./consumed-sdk-rich-v2.js";
import { assertSealedAuthority, createExternalGatewayExecutorPortsV2, type ExternalGatewayExecutionV2 } from "./external-gateway-executor-v2.js";
import { EXTERNAL_GATEWAY_EXECUTOR_IMPLEMENTATION_PATHS_V2, externalGatewayExecutorClosureDigestFromRecordsV2 } from "./external-gateway-contract-v2.js";
import { createBuiltNodeGatewayExecutionV2 } from "./built-node-gateway-v2.js";
import {
  buildDockerGatewayImageV2,
  createBuiltDockerGatewayExecutionV2,
  reclaimDockerStateV2,
  runDockerCommandV2,
} from "./built-docker-gateway-v2.js";
import { createPrerequisitePortV2, type PortBindingV2 } from "./ports-v2.js";
import { createPostSdkCombinedScenarioManifestV2 } from "./rich-scenarios-v2.js";
import { createFinalEvidenceV2, createRunControllerV2 } from "./run-controller-v2.js";
import { createFinalEvidenceDestinationV2, persistFinalEvidenceV2 } from "./evidence-persistence-v2.js";
import { authorizePostSdkAdaptiveDiagnosticPlanV2 } from "./adaptive-diagnostic-authority-v2.js";
import { authorizePostSdkAnthropicHistoryDiagnosticPlanV2 } from "./history-diagnostic-authority-v2.js";
import { createPostSdkAnthropicHistoryDiagnosticManifestV2, POST_SDK_HISTORY_DIAGNOSTIC_IMPLEMENTATION_PATHS_V2 } from "./history-diagnostic-manifest-v2.js";
import { POST_SDK_ANTHROPIC_HISTORY_DIAGNOSTIC_V2, isCombinedAnthropicHistoryFailureAuthorityV2 } from "./history-diagnostic-v2.js";
import {
  POST_SDK_ADAPTIVE_DIAGNOSTIC_CASE_ID_V2,
  POST_SDK_ADAPTIVE_DIAGNOSTIC_CONTRACT_V2,
  POST_SDK_ADAPTIVE_DIAGNOSTIC_IMPLEMENTATION_PATHS_V2,
  createPostSdkAdaptiveDiagnosticManifestV2,
} from "./adaptive-diagnostic-manifest-v2.js";
import type { PostSdkCaseBindingV2 } from './binding-v2.js';

const repositoryRoot = dirname(fileURLToPath(new URL("../../../../../package.json", import.meta.url)));
// A new cohort identity prevents this changed authority from being presented as
// a continuation of sealed v2 evidence.
export const POST_SDK_LIVE_OPT_IN_V2 = "post-sdk.public-36.v1";
export const POST_SDK_ADAPTIVE_DIAGNOSTIC_LIVE_OPT_IN_V2 = "post-sdk.anthropic.adaptive-diagnostic.initial.v5";
export const POST_SDK_LIVE_AUTHORITY_ENV_NAMES_V2 = [
  "AA_ROUTER_POST_SDK_LIVE_RUN", "AA_ROUTER_POST_SDK_AUTHORIZATION_ID", "AA_ROUTER_POST_SDK_RUN_ID",
  "AA_ROUTER_POST_SDK_EVIDENCE_ID", "AA_ROUTER_POST_SDK_EVIDENCE_DESTINATION_ID", "AA_ROUTER_POST_SDK_EVIDENCE_DIRECTORY",
  "AA_ROUTER_POST_SDK_BUDGET_ID", "AA_ROUTER_POST_SDK_REVIEWED_SOURCE_DIGEST", "AA_ROUTER_POST_SDK_COMPILED_CONFIGURATION_REVISION", "AA_ROUTER_POST_SDK_COMPILED_CONFIGURATION_DIGEST", "AA_ROUTER_POST_SDK_MANIFEST_DIGEST",
  "AA_ROUTER_POST_SDK_SCENARIO_CONTRACT_REGISTRY_DIGEST", "AA_ROUTER_POST_SDK_PLAN_DIGEST",
  "AA_ROUTER_POST_SDK_SOURCE_REPOSITORY_ID", "AA_ROUTER_POST_SDK_SOURCE_OBJECT_FORMAT", "AA_ROUTER_POST_SDK_SOURCE_COMMIT_OID", "AA_ROUTER_POST_SDK_SOURCE_TREE_OID",
] as const;
type AuthorityName = typeof POST_SDK_LIVE_AUTHORITY_ENV_NAMES_V2[number];
const id = z.string().regex(/^[a-z][a-z0-9.-]{2,127}$/);
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const oid = z.string().regex(/^[0-9a-f]{40}$/);
const Authority = z.object({
  optIn: z.literal(POST_SDK_LIVE_OPT_IN_V2), authorizationId: id, runId: id, evidenceId: id, evidenceDestinationId: id,
  evidenceDirectory: z.string().min(1), budgetId: id, reviewedSourceDigest: digest, compiledConfigurationRevision: digest, compiledConfigurationDigest: digest, manifestDigest: digest,
  scenarioContractRegistryDigest: digest, planDigest: digest, sourceRevision: z.object({ kind: z.literal("git"), repositoryId: z.literal("ArtificialAnalysis/aa-router"), objectFormat: z.literal("sha1"), commitOid: oid, treeOid: oid, checkoutState: z.literal("clean") }),
}).strict();
export type PostSdkLiveAuthorityV2 = z.infer<typeof Authority>;

export const POST_SDK_ADAPTIVE_DIAGNOSTIC_LIVE_AUTHORITY_ENV_NAMES_V2 = [
  "AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_LIVE_RUN", "AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_AUTHORIZATION_ID", "AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_RUN_ID",
  "AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_EVIDENCE_ID", "AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_EVIDENCE_DESTINATION_ID", "AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_EVIDENCE_DIRECTORY",
  "AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_BUDGET_ID", "AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_REVIEWED_SOURCE_DIGEST", "AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_COMPILED_CONFIGURATION_REVISION", "AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_COMPILED_CONFIGURATION_DIGEST", "AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_MANIFEST_DIGEST",
  "AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_SCENARIO_CONTRACT_REGISTRY_DIGEST", "AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_PLAN_DIGEST",
  "AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_SOURCE_REPOSITORY_ID", "AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_SOURCE_OBJECT_FORMAT", "AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_SOURCE_COMMIT_OID", "AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_SOURCE_TREE_OID",
] as const;
type AdaptiveDiagnosticAuthorityName = typeof POST_SDK_ADAPTIVE_DIAGNOSTIC_LIVE_AUTHORITY_ENV_NAMES_V2[number];
const AdaptiveDiagnosticAuthority = Authority.extend({
  optIn: z.literal(POST_SDK_ADAPTIVE_DIAGNOSTIC_LIVE_OPT_IN_V2),
}).strict();
export type PostSdkAdaptiveDiagnosticLiveAuthorityV2 = z.infer<typeof AdaptiveDiagnosticAuthority>;

export const POST_SDK_HISTORY_DIAGNOSTIC_LIVE_OPT_IN_V2 = POST_SDK_ANTHROPIC_HISTORY_DIAGNOSTIC_V2.caseId;
const HistoryDiagnosticAuthority = Authority.extend({ optIn: z.literal(POST_SDK_HISTORY_DIAGNOSTIC_LIVE_OPT_IN_V2) }).strict();
export type PostSdkHistoryDiagnosticLiveAuthorityV2 = z.infer<typeof HistoryDiagnosticAuthority>;
export const POST_SDK_HISTORY_DIAGNOSTIC_LIVE_AUTHORITY_ENV_NAMES_V2 = Object.freeze(POST_SDK_ADAPTIVE_DIAGNOSTIC_LIVE_AUTHORITY_ENV_NAMES_V2.map(name => name.replace('ADAPTIVE_DIAGNOSTIC', 'HISTORY_DIAGNOSTIC')));

export function parsePostSdkHistoryDiagnosticLiveAuthorityV2(read: (name: string) => string | undefined): PostSdkHistoryDiagnosticLiveAuthorityV2 {
  const field = (suffix: string) => {
    const value = read(`AA_ROUTER_POST_SDK_HISTORY_DIAGNOSTIC_${suffix}`);
    if (value === undefined || value === '') throw new Error('post-SDK history diagnostic authority is incomplete');
    return value;
  };
  const value = HistoryDiagnosticAuthority.parse({
    optIn: field('LIVE_RUN'), authorizationId: field('AUTHORIZATION_ID'), runId: field('RUN_ID'), evidenceId: field('EVIDENCE_ID'), evidenceDestinationId: field('EVIDENCE_DESTINATION_ID'), evidenceDirectory: field('EVIDENCE_DIRECTORY'), budgetId: field('BUDGET_ID'), reviewedSourceDigest: field('REVIEWED_SOURCE_DIGEST'), compiledConfigurationRevision: field('COMPILED_CONFIGURATION_REVISION'), compiledConfigurationDigest: field('COMPILED_CONFIGURATION_DIGEST'), manifestDigest: field('MANIFEST_DIGEST'), scenarioContractRegistryDigest: field('SCENARIO_CONTRACT_REGISTRY_DIGEST'), planDigest: field('PLAN_DIGEST'),
    sourceRevision: { kind: 'git', repositoryId: field('SOURCE_REPOSITORY_ID'), objectFormat: field('SOURCE_OBJECT_FORMAT'), commitOid: field('SOURCE_COMMIT_OID'), treeOid: field('SOURCE_TREE_OID'), checkoutState: 'clean' },
  });
  if (value.evidenceDestinationId !== postSdkEvidenceDestinationIdV2(value.evidenceDirectory)) throw new Error('post-SDK history diagnostic evidence destination does not bind its reviewed directory');
  return value;
}


const AdaptiveContinuationAuthority = Authority.extend({ optIn: z.literal(POST_SDK_ADAPTIVE_CONTINUATION_OPT_IN_V2) }).strict();
export type PostSdkAdaptiveContinuationLiveAuthorityV2 = z.infer<typeof AdaptiveContinuationAuthority>;
export const POST_SDK_ADAPTIVE_CONTINUATION_LIVE_AUTHORITY_ENV_NAMES_V2 = Object.freeze(POST_SDK_LIVE_AUTHORITY_ENV_NAMES_V2.map(name => name.replace('AA_ROUTER_POST_SDK_', 'AA_ROUTER_POST_SDK_ADAPTIVE_CONTINUATION_')));
export function parsePostSdkAdaptiveContinuationLiveAuthorityV2(read: (name: string) => string | undefined): PostSdkAdaptiveContinuationLiveAuthorityV2 {
  const parsed = parsePostSdkLiveAuthorityV2(name => name === 'AA_ROUTER_POST_SDK_LIVE_RUN' ? POST_SDK_LIVE_OPT_IN_V2 : read(name.replace('AA_ROUTER_POST_SDK_', 'AA_ROUTER_POST_SDK_ADAPTIVE_CONTINUATION_')));
  return AdaptiveContinuationAuthority.parse({ ...parsed, optIn: read('AA_ROUTER_POST_SDK_ADAPTIVE_CONTINUATION_LIVE_RUN') });
}

export function postSdkEvidenceDestinationIdV2(directory: string): string {
  if (!isAbsolute(directory) || normalize(directory) !== directory) throw new Error("post-SDK evidence directory must be normalized and absolute");
  return `destination.post-sdk.${contentDigest("post-sdk-live-evidence-destination.v3", { directory } as never).slice("sha256:".length)}`;
}

export function parsePostSdkLiveAuthorityV2(read: (name: AuthorityName) => string | undefined): PostSdkLiveAuthorityV2 {
  const field = (name: AuthorityName) => { const value = read(name); if (value === undefined || value === "") throw new Error("post-SDK live authority is incomplete"); return value; };
  const value = Authority.parse({
    optIn: field("AA_ROUTER_POST_SDK_LIVE_RUN"), authorizationId: field("AA_ROUTER_POST_SDK_AUTHORIZATION_ID"), runId: field("AA_ROUTER_POST_SDK_RUN_ID"), evidenceId: field("AA_ROUTER_POST_SDK_EVIDENCE_ID"), evidenceDestinationId: field("AA_ROUTER_POST_SDK_EVIDENCE_DESTINATION_ID"), evidenceDirectory: field("AA_ROUTER_POST_SDK_EVIDENCE_DIRECTORY"), budgetId: field("AA_ROUTER_POST_SDK_BUDGET_ID"), reviewedSourceDigest: field("AA_ROUTER_POST_SDK_REVIEWED_SOURCE_DIGEST"), compiledConfigurationRevision: field("AA_ROUTER_POST_SDK_COMPILED_CONFIGURATION_REVISION"), compiledConfigurationDigest: field("AA_ROUTER_POST_SDK_COMPILED_CONFIGURATION_DIGEST"), manifestDigest: field("AA_ROUTER_POST_SDK_MANIFEST_DIGEST"), scenarioContractRegistryDigest: field("AA_ROUTER_POST_SDK_SCENARIO_CONTRACT_REGISTRY_DIGEST"), planDigest: field("AA_ROUTER_POST_SDK_PLAN_DIGEST"),
    sourceRevision: { kind: "git", repositoryId: field("AA_ROUTER_POST_SDK_SOURCE_REPOSITORY_ID"), objectFormat: field("AA_ROUTER_POST_SDK_SOURCE_OBJECT_FORMAT"), commitOid: field("AA_ROUTER_POST_SDK_SOURCE_COMMIT_OID"), treeOid: field("AA_ROUTER_POST_SDK_SOURCE_TREE_OID"), checkoutState: "clean" },
  });
  if (value.evidenceDestinationId !== postSdkEvidenceDestinationIdV2(value.evidenceDirectory)) throw new Error("post-SDK evidence destination does not bind its reviewed directory");
  return value;
}

export function parsePostSdkAdaptiveDiagnosticLiveAuthorityV2(read: (name: AdaptiveDiagnosticAuthorityName) => string | undefined): PostSdkAdaptiveDiagnosticLiveAuthorityV2 {
  const field = (name: AdaptiveDiagnosticAuthorityName) => { const value = read(name); if (value === undefined || value === "") throw new Error("post-SDK adaptive diagnostic authority is incomplete"); return value; };
  const value = AdaptiveDiagnosticAuthority.parse({
    optIn: field("AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_LIVE_RUN"), authorizationId: field("AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_AUTHORIZATION_ID"), runId: field("AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_RUN_ID"), evidenceId: field("AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_EVIDENCE_ID"), evidenceDestinationId: field("AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_EVIDENCE_DESTINATION_ID"), evidenceDirectory: field("AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_EVIDENCE_DIRECTORY"), budgetId: field("AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_BUDGET_ID"), reviewedSourceDigest: field("AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_REVIEWED_SOURCE_DIGEST"), compiledConfigurationRevision: field("AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_COMPILED_CONFIGURATION_REVISION"), compiledConfigurationDigest: field("AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_COMPILED_CONFIGURATION_DIGEST"), manifestDigest: field("AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_MANIFEST_DIGEST"), scenarioContractRegistryDigest: field("AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_SCENARIO_CONTRACT_REGISTRY_DIGEST"), planDigest: field("AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_PLAN_DIGEST"),
    sourceRevision: { kind: "git", repositoryId: field("AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_SOURCE_REPOSITORY_ID"), objectFormat: field("AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_SOURCE_OBJECT_FORMAT"), commitOid: field("AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_SOURCE_COMMIT_OID"), treeOid: field("AA_ROUTER_POST_SDK_ADAPTIVE_DIAGNOSTIC_SOURCE_TREE_OID"), checkoutState: "clean" },
  });
  if (value.evidenceDestinationId !== postSdkEvidenceDestinationIdV2(value.evidenceDirectory)) throw new Error("post-SDK adaptive diagnostic evidence destination does not bind its reviewed directory");
  return value;
}

/**
 * @internal Whether a Git checkout's top level may hold this tree: aa-router,
 * where the tree is its `tokedex/` directory. The tree root is kept for
 * artifact paths; the checkout's root is what the source checks read.
 */
export function isPostSdkTrustedCheckoutRootV2(gitTopLevel: string, treeRoot: string): boolean {
  return relative(resolve(gitTopLevel), resolve(treeRoot)) === "tokedex";
}

/** Does not inspect a credential or launch a gateway. Git control variables are removed before every read. */
export function verifyPostSdkLiveSourceV2(authorized: PostSdkLiveAuthorityV2["sourceRevision"]): void {
  // Do not copy/filter the parent environment: an --env-file may contain
  // credentials which must never reach a Git child. PATH is needed solely to
  // locate the already-installed Git executable; no HOME is invented.
  const env = { LANG: "C", LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = (...args: string[]) => execFileSync("/usr/bin/git", args, { cwd: repositoryRoot, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    if (!isPostSdkTrustedCheckoutRootV2(git("rev-parse", "--show-toplevel"), repositoryRoot) || git("status", "--porcelain=v1", "--untracked-files=all") !== "" || git("rev-parse", "--show-object-format") !== authorized.objectFormat || git("rev-parse", "HEAD") !== authorized.commitOid || git("rev-parse", "HEAD^{tree}") !== authorized.treeOid || git("config", "--get", "remote.origin.url").replace(/\.git$/u, "") !== "https://github.com/ArtificialAnalysis/aa-router") throw new Error("mismatch");
  } catch { throw new Error("post-SDK trusted Git source verification failed"); }
}

type CredentialReader = (name: string) => string | undefined;
type GatewayExecutionInputV2 = {
  readonly runtime: "node" | "docker";
  readonly cell: (typeof POST_SDK_GATEWAY_CELLS_V2)[number];
  readonly docker: { readonly tag: string; readonly network: string; readonly qa: string; readonly state: string };
};
const POST_SDK_CREDENTIAL_REFERENCE_OVERRIDES_V2: Readonly<Record<string, string>> = Object.freeze({
  GEMINI_API_KEY: "GOOGLE_AI_API_KEY",
});

type CredentialResolverReferenceV2 = Readonly<{
  kind: string;
  reference?: string;
}>;

/** @internal Validates explicit test-runner environment-reference substitutions. */
export function validatePostSdkCredentialReferenceOverridesV2(
  references: readonly CredentialResolverReferenceV2[],
  overrides: Readonly<Record<string, string>> = POST_SDK_CREDENTIAL_REFERENCE_OVERRIDES_V2,
): void {
  const selectedEnvironmentReferences = new Set(
    references.flatMap((reference) =>
      reference.kind === "environment" && typeof reference.reference === "string"
        ? [reference.reference]
        : [],
    ),
  );
  for (const [configuredName, mappedName] of Object.entries(overrides)) {
    if (!selectedEnvironmentReferences.has(configuredName))
      throw new Error("post-SDK credential override is not a selected environment reference");
    if (mappedName.length === 0)
      throw new Error("post-SDK credential override target must be nonempty");
  }
}

/** @internal Resolves a single acquired credential without fallback reads. */
export function resolvePostSdkCredentialV2(
  deployment: CompiledDeployment,
  authProfileId: string,
  read: CredentialReader,
): string | undefined {
  const reference = deployment.credentialResolverRef;
  if (reference.kind !== "environment") throw new Error("post-SDK compiled credential resolver is not installed");
  if (!["openai.bearer", "anthropic.api-key", "google.api-key"].includes(authProfileId)) throw new Error("post-SDK compiled operation has an unknown auth profile");
  const mappedName = Object.hasOwn(
    POST_SDK_CREDENTIAL_REFERENCE_OVERRIDES_V2,
    reference.reference,
  )
    ? POST_SDK_CREDENTIAL_REFERENCE_OVERRIDES_V2[reference.reference]
    : undefined;
  const resolvedName = mappedName ?? reference.reference;
  return read(resolvedName) || undefined;
}
/** Test-only deterministic replacement for local process setup and product gateways.
 * The executable CLI never accepts or constructs this value. */
interface PostSdkLiveTestHooksV2 {
  readonly verifySource?: () => void;
  readonly credential?: CredentialReader;
  readonly skipDockerSetup?: boolean;
  readonly buildDockerImage?: (tag: string) => Promise<void>;
  readonly dockerCommand?: (args: readonly string[]) => Promise<string>;
  /** Receives the credential-replaced request only in synthetic tests. */
  readonly nativeFetch?: (input: {
    readonly caseBinding: PostSdkCaseBindingV2;
    readonly request: Request;
  }) => Promise<Response>;
  readonly gatewayExecution?: (input: GatewayExecutionInputV2) => ExternalGatewayExecutionV2;
}
export interface PostSdkLiveDependenciesV2 {
  readonly verifySource: () => void;
  readonly credential: CredentialReader;
  readonly fetch: typeof fetch;
  readonly skipDockerSetup: boolean;
  readonly buildDockerImage: (tag: string) => Promise<void>;
  readonly dockerCommand: (args: readonly string[]) => Promise<string>;
  readonly nativeFetch?: PostSdkLiveTestHooksV2["nativeFetch"];
  readonly gatewayExecution: NonNullable<PostSdkLiveTestHooksV2["gatewayExecution"]>;
}
interface SyntheticPostSdkLiveDependenciesV2
  extends Omit<
    PostSdkLiveDependenciesV2,
    "gatewayExecution"
  > {
  readonly gatewayExecution: NonNullable<
    PostSdkLiveTestHooksV2["gatewayExecution"]
  >;
}
function credentialFor(deployment: CompiledDeployment, authProfileId: string, read: CredentialReader): string | undefined {
  return resolvePostSdkCredentialV2(deployment, authProfileId, read);
}
function assertInstalledAuthProfile(authProfileId: string): void {
  if (!["openai.bearer", "anthropic.api-key", "google.api-key"].includes(authProfileId))
    throw new Error("post-SDK compiled operation has an unknown auth profile");
}
/** Frozen binding data only; contains no executable ports or credentials. */
export function portBinding(caseBinding: PostSdkCaseBindingV2, compiled: ReturnType<typeof admitCompiledAuthorityV2>): PortBindingV2 {
  return Object.freeze({ caseId: caseBinding.authority.scenario.caseId, implementationId: caseBinding.authority.scenario.route.trustedImplementationId, revision: caseBinding.authority.executorContractRevision, implementationClosureDigest: caseBinding.authority.implementationClosureDigest, compiledConfigurationDigest: compiled.contentDigest, compiledConfigurationRevision: compiled.revision, groupId: caseBinding.groupId, groupAuthorityDigest: caseBinding.groupAuthorityDigest! });
}

function authenticatedFetch(input: {
  readonly caseBinding: PostSdkCaseBindingV2;
  readonly slots: Map<string, string>;
  readonly fetch: typeof globalThis.fetch;
  readonly testNativeFetch?: PostSdkLiveTestHooksV2["nativeFetch"];
}): typeof fetch {
  return async (request, init) => {
    const secret = input.slots.get(input.caseBinding.authority.scenario.caseId);
    if (secret === undefined) throw new Error("post-SDK credential prerequisite was not held for final native fetch");
    input.slots.delete(input.caseBinding.authority.scenario.caseId);
    const headers = new Headers(request instanceof Request ? request.headers : init?.headers);
    switch (input.caseBinding.authority.scenario.route.authProfileId) {
      case "openai.bearer": headers.set("authorization", `Bearer ${secret}`); break;
      case "anthropic.api-key": headers.set("x-api-key", secret); break;
      case "google.api-key": headers.set("x-goog-api-key", secret); break;
      default: throw new Error("post-SDK compiled operation has an unknown auth profile");
    }
    if (input.testNativeFetch !== undefined) {
      const nativeRequest = new Request(request, {
        ...init,
        headers,
        redirect: "error",
      });
      return input.testNativeFetch({
        caseBinding: input.caseBinding,
        request: nativeRequest,
      });
    }
    return input.fetch(request, { ...init, headers, redirect: "error" });
  };
}

/** Ordinary public production entrypoint: the CLI supplies authority alone,
 * never gateway factories or a replacement cohort. */
export async function runPostSdkLiveV2(input: {
  readonly authority: PostSdkLiveAuthorityV2;
}): Promise<string> {
  return runPostSdkLiveCoreV2(input.authority, productionDependencies(input.authority));
}

function productionDependencies(authority: Omit<PostSdkLiveAuthorityV2, "optIn">): PostSdkLiveDependenciesV2 {
  return {
    verifySource: () => verifyPostSdkLiveSourceV2(authority.sourceRevision),
    credential: (name) => process.env[name],
    fetch: globalThis.fetch.bind(globalThis),
    skipDockerSetup: false,
    buildDockerImage: buildDockerGatewayImageV2,
    dockerCommand: (args) => runDockerCommandV2(args),
    gatewayExecution: ({ runtime, cell, docker }) => runtime === "node" ? createBuiltNodeGatewayExecutionV2(cell) : createBuiltDockerGatewayExecutionV2({ cell, ...docker, masterKey: "post-sdk-docker-master-0123456789abcdef" }),
  };
}

/** @internal Synthetic dependency injection for colocated deterministic tests only. */
export async function runPostSdkLiveWithDependenciesV2(input: {
  readonly authority: PostSdkLiveAuthorityV2;
  readonly dependencies: SyntheticPostSdkLiveDependenciesV2;
}): Promise<string> {
  return runPostSdkLiveCoreV2(input.authority, input.dependencies);
}

interface AdaptiveDiagnosticDependenciesV2 {
  readonly verifySource: () => void;
  readonly credential: CredentialReader;
  readonly fetch: typeof fetch;
  readonly nativeFetch?: PostSdkLiveTestHooksV2["nativeFetch"];
}

/** The distinct, sealed one-call Anthropic diagnostic has no gateway or Docker composition. */
export async function runPostSdkAdaptiveDiagnosticLiveV2(input: {
  readonly authority: PostSdkAdaptiveDiagnosticLiveAuthorityV2;
}): Promise<string> {
  return runPostSdkSingleCaseLiveCoreV2(input.authority, {
    verifySource: () => verifyPostSdkLiveSourceV2(input.authority.sourceRevision),
    credential: (name) => process.env[name],
    fetch: globalThis.fetch.bind(globalThis),
  });
}

/** @internal Synthetic dependency injection for colocated deterministic diagnostic tests only. */
export async function runPostSdkAdaptiveDiagnosticLiveWithDependenciesV2(input: {
  readonly authority: PostSdkAdaptiveDiagnosticLiveAuthorityV2;
  readonly dependencies: AdaptiveDiagnosticDependenciesV2;
}): Promise<string> {
  return runPostSdkSingleCaseLiveCoreV2(input.authority, input.dependencies);
}

export async function runPostSdkHistoryDiagnosticLiveV2(input: { readonly authority: PostSdkHistoryDiagnosticLiveAuthorityV2 }): Promise<string> {
  return runPostSdkSingleCaseLiveCoreV2(input.authority, {
    verifySource: () => verifyPostSdkLiveSourceV2(input.authority.sourceRevision),
    credential: name => process.env[name],
    fetch: globalThis.fetch.bind(globalThis),
  }, 'history');
}

/** @internal Synthetic dependencies for colocated credential-free tests. */
export async function runPostSdkHistoryDiagnosticLiveWithDependenciesV2(input: { readonly authority: PostSdkHistoryDiagnosticLiveAuthorityV2; readonly dependencies: AdaptiveDiagnosticDependenciesV2 }): Promise<string> {
  return runPostSdkSingleCaseLiveCoreV2(input.authority, input.dependencies, 'history');
}

/** Production bounded qualifier for the existing adaptive signed-tool continuation scenario. */
export async function runPostSdkAdaptiveContinuationLiveV2(input: { readonly authority: PostSdkAdaptiveContinuationLiveAuthorityV2 }): Promise<string> {
  return runPostSdkSingleCaseLiveCoreV2(input.authority, {
    verifySource: () => verifyPostSdkLiveSourceV2(input.authority.sourceRevision),
    credential: name => process.env[name],
    fetch: globalThis.fetch.bind(globalThis),
  }, 'adaptive-continuation');
}
/** @internal Credential-free deterministic boundary tests only. */
export async function runPostSdkAdaptiveContinuationLiveWithDependenciesV2(input: { readonly authority: PostSdkAdaptiveContinuationLiveAuthorityV2; readonly dependencies: AdaptiveDiagnosticDependenciesV2 }): Promise<string> {
  return runPostSdkSingleCaseLiveCoreV2(input.authority, input.dependencies, 'adaptive-continuation');
}

async function runPostSdkSingleCaseLiveCoreV2(
  authority: PostSdkAdaptiveDiagnosticLiveAuthorityV2 | PostSdkHistoryDiagnosticLiveAuthorityV2 | PostSdkAdaptiveContinuationLiveAuthorityV2,
  dependencies: AdaptiveDiagnosticDependenciesV2,
  kind: 'adaptive' | 'history' | 'adaptive-continuation' = 'adaptive',
): Promise<string> {
  if (kind === 'adaptive-continuation') {
    AdaptiveContinuationAuthority.parse(authority);
    if (authority.evidenceDestinationId !== postSdkEvidenceDestinationIdV2(authority.evidenceDirectory)) throw new Error('adaptive continuation evidence destination does not bind its directory');
  }
  else if (kind === 'history') HistoryDiagnosticAuthority.parse(authority);
  else AdaptiveDiagnosticAuthority.parse(authority);
  const compiled = admitCompiledAuthorityV2(COMPILED_PROVIDER_CONFIGURATION);
  const sourcePaths = kind === 'adaptive-continuation' ? POST_SDK_ADAPTIVE_CONTINUATION_IMPLEMENTATION_PATHS_V2 : kind === 'history' ? POST_SDK_HISTORY_DIAGNOSTIC_IMPLEMENTATION_PATHS_V2 : POST_SDK_ADAPTIVE_DIAGNOSTIC_IMPLEMENTATION_PATHS_V2;
  const sourceRecords = await Promise.all(sourcePaths.map(async (repoRelativePath) => ({
    repoRelativePath,
    sourceText: await readFile(resolve(repositoryRoot, repoRelativePath), "utf8"),
  })));
  const closure = implementationClosureDigest(sourceRecords.map((record) => ({
    repoRelativePath: record.repoRelativePath,
    contentDigest: contentDigest("live-conformance-implementation-source.v1", record),
  })));
  const manifest = kind === 'adaptive-continuation' ? createPostSdkAdaptiveContinuationManifestV2({ compiled, reviewId: 'review.post-sdk.anthropic.adaptive-continuation.v4', implementationClosureDigest: closure }) : kind === 'history' ? createPostSdkAnthropicHistoryDiagnosticManifestV2({
    compiled, reviewId: 'review.post-sdk.anthropic.history-diagnostic.buffered.v2', implementationClosureDigest: closure,
  }) : createPostSdkAdaptiveDiagnosticManifestV2({
    compiled,
    reviewId: "review.post-sdk.anthropic.adaptive-diagnostic.initial.v5",
    implementationClosureDigest: closure,
  });
  const plan = planScenarios(manifest, compiled);
  assertAccountingPlanV3(plan.orderedCases, plan.source.compiledConfigurationDigest);
  const authorization = kind === 'adaptive-continuation' ? authorizePostSdkAdaptiveContinuationPlanV2(plan, authority) : kind === 'history' ? authorizePostSdkAnthropicHistoryDiagnosticPlanV2(plan, authority) : authorizePostSdkAdaptiveDiagnosticPlanV2(plan, authority);
  dependencies.verifySource();
  const [caseAuthority] = plan.orderedCases;
  const diagnosticContract = kind === 'adaptive-continuation' ? undefined : kind === 'history' ? POST_SDK_ANTHROPIC_HISTORY_DIAGNOSTIC_V2 : { caseId: POST_SDK_ADAPTIVE_DIAGNOSTIC_CASE_ID_V2, ...POST_SDK_ADAPTIVE_DIAGNOSTIC_CONTRACT_V2 } as const;
  if (caseAuthority === undefined || caseAuthority.scenario.caseId !== (diagnosticContract?.caseId ?? POST_SDK_ADAPTIVE_CONTINUATION_CASE_ID_V2)) throw new Error("diagnostic plan is not its exact case");
  const group = compiled.deploymentGroups.find((item) => item.groupId === "anthropic-claude-sonnet-5-messages");
  if (group === undefined) throw new Error("adaptive diagnostic compiled Group is unavailable");
  const selections = [{ caseId: caseAuthority.scenario.caseId, groupId: group.groupId }];
  const budget = createCallBudget({ budgetId: authority.budgetId, authorization });
  const binding = createPostSdkRunBindingV2({
    plan, authorization, budget, compiled,
    v2Authorization: createPostSdkV2Authorization({ plan, authorization, compiled, selections }),
    cases: [{ authority: caseAuthority, groupId: group.groupId, deploymentId: caseAuthority.scenario.route.deploymentId, operationId: caseAuthority.scenario.route.operationId }],
  });
  const destination = await createFinalEvidenceDestinationV2({ directory: authority.evidenceDirectory, binding });
  const [caseBinding] = binding.cases;
  if (caseBinding === undefined) throw new Error("adaptive diagnostic binding is empty");
  assertInstalledAuthProfile(caseBinding.authority.scenario.route.authProfileId);
  const deployment = compiled.deployments.find((item) => item.deploymentId === caseBinding.deploymentId);
  if (deployment === undefined || deployment.providerId !== "anthropic") throw new Error("diagnostic deployment does not match its provider");
  const scenario = POST_SDK_RICH_SCENARIOS_V2.find((item) => item.id === (kind === 'history' ? 'anthropic-buffered-history' : "anthropic-adaptive-reasoning-signed-tool-continuation"));
  if (scenario === undefined) throw new Error("adaptive diagnostic original scenario is unavailable");
  const credentials = new Map<string, string>();
  const prerequisite = createPrerequisitePortV2({ binding: portBinding(caseBinding, compiled), acquire: () => {
    const credential = credentialFor(deployment, caseBinding.authority.scenario.route.authProfileId, dependencies.credential);
    if (credential === undefined) return false;
    credentials.set(caseBinding.authority.scenario.caseId, credential);
    return true;
  }, release: () => credentials.delete(caseBinding.authority.scenario.caseId) });
  const state: ConsumedSdkRichStateV2 = {};
  const ports = createConsumedSdkRichCasePortsV2({
    compiled, caseBinding, binding: portBinding(caseBinding, compiled),
    execution: createConsumedSdkRichExecutionV2({ compiled, deployment, operationId: caseBinding.operationId, scenario, state, ...(kind === 'adaptive-continuation' ? {} : kind === 'history' ? { historyDiagnostic: true } : { adaptiveDiagnostic: true }), resolveCredential: () => "post-sdk-relay-synthetic" }),
    rawFetch: authenticatedFetch({ caseBinding, slots: credentials, fetch: dependencies.fetch, testNativeFetch: dependencies.nativeFetch }),
    assertNativeRequest: (request) => assertConsumedSdkRichNativeRequestV2({ scenario, deployment, state, request }),
  });
  const controller = createRunControllerV2({
    binding, prerequisites: [prerequisite], transport: [ports.transport], executors: [ports.executor],
    ...(diagnosticContract === undefined ? {} : { diagnosticContract }),
  });
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once("SIGINT", stop); process.once("SIGTERM", stop);
  try {
    try {
      for (let callNumber = 1; callNumber <= caseAuthority.scenario.maxCalls; callNumber += 1) {
        const outcome = await controller.run({ caseId: caseBinding.authority.scenario.caseId, callNumber, validateRequest: () => undefined, signal: abort.signal, timeoutMs: 120_000 });
        if (outcome === 'passed') break;
      }
      controller.finalize();
      return await persistFinalEvidenceV2({ destination, evidence: createFinalEvidenceV2(controller) });
    } catch (error) {
      try {
        controller.finalize();
        const evidence = createFinalEvidenceV2(controller);
        const evidencePath = await persistFinalEvidenceV2({ destination, evidence });
        // Only the controller's sealed terminal reason—not an executor's
        // thrown text—can turn this bounded probe into a completed receipt.
        if (evidence.reason === "diagnostic-observed") return evidencePath;
      } catch {
        // An unstarted or unsettled controller cannot issue trustworthy evidence.
      }
      throw error;
    }
  } finally {
    credentials.clear();
    process.off("SIGINT", stop); process.off("SIGTERM", stop);
  }
}

async function runPostSdkLiveCoreV2(
  authority: PostSdkLiveAuthorityV2,
  dependencies: PostSdkLiveDependenciesV2,
): Promise<string> {
  Authority.parse(authority);
  const compiled = admitCompiledAuthorityV2(COMPILED_PROVIDER_CONFIGURATION);
  const sources = await Promise.all(EXTERNAL_GATEWAY_EXECUTOR_IMPLEMENTATION_PATHS_V2.map(async (repoRelativePath) => ({ repoRelativePath, sourceText: await readFile(resolve(repositoryRoot, repoRelativePath), "utf8") })));
  const closure = externalGatewayExecutorClosureDigestFromRecordsV2(sources);
  const manifest = createPostSdkCombinedScenarioManifestV2({ compiled, reviewId: "review.post-sdk.public-36.v1", implementationClosureDigest: closure, externalGatewayImplementationSources: sources });
  const plan = planScenarios(manifest, compiled);
  assertAccountingPlanV3(plan.orderedCases, plan.source.compiledConfigurationDigest);
  const authorization = authorizePostSdkCombinedPlanV2(plan, authority);
  return runPreparedPostSdkLiveWithDependenciesV2({ authority, compiled, plan, authorization, extraGatewayExecutions: [] }, dependencies);
}

/** Explicit composition of a sealed plan with additional, case-scoped gateways.
 * This does not change the public CLI's exact cohort or its authorization. */
export interface PreparedPostSdkLiveV2 {
  readonly authority: Omit<PostSdkLiveAuthorityV2, "optIn">;
  readonly compiled: ReturnType<typeof admitCompiledAuthorityV2>;
  readonly plan: ReturnType<typeof planScenarios>;
  readonly authorization: ReturnType<typeof authorizePostSdkCombinedPlanV2>;
  readonly extraGatewayExecutions: readonly {
    readonly caseId: string;
    readonly groupId: string;
    readonly nativeStream: boolean;
    readonly relay?: { readonly bindHost: "127.0.0.1"; readonly advertisedHost: string; readonly path: string };
    readonly create: () => ExternalGatewayExecutionV2 & { close?: () => Promise<void> };
  }[];
}

/** Production generic composition uses the same concrete credential and gateway
 * dependencies as the authority-only public entrypoint. */
export async function runPreparedPostSdkLiveV2(
  prepared: PreparedPostSdkLiveV2,
): Promise<string> {
  return runPreparedPostSdkLiveWithDependenciesV2(prepared, productionDependencies(prepared.authority));
}

/** @internal Shared lifecycle with explicit synthetic dependencies. */
export async function runPreparedPostSdkLiveWithDependenciesV2(
  prepared: PreparedPostSdkLiveV2,
  dependencies: PostSdkLiveDependenciesV2,
): Promise<string> {
  const authority = deepFreeze(structuredClone(prepared.authority));
  const compiled = admitCompiledAuthorityV2(prepared.compiled);
  const plan = validateConstructedConformancePlan(prepared.plan);
  const authorization = prepared.authorization;
  const extraGatewayExecutions = prepared.extraGatewayExecutions.map((entry) => Object.freeze({ ...entry, ...(entry.relay === undefined ? {} : { relay: Object.freeze({ ...entry.relay }) }) }));
  dependencies = Object.freeze({ ...dependencies });
  validateConstructedRunAuthorization(authorization);
  for (const key of ["planDigest", "manifestDigest", "scenarioContractRegistryDigest"] as const)
    if (plan[key] !== authorization[key]) throw new Error(`post-SDK prepared ${key} does not match plan`);
  if (contentDigest("post-sdk-prepared-source.v1", plan.source) !== contentDigest("post-sdk-prepared-source.v1", authorization.source))
    throw new Error("post-SDK prepared source does not match plan");
  if (contentDigest("post-sdk-prepared-cases.v1", plan.orderedCases as never) !== contentDigest("post-sdk-prepared-cases.v1", authorization.orderedCases as never))
    throw new Error("post-SDK prepared ordered cases do not match authorization");
  const plannedCaps = new Map<string, number>();
  for (const entry of plan.orderedCases) plannedCaps.set(entry.scenario.route.providerId, (plannedCaps.get(entry.scenario.route.providerId) ?? 0) + entry.scenario.maxCalls);
  if (authorization.providerCaps.length !== plannedCaps.size || authorization.providerCaps.some((cap) => cap.callCap !== plannedCaps.get(cap.providerId)) || authorization.globalCallCap !== [...plannedCaps.values()].reduce((sum, cap) => sum + cap, 0))
    throw new Error("post-SDK prepared call caps do not match plan");
  for (const key of ["authorizationId", "runId", "evidenceId", "evidenceDestinationId", "planDigest", "manifestDigest", "scenarioContractRegistryDigest"] as const)
    if (authority[key] !== authorization[key]) throw new Error(`post-SDK prepared ${key} does not match authorization`);
  for (const key of ["reviewedSourceDigest", "compiledConfigurationRevision", "compiledConfigurationDigest"] as const)
    if (authority[key] !== authorization.source[key]) throw new Error(`post-SDK prepared ${key} does not match authorization`);
  if (contentDigest("post-sdk-source-revision.v1", authority.sourceRevision) !== contentDigest("post-sdk-source-revision.v1", authorization.sourceRevision) || authority.evidenceDestinationId !== postSdkEvidenceDestinationIdV2(authority.evidenceDirectory))
    throw new Error("post-SDK prepared source or destination does not match authorization");
  assertAccountingPlanV3(plan.orderedCases, plan.source.compiledConfigurationDigest);
  const gatewayCells = new Map(POST_SDK_GATEWAY_CELLS_V2.map((cell) => [cell.id, cell]));
  const baseGateways = new Map<string, { readonly runtime: "node" | "docker"; readonly cell: (typeof POST_SDK_GATEWAY_CELLS_V2)[number] }>((["node", "docker"] as const).flatMap((runtime) => POST_SDK_GATEWAY_CELLS_V2.map((cell) => [`post-sdk.${runtime}.${cell.id}.v5`, { runtime, cell }] as const)));
  const richScenarios = new Map<string, (typeof POST_SDK_RICH_SCENARIOS_V2)[number]>(POST_SDK_RICH_SCENARIOS_V2.map((scenario) => [scenario.id, scenario]));
  const selectedGroupByCaseId = new Map<string, string>([
    ...POST_SDK_RICH_SCENARIOS_V2.map((scenario) => [scenario.id, gatewayCells.get(scenario.cellId)?.groupId ?? ""] as const),
    ...(["node", "docker"] as const).flatMap((runtime) => POST_SDK_GATEWAY_CELLS_V2.map((cell) => [`post-sdk.${runtime}.${cell.id}.v5`, cell.groupId] as const)),
    ...extraGatewayExecutions.map((entry) => [entry.caseId, entry.groupId] as const),
  ]);
  const extraByCase = new Map(extraGatewayExecutions.map((entry) => [entry.caseId, entry]));
  if (extraByCase.size !== extraGatewayExecutions.length || extraGatewayExecutions.some((entry) => baseGateways.has(entry.caseId) || richScenarios.has(entry.caseId) || !plan.orderedCases.some((item) => item.scenario.caseId === entry.caseId)))
    throw new Error("post-SDK extra gateway case selection is invalid");
  const selections = plan.orderedCases.map((authority) => ({ caseId: authority.scenario.caseId, groupId: selectedGroupByCaseId.get(authority.scenario.caseId) ?? "" }));
  if (selections.some((selection) => selection.groupId === "")) throw new Error("post-SDK compiled Group selection missing");
  const budget = createCallBudget({ budgetId: authority.budgetId, authorization });
  const binding = createPostSdkRunBindingV2({ plan, authorization, budget, compiled, v2Authorization: createPostSdkV2Authorization({ plan, authorization, compiled, selections }), cases: plan.orderedCases.map((authority, index) => ({ authority, groupId: selections[index]!.groupId, deploymentId: authority.scenario.route.deploymentId, operationId: authority.scenario.route.operationId })) });
  for (const caseBinding of binding.cases) {
    const extra = extraByCase.get(caseBinding.authority.scenario.caseId);
    if (extra !== undefined) assertSealedAuthority({ compiled, caseBinding, binding: portBinding(caseBinding, compiled), nativeStream: extra.nativeStream });
  }
  dependencies.verifySource();
  const destination = await createFinalEvidenceDestinationV2({ directory: authority.evidenceDirectory, binding });
  for (const caseBinding of binding.cases)
    assertInstalledAuthProfile(caseBinding.authority.scenario.route.authProfileId);
  validatePostSdkCredentialReferenceOverridesV2(
    binding.cases.map((caseBinding) =>
      compiled.deployments.find(
        (deployment) => deployment.deploymentId === caseBinding.deploymentId,
      )!.credentialResolverRef,
    ),
  );
  const readCredential = dependencies.credential;
  const credentials = new Map<string, string>();
  const prerequisites = binding.cases.map((caseBinding) => createPrerequisitePortV2({ binding: portBinding(caseBinding, compiled), acquire: () => {
    const credential = credentialFor(compiled.deployments.find((item) => item.deploymentId === caseBinding.deploymentId)!, caseBinding.authority.scenario.route.authProfileId, readCredential);
    if (credential === undefined) return false;
    credentials.set(caseBinding.authority.scenario.caseId, credential);
    return true;
  }, release: () => { credentials.delete(caseBinding.authority.scenario.caseId); }}));
  // Docker's image/network/relay directory are all non-secret prerequisites.
  // They are prepared only after source/config/plan/evidence preflight and are
  // deleted regardless of a cancelled or failed controller run.
  const dockerTag = `tokedex-post-sdk-live:${process.pid}-${Date.now()}`;
  const dockerNetwork = `tokedex-post-sdk-live-${process.pid}-${Date.now()}`;
  const dockerQa = await mkdtemp(join(tmpdir(), "tokedex-post-sdk-live-docker-"));
  const dockerState = join(dockerQa, "state");
  const buildDockerImage = dependencies.buildDockerImage;
  const dockerCommand = dependencies.dockerCommand;
  let dockerImageBuilt = false;
  let dockerReady = false;
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once("SIGINT", stop); process.once("SIGTERM", stop);
  let cleaned = false;
  const extraGateways = new Set<ExternalGatewayExecutionV2 & { close?: () => Promise<void> }>();
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    process.off("SIGINT", stop); process.off("SIGTERM", stop);
    credentials.clear();
    const failures: unknown[] = [];
    for (const gateway of extraGateways) {
      try { await gateway.close?.(); } catch (error) { failures.push(error); }
    }
    if (dockerReady)
      await dockerCommand(["network", "rm", dockerNetwork]).catch((error) => {
        failures.push(error);
      });
    if (dockerImageBuilt)
      await reclaimDockerStateV2({
        tag: dockerTag,
        state: dockerState,
        dockerCommand,
      }).catch((error) => {
        failures.push(error);
      });
    if (dockerImageBuilt)
      await dockerCommand(["image", "rm", "--force", dockerTag]).catch(
        (error) => {
          failures.push(error);
        },
      );
    await rm(dockerQa, { recursive: true, force: true }).catch((error) => {
      failures.push(error);
    });
    if (failures.length > 0)
      throw new Error("post-SDK live resource cleanup failed");
  };
  try {
    if (!dependencies.skipDockerSetup) {
      await buildDockerImage(dockerTag);
      dockerImageBuilt = true;
      await dockerCommand(["network", "create", "--internal", dockerNetwork]);
      dockerReady = true;
      await chmod(dockerQa, 0o755); await mkdir(dockerState); await chmod(dockerState, 0o777);
    }
  const nativeFetch = dependencies.fetch;
  const fetchFor = (caseBinding: PostSdkCaseBindingV2) => authenticatedFetch({ caseBinding, slots: credentials, fetch: nativeFetch, testNativeFetch: dependencies.nativeFetch });
  const composed = binding.cases.map((caseBinding) => {
    const deployment = compiled.deployments.find((item) => item.deploymentId === caseBinding.deploymentId)!;
    const extra = extraByCase.get(caseBinding.authority.scenario.caseId);
    if (extra !== undefined) {
      const gateway = extra.create();
      extraGateways.add(gateway);
      return createExternalGatewayExecutorPortsV2({ compiled, caseBinding, binding: portBinding(caseBinding, compiled), nativeStream: extra.nativeStream, ...(extra.relay === undefined ? {} : { relay: extra.relay }), gateway, rawFetch: fetchFor(caseBinding) });
    }
    const scenario = richScenarios.get(caseBinding.authority.scenario.caseId);
    if (scenario !== undefined) { const state: ConsumedSdkRichStateV2 = {}; return createConsumedSdkRichCasePortsV2({ compiled, caseBinding, binding: portBinding(caseBinding, compiled), execution: createConsumedSdkRichExecutionV2({ compiled, deployment, operationId: caseBinding.operationId, scenario, state, historyDiagnostic: isCombinedAnthropicHistoryFailureAuthorityV2({ orderedCases: authorization.orderedCases, providerCaps: authorization.providerCaps, globalCallCap: authorization.globalCallCap, caseId: caseBinding.authority.scenario.caseId, groupId: caseBinding.groupId }), resolveCredential: () => "post-sdk-relay-synthetic" }), rawFetch: fetchFor(caseBinding), assertNativeRequest: (request) => assertConsumedSdkRichNativeRequestV2({ scenario, deployment, state, request }) }); }
    const descriptor = baseGateways.get(caseBinding.authority.scenario.caseId);
    if (descriptor === undefined) throw new Error("post-SDK gateway execution descriptor missing");
    const { cell, runtime } = descriptor;
    const gateway = dependencies.gatewayExecution({ runtime, cell, docker: { tag: dockerTag, network: dockerNetwork, qa: dockerQa, state: dockerState } });
    const relay = runtime === "docker" ? { bindHost: "0.0.0.0" as const, advertisedHost: "post-sdk-relay" } : undefined;
    return createExternalGatewayExecutorPortsV2({ compiled, caseBinding, binding: portBinding(caseBinding, compiled), nativeStream: cell.stream, ...(relay === undefined ? {} : { relay }), gateway, rawFetch: fetchFor(caseBinding) });
  });
  const controller = createRunControllerV2({ binding, prerequisites, transport: composed.map((item) => item.transport), executors: composed.map((item) => item.executor) });
  let successEvidence: ReturnType<typeof createFinalEvidenceV2>;
  try {
    for (const entry of plan.orderedCases)
      for (let call = 1; call <= entry.scenario.maxCalls; call += 1) {
        const result = await controller.run({ caseId: entry.scenario.caseId, callNumber: call, validateRequest: () => undefined, signal: abort.signal, timeoutMs: 120_000 });
        if (result === "passed") break;
      }
    controller.finalize();
    successEvidence = createFinalEvidenceV2(controller);
  } catch (error) {
    // A settled controller failure is evidence too: stop-first rows preserve
    // the exact reservation/attempt state instead of dropping the incident.
    try {
      controller.finalize();
      await persistFinalEvidenceV2({ destination, evidence: createFinalEvidenceV2(controller) });
    } catch {
      // An unstarted or unsettled controller cannot issue trustworthy evidence.
    }
    throw error;
  }
  await cleanup();
  return persistFinalEvidenceV2({ destination, evidence: successEvidence! });
  } catch (error) { await cleanup(); throw error; }
}
