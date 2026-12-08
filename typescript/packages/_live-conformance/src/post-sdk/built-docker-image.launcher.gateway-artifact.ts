// The built Docker image through the extracted launcher: its one-call sealed
// final fetch and its two-call custom grammar. Each case starts its own
// gateway. The other built Docker image cases are in the sibling
// built-docker-image.*.gateway-artifact.ts files.
import { createCustomToolGatewayFixture, CUSTOM_TOOL_BEHAVIORS } from './custom-tool-gateway-fixture.js';
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, test } from "vitest";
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
} from "./built-docker-image-artifact.js";
import { POST_SDK_OFFLINE_GATEWAY_CELLS_V2 } from "./cohort-v2.js";
import { nativeResponseForGatewayCellV2, assertGatewayCellNativeOutputCapV2 } from "./gateway-cell-fixtures-v2.js";
import {
  postSdkResourceIdV2,
  createBuiltDockerGatewayExecutionV2,
  runDockerCellWithDiagnosticsV2,
} from "./built-docker-gateway-v2.js";
import { createFinalEvidenceV2 } from "./run-controller-v2.js";

beforeAll(buildDockerSuiteImageV2);
afterAll(removeDockerSuiteImageV2);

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


test('built Docker gateway preserves same-native custom grammar, choice, SSE and echoed replay', async ({ signal }) => {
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
      await runDockerCellTurnsV2(controller, fixture, [1, 2], signal);
      custom.assertComplete();
      const evidence = createFinalEvidenceV2(controller);
      assertDockerCallEvidenceV2(evidence, 2);
    },
    cleanup: async () => {
      await cleanupDockerCellStateV2({ gateway, tag, network, qa });
    },
  });
});
