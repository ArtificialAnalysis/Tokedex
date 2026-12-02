import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import { requestRepresentationRefusal } from "@tokedex/engine";

import { buildMatrix } from "../matrix/cells.ts";
import {
  MOCKED_GATE_COMPARES,
  MOCKED_GATE_STEPS,
  gateMarkdown,
  gateResult,
  gateRules,
  parityExceptionRecords,
  summarizeCompare,
  summarizeRun,
} from "../mock/gate-evidence.ts";
import type { GateRunCell, GateStep } from "../mock/gate-evidence.ts";
import { refusalSignature } from "../mock/run-shared.ts";
import { allowed, cellParityClass, pairClass } from "../mock/parity-classes.ts";
import {
  PARITY_EXCEPTIONS,
  gateStepScope,
  parityException,
  parityExceptionMatched,
  parityExceptionProblems,
  resolveScope,
} from "../mock/scope.ts";
import type { ParityException } from "../mock/scope.ts";
import {
  APPROVED_PARITY_EXCEPTION,
  dispositionAccepted,
  integrationDisposition,
} from "../report/classify.ts";
import { readAttempts } from "../report/evidence-store.ts";
import { EndpointIntegrationRun } from "../run/run.ts";
import { TARGET_CAPABILITIES } from "../targets/capabilities.ts";
import type { FidelityRule } from "../matrix/expected-error-rules.ts";
import { fixtureValue } from "./fixture-values.ts";

const CELL =
  "agent-native-compaction::stirrup-agent::responses::aa/google::strict";

/** A complete entry for these tests only. */
const ENTRY: ParityException = Object.freeze({
  approvedBy: "Test Approver",
  approvedOn: "2026-09-26",
  cellId: CELL,
  clientVersion: "Stirrup 0.2.0",
  compiledOutcome: Object.freeze({
    publicErrorCode: "unsupported",
    refusedPaths: Object.freeze(["$.include"]),
  }),
  evidence: "legacy gateway strict include probe",
  legacyOutcome: "semantic_pass_reduced_evidence: include dropped unreported",
  reason: "the legacy pass rested on an unreported fidelity gap",
  revisitWhen: "the target reports include",
  targets: Object.freeze(["gateway-compiled"] as const),
});

function refusal(paths: readonly string[], over: Record<string, unknown> = {}) {
  return {
    classification: "sdk_ir_fidelity_failure",
    error_code: "unsupported",
    fidelity_header: "honoured" as const,
    provider_dispatched: false as boolean | "unknown",
    reason: `HTTP 422 unsupported: ${requestRepresentationRefusal(paths)}`,
    ...over,
  };
}

// ENTRY on a served Stirrup strict Responses compaction cell of the bundled
// matrix, for the cases that resolve it.
async function servedEntry() {
  const cell = fixtureValue(
    (await buildMatrix()).find(
      (candidate) =>
        candidate.scenario === "agent-native-compaction" &&
        candidate.client === "stirrup-agent" &&
        candidate.protocol === "responses" &&
        candidate.fidelity === "strict" &&
        candidate.static_limitation === undefined,
    ),
  );
  return { cell, entry: { ...ENTRY, cellId: cell.id } };
}

test("every parity exception is complete, approved by a named person, and compiled-only", () => {
  for (const entry of PARITY_EXCEPTIONS) {
    assert.deepEqual(parityExceptionProblems(entry), [], entry.cellId);
  }
  assert.deepEqual(parityExceptionProblems(ENTRY), []);
  const problems = (over: Partial<ParityException>) =>
    parityExceptionProblems({ ...ENTRY, ...over });
  assert.deepEqual(problems({ approvedBy: " " }), ["no approvedBy"]);
  assert.deepEqual(problems({ approvedOn: "soon" }), [
    "approvedOn is not a date",
  ]);
  assert.deepEqual(problems({ reason: "" }), ["no reason"]);
  assert.deepEqual(problems({ evidence: "" }), ["no evidence"]);
  assert.deepEqual(problems({ revisitWhen: " " }), ["no revisitWhen"]);
  assert.deepEqual(problems({ clientVersion: "" }), ["no clientVersion"]);
  assert.deepEqual(
    problems({ targets: ["engine"] as unknown as ParityException["targets"] }),
    ["engine is not a compiled target"],
  );
  assert.deepEqual(
    problems({
      compiledOutcome: { publicErrorCode: "", refusedPaths: [] },
    }),
    ["no public error code", "no refused path"],
  );
});

