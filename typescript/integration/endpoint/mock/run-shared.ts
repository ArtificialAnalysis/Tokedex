import { CREDENTIAL_HOSTS_ENV } from "../run/preflight.ts";
import {
  DIRECT_RECORD_ENV,
  DIRECT_RECORD_SCOPE,
} from "../matrix/direct-record-cells.ts";
import {
  FABLE_RECORD_ENV,
  FABLE_RECORD_SCOPE,
  FABLE_AGENT_RECORD_SCOPE,
} from "../matrix/fable-record-cells.ts";
import { MATRIX_CONTRACT_ENV } from "../matrix/cells.ts";
import {
  PROVIDER_PIN_ENV,
  PROVIDER_PIN_SCOPE,
} from "../matrix/provider-pin-cells.ts";
import {
  INDEX_GROUPS_RECORD_ENV,
  INDEX_GROUPS_RECORD_SCOPE,
} from "../matrix/index-groups-record-cells.ts";
import {
  RECORD_SELECTION_ENV,
  type RecordSelection,
} from "../config/record-selection.ts";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { CELL_ORDER_ENV } from "../config/cell-order.ts";
import { REPORT_ONLY_ENV } from "../config/report-only.ts";
import {
  ARTIFACT_ROOT,
  ARTIFACT_ROOT_ENV,
  INTEGRATION_ROOT,
} from "../config/paths.ts";
import {
  APPROVED_PARITY_EXCEPTION,
  dispositionAccepted,
  integrationDisposition,
  withRunTarget,
} from "../report/classify.ts";
import {
  FIDELITY_RULES,
  expectedPublicReason,
  issueCodes,
  issuePaths,
} from "../matrix/expected-errors.ts";
import { latestAttempts, readAttempts } from "../report/evidence-store.ts";
import { integrationRunId } from "../report/run-id.ts";
import {
  CLIENT_EXIT_HANG,
  clientExitHangLine,
  proxyPostRetryLine,
  stampRunKind,
} from "../report/run-kind.ts";
import { gitSha } from "../clients/versions.ts";
import { enforceClientPinsForRun } from "../clients/pins.ts";
import { TARGET_CAPABILITIES, startTarget } from "../targets/index.ts";
import { policyTargetKind } from "../targets/capabilities.ts";
import {
  cellRoute,
  landedExchangeMinimum,
  parityException,
  parityExceptionMatched,
  pinnedCell,
  scopeStamp,
} from "./scope.ts";
import { replayDebt } from "./recording-known-gaps.ts";
import { notReQualified } from "./not-re-qualified.ts";
import { REQUEST_BUDGETS_ENV } from "../config/request-budgets.ts";
import { MEMBER_BINDINGS_ENV } from "../targets/slug-bindings.ts";
import { MODEL_DISCOVERY_GRANTS_ENV } from "../run/target.ts";
import {
  ADMISSION_LOG_ENV,
  EXCHANGE_LEDGER_ENV,
} from "../run/model-group-admissions.ts";
import { PARITY_EXCEPTIONS } from "./policy-records.ts";
import { OPENAI_COMPATIBLE_HOSTS } from "@tokedex/openai-compatible";
import type { Target, TargetKind, TargetOptions } from "../targets/types.ts";
import type { CellOrder } from "../config/cell-order.ts";
import type { SpawnOptions } from "node:child_process";
import type { EventEmitter } from "node:events";
import type {
  DispositionRow,
  EvidenceRow,
  RunDiagnostics,
} from "../report/types.ts";
import type { FidelityRule } from "../matrix/expected-error-rules.ts";
import type {
  Disposition,
  Scope,
  SuiteAttempt,
  TargetRestart,
} from "./types.ts";
import type { EndpointMockProxy } from "./server.ts";
import type { FidelityHeaderFinding } from "../run/types.ts";

const PROVIDER_CREDENTIALS: ReadonlySet<string> = new Set([
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GOOGLE_AI_API_KEY",
  "GEMINI_API_KEY",
  ...OPENAI_COMPATIBLE_HOSTS.map((host) => host.credential),
]);

/** The effort a run's clients send, or nothing when it states none. */
function effortEnvironment(reasoningEffort: string | undefined) {
  return reasoningEffort === undefined
    ? {}
    : { AA_ROUTER_INTEGRATION_REASONING_EFFORT: reasoningEffort };
}

/**
 * The Vitest process environment for a loopback run. Provider keys and every
 * local/mock marker are stripped so the harness's noMockEnvironment gate
 * holds and the real key can never leak past the orchestrator process. The
 * run id is set after the strip so the orchestrator, not an ambient shell
 * variable, decides where the run's artifacts land.
 */

