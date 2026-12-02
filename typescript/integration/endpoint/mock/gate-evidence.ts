/**
 * The removal gate's mocked evidence: which runs and comparisons it takes,
 * how each is summarized, and the rules that must all hold for it to pass.
 * Every rule needs positive evidence: a rule with nothing to judge fails.
 * Everything here is pure; `run-gate.ts` runs the steps and reads the
 * artifacts.
 */

import { join } from "node:path";

import {
  policyTargetKind,
  TARGET_CAPABILITIES,
  assertMatrixTargetKind,
} from "../targets/capabilities.ts";

import { COMPILED_PINNED_CELLS } from "./scope.ts";

import { dispositionAccepted } from "../report/classify.ts";
import {
  credentialSecrets,
  writeJson,
  writeText,
} from "../report/evidence-store.ts";
import type { ParityException } from "./scope.ts";
import type { TargetKind } from "../targets/types.ts";
import type { CellRecord } from "./policy-records.ts";

export type GateStep = {
  id: string;
  target: string;
  scope: "all" | "fault" | "cells" | "pinned-live";
  runtime: "compiled";
  /** A `cells` step's listed cells. */
  cellIds?: readonly string[];
  /** The cell order the run starts its cells in; the matrix order when absent. */
  schedule?: "reversed";
};
export type GateCompare = {
  id: string;
  description: string;
  left: string;
  right: string;
};
/** One in-scope cell of a run, as the run's artifacts left it. */
export type GateRunCell = {
  cell_id: string;
  /** Undefined when the run left the cell without a disposition. */
  disposition: { green: boolean; outcome: string } | undefined;
  family: ReadonlySet<string>;
  /** The cell's attempt row; undefined when the run wrote none. */
  row:
    | {
        evidence_level?: string;
        fidelity_header?: string;
        gateway_attempted?: boolean;
        replay_fallback?: unknown[];
        model_group_admission_join?: { outcome?: string };
        slug_binding?: string;
        target_runtime?: string;
        serving_routes?: { deployment?: string }[];
        classification?: string;
        reason?: string;
        client_seed?: { reseeds?: number };
        parity_exception?: { approved_by: string; matched: boolean };
      }
    | undefined;
};
/**
 * What a run's replay double did: how many provider exchanges it served,
 * the least the scope needs, and its record of cells served another
 * model's recording (absent when the run wrote none).
 */
export type GateReplayRecord = {
  exchanges: number | null;
  minimum_exchanges: number;
  fallbacks: { exposed: number; served: number; unattributed: number } | null;
  /**
   * Requests the served recording could not answer as the provider would,
   * or null when the run wrote no record of them. A mismatch an approved
   * replay exemption names is counted apart, in `exempted_mismatches`.
   */
  mismatches: number | null;
  exempted_mismatches: number;
};

/** One request the double's recording could not answer as the provider would. */
export type ReplayMismatch = {
  fixture: string;
  reason: string;
  requestedModel: string;
};

/** Every recorded replay mismatch fails; missing evidence stays missing. */
function countReplayMismatches(recorded: unknown) {
  if (!Array.isArray(recorded)) return { mismatches: null, exempted: 0 };
  return { mismatches: recorded.length, exempted: 0 };
}
export type GateRunRecord = {
  step: string;
  target: string;
  scope: string;
  runtime: "compiled";
  run_id: string | null;
  exit_code: number | null;
  stamped: boolean;
  provenance_errors: string[];
  cells: number;
  excluded: { pinned: string[]; gateway_variant_limited: string[] };
  outcomes: Record<string, number>;
  missing_cells: string[];
  unrecorded_cells: string[];
  failing_cells: { cell_id: string; outcome: string }[];
  /**
   * Cells the target left unrun because it does not offer the cell's own
   * slug: an expected discovery failure naming that slug.
   */
  unavailable_slug_cells: string[];
  /** Cells the target refused, as expected, rather than serve. */
  fidelity_rejection_cells: string[];
  compiled_rows: number;
  sealed_cells: number;
  stand_in_cells: number;
  unbound_cells: number;
  /**
   * The gateway's fidelity-header finding over the cells that reached the
   * gateway; `not_reached` counts the rest, which carry no finding.
   */
  fidelity: {
    honoured: number;
    ignored: number;
    inconclusive: number;
    unrecorded: number;
    not_reached: number;
  };
  replay: GateReplayRecord;
  replay_fallback_cells: number;
  /**
   * ModelGroup cells whose admission join stopped on a served request with
   * no admission record, so each kept its whole predicted fallback.
   */
  admission_join_errors: string[];
  member_unproven_cells: number;
  /**
   * Cells that passed only after their client re-seeded a lost session.
   * Informational: they count as the pass they are, and never gate.
   */
  passed_after_reseed: { cell_id: string; reseeds: number }[];
  /**
   * Cells an approved parity exception names, whether the row matched it,
   * and whether compiled served the cell instead (a pass in family).
   */
  parity_exceptions: { cell_id: string; matched: boolean; served?: boolean }[];
  /** The client versions the run recorded, by client. */
  client_versions: Record<string, string>;
};
export type GateCompareRecord = {
  id: string;
  description: string;
  left: string;
  right: string;
  ran: boolean;
  skipped_reason: string | null;
  exit_code: number | null;
  passed: boolean;
  compared_cells: number;
  counts: Record<string, number>;
  refusals: string[];
  provenance_errors: string[];
  failing_cells: { cell_id: string; class: string }[];
};
export type GateRule = {
  id: string;
  description: string;
  passed: boolean;
  judged: number;
  details: string[];
};
export type GateIdentity = {
  commit: string;
  worktree_dirty: boolean;
  worktree_diff_sha256: string | null;
};
/** The gitignored builds a run executes: the gateway dist and the Worker's packed packages. */
export type GateBuildIdentity = {
  gateway_dist_sha256: string | null;
  worker_packages_sha256: string | null;
};
/**
 * One approved parity exception as the gate saw it: what legacy did, the
 * refusal compiled must give, who approved it, and each compiled run it
 * applies to. A run on another client version is a warning, never a failure.
 */
