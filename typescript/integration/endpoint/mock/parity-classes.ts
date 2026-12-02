import {
  APPROVED_PARITY_EXCEPTION,
  SERVED_OUTCOMES,
} from "../report/classify.ts";
import {
  DEFAULT_TARGET_KIND,
  assertMatrixTargetKind,
} from "../targets/capabilities.ts";
import { pinnedCell } from "./scope.ts";
import { notReQualified } from "./not-re-qualified.ts";
import type { Disposition } from "./types.ts";
import type { CellRecord } from "./policy-records.ts";
import type { SlugBinding } from "../targets/slug-bindings.ts";

/**
 * Parity classes per cell. MATCH_GREEN is always acceptable; MATCH_RED only
 * for cells pinned non-green (replay faithfully reproducing a known-red
 * recording). MATCH_RULE_VARIANT covers rule-matched cells where both runs
 * landed green inside the cell's expected family but on different members:
 * whether such a cell passes or rejects depends on which deployment served
 * it (a reasoning model rejects what a plain model accepts), and a live
 * recording may have fallen back where its replay did not, so record and
 * replay may legitimately disagree. Everything else
 * fails the comparison. DIFFER_EVIDENCE labels the one benign-looking DIFFER
 * shape — same green result, outcomes apart only by evidence level — because
 * its fix lives in the mock's response shaping, but it still counts as a
 * difference.
 *
 * RECORD_FLAKE (a red record cell with a green in-family replay) is only
 * legitimate when the left run is a live recording; two replays, or two
 * targets replaying the same fixtures, have no live variance to excuse.
 * REPLAY_FALLBACK (either side replayed another model's recording) always
 * fails. PARITY_EXCEPTION is a compiled refusal an approved parity
 * exception names exactly: allowed, but never counted green.
 * MATCH_REFUSAL is two targets refusing the same request for the same
 * reason (the same Engine public reason, or the same refused paths and
 * codes) though their classes differ, as when one names the refusal with an
 * expected-error rule and the other with an approved parity exception:
 * allowed, never counted green. MATCH_COVERAGE_DEBT is two replays that
 * both skipped a cell as current recording debt (an undispatched debt row
 * that the maintained known-gaps list names on each side): allowed, never
 * counted green. Debt on one side only, or a debt row the list does not
 * name, stays a difference or a MATCH_RED.
 */
/** The members a rule-matched cell may land on: a pass, or the rule's refusal. */
const RULE_VARIANT_OUTCOMES = new Set([
  ...SERVED_OUTCOMES,
  "expected_fidelity_rejection",
]);