function harnessEnvironment(
  target: Pick<
    Target,
    | "baseUrl"
    | "bearer"
    | "kind"
    | "continuationControlUrl"
    | "modelDiscoveryGrants"
  >,
  runId: string,
  {
    mockedReplay = false,
    slugSource = undefined,
    replayExposurePath = undefined,
    admissionLogPath = undefined,
    exchangeLedgerOrigin = undefined,
    faultLedgerOrigin = undefined,
    cellOrder = "matrix",
    reportOnlyCells = [],
    memberBindings = {},
    requestBudgets = {},
    directGroups = false,
    fableRecord = false,
    indexGroupsRecord = false,
    directRecord = false,
    providerPins = false,
    recordSelection,
    credentialHosts = undefined,
    artifactRoot,
    reasoningEffort,
  }: {
    credentialHosts?: readonly string[];
    artifactRoot?: string;
    /** The effort the run's scope admitted members for; clients send it. */
    reasoningEffort?: string | undefined;
    mockedReplay?: boolean;
    recordSelection?: RecordSelection;
    slugSource?: string;
    replayExposurePath?: string;
    admissionLogPath?: string;
    exchangeLedgerOrigin?: string;
    faultLedgerOrigin?: string;
    cellOrder?: CellOrder;
    reportOnlyCells?: readonly string[];
    memberBindings?: Readonly<Record<string, string>>;
    requestBudgets?: Readonly<Record<string, number>>;
    directGroups?: boolean;
    fableRecord?: boolean;
    indexGroupsRecord?: boolean;
    directRecord?: boolean;
    providerPins?: boolean;
  } = {},
) {
  const environment = { ...process.env };
  delete environment.AA_ROUTER_INTEGRATION_ORCHESTRATED_REPLAY;
  for (const name of Object.keys(environment)) {
    if (PROVIDER_CREDENTIALS.has(name)) {
      delete environment[name];
    }
    if (/^AA_ROUTER_(?:LOCAL|MOCK|FAKE|INTEGRATION)/iu.test(name)) {
      delete environment[name];
    }
  }
  environment[MATRIX_CONTRACT_ENV] = mockedReplay
    ? "mocked-phased"
    : "ordinary";
  if (recordSelection)
    environment[RECORD_SELECTION_ENV] = JSON.stringify(recordSelection);
  if (directGroups) environment.AA_ROUTER_INTEGRATION_DIRECT_GROUPS = "1";
  if (fableRecord) environment[FABLE_RECORD_ENV] = "1";
  if (indexGroupsRecord) environment[INDEX_GROUPS_RECORD_ENV] = "1";
  if (directRecord) environment[DIRECT_RECORD_ENV] = "1";
  if (providerPins) environment[PROVIDER_PIN_ENV] = "1";
  if (credentialHosts !== undefined)
    environment[CREDENTIAL_HOSTS_ENV] = credentialHosts.join(",");
  Object.assign(environment, effortEnvironment(reasoningEffort));
  if (
    "continuationControlUrl" in target &&
    typeof target.continuationControlUrl === "string"
  ) {
    environment.AA_ROUTER_INTEGRATION_CONTINUATION_CONTROL =
      target.continuationControlUrl;
  }
  environment.AA_ROUTER_INTEGRATION_BASE_URL = target.baseUrl;
  if (target.modelDiscoveryGrants !== undefined) {
    environment[MODEL_DISCOVERY_GRANTS_ENV] = JSON.stringify(
      target.modelDiscoveryGrants,
    );
  }
  environment.AA_ROUTER_INTEGRATION_TARGET_KIND = target.kind;
  environment.AA_ROUTER_INTEGRATION_RUN_ID = runId;
  if (artifactRoot !== undefined) environment[ARTIFACT_ROOT_ENV] = artifactRoot;
  environment.AA_ROUTER_LOCAL_TEST_KEY = target.bearer;
  environment.AA_ROUTER_INTEGRATION_API_KEY_ENV_VAR =
    "AA_ROUTER_LOCAL_TEST_KEY";
  if (slugSource !== undefined) {
    environment.AA_ROUTER_INTEGRATION_SLUG_SOURCE = slugSource;
  }
  if (Object.keys(memberBindings).length > 0) {
    environment[MEMBER_BINDINGS_ENV] = JSON.stringify(memberBindings);
  }
  if (Object.keys(requestBudgets).length > 0) {
    environment[REQUEST_BUDGETS_ENV] = JSON.stringify(requestBudgets);
  }
  if (mockedReplay) {
    environment.AA_ROUTER_INTEGRATION_ORCHESTRATED_REPLAY = "mocked-replay-v1";
    if (cellOrder !== "matrix") environment[CELL_ORDER_ENV] = cellOrder;
    if (reportOnlyCells.length > 0) {
      environment[REPORT_ONLY_ENV] = reportOnlyCells.join(",");
    }
    if (replayExposurePath !== undefined) {
      environment.AA_ROUTER_INTEGRATION_REPLAY_EXPOSURE = replayExposurePath;
    }
    if (admissionLogPath !== undefined) {
      environment[ADMISSION_LOG_ENV] = admissionLogPath;
    }
    if (exchangeLedgerOrigin !== undefined) {
      environment[EXCHANGE_LEDGER_ENV] = exchangeLedgerOrigin;
    }
    if (faultLedgerOrigin !== undefined) {
      environment.AA_ROUTER_INTEGRATION_FAULT_LEDGER = faultLedgerOrigin;
    }
  }
  return environment;
}

function describeUnexpectedExit(info: unknown) {
  const record = info as
    { code?: unknown; signal?: unknown } | null | undefined;
  const code = Number.isSafeInteger(record?.code)
    ? String(record?.code)
    : "none";
  const signal = typeof record?.signal === "string" ? record.signal : "none";
  return `code=${code} signal=${signal}`;
}

/**
 * Run the endpoint suite, filtered when the scope carries a name filter;
 * resolves to the Vitest exit code. When the target exposes
 * `unexpectedExitDetected` (the local Worker target does, for a Wrangler
 * crash), a resolution there before Vitest exits on its own aborts the run
 * immediately: continuing would only spend the rest of the matrix
 * discovering the same dead target one connection-refused cell at a time.
 */
async function runFilteredSuite<Timer = ReturnType<typeof setTimeout>>(
  environment: NodeJS.ProcessEnv,
  nameFilter: string | undefined,
  {
    unexpectedExitDetected,
    invocation = {
      command: join(INTEGRATION_ROOT, "node_modules", ".bin", "vitest"),
      args: [
        "run",
        "--config",
        "vitest.live.config.ts",
        ...(nameFilter === undefined ? [] : ["-t", nameFilter]),
      ],
      cwd: INTEGRATION_ROOT,
    },
    spawnImpl = spawn,
    killGraceMs = 5_000,
    scheduleTimeout = setTimeout as unknown as (
      callback: () => void,
      delay: number,
    ) => Timer,
    clearScheduledTimeout = clearTimeout as (handle: Timer) => void,
  }: {
    unexpectedExitDetected?: Promise<unknown>;
    invocation?: { command: string; args: string[]; cwd: string };
    spawnImpl?: (
      command: string,
      args: string[],
      options: SpawnOptions,
    ) => EventEmitter & {
      kill: (signal: NodeJS.Signals) => unknown;
    };
    killGraceMs?: number;
    scheduleTimeout?: (callback: () => void, delay: number) => Timer;
    clearScheduledTimeout?: (handle: Timer) => void;
  } = {},
): Promise<number> {
  const child = spawnImpl(invocation.command, invocation.args, {
    cwd: invocation.cwd,
    env: environment,
    stdio: "inherit",
  });
  const exited = once(child, "exit").then(([code]) => code ?? 1);
  if (unexpectedExitDetected === undefined) {
    return exited;
  }
  const outcome = await Promise.race([
    exited.then((code) => ({ crashed: false as const, code })),
    unexpectedExitDetected.then((info) => ({
      crashed: true as const,
      info,
    })),
  ]);
  if (!outcome.crashed) return outcome.code;
  console.error(
    `[aa-router] aborting the endpoint replay matrix: the target exited unexpectedly mid-run (${describeUnexpectedExit(outcome.info)}); not waiting for the remaining cells to report connection errors`,
  );
  child.kill("SIGTERM");
  const killTimer = scheduleTimeout(() => child.kill("SIGKILL"), killGraceMs);
  await exited.finally(() => clearScheduledTimeout(killTimer));
  return 1;
}

