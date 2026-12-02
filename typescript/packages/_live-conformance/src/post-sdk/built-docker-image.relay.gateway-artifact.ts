// The built Docker image's relay readiness, call binding ownership and the
// extracted launcher's one- and two-call cases. The runner and gateway
// readiness cases are in built-docker-image.readiness.gateway-artifact.ts; the
// other built Docker image cases are in the sibling
// built-docker-image.*.gateway-artifact.ts files.
import { createCustomToolGatewayFixture, CUSTOM_TOOL_BEHAVIORS } from './custom-tool-gateway-fixture.js';
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, test } from "vitest";
import { bundleInContainerModuleV2, inContainerModuleV2, runInContainerModuleV2 } from "./in-container-module-v2.js";
import {
  MASTER_KEY,
  SYNTHETIC_GATEWAY_SECRETS,
  assertDockerCallEvidenceV2,
  buildDockerSuiteImageV2,
  cleanupDockerCellStateV2,
  createDockerCellControllerV2,
  dockerCellFailureV2,
  prepareDockerCellStateV2,
  removeDockerSuiteImageV2,
  runDockerCellTurnsV2,
  runtimeBinding,
  tagDockerSuiteImageV2,
  withActualDockerRelayReadinessV2,
} from "./built-docker-image-artifact.js";
import { POST_SDK_OFFLINE_GATEWAY_CELLS_V2 } from "./cohort-v2.js";
import { nativeResponseForGatewayCellV2, assertGatewayCellNativeOutputCapV2 } from "./gateway-cell-fixtures-v2.js";
import {
  postSdkResourceIdV2,
  createBuiltDockerGatewayExecutionV2,
  runDockerCellWithDiagnosticsV2,
  runDockerCommandV2,
  sealDockerCallBindingV2,
} from "./built-docker-gateway-v2.js";
import { createFinalEvidenceV2 } from "./run-controller-v2.js";

beforeAll(buildDockerSuiteImageV2);
afterAll(removeDockerSuiteImageV2);