export type GateParityExceptionRecord = {
  cell_id: string;
  targets: string[];
  legacy_outcome: string;
  compiled_outcome: {
    public_error_code: string;
    refused_paths: string[];
    degradation_codes?: string[];
    public_reason?: string;
    served_classification?: string;
  };
  client_version: string;
  approved_by: string;
  approved_on: string;
  revisit_when: string;
  reason: string;
  runs: {
    step: string;
    status:
      | "matched"
      | "not produced"
      | "not reproduced: compiled served it"
      | "not run";
    client_version: string | null;
    version_warning: boolean;
  }[];
};
/**
 * A pin the gate excludes without re-running it: which list holds it, where,
 * why, and since when it has gone unjudged.
 */
export type GateUnauditedPin = {
  list: string;
  cell_id: string;
  targets: string[];
  reason: string;
  evidence: string;
  since: string;
};
export type GateEvidence = {
  schema: "gate-evidence.v3";
  mode: "mocked" | "live";
  generated_at: string;
  identity: GateIdentity;
  build: GateBuildIdentity;
  matrix_manifest_hash: string;
  runs: GateRunRecord[];
  compares: GateCompareRecord[];
  rules: GateRule[];
  unaudited_pins: GateUnauditedPin[];
  parity_exceptions: GateParityExceptionRecord[];
  result: "PASS" | "FAIL";
};

/** Gateway variants prove their matrix and failover behavior directly. */
const MOCKED_GATE_STEPS: readonly GateStep[] = Object.freeze([
  {
    id: "compiled-gateway-all",
    target: "gateway",
    scope: "all",
    runtime: "compiled",
  },
  {
    id: "compiled-gateway-fault",
    target: "gateway",
    scope: "fault",
    runtime: "compiled",
  },
  {
    id: "compiled-worker-all",
    target: "worker",
    scope: "all",
    runtime: "compiled",
  },
  {
    id: "compiled-worker-fault",
    target: "worker",
    scope: "fault",
    runtime: "compiled",
  },
]);
const MOCKED_GATE_COMPARES: readonly GateCompare[] = Object.freeze([
  {
    id: "compiled-agreement",
    description: "compiled Worker and gateway agree cell for cell",
    left: "compiled-worker-all",
    right: "compiled-gateway-all",
  },
]);

/**
 * The mocked replay a step asks for, as the environment of the replay scope
 * entry (`replaySelectionFrom` in replay/register.ts): one target, the step's scope, bound as a gate run.
 */
function mockedStepEnvironment(step: GateStep): Record<string, string> {
  return {
    AA_ROUTER_REPLAY_SCOPE: step.scope,
    AA_ROUTER_REPLAY_TARGETS: step.target,
    AA_ROUTER_REPLAY_GATE: "1",
    ...(step.schedule === undefined
      ? {}
      : { AA_ROUTER_REPLAY_ORDER: step.schedule }),
  };
}

/**
 * Parity classes that compare nothing because the cell went unrun on a side.
 */
const UNCOMPARED_CLASSES: ReadonlySet<string> = new Set([
  "PINNED",
  "GATEWAY_VARIANT_LIMITED",
]);

/** The cells a comparison actually compared: every class but the reported-only. */
function comparedCells(counts: Readonly<Record<string, number>>) {
  return Object.entries(counts)
    .filter(([parityClass]) => !UNCOMPARED_CLASSES.has(parityClass))
    .reduce((sum, [, count]) => sum + count, 0);
}

const LISTED = 12;
const RUN_LINE =
  /^(mocked|record) run \(target ([^,]+), scope ([^)]+)\): (\S+)$/gmu;

function listed(items: readonly string[]) {
  return items.length <= LISTED
    ? [...items]
    : [...items.slice(0, LISTED), `and ${items.length - LISTED} more`];
}

/**
 * The run a step's output names: the last run line of the step's own kind,
 * target and scope, so a line another run printed is never taken for it.
 */
function lastRunId(
  output: string,
  { kind, step }: { kind: "mocked" | "record"; step: GateStep },
) {
  return (
    [...output.matchAll(RUN_LINE)]
      .filter(
        ([, lineKind, target, scope]) =>
          lineKind === kind && target === step.target && scope === step.scope,
      )
      .at(-1)?.[4] ?? null
  );
}

