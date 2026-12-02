// The built Docker image's multi-turn transcripts: tool roundtrips and
// canonical Responses history. The namespaced custom grammars are in
// built-docker-image.custom-grammar.gateway-artifact.ts; the other built Docker
// image cases are in the sibling built-docker-image.*.gateway-artifact.ts files.
import assert from "node:assert/strict";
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
import type { PostSdkOfflineGatewayCellV2 } from "./cohort-v2.js";
import {
  CHAT_TO_ANTHROPIC_TOOL_CELL_V2,
  CHAT_TO_GOOGLE_TOOL_CELL_V2,
  MESSAGES_TO_GOOGLE_TOOL_CELL_V2,
  RESPONSES_TO_ANTHROPIC_TOOL_CELL_V2,
  RESPONSES_TO_GOOGLE_TOOL_CELL_V2,
  assertResponsesGoogleToolNativeHistoryV2,
  responsesToGoogleToolRequestV2,
  responsesToGoogleToolNativeResponseV2,
  assertChatToolNativeHistoryV2,
  assertChatToolPublicTurnV2,
  assertCrossGoogleToolNativeHistoryV2,
  assertResponsesToolNativeHistoryV2,
  chatToAnthropicToolFirstRequestV2,
  chatToAnthropicToolNativeResponseV2,
  chatToAnthropicToolSecondRequestV2,
  crossGoogleToolFirstRequestV2,
  crossGoogleToolNativeResponseV2,
  crossGoogleToolSecondRequestV2,
  responsesToAnthropicToolNativeResponseV2,
  responsesToAnthropicToolRequestV2,
} from "./gateway-cell-fixtures-v2.js";
import {
  postSdkResourceIdV2,
  createBuiltDockerGatewayExecutionV2,
  runDockerCellWithDiagnosticsV2,
} from "./built-docker-gateway-v2.js";
import { createFinalEvidenceV2 } from "./run-controller-v2.js";

beforeAll(buildDockerSuiteImageV2);
afterAll(removeDockerSuiteImageV2);

for (const cell of [CHAT_TO_GOOGLE_TOOL_CELL_V2, MESSAGES_TO_GOOGLE_TOOL_CELL_V2]) {
  test(
    `built Docker gateway preserves a derived signed Google tool-result roundtrip from ${cell.clientDialectId}`,
    async () => {
      const gatewayCell = cell as unknown as PostSdkOfflineGatewayCellV2;
      const fixture = await runtimeBinding(gatewayCell, 2, [
        "behavior.chat.history.v1",
        "behavior.google.generate-content.function-roundtrip.v1",
        "behavior.google.generate-content.opaque-signed-tool-continuation.v1",
      ], [{
        behaviorContractId: "behavior.google.generate-content.opaque-signed-tool-continuation.v1",
        parameterId: "continuation.signed-state-kind",
        value: "thought-signature",
      }]);
      const tag = `tokedex-post-sdk-google-tool-docker:${postSdkResourceIdV2()}`;
      const network = `tokedex-post-sdk-google-tool-internal-${postSdkResourceIdV2()}`;
      const qa = await mkdtemp(join(tmpdir(), "tokedex-post-sdk-google-tool-docker-"));
      let gateway: ReturnType<typeof createBuiltDockerGatewayExecutionV2> | undefined;
      return await runDockerCellWithDiagnosticsV2({
        failure: error => dockerCellFailureV2(error, gateway),
        run: async () => {
          const state = await prepareDockerCellStateV2({ tag, network, qa });
          let nativeCalls = 0;
          let publicCalls = 0;
          gateway = createBuiltDockerGatewayExecutionV2({ cell: gatewayCell, tag, network, qa, state, masterKey: MASTER_KEY, failureDiagnostics: { secrets: SYNTHETIC_GATEWAY_SECRETS } }, {
            nextRequest: (previous, publicKey) => previous === undefined ? crossGoogleToolFirstRequestV2(cell, publicKey) : crossGoogleToolSecondRequestV2(cell, previous, publicKey),
            assertResponse: wire => {
              publicCalls += 1;
              if (publicCalls === 1) {
                const response = JSON.parse(wire) as { choices?: readonly unknown[]; content?: readonly unknown[] };
                assert.ok(cell.clientDialectId === "openai.chat-completions" ? response.choices?.length === 1 : response.content?.length === 1);
                return "continue";
              }
              assert.match(wire, /Paris is 22C\./u);
              return "passed";
            },
          });
          const controller = createDockerCellControllerV2(fixture, {
            compiled: fixture.compiled, caseBinding: fixture.caseBinding, binding: fixture.portBinding,
            nativeStream: false, relay: { bindHost: "0.0.0.0", advertisedHost: "post-sdk-relay" }, gateway,
            rawFetch: async (input, init) => {
              nativeCalls += 1;
              const request = input instanceof Request ? input : new Request(input, init);
              if (nativeCalls === 2) assertCrossGoogleToolNativeHistoryV2(await request.clone().json() as { contents?: readonly unknown[] });
              return crossGoogleToolNativeResponseV2(cell, nativeCalls);
            },
          });
          await runDockerCellTurnsV2(controller, fixture, [1, 2]);
          const evidence = createFinalEvidenceV2(controller);
          assert.equal(nativeCalls, 2);
          assert.equal(publicCalls, 2);
          assertDockerCallEvidenceV2(evidence, 2);
        },
        cleanup: async () => {
          await cleanupDockerCellStateV2({ gateway, tag, network, qa });
        },
      });
    },
  );
}

