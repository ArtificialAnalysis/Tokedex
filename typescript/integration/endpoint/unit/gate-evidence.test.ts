import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, test } from "vitest";

import { runExchangeMinimum } from "../mock/run-shared.ts";
import {
  exchangeCountWarning,
  exclusionRecord,
  pinnedCell,
  resolveScope,
} from "../mock/scope.ts";
import {
  MOCKED_GATE_COMPARES,
  MOCKED_GATE_STEPS,
  compareProvenanceErrors,
  gateResult,
  gateRules,
  lastRunId,
  writeGateEvidence,
  mockedStepEnvironment,
  rule,
  runProvenanceErrors,
  summarizeCompare,
  summarizeRun,
} from "../mock/gate-evidence.ts";
import type {
  GateCompareRecord,
  GateReplayRecord,
  GateRunCell,
  GateRunRecord,
  GateStep,
} from "../mock/gate-evidence.ts";
import { cellParityClass } from "../mock/parity-classes.ts";
import { LIVE_EXCLUDED_SLUGS_ENV } from "../mock/scope.ts";
import type { LiveSlugExclusion, ParityException } from "../mock/scope.ts";
import { APPROVED_PARITY_EXCEPTION } from "../report/classify.ts";
const FAMILY = new Set(["semantic_pass"]);
const CLEAN_REPLAY: GateReplayRecord = {
  exchanges: 12,
  fallbacks: { exposed: 0, served: 0, unattributed: 0 },
  minimum_exchanges: 4,
  mismatches: 0,
  exempted_mismatches: 0,
};

/** A cell with every piece of evidence a passing gate needs. */
function evidencedCell(step: GateStep, index: number): GateRunCell {
  return {
    cell_id: `${step.id}::cell-${index}`,
    disposition: { green: true, outcome: "semantic_pass" },
    family: FAMILY,
    row:
      step.runtime === "compiled"
        ? {
            fidelity_header: "honoured",
            gateway_attempted: true,
            slug_binding: "sealed",
            target_runtime: "compiled",
          }
        : {},
  };
}

type RunChange = {
  cells?: (cells: GateRunCell[]) => GateRunCell[];
  replay?: Partial<GateReplayRecord>;
  excluded?: { pinned: string[]; gateway_variant_limited: string[] };
  provenanceErrors?: string[];
  stamped?: boolean;
  runId?: string | null;
  exitCode?: number;
};

/** A run built through summarizeRun, as the runner builds it. */
function runOf(step: GateStep, change: RunChange = {}): GateRunRecord {
  const cells = [0, 1, 2, 3].map((index) => evidencedCell(step, index));
  return summarizeRun({
    cells: change.cells === undefined ? cells : change.cells(cells),
    excluded: change.excluded ?? { pinned: [], gateway_variant_limited: [] },
    exitCode: change.exitCode ?? 0,
    provenanceErrors: change.provenanceErrors ?? [],
    replay: {
      ...CLEAN_REPLAY,
      exempted_mismatches: 0,
      ...change.replay,
    },
    runId: change.runId === undefined ? `run-${step.id}` : change.runId,
    stamped: change.stamped ?? true,
    step,
  });
}

function compareOf(
  compare: (typeof MOCKED_GATE_COMPARES)[number],
  change: Partial<GateCompareRecord> = {},
): GateCompareRecord {
  return {
    ...summarizeCompare({
      compare,
      exitCode: 0,
      parity: {
        cells: [],
        counts: { MATCH_GREEN: 4, PINNED: 2 },
        gate: { passed: true, refusals: [] },
      },
    }),
    ...change,
  };
}

