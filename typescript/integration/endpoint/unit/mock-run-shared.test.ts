import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import {
  ARTIFACT_ROOT,
  ARTIFACT_ROOT_ENV,
  endpointRunRoots,
} from "../config/paths.ts";
import { reasoningInventory } from "./reasoning-inventory.fixtures.ts";
import {
  assertScopeCells,
  harnessEnvironment,
  recordFlakeBudget,
  RESTARTABLE_TARGET_EXIT_CLASSIFICATIONS,
  restartableExitClassification,
  restartTargetOnce,
  runFilteredSuite,
  runSuiteOnce,
  runWithOneTargetRestart,
  scopeVerdict,
} from "../mock/run-shared.ts";
import { cellRoute, resolveScope } from "../mock/scope.ts";
import { reasoningToolReplayDebt } from "../mock/recording-known-gaps.ts";
import { dispositionAccepted } from "../report/classify.ts";
import { CREDENTIAL_HOSTS_ENV } from "../run/preflight.ts";
import type { TargetRestart } from "../mock/types.ts";

test("shared replay orchestration accepts only current undispatched debt operationally, never as a semantic pass", async () => {
  const scope = await resolveScope("reasoning-tool", {
    environment: {},
    targetKind: "gateway-compiled",
  });
  const debt = scope.cells.filter(
    (cell) => reasoningToolReplayDebt(cell, cellRoute(scope, cell)).length > 0,
  );
  const debtIds = new Set(debt.map((cell) => cell.id));
  const inventory = reasoningInventory();
  assert.deepEqual(
    [...scope.cellIds].sort(),
    inventory.cells.map((cell) => cell.id).sort(),
  );
  assert.ok(inventory.debtIds.length > 0);
  assert.deepEqual([...debtIds].sort(), inventory.debtIds);
  const debtRow = (cell_id: string) => ({
    cell_id,
    classification: "coverage_debt",
    outcome: "coverage_debt",
    green: false,
    evidence_kind: "recording_coverage_debt",
    gateway_attempted: false,
    provider_dispatched: false,
  });
  const rows: Record<string, unknown>[] = scope.cellIds.map((cell_id) => ({
    ...(debtIds.has(cell_id)
      ? debtRow(cell_id)
      : {
          cell_id,
          classification: "pass",
          evidence_level: "response_headers",
        }),
    target_runtime: "compiled",
    fidelity_header: "honoured",
  }));
  const artifactRoot = await mkdtemp(join(tmpdir(), "orchestrated-debt-"));
  const proxy = {
    origin: "http://127.0.0.1:9",
    mode: "replay",
    requestCount: () => 0,
    takeFallbackServes: () => [],
    takeRecordRefusals: () => [],
  };
  const pass = (
    attempts = rows,
    selected = scope,
    kind = "mocked",
    suiteExit = 0,
  ) =>
    runSuiteOnce({
      kind,
      scope: selected,
      target: {
        kind: selected.targetKind,
        baseUrl: "http://127.0.0.1:9",
        bearer: "synthetic-placeholder",
      } as never,
      proxy: proxy as never,
      artifactRoot,
      failureNote: "",
      suite: async (environment) => {
        const directory = join(
          artifactRoot,
          String(environment.AA_ROUTER_INTEGRATION_RUN_ID),
        );
        await mkdir(directory, { recursive: true });
        await writeFile(
          join(directory, "attempts.jsonl"),
          attempts.map((row) => `${JSON.stringify(row)}\n`).join(""),
        );
        return suiteExit;
      },
    });
  try {
    const accepted = await pass();
    assert.equal(accepted.green, true);
    const judged = await assertScopeCells(accepted.runDirectory, scope, {
      mockedReplay: true,
    });
    assert.equal(judged.coverageDebt.size, inventory.debtIds.length);
    await assert.rejects(
      () =>
        assertScopeCells(accepted.runDirectory, scope, {
          allowFlakes: inventory.cells.length,
        }),
      /scope cells are not in their expected dispositions/,
      "record variance never excuses replay debt",
    );
    for (const cell of debt) {
      const disposition = judged.dispositions[cell.id]!;
      assert.equal(disposition.green, false);
      assert.equal(disposition.outcome, "coverage_debt");
      assert.equal(
        dispositionAccepted(disposition, new Set(["coverage_debt"])),
        false,
      );
    }
    assert.equal(
      (await scopeVerdict(accepted.runDirectory, scope, { mockedReplay: true }))
        .out_of_family_cells,
      0,
    );
    assert.equal(
      (await scopeVerdict(accepted.runDirectory, scope)).out_of_family_cells,
      inventory.debtIds.length,
    );
    const stamp = JSON.parse(
      await readFile(join(accepted.runDirectory, "mock-run.json"), "utf8"),
    );
    assert.equal(stamp.scope.cell_count, inventory.cells.length);
    assert.equal(
      (
        await pass(
          rows.filter((row) => debtIds.has(String(row.cell_id))),
          {
            ...scope,
            cells: debt,
            cellIds: [...debtIds],
          },
        )
      ).green,
      true,
      "an all-debt replay is operationally successful, not qualified",
    );
    const goodId = scope.cellIds.find((id) => !debtIds.has(id))!;
    for (const replacement of [
      { cell_id: goodId, classification: "provider_semantic_failure" },
      {
        cell_id: goodId,
        classification: "gateway_model_discovery_failure",
        gateway_attempted: false,
      },
      debtRow(goodId),
      { ...debtRow(debt[0]!.id), provider_dispatched: true },
      { ...debtRow(debt[0]!.id), evidence_kind: "expected_target_limitation" },
      { cell_id: debt[0]!.id, classification: "provider_semantic_failure" },
    ]) {
      const attempts = rows.map((row) =>
        row.cell_id === replacement.cell_id ? { ...row, ...replacement } : row,
      );
      assert.equal(
        (await pass(attempts)).green,
        false,
        JSON.stringify(replacement),
      );
    }
    assert.equal(
      (await pass(rows.filter((row) => row.cell_id !== debt[0]!.id))).green,
      false,
      "missing debt rows are not tolerated",
    );
    assert.equal(
      (await pass(rows, scope, "mocked", 1)).green,
      false,
      "debt cannot excuse a nonzero suite exit",
    );
    assert.equal(
      (await pass(rows, scope, "record")).green,
      false,
      "recording never takes replay debt exclusions",
    );
    assert.equal(
      (await pass(rows, { ...scope, authority: undefined })).green,
      false,
      "persisted debt cannot authorize itself",
    );
  } finally {
    await rm(artifactRoot, { recursive: true, force: true });
  }
});

