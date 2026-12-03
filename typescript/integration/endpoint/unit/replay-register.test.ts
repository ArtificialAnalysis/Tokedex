import assert from "node:assert/strict";
import { test } from "vitest";

import {
  buildContinuationLossCells,
  CONTINUATION_LOSS_MODES,
  continuationLossShardParts,
  selectContinuationLossShard,
} from "../matrix/continuation-loss-cells.ts";
import { compareCell } from "../mock/cell-parity.ts";
import {
  caseVerdict,
  executeTargetCell,
  replaySelectionFrom,
} from "../replay/register.ts";
import type { MatrixCell } from "../matrix/cells.ts";
import type { CellEvidence } from "../replay/session.ts";
import type { Disposition, Scope } from "../mock/types.ts";

const CELL = {
  id: "non-agent-one-shot::curl::responses::example/replay-model::strict",
  scenario: "non-agent-one-shot",
  client: "curl",
  protocol: "responses",
  slug: "example/replay-model",
  fidelity: "strict",
} as unknown as MatrixCell;

function syntheticScope(
  families: readonly string[],
  { reportOnly = false } = {},
): Scope {
  return {
    name: "non-agent",
    targetKind: "gateway",
    cells: [CELL],
    cellIds: [CELL.id],
    families: new Map([[CELL.id, new Set(families)]]),
    reportOnly: new Set(reportOnly ? [CELL.id] : []),
    pinnedCells: [],
    bindings: new Map(),
    parityExceptions: [],
  } as unknown as Scope;
}

function evidence(
  disposition: Disposition,
  row: Record<string, unknown>,
  { blocked = false, coverageDebt = false } = {},
): CellEvidence {
  return {
    result: {
      blocked,
      row: { cell_id: CELL.id, ...row } as CellEvidence["result"]["row"],
    },
    disposition,
    coverageDebt,
  };
}

const GREEN: Disposition = {
  classification: "pass",
  outcome: "semantic_pass",
  green: true,
};

test("a replay selects its scope, gate, shard and order from the environment", () => {
  assert.deepEqual(replaySelectionFrom({ AA_ROUTER_REPLAY_SCOPE: "fault" }), {
    scope: "fault",
    cellOrder: "matrix",
  });
  assert.deepEqual(
    replaySelectionFrom({
      AA_ROUTER_REPLAY_SCOPE: "continuation-loss",
      AA_ROUTER_REPLAY_GATE: "1",
      AA_ROUTER_REPLAY_SHARD: "3/4",
      AA_ROUTER_REPLAY_ORDER: "reversed",
    }),
    {
      scope: "continuation-loss",
      gate: true,
      shard: "3/4",
      cellOrder: "reversed",
    },
  );
  for (const environment of [
    {},
    { AA_ROUTER_REPLAY_SCOPE: " " },
    { AA_ROUTER_REPLAY_SCOPE: "all", AA_ROUTER_REPLAY_GATE: "yes" },
    { AA_ROUTER_REPLAY_SCOPE: "all", AA_ROUTER_REPLAY_SHARD: "5/4" },
    { AA_ROUTER_REPLAY_SCOPE: "all", AA_ROUTER_REPLAY_SHARD: "0/2" },
    { AA_ROUTER_REPLAY_SCOPE: "all", AA_ROUTER_REPLAY_ORDER: "random" },
  ]) {
    assert.throws(() => replaySelectionFrom(environment));
  }
});

test("a replay case passes a green in-family cell and fails a red or out-of-family one", () => {
  const scope = syntheticScope(["semantic_pass"]);
  assert.deepEqual(
    caseVerdict(scope, CELL, evidence(GREEN, { green: true }), {
      skipsBlocked: true,
    }),
    {},
  );
  const red: Disposition = {
    classification: "client_execution_failure",
    outcome: "assertion_failure",
    green: false,
  };
  assert.match(
    caseVerdict(
      scope,
      CELL,
      evidence(red, {
        green: false,
        classification: red.classification,
        reason: "boom",
      }),
      { skipsBlocked: true },
    ).failure ?? "",
    /not in its expected disposition: .*outcome=assertion_failure.*expected one of: semantic_pass/u,
  );
  // A family names outcomes, but a red row never lands in one.
  const expectedRed = syntheticScope(["assertion_failure"]);
  assert.match(
    caseVerdict(
      expectedRed,
      CELL,
      evidence(red, {
        green: false,
        classification: red.classification,
        reason: "boom",
      }),
      { skipsBlocked: true },
    ).failure ?? "",
    /not in its expected disposition/u,
  );
  // A report-only cell is not judged by family; the suite's own case
  // assertion still requires a green row where it does not skip.
  const reportOnly = syntheticScope(["semantic_pass"], { reportOnly: true });
  assert.match(
    caseVerdict(
      reportOnly,
      CELL,
      evidence(red, {
        green: false,
        classification: red.classification,
        reason: "boom",
      }),
      { skipsBlocked: false },
    ).failure ?? "",
    /^client_execution_failure: boom$/u,
  );
});