function evaluate({
  runs = {},
  compares = {},
}: {
  runs?: Record<string, RunChange>;
  compares?: Record<string, Partial<GateCompareRecord>>;
} = {}) {
  const rules = gateRules({
    compareRecords: MOCKED_GATE_COMPARES.map((entry) =>
      compareOf(entry, compares[entry.id]),
    ),
    runs: MOCKED_GATE_STEPS.map((step) => runOf(step, runs[step.id])),
  });
  return {
    failing: rules.filter((entry) => !entry.passed).map((entry) => entry.id),
    result: gateResult(rules),
    rules,
  };
}

const RULE_IDS = [
  "runs-complete",
  "compiled-expectations",
  "compiled-agreement",
  "compiled-replayed",
  "compiled-bindings",
  "fidelity-header-honoured",
  "replay-faithful",
  "compiled-exclusions",
  "failover-gateway",
  "failover-worker",
];

test("the gate passes only when every rule judged something and holds", () => {
  const passing = evaluate();
  assert.equal(passing.result, "PASS");
  assert.deepEqual(
    passing.rules.map((entry) => entry.id),
    RULE_IDS,
  );
  assert.ok(passing.rules.every((entry) => entry.judged > 0));
  assert.equal(gateResult([]), "FAIL");
  // A rule with nothing to judge fails, however clean its details.
  assert.deepEqual(rule("empty", "judges nothing", [], 0), {
    description: "judges nothing",
    details: ["nothing to judge"],
    id: "empty",
    judged: 0,
    passed: false,
  });
});

test("rows that carry no binding and no replay record cannot pass the gate", () => {
  // The review's probe: every run stamped and complete, every cell green,
  // compiled rows saying the header was honoured, but no slug binding on
  // any row and no replay record from any compiled run.
  const unbound = (cells: GateRunCell[]) =>
    cells.map((cell) => ({
      ...cell,
      row: { fidelity_header: "honoured", gateway_attempted: false },
    }));
  const noReplay = {
    exchanges: null,
    fallbacks: null,
    minimum_exchanges: 0,
    mismatches: 0,
    exempted_mismatches: 0,
  };
  const probe = evaluate({
    runs: Object.fromEntries(
      MOCKED_GATE_STEPS.filter((step) => step.runtime === "compiled").map(
        (step) => [step.id, { cells: unbound, replay: noReplay }],
      ),
    ),
  });
  assert.equal(probe.result, "FAIL");
  // No row reached a gateway and no run replayed anything, so the header and
  // replay-faithful rules have nothing to judge either.
  assert.deepEqual(probe.failing, [
    "compiled-replayed",
    "compiled-bindings",
    "fidelity-header-honoured",
    "replay-faithful",
  ]);
});