test("the suite binds slugs as the scope did and reads fallbacks only on replay", () => {
  const target = {
    baseUrl: "http://127.0.0.1:4999",
    bearer: "test-key",
    kind: "gateway-compiled",
  };
  const previous = process.env.AA_ROUTER_INTEGRATION_SLUG_SOURCE;
  // A shell setting never leaks past the scope the orchestrator resolved.
  process.env.AA_ROUTER_INTEGRATION_SLUG_SOURCE = "compiled-authority";
  try {
    const mocked = harnessEnvironment(target, "mocked-run", {
      mockedReplay: true,
      replayExposurePath: "/tmp/exposure.json",
      slugSource: "stand-in",
    });
    assert.equal(mocked.AA_ROUTER_INTEGRATION_SLUG_SOURCE, "stand-in");
    assert.equal(
      mocked.AA_ROUTER_INTEGRATION_REPLAY_EXPOSURE,
      "/tmp/exposure.json",
    );
    const record = harnessEnvironment(target, "record-run", {
      replayExposurePath: "/tmp/exposure.json",
      slugSource: "stand-in",
    });
    assert.equal(record.AA_ROUTER_INTEGRATION_REPLAY_EXPOSURE, undefined);
  } finally {
    if (previous === undefined) {
      delete process.env.AA_ROUTER_INTEGRATION_SLUG_SOURCE;
    } else {
      process.env.AA_ROUTER_INTEGRATION_SLUG_SOURCE = previous;
    }
  }
});

test("only the recorder’s selected artifact root reaches the suite", () => {
  const target = {
    baseUrl: "http://127.0.0.1:4999",
    bearer: "test-key",
    kind: "gateway-compiled",
  };
  const previous = process.env[ARTIFACT_ROOT_ENV];
  process.env[ARTIFACT_ROOT_ENV] = join(tmpdir(), "ambient-artifacts");
  try {
    const artifactRoot = join(tmpdir(), "record-artifacts");
    const child = harnessEnvironment(target, "record-run", { artifactRoot });
    assert.deepEqual(endpointRunRoots(child), {
      artifactRoot,
      runtimeRoot: join(artifactRoot, "runtime"),
    });
    assert.equal(
      endpointRunRoots(harnessEnvironment(target, "ordinary-run")).artifactRoot,
      ARTIFACT_ROOT,
    );
  } finally {
    if (previous === undefined) delete process.env[ARTIFACT_ROOT_ENV];
    else process.env[ARTIFACT_ROOT_ENV] = previous;
  }
});

