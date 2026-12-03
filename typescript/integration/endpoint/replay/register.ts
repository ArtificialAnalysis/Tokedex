import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { enforceClientPinsForRun } from "../clients/pins.ts";
import { orderedCells, type CellOrder } from "../config/cell-order.ts";
import { REQUEST_BUDGETS_ENV } from "../config/request-budgets.ts";
import { DIRECT_GROUP_DELAY_SCENARIO } from "../matrix/direct-group-cells.ts";
import {
  continuationLossShardParts,
  type ContinuationLossCell,
  type ContinuationLossShard,
} from "../matrix/continuation-loss-cells.ts";
import { compareCell, servedDeployments } from "../mock/cell-parity.ts";
import type { ParityCell } from "../mock/cell-parity.ts";
import { describeDisposition, scopeCellFailure } from "../mock/run-shared.ts";
import { exclusionRecord, resolveScope } from "../mock/scope.ts";
import { APPROVED_PARITY_EXCEPTION } from "../report/classify.ts";
import {
  assertReplayableScope,
  openReplaySession,
  type CellEvidence,
  type EndpointRun,
  type ReplaySession,
  type ReplaySide,
} from "./session.ts";
import type { MatrixCell } from "../matrix/cells.ts";
import type { FaultCell } from "../matrix/fault-cells.ts";
import type { Scope } from "../mock/types.ts";

/** A mocked replay a test file runs: a scope and how to select it. */
export type ReplaySelection = {
  scope: string;
  /** Bind through compiled authority alone (removal evidence). */
  gate?: boolean;
  /** One replay shard, as `index/total`. */
  shard?: ContinuationLossShard;
  cellOrder?: CellOrder;
};

type Suite = (name: string, body: () => void) => void;
type Case = (
  name: string,
  body: (context: { skip: (note?: string) => void }) => Promise<void>,
) => void;

/** The Vitest API a replay file registers with. */
export type ReplayBindings = {
  beforeAll: (body: () => Promise<void>) => void;
  afterAll: (body: () => Promise<void>) => void;
  describe: Suite & { sequential: Suite };
  test: Case & { concurrent: Case };
};

/** Starting a target and its preflight, or finishing its evidence. */
const PARITY_SCHEMA = "aa-router.endpoint-mock-parity/v3";
const SCOPE_ENV = "AA_ROUTER_REPLAY_SCOPE";
const GATE_ENV = "AA_ROUTER_REPLAY_GATE";
const SHARD_ENV = "AA_ROUTER_REPLAY_SHARD";
const ORDER_ENV = "AA_ROUTER_REPLAY_ORDER";

/**
 * The replay an environment selects, for the scope entry files:
 * AA_ROUTER_REPLAY_SCOPE (required), AA_ROUTER_REPLAY_GATE=1,
 * AA_ROUTER_REPLAY_SHARD=index/total (continuation-loss, non-agent or agent-tool) and
 * AA_ROUTER_REPLAY_ORDER=matrix|reversed. A test name filter (`-t`) selects
 * cells within the scope.
 */
function replaySelectionFrom(environment: NodeJS.ProcessEnv): ReplaySelection {
  const scope = environment[SCOPE_ENV]?.trim();
  if (!scope) {
    throw new Error(
      `${SCOPE_ENV} names the mocked scope to replay, for example non-agent or all`,
    );
  }
  const gate = environment[GATE_ENV]?.trim();
  if (gate !== undefined && gate !== "" && gate !== "1") {
    throw new Error(`${GATE_ENV} is 1 or unset`);
  }
  const shard = environment[SHARD_ENV]?.trim();
  if (shard && continuationLossShardParts(shard) === undefined) {
    throw new Error(`${SHARD_ENV} is index/total, such as 1/2`);
  }
  const order = environment[ORDER_ENV]?.trim() || "matrix";
  if (order !== "matrix" && order !== "reversed") {
    throw new Error(`${ORDER_ENV} is matrix or reversed`);
  }
  return {
    scope,
    ...(gate === "1" ? { gate: true } : {}),
    ...(shard ? { shard: shard as ContinuationLossShard } : {}),
    cellOrder: order,
  };
}