/**
 * Why a run cannot be this step's: its directory predates the step, or its
 * stamp names another kind, target, scope or gate mode.
 */
function runProvenanceErrors({
  step,
  kind,
  gate,
  preexisting,
  stamp,
}: {
  step: GateStep;
  kind: "mocked" | "record";
  gate: boolean;
  preexisting: boolean;
  stamp:
    | {
        kind?: string;
        target?: string;
        scope?: {
          name?: string;
          gate?: boolean;
          cell_order?: string;
        };
      }
    | undefined;
}) {
  const errors: string[] = [];
  if (preexisting) {
    errors.push(`${step.id}: its run directory existed before the step ran`);
  }
  if (stamp === undefined) return errors;
  if (stamp.kind !== kind) {
    errors.push(`${step.id}: stamped ${stamp.kind}, not ${kind}`);
  }
  if (stamp.target !== step.target) {
    errors.push(`${step.id}: stamped for ${stamp.target}, not ${step.target}`);
  }
  if (stamp.scope?.name !== step.scope) {
    errors.push(
      `${step.id}: stamped with scope ${stamp.scope?.name}, not ${step.scope}`,
    );
  }
  if ((stamp.scope?.cell_order ?? "matrix") !== (step.schedule ?? "matrix")) {
    errors.push(
      `${step.id}: stamped with cell order ${stamp.scope?.cell_order ?? "matrix"}, not ${step.schedule ?? "matrix"}`,
    );
  }
  if ((stamp.scope?.gate === true) !== gate) {
    errors.push(
      `${step.id}: ${gate ? "not stamped as a gate run" : "stamped as a gate run"}`,
    );
  }
  return errors;
}

/** Why a parity document is not the comparison of the requested runs. */
function compareProvenanceErrors({
  leftRun,
  rightRun,
  parity,
}: {
  leftRun: string;
  rightRun: string;
  parity: { left_run?: string; right_run?: string } | undefined;
}) {
  if (parity === undefined) return ["the comparator wrote no parity document"];
  const name = (path: string | undefined) => path?.split(/[\\/]/u).at(-1);
  return [
    ...(name(parity.left_run) === leftRun
      ? []
      : [
          `the parity document's left run is ${parity.left_run}, not ${leftRun}`,
        ]),
    ...(name(parity.right_run) === rightRun
      ? []
      : [
          `the parity document's right run is ${parity.right_run}, not ${rightRun}`,
        ]),
  ];
}

/** One run's cells reduced to what the gate reads. */
function summarizeRun({
  step,
  runId,
  exitCode,
  stamped,
  cells,
  excluded = { pinned: [], gateway_variant_limited: [] },
  replay = {
    exchanges: null,
    minimum_exchanges: 0,
    fallbacks: null,
    mismatches: null,
    exempted_mismatches: 0,
  },
  provenanceErrors = [],
  clientVersions = {},
}: {
  step: GateStep;
  runId: string | null;
  exitCode: number | null;
  stamped: boolean;
  cells: readonly GateRunCell[];
  clientVersions?: Record<string, string>;
  excluded?: { pinned: string[]; gateway_variant_limited: string[] };
  replay?: GateReplayRecord;
  provenanceErrors?: string[];
}): GateRunRecord {
  const outcomes: Record<string, number> = {};
  const missing: string[] = [];
  const unrecorded: string[] = [];
  const failing: { cell_id: string; outcome: string }[] = [];
  const unavailableSlug: string[] = [];
  const fidelityRejections: string[] = [];
  const fidelity = {
    honoured: 0,
    ignored: 0,
    inconclusive: 0,
    unrecorded: 0,
    not_reached: 0,
  };
  let compiledRows = 0;
  let sealed = 0;
  let standIns = 0;
  let unbound = 0;
  let fallbacks = 0;
  const joinErrors: string[] = [];
  let unproven = 0;
  const reseeded: { cell_id: string; reseeds: number }[] = [];
  const excepted: { cell_id: string; matched: boolean; served: boolean }[] = [];
  for (const cell of cells) {
    const { row } = cell;
    if (row?.parity_exception !== undefined) {
      excepted.push({
        cell_id: cell.cell_id,
        matched: row.parity_exception.matched,
        served:
          row.classification === "pass" &&
          cell.disposition !== undefined &&
          dispositionAccepted(cell.disposition, cell.family),
      });
    }
    const reseeds = row?.client_seed?.reseeds ?? 0;
    if (row?.classification === "pass" && reseeds > 0) {
      reseeded.push({ cell_id: cell.cell_id, reseeds });
    }
    if (row === undefined) unrecorded.push(cell.cell_id);
    if (row?.target_runtime === "compiled") compiledRows += 1;
    if (row?.target_runtime === "compiled" && row.slug_binding === "sealed") {
      sealed += 1;
    }
    if (row?.slug_binding === "stand-in") standIns += 1;
    if (row?.slug_binding === "unbound") unbound += 1;
    // Only positive evidence that the row reached the gateway counts.
    if (row?.gateway_attempted !== true) fidelity.not_reached += 1;
    else if (row.fidelity_header === "honoured") fidelity.honoured += 1;
    else if (row.fidelity_header === "ignored") fidelity.ignored += 1;
    else if (row.fidelity_header === "inconclusive") {
      fidelity.inconclusive += 1;
    } else fidelity.unrecorded += 1;
    if ((row?.replay_fallback?.length ?? 0) > 0) fallbacks += 1;
    if (row?.model_group_admission_join?.outcome === "error") {
      joinErrors.push(cell.cell_id);
    }
    if (row?.evidence_level === "member-unproven") unproven += 1;
    if (cell.disposition === undefined) {
      missing.push(cell.cell_id);
      continue;
    }
    const { outcome } = cell.disposition;
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
    if (
      outcome === "expected_target_limitation" &&
      row?.classification === "gateway_model_discovery_failure" &&
      row.reason ===
        `${cell.cell_id.split("::")[3]} is unavailable at the configured endpoint`
    ) {
      unavailableSlug.push(cell.cell_id);
    }
    if (cell.disposition.green && outcome === "expected_fidelity_rejection") {
      fidelityRejections.push(cell.cell_id);
    }
    if (!dispositionAccepted(cell.disposition, cell.family)) {
      failing.push({ cell_id: cell.cell_id, outcome });
    }
  }
  return {
    step: step.id,
    target: step.target,
    scope: step.scope,
    runtime: step.runtime,
    run_id: runId,
    exit_code: exitCode,
    stamped,
    provenance_errors: provenanceErrors,
    cells: cells.length,
    excluded,
    outcomes,
    missing_cells: missing,
    unrecorded_cells: unrecorded,
    failing_cells: failing,
    unavailable_slug_cells: unavailableSlug,
    fidelity_rejection_cells: fidelityRejections,
    compiled_rows: compiledRows,
    sealed_cells: sealed,
    stand_in_cells: standIns,
    unbound_cells: unbound,
    fidelity,
    replay,
    replay_fallback_cells: fallbacks,
    admission_join_errors: joinErrors,
    member_unproven_cells: unproven,
    passed_after_reseed: reseeded,
    parity_exceptions: excepted,
    client_versions: clientVersions,
  };
}

