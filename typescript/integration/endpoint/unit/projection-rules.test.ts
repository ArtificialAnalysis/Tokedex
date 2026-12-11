import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { isDeepStrictEqual } from "node:util";

import { buildMatrix, cellKey } from "../matrix/cells.ts";
import { TEST_CATALOGUE_PATH } from "../config/paths.ts";
import { readCatalogue } from "../config/catalogue.ts";
import {
  assertScopeCells,
  runExchangeMinimum,
  scopeDispositions,
  scopeVerdict,
} from "../mock/run-shared.ts";
import { resolveScope } from "../mock/scope.ts";
import { readAttempts } from "../report/evidence-store.ts";
import { EndpointIntegrationRun } from "../run/run.ts";
import { TARGET_CAPABILITIES } from "../targets/capabilities.ts";
import { compiledRoute, replayUnready } from "../targets/compiled-route.ts";
import { fixtureValue } from "./fixture-values.ts";
import { compiledCellFixtures, requiredFixtureKeys } from "../mock/scope.ts";
import {
  compiledExclusionsRule,
  MOCKED_GATE_STEPS,
  summarizeRun,
} from "../mock/gate-evidence.ts";
import { allowed, cellParityClass } from "../mock/parity-classes.ts";
import { type FidelityRule } from "../matrix/expected-error-rules.ts";

// Removed projection rules must not accept old refusal rows on gateway variants.
const ONE_SHOT =
  "non-agent-one-shot::curl::chat-completions::aa/openai::strict";
const PROJECTION_REASON =
  'HTTP 400: {"error":{"code":"gateway.fidelity.encrypted_reasoning_projection","details":{"issues":[{"code":"gateway.fidelity.encrypted_reasoning_projection","fidelity":"unsupported","path":"$.responses[0].output[0].encryptedContent"}]},"type":"invalid_request_error"}}';