/** The suite and case kind a scope's cells register under, and how one runs. */
function scopeSuite(
  scopeName: string,
  { describe, test }: Pick<ReplayBindings, "describe" | "test">,
) {
  if (scopeName === "continuation-loss") {
    // Lifecycle controls restart or replace the one owned target, so these
    // cells share no concurrent serving state.
    return {
      name: "continuation loss scenarios",
      describe: describe.sequential,
      test,
      skipsBlocked: false,
      // Each target's lifecycle transition (a restart, a resealed revision)
      // runs alone, so one target's work never stalls the other's control
      // requests in this process.
      sidesInTurn: true,
      execute: (run: EndpointRun, cell: MatrixCell) =>
        run
          .executeContinuationLoss(cell as ContinuationLossCell)
          .then(({ row }) => ({ blocked: false, row })),
    };
  }
  if (scopeName === "direct-groups") {
    return {
      name: "direct Group scenarios",
      describe: describe.sequential,
      test,
      skipsBlocked: false,
      sidesInTurn: true,
      execute: (run: EndpointRun, cell: MatrixCell) =>
        (cell.scenario === DIRECT_GROUP_DELAY_SCENARIO
          ? run.executeDirectGroupDelay(cell)
          : run.execute(cell)
        ).then(({ blocked, row }) => ({ blocked: blocked === true, row })),
    };
  }
  if (scopeName === "fault") {
    return {
      name: "fault-injection scenarios",
      describe,
      test: test.concurrent,
      skipsBlocked: true,
      sidesInTurn: false,
      execute: (run: EndpointRun, cell: MatrixCell) =>
        run
          .executeFault(cell as FaultCell)
          .then(({ blocked, row }) => ({ blocked: blocked === true, row })),
    };
  }
  return {
    name: "representative endpoint matrix",
    describe,
    test: test.concurrent,
    skipsBlocked: true,
    sidesInTurn: false,
    execute: (run: EndpointRun, cell: MatrixCell) =>
      run
        .execute(cell)
        .then(({ blocked, row }) => ({ blocked: blocked === true, row })),
  };
}

/**
 * Register a mocked replay of one scope on one or more targets. Every case
 * runs its cell on each target (at once, or in turn for the lifecycle
 * scopes) and judges each side as the endpoint
 * suite and its replay orchestrator did: the case's own assertion, then the
 * cell's expected-disposition family. With two targets (the Worker, then the
 * gateway), the case also compares them as the cross-target comparator did:
 * the cell's parity class and, across targets, its route class must be
 * allowed. Continuation loss and fault scopes are judged per target only.
 */
