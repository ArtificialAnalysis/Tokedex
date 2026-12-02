import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "vitest";

import { INTEGRATION_ROOT } from "../config/paths.ts";
import { resolveScope } from "../mock/scope.ts";
import {
  INDEX_GROUPS_RECORD_ENV,
  INDEX_GROUPS_RECORD_SCOPE,
} from "../matrix/index-groups-record-cells.ts";
import { harnessEnvironment } from "../mock/run-shared.ts";
import { RECORD_SELECTION_ENV } from "../config/record-selection.ts";
import { MEMBER_BINDINGS_ENV } from "../targets/slug-bindings.ts";
import { REQUEST_BUDGETS_ENV } from "../config/request-budgets.ts";
import {
  registerEndpointIntegrationSuite,
  type EndpointSuiteBindings,
} from "../register-suite.ts";
import { integrationDisposition } from "../report/classify.ts";
import type { MatrixCell } from "../matrix/cells.ts";

test("recording entrypoint collects the Fireworks scope without credentials or run hooks", async () => {
  const scope = await resolveScope("fireworks-record", {
    environment: {},
    targetKind: "gateway-compiled",
    record: true,
  });
  // Use Vitest's real collection mode, not static parsing: module-level
  // failures must fail this test, but provider/run lifecycle hooks must not run.
  const collect = (nameFilter?: string): { name: string; file: string }[] => {
    const result = spawnSync(
      process.execPath,
      [
        join(INTEGRATION_ROOT, "node_modules/vitest/vitest.mjs"),
        "list",
        "--config",
        "vitest.live.config.ts",
        "--json",
        ...(nameFilter === undefined ? [] : ["-t", nameFilter]),
      ],
      {
        cwd: INTEGRATION_ROOT,
        // Do not inherit credentials or target URLs; vitest.live.config.ts separately
        // disables Vite's automatic dotenv loading with envDir: false.
        env: {
          PATH: process.env.PATH,
          AA_ROUTER_INTEGRATION_MATRIX_CONTRACT: scope.matrixContract,
        },
        encoding: "utf8",
        timeout: 30_000,
        maxBuffer: 4 * 1024 * 1024,
      },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    return JSON.parse(result.stdout);
  };
  const all = collect();
  assert.ok(all.length > 0);
  assert.ok(
    all.every(
      ({ file }) =>
        file === join(INTEGRATION_ROOT, "endpoint.integration.test.ts"),
    ),
  );
  const filter = new RegExp(scope.nameFilter);
  const matched = all.filter(({ name }) => filter.test(name));
  const matchedIds = matched.map(({ name }) =>
    name.slice(name.lastIndexOf(" > ") + 3),
  );
  assert.ok(scope.cellIds.length > 0);
  assert.deepEqual(matchedIds.sort(), [...scope.cellIds].sort());
  assert.deepEqual(
    collect(scope.nameFilter)
      .map(({ name }) => name)
      .sort(),
    matched.map(({ name }) => name).sort(),
  );
});

test("named index recording collects exactly its approved real-client cells through the child contract", async () => {
  const scope = await resolveScope(INDEX_GROUPS_RECORD_SCOPE, {
    environment: {},
    targetKind: "gateway-compiled",
    record: true,
  });
  const child = harnessEnvironment(
    {
      baseUrl: "http://127.0.0.1:1",
      bearer: "fixture-only",
      kind: "gateway-compiled",
    },
    "fixture-index-collection",
    {
      indexGroupsRecord: true,
      memberBindings: scope.memberBindings,
      requestBudgets: scope.requestBudgets,
      recordSelection: {
        slugs: [...new Set(scope.cells.map((cell) => cell.slug))],
        cellIds: scope.cellIds,
      },
    },
  );
  const result = spawnSync(
    process.execPath,
    [
      join(INTEGRATION_ROOT, "node_modules/vitest/vitest.mjs"),
      "list",
      "--config",
      "vitest.live.config.ts",
      "--json",
      "-t",
      scope.nameFilter,
    ],
    {
      cwd: INTEGRATION_ROOT,
      env: {
        PATH: process.env.PATH,
        ...Object.fromEntries(
          [
            INDEX_GROUPS_RECORD_ENV,
            MEMBER_BINDINGS_ENV,
            REQUEST_BUDGETS_ENV,
            RECORD_SELECTION_ENV,
            "AA_ROUTER_INTEGRATION_MATRIX_CONTRACT",
          ].map((key) => [key, child[key]]),
        ),
        ...(process.env.NODE_OPTIONS
          ? { NODE_OPTIONS: process.env.NODE_OPTIONS }
          : {}),
      },
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
    },
  );
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  const rows = JSON.parse(result.stdout) as { name: string; file: string }[];
  assert.deepEqual(
    rows.map((row) => row.name.slice(row.name.lastIndexOf(" > ") + 3)).sort(),
    [...scope.cellIds].sort(),
  );
  assert.ok(
    rows.every(
      (row) =>
        row.file === join(INTEGRATION_ROOT, "endpoint.integration.test.ts"),
    ),
  );
});

test("named native recording requires reduced evidence without changing replay", async () => {
  const previous = process.env[INDEX_GROUPS_RECORD_ENV];
  try {
    for (const recording of [true, false]) {
      if (recording) process.env[INDEX_GROUPS_RECORD_ENV] = "1";
      else delete process.env[INDEX_GROUPS_RECORD_ENV];
      for (const client of ["codex-cli", "stirrup-agent"]) {
        const cell: MatrixCell = {
          id: `agent-tool-turn::${client}::responses::fixture/recording::strict`,
          scenario: "agent-tool-turn",
          client,
          protocol: "responses",
          slug: "fixture/recording",
          fidelity: "strict",
          static_limitation: undefined,
        };
        const row = {
          ...cell,
          cell_id: cell.id,
          classification: "pass",
          evidence_level: "semantic_only",
          reason: "native client completed without client-observed headers",
          ...integrationDisposition({
            classification: "pass",
            evidence_level: "semantic_only",
          }),
        };
        assert.equal(row.outcome, "semantic_pass_reduced_evidence");
        const result = { blocked: false, row };
        const before: (() => Promise<void>)[] = [];
        const cases = new Map<
          string,
          Parameters<EndpointSuiteBindings["test"]>[1]
        >();
        const suite: EndpointSuiteBindings["describe"] = Object.assign(
          (name: string, body: () => void) => {
            if (name === "representative endpoint matrix") body();
          },
          {
            sequential: (name: string, body: () => void) => {
              if (name === "representative endpoint matrix") body();
            },
          },
        );
        const collect: EndpointSuiteBindings["test"] = Object.assign(
          (
            name: string,
            body: Parameters<EndpointSuiteBindings["test"]>[1],
          ) => {
            assert.equal(recording, true, "recording remains serial");
            cases.set(name, body);
          },
          {
            concurrent: (
              name: string,
              body: Parameters<EndpointSuiteBindings["test"]>[1],
            ) => {
              assert.equal(
                recording,
                false,
                "ordinary replay remains concurrent",
              );
              cases.set(name, body);
            },
          },
        );
        // Only the collected matrix callback runs: no real lifecycle or client.
        const prepare = (async () => ({
          execute: async () => result,
        })) as unknown as Parameters<
          typeof registerEndpointIntegrationSuite
        >[0];
        await registerEndpointIntegrationSuite(
          prepare,
          {
            beforeAll: (body) => before.push(body),
            afterAll: () => {},
            describe: suite,
            test: collect,
          },
          [],
          [cell],
        );
        for (const hook of before) await hook();
        const invoke = async () => {
          const skips: string[] = [];
          await cases.get(cell.id)!({ skip: (reason) => skips.push(reason) });
          return skips;
        };
        assert.deepEqual(await invoke(), []);
        assert.equal(row.outcome, "semantic_pass_reduced_evidence");
        assert.equal(row.evidence_level, "semantic_only");
        row.outcome = "semantic_pass";
        if (recording) await assert.rejects(invoke, { code: "ERR_ASSERTION" });
        else assert.deepEqual(await invoke(), []);
        row.outcome = "semantic_pass_reduced_evidence";
        result.blocked = true;
        if (recording) await assert.rejects(invoke, { code: "ERR_ASSERTION" });
        else assert.deepEqual(await invoke(), [row.reason]);
        result.blocked = false;
        row.green = false;
        await assert.rejects(invoke, { code: "ERR_ASSERTION" });
        for (const outcome of [
          "expected_fidelity_rejection",
          "expected_public_contract_rejection",
          "expected_static_limitation",
          "expected_target_limitation",
          "approved_parity_exception",
          "replay_fallback",
          "failover_unproven",
        ]) {
          row.outcome = outcome;
          row.green = ![
            "approved_parity_exception",
            "replay_fallback",
            "failover_unproven",
          ].includes(outcome);
          if (recording)
            await assert.rejects(invoke, { code: "ERR_ASSERTION" });
          else if (outcome === "approved_parity_exception")
            assert.deepEqual(await invoke(), [
              `approved parity exception: ${row.reason}`,
            ]);
          else if (!row.green)
            await assert.rejects(invoke, { code: "ERR_ASSERTION" });
          else assert.deepEqual(await invoke(), []);
        }
        row.outcome = "replay_fallback";
        row.green = false;
        await assert.rejects(invoke, { code: "ERR_ASSERTION" });
      }
    }
  } finally {
    if (previous === undefined) delete process.env[INDEX_GROUPS_RECORD_ENV];
    else process.env[INDEX_GROUPS_RECORD_ENV] = previous;
  }
});
