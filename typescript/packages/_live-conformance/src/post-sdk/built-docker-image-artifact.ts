// What the built Docker image gateway-artifact files share: the suite image
// every file prepares once, the Docker runner, the per-cell state and controller
// helpers, the gateway each matrix part shares, and the matrix cells the text
// and rich parts run. The cases are split across
// built-docker-image.*.gateway-artifact.ts because a file's cases run in turn
// and files run side by side; each file's beforeAll builds the image, or tags
// the already-built one TOKEDEX_TEST_GATEWAY_IMAGE names.
import { createPostSdkArtifactRichRepresentativesV2, createPostSdkArtifactTextStreamRepresentativesV2 } from './artifact-representatives-v2.js';
import { upstreamAuthCalledModels, upstreamAuthPreloadSource } from './upstream-auth-gateway-fixture.js';
import type { NATIVE_RESPONSES_DEFAULT_GATEWAY_CELL } from './namespaced-custom-tool-gateway-fixture.js';
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, test, type TestContext } from "vitest";
import { getCompiledProviderConfiguration } from "@tokedex/provider-runtime-assets/compiled-runtime-authority";
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
import { POST_SDK_OFFLINE_GATEWAY_CELLS_V2, type PostSdkOfflineGatewayCellV2 } from "./cohort-v2.js";
import type { PostSdkOfflinePublicTextStreamCellV2 } from "./offline-public-text-stream-inventory-v2.js";
import { createPublicRichSessionV2, keyedPublicToolCustodyV2 } from "./offline-public-rich-gateway-v2.js";
import { createExternalGatewayExecutorPortsV2, type ExternalGatewayExecutionV2 } from "./external-gateway-executor-v2.js";
import { createPerCallExternalGatewayPreloadV2, perCallBindingV2 } from "./external-gateway-preload-v2.js";
import {
  assertPublicTextStreamNativeRequestV2,
  nativeFixtureForPublicTextStreamCellV2,
  nativeRequestPredicateForGroupV2,
  POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2,
  syntheticCredentialDigestForPredicateV2,
  nativeResponseForGatewayCellV2,
  publicFixtureForPublicTextStreamCellV2,
  publicRequestForGatewayCellV2,
  assertGatewayCellNativeOutputCapV2,
  type GatewayRequestV2,
  type GatewaySessionV2,
} from "./gateway-cell-fixtures-v2.js";
import {
  postSdkResourceIdV2,
  buildDockerGatewayImageV2,
  waitForDockerGatewayV2,
  invokeDockerPublicRequestV2,
  assertBuiltDockerPublicWireV2,
  assertEnvSecretsRedactedV2,
  dockerRelayEndpointV2,
  createBuiltDockerGatewayExecutionV2,
  dockerFailureErrorV2,
  runDockerCellWithDiagnosticsV2,
  reclaimDockerStateV2,
  prepareDockerStateV2,
  runDockerCommandV2,
  mintDockerInferenceKeyV2,
  publishDockerCallBindingV2,
  publishDockerRelayUpstreamV2,
  removeDockerCallBindingV2,
  removeDockerRelayUpstreamV2,
  startRelaySidecarV2,
  assertDockerGatewaySealedV2,
} from "./built-docker-gateway-v2.js";
import { createPrerequisitePortV2 } from "./ports-v2.js";
import {
  createFinalEvidenceV2,
  createRunControllerV2,
} from "./run-controller-v2.js";
import { createGatewayArtifactBinding } from "./gateway-artifact-run.js";
import { gatewayArtifactPartEntries, gatewayArtifactPartOf, type GatewayArtifactPart } from "./gateway-artifact-parts.js";

const repositoryRoot = dirname(
  fileURLToPath(new URL("../../../../../package.json", import.meta.url)),
);
export const MASTER_KEY = "post-sdk-docker-master-0123456789abcdef";
// The one source for every Docker gateway's secrets: each gateway's `--env`
// flags and the redaction of all failure diagnostics are built from these tables.
export const SYNTHETIC_GATEWAY_ENV = {
  TOKEDEX_MASTER_KEY: MASTER_KEY,
  ...POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2,
} as const;
// The upstream-auth fixture expects exactly these provider keys.
export const UPSTREAM_AUTH_GATEWAY_ENV = {
  TOKEDEX_MASTER_KEY: MASTER_KEY,
  ANTHROPIC_API_KEY: "synthetic-anthropic-key",
  OPENAI_API_KEY: "synthetic-openai-key",
} as const;
export const SYNTHETIC_GATEWAY_SECRETS = [...new Set([...Object.values(SYNTHETIC_GATEWAY_ENV), ...Object.values(UPSTREAM_AUTH_GATEWAY_ENV)])];

