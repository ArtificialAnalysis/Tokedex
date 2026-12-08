// The built Docker image's namespaced custom grammars: choice, SSE and echoed
// replay across three turns, plain, with explicit cache and all_turns
// reasoning, and with Sol Codex defaults. The other built Docker image cases
// are in the sibling built-docker-image.*.gateway-artifact.ts files.
import { NATIVE_RESPONSES_DEFAULT_GATEWAY_CELL, NATIVE_RESPONSES_DEFAULT_BEHAVIORS, NATIVE_RESPONSES_DEFAULT_PARAMETERS, createNamespacedCustomToolGatewayFixture, EXPLICIT_CACHE_BEHAVIOR, EXPLICIT_CACHE_PARAMETERS, ALL_TURNS_REASONING_BEHAVIOR, ALL_TURNS_REASONING_PARAMETERS, NAMESPACED_CUSTOM_TOOL_BEHAVIORS } from './namespaced-custom-tool-gateway-fixture.js';
import { test } from "vitest";
import {
  assertDockerCallEvidenceV2,
  createDockerCellControllerV2,
  registerSharedDockerGatewayV2,
  runDockerCellTurnsV2,
  runtimeBinding,
} from "./built-docker-image-artifact.js";
import { POST_SDK_OFFLINE_GATEWAY_CELLS_V2 } from "./cohort-v2.js";
import { createFinalEvidenceV2 } from "./run-controller-v2.js";

const withSharedGateway = registerSharedDockerGatewayV2();

for (const mode of ['plain', 'cache', 'default'] as const) test(`built Docker gateway preserves same-native namespaced custom grammar, choice, SSE and echoed replay${mode === 'cache' ? ' with explicit cache and all_turns reasoning' : mode === 'default' ? ' with Sol Codex defaults' : ''}`, async ({ signal }) => {
  const explicitCache = mode === 'cache';
  const cell = mode === 'default' ? NATIVE_RESPONSES_DEFAULT_GATEWAY_CELL : POST_SDK_OFFLINE_GATEWAY_CELLS_V2.find(entry => entry.id === 'openai-responses-streamed')!;
  const fixture = await runtimeBinding(cell, 3, mode === 'default' ? NATIVE_RESPONSES_DEFAULT_BEHAVIORS : explicitCache ? [...NAMESPACED_CUSTOM_TOOL_BEHAVIORS, EXPLICIT_CACHE_BEHAVIOR, 'behavior.openai.responses.reasoning.v1', ALL_TURNS_REASONING_BEHAVIOR] : NAMESPACED_CUSTOM_TOOL_BEHAVIORS, mode === 'default' ? NATIVE_RESPONSES_DEFAULT_PARAMETERS : explicitCache ? [...EXPLICIT_CACHE_PARAMETERS, ...ALL_TURNS_REASONING_PARAMETERS] : undefined);
  await withSharedGateway(async (shared) => {
    const custom = createNamespacedCustomToolGatewayFixture(cell, explicitCache, mode === 'default');
    const gateway = await shared.session(custom.session);
    const controller = createDockerCellControllerV2(fixture, {
      compiled: fixture.compiled, caseBinding: fixture.caseBinding, binding: fixture.portBinding,
      nativeStream: true, relay: { bindHost: '0.0.0.0', advertisedHost: 'post-sdk-relay' }, gateway, rawFetch: custom.rawFetch,
    });
    await runDockerCellTurnsV2(controller, fixture, [1, 2, 3], signal);
    custom.assertComplete();
    const evidence = createFinalEvidenceV2(controller);
    assertDockerCallEvidenceV2(evidence, 3);
  });
});