/** A row's fallback recordings as comparable keys: fixture, requested and served model. */
function fallbackKeys(fallbacks: readonly unknown[]) {
  return [
    ...new Set(
      fallbacks.map((fallback) => {
        const entry = (fallback ?? {}) as Record<string, unknown>;
        return JSON.stringify([
          entry["fixture"],
          entry["requested_model"],
          entry["served_model"],
        ]);
      }),
    ),
  ].sort();
}

/**
 * A compiled strict cell its target refused with no deployment answering:
 * the cell's proxy saw the target's own 422 with public code `unsupported`,
 * the fidelity header honoured, and no answer named a deployment. The status
 * and code are positive evidence; a missing deployment header alone never
 * counts as a refusal. It doesn't show the refusal came before dispatch: a
 * gateway names a deployment only for a route that served, so a provider's
 * content refusal after dispatch reaches the proxy the same way.
 */
function refusedUnserved(row: DispositionRow) {
  return (
    row.target_runtime === "compiled" &&
    row.fidelity === "strict" &&
    row.fidelity_header === "honoured" &&
    row.proxy_error_status === 422 &&
    row.proxy_error_code === "unsupported" &&
    row.serving_deployment_answered === false
  );
}

/**
 * What an expected refusal refused, comparable across targets whose wording
 * differs: the Engine public reason a rule or parity exception names, else
 * the refused paths and issue codes the row reports. Undefined for anything
 * but an expected refusal on a compiled target: only two compiled lanes are
 * compared on how they refuse.
 */
function refusalSignature(
  row: EvidenceRow,
  runTarget: string,
  outcome: string,
  fidelityRules: readonly FidelityRule[] = FIDELITY_RULES,
  parityExceptions = PARITY_EXCEPTIONS,
) {
  if (row.target_runtime !== "compiled") return undefined;
  const observed = () => {
    const paths = issuePaths(row.reason).sort();
    const codes = issueCodes(row.reason).sort();
    return paths.length === 0 && codes.length === 0
      ? undefined
      : `paths ${paths.join(",")}; codes ${codes.join(",")}`;
  };
  if (outcome === "expected_public_contract_rejection") {
    return `reason ${expectedPublicReason(row, fidelityRules)}`;
  }
  if (outcome === "expected_fidelity_rejection") return observed();
  if (outcome === APPROVED_PARITY_EXCEPTION) {
    const compiled = parityException(
      row.cell_id,
      runTarget,
      parityExceptions,
    )?.compiledOutcome;
    if (compiled === undefined || compiled.servedClassification !== undefined) {
      return undefined;
    }
    return compiled.publicReason === undefined
      ? observed()
      : `reason ${compiled.publicReason}`;
  }
  return undefined;
}

/**
 * cell_id -> {classification, outcome, green} for the given cells of a run
 * on `runTarget`, the target its rows are judged for.
 */
async function scopeDispositions(
  runDirectory: string,
  cellIds: readonly string[],
  runTarget: string,
  fidelityRules: readonly FidelityRule[] = FIDELITY_RULES,
  parityExceptions = PARITY_EXCEPTIONS,
) {
  const attempts = latestAttempts(
    await readAttempts(join(runDirectory, "attempts.jsonl")),
  );
  const dispositions: Record<string, Disposition | undefined> = {};
  for (const cellId of cellIds) {
    const row = attempts.get(cellId);
    dispositions[cellId] =
      row === undefined
        ? undefined
        : rowDisposition(row, runTarget, fidelityRules, parityExceptions);
  }
  return dispositions;
}

/** One saved attempt row's disposition, judged for `runTarget`. */
function rowDisposition(
  row: EvidenceRow,
  runTarget: string,
  fidelityRules: readonly FidelityRule[] = FIDELITY_RULES,
  parityExceptions = PARITY_EXCEPTIONS,
): Disposition {
  const targeted = withRunTarget(row, runTarget);
  const exception = parityException(row.cell_id, runTarget, parityExceptions);
  // Persisted approval is evidence, not authority for the selected policy.
  const reconciled = {
    ...targeted,
    parity_exception:
      targeted.parity_exception === undefined
        ? undefined
        : {
            ...targeted.parity_exception,
            matched:
              targeted.parity_exception.matched === true &&
              targeted.target_runtime === "compiled" &&
              exception !== undefined &&
              exception.targets.some(
                (target) =>
                  target ===
                  policyTargetKind(targeted.target_kind ?? runTarget),
              ) &&
              parityExceptionMatched(exception, targeted),
          },
  };
  const judged = integrationDisposition(reconciled, fidelityRules);
  const refusal = refusalSignature(
    reconciled,
    runTarget,
    judged.outcome,
    fidelityRules,
    parityExceptions,
  );
  return {
    classification: row.classification,
    ...judged,
    ...(refusal === undefined ? {} : { refusal }),
    ...(Array.isArray(row.replay_fallback) && row.replay_fallback.length > 0
      ? { replay_fallback: fallbackKeys(row.replay_fallback) }
      : {}),
    ...(refusedUnserved(row) ? { refused_unserved: true as const } : {}),
  };
}

/**
 * The fewest provider exchanges a finished run needed, by the dispositions
 * its cells landed on. The mocked run's exchange warning and the gate's
 * compiled-replayed rule both judge a run against it.
 */
