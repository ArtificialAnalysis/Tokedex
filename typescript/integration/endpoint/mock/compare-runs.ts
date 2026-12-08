import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { ARTIFACT_ROOT } from "../config/paths.ts";
import { latestAttempts, readAttempts } from "../report/evidence-store.ts";
import {
  RUN_KINDS,
  clientExitHangLine,
  newestRunsByKind,
  proxyPostRetryLine,
  runDirectories,
  runStamp,
  targetRestartLine,
  verdictLine,
} from "../report/run-kind.ts";
import {
  DEFAULT_TARGET_KIND,
  MATRIX_TARGET_KINDS,
  TARGET_CAPABILITIES,
  assertMatrixTargetKind,
} from "../targets/capabilities.ts";
import { compareCell, servedDeployments } from "./cell-parity.ts";
import type { ParityCell } from "./cell-parity.ts";
import {
  describeDisposition,
  recordFlakeBudget,
  replayCoverageDebt,
  scopeDispositions,
} from "./run-shared.ts";
import { SCOPE_NAMES, resolveScope, stampedScopeOptions } from "./scope.ts";
import type { Scope } from "./types.ts";
import type { RunScope, RunStamp } from "../report/types.ts";
import { isInvokedAsMain } from "../../../scripts/invoked-as-main.mjs";

const PARITY_SCHEMA = "aa-router.endpoint-mock-parity/v3";

/** cell_id -> sorted unique serving deployment ids for the given cells. */
async function scopeRoutes(runDirectory: string, cellIds: readonly string[]) {
  const attempts = latestAttempts(
    await readAttempts(join(runDirectory, "attempts.jsonl")),
  );
  const routes: Record<string, string[]> = {};
  for (const cellId of cellIds) {
    routes[cellId] = servedDeployments(attempts.get(cellId));
  }
  return routes;
}

/** Exit 2: the runs cannot be compared at all (usage or scope mismatch). */
class CompareUsageError extends Error {}

/** Where a comparison prints its lines. */
type ComparatorOutput = Pick<Console, "log" | "error">;

const USAGE =
  "usage: compare-runs.ts [--intersect] [--all] [--gate] [--target <kind>] [--scope <name>] " +
  "| --pair <left-run-id> <right-run-id> " +
  "| --cross-target <kind-a> <kind-b>";

function resolveRunDirectory(argument: string) {
  return argument.includes("/") ? argument : join(ARTIFACT_ROOT, argument);
}

function parseArguments(argv: string[]) {
  const flags: {
    all: boolean;
    gate: boolean;
    crossTarget: [string, string] | undefined;
    intersect: boolean;
    target: string;
    scope: string | undefined;
  } = {
    all: false,
    gate: false,
    crossTarget: undefined,
    intersect: false,
    target: DEFAULT_TARGET_KIND,
    scope: undefined,
  };
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--all") flags.all = true;
    else if (argument === "--gate") flags.gate = true;
    else if (argument === "--intersect") flags.intersect = true;
    else if (argument === "--pair") {
      positional.push(argv[index + 1] ?? "", argv[index + 2] ?? "");
      index += 2;
    } else if (argument === "--cross-target") {
      flags.crossTarget = [argv[index + 1] ?? "", argv[index + 2] ?? ""];
      index += 2;
    } else if (argument === "--scope") {
      const scope = argv[index + 1];
      if (scope === undefined || !SCOPE_NAMES.includes(scope))
        throw new CompareUsageError("--scope needs a known mocked scope");
      flags.scope = scope;
      index += 1;
    } else if (argument === "--target") {
      flags.target = argv[index + 1] ?? "";
      index += 1;
    } else if (argument.startsWith("--")) {
      throw new CompareUsageError(`unknown flag ${argument}; ${USAGE}`);
    } else positional.push(argument);
  }
  if (positional.length !== 0 && positional.length !== 2) {
    throw new CompareUsageError(USAGE);
  }
  if (flags.scope !== undefined && positional.length > 0) {
    throw new CompareUsageError(
      "--scope selects automatic pairing; explicit pairs carry their own scope stamps",
    );
  }
  if (positional.some((argument) => argument === "")) {
    throw new CompareUsageError(USAGE);
  }
  if (flags.gate && flags.intersect) {
    throw new CompareUsageError(
      "a gate comparison covers the whole matrix; --intersect compares a subset",
    );
  }
  if (flags.crossTarget !== undefined) {
    if (positional.length > 0) {
      throw new CompareUsageError(
        `--cross-target pairs the newest replay of each target; do not name runs as well. ${USAGE}`,
      );
    }
    for (const kind of flags.crossTarget) {
      if (!MATRIX_TARGET_KINDS.includes(kind)) {
        throw new CompareUsageError(
          `--cross-target needs two of ${MATRIX_TARGET_KINDS.join(", ")}; ${USAGE}`,
        );
      }
    }
    if (flags.crossTarget[0] === flags.crossTarget[1]) {
      throw new CompareUsageError("--cross-target needs two different targets");
    }
  }
  try {
    assertMatrixTargetKind(flags.target);
  } catch (error) {
    throw new CompareUsageError(
      `${error instanceof Error ? error.message : String(error)}; ${USAGE}`,
    );
  }
  return { flags, positional };
}