test("no approved exception reaches any current cell, on any compiled lane, mocked or live", async () => {
  // The approved exceptions named cells of retired router ids; none moved to
  // a replacement cell. A new one needs its own approval.
  assert.deepEqual(PARITY_EXCEPTIONS, []);
  for (const targetKind of ["gateway-compiled", "worker-compiled"]) {
    const scopes = [
      await resolveScope("all", { environment: {}, targetKind, record: true }),
      ...(await Promise.all(
        [false, true].map((gate) =>
          gateStepScope(
            { scope: "all", target: targetKind },
            { kind: "mocked", gate, environment: {} },
          ),
        ),
      )),
    ];
    for (const scope of scopes) {
      assert.ok(scope.cellIds.length > 0);
      for (const cellId of scope.cellIds) {
        assert.equal(parityException(cellId, targetKind), undefined, cellId);
        const family = fixtureValue(scope.families.get(cellId));
        assert.equal(family.has(APPROVED_PARITY_EXCEPTION), false, cellId);
        assert.equal(
          dispositionAccepted(
            { green: false, outcome: APPROVED_PARITY_EXCEPTION },
            family,
          ),
          false,
          cellId,
        );
      }
    }
  }
});

test("an exception matches only the exact refusal: that code, exactly those paths, before dispatch", () => {
  assert.equal(parityExceptionMatched(ENTRY, refusal(["$.include"])), true);
  const two: ParityException = {
    ...ENTRY,
    compiledOutcome: {
      publicErrorCode: "unsupported",
      refusedPaths: ["$.include", "$.promptCache"],
    },
  };
  // Order does not matter; the set does.
  assert.equal(
    parityExceptionMatched(two, refusal(["$.promptCache", "$.include"])),
    true,
  );
  assert.equal(parityExceptionMatched(two, refusal(["$.include"])), false);
  assert.equal(
    parityExceptionMatched(ENTRY, refusal(["$.include", "$.promptCache"])),
    false,
  );
  // A truncated list names fewer paths than were refused.
  assert.equal(
    parityExceptionMatched(
      ENTRY,
      refusal(["$.include"], {
        reason: `HTTP 422 unsupported: ${requestRepresentationRefusal(["$.include"])}, and 1 more`,
      }),
    ),
    false,
  );
  // A refusal under the group's default policy proves nothing strict.
  for (const header of ["ignored", "inconclusive", undefined]) {
    assert.equal(
      parityExceptionMatched(
        ENTRY,
        refusal(["$.include"], { fidelity_header: header }),
      ),
      false,
      String(header),
    );
  }
  // A client that can't see dispatch counts only on its proxy's evidence
  // that no deployment answered.
  assert.equal(
    parityExceptionMatched(
      ENTRY,
      refusal(["$.include"], {
        provider_dispatched: "unknown",
        serving_deployment_answered: false,
      }),
    ),
    true,
  );
  for (const over of [
    { error_code: "invalid_request" },
    { provider_dispatched: "unknown" },
    { provider_dispatched: "unknown", serving_deployment_answered: true },
    { provider_dispatched: true, serving_deployment_answered: false },
    { classification: "provider_output_projection_failure" },
  ]) {
    assert.equal(
      parityExceptionMatched(ENTRY, refusal(["$.include"], over)),
      false,
      JSON.stringify(over),
    );
  }
  // Degradation codes bind whenever a row carries them.
  const withCode = refusal(["$.include"], {
    reason: `HTTP 422 unsupported: ${requestRepresentationRefusal(["$.include"])} provider.degradation.google.reasoning_encrypted_content_omitted`,
  });
  assert.equal(parityExceptionMatched(ENTRY, withCode), false);
  assert.equal(
    parityExceptionMatched(
      {
        ...ENTRY,
        compiledOutcome: {
          ...ENTRY.compiledOutcome,
          degradationCodes: [
            "provider.degradation.google.reasoning_encrypted_content_omitted",
          ],
        },
      },
      withCode,
    ),
    true,
  );
});

