import { rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { readCatalogue } from "../config/catalogue.ts";
import { ARTIFACT_ROOT, RUNTIME_ROOT } from "../config/paths.ts";
import { gitSha } from "../clients/versions.ts";
import { DIRECT_RECORD_SCOPE } from "../matrix/direct-record-cells.ts";
import {
  FABLE_AGENT_RECORD_SCOPE,
  FABLE_RECORD_SCOPE,
} from "../matrix/fable-record-cells.ts";
import { INDEX_GROUPS_RECORD_SCOPE } from "../matrix/index-groups-record-cells.ts";
import { createFaultPlan } from "../mock/faults.ts";
import { checkRequalification } from "../mock/not-re-qualified.ts";
import { withoutReplayDebt } from "../mock/recording-known-gaps.ts";
import { replayProviderBindings } from "../mock/replay-bindings.ts";
import { replayUnready, replayUnreadyLine } from "../targets/compiled-route.ts";
import { PROVIDER_PIN_SCOPE } from "../matrix/provider-pin-cells.ts";
import {
  approvedCoverageDebt,
  assertScopeCells,
  countClientExitHangs,
  harnessEnvironment,
  replayOnlySession,
  rowDisposition,
  runExchangeMinimum,
  runFidelityHeader,
  runScopeStamp,
  scopeVerdict,
  summarizeDispositions,
  withPassCounts,
} from "../mock/run-shared.ts";
import {
  DEEPINFRA_NEW_MODELS_RECORD_SCOPE,
  FIREWORKS_RECORD_SCOPE,
  exchangeCountWarning,
  observedExposure,
  recordedExposure,
  unattributedFallbacks,
  xaiRecordScope,
} from "../mock/scope.ts";
import { startReplayProxy } from "../mock/server.ts";
import { createToolCustodyWitnessLedger } from "../mock/tool-custody-witness.ts";
import {
  latestAttempts,
  markReplayFallbacks,
  readAttempts,
} from "../report/evidence-store.ts";
import { integrationRunId } from "../report/run-id.ts";
import {
  clientExitHangLine,
  proxyPostRetryLine,
  stampRunKind,
} from "../report/run-kind.ts";
import {
  EXCHANGE_LEDGER_ID,
  createExchangeLedger,
} from "../run/model-group-admissions.ts";
import { encryptedReasoningIncludeReply } from "../scenarios/encrypted-reasoning-include.ts";
import { TARGET_CAPABILITIES } from "../targets/index.ts";
import type { CellOrder } from "../config/cell-order.ts";
import type { MatrixCell } from "../matrix/cells.ts";
import type { EndpointMockProxy } from "../mock/server.ts";
import type { Scope } from "../mock/types.ts";
import type { EvidenceRow } from "../report/types.ts";
import type { prepareEndpointIntegrationRun } from "../run/run.ts";
import type { Target, TargetOptions } from "../targets/types.ts";

/**
 * One target a replay drives: how to start it against a replay proxy and how
 * to prepare its endpoint run. The gateway side lives in sides.ts.
 */
export type ReplaySide = {
  /** The target kind its cells are judged for. */
  kind: string;
  startTarget(options: TargetOptions): Promise<Target>;
  prepareRun(
    environment: NodeJS.ProcessEnv,
  ): ReturnType<typeof prepareEndpointIntegrationRun>;
};

type EndpointRun = Awaited<ReturnType<ReplaySide["prepareRun"]>>;
type Exposure = Awaited<ReturnType<typeof checkRequalification>>["exposure"];

/** Scopes that only a recording runner may execute; a replay refuses them. */
function assertReplayableScope(scopeName: string) {
  if (scopeName === INDEX_GROUPS_RECORD_SCOPE)
    throw new Error(
      `${scopeName} is recording-only and requires its own approved runner`,
    );
  if ([FABLE_RECORD_SCOPE, FABLE_AGENT_RECORD_SCOPE].includes(scopeName)) {
    throw new Error(
      `${scopeName} is recording-only; replay these cells with the direct-groups scope`,
    );
  }
  if (
    xaiRecordScope(scopeName) !== undefined ||
    scopeName === DEEPINFRA_NEW_MODELS_RECORD_SCOPE ||
    scopeName === FIREWORKS_RECORD_SCOPE
  ) {
    throw new Error(
      `${scopeName} is recording-only; replay its cells with the all scope`,
    );
  }
  if (scopeName === DIRECT_RECORD_SCOPE) {
    throw new Error(
      `${scopeName} is recording-only; it has no replay fixtures`,
    );
  }
}

/** What one side's run made of one cell. */
type CellEvidence = {
  /** The run's saved attempt row: validated evidence, as attempts.jsonl holds it. */
  result: { blocked: boolean; row: EvidenceRow & { green?: boolean } };
  disposition: ReturnType<typeof rowDisposition>;
  coverageDebt: boolean;
};

/**
 * One target's replay of a scope inside a Vitest file: its own replay proxy
 * over the scope's fixtures, the target started against it, and the endpoint
 * run the file's cases execute cells on. `finish` does what the replay
 * orchestrator did after its suite: it writes the run's fallback, mismatch
 * and exchange evidence, checks the fidelity header, and stamps the run for
 * the comparator and the gate.
 */
async function openReplaySession(
  scope: Scope,
  side: ReplaySide,
  { cellOrder = "matrix" }: { cellOrder?: CellOrder } = {},
) {
  // The same derived rule is enforced again before dispatch in every target.
  const replayScope = withoutReplayDebt(scope);
  const { fixtures, exposure } = await checkRequalification(replayScope);

  // On a compiled target every cell a replay would serve from another
  // model's recording is known before the run; the run records it as a
  // failing replay_fallback disposition. A legacy prediction over-counts (a
  // strategy may reach only its first member), so its rows are marked after
  // the run, from what the double served, and only for the report and parity.
  const compiled = scope.authority !== undefined;
  const suffix = `${process.pid}-${side.kind}-${Date.now()}`;
  const exposurePath = compiled
    ? join(RUNTIME_ROOT, `replay-exposure-${suffix}.json`)
    : undefined;
  await mkdir(RUNTIME_ROOT, { mode: 0o700, recursive: true });
  if (exposurePath !== undefined) {
    await writeFile(
      exposurePath,
      `${JSON.stringify({ cells: Object.fromEntries(exposure) }, null, 2)}\n`,
    );
  }
  // The compiled target logs each ModelGroup request's member admissions
  // here, and the run drops members that refused every request a cell sent
  // from that cell's predicted fallbacks.
  const admissionLogPath = compiled
    ? join(RUNTIME_ROOT, `model-group-admissions-${suffix}.jsonl`)
    : undefined;
  if (admissionLogPath !== undefined) {
    await writeFile(admissionLogPath, "", { mode: 0o600 });
  }
  const removeRuntimeFiles = () => {
    if (exposurePath !== undefined) rmSync(exposurePath, { force: true });
    if (admissionLogPath !== undefined) {
      rmSync(admissionLogPath, { force: true });
    }
  };

  // Only the fault scope's cells carry fault markers, and only its replay
  // double acts on them.
  const faultPlan = scope.name === "fault" ? createFaultPlan() : undefined;
  // Every exchange the double sees, for the admission join's evidence.
  const exchanges = createExchangeLedger();
  const toolCustodyWitnesses = createToolCustodyWitnessLedger(fixtures);

  let proxy: EndpointMockProxy | undefined;
  let target: Target | undefined;
  const close = async () => {
    if (target !== undefined) await target.stop().catch(() => undefined);
    if (proxy !== undefined) await proxy.close().catch(() => undefined);
    removeRuntimeFiles();
  };
  try {
    proxy = await startReplayProxy(
      {
        fixtures,
        intercept: (request) => {
          exchanges.record(request);
          toolCustodyWitnesses.record(request);
          return (
            encryptedReasoningIncludeReply(request) ??
            faultPlan?.intercept(request)
          );
        },
        ledger: (id) =>
          id === EXCHANGE_LEDGER_ID
            ? exchanges.entries()
            : (toolCustodyWitnesses.ledger(id) ?? faultPlan?.ledger(id)),
      },
      replayProviderBindings(
        readCatalogue().compiled.deployments.filter(
          (deployment) => !replayUnready(deployment, scope.replayReady),
        ),
        undefined,
        scope.replayReady,
      ),
    );
    target = await side.startTarget({
      commitSha: await gitSha(),
      providerProxyOrigin: proxy.origin,
      continuationLoss: scope.name === "continuation-loss",
      directGroups: scope.name === "direct-groups",
      ...(scope.replayReady === undefined || scope.replayReady.size === 0
        ? {}
        : { replayReady: scope.replayReady }),
      replayOnly: replayOnlySession("mocked", proxy),
      // Fault runs tell same-model members apart where the target can.
      tagDeployments:
        scope.name === "fault" &&
        TARGET_CAPABILITIES[scope.targetKind].faultEvidence ===
          "deployment-tag",
      ...(admissionLogPath === undefined ? {} : { admissionLogPath }),
    });
    console.log(
      `${target.kind} target (${target.providerMode} mode) at ${target.baseUrl}; replay server at ${proxy.origin}`,
    );
    const unready = replayUnreadyLine(
      readCatalogue().compiled.deployments,
      scope.replayReady,
    );
    if (unready !== undefined) console.log(unready);
    // The orchestrator counted from here: the run's preflight exchanges are
    // part of what a live run of the scope costs.
    const baseline = {
      exchanges: proxy.requestCount(),
      proxyPostRetries: target.proxyPostRetries?.() ?? 0,
    };
    // Drop fallbacks left by the target's own startup.
    proxy.takeFallbackServes();
    proxy.takeRecordRefusals();
    const runId = integrationRunId({});
    const runDirectory = join(ARTIFACT_ROOT, runId);
    const run = await side.prepareRun(
      harnessEnvironment(target, runId, {
        mockedReplay: true,
        slugSource: scope.slugSource,
        ...(exposurePath === undefined
          ? {}
          : { replayExposurePath: exposurePath }),
        ...(admissionLogPath === undefined ? {} : { admissionLogPath }),
        ...(admissionLogPath !== undefined || scope.name === "continuation-loss"
          ? { exchangeLedgerOrigin: proxy.origin }
          : {}),
        ...(scope.name === "fault" ? { faultLedgerOrigin: proxy.origin } : {}),
        cellOrder,
        reportOnlyCells: [...scope.reportOnly],
        memberBindings: scope.memberBindings,
        requestBudgets: scope.requestBudgets,
        reasoningEffort: scope.reasoningEffort,
        directGroups: scope.name === "direct-groups",
        providerPins: scope.name === PROVIDER_PIN_SCOPE,
      }),
    );
    return replaySession({
      scope,
      side,
      cellOrder,
      proxy,
      target,
      run,
      runId,
      runDirectory,
      compiled,
      exposure,
      baseline,
      close,
    });
  } catch (error) {
    await close();
    throw error;
  }
}

function replaySession({
  scope,
  side,
  cellOrder,
  proxy,
  target,
  run,
  runId,
  runDirectory,
  compiled,
  exposure,
  baseline,
  close,
}: {
  scope: Scope;
  side: ReplaySide;
  cellOrder: CellOrder;
  proxy: EndpointMockProxy;
  target: Target;
  run: EndpointRun;
  runId: string;
  runDirectory: string;
  compiled: boolean;
  exposure: Exposure;
  baseline: { exchanges: number; proxyPostRetries: number };
  close: () => Promise<void>;
}) {
  // A target whose process dies mid-run (the local Worker under wrangler
  // dev) fails every cell after it at once, naming the exit, instead of
  // spending the rest of the scope on connection errors.
  let died: string | undefined;
  void target.unexpectedExitDetected?.then(async () => {
    died =
      (await target.unexpectedExitClassification?.().catch(() => undefined)) ??
      "unclassified";
    console.error(
      `[aa-router] the ${target.kind} target exited unexpectedly mid-run (classification=${died})`,
    );
  });

  /** One cell on this target, with the evidence its case judges. */
  async function executeCell(
    cell: MatrixCell,
    execute: (
      run: EndpointRun,
      cell: MatrixCell,
    ) => Promise<{ blocked: boolean; row: object }>,
  ): Promise<CellEvidence> {
    if (died !== undefined) {
      throw new Error(
        `the ${target.kind} target exited mid-run (classification=${died})`,
      );
    }
    const executed = await execute(run, cell);
    const result = {
      blocked: executed.blocked,
      row: executed.row as EvidenceRow & { green?: boolean },
    };
    return {
      result,
      disposition: rowDisposition(
        result.row,
        scope.targetKind,
        scope.fidelityRules,
        scope.parityExceptions,
      ),
      coverageDebt: approvedCoverageDebt(scope, cell, result.row),
    };
  }

  /**
   * After the file's cases: finalize the run, write the evidence the
   * orchestrator wrote, and stamp the run. A complete run (every scope cell
   * executed) is stamped green, or red with its verdict when a case failed;
   * a filtered run is left unstamped, as the comparator cannot pair it.
   * Throws what the orchestrator would have failed the run for.
   */
  async function finish({
    complete,
    casesPassed,
  }: {
    complete: boolean;
    casesPassed: boolean;
  }) {
    const errors: string[] = [];
    const lifecycleErrors = run.lifecycleErrors();
    await run.finalize();
    if (lifecycleErrors.length > 0) {
      errors.push(
        `endpoint integration prerequisites failed:\n${lifecycleErrors.join("\n")}`,
      );
    }
    const proxyPostRetries =
      (target.proxyPostRetries?.() ?? 0) - baseline.proxyPostRetries;
    const clientExitHangs = await countClientExitHangs(runDirectory);
    const diagnostics = withPassCounts(undefined, {
      proxy_post_retries: proxyPostRetries,
      client_exit_hangs: clientExitHangs,
    });
    if (proxyPostRetries > 0) {
      console.warn(proxyPostRetryLine(target.kind, proxyPostRetries));
    }
    if (clientExitHangs > 0) {
      console.warn(clientExitHangLine(target.kind, clientExitHangs));
    }
    console.log(
      `mocked run (target ${target.kind}, scope ${scope.name}): ${runId}`,
    );
    if (target.continuationEvidence !== undefined) {
      await writeFile(
        join(runDirectory, "continuation-fixture.json"),
        `${JSON.stringify(await target.continuationEvidence(), null, 2)}\n`,
      );
    }
    const exchanges = proxy.requestCount() - baseline.exchanges;
    // What a live run of the same scope would cost, for the gate's live plan.
    await writeFile(
      join(runDirectory, "provider-exchanges.json"),
      `${JSON.stringify({ exchanges })}\n`,
    );
    try {
      await recordFallbacks(exchanges);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
    // The recorder refuses before any provider call when the harness got a
    // credential wrong; the cells then fail as if the provider had.
    const refusals = [...new Set(proxy.takeRecordRefusals())];
    if (refusals.length > 0) {
      errors.push(
        `the mocked run's recorder refused exchanges before reaching the provider: ${refusals.join("; ")}`,
      );
    }
    // Every cell of a run whose target ignored the fidelity header ran at its
    // group's default policy, whatever it asked for.
    const fidelityHeader = compiled
      ? await runFidelityHeader(runDirectory)
      : "honoured";
    if (complete && fidelityHeader !== "honoured") {
      errors.push(
        fidelityHeader === "ignored"
          ? "the mocked run's target does not apply x-tokedex-fidelity-policy, so its strict and best_effort cells prove nothing about fidelity"
          : "the mocked run's fidelity-header probe was inconclusive, so its strict and best_effort cells prove nothing about fidelity",
      );
    }
    if (!complete) {
      console.warn(
        `${target.kind} run ${runId} replayed a filtered part of the ${scope.name} scope; it is not stamped for the comparator or the gate`,
      );
    } else if (casesPassed && errors.length === 0) {
      try {
        // Stamp only after the gate: the comparator pairs the newest stamped
        // run of each kind, and a failed run may enter parity only under a
        // red verdict.
        const { dispositions } = await assertScopeCells(runDirectory, scope, {
          mockedReplay: true,
        });
        await stampRunKind(
          runDirectory,
          "mocked",
          runScopeStamp(scope, cellOrder),
          target.kind,
          diagnostics,
        );
        console.log(
          `mocked run dispositions (${target.kind}): ${summarizeDispositions(dispositions)}`,
        );
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    if (complete && (!casesPassed || errors.length > 0)) {
      // A compiled replay is parity evidence red or green: a red one is
      // stamped with its verdict so cross-target parity can list what is
      // still missing.
      const verdict = await scopeVerdict(runDirectory, scope, {
        mockedReplay: true,
      });
      if (verdict.missing_cells === 0) {
        await stampRunKind(
          runDirectory,
          "mocked",
          runScopeStamp(scope, cellOrder),
          target.kind,
          diagnostics,
          { ...verdict, suite_exit: 1 },
        );
        console.error(
          `${target.kind} run stamped red for cross-target parity: ${verdict.out_of_family_cells} cells outside their families, ${verdict.replay_fallback_cells} of them replay fallbacks`,
        );
      }
    }
    if (errors.length > 0) {
      throw new Error(
        `${target.kind} replay of ${scope.name}:\n${errors.join("\n")}`,
      );
    }
  }

  /**
   * The replay double's fallback serves and replay mismatches, written beside
   * the run. A fallback no cell's prediction accounts for fails the run.
   */
  async function recordFallbacks(exchanges: number) {
    const warning = exchangeCountWarning(
      scope,
      exchanges,
      await runExchangeMinimum(runDirectory, scope),
    );
    if (warning !== undefined) console.warn(warning);
    const fallbacks = proxy.takeFallbackServes();
    const unattributed = unattributedFallbacks(exposure, fallbacks);
    let marked = exposure;
    if (compiled) {
      const rows = latestAttempts(
        await readAttempts<{
          cell_id: string;
          replay_fallback?: unknown;
          model_group_admission_join?: { outcome: string; error?: string };
        }>(join(runDirectory, "attempts.jsonl")),
      );
      marked = recordedExposure(exposure, rows);
      for (const row of rows.values()) {
        const admissionJoin = row.model_group_admission_join;
        if (admissionJoin?.outcome === "error") {
          console.warn(
            `warning: ${row.cell_id} kept its predicted fallbacks: ${admissionJoin.error ?? ""}`,
          );
        }
      }
    } else {
      const served = observedExposure(exposure, fallbacks);
      const stamped = await markReplayFallbacks(
        join(runDirectory, "attempts.jsonl"),
        served,
      );
      marked = new Map([...served].filter(([cellId]) => stamped.has(cellId)));
    }
    await writeFile(
      join(runDirectory, "replay-fallbacks.json"),
      `${JSON.stringify(
        {
          cells: Object.fromEntries(marked),
          served: fallbacks,
          unattributed,
        },
        null,
        2,
      )}\n`,
    );
    // Requests a recording could not answer as the provider would; the gate
    // counts every one, so a lane cannot pass on a recording that cannot
    // prove what it asked for.
    const mismatches = proxy.takeReplayMismatches();
    await writeFile(
      join(runDirectory, "replay-mismatches.json"),
      `${JSON.stringify({ mismatches }, null, 2)}\n`,
    );
    for (const { fixture, reason, requestedModel } of mismatches) {
      console.warn(`warning: ${fixture} (${requestedModel}): ${reason}`);
    }
    for (const { fixture, requestedModel, servedModel } of fallbacks) {
      console.warn(
        `warning: ${fixture} has no ${requestedModel} recording; replayed ${servedModel}`,
      );
    }
    console.warn(
      compiled
        ? `${marked.size} compiled cells replay another model's recording and are recorded as replay_fallback`
        : `${marked.size} legacy cells were served another model's recording; their rows record it for the report and parity`,
    );
    if (unattributed.length > 0) {
      throw new Error(
        `replay fallbacks no cell accounts for: ${unattributed
          .map(
            ({ fixture, requestedModel }) => `${fixture} (${requestedModel})`,
          )
          .join(", ")}`,
      );
    }
  }

  return Object.freeze({
    scope,
    side,
    target,
    run,
    runId,
    runDirectory,
    executeCell,
    finish,
    close,
  });
}

type ReplaySession = Awaited<ReturnType<typeof openReplaySession>>;

export { assertReplayableScope, openReplaySession };
export type { CellEvidence, EndpointRun, ReplaySession };
