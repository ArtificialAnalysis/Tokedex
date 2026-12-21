import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
import assert from "node:assert/strict";
import { test } from "vitest";
import { servesCalls } from "../../../packages/gateway/src/compiled/served-groups.fixtures.ts";
import {
  POST_SDK_GATEWAY_CELLS_V2,
  POST_SDK_OFFLINE_GATEWAY_EXTENSION_CELLS_V2,
} from "../../../packages/_live-conformance/src/post-sdk/cohort-v2.ts";
import { DEFAULT_TASK_TYPE_GATEWAY_CELLS } from "../../../packages/_live-conformance/src/post-sdk/default-task-type-gateway-fixture.ts";
import {
  OUT_OF_SCOPE_MODEL,
  upstreamAuthCalledModels,
} from "../../../packages/_live-conformance/src/post-sdk/upstream-auth-gateway-fixture.ts";
import { readCatalogue } from "../config/catalogue.ts";
import { CONTINUATION_LOSS_STATE_MODELS } from "../matrix/continuation-loss-cells.ts";
import { DIRECT_GROUP_DELAY_MODELS } from "../matrix/direct-group-cells.ts";
import { DIRECT_RECORD_MODELS } from "../matrix/direct-record-cells.ts";
import { compiledWire } from "../mock/providers.ts";
import { FABLE_RECORD_MODEL } from "../matrix/fable-record-cells.ts";
import {
  FAST_MEMBER_RECORD_MODELS,
  LIVE_MEMBER_MODELS,
  LIVE_RECORD_MODELS,
  XAI_RECORD_MODEL,
  XAI_RECORD_SCOPES,
} from "../mock/scope.ts";
import { guardEndpoint, sealedPrices } from "../mock/spend-guard.ts";
import {
  compiledRoute,
  type CompiledAuthorityDocument,
} from "../targets/compiled-route.ts";
import { COMPILED_CLIENT_MODELS } from "../targets/compiled-client.ts";
import { COMPILED_CLIENT_ROUTES } from "../targets/compiled-client-routes.ts";
import { REDACTION_WHOLE_VALUE_DEPLOYMENT } from "./redaction-scenario.fixtures.ts";

const UPSTREAM_AUTH_CALLED_MODELS = upstreamAuthCalledModels(
  readCatalogue().compiled,
);

// Recordings and live cohorts name the shipped models they were made with. A
// catalogue refresh that stops serving one needs a re-record or a list edit,
// and should say so here rather than deep inside a harness.
const PINNED_MODELS: readonly {
  readonly list: string;
  readonly models: readonly string[];
}[] = [
  { list: "DIRECT_RECORD_MODELS", models: DIRECT_RECORD_MODELS },
  { list: "DIRECT_GROUP_DELAY_MODELS", models: DIRECT_GROUP_DELAY_MODELS },
  { list: "FABLE_RECORD_MODEL", models: [FABLE_RECORD_MODEL] },
  {
    list: "CONTINUATION_LOSS_STATE_MODELS",
    models: CONTINUATION_LOSS_STATE_MODELS,
  },
  { list: "LIVE_RECORD_MODELS", models: Object.values(LIVE_RECORD_MODELS) },
  { list: "LIVE_MEMBER_MODELS", models: Object.values(LIVE_MEMBER_MODELS) },
  {
    list: "FAST_MEMBER_RECORD_MODELS",
    models: Object.values(FAST_MEMBER_RECORD_MODELS),
  },
  { list: "COMPILED_CLIENT_MODELS", models: COMPILED_CLIENT_MODELS },
  {
    list: "UPSTREAM_AUTH_CALLED_MODELS",
    models: Object.values(UPSTREAM_AUTH_CALLED_MODELS),
  },
  { list: "OUT_OF_SCOPE_MODEL", models: [OUT_OF_SCOPE_MODEL] },
];

const served = readCatalogue().compiled.deploymentGroups.filter(servesCalls);

