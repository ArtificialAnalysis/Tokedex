import { fixtureValue } from "./fixture-values.ts";
import assert from "node:assert/strict";
import { test } from "vitest";
import { assertLiveResponse, curlHeaderLines } from "../clients/curl.ts";
import { admittedFidelityPolicy } from "../targets/slug-bindings.ts";
import type { CompiledRoute } from "../targets/compiled-route.ts";

test("curl headers and live-response relaxations stay target-scoped", () => {
  assert.deepEqual(curlHeaderLines({ authorization: "Bearer safe-token" }), [
    'header = "authorization: Bearer safe-token"',
  ]);
  assert.throws(
    () => curlHeaderLines({ authorization: "Bearer safe\r\ninjected" }),
    /unsafe/u,
  );
  const cell = { fidelity: "strict" };
  const response = {
    headers: {
      "x-tokedex-deployment": "fixture",
      "x-tokedex-fidelity-policy": "strict",
      "x-tokedex-local-provider": "stub",
      "x-tokedex-model": "fixture-model",
      "x-tokedex-provider": "fixture-provider",
    },
    payload: {},
    responseText: "{}",
    status: 200,
  };
  assert.throws(() => assertLiveResponse(response, cell), /stub provider/u);
  assert.equal(
    fixtureValue(
      assertLiveResponse(response, cell, { allowLocalProvider: true }),
    ).local_provider,
    "stub",
  );
  // Any disclosed local provider (stub, proxy, future modes) is invalid
  // evidence unless the target is a verified local router.
  const proxyResponse = {
    ...response,
    headers: { ...response.headers, "x-tokedex-local-provider": "proxy" },
  };
  assert.throws(
    () => assertLiveResponse(proxyResponse, cell),
    /proxy provider/u,
  );
  assert.equal(
    fixtureValue(
      assertLiveResponse(proxyResponse, cell, { allowLocalProvider: true }),
    ).local_provider,
    "proxy",
  );
  assert.equal(
    assertLiveResponse({ ...response, headers: {} }, cell, {
      routerTarget: false,
    }),
    undefined,
  );
});

test("a compiled response echoes the fidelity policy its serving Group admits", () => {
  const strictOnly = "fixture-strict-only";
  const bestEffort = "fixture-best-effort";
  const route: CompiledRoute = {
    groupId: "fixture-group",
    strategy: "fixture-strategy",
    attemptCeiling: 2,
    contextWindowTokens: undefined,
    deployments: [strictOnly, bestEffort].map((deploymentId) => ({
      deploymentId,
      enabled: true,
      providerId: "fixture-provider",
      providerDialectId: "openai.responses",
      upstreamModelId: "fixture-model",
      operations: [],
      fidelityRequestModes:
        deploymentId === strictOnly ? ["strict"] : ["strict", "best_effort"],
      capabilities: [],
      degradationIds: [],
      approximatedPaths: [],
    })),
  };
  assert.equal(
    admittedFidelityPolicy(route, strictOnly, "best_effort"),
    "strict",
  );
  assert.equal(
    admittedFidelityPolicy(route, bestEffort, "best_effort"),
    "best_effort",
  );
  assert.equal(admittedFidelityPolicy(route, "elsewhere", "strict"), undefined);

  const served = (deploymentId: string, echoed: string) => ({
    headers: {
      "x-tokedex-deployment": deploymentId,
      "x-tokedex-fidelity-policy": echoed,
      "x-tokedex-model": "fixture-model",
      "x-tokedex-provider": "fixture-provider",
    },
    payload: {},
    responseText: "{}",
    status: 200,
  });
  const cell = { fidelity: "best_effort" };
  const fidelityEcho = (deploymentId: string | undefined) =>
    admittedFidelityPolicy(route, deploymentId, cell.fidelity);
  assert.ok(
    assertLiveResponse(served(strictOnly, "strict"), cell, { fidelityEcho }),
  );
  assert.throws(
    () =>
      assertLiveResponse(served(bestEffort, "strict"), cell, { fidelityEcho }),
    /gateway echoed fidelity strict/u,
  );
  // A deployment the route cannot pick is no evidence for the cell.
  assert.throws(
    () =>
      assertLiveResponse(served("elsewhere", "best_effort"), cell, {
        fidelityEcho,
      }),
    /served by deployment elsewhere, which the route cannot pick/u,
  );
  // Without a compiled route the echo is the requested policy.
  assert.throws(
    () => assertLiveResponse(served(strictOnly, "strict"), cell),
    /gateway echoed fidelity strict/u,
  );
});