/** The key a run's client-versions record files a cell's client under. */
function clientVersionKey(cellId: string) {
  const client = cellId.split("::")[1] ?? "";
  return client.startsWith("stirrup")
    ? "stirrup"
    : client.replace(/-cli$/u, "");
}

/**
 * Each approved parity exception against the compiled runs it applies to:
 * matched, not produced (the row was not that refusal), or not run. With
 * `servedIsInformation` (the live gate only), a row compiled served instead
 * is not reproduced rather than not produced, and no rule fails on it.
 */
function parityExceptionRecords(
  exceptions: readonly ParityException[],
  runs: readonly GateRunRecord[],
  steps: readonly GateStep[] = MOCKED_GATE_STEPS,
  { servedIsInformation = false }: { servedIsInformation?: boolean } = {},
): GateParityExceptionRecord[] {
  return exceptions.map((exception) => ({
    cell_id: exception.cellId,
    targets: [...exception.targets],
    legacy_outcome: exception.legacyOutcome,
    compiled_outcome: {
      public_error_code: exception.compiledOutcome.publicErrorCode,
      refused_paths: [...exception.compiledOutcome.refusedPaths],
      ...(exception.compiledOutcome.degradationCodes === undefined
        ? {}
        : {
            degradation_codes: [...exception.compiledOutcome.degradationCodes],
          }),
      ...(exception.compiledOutcome.publicReason === undefined
        ? {}
        : { public_reason: exception.compiledOutcome.publicReason }),
      ...(exception.compiledOutcome.servedClassification === undefined
        ? {}
        : {
            served_classification:
              exception.compiledOutcome.servedClassification,
          }),
    },
    client_version: exception.clientVersion,
    approved_by: exception.approvedBy,
    approved_on: exception.approvedOn,
    revisit_when: exception.revisitWhen,
    reason: exception.reason,
    runs: steps
      .filter((step) =>
        exception.targets.includes(
          policyTargetKind(step.target) as (typeof exception.targets)[number],
        ),
      )
      .map((step) => {
        const run = runs.find((entry) => entry.step === step.id);
        const seen = run?.parity_exceptions.find(
          (entry) => entry.cell_id === exception.cellId,
        );
        const version =
          run?.client_versions[clientVersionKey(exception.cellId)] ?? null;
        return {
          step: step.id,
          status:
            seen === undefined
              ? ("not run" as const)
              : seen.matched
                ? ("matched" as const)
                : servedIsInformation && seen.served === true
                  ? ("not reproduced: compiled served it" as const)
                  : ("not produced" as const),
          client_version: version,
          version_warning:
            version !== null &&
            clientVersionText(version) !==
              clientVersionText(exception.clientVersion),
        };
      }),
  }));
}

/**
 * A client's version as it names it, without the trailing full stop or
 * whitespace some print (Copilot: "GitHub Copilot CLI 1.0.82.").
 */