async function registerReplay(
  selection: ReplaySelection,
  sides: readonly ReplaySide[],
  bindings: ReplayBindings,
) {
  if (sides.length < 1 || sides.length > 2) {
    throw new Error("a replay drives one target or compares two");
  }
  assertReplayableScope(selection.scope);
  const cellOrder = selection.cellOrder ?? "matrix";
  const scopes = await Promise.all(
    sides.map((side) =>
      resolveScope(selection.scope, {
        targetKind: side.kind,
        ...(selection.gate === true ? { gate: true } : {}),
        ...(selection.shard === undefined ? {} : { shard: selection.shard }),
      }),
    ),
  );
  const [first] = scopes as [Scope, ...Scope[]];
  for (const scope of scopes.slice(1)) {
    if (
      scope.matrixHash !== first.matrixHash ||
      scope.cellIds.join("\n") !== first.cellIds.join("\n")
    ) {
      throw new Error(
        `the ${selection.scope} scope selects different cells on ${sides.map((side) => side.kind).join(" and ")}; they cannot be compared`,
      );
    }
  }
  const cells = orderedCells(first.cells, cellOrder);
  const compared =
    sides.length === 2 && !["continuation-loss", "fault"].includes(first.name);
  const suite = scopeSuite(first.name, bindings);

  let sessions: ReplaySession[] = [];
  const executed = new Set<string>();
  const failed = new Set<string>();
  const parity: ParityCell[] = [];
  const bindingCells = { standIn: 0, unbound: 0 };

  bindings.beforeAll(async () => {
    // The fixtures were recorded with the pinned clients; with
    // AA_ROUTER_INTEGRATION_ENFORCE_CLIENT_PINS=1 any other version fails here.
    await enforceClientPinsForRun([...new Set(scopes.flatMap(pinnedClients))], {
      environment: process.env,
    });
    // A scope may lower its cells' request budgets; the run reads them here.
    if (Object.keys(first.requestBudgets).length > 0) {
      process.env[REQUEST_BUDGETS_ENV] = JSON.stringify(first.requestBudgets);
    }
    const opened = await Promise.allSettled(
      sides.map((side, index) =>
        openReplaySession(scopes[index]!, side, { cellOrder }),
      ),
    );
    sessions = opened.flatMap((outcome) =>
      outcome.status === "fulfilled" ? [outcome.value] : [],
    );
    const failures = opened.flatMap((outcome) =>
      outcome.status === "rejected" ? [outcome.reason] : [],
    );
    if (failures.length > 0) {
      await Promise.all(sessions.map((session) => session.close()));
      sessions = [];
      throw failures.length === 1
        ? failures[0]
        : new AggregateError(failures, "replay targets failed to start");
    }
  });

  bindings.afterAll(async () => {
    if (sessions.length === 0) return;
    const complete = cells.every((cell) => executed.has(cell.id));
    const finished = await Promise.allSettled(
      sessions.map((session) =>
        session.finish({ complete, casesPassed: failed.size === 0 }),
      ),
    );
    if (compared && parity.length > 0) {
      await writeParity(sessions, parity, bindingCells);
    }
    await Promise.all(sessions.map((session) => session.close()));
    const failures = finished.flatMap((outcome) =>
      outcome.status === "rejected" ? [outcome.reason] : [],
    );
    if (failures.length > 0) {
      throw failures.length === 1
        ? failures[0]
        : new AggregateError(failures, "replay evidence failed");
    }
  });

  suite.describe(suite.name, () => {
    for (const cell of cells) {
      suite.test(cell.id, async ({ skip }) => {
        if (sessions.length !== sides.length) {
          throw new Error("the replay targets did not start");
        }
        executed.add(cell.id);
        const tasks = sessions.map(
          (session) => () => executeTargetCell(session, cell, suite.execute),
        );
        const evidence = suite.sidesInTurn
          ? await inTurn(tasks)
          : await Promise.allSettled(tasks.map((task) => task()));
        const problems: string[] = [];
        const skips: string[] = [];
        evidence.forEach((outcome, index) => {
          const session = sessions[index]!;
          const label = session.target.kind;
          if (outcome.status === "rejected") {
            problems.push(
              `${label}: ${outcome.reason instanceof Error ? (outcome.reason.stack ?? outcome.reason.message) : String(outcome.reason)}`,
            );
            return;
          }
          if ("pin" in outcome.value) {
            skips.push(`${label}: pinned: ${outcome.value.pin}`);
            return;
          }
          const verdict = caseVerdict(session.scope, cell, outcome.value, {
            skipsBlocked: suite.skipsBlocked,
          });
          if (verdict.failure !== undefined) {
            problems.push(`${label}: ${verdict.failure}`);
          } else if (verdict.skip !== undefined) {
            skips.push(`${label}: ${verdict.skip}`);
          }
        });
        if (compared && evidence.every((o) => o.status === "fulfilled")) {
          const [left, right] = evidence.map((outcome, index) =>
            paritySide(
              sessions[index]!,
              "pin" in outcome.value ? undefined : outcome.value,
            ),
          );
          const record = compareCell({
            cellId: cell.id,
            cell,
            left: left!,
            right: right!,
            crossTarget: true,
            bindingCells,
          });
          parity.push(record);
          if (!record.allowed) {
            problems.push(
              [
                `${left!.target} and ${right!.target} differ: ${record.class}${record.route === undefined ? "" : ` ${record.route.class}`}`,
                `  ${left!.target}: ${describeDisposition(record.left ?? undefined)}`,
                `  ${right!.target}: ${describeDisposition(record.right ?? undefined)}`,
                ...(record.route === undefined
                  ? []
                  : [
                      `  routes: ${record.route.left.join(",") || "<none>"} | ${record.route.right.join(",") || "<none>"}`,
                    ]),
              ].join("\n"),
            );
          }
        }
        if (problems.length > 0) {
          failed.add(cell.id);
          throw new Error(problems.join("\n"));
        }
        if (skips.length === sessions.length) skip(skips.join("; "));
      });
    }
  });
}

function replayPin(scope: Scope, cellId: string) {
  // A report-only audit intentionally runs cells that are normally pinned.
  if (scope.reportOnly.has(cellId)) return undefined;
  return exclusionRecord(
    cellId,
    scope.targetKind,
    "compiled",
    scope.pinnedCells,
  );
}

async function executeTargetCell(
  session: Pick<ReplaySession, "scope" | "executeCell">,
  cell: MatrixCell,
  execute: Parameters<ReplaySession["executeCell"]>[1],
): Promise<CellEvidence | { pin: string }> {
  const pin = replayPin(session.scope, cell.id);
  if (pin !== undefined) return { pin: pin.reason };
  return session.executeCell(cell, execute);
}

