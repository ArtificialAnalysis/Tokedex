// The built Node CLI's sealed relay matrix: one built CLI serves every
// representative buffered and streamed cell, one request each. The other built
// Node CLI cases are in the sibling built-node-cli.*.gateway-artifact.ts files.
import assert from 'node:assert/strict';
import { afterAll, beforeAll, describe, test } from 'vitest';
import {
  NATIVE_GOOGLE_BASELINE_CELLS_V2,
  PUBLIC_TEXT_STREAM_REPRESENTATIVES_V2,
  nativeFixtureCell,
  nativeResponseForCell,
  publicFixtureCell,
  runtimeBinding,
  startSharedBuiltCli,
  type SharedBuiltCli,
} from './built-node-cli-artifact.js';
import { createExternalGatewayExecutorPortsV2 } from './external-gateway-executor-v2.js';
import {
  nativeResponseForGatewayCellV2,
  publicRequestForGatewayCellV2,
  assertGatewayCellNativeOutputCapV2,
  assertPublicTextStreamNativeRequestV2,
  nativeRequestPredicateForGroupV2,
} from './gateway-cell-fixtures-v2.js';
import { createPrerequisitePortV2 } from './ports-v2.js';
import { assertPublicGatewayResponseV2 } from './public-response-v2.js';
import { createFinalEvidenceV2, createRunControllerV2 } from './run-controller-v2.js';

describe('built Node CLI executes representative buffered and streamed cells through the sealed relay', () => {
  let started: SharedBuiltCli | undefined;
  const shared = (): SharedBuiltCli => {
    if (started === undefined) throw new Error('the shared built CLI did not start');
    return started;
  };
  beforeAll(async () => {
    assert.equal(NATIVE_GOOGLE_BASELINE_CELLS_V2.length, 2, 'only the reviewed native Google baseline remains outside public inventory');
    started = await startSharedBuiltCli('tokedex-post-sdk-cli-matrix-');
  });
  afterAll(async () => {
    await started?.close();
  });
  for (const cell of NATIVE_GOOGLE_BASELINE_CELLS_V2) test(cell.id, async () => {
    const fixture = await runtimeBinding({ groupId: cell.groupId, stream: cell.stream });
    const ports = createExternalGatewayExecutorPortsV2({
      compiled: fixture.compiled, caseBinding: fixture.caseBinding, binding: fixture.portBinding, nativeStream: cell.stream,
      rawFetch: async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const sealed = nativeRequestPredicateForGroupV2(fixture.compiled, cell.groupId, cell.stream);
        assert.equal(request.url, sealed.url);
        await assertGatewayCellNativeOutputCapV2(cell, request);
        assert.equal(request.headers.get(sealed.authorizationHeader), null, 'gateway credential must not reach the parent transport');
        return nativeResponseForCell(cell);
      },
      gateway: shared().gateway({ id: cell.id, request: (publicKey) => publicRequestForGatewayCellV2(cell, publicKey), assertPublicWire: (publicWire) => {
        assertPublicGatewayResponseV2(cell, publicWire, 'offline');
        if (cell.stream) {
          assert.match(publicWire, /offline/u, 'public stream omitted its native text delta');
          const clientDialectId = 'clientDialectId' in cell ? cell.clientDialectId : cell.providerDialectId;
          assert.match(publicWire, clientDialectId === 'openai.chat-completions' ? /\[DONE\]/u : clientDialectId === 'openai.responses' ? /response\.completed/u : clientDialectId === 'anthropic.messages' ? /message_stop/u : /STOP/u, 'public stream omitted its terminal completion');
        }
      } }),
    });
    const prerequisite = createPrerequisitePortV2({ binding: fixture.portBinding, acquire: () => true });
    const controller = createRunControllerV2({ binding: fixture.binding, prerequisites: [prerequisite], transport: [ports.transport], executors: [ports.executor] });
    await controller.run({ caseId: fixture.caseBinding.authority.scenario.caseId, callNumber: 1, validateRequest: () => undefined, signal: new AbortController().signal });
    controller.finalize();
    const evidence = createFinalEvidenceV2(controller);
    assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [1, 1, 1]);
  });
  for (const cell of PUBLIC_TEXT_STREAM_REPRESENTATIVES_V2) test(cell.id, async () => {
    const fixture = await runtimeBinding({ groupId: cell.groupId, stream: cell.stream });
    const ports = createExternalGatewayExecutorPortsV2({
      compiled: fixture.compiled, caseBinding: fixture.caseBinding, binding: fixture.portBinding, nativeStream: cell.stream,
      rawFetch: async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        assert.equal(request.headers.get(cell.nativeAuthorizationHeader), null, 'gateway credential must not reach the parent transport');
        await assertPublicTextStreamNativeRequestV2(cell, request);
        await assertGatewayCellNativeOutputCapV2(nativeFixtureCell(cell), request);
        return nativeResponseForGatewayCellV2(nativeFixtureCell(cell));
      },
      gateway: shared().gateway({
        id: cell.id, request: (publicKey) => publicRequestForGatewayCellV2(publicFixtureCell(cell), publicKey),
        assertPublicWire: (publicWire) => assertPublicGatewayResponseV2(cell, publicWire, 'offline'),
      }),
    });
    const prerequisite = createPrerequisitePortV2({ binding: fixture.portBinding, acquire: () => true });
    const controller = createRunControllerV2({ binding: fixture.binding, prerequisites: [prerequisite], transport: [ports.transport], executors: [ports.executor] });
    await controller.run({ caseId: fixture.caseBinding.authority.scenario.caseId, callNumber: 1, validateRequest: () => undefined, signal: new AbortController().signal });
    controller.finalize();
    const evidence = createFinalEvidenceV2(controller);
    assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [1, 1, 1]);
  });
});