function clientVersionText(version: string) {
  return version.trim().replace(/\.+$/u, "");
}

/** One comparison, from the comparator's exit and its parity document. */
function summarizeCompare({
  compare,
  exitCode,
  parity,
  skippedReason = null,
  provenanceErrors = [],
}: {
  compare: GateCompare;
  exitCode: number | null;
  parity:
    | {
        counts?: Record<string, number>;
        gate?: { passed?: boolean; refusals?: string[] } | null;
        cells?: { cell_id: string; class: string; allowed: boolean }[];
      }
    | undefined;
  skippedReason?: string | null;
  provenanceErrors?: string[];
}): GateCompareRecord {
  const counts = parity?.counts ?? {};
  const compared = comparedCells(counts);
  return {
    id: compare.id,
    description: compare.description,
    left: compare.left,
    right: compare.right,
    ran: skippedReason === null,
    skipped_reason: skippedReason,
    exit_code: exitCode,
    passed:
      skippedReason === null &&
      exitCode === 0 &&
      parity?.gate?.passed === true &&
      compared > 0 &&
      provenanceErrors.length === 0,
    compared_cells: compared,
    counts,
    refusals: parity?.gate?.refusals ?? [],
    provenance_errors: provenanceErrors,
    failing_cells: (parity?.cells ?? [])
      .filter((cell) => !cell.allowed)
      .map((cell) => ({ cell_id: cell.cell_id, class: cell.class })),
  };
}

/** A rule holds only when it judged something and found nothing wrong. */
function rule(
  id: string,
  description: string,
  details: string[],
  judged: number,
): GateRule {
  const reasons = judged > 0 ? details : [...details, "nothing to judge"];
  return {
    id,
    description,
    passed: reasons.length === 0,
    judged,
    details: reasons,
  };
}

type RunVerdict = { judged: number; details: string[] };

/**
 * Reads `runs` for the given steps: each absent run is a reason, and each
 * present one adds what `judge` counted and listed. Each run must bring
 * something to judge; another run's cannot stand in for it.
 */
function acrossRuns(
  runs: readonly GateRunRecord[],
  selected: readonly Pick<GateStep, "id">[],
  judge: (record: GateRunRecord) => RunVerdict,
): RunVerdict {
  let judged = 0;
  const details: string[] = [];
  for (const step of selected) {
    const record = runs.find((entry) => entry.step === step.id);
    if (record === undefined || record.run_id === null) {
      details.push(`${step.id} left no run`);
      continue;
    }
    const verdict = judge(record);
    judged += verdict.judged;
    details.push(...verdict.details);
    if (verdict.judged === 0) details.push(`${step.id} has nothing to judge`);
  }
  return { judged, details };
}

/**
 * One comparison as a rule, for the mocked compares and the live joins
 * alike: it holds only when the comparison ran, compared something and
 * passed. A compiled cell an approved exception names that did not give the
 * exact refusal fails here in its own words, never as plain parity.
 */
function compareRule(
  compare: GateCompare,
  record: GateCompareRecord | undefined,
  parityExceptions: readonly GateParityExceptionRecord[],
): GateRule {
  if (record === undefined) {
    return rule(
      compare.id,
      compare.description,
      ["the comparison did not run"],
      0,
    );
  }
  const details = record.passed
    ? []
    : [
        ...(record.skipped_reason === null
          ? []
          : [`not run: ${record.skipped_reason}`]),
        ...record.provenance_errors,
        ...record.refusals.map((refusal) => `refused: ${refusal}`),
        ...listed(
          record.failing_cells.map((cell) => `${cell.class} ${cell.cell_id}`),
        ),
        ...(record.ran &&
        record.refusals.length === 0 &&
        record.failing_cells.length === 0 &&
        record.provenance_errors.length === 0
          ? [
              record.exit_code === null
                ? `the comparison did not pass over ${record.compared_cells} compared cells`
                : `the comparator exited ${record.exit_code}`,
            ]
          : []),
      ];
  const unproduced = parityExceptions.flatMap((exception) =>
    exception.runs
      .filter(
        (run) =>
          run.status === "not produced" &&
          [compare.left, compare.right].includes(run.step),
      )
      .map(
        (run) =>
          `approved parity exception not produced on ${run.step}: ${exception.cell_id}`,
      ),
  );
  return rule(
    compare.id,
    compare.description,
    [...unproduced, ...details],
    record.compared_cells,
  );
}

/** Every compiled cell addresses a sealed aa/* id through compiled authority. */
function compiledBindingsRule(
  runs: readonly GateRunRecord[],
  compiled: readonly Pick<GateStep, "id">[],
): GateRule {
  const verdict = acrossRuns(runs, compiled, (record) => ({
    judged: record.cells,
    details:
      record.sealed_cells === record.cells
        ? []
        : [
            `${record.step}: ${record.sealed_cells} of ${record.cells} cells address a sealed aa/* id (${record.stand_in_cells} stand-in, ${record.unbound_cells} unbound, ${record.cells - record.compiled_rows} without a compiled row)`,
          ],
  }));
  return rule(
    "compiled-bindings",
    "every compiled cell addresses a sealed aa/* id through compiled authority",
    verdict.details,
    verdict.judged,
  );
}

