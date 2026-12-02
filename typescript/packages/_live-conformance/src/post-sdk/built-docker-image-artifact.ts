// What the built Docker image gateway-artifact files share: the suite image
// every file builds once, the Docker runner, the per-cell state and controller
// helpers, and the matrix cells the text and rich parts run. The cases are
// split across built-docker-image.*.gateway-artifact.ts so that each file fits
// one CI job; each file builds the image in its own beforeAll.
import { createPostSdkArtifactRichRepresentativesV2, createPostSdkArtifactTextStreamRepresentativesV2 } from './artifact-representatives-v2.js';
import { bundleInContainerModuleV2, inContainerModuleV2, runInContainerModuleV2 } from "./in-container-module-v2.js";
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
import { afterAll, beforeAll, describe, type TestContext } from "vitest";
import { artifactCellTest } from "./artifact-cell-test.js";
import { getCompiledProviderConfiguration } from "@tokedex/provider-runtime-assets/compiled-runtime-authority";
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
import { POST_SDK_OFFLINE_GATEWAY_CELLS_V2, type PostSdkOfflineGatewayCellV2 } from "./cohort-v2.js";
import type { PostSdkOfflinePublicTextStreamCellV2 } from "./offline-public-text-stream-inventory-v2.js";
import { createPublicRichSessionV2, keyedPublicToolCustodyV2 } from "./offline-public-rich-gateway-v2.js";
import { createExternalGatewayExecutorPortsV2 } from "./external-gateway-executor-v2.js";
import { createExternalGatewayPreloadV2 } from "./external-gateway-preload-v2.js";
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
} from "./gateway-cell-fixtures-v2.js";
import {
  postSdkResourceIdV2,
  buildDockerGatewayImageV2,
  waitForDockerGatewayV2,
  invokeDockerPublicRequestV2,
  assertBuiltDockerPublicWireV2,
  cleanupDockerChildrenV2,
  assertEnvSecretsRedactedV2,
  dockerRelayEndpointV2,
  POST_SDK_RELAY_LISTEN_PORT_V2,
  createBuiltDockerGatewayExecutionV2,
  dockerFailureErrorV2,
  runDockerCellWithDiagnosticsV2,
  reclaimDockerStateV2,
  prepareDockerStateV2,
  runDockerCommandV2,
  mintDockerInferenceKeyV2,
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
export const PUBLIC_TEXT_STREAM_REPRESENTATIVES_V2 = createPostSdkArtifactTextStreamRepresentativesV2(COMPILED_PROVIDER_CONFIGURATION);
export const PUBLIC_RICH_REPRESENTATIVES_V2 = createPostSdkArtifactRichRepresentativesV2(COMPILED_PROVIDER_CONFIGURATION);
export const NATIVE_GOOGLE_BASELINE_CELLS_V2 = POST_SDK_OFFLINE_GATEWAY_CELLS_V2.filter((cell) => cell.providerDialectId === "google.generate-content");
export type DockerMatrixCellV2 = typeof NATIVE_RESPONSES_DEFAULT_GATEWAY_CELL | PostSdkOfflineGatewayCellV2 | PostSdkOfflinePublicTextStreamCellV2;
// The image is all the matrix shares now: every cell builds its own network,
// so concurrent cells cannot collide on the relay sidecar's alias.
export type DockerSuiteResourcesV2 = { readonly tag: string; usable: boolean };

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
): Promise<void> {
  for (const callNumber of calls) await controller.run({
    caseId: fixture.caseBinding.authority.scenario.caseId,
    callNumber,
    validateRequest: () => undefined,
    signal: new AbortController().signal,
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

export async function runDockerGatewayCell(cell: DockerMatrixCellV2, shared: DockerSuiteResourcesV2): Promise<void> {
  if (!shared.usable) throw new Error("Docker matrix stopped after child cleanup failed");
  const fixture = await runtimeBinding(cell);
  const tag = shared.tag;
  // This cell's own network, even when the image is shared. The relay sidecar
  // publishes itself under the fixed `post-sdk-relay` alias, which the gateway
  // resolves to reach its proxy — on a network shared with a concurrently
  // running cell, two sidecars would claim one alias and the gateway could
  // reach the wrong cell's relay. An internal network costs ~50ms to create.
  const network = `tokedex-post-sdk-internal-${postSdkResourceIdV2()}`;
  const nativeFixture = nativeFixtureCellV2(cell);
  const publicFixture = publicFixtureCellV2(cell);
  const qa = await mkdtemp(join(tmpdir(), "tokedex-post-sdk-docker-"));
  let container: string | undefined;
  let sidecar: string | undefined;
  return await runDockerCellWithDiagnosticsV2({
    failure: error => dockerCellFailureV2(error, undefined, { gateway: container, sidecar }),
    run: async () => {
      await docker(["network", "create", "--internal", network]);
      await chmod(qa, 0o755);
      const state = join(qa, "state");
      await mkdir(state);
      await prepareDockerStateV2({ tag, state, dockerCommand: docker });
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
        gateway: {
          execute: async ({
            proxyEndpoint,
            nativeRequestPredicate,
            relayCapability,
            signal,
          }) => {
            let cancelled = signal.aborted;
            const abort = () => {
              cancelled = true;
            };
            const assertRunning = () => {
              if (cancelled)
                throw new Error("built Docker gateway startup cancelled");
            };
            signal.addEventListener("abort", abort, { once: true });
            try {
              const dockerForHost = (args: readonly string[], input?: string) =>
                docker(args, input, signal);
              assertRunning();
              const preloadPath = join(qa, "post-sdk-docker-preload.mjs");
              const preloadSource = createExternalGatewayPreloadV2({
                proxyEndpoint: dockerRelayEndpointV2(proxyEndpoint),
                relayCapability,
                predicate: nativeRequestPredicate,
                expectedCredentialSha256: syntheticCredentialDigestForPredicateV2(
                  nativeRequestPredicate,
                ),
              });
              assert.doesNotMatch(
                preloadSource,
                /post-sdk-synthetic-openai-key/u,
              );
              await writeFile(preloadPath, preloadSource);
              await writeFile(
                join(qa, "post-sdk-relay-sidecar.mjs"),
                await bundleInContainerModuleV2(inContainerModuleV2("relay-sidecar"), { upstream: proxyEndpoint.replace("post-sdk-relay", "host.docker.internal"), port: POST_SDK_RELAY_LISTEN_PORT_V2 }),
              );
              assertRunning();
              container = `tokedex-post-sdk-docker-${postSdkResourceIdV2()}`;
              sidecar = `${container}-relay`;
              const sidecarArgs = [
                "run",
                "--detach",
                "--no-healthcheck",
                "--name",
                sidecar,
                "--network",
                network,
                "--network-alias",
                "post-sdk-relay",
                "--add-host",
                "host.docker.internal:host-gateway",
                "--mount",
                `type=bind,src=${qa},dst=/qa,readonly`,
                "--entrypoint",
                "node",
                tag,
                "/qa/post-sdk-relay-sidecar.mjs",
              ];
              assertEnvSecretsRedactedV2(sidecarArgs, SYNTHETIC_GATEWAY_SECRETS);
              await dockerForHost(sidecarArgs);
              assertRunning();
              await dockerForHost(["network", "connect", "bridge", sidecar]);
              assertRunning();
              const gatewayArgs = [
                "run",
                "--detach",
                "--no-healthcheck",
                "--name",
                container,
                "--network",
                network,
                "--mount",
                `type=bind,src=${state},dst=/home/node/.tokedex`,
                "--mount",
                `type=bind,src=${qa},dst=/qa,readonly`,
                ...dockerEnvFlagsV2(SYNTHETIC_GATEWAY_ENV),
                "--env",
                "NODE_OPTIONS=--import=file:///qa/post-sdk-docker-preload.mjs",
                tag,
              ];
              assertEnvSecretsRedactedV2(gatewayArgs, SYNTHETIC_GATEWAY_SECRETS);
              await dockerForHost(gatewayArgs);
              assertRunning();
              await waitForDockerGatewayV2({ container, signal, dockerCommand: docker });
              const publicKey = await mintDockerInferenceKeyV2({ container, masterKey: MASTER_KEY, signal, dockerCommand: docker });
              const publicRequest = publicRequestForGatewayCellV2(publicFixture, publicKey);
              const publicWire = await invokeDockerPublicRequestV2({ container, publicRequest, signal, dockerCommand: docker });
              assertBuiltDockerPublicWireV2(publicFixture, publicWire, isPublicTextStreamCellV2(cell) ? "offline" : undefined);
              await runInContainerModuleV2({ container, module: inContainerModuleV2("refuse-egress"), input: { url: "https://example.com", timeoutMs: 1_000 }, signal, dockerCommand: docker });
              const logs = await dockerForHost(["logs", container]);
              assert.ok(
                !logs.includes("post-sdk-synthetic-openai-key"),
                "synthetic provider credential appeared in Docker logs",
              );
              return "passed";
            } finally {
              signal.removeEventListener("abort", abort);
            }
          },
        },
      });
      await controller.run({
        caseId: fixture.caseBinding.authority.scenario.caseId,
        callNumber: 1,
        validateRequest: () => undefined,
        signal: new AbortController().signal,
      });
      controller.finalize();
      const evidence = createFinalEvidenceV2(controller);
      assertDockerCallEvidenceV2(evidence, 1);
    },
    cleanup: async () => {
      const cleanupErrors: unknown[] = [];
      const cleanup = async (operation: () => Promise<unknown>) => {
        try { await operation(); }
        catch (error) { cleanupErrors.push(error); }
      };
      await cleanup(() => cleanupDockerChildrenV2({
        container,
        sidecar,
        onFailure: () => { shared.usable = false; },
        dockerCommand: docker,
      }));
      await cleanup(() => docker(["network", "rm", network]));
      await cleanup(() => reclaimDockerStateV2({ tag, state: join(qa, "state"), dockerCommand: docker }));
      await cleanup(() => rm(qa, { recursive: true, force: true }));
      if (cleanupErrors.length > 0) {
        shared.usable = false;
        throw cleanupErrors[0];
      }
    },
  });
}

// How many matrix cells run at once is AA_ARTIFACT_CELL_CONCURRENCY
// (artifact-cell-test.ts). Serial by default: on the 2-vCPU runner this
// repository gets by default, concurrency 4 made the lane SLOWER (665s -> 802s)
// and starved one cell into a timeout, since there was no idle CPU to overlap.
// Each concurrent cell holds a gateway container, a relay sidecar and its own
// network.

export let dockerMatrixResources: DockerSuiteResourcesV2 | undefined;

export async function tagDockerSuiteImageV2(tag: string): Promise<void> {
  const resources = dockerMatrixResources;
  if (resources === undefined) throw new Error("Docker suite resources are unavailable");
  // Only image bytes are shared. Each host case owns its tag, containers,
  // mounts and state, and can remove its tag without deleting the suite image.
  await runDockerCommandV2(["tag", resources.tag, tag]);
}

/** The suite image build's budget: a cold build with no layer cache takes minutes. */

/**
 * Builds the suite image: each Docker file's beforeAll. With
 * TOKEDEX_TEST_GATEWAY_IMAGE set, the suite tags that already-built image
 * instead, so CI builds the image once for every Docker part. Teardown removes
 * only the suite's tag, never the supplied image.
 */
export async function buildDockerSuiteImageV2(): Promise<void> {
  const resources: DockerSuiteResourcesV2 = {
    tag: `tokedex-post-sdk-docker-public-matrix:${postSdkResourceIdV2()}`,
    usable: true,
  };
  const supplied = process.env.TOKEDEX_TEST_GATEWAY_IMAGE;
  if (supplied) await runDockerCommandV2(["tag", supplied, resources.tag]);
  else await buildDockerGatewayImageV2(resources.tag);
  dockerMatrixResources = resources;
}

/** Removes the suite image: each Docker file's afterAll. */
export async function removeDockerSuiteImageV2(): Promise<void> {
  const resources = dockerMatrixResources;
  dockerMatrixResources = undefined;
  if (resources === undefined) return;
  const cleanupErrors: unknown[] = [];
  try { await docker(["image", "rm", "--force", resources.tag]); }
  catch (error) { cleanupErrors.push(error); }
  if (cleanupErrors.length > 0) throw cleanupErrors[0];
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
export async function verifyDockerRichCellV2(cell: (typeof PUBLIC_RICH_REPRESENTATIVES_V2)[number]): Promise<void> {
  const resources = dockerMatrixResources;
  if (resources === undefined)
    throw new Error("Docker matrix suite resources are unavailable");
  if (!resources.usable)
    throw new Error("Docker matrix stopped after child cleanup failed");
  const gatewayCell = { ...cell, model: cell.publicModelId, stream: false } as const;
  const fixture = await runtimeBinding(
    gatewayCell,
    3,
    cell.behaviorContractIds,
    cell.parameterValues,
  );
  const qa = await mkdtemp(
    join(tmpdir(), "tokedex-post-sdk-rich-docker-"),
  );
  const state = join(qa, "state");
  // Per cell, not suite-wide: concurrent cells each publish a relay sidecar
  // under the fixed `post-sdk-relay` alias and would otherwise collide.
  const network = `tokedex-post-sdk-rich-internal-${postSdkResourceIdV2()}`;
  let gateway: ReturnType<typeof createBuiltDockerGatewayExecutionV2> | undefined;
  return await runDockerCellWithDiagnosticsV2({
    failure: error => dockerCellFailureV2(error, gateway),
    run: async () => {
      await chmod(qa, 0o755);
      await mkdir(state);
      await prepareDockerStateV2({ tag: resources.tag, state, dockerCommand: docker });
      await docker(["network", "create", "--internal", network]);
      const session = createPublicRichSessionV2(cell, keyedPublicToolCustodyV2(fixture.compiled, cell.groupId));
      gateway = createBuiltDockerGatewayExecutionV2(
        {
          cell: gatewayCell,
          tag: resources.tag,
          network,
          qa,
          state,
          masterKey: MASTER_KEY, failureDiagnostics: { secrets: SYNTHETIC_GATEWAY_SECRETS },
          onCleanupFailure: () => { resources.usable = false; },
        },
        session,
      );
      const controller = createDockerCellControllerV2(fixture, {
        compiled: fixture.compiled,
        caseBinding: fixture.caseBinding,
        binding: fixture.portBinding,
        nativeStream: false,
        relay: { bindHost: "0.0.0.0", advertisedHost: "post-sdk-relay" },
        gateway,
        rawFetch: (input, init) =>
          session.nativeResponse(
            input instanceof Request ? input : new Request(input, init),
          ),
      });
      await runDockerCellTurnsV2(controller, fixture, [1, 2, 3]);
      session.assertComplete();
      const evidence = createFinalEvidenceV2(controller);
      assertDockerCallEvidenceV2(evidence, 3);
    },
    cleanup: async () => {
      const cleanupErrors: unknown[] = [];
      const cleanup = async (operation: () => Promise<unknown>) => {
        try {
          await operation();
        } catch (error) {
          cleanupErrors.push(error);
        }
      };
      const retainedGateway = gateway;
      if (retainedGateway !== undefined) await cleanup(() => retainedGateway.close());
      await cleanup(() => docker(["network", "rm", network]));
      await cleanup(() => reclaimDockerStateV2({
        tag: resources.tag,
        state,
        dockerCommand: docker,
      }));
      await cleanup(() => rm(qa, { recursive: true, force: true }));
      if (cleanupErrors.length > 0) {
        resources.usable = false;
        throw cleanupErrors[0];
      }
    },
  });
}

export async function withActualDockerRelayReadinessV2(
  lifecycle: Pick<Parameters<typeof createBuiltDockerGatewayExecutionV2>[0], "sidecar" | "gateway">,
  exercise: (input: Readonly<{
    controller: ReturnType<typeof createRunControllerV2>;
    caseId: string;
    nativeCalls: () => number;
  }>) => Promise<void>,
): Promise<void> {
  const resources = dockerMatrixResources;
  if (resources === undefined) throw new Error("Docker matrix suite resources are unavailable");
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
      await prepareDockerStateV2({ tag: resources.tag, state, dockerCommand: docker });
      await docker(["network", "create", "--internal", network]);
      gateway = createBuiltDockerGatewayExecutionV2({
        cell,
        tag: resources.tag,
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
      await cleanup(() => reclaimDockerStateV2({ tag: resources.tag, state, dockerCommand: docker }));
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

/** The suite image every matrix part builds before its cells and removes after them. */
function registerDockerSuiteImageV2(): void {
  beforeAll(buildDockerSuiteImageV2);
  afterAll(removeDockerSuiteImageV2);
}

/**
 * Registers, in the calling part file, its share of the native Google baseline
 * and public text-stream matrices; the file's name picks the share
 * (gateway-artifact-parts.ts).
 */
export function registerDockerTextMatrixPartV2(partFileUrl: string): void {
  registerDockerSuiteImageV2();
  const { nativeGoogleBaseline, publicTextStream } = dockerTextMatrixPartV2(gatewayArtifactPartOf(partFileUrl));
  for (const [suite, cells] of [["native Google baseline matrix", nativeGoogleBaseline], ["public text-stream matrix", publicTextStream]] as const) {
    if (cells.length === 0) continue;
    describe(suite, () => {
      for (const cell of cells) {
        artifactCellTest(
          `built Docker gateway executes ${cell.id} through its one sealed final SDK fetch`,
          async () => {
            if (dockerMatrixResources === undefined) throw new Error("Docker matrix suite resources are unavailable");
            return runDockerGatewayCell(cell, dockerMatrixResources);
          },
        );
      }
    });
  }
}

/** Registers, in the calling part file, its share of the public rich matrix. */
export function registerDockerRichMatrixPartV2(partFileUrl: string): void {
  registerDockerSuiteImageV2();
  describe("public rich matrix", () => {
    for (const cell of gatewayArtifactPartEntries(PUBLIC_RICH_REPRESENTATIVES_V2, gatewayArtifactPartOf(partFileUrl), (entry) => entry.id)) {
      artifactCellTest(
        `built Docker gateway verifies ${cell.id} across three public turns`,
        () => verifyDockerRichCellV2(cell),
      );
    }
  });
}