test("selected pins control admission, fixture budgets and persisted missing-row verdicts", async () => {
  const root = await mkdtemp(join(tmpdir(), "aa-selected-pins-"));
  try {
    const pins = [
      {
        cellId: ONE_SHOT,
        targets: ["gateway-compiled" as const],
        reason: "synthetic pin",
        evidence: "synthetic review",
        since: "2026-10-21",
      },
    ];
    const options = {
      targetKind: "gateway",
      environment: {},
      gate: true,
      cataloguePath: TEST_CATALOGUE_PATH,
      slugs: ["aa/openai"],
      parityExceptions: [],
    };
    await assert.rejects(
      resolveScope("cells", {
        ...options,
        cellIds: [ONE_SHOT],
        pinnedCells: pins,
      }),
      /is pinned/u,
    );
    const selected = await resolveScope("non-agent", {
      ...options,
      pinnedCells: pins,
    });
    const control = await resolveScope("non-agent", {
      ...options,
      pinnedCells: [],
    });
    pins[0]!.targets.splice(0);
    pins[0]!.reason = "mutated";
    assert.equal(selected.pinnedCells[0]?.reason, "synthetic pin");
    assert.equal(Object.isFrozen(selected.pinnedCells[0]?.targets), true);
    const pair = {
      cellId: ONE_SHOT,
      left: undefined,
      right: undefined,
      targets: { left: selected.targetKind, right: control.targetKind },
      bindings: { left: undefined, right: undefined },
      families: { left: undefined, right: undefined },
      tolerateRecordFlake: false,
    };
    assert.equal(
      cellParityClass({
        ...pair,
        pinnedCells: { left: selected.pinnedCells, right: control.pinnedCells },
      }),
      "PINNED",
    );
    assert.notEqual(
      cellParityClass({
        ...pair,
        pinnedCells: { left: control.pinnedCells, right: control.pinnedCells },
      }),
      "PINNED",
    );
    const step = fixtureValue(
      MOCKED_GATE_STEPS.find((entry) => entry.target === selected.targetKind),
    );
    const run = summarizeRun({
      step,
      runId: "synthetic",
      exitCode: 0,
      stamped: true,
      cells: [],
      excluded: { pinned: [ONE_SHOT], gateway_variant_limited: [] },
    });
    assert.equal(
      compiledExclusionsRule([run], [step], selected.pinnedCells).passed,
      true,
    );
    assert.equal(
      compiledExclusionsRule([run], [step], control.pinnedCells).passed,
      false,
    );
    assert.ok(selected.clientRequestCeiling < control.clientRequestCeiling);
    assert.ok(
      selected.exchangeRange.plannedMin < control.exchangeRange.plannedMin,
    );
    assert.ok(
      requiredFixtureKeys(selected).length <=
        requiredFixtureKeys(control).length,
    );
    assert.equal(
      compiledCellFixtures(selected).some(({ cellId }) => cellId === ONE_SHOT),
      false,
    );
    assert.equal(
      compiledCellFixtures(control).some(({ cellId }) => cellId === ONE_SHOT),
      true,
    );
    await writeFile(join(root, "attempts.jsonl"), "");
    assert.equal(
      (await scopeVerdict(root, control)).missing_cells -
        (await scopeVerdict(root, selected)).missing_cells,
      1,
    );
    const admitted = await resolveScope("cells", {
      ...options,
      cellIds: [ONE_SHOT],
      pinnedCells: pins,
    });
    assert.deepEqual(admitted.cellIds, [ONE_SHOT]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("selected exception snapshot supplies persisted refusal signatures without global fallback", async () => {
  const root = await mkdtemp(join(tmpdir(), "aa-selected-exception-"));
  try {
    const exception = {
      approvedBy: "Test Approver",
      approvedOn: "2026-09-26",
      clientVersion: "fixture 1.0.0",
      evidence: "invented for this test",
      legacyOutcome: "invented for this test",
      reason: "invented for this test",
      revisitWhen: "invented for this test",
      cellId: ONE_SHOT,
      targets: ["gateway-compiled" as const],
      compiledOutcome: {
        publicErrorCode: "synthetic",
        refusedPaths: ["$.synthetic"],
        publicReason: "tool-requires-best-effort" as const,
      },
    };
    const scope = await resolveScope("cells", {
      targetKind: "gateway",
      environment: {},
      gate: true,
      cataloguePath: TEST_CATALOGUE_PATH,
      slugs: ["aa/openai"],
      pinnedCells: [],
      cellIds: [ONE_SHOT],
      parityExceptions: [exception],
    });
    exception.targets.splice(0);
    exception.compiledOutcome.refusedPaths.splice(0);
    assert.deepEqual(scope.parityExceptions[0]?.compiledOutcome.refusedPaths, [
      "$.synthetic",
    ]);
    assert.equal(
      Object.isFrozen(scope.parityExceptions[0]?.compiledOutcome),
      true,
    );
    await writeFile(
      join(root, "attempts.jsonl"),
      `${JSON.stringify({ cell_id: ONE_SHOT, target_runtime: "compiled", classification: "gateway_admission_failure", fidelity_header: "honoured", provider_dispatched: false, proxy_error_code: "synthetic", parity_exception: { matched: true }, reason: 'HTTP 422: {"error":{"details":{"issues":[{"path":"$.synthetic"}]}}}' })}\n`,
    );
    const selected = await scopeDispositions(
      root,
      scope.cellIds,
      scope.targetKind,
      scope.fidelityRules,
      scope.parityExceptions,
    );
    const control = await scopeDispositions(
      root,
      scope.cellIds,
      scope.targetKind,
      scope.fidelityRules,
      [],
    );
    assert.equal(
      selected[ONE_SHOT]?.refusal,
      "reason tool-requires-best-effort",
    );
    assert.equal(control[ONE_SHOT]?.refusal, undefined);
    assert.equal(selected[ONE_SHOT]?.outcome, "approved_parity_exception");
    const comparisonAllowed = (dispositions: typeof selected) =>
      allowed(
        cellParityClass({
          cellId: ONE_SHOT,
          left: dispositions[ONE_SHOT],
          right: dispositions[ONE_SHOT],
          targets: { left: scope.targetKind, right: scope.targetKind },
          bindings: { left: undefined, right: undefined },
          families: {
            left: scope.families.get(ONE_SHOT),
            right: scope.families.get(ONE_SHOT),
          },
          tolerateRecordFlake: false,
        }),
      );
    assert.equal(comparisonAllowed(selected), true);
    for (const parityExceptions of [
      [],
      [
        {
          ...scope.parityExceptions[0]!,
          compiledOutcome: {
            ...scope.parityExceptions[0]!.compiledOutcome,
            refusedPaths: ["$.different"],
            publicReason: "chat-tools-require-effort-none" as const,
          },
        },
      ],
    ]) {
      const policy = { ...scope, parityExceptions };
      const dispositions = await scopeDispositions(
        root,
        scope.cellIds,
        scope.targetKind,
        scope.fidelityRules,
        parityExceptions,
      );
      assert.equal(dispositions[ONE_SHOT]?.outcome, "assertion_failure");
      assert.equal(dispositions[ONE_SHOT]?.refusal, undefined);
      assert.equal((await scopeVerdict(root, policy)).out_of_family_cells, 1);
      assert.equal(comparisonAllowed(dispositions), false);
    }
    assert.equal((await scopeVerdict(root, scope)).out_of_family_cells, 0);
    for (const [name, provenance, approved] of [
      [
        "explicit gateway",
        { target_kind: "gateway", target_runtime: "compiled" },
        true,
      ],
      [
        "compiled alias",
        { target_kind: "gateway-compiled", target_runtime: "compiled" },
        true,
      ],
      ["missing target", { target_runtime: "compiled" }, true],
      [
        "wrong target",
        { target_kind: "worker", target_runtime: "compiled" },
        false,
      ],
      [
        "legacy runtime",
        { target_kind: "gateway", target_runtime: "legacy" },
        false,
      ],
      ["missing runtime", { target_kind: "gateway" }, false],
      [
        "false flag",
        { target_runtime: "compiled", parity_exception: { matched: false } },
        false,
      ],
      [
        "absent flag",
        { target_runtime: "compiled", parity_exception: undefined },
        false,
      ],
    ] as const) {
      await writeFile(
        join(root, "attempts.jsonl"),
        `${JSON.stringify({ cell_id: ONE_SHOT, classification: "gateway_admission_failure", fidelity_header: "honoured", provider_dispatched: false, proxy_error_code: "synthetic", parity_exception: { matched: true }, reason: 'HTTP 422: {"error":{"details":{"issues":[{"path":"$.synthetic"}]}}}', ...provenance })}\n`,
      );
      const dispositions = await scopeDispositions(
        root,
        scope.cellIds,
        scope.targetKind,
        scope.fidelityRules,
        scope.parityExceptions,
      );
      assert.equal(
        dispositions[ONE_SHOT]?.outcome,
        approved ? "approved_parity_exception" : "assertion_failure",
        name,
      );
      assert.equal(
        dispositions[ONE_SHOT]?.refusal,
        approved ? "reason tool-requires-best-effort" : undefined,
        name,
      );
      assert.equal(
        (await scopeVerdict(root, scope)).out_of_family_cells,
        approved ? 0 : 1,
        name,
      );
      assert.equal(comparisonAllowed(dispositions), approved, name);
      console.log(
        JSON.stringify({ name, disposition: dispositions[ONE_SHOT], approved }),
      );
    }
    await writeFile(
      join(root, "attempts.jsonl"),
      `${JSON.stringify({ cell_id: ONE_SHOT, target_runtime: "compiled", classification: "gateway_admission_failure", parity_exception: { matched: true }, reason: "synthetic missing proof" })}\n`,
    );
    const unproven = await scopeDispositions(
      root,
      scope.cellIds,
      scope.targetKind,
      scope.fidelityRules,
      scope.parityExceptions,
    );
    assert.equal(unproven[ONE_SHOT]?.outcome, "assertion_failure");
    assert.equal(unproven[ONE_SHOT]?.refusal, undefined);
    assert.equal(comparisonAllowed(unproven), false);
    assert.equal((await scopeVerdict(root, scope)).out_of_family_cells, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("selected empty execution scopes reject rather than matching unrelated tests", async () => {
  const options = {
    targetKind: "gateway",
    environment: {},
    gate: true,
    cataloguePath: TEST_CATALOGUE_PATH,
    slugs: ["aa/openai"],
    pinnedCells: [],
    parityExceptions: [],
  };
  await assert.rejects(
    resolveScope("pinned-live", { ...options, pinnedCells: [] }),
    /no execution or audit cells/u,
  );
  const nonAgent = await resolveScope("non-agent", options);
  assert.ok(nonAgent.cellIds.length > 0);
  const pinnedCells = nonAgent.cellIds.map((cellId) => ({
    cellId,
    targets: ["gateway-compiled" as const],
    reason: "synthetic pin",
    evidence: "synthetic review",
    since: "2026-10-21",
  }));
  await assert.rejects(
    resolveScope("non-agent", { ...options, pinnedCells }),
    /no execution or audit cells/u,
  );
});

// Scope authority is the routing view of the catalogue the caller named.
function assertNamedCatalogueAuthority(authority: unknown) {
  assert.ok(
    isDeepStrictEqual(authority, readCatalogue(TEST_CATALOGUE_PATH, "routes")),
    "scope authority is not the named catalogue's routing view",
  );
}

test("selected scope rules survive caller mutation and reconstruct persisted refusals", async () => {
  const root = await mkdtemp(join(tmpdir(), "aa-selected-scope-"));
  try {
    const authorityOptions = {
      cataloguePath: TEST_CATALOGUE_PATH,
      slugs: ["aa/openai"],
      pinnedCells: [],
      parityExceptions: [],
    };
    const targets = ["gateway-compiled"];
    const reasonFragments = ["synthetic selected admission"];
    const rules: FidelityRule[] = [
      {
        clients: ["curl"],
        protocols: ["chat-completions"],
        scenarios: ["non-agent-one-shot"],
        slugs: ["aa/openai"],
        fidelities: ["strict"],
        runtimes: ["compiled"],
        targets,
        refusalOnlyTargets: ["gateway-compiled"],
        publicReason: "tool-requires-best-effort",
        reasonFragments,
        status: 422,
      },
    ];
    const scope = await resolveScope("cells", {
      targetKind: "gateway",
      environment: {},
      gate: true,
      cellIds: [ONE_SHOT],
      fidelityRules: rules,
      ...authorityOptions,
    });
    assertNamedCatalogueAuthority(scope.authority);
    targets.splice(0);
    reasonFragments.splice(0);
    rules.splice(0);
    assert.equal(Object.isFrozen(scope.fidelityRules), true);
    assert.equal(scope.fidelityRules.length, 1);
    assert.deepEqual(scope.cellIds, [ONE_SHOT]);
    assert.deepEqual(
      [...fixtureValue(scope.families.get(ONE_SHOT))],
      ["expected_public_contract_rejection"],
    );
    const row = {
      cell_id: ONE_SHOT,
      client: "curl",
      protocol: "chat-completions",
      scenario: "non-agent-one-shot",
      slug: "aa/openai",
      fidelity: "strict",
      classification: "gateway_admission_failure",
      target_runtime: "compiled",
      fidelity_header: "honoured",
      http_status: 422,
      gateway_attempted: true,
      provider_dispatched: false,
      reason: "HTTP 422: synthetic selected admission",
    };
    await writeFile(join(root, "attempts.jsonl"), `${JSON.stringify(row)}\n`);
    assert.deepEqual(
      (
        await scopeDispositions(
          root,
          scope.cellIds,
          scope.targetKind,
          scope.fidelityRules,
        )
      )[ONE_SHOT],
      {
        classification: "gateway_admission_failure",
        green: true,
        outcome: "expected_public_contract_rejection",
        refusal: "reason tool-requires-best-effort",
      },
    );
    assert.equal(
      (await scopeDispositions(root, scope.cellIds, scope.targetKind))[ONE_SHOT]
        ?.green,
      false,
    );
    await assertScopeCells(root, scope);
    assert.equal((await scopeVerdict(root, scope)).out_of_family_cells, 0);
    assert.equal(await runExchangeMinimum(root, scope), 0);
    await writeFile(
      join(root, "attempts.jsonl"),
      `${JSON.stringify({ ...row, http_status: 400, reason: "HTTP 400: synthetic selected admission" })}\n`,
    );
    assert.equal(
      (
        await scopeDispositions(
          root,
          scope.cellIds,
          scope.targetKind,
          scope.fidelityRules,
        )
      )[ONE_SHOT]?.green,
      false,
    );
    await assert.rejects(
      assertScopeCells(root, scope),
      /scope cells are not in their expected dispositions/u,
    );
    assert.equal((await scopeVerdict(root, scope)).out_of_family_cells, 1);
    const defaultScope = await resolveScope("cells", {
      targetKind: "gateway",
      environment: {},
      gate: true,
      cellIds: [ONE_SHOT],
      ...authorityOptions,
    });
    assertNamedCatalogueAuthority(defaultScope.authority);
    await writeFile(
      join(root, "attempts.jsonl"),
      `${JSON.stringify({ ...row, classification: "pass", evidence_level: "response_headers", provider_dispatched: true, http_status: 200, reason: "synthetic served answer" })}\n`,
    );
    await assertScopeCells(root, defaultScope);
    assert.equal(await runExchangeMinimum(root, defaultScope), 1);
    assert.equal(await runExchangeMinimum(root, scope), 0);
    await assert.rejects(
      assertScopeCells(root, scope),
      /scope cells are not in their expected dispositions/u,
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

// The bundled matrix's curl Chat cells on a route served only on the
// OpenAI-compatible Chat wire, whose encrypted reasoning the removed
// projection rules refused. OpenAI itself serves no Chat deployment, so any
// host on that wire stands in. A member replay leaves unready (a
// tenant-templated host's) serves nothing in these runs, so it does not count.
async function openAiChatCells() {
  const matrix = await buildMatrix();
  const { compiled } = readCatalogue();
  const curlChat = (scenario: string, slug: string) =>
    cellKey({
      scenario,
      client: "curl",
      protocol: "chat-completions",
      slug,
      fidelity: "strict",
    });
  const slug = fixtureValue(
    [...new Set(matrix.map((cell) => cell.slug))].find((candidate) => {
      const deployments = (
        compiledRoute(compiled as never, candidate, "chat-completions")
          ?.deployments ?? []
      ).filter((deployment) => !replayUnready(deployment));
      return (
        deployments.length > 0 &&
        deployments.every(
          ({ providerDialectId }) =>
            providerDialectId === "openai.chat-completions",
        ) &&
        ["non-agent-transcript-replay", "non-agent-one-shot"].every(
          (scenario) =>
            matrix.some((cell) => cell.id === curlChat(scenario, candidate)),
        )
      );
    }),
  );
  return {
    matrix,
    transcript: curlChat("non-agent-transcript-replay", slug),
    oneShot: curlChat("non-agent-one-shot", slug),
  };
}

test("legacy projection rules do not shape current compiled Worker families", async () => {
  const { transcript, oneShot } = await openAiChatCells();
  const worker = await resolveScope("all", { targetKind: "worker" });
  const gateway = await resolveScope("all", { targetKind: "gateway" });
  const refuses = (scope: typeof worker, cellId: string) =>
    fixtureValue(scope.families.get(cellId)).has("expected_fidelity_rejection");
  assert.equal(refuses(worker, transcript), false);
  assert.equal(refuses(gateway, transcript), false);
  // Live, luna refused on transcript-replay, not on one-shot.
  assert.equal(refuses(worker, oneShot), false);
});

test("every router row names its current runtime and legacy Worker refusals stay out of compiled family", async () => {
  const { matrix, transcript } = await openAiChatCells();
  const cell = fixtureValue(
    matrix.find((candidate) => candidate.id === transcript),
  );
  const saved = async (gatewayVariant: "worker" | "gateway") => {
    const root = await mkdtemp(join(tmpdir(), "aa-projection-rule-"));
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
        parityExceptions: [],
        preflight: {
          availableSlugs: new Set(),
          checks: [],
          contextWindows: new Map(),
          errors: [],
          providerScopes: new Map(),
          raw: { models: { headers: {}, responseText: "{}", status: 200 } },
        },
        runDirectory: root,
        runId: "projection-rule",
        target: {
          baseUrl: "http://127.0.0.1:1",
          capabilities: TARGET_CAPABILITIES[gatewayVariant],
          kind: "router",
          label: "projection rule fixture",
          loopback: true,
          protocol: "router",
          source: "configured",
          gatewayVariant,
        },
        temporaryRoot: root,
      });
      await run.saveRow(cell, {
        boundary: "gateway_or_edge",
        cell_id: cell.id,
        classification: "sdk_ir_fidelity_failure",
        client: cell.client,
        commit_sha: "c".repeat(40),
        fidelity: cell.fidelity,
        gateway_attempted: true,
        http_status: 400,
        phase: "endpoint-integration",
        protocol: cell.protocol,
        provider_dispatched: false,
        reason: PROJECTION_REASON,
        run_id: "projection-rule",
        scenario: cell.scenario,
        slug: cell.slug,
        supportability: { owner: "sdk_ir" },
        timestamp: "2026-09-26T00:00:00.000Z",
      });
      const [row] = await readAttempts(join(root, "attempts.jsonl"));
      return row as
        | {
            target_kind?: string;
            target_runtime?: string;
            outcome?: string;
            green?: boolean;
          }
        | undefined;
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  };
  const worker = await saved("worker");
  assert.equal(worker?.target_kind, "worker");
  assert.equal(worker?.target_runtime, "compiled");
  assert.equal(worker?.outcome, "assertion_failure");
  assert.equal(worker?.green, false);
  const gateway = await saved("gateway");
  assert.equal(gateway?.target_kind, "gateway");
  assert.equal(gateway?.target_runtime, "compiled");
  assert.equal(gateway?.outcome, "assertion_failure");
  assert.equal(gateway?.green, false);
});

test("a row recorded before rows named their target is read with its run's target", async () => {
  const root = await mkdtemp(join(tmpdir(), "aa-projection-read-"));
  try {
    // A strict Stirrup Chat tool-turn refusal at $.reasoning.effort, held
    // to the Worker alone so the run's target decides the row. The rule and
    // its invented slug are the test's own: dispositions read rows alone.
    const slug = "fixture-lab/fixture-model";
    const rules: FidelityRule[] = [
      {
        clients: ["stirrup-agent"],
        exactPaths: true,
        fidelities: ["strict"],
        paths: ["$.reasoning.effort"],
        protocols: ["chat-completions"],
        runtimes: ["compiled"],
        scenarios: ["agent-tool-turn"],
        slugs: [slug],
        status: 422,
        targets: ["worker-compiled"],
        refusalOnlyTargets: ["worker-compiled"],
      },
    ];
    const TARGETED = cellKey({
      scenario: "agent-tool-turn",
      client: "stirrup-agent",
      protocol: "chat-completions",
      slug,
      fidelity: "strict",
    });
    // A compiled receipt can inherit its target from the containing run.
    const row = {
      cell_id: TARGETED,
      classification: "sdk_ir_fidelity_failure",
      client: "stirrup-agent",
      evidence_kind: "endpoint_black_box",
      fidelity: "strict",
      gateway_attempted: true,
      http_status: 422,
      protocol: "chat-completions",
      provider_dispatched: false,
      target_runtime: "compiled",
      fidelity_header: "honoured",
      reason:
        'HTTP 422: {"error":{"code":"fidelity_loss","details":{"issues":[{"code":"fidelity_loss","fidelity":"approximate","path":"$.reasoning.effort"}]},"type":"invalid_request_error"}}',
      scenario: "agent-tool-turn",
      slug,
    };
    await writeFile(join(root, "attempts.jsonl"), `${JSON.stringify(row)}\n`);
    assert.deepEqual(
      (await scopeDispositions(root, [TARGETED], "worker", rules))[TARGETED],
      {
        classification: "sdk_ir_fidelity_failure",
        green: true,
        outcome: "expected_fidelity_rejection",
        refusal: "paths $.reasoning.effort; codes ",
      },
    );
    assert.deepEqual(
      (await scopeDispositions(root, [TARGETED], "gateway", rules))[TARGETED],
      {
        classification: "sdk_ir_fidelity_failure",
        green: false,
        outcome: "assertion_failure",
      },
    );
    // A row that names its target keeps it, whatever run it is read with.
    await writeFile(
      join(root, "attempts.jsonl"),
      `${JSON.stringify({ ...row, target_kind: "worker" })}\n`,
    );
    assert.equal(
      (await scopeDispositions(root, [TARGETED], "gateway", rules))[TARGETED]
        ?.outcome,
      "expected_fidelity_rejection",
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