test("each positive check fails the gate on its own when its evidence is missing", () => {
  const onCell =
    (row: GateRunCell["row"]) =>
    (cells: GateRunCell[]): GateRunCell[] =>
      cells.map((cell, index) => (index === 0 ? { ...cell, row } : cell));
  const sealedRow = {
    fidelity_header: "honoured",
    gateway_attempted: true,
    slug_binding: "sealed",
    target_runtime: "compiled",
  };
  const cases: [string, Parameters<typeof evaluate>[0], string[]][] = [
    [
      "a fault run without a completed stamp",
      { runs: { "compiled-worker-fault": { stamped: false } } },
      ["runs-complete"],
    ],
    [
      "a child that fails after writing its rows",
      { runs: { "compiled-worker-all": { exitCode: 1 } } },
      ["runs-complete"],
    ],
    [
      "a compiled row with no slug binding",
      {
        runs: {
          "compiled-worker-all": {
            cells: onCell({ ...sealedRow, slug_binding: undefined }),
          },
        },
      },
      ["compiled-bindings"],
    ],
    [
      "a sealed binding on a row not marked compiled",
      {
        runs: {
          "compiled-gateway-fault": {
            cells: onCell({ ...sealedRow, target_runtime: undefined }),
          },
        },
      },
      ["compiled-bindings"],
    ],
    [
      "a stand-in cell",
      {
        runs: {
          "compiled-gateway-all": {
            cells: onCell({ ...sealedRow, slug_binding: "stand-in" }),
          },
        },
      },
      ["compiled-bindings"],
    ],
    [
      "a cell with no attempt row",
      { runs: { "compiled-gateway-all": { cells: onCell(undefined) } } },
      ["runs-complete", "compiled-bindings"],
    ],
    [
      // The gateway's finding is stamped on every compiled row; a row that
      // never reached the gateway is no evidence the header applied to it.
      "compiled rows that never reached their gateway",
      {
        runs: {
          "compiled-gateway-all": {
            cells: (cells) =>
              cells.map((cell) => ({
                ...cell,
                row: { ...sealedRow, gateway_attempted: false },
              })),
          },
        },
      },
      ["fidelity-header-honoured"],
    ],
    [
      // Only positive evidence counts: a row that does not say it reached
      // the gateway did not.
      "compiled rows that do not say whether they reached their gateway",
      {
        runs: {
          "compiled-worker-all": {
            cells: (cells) =>
              cells.map((cell) => ({
                ...cell,
                row: { ...sealedRow, gateway_attempted: undefined },
              })),
          },
        },
      },
      ["fidelity-header-honoured"],
    ],
    [
      "one compiled cell with no fidelity finding",
      {
        runs: {
          "compiled-worker-fault": {
            cells: onCell({ ...sealedRow, fidelity_header: undefined }),
          },
        },
      },
      ["fidelity-header-honoured"],
    ],
    [
      "one compiled cell on a gateway that ignores the header",
      {
        runs: {
          "compiled-gateway-all": {
            cells: onCell({ ...sealedRow, fidelity_header: "ignored" }),
          },
        },
      },
      ["fidelity-header-honoured"],
    ],
    [
      "one compiled cell whose fidelity probe was inconclusive",
      {
        runs: {
          "compiled-worker-all": {
            cells: onCell({ ...sealedRow, fidelity_header: "inconclusive" }),
          },
        },
      },
      ["fidelity-header-honoured"],
    ],
    [
      "no provider-exchange record",
      {
        runs: {
          "compiled-worker-all": {
            replay: { exchanges: null, minimum_exchanges: 0 },
          },
        },
      },
      ["compiled-replayed", "replay-faithful"],
    ],
    [
      // A run the double answered nothing for proves nothing faithful.
      "no provider exchanges at all",
      {
        runs: {
          "compiled-gateway-all": {
            replay: { exchanges: 0, minimum_exchanges: 0 },
          },
        },
      },
      ["compiled-replayed", "replay-faithful"],
    ],
    [
      "a fault run the double answered nothing for",
      { runs: { "compiled-gateway-fault": { replay: { exchanges: 0 } } } },
      ["replay-faithful"],
    ],
    [
      "fewer exchanges than the scope needs",
      {
        runs: {
          "compiled-gateway-all": {
            replay: { exchanges: 3, minimum_exchanges: 4 },
          },
        },
      },
      ["compiled-replayed"],
    ],
    [
      "no replay-fallback record",
      { runs: { "compiled-worker-all": { replay: { fallbacks: null } } } },
      ["compiled-replayed"],
    ],
    [
      "a cell exposed to another model's recording",
      {
        runs: {
          "compiled-worker-all": {
            replay: { fallbacks: { exposed: 1, served: 0, unattributed: 0 } },
          },
        },
      },
      ["compiled-replayed"],
    ],
    [
      "a served fallback",
      {
        runs: {
          "compiled-gateway-all": {
            replay: { fallbacks: { exposed: 0, served: 2, unattributed: 0 } },
          },
        },
      },
      ["compiled-replayed"],
    ],
    [
      // A legacy run too: a recording that cannot answer its request
      // cannot make a baseline either.
      "a replay mismatch on a fault run",
      { runs: { "compiled-worker-all": { replay: { mismatches: 1 } } } },
      ["replay-faithful"],
    ],
    [
      "a replay mismatch on a compiled fault run",
      { runs: { "compiled-gateway-fault": { replay: { mismatches: 2 } } } },
      ["replay-faithful"],
    ],
    [
      "a run with no replay-mismatch record",
      { runs: { "compiled-gateway-fault": { replay: { mismatches: null } } } },
      ["replay-faithful"],
    ],
    [
      "a row recording a replay fallback",
      {
        runs: {
          "compiled-gateway-all": {
            cells: onCell({ ...sealedRow, replay_fallback: [{}] }),
          },
        },
      },
      ["compiled-replayed"],
    ],
    [
      // Its row keeps the whole prediction, so the gate names why.
      "a ModelGroup cell whose admission join stopped",
      {
        runs: {
          "compiled-worker-all": {
            cells: onCell({
              ...sealedRow,
              model_group_admission_join: { outcome: "error" },
            }),
          },
        },
      },
      ["compiled-replayed"],
    ],
    [
      "a compiled run with no cells",
      { runs: { "compiled-gateway-all": { cells: () => [] } } },
      [
        "compiled-expectations",
        "compiled-replayed",
        "compiled-bindings",
        "fidelity-header-honoured",
      ],
    ],
    [
      "a pinned compiled cell",
      {
        runs: {
          "compiled-worker-all": {
            excluded: { pinned: ["p"], gateway_variant_limited: [] },
          },
        },
      },
      ["compiled-exclusions"],
    ],
    [
      "a gateway-variant-limited compiled cell",
      {
        runs: {
          "compiled-gateway-fault": {
            excluded: { pinned: [], gateway_variant_limited: ["s"] },
          },
        },
      },
      ["compiled-exclusions"],
    ],
    [
      // Legacy exclusions are the legacy baseline's own business.
      "an unreviewed pin cannot borrow historical exclusion",
      {
        runs: {
          "compiled-worker-all": {
            excluded: { pinned: ["p"], gateway_variant_limited: [] },
          },
        },
      },
      ["compiled-exclusions"],
    ],
    [
      "a run that is not the step's own",
      {
        runs: {
          "compiled-gateway-fault": {
            provenanceErrors: ["its run directory existed before the step ran"],
          },
        },
      },
      ["runs-complete"],
    ],
    [
      "a compiled matrix with no cells",
      { runs: { "compiled-worker-all": { cells: () => [] } } },
      [
        "compiled-expectations",
        "compiled-replayed",
        "compiled-bindings",
        "fidelity-header-honoured",
      ],
    ],
    [
      "a missing compiled run",
      { runs: { "compiled-worker-all": { runId: null } } },
      [
        "runs-complete",
        "compiled-expectations",
        "compiled-replayed",
        "compiled-bindings",
        "fidelity-header-honoured",
        "replay-faithful",
        "compiled-exclusions",
      ],
    ],
    [
      "an unstamped compiled matrix",
      { runs: { "compiled-gateway-all": { stamped: false } } },
      ["runs-complete", "compiled-expectations"],
    ],
    [
      "a comparison that compared nothing",
      { compares: { "compiled-agreement": { compared_cells: 0 } } },
      ["compiled-agreement"],
    ],
    [
      "a comparison over runs it was not asked for",
      {
        compares: {
          "compiled-agreement": {
            passed: false,
            provenance_errors: ["the parity document's left run is x, not y"],
          },
        },
      },
      ["compiled-agreement"],
    ],
    [
      "a refused comparison",
      {
        compares: {
          "compiled-agreement": {
            passed: false,
            refusals: ["12 cells have no compiled binding"],
          },
        },
      },
      ["compiled-agreement"],
    ],
    [
      "a fault cell that is only an expected limitation",
      {
        runs: {
          "compiled-gateway-fault": {
            cells: (cells) =>
              cells.map((cell, index) =>
                index === 0
                  ? {
                      ...cell,
                      disposition: {
                        green: true,
                        outcome: "expected_target_limitation",
                      },
                      family: new Set(["expected_target_limitation"]),
                    }
                  : cell,
              ),
          },
        },
      },
      ["failover-gateway"],
    ],
    [
      "an unproven fallback between one model's members",
      {
        runs: {
          "compiled-worker-fault": {
            cells: onCell({ ...sealedRow, evidence_level: "member-unproven" }),
          },
        },
      },
      ["failover-worker"],
    ],
    [
      // Legacy fault failures are findings about legacy, never gate rules.
      "a compiled fault failure",
      {
        runs: {
          "compiled-worker-fault": {
            cells: (cells) =>
              cells.map((cell, index) =>
                index === 0
                  ? {
                      ...cell,
                      disposition: {
                        green: false,
                        outcome: "assertion_failure",
                      },
                    }
                  : cell,
              ),
          },
        },
      },
      ["failover-worker"],
    ],
  ];
  for (const [name, change, failing] of cases) {
    const outcome = evaluate(change);
    assert.deepEqual(outcome.failing, failing, name);
    assert.equal(outcome.result, failing.length === 0 ? "PASS" : "FAIL", name);
  }
});