test("built Docker relay waits for a delayed listener before its one native dispatch", async () => {
  await withActualDockerRelayReadinessV2({ sidecar: { listenDelayMs: 3_000 } }, async ({ controller, caseId, nativeCalls }) => {
    assert.equal(await controller.run({ caseId, callNumber: 1, validateRequest: () => undefined, signal: new AbortController().signal }), "passed");
    controller.finalize();
    const evidence = createFinalEvidenceV2(controller);
    assert.deepEqual([nativeCalls(), evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [1, 1, 1, 1]);
  });
});

test("built Docker relay never dispatches when its sidecar cannot listen", async () => {
  await withActualDockerRelayReadinessV2({ sidecar: { neverListen: true, readinessDeadlineMs: 100 } }, async ({ controller, caseId, nativeCalls }) => {
    await assert.rejects(controller.run({ caseId, callNumber: 1, validateRequest: () => undefined, signal: new AbortController().signal }), /executor-rejected-before-transport/u);
    controller.finalize();
    const evidence = createFinalEvidenceV2(controller);
    assert.deepEqual([nativeCalls(), evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [0, 1, 0, 0]);
  });
});

test("built Docker relay aborts readiness before any native dispatch", async () => {
  const abort = new AbortController();
  let abortTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await withActualDockerRelayReadinessV2(
      {
        sidecar: {
          neverListen: true,
          onReadinessWait: () => {
            abortTimer = setTimeout(() => abort.abort(), 100);
          },
        },
      },
      async ({ controller, caseId, nativeCalls }) => {
        await assert.rejects(
          controller.run({ caseId, callNumber: 1, validateRequest: () => undefined, signal: abort.signal }),
          /cancelled/u,
        );
        controller.finalize();
        const evidence = createFinalEvidenceV2(controller);
        assert.deepEqual([nativeCalls(), evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [0, 1, 0, 0]);
      },
    );
  } finally {
    if (abortTimer !== undefined) clearTimeout(abortTimer);
  }
});

test(
  "Docker call bindings survive two Linux-style host-writer to node-reader rotations",
  async () => {
    const tag = `tokedex-post-sdk-binding-ownership:${postSdkResourceIdV2()}`;
    const reader = `tokedex-post-sdk-binding-reader-${postSdkResourceIdV2()}`;
    const qa = await mkdtemp(join(tmpdir(), "tokedex-post-sdk-binding-"));
    const publish = async (value: string) => {
      await runDockerCommandV2([
        "run", "--rm", "-i", "--name", `tokedex-post-sdk-binding-writer-${postSdkResourceIdV2()}`, "--user", "1001:1001", "--mount", `type=bind,src=${qa},dst=/qa`,
        "--entrypoint", "node", tag, "--input-type=module", "-",
      ], await bundleInContainerModuleV2(inContainerModuleV2("state-file"), { operation: "publish", path: "/qa/active-call.json", contents: value }));
    };
    return await runDockerCellWithDiagnosticsV2({
      failure: error => dockerCellFailureV2(error, undefined, { "binding reader": reader }),
      run: async () => {
        await tagDockerSuiteImageV2(tag);
        await chmod(qa, 0o777);
        await runDockerCommandV2([
          "run", "--detach", "--no-healthcheck", "--name", reader, "--user", "1000:1000", "--mount", `type=bind,src=${qa},dst=/qa`,
          "--entrypoint", "tail", tag, "-f", "/dev/null",
        ]);
        for (const value of ["first", "second"]) {
          await publish(value);
          await sealDockerCallBindingV2(reader);
          const read = await runInContainerModuleV2({ container: reader, user: "1000:1000", module: inContainerModuleV2("state-file"), input: { operation: "read", path: "/qa/active-call.json" }, dockerCommand: runDockerCommandV2 });
          assert.equal(read, value);
          assert.equal((await runDockerCommandV2(["exec", "--user", "0:0", reader, "stat", "-c", "%u:%g:%a", "/qa/active-call.json"])).trim(), "1000:1000:600");
        }
      },
      cleanup: async () => {
        await runDockerCommandV2(["rm", "--force", reader]).catch(() => undefined);
        await runDockerCommandV2(["image", "rm", "--force", tag]).catch(() => undefined);
        await rm(qa, { recursive: true, force: true });
      },
    });
  },
);

test(
  "extracted Docker gateway launcher drives a sealed offline final fetch",
  async () => {
    const cell = POST_SDK_OFFLINE_GATEWAY_CELLS_V2[0]!;
    const fixture = await runtimeBinding(cell);
    const tag = `tokedex-post-sdk-extracted-docker:${postSdkResourceIdV2()}`;
    const network = `tokedex-post-sdk-extracted-internal-${postSdkResourceIdV2()}`;
    const qa = await mkdtemp(join(tmpdir(), "tokedex-post-sdk-extracted-docker-"));
    let gateway: ReturnType<typeof createBuiltDockerGatewayExecutionV2> | undefined;
    return await runDockerCellWithDiagnosticsV2({
      failure: error => dockerCellFailureV2(error, gateway),
      run: async () => {
        const state = await prepareDockerCellStateV2({ tag, network, qa });
        gateway = createBuiltDockerGatewayExecutionV2({ cell, tag, network, qa, state, masterKey: MASTER_KEY, failureDiagnostics: { secrets: SYNTHETIC_GATEWAY_SECRETS } });
        const controller = createDockerCellControllerV2(fixture, {
          compiled: fixture.compiled,
          caseBinding: fixture.caseBinding,
          binding: fixture.portBinding,
          nativeStream: cell.stream,
          relay: { bindHost: "0.0.0.0", advertisedHost: "post-sdk-relay" },
          gateway,
          rawFetch: async (input, init) => { await assertGatewayCellNativeOutputCapV2(cell, input instanceof Request ? input : new Request(input, init)); return nativeResponseForGatewayCellV2(cell); },
        });
        await controller.run({ caseId: fixture.caseBinding.authority.scenario.caseId, callNumber: 1, validateRequest: () => undefined, signal: new AbortController().signal });
        controller.finalize();
        const evidence = createFinalEvidenceV2(controller);
        assertDockerCallEvidenceV2(evidence, 1);
      },
      cleanup: async () => {
        await cleanupDockerCellStateV2({ gateway, tag, network, qa });
      },
    });
  },
);


test('built Docker gateway preserves same-native custom grammar, choice, SSE and echoed replay', async () => {
  const cell = POST_SDK_OFFLINE_GATEWAY_CELLS_V2.find(entry => entry.id === 'openai-responses-streamed')!;
  const fixture = await runtimeBinding(cell, 2, CUSTOM_TOOL_BEHAVIORS);
  const tag = `tokedex-post-sdk-custom-docker:${postSdkResourceIdV2()}`;
  const network = `tokedex-post-sdk-custom-internal-${postSdkResourceIdV2()}`;
  const qa = await mkdtemp(join(tmpdir(), 'tokedex-post-sdk-custom-docker-'));
  let gateway: ReturnType<typeof createBuiltDockerGatewayExecutionV2> | undefined;
  return await runDockerCellWithDiagnosticsV2({
    failure: error => dockerCellFailureV2(error, gateway),
    run: async () => {
      const state = await prepareDockerCellStateV2({ tag, network, qa });
      const custom = createCustomToolGatewayFixture(cell);
      gateway = createBuiltDockerGatewayExecutionV2({ cell, tag, network, qa, state, masterKey: MASTER_KEY, failureDiagnostics: { secrets: SYNTHETIC_GATEWAY_SECRETS } }, custom.session);
      const controller = createDockerCellControllerV2(fixture, {
        compiled: fixture.compiled, caseBinding: fixture.caseBinding, binding: fixture.portBinding,
        nativeStream: true, relay: { bindHost: '0.0.0.0', advertisedHost: 'post-sdk-relay' }, gateway, rawFetch: custom.rawFetch,
      });
      await runDockerCellTurnsV2(controller, fixture, [1, 2]);
      custom.assertComplete();
      const evidence = createFinalEvidenceV2(controller);
      assertDockerCallEvidenceV2(evidence, 2);
    },
    cleanup: async () => {
      await cleanupDockerCellStateV2({ gateway, tag, network, qa });
    },
  });
});