function flushMicrotasks() {
  return new Promise((resolveFlush) => setImmediate(resolveFlush));
}

test("runFilteredSuite aborts and kills the child when the target crashes mid-run", async () => {
  const killSignals: (NodeJS.Signals | number | undefined)[] = [];
  const child = Object.assign(new EventEmitter(), {
    kill: (_signal: NodeJS.Signals | number | undefined) => {},
  });
  child.kill = (signal) => {
    killSignals.push(signal);
  };
  const scheduled: { fn: () => void; ms: number }[] = [];
  const cleared: { fn: () => void; ms: number }[] = [];
  const originalError = console.error;
  const errors: string[] = [];
  console.error = (...args) => {
    errors.push(args.join(" "));
  };
  try {
    const resultPromise = runFilteredSuite({ EXAMPLE: "1" }, undefined, {
      spawnImpl: () => child,
      unexpectedExitDetected: Promise.resolve({ code: 1, signal: null }),
      scheduleTimeout: (fn, ms) => {
        const handle = { fn, ms };
        scheduled.push(handle);
        return handle;
      },
      clearScheduledTimeout: (handle) => {
        cleared.push(handle);
      },
      killGraceMs: 5_000,
    });
    await flushMicrotasks();
    // The crash branch sends SIGTERM immediately, before Vitest's own exit.
    assert.deepEqual(killSignals, ["SIGTERM"]);
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].ms, 5_000);
    // Simulate the grace period elapsing with no exit yet: SIGKILL follows.
    scheduled[0].fn();
    assert.deepEqual(killSignals, ["SIGTERM", "SIGKILL"]);
    child.emit("exit", null, "SIGKILL");
    assert.equal(await resultPromise, 1);
    assert.deepEqual(cleared, [scheduled[0]]);
    assert.ok(
      errors.some((line) =>
        line.includes("aborting the endpoint replay matrix"),
      ),
      `expected an abort message, got: ${JSON.stringify(errors)}`,
    );
  } finally {
    console.error = originalError;
  }
});

test("only a restartable target-exit classification earns a restart", async () => {
  assert.equal(
    await restartableExitClassification({
      unexpectedExitClassification: async () => "workerd-socket-loss",
    }),
    "workerd-socket-loss",
  );
  // The local stack names only the restart signature; a kill whose tail
  // holds nothing but handled `502 ... network request failed` cells stays
  // unrecognized, and buys no second pass.
  assert.deepEqual(
    [...RESTARTABLE_TARGET_EXIT_CLASSIFICATIONS],
    ["workerd-socket-loss", "wrangler-proxy-error-event"],
  );
  for (const classification of ["unrecognized", "recognized", undefined]) {
    assert.equal(
      await restartableExitClassification({
        unexpectedExitClassification: async () => classification,
      }),
      undefined,
    );
  }
  // A target that cannot classify its exits declines the restart.
  assert.equal(await restartableExitClassification({}), undefined);
});

test("a failed diagnostic capture fails the run instead of buying a restart", async () => {
  const calls: string[] = [];
  const target = {
    kind: "worker",
    unexpectedExitClassification: async () => {
      throw new Error("could not remove raw Wrangler diagnostic");
    },
    stop: async () => {
      calls.push("stop");
    },
  };
  await assert.rejects(
    restartTargetOnce({
      target,
      scopeName: "agent",
      restart: async () => {
        calls.push("restart");
      },
    }),
    /could not remove raw Wrangler diagnostic/u,
  );
  // Nothing was torn down or started again: the session cannot reach a
  // second, green pass that would hide the capture failure.
  assert.deepEqual(calls, []);
});

test("a failed teardown fails the run instead of buying a restart", async () => {
  const calls: string[] = [];
  const originalError = console.error;
  console.error = () => {};
  try {
    await assert.rejects(
      restartTargetOnce({
        target: {
          kind: "worker",
          unexpectedExitClassification: async () => "workerd-socket-loss",
          stop: async () => {
            throw new Error("the Worker would not stop");
          },
        },
        scopeName: "agent",
        restart: async () => {
          calls.push("restart");
        },
      }),
      /the Worker would not stop/u,
    );
  } finally {
    console.error = originalError;
  }
  // No second target, so no second pass: runMockSession's catch reports the
  // teardown failure and the session keeps its non-zero exit.
  assert.deepEqual(calls, []);
});