async function runExchangeMinimum(runDirectory: string, scope: Scope) {
  return landedExchangeMinimum(
    scope,
    await scopeDispositions(
      runDirectory,
      scope.cellIds,
      scope.targetKind,
      scope.fidelityRules,
      scope.parityExceptions,
    ),
  );
}

function describeDisposition(disposition: Disposition | undefined) {
  return disposition === undefined
    ? "<missing>"
    : `classification=${disposition.classification} outcome=${disposition.outcome} green=${disposition.green}`;
}

/**
 * Cells a record run may lose to live-model variance before it goes red: a
 * few on the full-matrix roll, which almost always lands some, and none on
 * a narrower scope, where a red cell is a large share of what the run
 * records and its fixtures would be written anyway. The comparator applies
 * the same ceiling to RECORD_FLAKE cells so a record run that failed its
 * own budget cannot still pass parity.
 */
function recordFlakeBudget(scopeName: string) {
  return scopeName === "all" ? 3 : 0;
}

function judgedCellIds(scope: Scope) {
  return scope.cellIds.filter(
    (cellId) =>
      !pinnedCell(cellId, scope.targetKind, "compiled", scope.pinnedCells) &&
      scope.reportOnly?.has(cellId) !== true,
  );
}

function isUndispatchedDebt(
  row: (EvidenceRow & { green?: boolean }) | undefined,
) {
  return (
    row?.classification === "coverage_debt" &&
    row.green === false &&
    row.outcome === "coverage_debt" &&
    row.evidence_kind === "recording_coverage_debt" &&
    hasNoProviderDispatch(row) &&
    (!Array.isArray(row.replay_fallback) || row.replay_fallback.length === 0)
  );
}

function hasNoProviderDispatch(row: EvidenceRow) {
  return (
    row.gateway_attempted === false &&
    row.provider_dispatched === false &&
    row.http_status === undefined
  );
}

function passFlakeBudget(kind: string, suiteExit: number, scopeName: string) {
  return kind === "record" && suiteExit !== 0
    ? recordFlakeBudget(scopeName)
    : 0;
}

function unaccountedSuiteExit(
  kind: string,
  suiteExit: number,
  flakes: readonly string[],
) {
  return suiteExit !== 0 && (kind !== "record" || flakes.length === 0);
}

/** Operational replay skips only: persisted debt is not its own authority. */
async function replayCoverageDebt(
  runDirectory: string,
  scope: Scope,
  mockedReplay: boolean,
) {
  const approved = new Set<string>();
  if (!mockedReplay) return approved;
  const rows = latestAttempts(
    await readAttempts<EvidenceRow & { green?: boolean }>(
      join(runDirectory, "attempts.jsonl"),
    ),
  );
  for (const cell of scope.cells) {
    if (approvedCoverageDebt(scope, cell, rows.get(cell.id)))
      approved.add(cell.id);
  }
  return approved;
}

/**
 * Whether a replayed cell's row is exact current recording debt: an
 * undispatched debt row for a cell the known-gaps list names.
 */
function approvedCoverageDebt(
  scope: Scope,
  cell: Scope["cells"][number],
  row: (EvidenceRow & { green?: boolean }) | undefined,
) {
  return (
    isUndispatchedDebt(row) &&
    (notReQualified(cell.id) !== undefined ||
      replayDebt(cell, cellRoute(scope, cell)).length > 0)
  );
}

/**
 * Assert every scope cell landed inside its expected-disposition family. A
 * pinned non-green cell may reproduce its recorded non-green disposition;
 * a mocked replay may also operationally skip exact current recording debt,
 * without granting a semantic pass. Every other unexpected skip fails.
 */
async function assertScopeCells(
  runDirectory: string,
  scope: Scope,
  { allowFlakes = 0, mockedReplay = false } = {},
) {
  const dispositions = await scopeDispositions(
    runDirectory,
    scope.cellIds,
    scope.targetKind,
    scope.fidelityRules,
    scope.parityExceptions,
  );
  const coverageDebt = await replayCoverageDebt(
    runDirectory,
    scope,
    mockedReplay,
  );
  const failures = [];
  const flaked = [];
  for (const cellId of judgedCellIds(scope)) {
    const disposition = dispositions[cellId];
    const failure = scopeCellFailure(scope, cellId, disposition, {
      coverageDebt: coverageDebt.has(cellId),
      mockedReplay,
    });
    if (failure === undefined) continue;
    // Live model behavior flakes at a low per-cell rate (a skipped finish
    // call, a truncated recall), so a full record roll almost always lands
    // a few. Within the budget they are reported, not fatal: replay stays
    // deterministic, and a real regression flakes every roll and fails
    // replay as a DIFFER. Only red cells outside their family qualify - an
    // out-of-family GREEN disposition (an unexpected blocked skip or
    // rejection) signals credential or harness drift, never model variance.
    if (
      failure.kind === "family" &&
      disposition?.outcome !== "coverage_debt" &&
      disposition?.green !== true &&
      flaked.length < allowFlakes
    ) {
      flaked.push(failure.description);
      continue;
    }
    failures.push(failure.description);
  }
  for (const description of flaked) {
    console.warn(`record variance (tolerated): ${description}`);
  }
  if (failures.length > 0) {
    throw new Error(
      `${scope.name} scope cells are not in their expected dispositions:\n  ${failures.join("\n  ")}`,
    );
  }
  return { dispositions, flaked, coverageDebt };
}

/**
 * Why one judged cell of a scope is outside its expected disposition, or
 * undefined when it lands in its family or is exact current recording debt:
 * `missing` (no row), `not-qualified` (a NOT QUALIFIED cell a mocked replay
 * did not skip as debt) or `family` (outside the cell's expected family).
 */