test("a double that serves fewer exchanges than the passing cells needed still warns and fails compiled-replayed", async () => {
  const scope = await resolveScope("pilot");
  const runDirectory = await mkdtemp(join(tmpdir(), "exchange-minimum-"));
  onTestFinished(() => rm(runDirectory, { force: true, recursive: true }));
  await writeFile(
    join(runDirectory, "attempts.jsonl"),
    scope.cellIds
      .map((cellId) =>
        JSON.stringify({
          cell_id: cellId,
          classification: "pass",
          evidence_level: "response_headers",
        }),
      )
      .join("\n"),
  );
  // One-shot needs one exchange and transcript replay two.
  const minimum = await runExchangeMinimum(runDirectory, scope);
  assert.equal(minimum, 3);
  assert.equal(
    exchangeCountWarning(scope, minimum - 1, minimum),
    "warning: expected between 3 and 3 provider-boundary exchanges for scope pilot, saw 2",
  );
  assert.equal(exchangeCountWarning(scope, minimum, minimum), undefined);
  assert.deepEqual(
    evaluate({
      runs: {
        "compiled-gateway-all": {
          replay: { exchanges: minimum - 1, minimum_exchanges: minimum },
        },
      },
    }).failing,
    ["compiled-replayed"],
  );
});

test("a step takes only its own run: its kind, target and scope, in a new directory", () => {
  const step = MOCKED_GATE_STEPS.find(
    (entry) => entry.id === "compiled-gateway-fault",
  );
  assert.ok(step);
  const output = [
    "mocked run (target gateway, scope fault): run-own",
    "mocked run (target gateway, scope all): run-other-scope",
    "mocked run (target worker, scope fault): run-other-target",
    "record run (target gateway, scope fault): run-other-kind",
  ].join("\n");
  assert.equal(lastRunId(output, { kind: "mocked", step }), "run-own");
  assert.equal(lastRunId("no run line", { kind: "mocked", step }), null);

  const stamp = {
    kind: "mocked",
    scope: { gate: true, name: "fault" },
    target: "gateway",
  };
  const errors = (change: Partial<Parameters<typeof runProvenanceErrors>[0]>) =>
    runProvenanceErrors({
      gate: true,
      kind: "mocked",
      preexisting: false,
      stamp,
      step,
      ...change,
    });
  assert.deepEqual(errors({}), []);
  assert.deepEqual(errors({ stamp: undefined }), []);
  assert.match(errors({ preexisting: true }).join(), /existed before/u);
  assert.match(
    errors({ stamp: { ...stamp, kind: "record" } }).join(),
    /stamped record/u,
  );
  assert.match(
    errors({ stamp: { ...stamp, target: "worker" } }).join(),
    /for worker/u,
  );
  assert.match(
    errors({ stamp: { ...stamp, scope: { gate: true, name: "all" } } }).join(),
    /scope all/u,
  );
  assert.match(
    errors({ stamp: { ...stamp, scope: { name: "fault" } } }).join(),
    /not stamped as a gate run/u,
  );
  // Reversed compiled schedules remain tied to their own stamp.
  const reversed = { ...step, schedule: "reversed" as const };
  assert.match(
    runProvenanceErrors({
      gate: true,
      kind: "mocked",
      preexisting: false,
      stamp,
      step: reversed,
    }).join(),
    /cell order matrix, not reversed/u,
  );
  assert.deepEqual(
    compareProvenanceErrors({
      leftRun: "left",
      parity: { left_run: "/runs/left", right_run: "/runs/right" },
      rightRun: "right",
    }),
    [],
  );
  assert.equal(
    compareProvenanceErrors({
      leftRun: "left",
      parity: { left_run: "/runs/stale", right_run: "/runs/right" },
      rightRun: "right",
    }).length,
    1,
  );
  assert.deepEqual(
    compareProvenanceErrors({ leftRun: "l", parity: undefined, rightRun: "r" }),
    ["the comparator wrote no parity document"],
  );
});