/**
 * Pick the two run directories. With no arguments, the pair is the newest
 * kind-stamped record run and the newest kind-stamped mocked run of one
 * target (--target, default worker). With --cross-target, it is the newest
 * kind-stamped MOCKED run of each named target. There is deliberately no
 * recency-based fallback: guessing which unstamped run was the record can
 * pair two replays (or a live run) and report a parity that proves nothing.
 * Explicitly named runs still require current target and scope stamps.
 */
async function resolveRunPair(
  { flags, positional }: ReturnType<typeof parseArguments>,
  output: ComparatorOutput,
) {
  if (positional.length === 2) {
    return {
      explicit: true,
      leftDirectory: resolveRunDirectory(positional[0]),
      mode: "pair",
      rightDirectory: resolveRunDirectory(positional[1]),
    };
  }
  const runNames = await runDirectories();
  if (flags.crossTarget !== undefined) {
    const [leftKind, rightKind] = flags.crossTarget;
    const left = await newestRunsByKind(runNames, ARTIFACT_ROOT, {
      target: leftKind,
      scope: flags.scope,
    });
    const right = await newestRunsByKind(runNames, ARTIFACT_ROOT, {
      target: rightKind,
      scope: flags.scope,
    });
    const missing = [
      ...(left.mocked === undefined ? [leftKind] : []),
      ...(right.mocked === undefined ? [rightKind] : []),
    ];
    if (missing.length > 0) {
      throw new CompareUsageError(
        `no kind-stamped mocked run for ${missing.join(" or ")} under ${ARTIFACT_ROOT}; ` +
          "run pnpm integration:endpoint:mocked --target <kind> for each target first",
      );
    }
    output.log(
      `comparing ${leftKind}=${left.mocked} ${rightKind}=${right.mocked} (newest stamped replay of each target)`,
    );
    return {
      explicit: false,
      leftDirectory: join(ARTIFACT_ROOT, left.mocked),
      mode: "cross-target",
      rightDirectory: join(ARTIFACT_ROOT, right.mocked),
      targets: [leftKind, rightKind],
    };
  }
  const newest = await newestRunsByKind(runNames, ARTIFACT_ROOT, {
    target: flags.target,
    scope: flags.scope,
  });
  const missing = RUN_KINDS.filter((kind) => newest[kind] === undefined);
  if (missing.length > 0) {
    throw new CompareUsageError(
      `no kind-stamped ${missing.join(" or ")} run for the ${flags.target} target under ${ARTIFACT_ROOT}; ` +
        `run pnpm integration:mockgen --target ${flags.target} for a record run and ` +
        `pnpm integration:endpoint:mocked --target ${flags.target} for a replay run, ` +
        "or pass two run ids explicitly",
    );
  }
  output.log(
    `comparing record=${newest.record} replay=${newest.mocked} (newest stamped run of each kind for the ${flags.target} target)`,
  );
  return {
    explicit: false,
    leftDirectory: join(ARTIFACT_ROOT, newest.record),
    mode: "record-replay",
    rightDirectory: join(ARTIFACT_ROOT, newest.mocked),
    targets: [flags.target, flags.target],
  };
}