test(
  "built Docker gateway preserves a derived Chat tool-result roundtrip to Anthropic",
  async () => {
    const cell = CHAT_TO_ANTHROPIC_TOOL_CELL_V2 as unknown as PostSdkOfflineGatewayCellV2;
    const fixture = await runtimeBinding(cell, 2);
    const tag = `tokedex-post-sdk-tool-docker:${postSdkResourceIdV2()}`;
    const network = `tokedex-post-sdk-tool-internal-${postSdkResourceIdV2()}`;
    const qa = await mkdtemp(join(tmpdir(), "tokedex-post-sdk-tool-docker-"));
    let gateway: ReturnType<typeof createBuiltDockerGatewayExecutionV2> | undefined;
    return await runDockerCellWithDiagnosticsV2({
      failure: error => dockerCellFailureV2(error, gateway),
      run: async () => {
        const state = await prepareDockerCellStateV2({ tag, network, qa });
        let nativeCalls = 0;
        let publicCalls = 0;
        gateway = createBuiltDockerGatewayExecutionV2({ cell, tag, network, qa, state, masterKey: MASTER_KEY, failureDiagnostics: { secrets: SYNTHETIC_GATEWAY_SECRETS } }, {
          nextRequest: (previous, publicKey) => previous === undefined ? chatToAnthropicToolFirstRequestV2(publicKey) : chatToAnthropicToolSecondRequestV2(previous, publicKey),
          assertResponse: wire => assertChatToolPublicTurnV2(wire, ++publicCalls),
        });
        const controller = createDockerCellControllerV2(fixture, {
          compiled: fixture.compiled, caseBinding: fixture.caseBinding, binding: fixture.portBinding,
          nativeStream: false, relay: { bindHost: "0.0.0.0", advertisedHost: "post-sdk-relay" }, gateway,
          rawFetch: async (input, init) => {
            const request = input instanceof Request ? input : new Request(input, init);
            if (++nativeCalls === 2) assertChatToolNativeHistoryV2(await request.clone().json() as { messages?: readonly unknown[] });
            return chatToAnthropicToolNativeResponseV2(nativeCalls);
          },
        });
        await runDockerCellTurnsV2(controller, fixture, [1, 2]);
        const evidence = createFinalEvidenceV2(controller);
        assert.equal(nativeCalls, 2);
        assert.equal(publicCalls, 2);
        assertDockerCallEvidenceV2(evidence, 2);
      },
      cleanup: async () => {
        await cleanupDockerCellStateV2({ gateway, tag, network, qa });
      },
    });
  },
);