export function dockerEnvFlagsV2(env: Readonly<Record<string, string>>): string[] {
  return Object.entries(env).flatMap(([name, value]) => ["--env", `${name}=${value}`]);
}

export function dockerCellFailureV2(error: unknown, gateway?: ReturnType<typeof createBuiltDockerGatewayExecutionV2>, children: Readonly<Record<string, string | undefined>> = {}): Promise<Error> {
  return gateway?.failure(error) ?? dockerFailureErrorV2({ error, children, secrets: SYNTHETIC_GATEWAY_SECRETS, dockerCommand: docker });
}

/**
 * One error for a failure and the cleanup failures that followed it, or for the
 * cleanup failures alone, so that none hides another. Its message names each.
 */
function failureWithCleanupV2(failure: unknown, cleanupFailures: readonly unknown[]): Error {
  const message = (error: unknown) => error instanceof Error ? error.message : String(error);
  // A cleanup step that reported several failures contributes each of them.
  const cleanup = cleanupFailures.flatMap((error): unknown[] => error instanceof AggregateError ? error.errors : [error]);
  return new AggregateError(
    failure === undefined ? cleanup : [failure, ...cleanup],
    [...(failure === undefined ? [] : [message(failure)]), ...cleanup.map((error) => `Docker cleanup failed: ${message(error)}`)].join("\n"),
    failure === undefined ? undefined : { cause: failure },
  );
}
export const PUBLIC_TEXT_STREAM_REPRESENTATIVES_V2 = createPostSdkArtifactTextStreamRepresentativesV2(COMPILED_PROVIDER_CONFIGURATION);
export const PUBLIC_RICH_REPRESENTATIVES_V2 = createPostSdkArtifactRichRepresentativesV2(COMPILED_PROVIDER_CONFIGURATION);
export const NATIVE_GOOGLE_BASELINE_CELLS_V2 = POST_SDK_OFFLINE_GATEWAY_CELLS_V2.filter((cell) => cell.providerDialectId === "google.generate-content");
export type DockerMatrixCellV2 = typeof NATIVE_RESPONSES_DEFAULT_GATEWAY_CELL | PostSdkOfflineGatewayCellV2 | PostSdkOfflinePublicTextStreamCellV2;

function isPublicTextStreamCellV2(cell: DockerMatrixCellV2): cell is PostSdkOfflinePublicTextStreamCellV2 {
  return "upstreamModelId" in cell;
}

function nativeFixtureCellV2(cell: DockerMatrixCellV2) {
  return isPublicTextStreamCellV2(cell) ? nativeFixtureForPublicTextStreamCellV2(cell) : cell;
}

function publicFixtureCellV2(cell: DockerMatrixCellV2) {
  return isPublicTextStreamCellV2(cell) ? publicFixtureForPublicTextStreamCellV2(cell) : cell;
}
export const docker = (
  args: readonly string[],
  input?: string,
  signal?: AbortSignal,
): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = spawn("docker", args, {
      cwd: repositoryRoot,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    let abortTimer: ReturnType<typeof setTimeout> | undefined;
    const abort = () => {
      child.kill("SIGTERM");
      abortTimer = setTimeout(() => child.kill("SIGKILL"), 1_000);
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      output += chunk;
    });
    child.once("error", (error) => {
      if (abortTimer !== undefined) clearTimeout(abortTimer);
      signal?.removeEventListener("abort", abort);
      reject(error);
    });
    child.once("close", (code) => {
      if (abortTimer !== undefined) clearTimeout(abortTimer);
      signal?.removeEventListener("abort", abort);
      code === 0 && !signal?.aborted
        ? resolve(output)
        : reject(
            new Error(
              signal?.aborted
                ? `docker ${args.join(" ")} cancelled`
                : `docker ${args.join(" ")} exited ${code}: ${output}`,
            ),
          );
    });
    child.stdin.end(input);
  });