function evidenceOf(runs: GateRunRecord[]) {
  return {
    build: { gateway_dist_sha256: null, worker_packages_sha256: null },
    compares: [],
    generated_at: "2026-09-28T00:00:00.000Z",
    identity: {
      commit: "a".repeat(40),
      worktree_dirty: false,
      worktree_diff_sha256: null,
    },
    matrix_manifest_hash: "matrix",
    mode: "mocked" as const,
    unaudited_pins: [],
    parity_exceptions: [],
    result: "FAIL" as const,
    rules: [],
    runs,
    schema: "gate-evidence.v3" as const,
  };
}

test("gate evidence is redacted before it is written, provider keys included", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gate-evidence-"));
  try {
    const key = "provider-key-value-0123456789";
    const patterned = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345";
    const evidence = {
      ...evidenceOf([]),
      rules: [
        rule("redaction", `compiled-worker-fault ${key} ${patterned}`, [], 1),
      ],
    };
    const markdown = await writeGateEvidence(directory, evidence, {
      OPENAI_API_KEY: key,
      PATH: "/bin",
    });
    const json = await readFile(join(directory, "gate-evidence.json"), "utf8");
    const written = await readFile(join(directory, "gate-evidence.md"), "utf8");
    assert.equal(written, markdown);
    for (const text of [json, written]) {
      assert.ok(!text.includes(key));
      assert.ok(!text.includes("sk-ant"));
      assert.ok(text.includes("compiled-worker-fault [redacted]"));
    }
    for (const name of ["gate-evidence.json", "gate-evidence.md"]) {
      assert.equal((await stat(join(directory, name))).mode & 0o777, 0o600);
    }
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test("a gate step replays its own scope on its own target, bound as a gate run", () => {
  assert.deepEqual(
    mockedStepEnvironment({
      id: "synthetic-step",
      target: "worker",
      scope: "all",
      runtime: "compiled",
    }),
    {
      AA_ROUTER_REPLAY_SCOPE: "all",
      AA_ROUTER_REPLAY_TARGETS: "worker",
      AA_ROUTER_REPLAY_GATE: "1",
    },
  );
  assert.deepEqual(
    mockedStepEnvironment({
      id: "synthetic-reversed-step",
      target: "gateway",
      scope: "fault",
      runtime: "compiled",
      schedule: "reversed",
    }),
    {
      AA_ROUTER_REPLAY_SCOPE: "fault",
      AA_ROUTER_REPLAY_TARGETS: "gateway",
      AA_ROUTER_REPLAY_GATE: "1",
      AA_ROUTER_REPLAY_ORDER: "reversed",
    },
  );
});
