import assert from "node:assert/strict";
import { test } from "vitest";
import {
  buildContinuationLossCells,
  CONTINUATION_LOSS_MODES,
  selectContinuationLossShard,
} from "../matrix/continuation-loss-cells.ts";
import {
  REPLAY_PARTITION_SCOPES,
  cellRoute,
  landedExchangeMinimum,
  resolveScope,
  scopeStamp,
  stampedScopeOptions,
} from "../mock/scope.ts";
import type { RunScope } from "../report/types.ts";

const TARGETS = ["worker", "gateway"] as const;

test("continuation shards retain complete coordinate bundles and balance every lifecycle mode", () => {
  const inventory = buildContinuationLossCells();
  const parts = ["1/2", "2/2"].map((shard) =>
    selectContinuationLossShard(inventory, shard as "1/2" | "2/2"),
  );
  const union = parts.flatMap((part) => part.map((cell) => cell.id));
  assert.equal(new Set(union).size, union.length);
  assert.deepEqual([...union].sort(), inventory.map((cell) => cell.id).sort());
  for (const mode of CONTINUATION_LOSS_MODES) {
    const counts = parts.map(
      (part) =>
        part.filter((cell) => "loss" in cell && cell.loss === mode).length,
    );
    assert.ok(counts[0]! > 0, `${mode} runs in each shard`);
    assert.equal(counts[0], counts[1], `${mode} is balanced across shards`);
  }
  for (const cell of inventory) {
    const bundle = inventory.filter(
      (candidate) =>
        candidate.protocol === cell.protocol &&
        candidate.slug === cell.slug &&
        candidate.fidelity === cell.fidelity &&
        candidate.state === cell.state,
    );
    assert.equal(
      parts.filter((part) =>
        bundle.every((candidate) =>
          part.some((selected) => selected.id === candidate.id),
        ),
      ).length,
      1,
    );
  }
  assert.deepEqual(selectContinuationLossShard(inventory, "1/1"), inventory);
  for (const cells of [
    inventory.slice(1),
    [...inventory, inventory[0]!],
    [...inventory.slice(1), { ...inventory[0]!, id: "invented-cell" }],
  ]) {
    assert.throws(
      () => selectContinuationLossShard(cells, "1/2"),
      /complete unique cell inventory/u,
    );
  }
});

async function scopes(targetKind: string) {
  return {
    all: await resolveScope("all", { targetKind }),
    parts: await Promise.all(
      REPLAY_PARTITION_SCOPES.map((name) => resolveScope(name, { targetKind })),
    ),
  };
}

function selected(nameFilter: string, names: readonly string[]) {
  const filter = new RegExp(nameFilter, "u");
  return names.filter((name) => filter.test(name));
}

/** What the comparator reads for one cell on one side. */
function comparedFacts(
  scope: Awaited<ReturnType<typeof resolveScope>>,
  cellId: string,
) {
  const cell = scope.cells.find((candidate) => candidate.id === cellId);
  assert.ok(cell, `${scope.name} holds ${cellId}`);
  const route = cellRoute(scope, cell);
  return {
    binding: scope.bindings.get(cell.slug),
    families: [...(scope.families.get(cellId) ?? [])].sort(),
    route:
      route === undefined
        ? undefined
        : {
            deployments: route.deployments.map(
              (deployment) => deployment.deploymentId,
            ),
            strategy: route.strategy,
          },
  };
}

for (const targetKind of TARGETS) {
  test(`continuation shards execute every ${targetKind} lifecycle test once with unchanged judgments`, async () => {
    const all = await resolveScope("continuation-loss", {
      targetKind,
      environment: {},
    });
    const parts = await Promise.all(
      (["1/2", "2/2"] as const).map((shard) =>
        resolveScope("continuation-loss", {
          targetKind,
          environment: {},
          shard,
        }),
      ),
    );
    const names = buildContinuationLossCells().map(
      (cell) => `continuation loss scenarios ${cell.id}`,
    );
    const ran = parts.flatMap((part) => selected(part.nameFilter, names));
    assert.equal(
      new Set(ran).size,
      ran.length,
      "no lifecycle test in two shards",
    );
    assert.deepEqual([...ran].sort(), selected(all.nameFilter, names).sort());
    assert.equal(
      parts.reduce((total, part) => total + part.clientRequestCeiling, 0),
      all.clientRequestCeiling,
    );
    assert.equal(
      parts.reduce((total, part) => total + part.exchangeRange.plannedMin, 0),
      all.exchangeRange.plannedMin,
    );
    assert.equal(
      parts.reduce((total, part) => total + part.exchangeRange.max, 0),
      all.exchangeRange.max,
    );
    for (const part of parts) {
      assert.equal(
        part.name,
        "continuation-loss",
        "lifecycle startup and evidence retain their scope",
      );
      const stamp = scopeStamp(part);
      assert.equal(stamp.name, all.name);
      assert.equal(stamp.shard, part.shard);
      assert.equal(stamp.cell_count, part.cells.length);
      assert.notEqual(stamp.filter_sha256, scopeStamp(all).filter_sha256);
      assert.equal(part.matrixHash, all.matrixHash);
      const recorded = JSON.parse(JSON.stringify(stamp)) as RunScope;
      const rebuilt = await resolveScope(recorded.name, {
        targetKind,
        ...stampedScopeOptions(recorded),
      });
      assert.deepEqual(rebuilt.cellIds, part.cellIds);
      assert.equal(rebuilt.nameFilter, part.nameFilter);
      assert.deepEqual(scopeStamp(rebuilt), stamp);
      for (const cellId of part.cellIds) {
        assert.deepEqual(
          comparedFacts(part, cellId),
          comparedFacts(all, cellId),
          cellId,
        );
      }
      const outcomes = Object.fromEntries(
        part.cells.map((cell) => [
          cell.id,
          { green: true, outcome: [...part.families.get(cell.id)!][0]! },
        ]),
      );
      assert.ok(landedExchangeMinimum(part, outcomes) > 0);
    }
    await assert.rejects(
      resolveScope("compaction", { targetKind, shard: "1/2" }),
      /shards apply only/u,
    );
  });

  test(`agent-tool shards replay every ${targetKind} cell once with unchanged judgments`, async () => {
    const all = await resolveScope("agent-tool", { targetKind });
    const parts = await Promise.all(
      (["1/2", "2/2"] as const).map((shard) =>
        resolveScope("agent-tool", { targetKind, shard }),
      ),
    );
    const ids = parts.flatMap((part) => part.cellIds);
    assert.deepEqual(ids.sort(), [...all.cellIds].sort());
    for (const part of parts) {
      assert.equal(part.matrixHash, all.matrixHash);
      assert.equal(scopeStamp(part).shard, part.shard);
      for (const id of part.cellIds) {
        assert.deepEqual(comparedFacts(part, id), comparedFacts(all, id), id);
      }
    }
  });

  test(`the replay scopes compare exactly the ${targetKind} cells of all, each once and judged the same`, async () => {
    const { all, parts } = await scopes(targetKind);
    const union = parts.flatMap((part) => [...part.cellIds]);
    assert.equal(new Set(union).size, union.length, "no cell in two scopes");
    assert.deepEqual([...union].sort(), [...all.cellIds].sort());
    for (const part of parts) {
      assert.equal(part.matrixHash, all.matrixHash);
      for (const cellId of part.cellIds) {
        assert.deepEqual(
          comparedFacts(part, cellId),
          comparedFacts(all, cellId),
          `${part.name} judges ${cellId} as all does`,
        );
      }
    }
  });
}