/** Each task after the one before, settled like Promise.allSettled. */
async function inTurn<T>(tasks: readonly (() => Promise<T>)[]) {
  const settled: PromiseSettledResult<T>[] = [];
  for (const task of tasks) {
    try {
      settled.push({ status: "fulfilled", value: await task() });
    } catch (reason) {
      settled.push({ status: "rejected", reason });
    }
  }
  return settled;
}

/** The clients a scope's cells drive, whose pins a replay checks first. */
function pinnedClients(scope: Scope) {
  return scope.cells
    .filter(
      (cell) =>
        cell.static_limitation === undefined &&
        !scope.families.get(cell.id)?.has("expected_target_limitation") &&
        replayPin(scope, cell.id) === undefined,
    )
    .map((cell) => cell.client);
}

/**
 * One target's verdict on a cell: the endpoint suite's own case assertion
 * (a blocked cell, a report-only cell and an approved parity exception skip;
 * anything else must be green), then, for a judged cell, the scope's expected
 * disposition family, as the replay orchestrator asserted after the suite.
 */
function caseVerdict(
  scope: Scope,
  cell: MatrixCell,
  { result, disposition, coverageDebt }: CellEvidence,
  { skipsBlocked }: { skipsBlocked: boolean },
): { failure?: string; skip?: string } {
  const judged = !scope.reportOnly.has(cell.id);
  const family = judged
    ? scopeCellFailure(scope, cell.id, disposition, {
        coverageDebt,
        mockedReplay: true,
      })
    : undefined;
  if (family !== undefined) {
    return {
      failure: `${scope.name} scope cell is not in its expected disposition: ${family.description}`,
    };
  }
  const { row } = result;
  if (skipsBlocked && result.blocked) return { skip: String(row.reason) };
  if (skipsBlocked && scope.reportOnly.has(cell.id)) {
    return { skip: `report-only: ${row.classification}` };
  }
  if (skipsBlocked && row.outcome === APPROVED_PARITY_EXCEPTION) {
    return { skip: `approved parity exception: ${row.reason}` };
  }
  return row.green === true
    ? {}
    : { failure: `${row.classification}: ${row.reason}` };
}

function paritySide(
  session: ReplaySession,
  evidence: CellEvidence | undefined,
) {
  return {
    scope: session.scope,
    target: session.target.kind,
    disposition: evidence?.disposition,
    coverageDebt: evidence?.coverageDebt ?? false,
    ...(evidence === undefined
      ? {}
      : { routes: servedDeployments(evidence.result.row) }),
  };
}

/**
 * The cross-target parity report the comparator wrote, beside the right
 * (gateway) run, for the run's artifacts.
 */
async function writeParity(
  [left, right]: ReplaySession[],
  cells: readonly ParityCell[],
  bindingCells: { standIn: number; unbound: number },
) {
  if (left === undefined || right === undefined) return;
  const tally = (key: (cell: ParityCell) => string | undefined) => {
    const counts: Record<string, number> = {};
    for (const cell of cells) {
      const value = key(cell);
      if (value !== undefined) counts[value] = (counts[value] ?? 0) + 1;
    }
    return counts;
  };
  const counts = tally((cell) => cell.class);
  const routeCounts = tally((cell) => cell.route?.class);
  const line = (entries: Record<string, number>) =>
    Object.entries(entries)
      .sort()
      .map(([name, count]) => `${name}=${count}`)
      .join(" ");
  console.log(
    `parity over ${cells.length} ${left.scope.name} cells, ${left.target.kind} vs ${right.target.kind}: ${line(counts)}`,
  );
  console.log(`route parity: ${line(routeCounts)}`);
  const sorted = [...cells].sort((a, b) => a.cell_id.localeCompare(b.cell_id));
  await writeFile(
    join(
      right.runDirectory,
      `parity.${left.target.kind}-vs-${right.target.kind}.json`,
    ),
    `${JSON.stringify(
      {
        cells: sorted,
        counts,
        gate: null,
        left_run: left.runDirectory,
        left_target: left.target.kind,
        mode: "cross-target",
        record_run: left.runDirectory,
        replay_run: right.runDirectory,
        right_run: right.runDirectory,
        right_target: right.target.kind,
        route_counts: routeCounts,
        schema: PARITY_SCHEMA,
        scope: left.scope.name,
        stand_in_cells: bindingCells.standIn,
        unbound_cells: bindingCells.unbound,
      },
      null,
      2,
    )}\n`,
  );
}

export { caseVerdict, executeTargetCell, registerReplay, replaySelectionFrom };