export async function prepareDockerCellStateV2(input: { tag: string; network: string; qa: string }): Promise<string> {
  await tagDockerSuiteImageV2(input.tag);
  await runDockerCommandV2(["network", "create", "--internal", input.network]);
  await chmod(input.qa, 0o755);
  const state = join(input.qa, "state");
  await mkdir(state);
  await prepareDockerStateV2({ tag: input.tag, state });
  return state;
}

export async function cleanupDockerCellStateV2(input: {
  gateway: ReturnType<typeof createBuiltDockerGatewayExecutionV2> | undefined;
  tag: string; network: string; qa: string;
}): Promise<void> {
  if (input.gateway !== undefined) await input.gateway.close();
  await runDockerCommandV2(["network", "rm", input.network]).catch(() => undefined);
  await reclaimDockerStateV2({ tag: input.tag, state: join(input.qa, "state") }).catch(() => undefined);
  await runDockerCommandV2(["image", "rm", "--force", input.tag]).catch(() => undefined);
  await rm(input.qa, { recursive: true, force: true });
}

export function createDockerCellControllerV2(
  fixture: Awaited<ReturnType<typeof runtimeBinding>>,
  input: Parameters<typeof createExternalGatewayExecutorPortsV2>[0],
): ReturnType<typeof createRunControllerV2> {
  const ports = createExternalGatewayExecutorPortsV2(input);
  const prerequisite = createPrerequisitePortV2({ binding: fixture.portBinding, acquire: () => true });
  return createRunControllerV2({ binding: fixture.binding, prerequisites: [prerequisite], transport: [ports.transport], executors: [ports.executor] });
}

export async function runDockerCellTurnsV2(
  controller: ReturnType<typeof createRunControllerV2>,
  fixture: Awaited<ReturnType<typeof runtimeBinding>>,
  calls: readonly number[],
  /** The case's own signal, so that a case Vitest gives up on stops its calls and cleans up. */
  signal: AbortSignal,
): Promise<void> {
  for (const callNumber of calls) await controller.run({
    caseId: fixture.caseBinding.authority.scenario.caseId,
    callNumber,
    validateRequest: () => undefined,
    signal,
  });
  controller.finalize();
}

export function assertDockerCallEvidenceV2(evidence: ReturnType<typeof createFinalEvidenceV2>, calls: number): void {
  assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [calls, calls, calls]);
}

export function runtimeBinding(
  cell: Pick<DockerMatrixCellV2, "id" | "groupId" | "providerDialectId" | "stream"> = POST_SDK_OFFLINE_GATEWAY_CELLS_V2[0],
  minCalls = 1,
  behaviorContractIds?: readonly string[],
  parameterValues?: readonly { behaviorContractId: string; parameterId: string; value: string | number }[],
): ReturnType<typeof createGatewayArtifactBinding> {
  return createGatewayArtifactBinding({
    artifact: "built Docker gateway",
    reviewId: "review.post-sdk.built-docker.test",
    caseId: `post-sdk.current-config.${cell.id}.built-docker.v2`,
    budgetId: "budget.post-sdk.built-docker",
    groupId: cell.groupId,
    stream: cell.stream,
    minCalls,
    maxCalls: minCalls,
    ...(behaviorContractIds === undefined ? {} : { behaviorContractIds }),
    ...(parameterValues === undefined ? {} : { parameterValues }),
  });
}

export async function runDockerGatewayCell(cell: DockerMatrixCellV2, shared: SharedBuiltDockerGateway, signal: AbortSignal): Promise<void> {
  const fixture = await runtimeBinding(cell);
  const nativeFixture = nativeFixtureCellV2(cell);
  const publicFixture = publicFixtureCellV2(cell);
  const controller = createDockerCellControllerV2(fixture, {
    compiled: fixture.compiled,
    caseBinding: fixture.caseBinding,
    binding: fixture.portBinding,
    nativeStream: cell.stream,
    relay: { bindHost: "0.0.0.0", advertisedHost: "post-sdk-relay" },
    rawFetch: async (input, init) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      const sealed = nativeRequestPredicateForGroupV2(COMPILED_PROVIDER_CONFIGURATION, cell.groupId, cell.stream);
      assert.equal(request.url, sealed.url);
      assert.equal(request.headers.get(sealed.authorizationHeader), null, "Docker child credential must not reach parent transport");
      if (cell.providerDialectId === "anthropic.messages")
        assert.equal(request.headers.get("anthropic-version"), "2023-06-01");
      if (isPublicTextStreamCellV2(cell)) await assertPublicTextStreamNativeRequestV2(cell, request);
      await assertGatewayCellNativeOutputCapV2(nativeFixture, request);
      return nativeResponseForGatewayCellV2(nativeFixture);
    },
    gateway: shared.gateway({
      request: (publicKey) => publicRequestForGatewayCellV2(publicFixture, publicKey),
      assertPublicWire: (publicWire) => assertBuiltDockerPublicWireV2(publicFixture, publicWire, isPublicTextStreamCellV2(cell) ? "offline" : undefined),
    }),
  });
  await runDockerCellTurnsV2(controller, fixture, [1], signal);
  assertDockerCallEvidenceV2(createFinalEvidenceV2(controller), 1);
}