for (const { list, models } of PINNED_MODELS) {
  test(`${list} names only models the shipped catalogue serves`, () => {
    for (const model of models) {
      assert.ok(
        served.some((group) => group.publicModelId === model),
        `${list} names ${model}, which the shipped catalogue no longer serves: re-record its cells or edit the list`,
      );
    }
  });
}

// The xAI pin is a wire model, not a canonical release or public model id.
// Resolve the recorded public routes rather than accepting an unrelated
// deployment that happens to send the same upstream model.
const xaiRecordedRoutes = Object.values(XAI_RECORD_SCOPES).flatMap(
  ({ cells }) =>
    cells.map((cell) => {
      const [, , protocol, slug] = cell.split("::");
      return compiledRoute(
        readCatalogue().compiled as CompiledAuthorityDocument,
        slug!,
        protocol!,
      );
    }),
);

test("XAI_RECORD_MODEL names only wire models the recorded public routes serve", () => {
  assert.ok(xaiRecordedRoutes.length > 0);
  for (const route of xaiRecordedRoutes) {
    assert.ok(route, "a recorded xAI public route is no longer served");
    assert.ok(route.deployments.length > 0);
    for (const deployment of route.deployments) {
      assert.deepEqual(compiledWire(deployment), {
        provider: "xai",
        wire: "responses",
      });
      assert.equal(deployment.upstreamModelId, XAI_RECORD_MODEL);
    }
  }
});

test("COMPILED_CLIENT_ROUTES names only Groups the shipped catalogue serves", () => {
  for (const route of COMPILED_CLIENT_ROUTES) {
    assert.ok(
      served.some(
        (group) =>
          group.groupId === route.groupId &&
          group.publicModelId === route.publicModelId,
      ),
      `COMPILED_CLIENT_ROUTES route ${route.id} names ${route.publicModelId} on Group ${route.groupId}, which the shipped catalogue no longer serves: re-record its cells or edit the route`,
    );
  }
});

test("OUT_OF_SCOPE_MODEL is outside UPSTREAM_AUTH_CALLED_MODELS", () => {
  const called: readonly string[] = Object.values(UPSTREAM_AUTH_CALLED_MODELS);
  assert.ok(
    !called.includes(OUT_OF_SCOPE_MODEL),
    `OUT_OF_SCOPE_MODEL ${OUT_OF_SCOPE_MODEL} is in UPSTREAM_AUTH_CALLED_MODELS, so the key scoped to it may call a row's model and the 403 rows cannot hold`,
  );
});

// Deployment ids a case names exactly, because its expectations depend on the
// id's own shape.
const PINNED_DEPLOYMENTS: readonly {
  readonly list: string;
  readonly deployments: readonly string[];
}[] = [
  {
    list: "REDACTION_WHOLE_VALUE_DEPLOYMENT",
    deployments: [REDACTION_WHOLE_VALUE_DEPLOYMENT],
  },
];

const deployed = new Set(
  readCatalogue().compiled.deployments.map(({ deploymentId }) => deploymentId),
);

for (const { list, deployments } of PINNED_DEPLOYMENTS) {
  test(`${list} names only deployments the shipped catalogue has`, () => {
    for (const deployment of deployments) {
      assert.ok(
        deployed.has(deployment),
        `${list} names ${deployment}, which the shipped catalogue no longer has: pick another deployment of that shape or edit the list`,
      );
    }
  });
}

// Gateway cells that name a Group, one of its deployments and the upstream
// model that deployment sends.
const PINNED_CELLS: readonly {
  readonly list: string;
  readonly cells: readonly {
    readonly id: string;
    readonly groupId: string;
    readonly deploymentId: string;
    readonly model: string;
  }[];
}[] = [
  { list: "POST_SDK_GATEWAY_CELLS_V2", cells: POST_SDK_GATEWAY_CELLS_V2 },
  {
    list: "POST_SDK_OFFLINE_GATEWAY_EXTENSION_CELLS_V2",
    cells: POST_SDK_OFFLINE_GATEWAY_EXTENSION_CELLS_V2,
  },
  {
    list: "DEFAULT_TASK_TYPE_GATEWAY_CELLS",
    cells: DEFAULT_TASK_TYPE_GATEWAY_CELLS.map((cell) => ({
      ...cell,
      model: cell.nativeModel,
    })),
  },
];