test("the proxy's reading of the target's own error code outranks the client's", () => {
  // Copilot reports no code; the proxy read it from the target's answer.
  assert.equal(
    parityExceptionMatched(
      ENTRY,
      refusal(["$.include"], {
        error_code: undefined,
        proxy_error_code: "unsupported",
      }),
    ),
    true,
  );
  assert.equal(
    parityExceptionMatched(
      ENTRY,
      refusal(["$.include"], { proxy_error_code: "invalid_request" }),
    ),
    false,
  );
});

test("a matched exception lands in its family without ever counting green", () => {
  const matched = integrationDisposition({
    ...refusal(["$.include"]),
    parity_exception: { approved_by: "Test Approver", matched: true },
  });
  assert.deepEqual(matched, {
    green: false,
    outcome: APPROVED_PARITY_EXCEPTION,
  });
  // A row the exception names but that did not match stays red.
  assert.deepEqual(
    integrationDisposition({
      ...refusal(["$.include", "$.promptCache"]),
      parity_exception: { approved_by: "Test Approver", matched: false },
    }),
    { green: false, outcome: "assertion_failure" },
  );
  const family = new Set([
    "semantic_pass_reduced_evidence",
    APPROVED_PARITY_EXCEPTION,
  ]);
  assert.equal(dispositionAccepted(matched, family), true);
  assert.equal(
    dispositionAccepted(matched, new Set(["semantic_pass_reduced_evidence"])),
    false,
  );
  assert.equal(
    dispositionAccepted({ green: false, outcome: "assertion_failure" }, family),
    false,
  );
  // Only the exception is accepted without being green.
  assert.equal(
    dispositionAccepted(
      { green: false, outcome: "semantic_pass_reduced_evidence" },
      family,
    ),
    false,
  );
});