async function scopeForStamp(
  stampScope: RunScope | undefined,
  side: string,
  targetKind: string,
) {
  if (
    ["worker", "gateway"].includes(targetKind) &&
    stampScope?.slug_source !== "compiled-authority"
  ) {
    throw new CompareUsageError(
      "historical legacy target evidence requires its source revision; current targets are compiled",
    );
  }
  if (stampScope === undefined || !SCOPE_NAMES.includes(stampScope.name)) {
    throw new CompareUsageError(
      `the ${side} run's stamp names no known scope (${stampScope?.name}); re-run it with the current tooling`,
    );
  }
  const scope = await resolveScope(stampScope.name, {
    targetKind,
    ...stampedScopeOptions(stampScope),
  });
  if (scope.matrixHash !== stampScope.matrix_manifest_hash) {
    throw new CompareUsageError(
      `the ${side} run was stamped against a different matrix (hash ${stampScope.matrix_manifest_hash}); the matrix has changed since, so its cells cannot be compared — re-run it`,
    );
  }
  return scope;
}

function cellIndex(scope: Scope) {
  return new Map(scope.cells.map((cell) => [cell.id, cell]));
}

/**
 * The cell universe to compare, with each side's own scope (its families
 * and slug bindings). Both runs must be stamped with the same scope against
 * the current matrix; --intersect relaxes the same-name requirement to the
 * intersection of the two scopes for cross-scope debugging, loudly.
 * Unstamped and pre-scope runs are refused. A record/replay pair must have
 * driven the same target.
 */
