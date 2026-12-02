import { TARGET_CAPABILITIES } from "../targets/capabilities.ts";
import assert from "node:assert/strict";
import { test } from "vitest";
import { buildMatrix, type MatrixCell } from "../matrix/cells.ts";
import { artifactSha256, integrationSummary } from "../report/summary.ts";
import { EndpointIntegrationRun } from "../run/run.ts";
import { writeRunArtifacts } from "../report/artifacts.ts";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FidelityRule } from "../matrix/expected-error-rules.ts";
import { resolveScope, cellRoute } from "../mock/scope.ts";
import { reasoningToolReplayDebt } from "../mock/recording-known-gaps.ts";
import {
  NOT_RE_QUALIFIED,
  NOT_REPRESENTABLE,
  notReQualified,
} from "../mock/not-re-qualified.ts";
import { renderResults } from "../report/render-results.ts";

test("an all-debt replay saves every undispatched required cell and renders debt rather than success", async () => {
  const root = await mkdtemp(join(tmpdir(), "aa-coverage-debt-"));
  try {
    const scope = await resolveScope("all", {
      targetKind: "gateway-compiled",
      environment: {},
    });
    const cells = scope.cells.filter(
      (cell) =>
        notReQualified(cell.id) !== undefined ||
        reasoningToolReplayDebt(cell, cellRoute(scope, cell)).length > 0,
    );
    const debt = cells.length;
    assert.ok(debt > 0);
    assert.deepEqual(
      cells
        .filter((cell) => notReQualified(cell.id))
        .map(({ id }) => id)
        .sort(),
      [...NOT_RE_QUALIFIED, ...NOT_REPRESENTABLE]
        .map(({ cell }) => cell)
        .sort(),
    );
    const run = new EndpointIntegrationRun({
      continuationCustody: "embedded",
      continuationHttpBoundary: "authenticated-entrypoint",
      apiKey: "synthetic-placeholder",
      authority: scope.authority!,
      bindings: scope.bindings,
      context: {
        apiKey: "synthetic-placeholder",
        baseUrl: "https://example.invalid",
        contextWindow: 4096,
        requestHeaders: {},
        codexBin: "codex",
        claudeBin: "claude",
        copilotBin: "copilot",
        stirrupPython: "python",
        temporaryRoot: join(root, "temporary"),
        mockReplayDiagnostics: true,
      },
      environment: {},
      harnessCommit: "a".repeat(40),
      preflight: {
        checks: [],
        errors: [],
        availableSlugs: new Set(),
        contextWindows: new Map(),
        providerScopes: new Map(),
        raw: { models: { responseText: "{}", headers: {}, status: 200 } },
        release: { commit_sha: "b".repeat(40) },
      },
      runDirectory: root,
      runId: "synthetic-debt-run",
      target: {
        baseUrl: "https://example.invalid",
        kind: "router",
        label: "synthetic",
        loopback: true,
        protocol: "router",
        source: "configured",
        gatewayVariant: "gateway-compiled",
        capabilities: TARGET_CAPABILITIES["gateway-compiled"],
      },
      temporaryRoot: join(root, "temporary"),
    });
    for (const cell of cells) {
      const result = await run.execute(cell);
      assert.equal(result.blocked, true);
      assert.equal(result.row.outcome, "coverage_debt");
      assert.equal(result.row.green, false);
      assert.equal(result.row.provider_dispatched, false);
      assert.equal(result.row.gateway_attempted, false);
      assert.equal(result.row.evidence_kind, "recording_coverage_debt");
      const pending = notReQualified(cell.id);
      if (pending !== undefined) {
        assert.ok(result.row.reason);
        assert.match(result.row.reason, /^NOT QUALIFIED:/u);
        for (const key of pending.fixtures)
          assert.ok(result.row.reason.includes(key));
      }
    }
    await run.finalize();
    const summary = JSON.parse(
      await readFile(join(root, "summary.json"), "utf8"),
    );
    assert.equal(summary.total_cells, debt);
    assert.equal(summary.green_cells, 0);
    const document = await renderResults(root);
    assert.match(
      document,
      new RegExp(`COVERAGE DEBT: ${debt} of ${debt} required cells excluded`),
    );
    assert.match(document, /not passes and provide no qualification/);
    assert.match(document, /NOT QUALIFIED/u);
    const coverage = document.split(
      "## Native scenario and interface coverage",
    )[1]!;
    const reportedDebt = [
      ...coverage.matchAll(/COVERAGE DEBT \((\d+)\)/gu),
    ].reduce((total, match) => total + Number(match[1]), 0);
    assert.equal(reportedDebt, debt);
    assert.doesNotMatch(coverage, /✅/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("selected refusal rules agree in saved attempts and finalized summary", async () => {
  const root = await mkdtemp(join(tmpdir(), "aa-selected-rules-"));
  try {
    const cells: MatrixCell[] = [0, 1].map((index) => ({
      id: `selected-refusal-${index}`,
      client: "http",
      protocol: "responses",
      scenario: "agent-tool-turn",
      slug: "synthetic-rule-slug",
      fidelity: "strict",
      static_limitation: undefined,
    }));
    const rules: FidelityRule[] = [
      {
        clients: ["http"],
        protocols: ["responses"],
        scenarios: ["agent-tool-turn"],
        slugs: ["synthetic-rule-slug"],
        fidelities: ["strict"],
        runtimes: ["compiled"],
        targets: ["gateway-compiled"],
        paths: ["$.synthetic.required"],
        exactPaths: true,
        status: 422,
        requireStatus: true,
      },
    ];
    const run = new EndpointIntegrationRun({
      continuationCustody: "embedded",
      continuationHttpBoundary: "authenticated-entrypoint",
      apiKey: "synthetic-placeholder",
      context: {
        apiKey: "synthetic-placeholder",
        baseUrl: "https://example.invalid",
        contextWindow: 4096,
        requestHeaders: {},
        codexBin: "codex",
        claudeBin: "claude",
        copilotBin: "copilot",
        stirrupPython: "python",
        temporaryRoot: root,
      },
      environment: {},
      harnessCommit: "a".repeat(40),
      preflight: {
        checks: [],
        errors: [],
        availableSlugs: new Set(),
        contextWindows: new Map(),
        providerScopes: new Map(),
        raw: { models: { responseText: "{}", headers: {}, status: 200 } },
        release: { commit_sha: "b".repeat(40) },
      },
      runDirectory: root,
      runId: "selected-rules",
      target: {
        baseUrl: "https://example.invalid",
        kind: "router",
        label: "synthetic",
        loopback: false,
        protocol: "router",
        source: "configured",
        gatewayVariant: "gateway-compiled",
        capabilities: TARGET_CAPABILITIES["gateway-compiled"],
      },
      temporaryRoot: join(root, "temporary"),
      fidelityRules: rules,
    });
    assert.ok(Object.isFrozen(run.fidelityRules[0]));
    assert.ok(Object.isFrozen(run.fidelityRules[0]!.paths));
    (rules[0]!.paths as string[]).splice(0, 1, "$.mutated.after-selection");
    rules.splice(0);
    for (const [index, cell] of cells.entries()) {
      run.register(cell);
      await run.saveRow(cell, {
        run_id: run.runId,
        timestamp: "2026-10-14T00:00:00.000Z",
        commit_sha: "b".repeat(40),
        phase: "endpoint-integration",
        boundary: "gateway",
        gateway_attempted: true,
        supportability: {},
        cell_id: cell.id,
        client: cell.client,
        protocol: cell.protocol,
        scenario: cell.scenario,
        slug: cell.slug,
        fidelity: cell.fidelity,
        classification: "sdk_ir_fidelity_failure",
        provider_dispatched: false,
        fidelity_header: "honoured",
        http_status: 422,
        reason: `request cannot be represented: ${index === 0 ? "$.synthetic.required" : "$.synthetic.other"}`,
      });
    }
    await run.finalize();
    const attempts = (await readFile(join(root, "attempts.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      attempts.map(({ green, outcome }) => ({ green, outcome })),
      [
        { green: true, outcome: "expected_fidelity_rejection" },
        { green: false, outcome: "assertion_failure" },
      ],
    );
    const summary = JSON.parse(
      await readFile(join(root, "summary.json"), "utf8"),
    );
    assert.equal(summary.green_cells, 1);
    assert.equal(summary.assertion_failures, 1);
    assert.equal(summary.total_attempts, 2);
    assert.equal(summary.recorded_cells, 2);
    assert.equal(summary.unresolved_cells, 1);
    assert.deepEqual(summary.outcomes, {
      expected_fidelity_rejection: 1,
      assertion_failure: 1,
    });
    const manifest = JSON.parse(
      await readFile(join(root, "manifest.json"), "utf8"),
    );
    assert.equal(manifest.gateway_variant, "gateway-compiled");
    assert.equal(manifest.complete_cell_count, 2);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("artifact hashing remains defined when model discovery is not JSON", () => {
  assert.match(artifactSha256("Forbidden"), /^[0-9a-f]{64}$/u);
  assert.notEqual(artifactSha256("Forbidden"), artifactSha256("{}"));
});

test("attempt numbering continues from append-only evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "aa-endpoint-attempt-test-"));
  const apiKey = `aar_dev_np.devh_${"d".repeat(32)}.${"E".repeat(43)}`;
  const [cell] = (await buildMatrix()).filter(
    (candidate) => candidate.static_limitation !== undefined,
  );
  const options: ConstructorParameters<typeof EndpointIntegrationRun>[0] = {
    continuationCustody: "embedded",
    continuationHttpBoundary: "authenticated-entrypoint",
    apiKey,
    context: {
      apiKey,
      baseUrl: "https://example.invalid",
      contextWindow: 4096,
      requestHeaders: {},
      codexBin: "codex",
      claudeBin: "claude",
      copilotBin: "copilot",
      stirrupPython: "python",
      temporaryRoot: root,
    },
    environment: {},
    harnessCommit: "a".repeat(40),
    preflight: {
      checks: [],
      errors: [],
      availableSlugs: new Set(),
      contextWindows: new Map(),
      providerScopes: new Map(),
      raw: { models: { responseText: "{}", headers: {}, status: 200 } },
      release: { commit_sha: "b".repeat(40) },
    },
    runDirectory: root,
    runId: "attempt-test",
    target: {
      baseUrl: "https://example.invalid",
      kind: "router",
      label: "test",
      loopback: false,
      protocol: "router",
      source: "configured",
      gatewayVariant: "worker",
      capabilities: TARGET_CAPABILITIES.worker,
    },
    temporaryRoot: join(root, "temporary"),
  };
  try {
    await new EndpointIntegrationRun(options).recordStatic(cell);
    await new EndpointIntegrationRun(options).recordStatic(cell);
    const attempts = (await readFile(join(root, "attempts.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      attempts.map((row) => row.attempt),
      [1, 2],
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Vitest artifact summary counts preflight and prerequisite failures", () => {
  const cells = [{ id: "passing-cell" }];
  const attempts = [
    {
      cell_id: "passing-cell",
      classification: "pass",
      evidence_level: "response_headers",
    },
  ];
  const summary = integrationSummary(
    cells,
    attempts,
    ["model discovery failed"],
    ["codex-cli missing"],
  );
  assert.equal(summary.green_cells, 1);
  assert.equal(summary.assertion_failures, 2);
  assert.deepEqual(summary.prerequisite_errors, ["codex-cli missing"]);
});

test("the run manifest records the gateway variant the run drove", async () => {
  const root = await mkdtemp(join(tmpdir(), "aa-router-manifest-"));
  try {
    const run = {
      participatingCells: new Map(),
      attemptsPath: join(root, "attempts.jsonl"),
      preflight: {
        release: null,
        raw: { models: { responseText: "{}" } },
        errors: [],
      },
      runDirectory: root,
      runId: "run-1",
      harnessCommit: "harness",
      target: {
        protocol: "router",
        baseUrl: "http://127.0.0.1:1",
        label: "gateway",
        gatewayVariant: "gateway-compiled",
      },
      bindings: new Map(),
      clientVersions: {},
      startedAt: "2026-10-14T00:00:00.000Z",
      secrets: [],
      prerequisiteErrors: () => [],
    } as unknown as EndpointIntegrationRun;
    await writeRunArtifacts(run);
    const manifest = JSON.parse(
      await readFile(join(root, "manifest.json"), "utf8"),
    );
    assert.equal(manifest.gateway_variant, "gateway-compiled");
    assert.equal("target_surface" in manifest, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