test("a restartable exit stops the target and starts it again, once", async () => {
  const calls: string[] = [];
  const originalError = console.error;
  const errors: string[] = [];
  console.error = (...args) => {
    errors.push(args.join(" "));
  };
  try {
    assert.equal(
      await restartTargetOnce({
        target: {
          kind: "worker",
          unexpectedExitClassification: async () => "workerd-socket-loss",
          stop: async () => {
            calls.push("stop");
          },
        },
        scopeName: "agent",
        restart: async () => {
          calls.push("restart");
        },
      }),
      "workerd-socket-loss",
    );
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(calls, ["stop", "restart"]);
  assert.ok(
    errors.some((line) => line.includes("restarting it once")),
    `expected a restart disclosure, got: ${JSON.stringify(errors)}`,
  );
  // A target that never died is left alone.
  assert.equal(
    await restartTargetOnce({
      target: {
        kind: "worker",
        stop: async () => {
          throw new Error("no stop is due");
        },
      },
      scopeName: "agent",
      restart: async () => {
        throw new Error("no restart is due");
      },
    }),
    undefined,
  );
});

function restartSession({
  classification,
  detected = undefined,
}: {
  classification: () => string | undefined;
  detected?: Promise<unknown>;
}) {
  const calls: string[] = [];
  const restarts: TargetRestart[] = [];
  const passes = [
    { green: false, started: true, runDirectory: "/runs/endpoint-abandoned" },
    { green: true, started: true, runDirectory: "/runs/endpoint-second" },
  ];
  const target = {
    kind: "worker",
    unexpectedExitDetected: detected,
    unexpectedExitClassification: async () => classification(),
    stop: async () => {
      calls.push("stop");
    },
  };
  return {
    calls,
    restarts,
    run: () =>
      runWithOneTargetRestart({
        iteration: async () => {
          calls.push(`pass restarts=${restarts.length}`);
          const pass = passes.shift();
          assert.ok(pass);
          return pass;
        },
        currentTarget: () => target,
        scopeName: "all",
        restart: async () => {
          calls.push("restart");
        },
        restarts,
        exitSettleMs: 1_000,
      }),
  };
}

async function quietly<T>(fn: () => Promise<T>) {
  const originalError = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = originalError;
  }
}

test("an unrecognized exit keeps its red pass and buys no restart", async () => {
  const session = restartSession({ classification: () => "unrecognized" });
  const attempt = await quietly(session.run);
  assert.equal(attempt.green, false);
  assert.equal(attempt.runDirectory, "/runs/endpoint-abandoned");
  assert.deepEqual(session.calls, ["pass restarts=0"]);
  assert.deepEqual(session.restarts, []);
});