test("a compiled run records whether each excepted row gave the exact refusal", async () => {
  const root = await mkdtemp(join(tmpdir(), "aa-parity-exception-"));
  const { cell, entry } = await servedEntry();
  try {
    const run = new EndpointIntegrationRun({
      continuationCustody: "embedded",
      continuationHttpBoundary: "authenticated-entrypoint",
      apiKey: "synthetic-unused-key",
      context: {
        apiKey: "synthetic-unused-key",
        baseUrl: "http://127.0.0.1:1",
        claudeBin: "claude",
        codexBin: "codex",
        contextWindow: 64_000,
        copilotBin: "copilot",
        requestHeaders: {},
        stirrupPython: "python",
        temporaryRoot: root,
      },
      environment: {},
      harnessCommit: "a".repeat(40),
      parityExceptions: [entry],
      preflight: {
        availableSlugs: new Set(),
        checks: [],
        contextWindows: new Map(),
        errors: [],
        providerScopes: new Map(),
        raw: { models: { headers: {}, responseText: "{}", status: 200 } },
      },
      runDirectory: root,
      runId: "parity-exception",
      target: {
        baseUrl: "http://127.0.0.1:1",
        capabilities: TARGET_CAPABILITIES["gateway-compiled"],
        kind: "router",
        label: "parity exception fixture",
        loopback: true,
        protocol: "router",
        source: "configured",
        gatewayVariant: "gateway-compiled",
      },
      temporaryRoot: root,
    });
    const target = run.target;
    assert.ok(target.protocol === "router");
    for (const gatewayVariant of [
      "gateway-compiled",
      "worker-compiled",
    ] as const) {
      for (const mockReplayDiagnostics of [false, true]) {
        const defaults = new EndpointIntegrationRun({
          ...run,
          context: { ...run.context, mockReplayDiagnostics },
          parityExceptions: undefined,
          target: {
            ...target,
            gatewayVariant,
            capabilities: TARGET_CAPABILITIES[gatewayVariant],
          },
        });
        assert.deepEqual(defaults.parityExceptions, PARITY_EXCEPTIONS);
      }
    }
    const row = (paths: readonly string[]) => ({
      ...refusal(paths),
      boundary: "gateway_or_edge",
      cell_id: cell.id,
      client: cell.client,
      commit_sha: "c".repeat(40),
      fidelity: cell.fidelity,
      gateway_attempted: true,
      phase: "endpoint-integration",
      protocol: cell.protocol,
      run_id: "parity-exception",
      scenario: cell.scenario,
      slug: cell.slug,
      supportability: { owner: "sdk_ir" },
      target_runtime: "compiled",
      timestamp: "2026-09-26T00:00:00.000Z",
    });
    await run.saveRow(cell, row(["$.include"]));
    await run.saveRow(cell, row(["$.include", "$.promptCache"]));
    const [exact, other] = await readAttempts(join(root, "attempts.jsonl"));
    assert.deepEqual(exact?.parity_exception, {
      approved_by: "Test Approver",
      matched: true,
    });
    assert.equal(exact?.outcome, APPROVED_PARITY_EXCEPTION);
    assert.equal((exact as { green?: boolean } | undefined)?.green, false);
    assert.deepEqual(other?.parity_exception, {
      approved_by: "Test Approver",
      matched: false,
    });
    assert.equal(other?.outcome, "assertion_failure");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("only the excepted compiled target's family admits the exception", async () => {
  const { cell, entry } = await servedEntry();
  const excepted = await resolveScope("all", {
    environment: {},
    parityExceptions: [entry],
    targetKind: "gateway-compiled",
  });
  const plain = await resolveScope("all", {
    environment: {},
    parityExceptions: [],
    targetKind: "gateway-compiled",
  });
  const worker = await resolveScope("all", {
    environment: {},
    parityExceptions: [entry],
    targetKind: "worker-compiled",
  });
  assert.equal(
    fixtureValue(excepted.families.get(cell.id)).has(APPROVED_PARITY_EXCEPTION),
    true,
  );
  assert.equal(
    fixtureValue(plain.families.get(cell.id)).has(APPROVED_PARITY_EXCEPTION),
    false,
  );
  assert.equal(
    fixtureValue(worker.families.get(cell.id)).has(APPROVED_PARITY_EXCEPTION),
    false,
  );
  // A refusal before dispatch is owed no provider exchange.
  assert.ok(excepted.exchangeRange.plannedMin < plain.exchangeRange.plannedMin);
});

test("the comparator allows an approved exception on the compiled side, and nothing else", () => {
  const approved = {
    classification: "sdk_ir_fidelity_failure",
    green: false,
    outcome: APPROVED_PARITY_EXCEPTION,
  };
  const legacyGreen = {
    classification: "pass",
    green: true,
    outcome: "semantic_pass_reduced_evidence",
  };
  const red = {
    classification: "sdk_ir_fidelity_failure",
    green: false,
    outcome: "assertion_failure",
  };
  const sealed = {
    kind: "sealed",
    slug: "aa/google",
    requestModel: "aa/google",
  } as const;
  assert.equal(allowed("PARITY_EXCEPTION"), true);
  const unrecorded = cellParityClass({
    cellId: CELL,
    left: undefined,
    right: approved,
    targets: { left: "gateway", right: "gateway-compiled" },
    bindings: { left: undefined, right: sealed },
    families: { left: undefined, right: undefined },
    tolerateRecordFlake: false,
  });
  assert.equal(unrecorded, "MISSING_RECORD");
  assert.equal(allowed(unrecorded), false);
  const unbound = cellParityClass({
    cellId: CELL,
    left: approved,
    right: approved,
    targets: { left: "gateway", right: "worker" },
    bindings: {
      left: sealed,
      right: {
        kind: "unbound",
        slug: "aa/google",
        reason: "synthetic missing authority",
      },
    },
    families: { left: undefined, right: undefined },
    tolerateRecordFlake: false,
  });
  assert.equal(unbound, "COMPILED_UNBOUND");
  assert.equal(allowed(unbound), false);
  const families = { left: undefined, right: undefined };
  const options = { tolerateRecordFlake: false };
  assert.equal(
    pairClass(approved, approved, families, options),
    "PARITY_EXCEPTION",
  );
  // A mismatched or missing refusal never inherits an approval.
  assert.equal(pairClass(approved, red, families, options), "DIFFER");
  assert.equal(allowed(pairClass(approved, red, families, options)), false);
  assert.equal(pairClass(legacyGreen, approved, families, options), "DIFFER");
});

function stepOf(id: string) {
  return fixtureValue(MOCKED_GATE_STEPS.find((step) => step.id === id));
}

function cellOf(
  step: GateStep,
  id: string,
  over: Partial<GateRunCell> = {},
): GateRunCell {
  return {
    cell_id: id,
    disposition: { green: true, outcome: "semantic_pass" },
    family: new Set(["semantic_pass"]),
    row:
      step.runtime === "compiled"
        ? {
            fidelity_header: "honoured",
            gateway_attempted: true,
            slug_binding: "sealed",
            target_runtime: "compiled",
          }
        : {},
    ...over,
  };
}

function gateWith(
  parityCell: Partial<GateRunCell>,
  clientVersion: string | undefined,
) {
  const replay = {
    exchanges: 12,
    fallbacks: { exposed: 0, served: 0, unattributed: 0 },
    minimum_exchanges: 4,
    mismatches: 0,
  };
  const runs = MOCKED_GATE_STEPS.map((step) =>
    summarizeRun({
      cells: [
        cellOf(step, `${step.id}::cell-0`),
        ...(step.id === "compiled-gateway-all"
          ? [cellOf(step, CELL, parityCell)]
          : []),
      ],
      clientVersions:
        clientVersion === undefined ? {} : { stirrup: clientVersion },
      exitCode: 0,
      replay: {
        ...replay,
        exempted_mismatches: 0,
      },
      runId: `run-${step.id}`,
      stamped: true,
      step,
    }),
  );
  const compareRecords = MOCKED_GATE_COMPARES.map((compare) =>
    summarizeCompare({
      compare,
      exitCode: 0,
      parity: {
        cells: [],
        counts: { MATCH_GREEN: 4 },
        gate: { passed: true, refusals: [] },
      },
    }),
  );
  const pair = LEGACY_STABLE;
  const parityExceptions = parityExceptionRecords([ENTRY], runs);
  const rules = gateRules({
    compareRecords,
    parityExceptions,
    runs,
  });
  const markdown = gateMarkdown({
    build: { gateway_dist_sha256: null, worker_packages_sha256: null },
    compares: compareRecords,
    generated_at: "2026-09-26T00:00:00.000Z",
    identity: {
      commit: "a".repeat(40),
      worktree_dirty: false,
      worktree_diff_sha256: null,
    },
    matrix_manifest_hash: "matrix",
    mode: "mocked",
    parity_exceptions: parityExceptions,
    unaudited_pins: [],
    result: gateResult(rules),
    rules,
    runs,
    schema: "gate-evidence.v3",
  });
  return { markdown, parityExceptions, rules, runs };
}

const LEGACY_STABLE = ["gateway", "worker"].map((gatewayVariant) => ({
  client_prerequisite: [],
  compared: 1,
  first: `legacy-${gatewayVariant}-all`,
  missing: null,
  second: `legacy-${gatewayVariant}-all-reversed`,
  serving_drift: [],
  gatewayVariant,
  unstable: [],
}));

const APPROVED_CELL: Partial<GateRunCell> = {
  disposition: { green: false, outcome: APPROVED_PARITY_EXCEPTION },
  family: new Set([
    "semantic_pass_reduced_evidence",
    APPROVED_PARITY_EXCEPTION,
  ]),
  row: {
    fidelity_header: "honoured",
    gateway_attempted: true,
    parity_exception: { approved_by: "Test Approver", matched: true },
    slug_binding: "sealed",
    target_runtime: "compiled",
  },
};

test("the gate lists every approved exception and holds a matched one to its refusal", () => {
  const matched = gateWith(APPROVED_CELL, "Stirrup 0.2.0");
  assert.equal(gateResult(matched.rules), "PASS");
  const run = fixtureValue(
    matched.runs.find((entry) => entry.step === "compiled-gateway-all"),
  );
  assert.deepEqual(run.failing_cells, []);
  assert.deepEqual(run.parity_exceptions, [
    { cell_id: CELL, matched: true, served: false },
  ]);
  // Never counted green: the outcome is its own.
  assert.equal(run.outcomes[APPROVED_PARITY_EXCEPTION], 1);
  assert.deepEqual(
    matched.parityExceptions[0]?.runs.map((entry) => entry.status),
    ["matched", "not run"],
  );
  assert.match(matched.markdown, /## Approved parity exceptions \(1\)/u);
  assert.match(
    matched.markdown,
    /- agent-native-compaction::stirrup-agent::responses::aa\/google::strict on gateway-compiled: legacy semantic_pass_reduced_evidence: include dropped unreported; compiled refuses unsupported at \$\.include; approved by Test Approver on 2026-09-26; revisit when the target reports include/u,
  );
  assert.doesNotMatch(matched.markdown, /warning:/u);
});

test("an excepted cell compiled passed outside its family is not one compiled served", () => {
  const outside = gateWith(
    {
      ...APPROVED_CELL,
      disposition: { green: true, outcome: "semantic_pass" },
      family: new Set([APPROVED_PARITY_EXCEPTION]),
      row: {
        classification: "pass",
        fidelity_header: "honoured",
        gateway_attempted: true,
        parity_exception: { approved_by: "Test Approver", matched: false },
        slug_binding: "sealed",
        target_runtime: "compiled",
      },
    },
    "Stirrup 0.2.0",
  );
  const run = fixtureValue(
    outside.runs.find((entry) => entry.step === "compiled-gateway-all"),
  );
  assert.deepEqual(run.parity_exceptions, [
    { cell_id: CELL, matched: false, served: false },
  ]);
});

test("a served exception matches only its classification, answered by a deployment", () => {
  const served: ParityException = {
    ...ENTRY,
    compiledOutcome: {
      publicErrorCode: "",
      refusedPaths: [],
      servedClassification: "client_compaction_unavailable",
    },
  };
  assert.deepEqual(parityExceptionProblems(served), []);
  const row = {
    classification: "client_compaction_unavailable",
    fidelity_header: "honoured",
    serving_deployment_answered: true,
  } as unknown as Parameters<typeof parityExceptionMatched>[1];
  assert.equal(parityExceptionMatched(served, row), true);
  for (const [label, changed] of [
    ["another classification", { classification: "pass" }],
    ["no deployment answered", { serving_deployment_answered: false }],
    ["the policy not honoured", { fidelity_header: "ignored" }],
  ] as const) {
    assert.equal(
      parityExceptionMatched(served, { ...row, ...changed } as typeof row),
      false,
      label,
    );
  }
  assert.deepEqual(
    parityExceptionProblems({
      ...served,
      compiledOutcome: {
        ...served.compiledOutcome,
        publicErrorCode: "unsupported",
      },
    }),
    ["a served outcome names a refusal"],
  );
  assert.deepEqual(
    parityExceptionProblems({
      ...served,
      compiledOutcome: { ...served.compiledOutcome, servedClassification: " " },
    }),
    ["no served classification"],
  );
});

test("a rule on one compiled target and a parity exception on the other agree when both refuse for the same reason", () => {
  // An invented rule on one cell and an invented exception on another give
  // the same reason. pairClass compares dispositions, not cell ids.
  const cell = (slug: string) =>
    `agent-tool-turn::copilot-cli::messages::${slug}::strict`;
  const base = {
    scenario: "agent-tool-turn",
    client: "copilot-cli",
    protocol: "messages",
    fidelity: "strict",
    target_runtime: "compiled" as const,
    fidelity_header: "honoured" as const,
    classification: "gateway_admission_failure",
    provider_dispatched: "unknown" as const,
    serving_deployment_answered: false,
    proxy_error_status: 422,
    proxy_error_code: "unsupported",
    http_status: 422,
    reason:
      '{"type":"session.error","data":{"errorType":"query","message":"422 the reasoning control $.reasoning.budgetTokens is not supported by this model; omit it","statusCode":422}}',
  };
  const gateway = {
    ...base,
    cell_id: cell("aa/fast"),
    slug: "aa/fast",
    target_kind: "gateway-compiled",
  };
  const worker = {
    ...base,
    cell_id: cell("aa/quality"),
    slug: "aa/quality",
    target_kind: "worker-compiled",
    parity_exception: { approved_by: "Test Approver", matched: true },
  };
  const rules: FidelityRule[] = [
    {
      clients: ["copilot-cli"],
      fidelities: ["strict"],
      protocols: ["messages"],
      publicReason: "reasoning-control-unadmitted",
      reasonFragments: [
        "$.reasoning.budgetTokens",
        "is not supported by this model",
      ],
      runtimes: ["compiled"],
      scenarios: ["agent-tool-turn"],
      slugs: ["aa/fast"],
      status: 422,
    },
  ];
  const exceptions: ParityException[] = [
    {
      ...ENTRY,
      cellId: cell("aa/quality"),
      targets: ["worker-compiled"],
      compiledOutcome: {
        publicErrorCode: "unsupported",
        refusedPaths: ["$.reasoning.budgetTokens"],
        publicReason: "reasoning-control-unadmitted",
        reasonFragments: [
          "$.reasoning.budgetTokens is not supported by this model",
        ],
      },
    },
  ];
  const disposition = (row: typeof gateway, target: string) => {
    const judged = integrationDisposition(row, rules);
    const refusal = refusalSignature(
      row,
      target,
      judged.outcome,
      rules,
      exceptions,
    );
    return {
      classification: row.classification,
      ...judged,
      ...(refusal === undefined ? {} : { refusal }),
    };
  };
  const left = disposition(worker, "worker-compiled");
  const right = disposition(gateway, "gateway-compiled");
  assert.equal(left.outcome, "approved_parity_exception");
  assert.equal(right.outcome, "expected_public_contract_rejection");
  assert.equal(left.refusal, "reason reasoning-control-unadmitted");
  assert.equal(right.refusal, left.refusal);
  const families = { left: undefined, right: undefined };
  const options = { tolerateRecordFlake: false };
  assert.equal(pairClass(left, right, families, options), "MATCH_REFUSAL");
  assert.equal(allowed("MATCH_REFUSAL"), true);
  assert.equal(
    pairClass(
      left,
      { ...right, refusal: "reason tool-requires-best-effort" },
      families,
      options,
    ),
    "DIFFER",
  );
  // A legacy lane's refusal carries no signature, so it never matches one.
  assert.equal(
    refusalSignature(
      { ...gateway, target_runtime: "legacy" },
      "gateway",
      "expected_public_contract_rejection",
    ),
    undefined,
  );
  assert.equal(
    pairClass(
      {
        classification: gateway.classification,
        ...integrationDisposition(gateway),
      },
      right,
      families,
      options,
    ) === "MATCH_REFUSAL",
    false,
  );
  // A refusal that names no reason, path or code has nothing to compare.
  assert.equal(
    refusalSignature(
      { ...gateway, reason: "request is not supported" },
      "gateway-compiled",
      "expected_fidelity_rejection",
    ),
    undefined,
  );
});