/** The suite image's tag, from the calling file's beforeAll to its afterAll. */
export let dockerSuiteImageTag: string | undefined;

function requireDockerSuiteImageTagV2(): string {
  if (dockerSuiteImageTag === undefined) throw new Error("the Docker suite image is unavailable");
  return dockerSuiteImageTag;
}

export async function tagDockerSuiteImageV2(tag: string): Promise<void> {
  // Only image bytes are shared. Each host case owns its tag, containers,
  // mounts and state, and can remove its tag without deleting the suite image.
  await runDockerCommandV2(["tag", requireDockerSuiteImageTagV2(), tag]);
}

/**
 * Builds the suite image: each Docker file's beforeAll. With
 * TOKEDEX_TEST_GATEWAY_IMAGE set, the suite tags that already-built image
 * instead, so CI builds the image once for every Docker part. Teardown removes
 * only the suite's tag, never the supplied image.
 */
export async function buildDockerSuiteImageV2(): Promise<void> {
  const tag = `tokedex-post-sdk-docker-public-matrix:${postSdkResourceIdV2()}`;
  const supplied = process.env.TOKEDEX_TEST_GATEWAY_IMAGE;
  if (supplied) await runDockerCommandV2(["tag", supplied, tag]);
  else await buildDockerGatewayImageV2(tag);
  dockerSuiteImageTag = tag;
}

/** Removes the suite image: each Docker file's afterAll. */
export async function removeDockerSuiteImageV2(): Promise<void> {
  const tag = dockerSuiteImageTag;
  dockerSuiteImageTag = undefined;
  if (tag !== undefined) await docker(["image", "rm", "--force", tag]);
}

/**
 * The native Google baseline and public text-stream matrix cells of one text
 * part. As before the split, a text-stream Group's cells stay in one part.
 */
export function dockerTextMatrixPartV2(part: GatewayArtifactPart): Readonly<{
  nativeGoogleBaseline: readonly PostSdkOfflineGatewayCellV2[];
  publicTextStream: readonly PostSdkOfflinePublicTextStreamCellV2[];
}> {
  const selected = new Set<DockerMatrixCellV2>(gatewayArtifactPartEntries(
    [
      ...NATIVE_GOOGLE_BASELINE_CELLS_V2.map((cell) => ({ suite: "native Google baseline matrix", cell, bundle: cell.id })),
      ...PUBLIC_TEXT_STREAM_REPRESENTATIVES_V2.map((cell) => ({ suite: "public text-stream matrix", cell, bundle: cell.groupId })),
    ],
    part,
    (entry) => `${entry.suite} ${entry.cell.id}`,
    (entry) => `${entry.suite} ${entry.bundle}`,
  ).map(({ cell }) => cell));
  return {
    nativeGoogleBaseline: NATIVE_GOOGLE_BASELINE_CELLS_V2.filter((cell) => selected.has(cell)),
    publicTextStream: PUBLIC_TEXT_STREAM_REPRESENTATIVES_V2.filter((cell) => selected.has(cell)),
  };
}