/** The cells of a run that reached the gateway, whatever the gateway's finding. */
function reachedGateway(fidelity: GateRunRecord["fidelity"]) {
  return (
    fidelity.honoured +
    fidelity.ignored +
    fidelity.inconclusive +
    fidelity.unrecorded
  );
}

/**
 * The gateway's fidelity-header finding, judged over the cells that reached
 * the gateway. A run's preflight stamps the finding on every compiled row, so
 * a row that never reached the gateway is no evidence the header applied to
 * it, and a run where none did has nothing to judge.
 */
function fidelityHeaderRule(
  runs: readonly GateRunRecord[],
  compiled: readonly Pick<GateStep, "id">[],
): GateRule {
  const verdict = acrossRuns(runs, compiled, (record) => {
    const reached = reachedGateway(record.fidelity);
    return {
      judged: reached,
      details:
        record.fidelity.honoured === reached
          ? []
          : [
              `${record.step}: ${record.fidelity.honoured} of the ${reached} cells that reached the gateway ran on one that applies the header (${record.fidelity.ignored} ignored, ${record.fidelity.inconclusive} inconclusive, ${record.fidelity.unrecorded} without a finding)`,
            ],
    };
  });
  return rule(
    "fidelity-header-honoured",
    "every compiled cell that reached its gateway ran on a gateway that applies the caller's x-tokedex-fidelity-policy",
    verdict.details,
    verdict.judged,
  );
}

/**
 * No compiled cell is pinned or gateway-variant-limited out of its run, except a
 * pin excluded on both runtimes: unjudged on either, it is not a compiled
 * regression.
 */
function compiledExclusionsRule(
  runs: readonly GateRunRecord[],
  compiled: readonly Pick<GateStep, "id">[],
  pinnedCells = COMPILED_PINNED_CELLS,
): GateRule {
  const verdict = acrossRuns(runs, compiled, (record) => {
    const expected = pinnedCells
      .filter((pin) =>
        pin.targets.includes(policyTargetKind(record.target) as TargetKind),
      )
      .map((pin) => pin.cellId);
    const unknown = record.excluded.pinned.filter(
      (id) => !expected.includes(id),
    );
    return {
      judged: 1,
      details: [
        ...unknown.map(
          (id) => `${record.step}: unreviewed excluded cell ${id}`,
        ),
        ...record.excluded.gateway_variant_limited.map(
          (id) => `${record.step}: gateway-variant-limited cell ${id}`,
        ),
      ],
    };
  });
  return rule(
    "compiled-exclusions",
    "only reviewed compiled pins may be excluded; every exclusion remains reported",
    verdict.details,
    verdict.judged,
  );
}

/**
 * The gate rules. Each counts what it judged and lists why it fails; it
 * holds only with something judged and nothing listed. A run that is
 * missing fails every rule that reads it.
 */