function pairClass(
  left: Disposition | undefined,
  right: Disposition | undefined,
  families: {
    left: ReadonlySet<string> | undefined;
    right: ReadonlySet<string> | undefined;
  },
  { tolerateRecordFlake }: { tolerateRecordFlake: boolean },
) {
  if (left === undefined && right === undefined) return "MISSING_BOTH";
  // The historical names: the left run is the record (or, across targets,
  // the first-named target) and the right run the replay.
  if (left === undefined) return "MISSING_RECORD";
  if (right === undefined) return "MISSING_MOCKED";
  // Checked before any match: a fallback-served cell proves transport only,
  // so two of them agreeing prove nothing either. A legacy row keeps its
  // outcome but still records the fallback.
  if (
    left.outcome === "replay_fallback" ||
    right.outcome === "replay_fallback" ||
    (left.replay_fallback?.length ?? 0) > 0 ||
    (right.replay_fallback?.length ?? 0) > 0
  ) {
    return "REPLAY_FALLBACK";
  }
  if (
    left.outcome === APPROVED_PARITY_EXCEPTION &&
    right.outcome === APPROVED_PARITY_EXCEPTION
  ) {
    return "PARITY_EXCEPTION";
  }
  if (
    left.classification === right.classification &&
    left.outcome === right.outcome &&
    left.green === right.green
  ) {
    return left.green === true ? "MATCH_GREEN" : "MATCH_RED";
  }
  // One target's rule and the other's parity exception for the same refusal.
  if (left.refusal !== undefined && left.refusal === right.refusal) {
    return "MATCH_REFUSAL";
  }
  // Live model behavior flakes at a low per-cell rate; a record-side flake
  // with a green in-family replay is the mock suite doing its job - offline
  // runs reproduce the flake-free behavior deterministically.
  if (
    tolerateRecordFlake &&
    left.green !== true &&
    right.green === true &&
    families.right !== undefined &&
    families.right.has(right.outcome)
  ) {
    return "RECORD_FLAKE";
  }
  if (
    left.green === true &&
    right.green === true &&
    families.left !== undefined &&
    families.right !== undefined &&
    families.left.has("expected_fidelity_rejection") &&
    families.right.has("expected_fidelity_rejection") &&
    families.left.has(left.outcome) &&
    families.right.has(right.outcome) &&
    RULE_VARIANT_OUTCOMES.has(left.outcome) &&
    RULE_VARIANT_OUTCOMES.has(right.outcome)
  ) {
    return "MATCH_RULE_VARIANT";
  }
  if (
    left.green === true &&
    right.green === true &&
    left.classification === right.classification &&
    SERVED_OUTCOMES.has(left.outcome) &&
    SERVED_OUTCOMES.has(right.outcome)
  ) {
    return "DIFFER_EVIDENCE";
  }
  return "DIFFER";
}

/** Current gateway variants must agree within each cell's own contract. */
function cellParityClass({
  cellId,
  left,
  right,
  targets,
  pinnedCells,
  bindings,
  families,
  tolerateRecordFlake,
  coverageDebt,
}: {
  cellId: string;
  left: Disposition | undefined;
  right: Disposition | undefined;
  targets: { left: string | undefined; right: string | undefined };
  pinnedCells?: {
    left: readonly CellRecord[];
    right: readonly CellRecord[];
  };
  bindings: {
    left: SlugBinding | undefined;
    right: SlugBinding | undefined;
  };
  families: {
    left: ReadonlySet<string> | undefined;
    right: ReadonlySet<string> | undefined;
  };
  tolerateRecordFlake: boolean;
  /** Per side: the run skipped this cell as current recording debt. */
  coverageDebt?: { left: boolean; right: boolean };
}) {
  if (notReQualified(cellId) !== undefined) {
    return coverageDebt?.left === true && coverageDebt.right === true
      ? "MATCH_COVERAGE_DEBT"
      : "NOT_QUALIFIED";
  }
  if (
    pinnedCell(
      cellId,
      assertMatrixTargetKind(targets.left ?? DEFAULT_TARGET_KIND),
      "compiled",
      pinnedCells?.left,
    ) ||
    pinnedCell(
      cellId,
      assertMatrixTargetKind(targets.right ?? DEFAULT_TARGET_KIND),
      "compiled",
      pinnedCells?.right,
    )
  ) {
    return "PINNED";
  }
  if (bindings.left?.kind === "unbound" || bindings.right?.kind === "unbound") {
    return "COMPILED_UNBOUND";
  }
  if (coverageDebt?.left === true && coverageDebt.right === true) {
    return "MATCH_COVERAGE_DEBT";
  }
  return pairClass(left, right, families, { tolerateRecordFlake });
}

function allowed(parityClass: string) {
  return (
    parityClass === "MATCH_GREEN" ||
    parityClass === "MATCH_RULE_VARIANT" ||
    parityClass === "RECORD_FLAKE" ||
    parityClass === "PINNED" ||
    parityClass === "GATEWAY_VARIANT_LIMITED" ||
    parityClass === "PARITY_EXCEPTION" ||
    parityClass === "MATCH_REFUSAL" ||
    parityClass === "MATCH_COVERAGE_DEBT"
  );
}

export { allowed, cellParityClass, pairClass };