/** The body of each rich part's `built Docker gateway verifies <cell> across three public turns` case. */
export async function verifyDockerRichCellV2(cell: (typeof PUBLIC_RICH_REPRESENTATIVES_V2)[number], shared: SharedBuiltDockerGateway, signal: AbortSignal): Promise<void> {
  const fixture = await runtimeBinding(
    { ...cell, stream: false },
    3,
    cell.behaviorContractIds,
    cell.parameterValues,
  );
  const session = createPublicRichSessionV2(cell, keyedPublicToolCustodyV2(fixture.compiled, cell.groupId));
  const controller = createDockerCellControllerV2(fixture, {
    compiled: fixture.compiled,
    caseBinding: fixture.caseBinding,
    binding: fixture.portBinding,
    nativeStream: false,
    relay: { bindHost: "0.0.0.0", advertisedHost: "post-sdk-relay" },
    gateway: await shared.session(session),
    rawFetch: (input, init) =>
      session.nativeResponse(
        input instanceof Request ? input : new Request(input, init),
      ),
  });
  await runDockerCellTurnsV2(controller, fixture, [1, 2, 3], signal);
  session.assertComplete();
  assertDockerCallEvidenceV2(createFinalEvidenceV2(controller), 3);
}

/** Runs a case on the calling file's shared gateway; a failure carries the gateway's state and logs, redacted. */
export type WithSharedDockerGatewayV2 = <T>(runCase: (shared: SharedBuiltDockerGateway) => Promise<T>) => Promise<T>;

export type SharedBuiltDockerGateway = Readonly<{
  /** One public request on its own inference key, asserted by `assertPublicWire`. */
  gateway: (input: Readonly<{ request: (publicKey: string) => GatewayRequestV2; assertPublicWire: (publicWire: string) => void }>) => ExternalGatewayExecutionV2;
  /** A multi-turn session on one inference key minted for it. */
  session: (session: GatewaySessionV2) => Promise<ExternalGatewayExecutionV2>;
  /** A cell's failure with the gateway's state and logs, redacted. */
  failure: (error: unknown) => Promise<Error>;
  close: () => Promise<void>;
}>;

/**
 * The built Docker counterpart of startSharedBuiltCli: one gateway container
 * from the suite image behind the per-call relay preload, and one relay sidecar
 * under the `post-sdk-relay` alias, serving its cells one at a time. Each cell
 * or session gets its own inference key, and each call binds its own sealed
 * predicate and names its own host relay to the sidecar, both withdrawn when
 * the call ends. Every call checks its binding names no provider key, egress
 * stays refused and the gateway's logs never show a provider key.
 */