for (const target of ['Sonnet', 'Google'] as const) {
test(
  `built Docker gateway persists canonical Responses-to-${target} history across three turns`,
  async () => {
    const cell =
      (target === 'Sonnet' ? RESPONSES_TO_ANTHROPIC_TOOL_CELL_V2 : RESPONSES_TO_GOOGLE_TOOL_CELL_V2) as unknown as PostSdkOfflineGatewayCellV2;
    const fixture = await runtimeBinding(cell, 3, target === 'Sonnet' ? undefined : ['behavior.chat.history.v1', 'behavior.google.generate-content.streaming.v1', 'behavior.google.generate-content.function-roundtrip.v1', 'behavior.google.generate-content.opaque-signed-tool-continuation.v1'], target === 'Sonnet' ? undefined : [{ behaviorContractId: 'behavior.google.generate-content.opaque-signed-tool-continuation.v1', parameterId: 'continuation.signed-state-kind', value: 'thought-signature' }]);
    const tag = `tokedex-post-sdk-responses-tool-docker:${postSdkResourceIdV2()}`;
    const network = `tokedex-post-sdk-responses-tool-internal-${postSdkResourceIdV2()}`;
    const qa = await mkdtemp(
      join(tmpdir(), "tokedex-post-sdk-responses-tool-docker-"),
    );
    let gateway: ReturnType<typeof createBuiltDockerGatewayExecutionV2> | undefined;
    return await runDockerCellWithDiagnosticsV2({
      failure: error => dockerCellFailureV2(error, gateway),
      run: async () => {
        const state = await prepareDockerCellStateV2({ tag, network, qa });
        let nativeCalls = 0;
        let publicCalls = 0;
        gateway = createBuiltDockerGatewayExecutionV2(
          { cell, tag, network, qa, state, masterKey: MASTER_KEY, failureDiagnostics: { secrets: SYNTHETIC_GATEWAY_SECRETS } },
          {
            nextRequest: target === 'Sonnet' ? responsesToAnthropicToolRequestV2 : responsesToGoogleToolRequestV2,
            assertResponse: (wire) => {
              if (target === 'Sonnet') assert.ok(JSON.parse(wire).id);
              else assert.match(wire, /event: response\.completed/u);
              publicCalls += 1;
              return publicCalls === 3 ? "passed" : "continue";
            },
          },
        );
        const controller = createDockerCellControllerV2(fixture, {
          compiled: fixture.compiled,
          caseBinding: fixture.caseBinding,
          binding: fixture.portBinding,
          nativeStream: cell.stream,
          relay: { bindHost: "0.0.0.0", advertisedHost: "post-sdk-relay" },
          gateway,
          rawFetch: async (input, init) => {
            const request = input instanceof Request ? input : new Request(input, init);
            nativeCalls += 1;
            if (nativeCalls > 1)
              (target === 'Sonnet' ? assertResponsesToolNativeHistoryV2 : assertResponsesGoogleToolNativeHistoryV2)(
                (await request.clone().json()) as { messages?: readonly unknown[] },
                nativeCalls,
              );
            return (target === 'Sonnet' ? responsesToAnthropicToolNativeResponseV2 : responsesToGoogleToolNativeResponseV2)(nativeCalls);
          },
        });
        await runDockerCellTurnsV2(controller, fixture, [1, 2, 3]);
        const evidence = createFinalEvidenceV2(controller);
        assert.equal(nativeCalls, 3);
        assert.equal(publicCalls, 3);
        assertDockerCallEvidenceV2(evidence, 3);
      },
      cleanup: async () => {
        await cleanupDockerCellStateV2({ gateway, tag, network, qa });
      },
    });
  },
);

}