function scopeCellFailure(
  scope: Scope,
  cellId: string,
  disposition: Disposition | undefined,
  { coverageDebt = false, mockedReplay = false } = {},
) {
  if (disposition === undefined) {
    return {
      kind: "missing" as const,
      description: `${cellId}: no attempt row recorded`,
    };
  }
  if (coverageDebt) return undefined;
  if (mockedReplay && notReQualified(cellId) !== undefined) {
    return {
      kind: "not-qualified" as const,
      description: `${cellId}: NOT QUALIFIED; expected an undispatched recording-debt row, got ${describeDisposition(disposition)}`,
    };
  }
  const family = scope.families.get(cellId) as ReadonlySet<string>;
  if (dispositionAccepted(disposition, family)) return undefined;
  return {
    kind: "family" as const,
    description: `${cellId}: ${describeDisposition(disposition)} (expected one of: ${[...family].join(", ")})`,
  };
}

/**
 * One-line outcome tally for a green pass. The per-cell detail stays in the
 * run's attempts.jsonl and in the on-demand comparator; failures already
 * print only the failing cells.
 */
function summarizeDispositions(
  dispositions: Record<string, Disposition | undefined>,
) {
  const counts = new Map();
  for (const disposition of Object.values(dispositions)) {
    const label = disposition === undefined ? "not_run" : disposition.outcome;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort()
    .map(([label, count]) => `${label}=${count}`)
    .join(" ");
}

// Spelled rather than imported: only the worker driver may load the Worker
// stack.
const RESTARTABLE_TARGET_EXIT_CLASSIFICATIONS = new Set([
  "workerd-socket-loss",
  "wrangler-proxy-error-event",
]);
// A target that dies of the same failure its last in-flight cells saw can
// report its exit just after Vitest has already exited on those red cells.
const TARGET_EXIT_SETTLE_MS = 2_000;

/**
 * The classification of a target's unexpected exit when it is one a restart
 * can plausibly clear, else undefined - including for a target that never
 * died and for a target that cannot classify its exits at all. A target
 * that cannot capture the exit's diagnostics throws instead of declining:
 * the capture failure has to reach the run, not be buried under a restart.
 */
async function restartableExitClassification(
  target: Pick<
    Target,
    "unexpectedExitClassification" | "unexpectedExitDetected"
  >,
  { exitSettleMs = TARGET_EXIT_SETTLE_MS } = {},
) {
  if (typeof target?.unexpectedExitClassification !== "function") {
    return undefined;
  }
  if (target.unexpectedExitDetected !== undefined) {
    await Promise.race([
      target.unexpectedExitDetected,
      new Promise((resolveSettle) => {
        setTimeout(resolveSettle, exitSettleMs).unref?.();
      }),
    ]);
  }
  const classification = await target.unexpectedExitClassification();
  return classification !== undefined &&
    RESTARTABLE_TARGET_EXIT_CLASSIFICATIONS.has(classification)
    ? classification
    : undefined;
}

/**
 * The one restart a dead target earns, or undefined when it earns none: stop
 * it, start it again, and report the classification for the next pass to
 * record. A failed diagnostic capture or a failed stop throws instead of
 * restarting - either one would otherwise be hidden by a green second pass.
 */
async function restartTargetOnce({
  target,
  scopeName,
  restart,
  exitSettleMs = undefined,
}: {
  target: Pick<
    Target,
    "kind" | "stop" | "unexpectedExitDetected" | "unexpectedExitClassification"
  >;
  scopeName: string;
  restart: () => Promise<unknown>;
  exitSettleMs?: number;
}) {
  const classification = await restartableExitClassification(target, {
    exitSettleMs,
  });
  if (classification === undefined) return undefined;
  console.error(
    `[aa-router] the ${target.kind} target exited with classification=${classification}; restarting it once and re-running the ${scopeName} scope`,
  );
  await target.stop();
  await restart();
  return classification;
}

/**
 * A pass, and for a red pass whose target died of a restartable exit, one
 * restart and a second full pass of the scope. Every cell the dead target
 * left in flight runs again there: the abandoned pass is never stamped, so
 * its red cells cannot enter parity, and is only named in `restarts`, which
 * the second pass stamps.
 */
async function runWithOneTargetRestart({
  iteration,
  currentTarget,
  scopeName,
  restart,
  restarts,
  exitSettleMs = undefined,
}: {
  iteration: () => Promise<SuiteAttempt>;
  currentTarget: () => Pick<
    Target,
    "kind" | "stop" | "unexpectedExitDetected" | "unexpectedExitClassification"
  >;
  scopeName: string;
  restart: () => Promise<unknown>;
  restarts: TargetRestart[];
  exitSettleMs?: number;
}) {
  const attempt = await iteration();
  if (attempt.green) return attempt;
  const classification = await restartTargetOnce({
    target: currentTarget(),
    scopeName,
    restart,
    exitSettleMs,
  });
  if (classification === undefined) return attempt;
  restarts.push({
    classification,
    // Only when the abandoned pass got far enough to write one.
    ...(attempt.started
      ? { abandoned_run: basename(attempt.runDirectory) }
      : {}),
  });
  return iteration();
}

/** The run stamp's scope; a run on another schedule says so. */
function runScopeStamp(scope: Scope, cellOrder: CellOrder) {
  return {
    ...scopeStamp(scope),
    ...(cellOrder === "matrix" ? {} : { cell_order: cellOrder }),
  };
}

/**
 * One suite pass against the running proxy and target: mint the run id, run
 * Vitest with it, kind-stamp the resulting run directory with the scope and
 * the target, and report dispositions. Returns { green, runDirectory,
 * started } rather than throwing, so the session decides what a red pass
 * means; `started` is false when the pass wrote no run directory at all.
 * `afterRun` receives the number of provider exchanges this pass produced,
 * the proxy and the run directory.
 */
async function runSuiteOnce({
  kind,
  scope,
  target,
  proxy,
  afterRun,
  failureNote,
  diagnostics = undefined,
  replayExposurePath = undefined,
  admissionLogPath = undefined,
  cellOrder = "matrix",
  suite = runFilteredSuite,
  artifactRoot = ARTIFACT_ROOT,
  recordSelection,
  credentialHosts = undefined,
}: {
  kind: string;
  scope: Scope;
  target: Target;
  proxy: EndpointMockProxy;
  afterRun?: (
    count: number,
    proxy: EndpointMockProxy,
    runDirectory: string,
  ) => void | Promise<void>;
  failureNote: string;
  diagnostics?: RunDiagnostics;
  replayExposurePath?: string;
  admissionLogPath?: string;
  cellOrder?: CellOrder;
  suite?: (
    environment: NodeJS.ProcessEnv,
    nameFilter: string | undefined,
    options: { unexpectedExitDetected?: Promise<unknown> },
  ) => Promise<number>;
  artifactRoot?: string;
  recordSelection?: RecordSelection;
  credentialHosts?: readonly string[];
}) {
  const exchangesBefore = proxy.requestCount();
  const proxyPostRetriesBefore = target.proxyPostRetries?.() ?? 0;
  const stampScope = runScopeStamp(scope, cellOrder);
  // Drop fallbacks left by an earlier, abandoned or artifact-less pass on this proxy.
  proxy.takeFallbackServes();
  proxy.takeRecordRefusals();
  // Minting the id here (and handing it to the child via the environment
  // contract run-id.ts already honors) makes the artifact path deterministic:
  // a concurrent live run cannot be mistaken for this pass, and a child that
  // dies before writing artifacts is reported as such instead of failing the
  // directory hunt.
  const runId = integrationRunId({});
  const runDirectory = join(artifactRoot, runId);
  function suiteEnvironment() {
    return harnessEnvironment(target, runId, {
      mockedReplay: kind === "mocked",
      recordSelection,
      slugSource: scope.slugSource,
      ...(replayExposurePath === undefined ? {} : { replayExposurePath }),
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
      fableRecord: [FABLE_RECORD_SCOPE, FABLE_AGENT_RECORD_SCOPE].includes(
        scope.name,
      ),
      indexGroupsRecord: scope.name === INDEX_GROUPS_RECORD_SCOPE,
      directRecord: scope.name === DIRECT_RECORD_SCOPE,
      providerPins: scope.name === PROVIDER_PIN_SCOPE,
      ...(artifactRoot === ARTIFACT_ROOT ? {} : { artifactRoot }),
      ...(credentialHosts === undefined ? {} : { credentialHosts }),
    });
  }
  const suiteExit = await suite(suiteEnvironment(), scope.nameFilter, {
    unexpectedExitDetected: target.unexpectedExitDetected,
  });
  const proxyPostRetries =
    (target.proxyPostRetries?.() ?? 0) - proxyPostRetriesBefore;
  const clientExitHangs = await countClientExitHangs(runDirectory);
  const runDiagnostics = withPassCounts(diagnostics, {
    proxy_post_retries: proxyPostRetries,
    client_exit_hangs: clientExitHangs,
  });
  if (proxyPostRetries > 0) {
    console.warn(proxyPostRetryLine(target.kind, proxyPostRetries));
  }
  if (clientExitHangs > 0) {
    console.warn(clientExitHangLine(target.kind, clientExitHangs));
  }
  // A compiled replay is parity evidence red or green: a red one is stamped
  // with its verdict so cross-target parity can list what is still missing.
  const stampRed = async () => {
    if (
      kind !== "mocked" ||
      TARGET_CAPABILITIES[scope.targetKind].runtime !== "compiled"
    ) {
      return;
    }
    const verdict = await scopeVerdict(runDirectory, scope, {
      mockedReplay: kind === "mocked",
    });
    if (verdict.missing_cells > 0) return;
    await stampRunKind(
      runDirectory,
      kind,
      stampScope,
      target.kind,
      runDiagnostics,
      { ...verdict, suite_exit: suiteExit },
    );
    console.error(
      `stamped red for cross-target parity: ${verdict.out_of_family_cells} cells outside their families, ${verdict.replay_fallback_cells} of them replay fallbacks`,
    );
  };
  const started = await stat(runDirectory).then(
    (entry) => entry.isDirectory(),
    () => false,
  );
  if (!started) {
    console.error(
      `the ${kind} run wrote no artifacts (vitest exit ${suiteExit})${failureNote}`,
    );
    return { green: false, runDirectory, started };
  }
  console.log(
    `${kind} run (target ${target.kind}, scope ${scope.name}): ${runId}`,
  );
  if (target.continuationEvidence !== undefined) {
    await writeFile(
      join(runDirectory, "continuation-fixture.json"),
      `${JSON.stringify(await target.continuationEvidence(), null, 2)}\n`,
    );
  }
  const exchanges = proxy.requestCount() - exchangesBefore;
  // What a live run of the same scope would cost, for the gate's live plan.
  await writeFile(
    join(runDirectory, "provider-exchanges.json"),
    `${JSON.stringify({ exchanges })}\n`,
  );
  if (afterRun !== undefined) {
    await afterRun(exchanges, proxy, runDirectory);
  }
  // The recorder refuses before any provider call when the harness got a
  // credential wrong; the cells then fail as if the provider had.
  const refusals = [...new Set(proxy.takeRecordRefusals())];
  if (refusals.length > 0) {
    console.error(
      `the ${kind} run's recorder refused exchanges before reaching the provider: ${refusals.join("; ")}${failureNote}`,
    );
    await stampRed();
    return { green: false, runDirectory, started };
  }
  return judgeRun();

  async function judgeRun() {
    try {
      // A record run's flake budget opens only when the suite exit is non-zero:
      // the flaked cells fail their own tests, and one failing test fails the
      // run.
      const { dispositions, flaked, coverageDebt } = await assertScopeCells(
        runDirectory,
        scope,
        {
          allowFlakes: passFlakeBudget(kind, suiteExit, scope.name),
          mockedReplay: kind === "mocked",
        },
      );
      // A non-zero exit must be accounted for. Tolerated cell flakes explain a
      // record run's exit; anything else (a lifecycle error, a static-cell
      // audit failure, a preflight failure) leaves no in-scope disposition and
      // must not be blessed into fixtures.
      if (unaccountedSuiteExit(kind, suiteExit, flaked)) {
        console.error(
          `the ${kind} run failed (vitest exit ${suiteExit})${
            kind === "record"
              ? " and no tolerated cell flake accounts for the exit"
              : ""
          }${failureNote}`,
        );
        await stampRed();
        return { green: false, runDirectory, started };
      }
      // Every cell of such a run ran at its group's default policy, whatever
      // it asked for.
      if (!(await fidelityHeaderHonoured()))
        return { green: false, runDirectory, started };
      // Stamp only after the gate: the comparator pairs the newest stamped run
      // of each kind, and a failed run may enter parity only under a red
      // verdict the comparator prints.
      await stampRunKind(
        runDirectory,
        kind,
        stampScope,
        target.kind,
        runDiagnostics,
      );
      console.log(
        `${kind} run dispositions: ${summarizeDispositions(dispositions)}`,
      );
      if (coverageDebt.size > 0) {
        console.warn(
          `COVERAGE DEBT: ${coverageDebt.size} of ${scope.cellIds.length} required cells excluded from replay; NOT QUALIFIED`,
        );
        for (const cellId of coverageDebt) {
          const pending = notReQualified(cellId);
          if (pending !== undefined)
            console.warn(
              `NOT QUALIFIED ${cellId}: ${pending.fixtures.join(", ") || "replay can't represent"} (${pending.model}). ${pending.reason}`,
            );
        }
      }
      return { green: true, runDirectory, started };
    } catch (error) {
      console.error(
        String((error instanceof Error ? error.message : undefined) ?? error),
      );
      await stampRed();
      return { green: false, runDirectory, started };
    }
  }

  async function fidelityHeaderHonoured() {
    const fidelityHeader =
      kind === "mocked" &&
      TARGET_CAPABILITIES[scope.targetKind].runtime === "compiled"
        ? await runFidelityHeader(runDirectory)
        : "honoured";
    if (fidelityHeader !== "honoured") {
      console.error(
        fidelityHeader === "ignored"
          ? `the ${kind} run's target does not apply x-tokedex-fidelity-policy, so its strict and best_effort cells prove nothing about fidelity`
          : `the ${kind} run's fidelity-header probe was inconclusive, so its strict and best_effort cells prove nothing about fidelity`,
      );
      await stampRed();
      return false;
    }
    return true;
  }
}

/**
 * A pass's diagnostics with two counts: POSTs the Worker's dev proxy resent
 * after a fetch rejected with "Network connection lost.", which the pass
 * absorbed, and failed
 * cells whose client did not exit after an expected refusal. Only non-zero
 * counts are added.
 */
function withPassCounts(
  diagnostics: RunDiagnostics | undefined,
  counts: { proxy_post_retries: number; client_exit_hangs: number },
) {
  const nonZero = Object.fromEntries(
    Object.entries(counts).filter(([, count]) => count > 0),
  );
  return Object.keys(nonZero).length > 0
    ? { ...diagnostics, ...nonZero }
    : diagnostics;
}

/**
 * Whether a session's target may resend a POST whose connection dropped,
 * which can run it twice: only a mocked session whose proxy serves fixtures
 * and never reaches a provider. A record session's proxy spends real calls.
 */
function replayOnlySession(
  kind: string,
  proxy: Pick<EndpointMockProxy, "mode">,
) {
  if (kind === "mocked" && proxy.mode !== "replay") {
    throw new Error("a mocked session needs a replay proxy");
  }
  return kind === "mocked" && proxy.mode === "replay";
}

/** The rows of a pass whose client was stopped for not exiting. */
async function countClientExitHangs(runDirectory: string) {
  const rows = await readAttempts<{ client_exit?: unknown }>(
    join(runDirectory, "attempts.jsonl"),
  );
  return rows.filter((row) => row.client_exit === CLIENT_EXIT_HANG).length;
}

/**
 * The in-scope cells a run left without a disposition, outside their
 * expected families, and replayed from another model's recording.
 */
async function scopeVerdict(
  runDirectory: string,
  scope: Scope,
  { mockedReplay = false } = {},
) {
  const dispositions = await scopeDispositions(
    runDirectory,
    scope.cellIds,
    scope.targetKind,
    scope.fidelityRules,
    scope.parityExceptions,
  );
  const approvedDebt = await replayCoverageDebt(
    runDirectory,
    scope,
    mockedReplay,
  );
  const fidelityHeader = await runFidelityHeader(runDirectory);
  let missing = 0;
  let outOfFamily = 0;
  let fallbacks = 0;
  let coverageDebt = 0;
  for (const cellId of judgedCellIds(scope)) {
    const disposition = dispositions[cellId];
    if (disposition === undefined) {
      missing += 1;
      continue;
    }
    const family = scope.families.get(cellId) as ReadonlySet<string>;
    if (
      !approvedDebt.has(cellId) &&
      ((mockedReplay && notReQualified(cellId) !== undefined) ||
        !dispositionAccepted(disposition, family))
    ) {
      outOfFamily += 1;
    }
    if (disposition.outcome === "replay_fallback") fallbacks += 1;
    if (disposition.outcome === "coverage_debt") coverageDebt += 1;
  }
  return {
    green: false,
    missing_cells: missing,
    out_of_family_cells: outOfFamily,
    replay_fallback_cells: fallbacks,
    ...(coverageDebt === 0 ? {} : { coverage_debt_cells: coverageDebt }),
    ...(fidelityHeader === undefined
      ? {}
      : { fidelity_header: fidelityHeader }),
  };
}

/**
 * Whether the compiled target applied the caller's fidelity policy, as its
 * preflight recorded on every compiled row; undefined for a legacy run.
 */
async function runFidelityHeader(
  runDirectory: string,
): Promise<FidelityHeaderFinding | undefined> {
  const rows = await readAttempts(join(runDirectory, "attempts.jsonl"));
  const recorded = new Set(
    rows.flatMap((row) =>
      row.target_runtime === "compiled" && row.fidelity_header !== undefined
        ? [row.fidelity_header]
        : [],
    ),
  );
  if (recorded.has("ignored")) return "ignored";
  if (recorded.has("inconclusive")) return "inconclusive";
  return recorded.has("honoured") ? "honoured" : undefined;
}

/**
 * Shared skeleton for the mock entry points: proxy up, target up, scoped
 * suite, family assertion — with one teardown owning signals, shutdown
 * ordering, and (for the Worker) runtime.env restoration. `afterRun` logs
 * mode-specific facts from an iteration's provider-exchange count;
 * `failureNote` extends the non-zero-exit message; `onGreen` performs the
 * mode's success step after the first green pass.
 *
 * A target that dies mid-matrix from a restartable exit buys exactly one
 * restart and one more full pass of the scope: a half-finished run is
 * worthless to cross-target parity, and the restart itself is recorded in
 * the new run's stamp as a diagnostic so a green artifact still says the
 * first attempt died. A capture or teardown failure fails the session
 * instead: neither may be answered with a retry that hides it.
 */
async function runMockSession({
  kind,
  scope,
  proxyLabel,
  startProxy,
  afterRun = undefined,
  failureNote = "",
  onGreen = undefined,
  replayExposurePath = undefined,
  admissionLogPath = undefined,
  cellOrder = "matrix",
  environment = process.env,
  startSessionTarget: suppliedStartTarget = undefined,
  suite = runFilteredSuite,
  recordSelection,
  automaticRestart = true,
  exitProcess = true,
  credentialHosts,
  artifactRoot,
}: {
  kind: string;
  scope: Scope;
  proxyLabel: string;
  startProxy: () => Promise<EndpointMockProxy>;
  afterRun?: (
    count: number,
    proxy: EndpointMockProxy,
    runDirectory: string,
  ) => void | Promise<void>;
  failureNote?: string;
  onGreen?: (runDirectory: string) => void | Promise<void>;
  replayExposurePath?: string;
  /** Where the compiled target logs ModelGroup admissions for the suite. */
  admissionLogPath?: string;
  cellOrder?: CellOrder;
  environment?: NodeJS.ProcessEnv;
  startSessionTarget?: (
    kind: TargetKind,
    options: TargetOptions,
  ) => Promise<Target>;
  suite?: Parameters<typeof runSuiteOnce>[0]["suite"];
  recordSelection?: RecordSelection;
  automaticRestart?: boolean;
  exitProcess?: boolean;
  credentialHosts?: readonly string[];
  artifactRoot?: string;
}) {
  const clients = scope.cells
    .filter(
      (cell) =>
        cell.static_limitation === undefined &&
        !scope.families.get(cell.id)?.has("expected_target_limitation") &&
        (scope.reportOnly.has(cell.id) ||
          !pinnedCell(
            cell.id,
            scope.targetKind,
            "compiled",
            scope.pinnedCells,
          )),
    )
    .map((cell) => cell.client);
  await enforceClientPinsForRun(clients, {
    environment,
    record: kind === "record",
  });
  let proxy: EndpointMockProxy;
  let target: Target;
  const teardown = async () => {
    if (target !== undefined) await target.stop().catch(() => undefined);
    if (proxy !== undefined) await proxy.close().catch(() => undefined);
  };
  process.once("SIGINT", () => void teardown().then(() => process.exit(130)));
  process.once("SIGTERM", () => void teardown().then(() => process.exit(143)));

  let exitCode = 1;
  try {
    proxy = await startProxy();
    console.log(`${proxyLabel} listening at ${proxy.origin}`);
    const commitSha = await gitSha();
    const startSessionTarget = async ({ reuseLocalState = false } = {}) => {
      target = await (suppliedStartTarget ?? startTarget)(scope.targetKind, {
        commitSha,
        providerProxyOrigin: proxy.origin,
        reuseLocalState,
        continuationLoss: scope.name === "continuation-loss",
        directGroups: scope.name === "direct-groups",
        replayOnly: replayOnlySession(kind, proxy),
        // Fault runs tell same-model members apart where the target can.
        tagDeployments:
          scope.name === "fault" &&
          TARGET_CAPABILITIES[scope.targetKind].faultEvidence ===
            "deployment-tag",
        ...(admissionLogPath === undefined ? {} : { admissionLogPath }),
        ...(credentialHosts === undefined ? {} : { credentialHosts }),
        ...(scope.replayReady === undefined || scope.replayReady.size === 0
          ? {}
          : { replayReady: scope.replayReady }),
      });
      console.log(
        `${target.kind} target (${target.providerMode} mode) at ${target.baseUrl}`,
      );
      return target;
    };
    target = await startSessionTarget();

    const restarts: TargetRestart[] = [];
    const iteration = () =>
      runSuiteOnce({
        kind,
        scope,
        target,
        proxy,
        afterRun,
        failureNote,
        diagnostics:
          restarts.length === 0 ? undefined : { target_restarts: restarts },
        replayExposurePath,
        admissionLogPath,
        cellOrder,
        suite,
        recordSelection,
        ...(artifactRoot === undefined ? {} : { artifactRoot }),
        ...(credentialHosts === undefined ? {} : { credentialHosts }),
      });
    const attempt = automaticRestart
      ? await runWithOneTargetRestart({
          iteration,
          currentTarget: () => target,
          scopeName: scope.name,
          restart: () => startSessionTarget({ reuseLocalState: true }),
          restarts,
        })
      : await iteration();
    if (attempt.green) {
      if (onGreen !== undefined) await onGreen(attempt.runDirectory);
      exitCode = 0;
    }
    for (const restart of restarts) {
      console.warn(
        `target restart (recorded, not a pass): classification=${restart.classification} abandoned_run=${restart.abandoned_run ?? "<none written>"}`,
      );
    }
  } catch (error) {
    console.error(
      String((error instanceof Error ? error.stack : undefined) ?? error),
    );
  } finally {
    await teardown();
  }
  if (exitProcess) process.exit(exitCode);
  return exitCode;
}

export {
  approvedCoverageDebt,
  refusalSignature,
  assertScopeCells,
  judgedCellIds,
  rowDisposition,
  scopeCellFailure,
  summarizeDispositions,
  refusedUnserved,
  describeDisposition,
  harnessEnvironment,
  RESTARTABLE_TARGET_EXIT_CLASSIFICATIONS,
  restartableExitClassification,
  restartTargetOnce,
  runFilteredSuite,
  runWithOneTargetRestart,
  runMockSession,
  runSuiteOnce,
  runExchangeMinimum,
  recordFlakeBudget,
  replayCoverageDebt,
  runFidelityHeader,
  runScopeStamp,
  scopeDispositions,
  scopeVerdict,
  countClientExitHangs,
  replayOnlySession,
  withPassCounts,
};