export async function startSharedBuiltDockerGateway(input: Readonly<{ tag: string; dockerCommand?: typeof docker }>): Promise<SharedBuiltDockerGateway> {
  const { tag } = input;
  const dockerCommand = input.dockerCommand ?? docker;
  const qa = await mkdtemp(join(tmpdir(), "tokedex-post-sdk-docker-"));
  const state = join(qa, "state");
  const network = `tokedex-post-sdk-internal-${postSdkResourceIdV2()}`;
  const container = `tokedex-post-sdk-docker-${postSdkResourceIdV2()}`;
  // Named once its start is attempted, so that diagnostics and cleanup also cover one that failed to start.
  let sidecar: string | undefined;
  const secrets: string[] = [...SYNTHETIC_GATEWAY_SECRETS];
  // The call binding and the sidecar's upstream hold one call at a time.
  let relayCallRunning = false;
  const failure = (error: unknown) =>
    dockerFailureErrorV2({ error, children: { gateway: container, sidecar }, secrets, dockerCommand });
  const close = async () => {
    const cleanupErrors: unknown[] = [];
    const cleanup = async (operation: () => Promise<unknown>) => {
      try { await operation(); } catch (error) { cleanupErrors.push(error); }
    };
    const startedSidecar = sidecar;
    if (startedSidecar !== undefined) await cleanup(() => dockerCommand(["rm", "--force", startedSidecar]));
    await cleanup(() => dockerCommand(["rm", "--force", container]));
    await cleanup(() => dockerCommand(["network", "rm", network]));
    await cleanup(() => reclaimDockerStateV2({ tag, state, dockerCommand }));
    await cleanup(() => rm(qa, { recursive: true, force: true }));
    if (cleanupErrors.length > 0) throw failureWithCleanupV2(undefined, cleanupErrors);
  };
  try {
    // Linux bind mounts preserve mkdtemp's 0700; the image runs as non-root.
    await chmod(qa, 0o755);
    await mkdir(state);
    await prepareDockerStateV2({ tag, state, dockerCommand });
    await dockerCommand(["network", "create", "--internal", network]);
    await writeFile(join(qa, "post-sdk-docker-preload.mjs"), createPerCallExternalGatewayPreloadV2({ callBindingFile: "/qa/active-call.json" }));
    const gatewayArgs = [
      "run", "--detach", "--no-healthcheck", "--name", container, "--network", network,
      "--mount", `type=bind,src=${state},dst=/home/node/.tokedex`,
      // Writable so each call's binding can be handed to the gateway's user.
      "--mount", `type=bind,src=${qa},dst=/qa`,
      ...dockerEnvFlagsV2(SYNTHETIC_GATEWAY_ENV),
      "--env", "NODE_OPTIONS=--import=file:///qa/post-sdk-docker-preload.mjs",
      tag,
    ];
    assertEnvSecretsRedactedV2(gatewayArgs, secrets);
    await dockerCommand(gatewayArgs);
    const signal = new AbortController().signal;
    await waitForDockerGatewayV2({ container, signal, dockerCommand });
    sidecar = `${container}-relay`;
    await startRelaySidecarV2({ sidecar, container, tag, network, qa, secrets, signal, dockerCommand });
  } catch (error) {
    const decorated = await failure(error);
    try { await close(); }
    catch (cleanupError) { throw failureWithCleanupV2(decorated, [cleanupError]); }
    throw decorated;
  }
  const mint = async (signal?: AbortSignal) => {
    const publicKey = await mintDockerInferenceKeyV2({ container, masterKey: MASTER_KEY, ...(signal === undefined ? {} : { signal }), dockerCommand });
    secrets.push(publicKey);
    return publicKey;
  };
  const exclusiveRelayCall = async (
    call: Parameters<ExternalGatewayExecutionV2["execute"]>[0],
    publicRequest: GatewayRequestV2,
  ): Promise<string> => {
    const { proxyEndpoint, nativeRequestPredicate, relayCapability, signal } = call;
    let executionError: unknown;
    try {
      const binding = perCallBindingV2({
        proxyEndpoint: dockerRelayEndpointV2(proxyEndpoint),
        relayCapability,
        predicate: nativeRequestPredicate,
        expectedCredentialSha256: syntheticCredentialDigestForPredicateV2(nativeRequestPredicate),
      });
      assert.doesNotMatch(binding, /post-sdk-synthetic-/u);
      await publishDockerCallBindingV2({ qa, container, binding, signal, dockerCommand });
      await publishDockerRelayUpstreamV2(qa, proxyEndpoint);
      const publicWire = await invokeDockerPublicRequestV2({ container, publicRequest, signal, dockerCommand });
      await assertDockerGatewaySealedV2(container, signal, dockerCommand);
      return publicWire;
    } catch (error) {
      executionError = error;
      throw await failure(error);
    } finally {
      const cleanupErrors = await removeDockerCallBindingV2(qa);
      await removeDockerRelayUpstreamV2(qa).catch((error: unknown) => cleanupErrors.push(error));
      if (cleanupErrors.length > 0) throw await failure(failureWithCleanupV2(executionError, cleanupErrors));
    }
  };
  const relayCall: typeof exclusiveRelayCall = async (call, publicRequest) => {
    if (relayCallRunning) throw new Error("the shared Docker gateway is still running a previous relay call, whose case has not finished its cleanup");
    relayCallRunning = true;
    try { return await exclusiveRelayCall(call, publicRequest); }
    finally { relayCallRunning = false; }
  };
  return {
    gateway: (input) => ({
      execute: async (call) => {
        const publicWire = await relayCall(call, input.request(await mint(call.signal)));
        input.assertPublicWire(publicWire);
        return "passed";
      },
    }),
    session: async (session) => {
      const publicKey = await mint();
      let previousPublicWire: string | undefined;
      return {
        execute: async (call) => {
          const publicWire = await relayCall(call, session.nextRequest(previousPublicWire, publicKey));
          const result = session.assertResponse(publicWire);
          previousPublicWire = publicWire;
          return result;
        },
      };
    },
    failure: (error) => failure(error),
    close,
  };
}