test("a record run tolerates a few red cells on the full matrix and none on a narrower scope", async () => {
  assert.equal(recordFlakeBudget("all"), 3);
  for (const name of ["codex-compaction", "compaction", "agent", "pilot"]) {
    assert.equal(recordFlakeBudget(name), 0, name);
  }
  const directory = await mkdtemp(join(tmpdir(), "record-flakes-"));
  const scopeOf = (name: string, count: number) => {
    const cellIds = Array.from(
      { length: count },
      (_, index) => `cell-${index}`,
    );
    return {
      name,
      cellIds,
      targetKind: "gateway",
      families: new Map(
        cellIds.map((cellId) => [cellId, new Set(["semantic_pass"])]),
      ),
    } as unknown as Parameters<typeof assertScopeCells>[1];
  };
  const run = async (
    scope: Parameters<typeof assertScopeCells>[1],
    red: number,
  ) => {
    await writeFile(
      join(directory, "attempts.jsonl"),
      scope.cellIds
        .map((cellId, index) =>
          JSON.stringify(
            index < red
              ? { cell_id: cellId, classification: "gateway_admission_failure" }
              : {
                  cell_id: cellId,
                  classification: "pass",
                  evidence_level: "response_headers",
                },
          ),
        )
        .map((line) => `${line}\n`)
        .join(""),
    );
    return assertScopeCells(directory, scope, {
      allowFlakes: recordFlakeBudget(scope.name),
    });
  };
  try {
    const codex = scopeOf("codex-compaction", 4);
    await assert.rejects(
      () => run(codex, 1),
      /codex-compaction scope cells are not in their expected dispositions/u,
    );
    assert.deepEqual((await run(codex, 0)).flaked, []);
    const all = scopeOf("all", 10);
    assert.equal((await run(all, 3)).flaked.length, 3);
    await assert.rejects(
      () => run(all, 4),
      /all scope cells are not in their expected dispositions/u,
    );
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test("a report-only cell leaves its row and is never asserted, whatever it lands on", async () => {
  const directory = await mkdtemp(join(tmpdir(), "report-only-"));
  try {
    await writeFile(
      join(directory, "attempts.jsonl"),
      `${JSON.stringify({ cell_id: "cell-0", classification: "gateway_admission_failure" })}\n`,
    );
    const scope = {
      name: "pinned-live",
      cellIds: ["cell-0"],
      targetKind: "gateway-compiled",
      families: new Map([["cell-0", new Set(["semantic_pass"])]]),
      reportOnly: new Set(["cell-0"]),
    } as unknown as Parameters<typeof assertScopeCells>[1];
    const { dispositions } = await assertScopeCells(directory, scope);
    assert.equal(dispositions["cell-0"]?.green, false);
    assert.deepEqual(await scopeVerdict(directory, scope), {
      green: false,
      missing_cells: 0,
      out_of_family_cells: 0,
      replay_fallback_cells: 0,
    });
    assert.equal(
      (await scopeVerdict(directory, { ...scope, reportOnly: new Set() }))
        .out_of_family_cells,
      1,
    );
    await assert.rejects(
      () => assertScopeCells(directory, { ...scope, reportOnly: new Set() }),
      /pinned-live scope cells are not in their expected dispositions/u,
    );
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

/** A record pass of deepinfra-record against a fake suite and a fake proxy. */
async function refusalPass({
  stale = [],
  during = [],
  credentialHosts = undefined,
}: {
  stale?: string[];
  during?: string[];
  credentialHosts?: readonly string[];
}) {
  let suiteHosts: string | undefined;
  const scope = await resolveScope("deepinfra-record", {
    environment: {},
    targetKind: "gateway",
    record: true,
  });
  const refusals = [...stale];
  const proxy = {
    origin: "http://127.0.0.1:9",
    mode: "record",
    requestCount: () => 0,
    takeFallbackServes: () => [],
    takeReplayMismatches: () => [],
    takeRecordRefusals: () => refusals.splice(0),
    setFixtures: () => undefined,
    close: async () => undefined,
  };
  const artifactRoot = await mkdtemp(join(tmpdir(), "refusal-pass-"));
  const errors: string[] = [];
  const originalError = console.error;
  const originalLog = console.log;
  console.error = (...args) => {
    errors.push(args.join(" "));
  };
  console.log = () => undefined;
  try {
    const result = await runSuiteOnce({
      kind: "record",
      scope,
      target: {
        kind: "gateway",
        baseUrl: "http://127.0.0.1:9",
        bearer: "test-bearer",
      } as never,
      proxy: proxy as never,
      failureNote: "",
      artifactRoot,
      ...(credentialHosts === undefined ? {} : { credentialHosts }),
      suite: async (environment) => {
        suiteHosts = environment[CREDENTIAL_HOSTS_ENV];
        await mkdir(
          join(artifactRoot, String(environment.AA_ROUTER_INTEGRATION_RUN_ID)),
          { recursive: true },
        );
        refusals.push(...during);
        return 0;
      },
    });
    return {
      green: result.green,
      refused: errors.filter((line) => line.includes("recorder refused")),
      suiteHosts,
    };
  } finally {
    console.error = originalError;
    console.log = originalLog;
    await rm(artifactRoot, { force: true, recursive: true });
  }
}

test("a record pass the recorder refused for a harness credential is red and names the refusal", async () => {
  const refusal = "no recorder credential loaded for DEEPINFRA_API_KEY";
  const { green, refused } = await refusalPass({ during: [refusal, refusal] });
  assert.equal(green, false);
  assert.deepEqual(refused, [
    `the record run's recorder refused exchanges before reaching the provider: ${refusal}`,
  ]);
});

test("a refusal left from an earlier pass on the same proxy is not charged to the next", async () => {
  const { refused } = await refusalPass({
    stale: ["no recorder credential loaded for XAI_API_KEY"],
  });
  assert.deepEqual(refused, []);
});