async function comparisonCells(
  {
    intersect,
    leftDirectory,
    mode,
    rightDirectory,
  }: {
    intersect: boolean;
    leftDirectory: string;
    mode: string;
    rightDirectory: string;
  },
  output: ComparatorOutput,
) {
  const leftStamp = await runStamp(leftDirectory);
  const rightStamp = await runStamp(rightDirectory);
  for (const stamp of [leftStamp, rightStamp]) {
    const restarts = targetRestartLine(stamp);
    if (restarts !== undefined) output.log(restarts);
    const retries = stamp?.diagnostics?.proxy_post_retries;
    if (typeof retries === "number" && retries > 0)
      output.log(proxyPostRetryLine(stamp?.target, retries));
    const hangs = stamp?.diagnostics?.client_exit_hangs;
    if (typeof hangs === "number" && hangs > 0)
      output.log(clientExitHangLine(stamp?.target, hangs));
    const verdict = verdictLine(stamp);
    if (verdict !== undefined) output.log(verdict);
  }
  const stamps = [leftStamp, rightStamp];
  if (
    stamps.some(
      (stamp) =>
        ["worker", "gateway"].includes(stamp?.target ?? "worker") &&
        stamp?.scope?.slug_source !== "compiled-authority",
    )
  ) {
    throw new CompareUsageError(
      "historical legacy target evidence requires its source revision; current targets are compiled",
    );
  }
  if (leftStamp?.scope === undefined || rightStamp?.scope === undefined) {
    throw new CompareUsageError(
      "a run carries no current scope stamp; re-run it with current tooling",
    );
  }
  // Two named replays of different targets are a cross-target pair; only a
  // record run is tied to its own target.
  if (
    mode !== "cross-target" &&
    leftStamp.target !== rightStamp.target &&
    (leftStamp.kind !== "mocked" || rightStamp.kind !== "mocked")
  ) {
    throw new CompareUsageError(
      `the runs drove different targets (${leftStamp.target} and ${rightStamp.target}); ` +
        "record/replay parity is per target - use --cross-target to compare targets",
    );
  }
  const targets = [leftStamp.target, rightStamp.target];
  if (leftStamp.scope.name !== rightStamp.scope.name && !intersect) {
    throw new CompareUsageError(
      `the runs cover different scopes (left=${leftStamp.scope.name}, right=${rightStamp.scope.name}); ` +
        "comparing them as-is would prove a subset while reading as full parity. " +
        "Pass --intersect to compare their intersection deliberately",
    );
  }
  const leftScope = await scopeForStamp(
    leftStamp.scope,
    "left",
    leftStamp.target,
  );
  const rightScope = await scopeForStamp(
    rightStamp.scope,
    "right",
    rightStamp.target,
  );
  if (leftScope.matrixHash !== rightScope.matrixHash && !intersect) {
    throw new CompareUsageError(
      "the runs cover different matrix contracts; pass --intersect to compare only shared cell identities deliberately",
    );
  }
  if (leftScope.name === rightScope.name && !intersect) {
    return {
      cellIds: leftScope.cellIds,
      cells: cellIndex(leftScope),
      leftScope,
      name: leftScope.name,
      rightScope,
      stamps,
      targets,
    };
  }
  const rightCells = new Set(rightScope.cellIds);
  const cellIds = leftScope.cellIds.filter((cellId) => rightCells.has(cellId));
  const name = `${leftScope.name}∩${rightScope.name}`;
  output.log(
    `comparing the INTERSECTION of scopes ${leftScope.name} and ${rightScope.name}: ${cellIds.length} cells`,
  );
  return {
    cellIds,
    cells: cellIndex(leftScope),
    leftScope,
    name,
    rightScope,
    stamps,
    targets,
  };
}

function compiledSide(targetKind: string | undefined) {
  return (
    targetKind !== undefined &&
    TARGET_CAPABILITIES[assertMatrixTargetKind(targetKind)].runtime ===
      "compiled"
  );
}

/**
 * Why a comparison cannot stand as gate evidence: both runs must cover the
 * whole matrix (the `all` scope of one matrix), every compiled side must
 * come from a gate run (compiled authority only, unbound cells failing), no
 * compared cell may be a stand-in or unbound, and neither run may carry a
 * red verdict. Empty when it can.
 */
function gateRefusals({
  stamps,
  targets,
  bindingCells,
}: {
  stamps: (RunStamp | undefined)[];
  targets: (string | undefined)[];
  bindingCells: { standIn: number; unbound: number };
}) {
  const refusals: string[] = [];
  stamps.forEach((stamp, index) => {
    const target = targets[index];
    if (stamp?.scope?.name !== "all") {
      refusals.push(
        `the ${target} run covered the ${stamp?.scope?.name ?? "unknown"} scope, not all`,
      );
    }
    if (compiledSide(target) && stamp?.scope?.gate !== true) {
      refusals.push(`the ${target} run was not a gate run (pass --gate)`);
    }
    if (stamp?.verdict !== undefined) {
      refusals.push(`the ${target} run failed its own gate`);
    }
  });
  const hashes = new Set(
    stamps.map((stamp) => stamp?.scope?.matrix_manifest_hash),
  );
  if (hashes.size !== 1) {
    refusals.push("the runs were stamped against different matrices");
  }
  if (bindingCells.standIn > 0) {
    refusals.push(`${bindingCells.standIn} cells ran on stand-ins`);
  }
  if (bindingCells.unbound > 0) {
    refusals.push(`${bindingCells.unbound} cells have no compiled binding`);
  }
  return refusals;
}