export async function withActualDockerRelayReadinessV2(
  lifecycle: Pick<Parameters<typeof createBuiltDockerGatewayExecutionV2>[0], "sidecar" | "gateway">,
  exercise: (input: Readonly<{
    controller: ReturnType<typeof createRunControllerV2>;
    caseId: string;
    nativeCalls: () => number;
  }>) => Promise<void>,
): Promise<void> {
  const tag = requireDockerSuiteImageTagV2();
  const cell = POST_SDK_OFFLINE_GATEWAY_CELLS_V2.find((item) => item.groupId === "openai-gpt-5-6-luna-chat" && !item.stream);
  if (cell === undefined) throw new Error("missing reviewed Docker readiness gateway cell");
  const fixture = await runtimeBinding(cell);
  const qa = await mkdtemp(join(tmpdir(), "tokedex-post-sdk-relay-readiness-"));
  const state = join(qa, "state");
  const network = `tokedex-post-sdk-relay-readiness-${postSdkResourceIdV2()}`;
  let gateway: ReturnType<typeof createBuiltDockerGatewayExecutionV2> | undefined;
  let nativeCalls = 0;
  return await runDockerCellWithDiagnosticsV2({
    failure: error => dockerCellFailureV2(error, gateway),
    run: async () => {
      await chmod(qa, 0o755);
      await mkdir(state);
      await prepareDockerStateV2({ tag, state, dockerCommand: docker });
      await docker(["network", "create", "--internal", network]);
      gateway = createBuiltDockerGatewayExecutionV2({
        cell,
        tag,
        network,
        qa,
        state,
        masterKey: MASTER_KEY, failureDiagnostics: { secrets: SYNTHETIC_GATEWAY_SECRETS },
        ...lifecycle,
      });
      const ports = createExternalGatewayExecutorPortsV2({
        compiled: fixture.compiled,
        caseBinding: fixture.caseBinding,
        binding: fixture.portBinding,
        nativeStream: false,
        relay: { bindHost: "0.0.0.0", advertisedHost: "post-sdk-relay" },
        gateway,
        rawFetch: async () => {
          nativeCalls += 1;
          return nativeResponseForGatewayCellV2(cell);
        },
      });
      const controller = createRunControllerV2({
        binding: fixture.binding,
        prerequisites: [createPrerequisitePortV2({ binding: fixture.portBinding, acquire: () => true })],
        transport: [ports.transport],
        executors: [ports.executor],
      });
      await exercise({ controller, caseId: fixture.caseBinding.authority.scenario.caseId, nativeCalls: () => nativeCalls });
    },
    cleanup: async () => {
      const cleanupErrors: unknown[] = [];
      const cleanup = async (operation: () => Promise<unknown>) => {
        try { await operation(); } catch (error) { cleanupErrors.push(error); }
      };
      if (gateway !== undefined) await cleanup(() => gateway!.close());
      await cleanup(() => docker(["network", "rm", network]));
      await cleanup(() => reclaimDockerStateV2({ tag, state, dockerCommand: docker }));
      await cleanup(() => rm(qa, { recursive: true, force: true }));
      if (cleanupErrors.length > 0) throw cleanupErrors[0];
    },
  });
}