function gateRules({
  steps = MOCKED_GATE_STEPS,
  compares = MOCKED_GATE_COMPARES,
  runs,
  compareRecords,
  parityExceptions = [],
  pinnedCells = COMPILED_PINNED_CELLS,
}: {
  steps?: readonly GateStep[];
  compares?: readonly GateCompare[];
  runs: readonly GateRunRecord[];
  compareRecords: readonly GateCompareRecord[];
  parityExceptions?: readonly GateParityExceptionRecord[];
  pinnedCells?: readonly CellRecord[];
}): GateRule[] {
  const across = (
    selected: readonly GateStep[],
    judge: (record: GateRunRecord) => RunVerdict,
  ) => acrossRuns(runs, selected, judge);
  const compiled = steps;
  const compiledMatrix = compiled.filter((step) => step.scope === "all");

  const complete = across(steps, (record) => ({
    judged: 1,
    details: [
      ...record.provenance_errors,
      ...(record.stamped ? [] : [`${record.step} is unstamped`]),
      ...(record.exit_code === 0
        ? []
        : [`${record.step} exited ${record.exit_code}`]),
      ...(record.missing_cells.length === 0
        ? []
        : [
            `${record.step} left ${record.missing_cells.length} cells without a disposition`,
          ]),
      ...(record.unrecorded_cells.length === 0
        ? []
        : [
            `${record.step} left ${record.unrecorded_cells.length} cells without an attempt row`,
          ]),
    ],
  }));
  const expectations = across(compiledMatrix, (record) => ({
    judged: record.cells,
    details: [
      ...(record.stamped ? [] : [`${record.step} is unstamped`]),
      ...listed(
        record.failing_cells.map(
          (cell) => `${record.step}: ${cell.cell_id} (${cell.outcome})`,
        ),
      ),
    ],
  }));
  const replay = across(compiledMatrix, (record) => {
    const { exchanges, minimum_exchanges: minimum, fallbacks } = record.replay;
    return {
      judged: record.cells,
      details: [
        ...(exchanges === null
          ? [`${record.step} left no provider-exchange record`]
          : exchanges === 0
            ? [
                `${record.step} made no provider exchanges: nothing was replayed`,
              ]
            : exchanges < minimum
              ? [
                  `${record.step} made ${exchanges} provider exchanges, fewer than its scope's minimum of ${minimum}`,
                ]
              : []),
        ...(fallbacks === null
          ? [`${record.step} left no replay-fallback record`]
          : [
              ...(fallbacks.exposed === 0
                ? []
                : [
                    `${record.step}: ${fallbacks.exposed} cells would replay another model's recording`,
                  ]),
              ...(fallbacks.served === 0
                ? []
                : [
                    `${record.step}: the double served ${fallbacks.served} fallback recordings`,
                  ]),
              ...(fallbacks.unattributed === 0
                ? []
                : [
                    `${record.step}: ${fallbacks.unattributed} fallback serves no cell accounts for`,
                  ]),
            ]),
        ...(record.replay_fallback_cells === 0
          ? []
          : [
              `${record.step}: ${record.replay_fallback_cells} rows record a replay fallback`,
            ]),
        ...(record.admission_join_errors.length === 0
          ? []
          : [
              `${record.step}: ${record.admission_join_errors.length} ModelGroup cells kept their predicted fallbacks because a served request had no admission record: ${record.admission_join_errors.join(", ")}`,
            ]),
      ],
    };
  });
  // A recording that cannot answer a request as the provider would proves
  // nothing about the lane that sent it, legacy or compiled. A run the
  // double answered nothing for has nothing to judge.
  const faithful = across(steps, (record) => {
    const approved = 0;
    return {
      judged: record.replay.exchanges ?? 0,
      details: [
        ...(record.replay.mismatches === null
          ? [`${record.step} left no replay-mismatch record`]
          : record.replay.mismatches === 0
            ? []
            : [
                `${record.step}: ${record.replay.mismatches} requests were served a recording that could not answer them as the provider would`,
              ]),
        ...(record.replay.exempted_mismatches === approved
          ? []
          : [
              `${record.step}: ${record.replay.exempted_mismatches} mismatches matched an approved replay exemption, which allows exactly ${approved} here`,
            ]),
      ],
    };
  });

  return [
    rule(
      "runs-complete",
      "every run is this invocation's own, wrote its artifacts, and gave every in-scope cell a disposition and an attempt row",
      complete.details,
      complete.judged,
    ),
    rule(
      "compiled-expectations",
      "every compiled matrix cell lands in its reviewed expected family",
      expectations.details,
      expectations.judged,
    ),
    ...compares.map((compare) =>
      compareRule(
        compare,
        compareRecords.find((entry) => entry.id === compare.id),
        parityExceptions,
      ),
    ),
    rule(
      "compiled-replayed",
      "every compiled matrix run was replayed, and no cell replayed another model's recording",
      replay.details,
      replay.judged,
    ),
    compiledBindingsRule(runs, compiled),
    fidelityHeaderRule(runs, compiled),
    rule(
      "replay-faithful",
      "every run's replay double answered each request as the provider would",
      faithful.details,
      faithful.judged,
    ),
    compiledExclusionsRule(runs, compiled, pinnedCells),
    ...compiled
      .filter((step) => step.scope === "fault")
      .map((step) => {
        const verdict = across([step], (record) => ({
          judged: record.cells,
          details: [
            ...(record.member_unproven_cells === 0
              ? []
              : [
                  `${step.id}: ${record.member_unproven_cells} fallbacks between members serving one model are unproven`,
                ]),
            // Whatever a cell's family allows, only a full pass is failover
            // evidence: a limitation or reduced evidence is not.
            ...Object.entries(record.outcomes)
              .filter(([outcome]) => outcome !== "semantic_pass")
              .map(
                ([outcome, count]) =>
                  `${step.id}: ${count} fault cells ended ${outcome}`,
              ),
            ...listed([
              ...record.missing_cells.map((cellId) => `${cellId} (missing)`),
              ...record.failing_cells.map(
                (cell) => `${cell.cell_id} (${cell.outcome})`,
              ),
            ]),
          ],
        }));
        return rule(
          `failover-${step.target}`,
          `every fault cell on ${step.target} falls back, or refuses to, exactly as its group allows`,
          verdict.details,
          verdict.judged,
        );
      }),
  ];
}

/** PASS only when there are rules and every one of them holds. */
function gateResult(rules: readonly GateRule[]): "PASS" | "FAIL" {
  return rules.length > 0 && rules.every((entry) => entry.passed)
    ? "PASS"
    : "FAIL";
}

function table(header: string[], rows: string[][]) {
  const escape = (value: string) => value.replaceAll("|", "\\|");
  return [
    `| ${header.join(" | ")} |`,
    `| ${header.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.map(escape).join(" | ")} |`),
  ].join("\n");
}

function counts(entries: Record<string, number>) {
  return (
    Object.entries(entries)
      .sort()
      .map(([name, count]) => `${name}=${count}`)
      .join(" ") || "-"
  );
}

/**
 * The pins the gate excludes without re-running, one row per shared record:
 * what a reviewer must know the gate is not judging, and for how long.
 */
