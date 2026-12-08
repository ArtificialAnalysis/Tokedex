import assert from "node:assert/strict";
import { test } from "vitest";
import {
  buildContinuationLossCells,
  continuationLossBundle,
  CONTINUATION_LOSS_MODES,
} from "../matrix/continuation-loss-cells.ts";
import { buildMatrix } from "../matrix/cells.ts";
import { selectShard, type ReplayShard } from "../matrix/shards.ts";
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
  const parts = (["1/2", "2/2"] as const).map((shard) =>
    selectShard(inventory, shard, continuationLossBundle),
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
  assert.deepEqual(
    selectShard(inventory, "1/1", continuationLossBundle),
    inventory,
  );
  assert.throws(
    () =>
      selectShard([...inventory, inventory[0]!], "1/2", continuationLossBundle),
    /inventory of unique cells/u,
  );
  assert.throws(
    () => selectShard(inventory.slice(0, 4), "1/2", continuationLossBundle),
    /2 shards need as many bundles, and the inventory has 1/u,
  );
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
    for (const scope of ["all", "direct-groups"]) {
      await assert.rejects(
        resolveScope(scope, { targetKind, shard: "1/2" }),
        /shards apply only/u,
      );
    }
    for (const options of [{ gate: true }, { record: true }]) {
      await assert.rejects(
        resolveScope("non-agent", { targetKind, shard: "1/2", ...options }),
        /shards apply only/u,
      );
    }
  });

  test(`the replay scopes compare exactly the ${targetKind} cells of all, each once and judged the same`, async () => {
    const { all, parts } = await scopes(targetKind);
    const matrixNames = (await buildMatrix({ contract: "mocked-phased" })).map(
      (cell) => `representative endpoint matrix ${cell.id}`,
    );
    const union = parts.flatMap((part) => [...part.cellIds]);
    assert.equal(new Set(union).size, union.length, "no cell in two scopes");
    assert.deepEqual([...union].sort(), [...all.cellIds].sort());
    for (const part of parts) {
      assert.equal(part.matrixHash, all.matrixHash);
      const judged = new Map(
        part.cellIds.map((cellId) => [cellId, comparedFacts(part, cellId)]),
      );
      for (const [cellId, facts] of judged) {
        assert.deepEqual(
          facts,
          comparedFacts(all, cellId),
          `${part.name} judges ${cellId} as all does`,
        );
      }
      const names = selected(part.nameFilter, matrixNames);
      for (const total of [2, 3, 4]) {
        const shards = await Promise.all(
          Array.from({ length: total }, (_, index) =>
            resolveScope(part.name, {
              targetKind,
              shard: `${index + 1}/${total}` as ReplayShard,
            }),
          ),
        );
        const split = `${part.name} in ${total} shards`;
        const cellIds = shards.flatMap((shard) => [...shard.cellIds]);
        assert.equal(new Set(cellIds).size, cellIds.length, split);
        assert.deepEqual([...cellIds].sort(), [...part.cellIds].sort(), split);
        const ran = shards.flatMap((shard) =>
          selected(shard.nameFilter, names),
        );
        assert.equal(new Set(ran).size, ran.length, split);
        assert.deepEqual([...ran].sort(), [...names].sort(), split);
        for (const sum of [
          (scope: typeof part) => scope.clientRequestCeiling,
          (scope: typeof part) => scope.exchangeRange.plannedMin,
          (scope: typeof part) => scope.exchangeRange.max,
        ]) {
          assert.equal(
            shards.reduce((total, shard) => total + sum(shard), 0),
            sum(part),
            split,
          );
        }
        for (const shard of shards) {
          assert.equal(shard.name, part.name);
          assert.equal(shard.matrixHash, part.matrixHash);
          assert.ok(
            Math.abs(shard.cells.length - part.cells.length / total) <=
              part.cells.length / total / 10,
            `${split}: ${shard.shard} holds ${shard.cells.length} of ${part.cells.length} cells`,
          );
          assert.equal(scopeStamp(shard).shard, shard.shard);
          for (const cellId of shard.cellIds) {
            assert.deepEqual(
              comparedFacts(shard, cellId),
              judged.get(cellId),
              `${split}: ${shard.shard} judges ${cellId} as the scope does`,
            );
          }
        }
      }
    }
  });
}