export async function exerciseBuiltDockerUpstreamAuth(t: TestContext, exercise: 'exerciseUpstreamAuthGateway' | 'exerciseCanonicalResponsesAuthGateway'): Promise<void> {
  const tag = `tokedex-upstream-auth:${process.pid}-${Date.now()}`;
  const container = `tokedex-upstream-auth-${process.pid}-${Date.now()}`;
  const qa = await mkdtemp(join(tmpdir(), 'tokedex-upstream-auth-docker-'));
  return await runDockerCellWithDiagnosticsV2({
    failure: error => dockerCellFailureV2(error, undefined, { gateway: container }),
    run: async () => {
      // Linux bind mounts preserve mkdtemp's 0700; the image runs as non-root.
      await chmod(qa, 0o755);
      await writeFile(join(qa, 'preload.mjs'), upstreamAuthPreloadSource());
      // Consume the built fixture so source runners cannot serialize transpiler helpers.
      await writeFile(join(qa, 'fixture.mjs'), await readFile(new URL('../../dist/post-sdk/upstream-auth-gateway-fixture.js', import.meta.url)));
      await writeFile(join(qa, 'exercise.mjs'), `import { ${exercise} } from './fixture.mjs'; await ${exercise}('http://127.0.0.1:4000', ${JSON.stringify(MASTER_KEY)}, ${JSON.stringify(upstreamAuthCalledModels(COMPILED_PROVIDER_CONFIGURATION))}); console.log('Upstream auth matrix passed');`);
      await tagDockerSuiteImageV2(tag);
      await t.annotate(`Docker image: ${(await runDockerCommandV2(['image', 'inspect', '--format', '{{.Id}}', tag])).trim()}`);
      const gatewayArgs = ['run', '--detach', '--no-healthcheck', '--name', container, '--network', 'none', '--mount', `type=bind,src=${qa},dst=/qa,readonly`,
        ...dockerEnvFlagsV2(UPSTREAM_AUTH_GATEWAY_ENV),
        '--env', 'TOKEDEX_OBSERVABILITY=off', '--env', 'NODE_OPTIONS=--import=/qa/preload.mjs', tag];
      assertEnvSecretsRedactedV2(gatewayArgs, SYNTHETIC_GATEWAY_SECRETS);
      await runDockerCommandV2(gatewayArgs);
      await waitForDockerGatewayV2({ container, signal: new AbortController().signal });
      const output = await runDockerCommandV2(['exec', '--env', 'NODE_OPTIONS=', container, 'node', '/qa/exercise.mjs']);
      assert.match(output, /Upstream auth matrix passed/u);
    },
    cleanup: async () => {
      await runDockerCommandV2(['rm', '--force', container]).catch(() => undefined);
      await runDockerCommandV2(['image', 'rm', '--force', tag]).catch(() => undefined);
      await rm(qa, { recursive: true, force: true });
    },
  });
}

/**
 * The suite image and the one gateway, with its relay sidecar, that every case
 * of the calling file shares, started before its cases and removed after them.
 * The cases run one at a time: they share the gateway's call binding and the
 * sidecar's upstream. Each case runs through the returned function, which
 * decorates its failure once.
 */
export function registerSharedDockerGatewayV2(): WithSharedDockerGatewayV2 {
  let shared: SharedBuiltDockerGateway | undefined;
  beforeAll(async () => {
    await buildDockerSuiteImageV2();
    shared = await startSharedBuiltDockerGateway({ tag: requireDockerSuiteImageTagV2() });
  });
  afterAll(async () => {
    const cleanupErrors: unknown[] = [];
    try { await shared?.close(); } catch (error) { cleanupErrors.push(error); }
    shared = undefined;
    try { await removeDockerSuiteImageV2(); } catch (error) { cleanupErrors.push(error); }
    if (cleanupErrors.length > 0) throw failureWithCleanupV2(undefined, cleanupErrors);
  });
  return async (runCase) => {
    if (shared === undefined) throw new Error("the shared built Docker gateway did not start");
    const gateway = shared;
    try {
      return await runCase(gateway);
    } catch (error) {
      throw await gateway.failure(error);
    }
  };
}

/**
 * Registers, in the calling part file, its share of the native Google baseline
 * and public text-stream matrices; the file's name picks the share
 * (gateway-artifact-parts.ts).
 */
export function registerDockerTextMatrixPartV2(partFileUrl: string): void {
  const withSharedGateway = registerSharedDockerGatewayV2();
  const { nativeGoogleBaseline, publicTextStream } = dockerTextMatrixPartV2(gatewayArtifactPartOf(partFileUrl));
  for (const [suite, cells] of [["native Google baseline matrix", nativeGoogleBaseline], ["public text-stream matrix", publicTextStream]] as const) {
    if (cells.length === 0) continue;
    describe(suite, () => {
      for (const cell of cells) {
        test(
          `built Docker gateway executes ${cell.id} through its one sealed final SDK fetch`,
          ({ signal }) => withSharedGateway((shared) => runDockerGatewayCell(cell, shared, signal)),
        );
      }
    });
  }
}

/** Registers, in the calling part file, its share of the public rich matrix. */
export function registerDockerRichMatrixPartV2(partFileUrl: string): void {
  const withSharedGateway = registerSharedDockerGatewayV2();
  describe("public rich matrix", () => {
    for (const cell of gatewayArtifactPartEntries(PUBLIC_RICH_REPRESENTATIVES_V2, gatewayArtifactPartOf(partFileUrl), (entry) => entry.id)) {
      test(
        `built Docker gateway verifies ${cell.id} across three public turns`,
        ({ signal }) => withSharedGateway((shared) => verifyDockerRichCellV2(cell, shared, signal)),
      );
    }
  });
}