function unauditedPinLines(evidence: GateEvidence) {
  const records = new Map<string, GateUnauditedPin[]>();
  for (const pin of evidence.unaudited_pins) {
    const key = JSON.stringify([pin.list, pin.targets, pin.reason, pin.since]);
    records.set(key, [...(records.get(key) ?? []), pin]);
  }
  const days = (since: string) =>
    String(
      Math.floor(
        (Date.parse(evidence.generated_at) - Date.parse(since)) / 86_400_000,
      ),
    );
  return [
    "",
    `## Pins the gate does not judge (${evidence.unaudited_pins.length})`,
    "",
    "These reviewed compiled pins are excluded from gating. Their behavior remains unproven by this gate.",
    ...(evidence.unaudited_pins.length === 0
      ? ["", "None."]
      : [
          "",
          table(
            ["List", "Targets", "Cells", "Since", "Days", "Reason"],
            [...records.values()].map((pins) => {
              const [pin] = pins as [GateUnauditedPin];
              return [
                pin.list,
                pin.targets.join(", "),
                String(pins.length),
                pin.since,
                days(pin.since),
                pin.reason,
              ];
            }),
          ),
        ]),
  ];
}

/** A short human summary of the evidence document. */
function gateMarkdown(evidence: GateEvidence) {
  return [
    `# Compiled endpoint gate (${evidence.mode})`,
    "",
    `**${evidence.result}**`,
    `Commit: ${evidence.identity.commit}; dirty: ${evidence.identity.worktree_dirty}; diff: ${evidence.identity.worktree_diff_sha256 ?? "none"}`,
    `Gateway artifact: ${evidence.build.gateway_dist_sha256 ?? "missing"}; Worker packages: ${evidence.build.worker_packages_sha256 ?? "missing"}`,
    `Matrix: ${evidence.matrix_manifest_hash}`,
    "",
    table(
      ["Rule", "Result", "Judged", "Evidence"],
      evidence.rules.map((entry) => [
        entry.id,
        entry.passed ? "PASS" : "FAIL",
        String(entry.judged),
        entry.details.join("; ") || entry.description,
      ]),
    ),
    "",
    table(
      ["Run", "Outcomes", "Excluded", "Failures", "Exchanges"],
      evidence.runs.map((entry) => [
        entry.run_id ?? "missing",
        counts(entry.outcomes),
        String(
          entry.excluded.pinned.length +
            entry.excluded.gateway_variant_limited.length,
        ),
        String(entry.failing_cells.length + entry.missing_cells.length),
        String(entry.replay.exchanges),
      ]),
    ),
    "",
    table(
      ["Comparison", "Result", "Compared", "Classes"],
      evidence.compares.map((entry) => [
        entry.id,
        entry.passed ? "PASS" : "FAIL",
        String(entry.compared_cells),
        counts(entry.counts),
      ]),
    ),
    ...unauditedPinLines(evidence),
    "",
    `## Approved parity exceptions (${evidence.parity_exceptions.length})`,
    "",
    ...(evidence.parity_exceptions.length === 0
      ? ["None: every compiled cell is held to its compiled expectation."]
      : evidence.parity_exceptions.flatMap((exception) => [
          `- ${exception.cell_id} on ${exception.targets.join(", ")}: legacy ${exception.legacy_outcome}; ${exception.compiled_outcome.served_classification === undefined ? `compiled refuses ${exception.compiled_outcome.public_error_code}${exception.compiled_outcome.refused_paths.length === 0 ? "" : ` at ${exception.compiled_outcome.refused_paths.join(", ")}`}${exception.compiled_outcome.public_reason === undefined ? "" : ` (${exception.compiled_outcome.public_reason})`}` : `compiled serves it, as ${exception.compiled_outcome.served_classification}`}; approved by ${exception.approved_by} on ${exception.approved_on}; revisit when ${exception.revisit_when}`,
          ...exception.runs.map(
            (run) =>
              `  - ${run.step}: ${run.status}${run.client_version === null ? "; client version not recorded" : run.version_warning ? `; warning: ran on ${run.client_version}, approved on ${exception.client_version}` : ""}`,
          ),
        ])),
    "",
  ].join("\n");
}

/**
 * Writes the evidence and its markdown with every provider key in the
 * environment redacted, failing closed; returns the markdown as written.
 */
async function writeGateEvidence(
  directory: string,
  evidence: GateEvidence,
  environment: NodeJS.ProcessEnv,
) {
  const secrets = credentialSecrets(environment);
  await writeJson(join(directory, "gate-evidence.json"), evidence, secrets);
  return writeText(
    join(directory, "gate-evidence.md"),
    gateMarkdown(evidence),
    secrets,
  );
}

export {
  writeGateEvidence,
  countReplayMismatches,
  parityExceptionRecords,
  MOCKED_GATE_COMPARES,
  MOCKED_GATE_STEPS,
  compareProvenanceErrors,
  compareRule,
  comparedCells,
  compiledBindingsRule,
  compiledExclusionsRule,
  fidelityHeaderRule,
  gateMarkdown,
  gateResult,
  gateRules,
  mockedStepEnvironment,
  lastRunId,
  rule,
  runProvenanceErrors,
  summarizeCompare,
  summarizeRun,
};
