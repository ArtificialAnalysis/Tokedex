import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
import { fixtureValue } from "./fixture-values.ts";
import assert from "node:assert/strict";
import { test } from "vitest";
import { readCatalogue } from "../config/catalogue.ts";
import {
  COMPILED_CLIENT_ROUTES,
  bindCompiledClientRoute,
} from "../targets/compiled-client-routes.ts";

const compiled: Parameters<typeof bindCompiledClientRoute>[0]["compiled"] =
  readCatalogue().compiled as never;
const sourceCommit = "a".repeat(40);
test("compiled client routes bind exact installed native and projected Groups", () => {
  for (const route of COMPILED_CLIENT_ROUTES) {
    const bound = bindCompiledClientRoute({
      id: route.id,
      client: route.client,
      compiled,
      sourceCommit,
    });
    assert.equal(bound.groupId, route.groupId);
    assert.equal(bound.compiledConfigurationDigest, compiled.contentDigest);
    assert.match(bound.groupSnapshotSha256, /^[a-f0-9]{64}$/u);
    assert.equal(bound.sourceCommit, sourceCommit);
    assert.ok(Object.isFrozen(bound));
  }
});
test("unreviewed client coordinates and drifted authority reject synchronously", () => {
  const input = { id: "codex-native", client: "codex", compiled, sourceCommit };
  for (const delta of [
    { id: "unknown" },
    { client: "claude" },
    { sourceCommit: "short" },
  ]) {
    assert.throws(() => bindCompiledClientRoute({ ...input, ...delta }));
  }
  const mutations: ((
    group: (typeof compiled.deploymentGroups)[number],
  ) => void)[] = [
    (g) => {
      g.enabled = false;
    },
    (g) => {
      g.publicModelId = "wrong";
    },
    (g) => {
      g.clientDialectId = "anthropic.messages";
    },
    (g) => {
      singleWireOperation(g).nativeOperationId = "wrong";
    },
    (g) => {
      g.deploymentIds = ["missing"];
    },
    (g) => {
      g.deploymentIds.push(g.deploymentIds[0]);
    },
  ];
  for (const mutate of mutations) {
    const changed = structuredClone(compiled);
    mutate(
      fixtureValue(
        changed.deploymentGroups.find(
          (g) =>
            g.groupId ===
            fixtureValue(COMPILED_CLIENT_ROUTES.find((r) => r.id === input.id))
              .groupId,
        ),
      ),
    );
    assert.throws(() =>
      bindCompiledClientRoute({ ...input, compiled: changed }),
    );
  }
});