async function main(argv: string[], output: ComparatorOutput) {
  const parsed = parseArguments(argv);
  const pair = await resolveRunPair(parsed, output);
  const {
    cellIds,
    cells: matrixCells,
    leftScope,
    name,
    rightScope,
    stamps,
    targets,
  } = await comparisonCells(
    {
      intersect: parsed.flags.intersect,
      leftDirectory: pair.leftDirectory,
      mode: pair.mode,
      rightDirectory: pair.rightDirectory,
    },
    output,
  );
  const [leftTarget, rightTarget] = pair.targets ?? targets;
  // Two targets replaying the same fixtures have no live variance to
  // excuse (compareCell tolerates a record flake only within one target);
  // an explicit pair is a record/replay pair unless its stamps say
  // otherwise.
  const crossTarget =
    pair.mode === "cross-target" ||
    (leftTarget !== undefined &&
      rightTarget !== undefined &&
      leftTarget !== rightTarget);

  const left = await scopeDispositions(
    pair.leftDirectory,
    cellIds,
    leftScope.targetKind,
    leftScope.fidelityRules,
    leftScope.parityExceptions,
  );
  const right = await scopeDispositions(
    pair.rightDirectory,
    cellIds,
    rightScope.targetKind,
    rightScope.fidelityRules,
    rightScope.parityExceptions,
  );
  // A record run never skips a cell as debt; only replays may.
  const leftDebt = await replayCoverageDebt(
    pair.leftDirectory,
    leftScope,
    crossTarget,
  );
  const rightDebt = await replayCoverageDebt(
    pair.rightDirectory,
    rightScope,
    true,
  );
  const leftRoutes = crossTarget
    ? await scopeRoutes(pair.leftDirectory, cellIds)
    : undefined;
  const rightRoutes = crossTarget
    ? await scopeRoutes(pair.rightDirectory, cellIds)
    : undefined;

  const counts: Record<string, number> = {};
  const routeCounts: Record<string, number> = {};
  const bindingCells = { standIn: 0, unbound: 0 };
  const cells: ParityCell[] = [];
  for (const cellId of cellIds) {
    const record = compareCell({
      cellId,
      cell: matrixCells.get(cellId),
      left: {
        scope: leftScope,
        target: leftTarget,
        disposition: left[cellId],
        coverageDebt: leftDebt.has(cellId),
        ...(leftRoutes === undefined ? {} : { routes: leftRoutes[cellId] }),
      },
      right: {
        scope: rightScope,
        target: rightTarget,
        disposition: right[cellId],
        coverageDebt: rightDebt.has(cellId),
        ...(rightRoutes === undefined ? {} : { routes: rightRoutes[cellId] }),
      },
      crossTarget,
      bindingCells,
      routeCounts,
    });
    counts[record.class] = (counts[record.class] ?? 0) + 1;
    cells.push(record);
  }

  // Per-cell RECORD_FLAKE is legitimate, but more of them than the record
  // gate itself tolerates cannot be model variance - the record run under
  // comparison failed its own budget and must not pass parity here.
  const flakes = cells.filter((cell) => cell.class === "RECORD_FLAKE");
  const flakeBudget = recordFlakeBudget(leftScope.name);
  if (flakes.length > flakeBudget) {
    for (const cell of flakes) cell.allowed = false;
    output.error(
      `${flakes.length} RECORD_FLAKE cells exceed the ${leftScope.name} record flake budget (${flakeBudget}); treating them as differences`,
    );
  }
  const forbidden = cells.filter((cell) => !cell.allowed);
  const label = crossTarget
    ? `${leftTarget} vs ${rightTarget}`
    : `record vs replay (${leftTarget ?? DEFAULT_TARGET_KIND})`;
  const tally = (entries: Record<string, number>) =>
    Object.entries(entries)
      .sort()
      .map(([parityClass, count]) => `${parityClass}=${count}`)
      .join(" ");
  output.log(
    `parity over ${cellIds.length} ${name} cells, ${label}: ${tally(counts)}`,
  );
  if (crossTarget) {
    output.log(`route parity: ${tally(routeCounts)}`);
    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (summary) {
      await appendFile(
        summary,
        [`### ${name} route parity, ${label}`, "", tally(routeCounts), ""].join(
          "\n",
        ),
      );
    }
  }
  const listed = (cell: (typeof cells)[number]) =>
    parsed.flags.all || !cell.allowed;
  for (const cell of cells) {
    if (!listed(cell)) continue;
    output.log(
      `  ${cell.class}${cell.route === undefined ? "" : ` ${cell.route.class}`} ${cell.cell_id}`,
    );
    output.log(`    left:  ${describeDisposition(cell.left ?? undefined)}`);
    output.log(`    right: ${describeDisposition(cell.right ?? undefined)}`);
    for (const side of ["left", "right"] as const) {
      const binding = cell.bindings?.[side];
      if (binding !== undefined) {
        output.log(
          `    ${side} binding: ${binding.kind}${"request_model" in binding ? ` ${binding.request_model}` : ""}`,
        );
      }
    }
    if (cell.route !== undefined) {
      output.log(
        `    routes: ${cell.route.left.join(",") || "<none>"} | ${cell.route.right.join(",") || "<none>"}`,
      );
    }
  }
  if (bindingCells.standIn > 0) {
    output.log(
      `stand-in cells: ${bindingCells.standIn} (they exercise a compiled stand-in model, never aa/* addressing, and are not gate evidence)`,
    );
  }
  const refusals = parsed.flags.gate
    ? gateRefusals({ stamps, targets: [leftTarget, rightTarget], bindingCells })
    : [];

  const parityPath = join(
    pair.rightDirectory,
    crossTarget ? `parity.${leftTarget}-vs-${rightTarget}.json` : "parity.json",
  );
  await writeFile(
    parityPath,
    `${JSON.stringify(
      {
        cells,
        counts,
        gate: parsed.flags.gate
          ? {
              passed: refusals.length === 0 && forbidden.length === 0,
              refusals,
            }
          : null,
        left_run: pair.leftDirectory,
        left_target: leftTarget ?? null,
        mode: crossTarget ? "cross-target" : "record-replay",
        // Record/replay pairs keep their historical field names.
        record_run: pair.leftDirectory,
        replay_run: pair.rightDirectory,
        right_run: pair.rightDirectory,
        right_target: rightTarget ?? null,
        ...(crossTarget ? { route_counts: routeCounts } : {}),
        schema: PARITY_SCHEMA,
        scope: name,
        stand_in_cells: bindingCells.standIn,
        unbound_cells: bindingCells.unbound,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  output.log(`parity written to ${parityPath}`);

  for (const refusal of refusals) output.error(`gate: ${refusal}`);
  if (forbidden.length > 0) {
    output.error(
      `${forbidden.length} cell(s) fall outside the allowed parity classes`,
    );
    return 1;
  }
  if (refusals.length > 0) {
    output.error("the comparison is not gate evidence");
    return 1;
  }
  output.log(
    crossTarget
      ? `${leftTarget} and ${rightTarget} dispositions match`
      : "record and replay dispositions match",
  );
  return 0;
}

/**
 * Compare two runs; the result is the command's exit code. The comparison
 * prints to `output`, the console unless a caller collects it.
 */
export async function compareRuns(
  argv: string[],
  output: ComparatorOutput = console,
): Promise<number> {
  try {
    return await main(argv, output);
  } catch (error) {
    if (error instanceof CompareUsageError) {
      output.error(String(error.message));
      return 2;
    }
    throw error;
  }
}

if (isInvokedAsMain(import.meta.url)) {
  process.exit(await compareRuns(process.argv.slice(2)));
}