test("a reviewed pin skips dispatch only on its target and leaves an auditable parity row", async () => {
  const pinnedCells = [
    {
      cellId: CELL.id,
      targets: ["worker-compiled"] as const,
      reason: "reviewed live-only limitation",
      evidence: "live evidence",
      since: "2026-12-03",
    },
  ];
  const scope = { ...syntheticScope(["semantic_pass"]), pinnedCells };
  const worker = { ...scope, targetKind: "worker" as const };
  const calls: string[] = [];
  const green = evidence(GREEN, { green: true });
  const run = (target: Scope) =>
    executeTargetCell(
      {
        scope: target,
        executeCell: async () => {
          calls.push(target.targetKind);
          return green;
        },
      },
      CELL,
      async () => assert.fail("the synthetic session returns its own evidence"),
    );

  const left = await run(worker);
  const right = await run(scope);
  assert.deepEqual(left, { pin: pinnedCells[0]!.reason });
  assert.equal(right, green);
  assert.deepEqual(calls, ["gateway"]);
  assert.deepEqual(
    compareCell({
      cellId: CELL.id,
      cell: CELL,
      left: {
        scope: worker,
        target: worker.targetKind,
        disposition: undefined,
        coverageDebt: false,
      },
      right: {
        scope,
        target: scope.targetKind,
        disposition: green.disposition,
        coverageDebt: false,
      },
      crossTarget: true,
    }),
    {
      cell_id: CELL.id,
      class: "PINNED",
      allowed: true,
      left: null,
      right: GREEN,
    },
  );
  assert.equal(await run({ ...worker, reportOnly: new Set([CELL.id]) }), green);
  assert.deepEqual(calls, ["gateway", "worker"]);
});

test("blocked and report-only cells skip only where the suite skipped them", () => {
  const blocked: Disposition = {
    classification: "client_interface_unsupported",
    outcome: "expected_target_limitation",
    green: true,
  };
  const scope = syntheticScope(["expected_target_limitation"]);
  const skipped = evidence(
    blocked,
    { green: true, reason: "not on this target" },
    { blocked: true },
  );
  assert.deepEqual(caseVerdict(scope, CELL, skipped, { skipsBlocked: true }), {
    skip: "not on this target",
  });
  // Continuation loss and direct Groups never skip: their rows must be green.
  assert.deepEqual(
    caseVerdict(scope, CELL, skipped, { skipsBlocked: false }),
    {},
  );
  const reportOnly = syntheticScope(["semantic_pass"], { reportOnly: true });
  const red: Disposition = {
    classification: "client_execution_failure",
    outcome: "assertion_failure",
    green: false,
  };
  assert.deepEqual(
    caseVerdict(
      reportOnly,
      CELL,
      evidence(red, { green: false, classification: red.classification }),
      { skipsBlocked: true },
    ),
    { skip: "report-only: client_execution_failure" },
  );
});

test("two targets that disagree on a cell fail its parity class", () => {
  const scope = syntheticScope(["semantic_pass", "assertion_failure"]);
  const side = (disposition: Disposition, routes: string[]) => ({
    scope,
    target: "gateway",
    disposition,
    coverageDebt: false,
    routes,
  });
  const agree = compareCell({
    cellId: CELL.id,
    cell: CELL,
    left: { ...side(GREEN, []), target: "worker" },
    right: side(GREEN, []),
    crossTarget: true,
  });
  assert.equal(agree.class, "MATCH_GREEN");
  assert.equal(agree.allowed, true);
  const differ = compareCell({
    cellId: CELL.id,
    cell: CELL,
    left: { ...side(GREEN, []), target: "worker" },
    right: side(
      {
        classification: "client_execution_failure",
        outcome: "assertion_failure",
        green: false,
      },
      [],
    ),
    crossTarget: true,
  });
  assert.equal(differ.class, "DIFFER");
  assert.equal(differ.allowed, false);
});

test("continuation loss splits into any number of shards that keep bundles whole", () => {
  const inventory = buildContinuationLossCells();
  assert.deepEqual(continuationLossShardParts("3/4"), { index: 3, total: 4 });
  for (const shard of ["0/4", "5/4", "1/0", "a/b", "1/2/3", ""]) {
    assert.equal(continuationLossShardParts(shard), undefined, shard);
    assert.throws(() =>
      selectContinuationLossShard(inventory, shard as `${number}/${number}`),
    );
  }
  for (const total of [4, 8]) {
    const parts = Array.from({ length: total }, (_, index) =>
      selectContinuationLossShard(inventory, `${index + 1}/${total}`),
    );
    const union = parts.flatMap((part) => part.map((cell) => cell.id));
    assert.equal(new Set(union).size, union.length);
    assert.deepEqual(
      [...union].sort(),
      inventory.map((cell) => cell.id).sort(),
    );
    const bundleOf = (cell: MatrixCell & { state?: string }) =>
      JSON.stringify([cell.protocol, cell.slug, cell.fidelity, cell.state]);
    for (const cell of inventory) {
      assert.equal(
        parts.filter((part) =>
          part.some((selected) => bundleOf(selected) === bundleOf(cell)),
        ).length,
        1,
        `${bundleOf(cell)} stays in one shard`,
      );
    }
    const sizes = parts.map((part) => part.length);
    assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 4, `${sizes}`);
    for (const mode of CONTINUATION_LOSS_MODES) {
      for (const part of parts) {
        assert.ok(
          part.some((cell) => "loss" in cell && cell.loss === mode),
          `${mode} runs in every shard`,
        );
      }
    }
  }
});