const deploymentsById = new Map(
  readCatalogue().compiled.deployments.map((deployment) => [
    deployment.deploymentId,
    deployment,
  ]),
);

for (const { list, cells } of PINNED_CELLS) {
  test(`${list} names only Groups, deployments and models the shipped catalogue serves together`, () => {
    for (const cell of cells) {
      const group = served.find(({ groupId }) => groupId === cell.groupId);
      assert.ok(
        group,
        `${list} cell ${cell.id} names Group ${cell.groupId}, which the shipped catalogue no longer serves: re-record its cells or edit the list`,
      );
      assert.ok(
        group.deploymentIds.includes(cell.deploymentId),
        `${list} cell ${cell.id} names deployment ${cell.deploymentId}, which Group ${cell.groupId} no longer has: re-record its cells or edit the list`,
      );
      assert.equal(
        deploymentsById.get(cell.deploymentId)?.upstreamModelId,
        cell.model,
        `${list} cell ${cell.id} names model ${cell.model}, which deployment ${cell.deploymentId} no longer sends: re-record its cells or edit the list`,
      );
    }
  });
}

// A live re-record runs under the spend guard, which refuses a call to an
// endpoint it has no sealed price for; so every deployment a pinned list, cell
// or route can reach needs one.
test("every deployment a pinned list, cell, route or deployment names has a sealed spend-guard price", () => {
  const prices = sealedPrices();
  const unpriced = new Set<string>();
  let reached = 0;
  const check = (
    list: string,
    group: (typeof served)[number] | undefined,
    deploymentIds: readonly string[] = group?.deploymentIds ?? [],
  ) => {
    if (group === undefined) return; // the list's own case names it
    for (const deploymentId of deploymentIds) {
      const deployment = deploymentsById.get(deploymentId);
      if (deployment === undefined) continue; // the list's own case names it
      const { provider, wire } = compiledWire({
        providerId: deployment.providerId,
        providerDialectId: singleWireOperation(group).providerDialectId,
      });
      const endpoint = guardEndpoint({
        provider,
        wire,
        model: deployment.upstreamModelId,
      });
      if (!prices.has(endpoint)) unpriced.add(`${list}: ${endpoint}`);
      reached += 1;
    }
  };
  for (const { list, models } of PINNED_MODELS)
    for (const group of served.filter((candidate) =>
      models.includes(candidate.publicModelId),
    ))
      check(list, group);
  for (const route of xaiRecordedRoutes)
    for (const deployment of route?.deployments ?? [])
      check(
        "XAI_RECORD_MODEL",
        served.find((group) =>
          group.deploymentIds.includes(deployment.deploymentId),
        ),
        [deployment.deploymentId],
      );
  for (const { list, cells } of PINNED_CELLS)
    for (const cell of cells)
      check(
        list,
        served.find(({ groupId }) => groupId === cell.groupId),
        [cell.deploymentId],
      );
  for (const route of COMPILED_CLIENT_ROUTES)
    check(
      "COMPILED_CLIENT_ROUTES",
      served.find(({ groupId }) => groupId === route.groupId),
    );
  // A pinned deployment may be in no Group, so it has no provider dialect to
  // derive a wire from; its own endpoint id names its price.
  for (const { list, deployments } of PINNED_DEPLOYMENTS)
    for (const deploymentId of deployments) {
      const endpoint = deploymentsById.get(deploymentId)?.endpointId;
      if (endpoint === undefined) continue; // the list's own case names it
      if (!prices.has(endpoint)) unpriced.add(`${list}: ${endpoint}`);
      reached += 1;
    }
  assert.ok(
    reached > 0,
    "no pinned list reaches a deployment, so this check covers nothing",
  );
  assert.deepEqual(
    [...unpriced],
    [],
    "a pinned list reaches an endpoint the spend guard cannot price: re-record elsewhere or capture its price",
  );
});
