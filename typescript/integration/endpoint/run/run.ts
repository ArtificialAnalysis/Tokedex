import {
  DIRECT_RECORD_ENV,
  DIRECT_RECORD_MODELS,
} from "../matrix/direct-record-cells.ts";
import {
  FABLE_RECORD_ENV,
  FABLE_RECORD_MODEL,
} from "../matrix/fable-record-cells.ts";
import {
  INDEX_GROUPS_RECORD_ENV,
  withIndexGroupsRecordBindings,
} from "../matrix/index-groups-record-cells.ts";
import {
  PROVIDER_PIN_ENV,
  PROVIDER_PIN_MODELS,
} from "../matrix/provider-pin-cells.ts";
import { isCompactionScenario, isReasoningToolCell } from "../matrix/cells.ts";
import { pinnedRoute, reasoningToolRoute } from "../targets/compiled-route.ts";
import { replayDebt } from "../mock/recording-known-gaps.ts";
import { notReQualified } from "../mock/not-re-qualified.ts";
import { recordSelectionFrom } from "../config/record-selection.ts";
import { immutablePolicy } from "../mock/policy-records.ts";
import {
  FIDELITY_RULES,
  type FidelityRule,
} from "../matrix/expected-error-rules.ts";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";

import { executeCell } from "../clients/index.ts";
import { AgentCliSmokeError, anySignal } from "../clients/process.ts";
import { cellRequestBudget } from "../config/request-budgets.ts";
import { MatrixError } from "../errors.ts";
import { catalogueSlugs } from "../matrix/cells.ts";
import { gatewayDistIdentity } from "../targets/gateway-build.ts";
import { TARGET_CAPABILITIES } from "../targets/capabilities.ts";
import {
  admittedFidelityPolicy,
  compiledRoute,
  memberBindingsFrom,
  modelGroupCandidates,
  targetSlugBindings,
  withMemberBindings,
} from "../targets/slug-bindings.ts";
import { continuationChatEffort } from "../scenarios/continuation-loss.ts";
import { executeContinuationLossCell } from "../clients/continuation-loss.ts";
import { CONTINUATION_CONTROL_ENV } from "../targets/continuation-loss-control.ts";
import { CONTINUATION_LOSS_STATE_MODELS } from "../matrix/continuation-loss-cells.ts";
import {
  DIRECT_GROUP_MODELS,
  DIRECT_GROUPS_ENV,
} from "../matrix/direct-group-cells.ts";
import { executeDirectGroupDelay } from "../clients/direct-group-delay.ts";
import { executeFaultCell } from "../clients/fault.ts";
import { clientPrerequisiteFailed } from "../clients/claude-seed.ts";
import {
  PARITY_EXCEPTIONS,
  parityException,
  parityExceptionMatched,
  admissionRules,
  toolRoundtripReplayUnservable,
} from "../mock/scope.ts";
import { CHAT_SUMMARY_TOOL_CHOICE_LIMITATION } from "../mock/chat-summary-limitation.ts";
import { claudeCompactionDiagnostics } from "../clients/claude-session-diagnostics.ts";
import { clientBinaries, enforceClientPins } from "../clients/pins.ts";
import { clientVersions, gitSha } from "../clients/versions.ts";
import { ENDPOINT_CONCURRENCY } from "../config/concurrency.ts";
import {
  ADMISSION_LOG_ENV,
  EXCHANGE_LEDGER_ENV,
  admissionJoin,
  admittedReplayFallback,
  awaitAdmissions,
  reachedProvider,
  readProviderExchanges,
} from "./model-group-admissions.ts";
import {
  assertCustomToolDisclosure,
  requiresCustomToolDisclosure,
  openRequestBudget,
  spendRequestBudget,
} from "./request-budget.ts";
import { ProviderAwareScheduler } from "./scheduler.ts";
import {
  ENDPOINT_COMPACTION_SEED_REPETITIONS,
  codexSeed,
  type CodexSeed,
  compactionLimits,
} from "../config/compaction.ts";
import { EPHEMERAL_REMOVE_OPTIONS, endpointRunRoots } from "../config/paths.ts";
import {
  APPROVED_PARITY_EXCEPTION,
  boundedFailureReason,
  errorDetails,
  failureBoundary,
  failureProviderDispatch,
  integrationDisposition,
  integrationSupportability,
} from "../report/classify.ts";
import {
  appendEvidence,
  classifyFailure,
  noMockEnvironment,
  credentialSecrets,
  readAttempts,
  validateEvidenceRow,
  writeJson,
} from "../report/evidence-store.ts";
import {
  hasRouteEvidence,
  integrationEvidenceCoordinates,
  responseErrorCode,
  servingRoutes,
} from "../report/summary.ts";
import { writeRunArtifacts } from "../report/artifacts.ts";
import { integrationRunId } from "../report/run-id.ts";
import { CLIENT_EXIT_HANG } from "../report/run-kind.ts";
import { resolveApiKey } from "./credentials.ts";
import {
  CREDENTIAL_HOSTS_ENV,
  endpointRequestHeaders,
  runPreflight,
} from "./preflight.ts";
import { managedStirrupPlan, syncManagedStirrup } from "./stirrup-env.ts";
import {
  resolveIntegrationTarget,
  targetCellSupport,
  verifiedLocalRouterTarget,
} from "./target.ts";
import type { ExecutionContext as ExecutionContextType } from "../clients/types.ts";
import type { MatrixCell as MatrixCellType } from "../matrix/cells.ts";
import type { IntegrationTarget as IntegrationTargetType } from "./target.ts";
import type {
  PreflightResult as PreflightResultType,
  FidelityHeaderFinding,
  RouterPreflightAssertion,
} from "./types.ts";
import type {
  SlugBinding,
  CompiledAuthorityDocument,
  CompiledRoute,
} from "../targets/slug-bindings.ts";
import type { ParityException } from "../mock/scope.ts";
import type { ContinuationCustody } from "../clients/continuation-loss.ts";
import type { DispositionRow } from "../report/types.ts";
import type { RequestBudget, TargetError } from "./request-budget.ts";
import type { ReplayFallback } from "../mock/types.ts";
import type { FaultCell } from "../matrix/fault-cells.ts";
import type { FaultBudget } from "../scenarios/fault.ts";
import type { ContinuationLossCell } from "../matrix/continuation-loss-cells.ts";
import type { CapturedProcessOutput } from "../clients/process.ts";
export type ExecutionContext = ExecutionContextType;
export type MatrixCell = MatrixCellType;
export type IntegrationTarget = IntegrationTargetType;
export type PreflightResult = PreflightResultType;
export type EvidenceInput = Record<string, unknown> & {
  attempt?: number;
  static_limitation?: unknown;
  classification: string;
  reason: string;
};

function endpointExecutionContext<T extends { contextWindow: number }>(
  baseContext: T,
  cell: MatrixCell,
  advertisedContextWindow: number | undefined,
  routeProviders: readonly string[] = [],
): T & {
  advertisedContextWindow: number | undefined;
  autoCompactTokenLimit?: number;
  compactionSeedRepetitions?: Record<string, readonly number[]>;
  codexSeed?: CodexSeed;
} {
  const compaction = isCompactionScenario(cell.scenario);
  const limits = compactionLimits(cell.client);
  return {
    ...baseContext,
    advertisedContextWindow,
    contextWindow: compaction
      ? limits.contextWindow
      : (advertisedContextWindow ?? baseContext.contextWindow),
    ...(compaction
      ? {
          autoCompactTokenLimit: limits.autoCompactTokenLimit,
          compactionSeedRepetitions: ENDPOINT_COMPACTION_SEED_REPETITIONS,
          ...(cell.client === "codex-cli"
            ? { codexSeed: codexSeed(routeProviders) }
            : {}),
        }
      : {}),
  };
}

function endpointCompactionEvidence(
  cell: MatrixCell,
  advertisedContextWindow: number | undefined,
) {
  if (!isCompactionScenario(cell.scenario)) return {};
  const limits = compactionLimits(cell.client);
  return {
    advertised_context_window: advertisedContextWindow,
    test_auto_compact_token_limit: limits.autoCompactTokenLimit,
    test_context_window: limits.contextWindow,
  };
}

function logicalClient(client: string) {
  return client === "stirrup-agent" ? "stirrup" : client;
}

/**
 * What an attempt row records about a compiled binding: the compiled
 * runtime (whose expected-refusal rules apply), and the model actually sent
 * beside the cell's slug, so a stand-in row never reads as evidence for the
 * slug's own addressing.
 */
function bindingEvidence(
  binding: SlugBinding | undefined,
  fidelityHeader: FidelityHeaderFinding | undefined,
): {
  target_runtime?: string;
  fidelity_header?: FidelityHeaderFinding;
  slug_binding?: string;
  request_model?: string;
} {
  if (binding === undefined) return {};
  const compiled = {
    target_runtime: "compiled",
    ...(fidelityHeader === undefined
      ? {}
      : { fidelity_header: fidelityHeader }),
  };
  if (binding.kind === "unbound") {
    return { slug_binding: "unbound", ...compiled };
  }
  return {
    request_model: binding.requestModel,
    slug_binding: binding.kind,
    ...compiled,
  };
}

const REPLAY_EXPOSURE_ENV = "AA_ROUTER_INTEGRATION_REPLAY_EXPOSURE";
const FAULT_LEDGER_ENV = "AA_ROUTER_INTEGRATION_FAULT_LEDGER";

/**
 * The replay double serving this run's fault plan. Only the mocked replay
 * orchestrator sets it, so fault cells never run live or in a recording.
 */
function faultLedgerFrom(environment: NodeJS.ProcessEnv) {
  const origin = environment[FAULT_LEDGER_ENV]?.trim();
  if (!origin) return undefined;
  if (
    environment.AA_ROUTER_INTEGRATION_ORCHESTRATED_REPLAY !== "mocked-replay-v1"
  ) {
    throw new Error(
      `${FAULT_LEDGER_ENV} is set only by the mocked replay orchestrator`,
    );
  }
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/u.test(origin)) {
    throw new Error(`${FAULT_LEDGER_ENV} must be the loopback replay double`);
  }
  return origin;
}

/**
 * The mocked-replay orchestrator's per-cell replay fallbacks for a compiled
 * run. Honoured only for an orchestrated replay, whose rows it turns into
 * failing `replay_fallback` dispositions.
 */
async function replayExposureFrom(
  environment: NodeJS.ProcessEnv,
): Promise<ReadonlyMap<string, readonly unknown[]>> {
  const path = environment[REPLAY_EXPOSURE_ENV]?.trim();
  if (!path) return new Map();
  if (
    environment.AA_ROUTER_INTEGRATION_ORCHESTRATED_REPLAY !== "mocked-replay-v1"
  ) {
    throw new Error(
      `${REPLAY_EXPOSURE_ENV} is set only by the mocked replay orchestrator`,
    );
  }
  const document = JSON.parse(await readFile(path, "utf8")) as {
    cells?: Record<string, unknown[]>;
  };
  return new Map(Object.entries(document.cells ?? {}));
}

/**
 * Where the mocked-replay orchestrator's compiled target logs ModelGroup
 * admissions. Honoured only for an orchestrated replay, the one run whose
 * rows carry predicted replay fallbacks to narrow.
 */
function admissionLogFrom(environment: NodeJS.ProcessEnv) {
  const path = environment[ADMISSION_LOG_ENV]?.trim();
  if (!path) return undefined;
  if (
    environment.AA_ROUTER_INTEGRATION_ORCHESTRATED_REPLAY !== "mocked-replay-v1"
  ) {
    throw new Error(
      `${ADMISSION_LOG_ENV} is set only by the mocked replay orchestrator`,
    );
  }
  return path;
}

/** The replay double whose exchange log the admission join reads. */
function exchangeLedgerFrom(environment: NodeJS.ProcessEnv) {
  const origin = environment[EXCHANGE_LEDGER_ENV]?.trim();
  if (!origin) return undefined;
  if (
    environment.AA_ROUTER_INTEGRATION_ORCHESTRATED_REPLAY !== "mocked-replay-v1"
  ) {
    throw new Error(
      `${EXCHANGE_LEDGER_ENV} is set only by the mocked replay orchestrator`,
    );
  }
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/u.test(origin)) {
    throw new Error(
      `${EXCHANGE_LEDGER_ENV} must be the loopback replay double`,
    );
  }
  return origin;
}

const REQUIRED_CLIENTS = Object.freeze([
  "curl",
  "stirrup",
  "codex-cli",
  "claude-cli",
  "copilot-cli",
]);

function completedClientMetadata(
  result: Awaited<ReturnType<typeof executeCell>>,
) {
  return {
    ...("statuses" in result && Array.isArray(result.statuses)
      ? { http_statuses: result.statuses }
      : {}),
    ...("client_seed" in result ? { client_seed: result.client_seed } : {}),
    ...("client_compactions" in result
      ? { client_compactions: result.client_compactions }
      : {}),
  };
}

function completedRouteEvidence(
  result: Awaited<ReturnType<typeof executeCell>>,
  budget: RequestBudget | undefined,
) {
  const clientRoutes =
    "routes" in result || "route" in result ? servingRoutes(result) : [];
  const routes =
    clientRoutes.length > 0
      ? clientRoutes
      : (budget?.answers() ?? [])
          .filter(
            (answer) =>
              answer.status >= 200 &&
              answer.status < 300 &&
              hasRouteEvidence(answer.route),
          )
          .map((answer) => ({ ...answer.route, request_count: 1 }));
  return { clientRoutes, routes };
}

function missingCompactionMetadataReason(
  cell: MatrixCell,
  binding: SlugBinding | undefined,
) {
  return binding === undefined || binding.kind === "unbound"
    ? `configured /v1/models has no authoritative compaction metadata for ${cell.slug}`
    : `configured /v1/models has no authoritative compaction metadata for ${binding.requestModel}, bound for ${cell.slug}`;
}

class EndpointIntegrationRun {
  apiKey: string;
  bindings: ReadonlyMap<string, SlugBinding>;
  replayExposure: ReadonlyMap<string, readonly unknown[]>;
  admissionLogPath: string | undefined;
  authority: CompiledAuthorityDocument | undefined;
  /** Ids the attempt rows keep verbatim though a key pattern matches them. */
  catalogueDeploymentIds: ReadonlySet<string>;
  faultLedgerOrigin: string | undefined;
  slugSource: string | undefined;
  context: ExecutionContext;
  environment: NodeJS.ProcessEnv;
  harnessCommit: string;
  preflight: PreflightResult;
  runDirectory: string;
  runId: string;
  target: Readonly<IntegrationTarget>;
  temporaryRoot: string;
  attemptsPath: string;
  clientChecks: Map<string, Promise<Record<string, string>>>;
  clientErrors: Map<string, string>;
  clientVersions: Record<string, string>;
  participatingCells: Map<string, MatrixCell>;
  secrets: string[];
  stirrupSync: Promise<string> | undefined;
  scheduler: ProviderAwareScheduler;
  evidenceWrites: Promise<void>;
  attemptCounts: Map<string, number>;
  attemptCountsInitialized: boolean;
  finalized: boolean;
  requiredClients: Set<string>;
  startedAt: string | undefined;
  targetBuild: { gateway_dist_sha256: string } | undefined;
  readonly parityExceptions: readonly ParityException[];
  readonly selectedRules: readonly Readonly<FidelityRule>[];
  /** Each registered cell's derived tool roundtrip refusal, by cell id. */
  readonly admissionRefusals = new Map<
    string,
    readonly Readonly<FidelityRule>[]
  >();
  readonly continuationCustody: ContinuationCustody;
  readonly continuationHttpBoundary:
    "authenticated-composed-authority" | "authenticated-entrypoint";

  constructor({
    apiKey,
    bindings = new Map(),
    replayExposure = new Map(),
    admissionLogPath = undefined,
    authority = undefined,
    faultLedgerOrigin = undefined,
    slugSource = undefined,
    context,
    environment,
    harnessCommit,
    preflight,
    runDirectory,
    runId,
    target,
    temporaryRoot,
    fidelityRules = FIDELITY_RULES,
    continuationCustody,
    continuationHttpBoundary,
    parityExceptions = PARITY_EXCEPTIONS,
  }: {
    apiKey: string;
    bindings?: ReadonlyMap<string, SlugBinding>;
    replayExposure?: ReadonlyMap<string, readonly unknown[]>;
    admissionLogPath?: string;
    authority?: CompiledAuthorityDocument;
    faultLedgerOrigin?: string;
    slugSource?: string;
    context: ExecutionContext;
    environment: NodeJS.ProcessEnv;
    harnessCommit: string;
    preflight: PreflightResult;
    runDirectory: string;
    runId: string;
    target: Readonly<IntegrationTarget>;
    temporaryRoot: string;
    fidelityRules?: readonly Readonly<FidelityRule>[];
    parityExceptions?: readonly ParityException[];
    continuationCustody: ContinuationCustody;
    continuationHttpBoundary:
      "authenticated-composed-authority" | "authenticated-entrypoint";
  }) {
    validateContinuationSemantics(
      continuationCustody,
      continuationHttpBoundary,
    );
    this.apiKey = apiKey;
    this.bindings = bindings;
    this.replayExposure = replayExposure;
    this.admissionLogPath = admissionLogPath;
    this.authority = authority;
    this.catalogueDeploymentIds = new Set(
      authority?.deployments.map(({ deploymentId }) => deploymentId) ?? [],
    );
    this.faultLedgerOrigin = faultLedgerOrigin;
    this.slugSource = slugSource;
    this.targetBuild = undefined;
    this.context = context;
    this.environment = environment;
    this.harnessCommit = harnessCommit;
    this.preflight = preflight;
    this.runDirectory = runDirectory;
    this.runId = runId;
    this.target = target;
    this.temporaryRoot = temporaryRoot;
    this.selectedRules = immutablePolicy(fidelityRules);
    this.parityExceptions = immutablePolicy(parityExceptions);
    this.continuationCustody = continuationCustody;
    this.continuationHttpBoundary = continuationHttpBoundary;
    this.attemptsPath = join(runDirectory, "attempts.jsonl");
    this.clientChecks = new Map();
    this.clientErrors = new Map();
    this.clientVersions = {};
    this.participatingCells = new Map();
    this.secrets = [apiKey, ...credentialSecrets(environment)];
    this.stirrupSync = undefined;
    this.scheduler = new ProviderAwareScheduler(ENDPOINT_CONCURRENCY);
    this.evidenceWrites = Promise.resolve();
    this.attemptCounts = new Map();
    this.attemptCountsInitialized = false;
    this.finalized = false;
    this.requiredClients =
      target.protocol === "router"
        ? new Set(REQUIRED_CLIENTS)
        : new Set(["curl"]);
  }

  preflightCheck(name: string) {
    return this.preflight.checks.find((check) => check.name === name);
  }

  async ensureClient(client: string) {
    const logical = logicalClient(client);
    if (this.clientChecks.has(logical)) return this.clientChecks.get(logical);
    const check = (async () => {
      try {
        if (logical === "stirrup") {
          this.stirrupSync ??= syncManagedStirrup({
            environment: this.environment,
            secretEnvNames: this.target.apiKeyEnv
              ? [this.target.apiKeyEnv]
              : [],
          });
          this.context.stirrupPython = await this.stirrupSync;
        }
        const versions = await clientVersions(this.context, [client]);
        await enforceClientPins(versions, this.environment);
        Object.assign(this.clientVersions, versions);
        return versions;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.clientErrors.set(logical, message);
        throw error;
      }
    })();
    this.clientChecks.set(logical, check);
    return check;
  }

  clientError(client: string) {
    return this.clientErrors.get(logicalClient(client));
  }

  lifecycleErrors() {
    return [...this.preflight.errors, ...this.prerequisiteErrors()];
  }

  prerequisiteErrors() {
    return [...this.clientErrors.entries()].map(
      ([client, error]) => `${client}: ${error}`,
    );
  }

  get fidelityRules(): readonly Readonly<FidelityRule>[] {
    return Object.freeze([
      ...this.selectedRules,
      ...[...this.admissionRefusals.values()].flat(),
    ]);
  }

  register(cell: MatrixCell) {
    this.participatingCells.set(cell.id, cell);
    if (this.target.protocol === "router") {
      this.admissionRefusals.set(
        cell.id,
        admissionRules([cell], this, this.target.gatewayVariant),
      );
    }
  }

  /** The target, parity exception and disposition a saved row carries. */
  stampDisposition(cell: MatrixCell, row: EvidenceInput) {
    // A target-scoped expected-error rule matches only the target it was
    // drawn from, so every router row names the target that served it.
    if (this.target.protocol === "router") {
      row.target_kind = this.target.gatewayVariant;
      row.target_runtime =
        TARGET_CAPABILITIES[this.target.gatewayVariant].runtime;
    }
    const exception =
      this.target.protocol === "router"
        ? parityException(
            cell.id,
            this.target.gatewayVariant,
            this.parityExceptions,
          )
        : undefined;
    if (exception !== undefined) {
      row.parity_exception = {
        approved_by: exception.approvedBy,
        matched: parityExceptionMatched(exception, row as DispositionRow),
      };
    }
    Object.assign(row, integrationDisposition(row, this.fidelityRules));
  }

  /** Whether a row would pass its cell: green, or an approved exception. */
  acceptedDisposition(cell: MatrixCell, row: EvidenceInput) {
    const stamped = { ...row };
    this.stampDisposition(cell, stamped);
    return (
      stamped.green === true || stamped.outcome === APPROVED_PARITY_EXCEPTION
    );
  }

  async saveRow(cell: MatrixCell, row: EvidenceInput) {
    const write = async () => {
      if (!this.attemptCountsInitialized) {
        const attempts = await readAttempts(this.attemptsPath);
        for (const attemptRow of attempts) {
          const attempt = Number(attemptRow.attempt);
          if (
            typeof attemptRow.cell_id === "string" &&
            Number.isInteger(attempt)
          ) {
            this.attemptCounts.set(
              attemptRow.cell_id,
              Math.max(
                this.attemptCounts.get(attemptRow.cell_id) ?? 0,
                attempt,
              ),
            );
          }
        }
        this.attemptCountsInitialized = true;
      }
      const attempt = (this.attemptCounts.get(cell.id) ?? 0) + 1;
      this.attemptCounts.set(cell.id, attempt);
      row.attempt = attempt;
      delete row.static_limitation;
      this.stampDisposition(cell, row);
      validateEvidenceRow(row, cell);
      return appendEvidence(
        this.attemptsPath,
        row,
        this.secrets,
        this.catalogueDeploymentIds,
      );
    };
    const pending = this.evidenceWrites.then(write, write);
    this.evidenceWrites = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  async recordStatic(cell: MatrixCell) {
    this.register(cell);
    const limitation = cell.static_limitation;
    if (limitation === undefined) {
      throw new TypeError(`matrix cell ${cell.id} has no static limitation`);
    }
    const started = Date.now();
    return this.saveRow(cell, {
      ...integrationEvidenceCoordinates(cell),
      boundary: limitation.boundary,
      classification: limitation.classification,
      commit_sha: this.preflight.release?.commit_sha ?? "unknown",
      elapsed_ms: Date.now() - started,
      evidence_kind: "pinned_client_capability_audit",
      gateway_attempted: false,
      phase: "endpoint-integration",
      provider_dispatched: false,
      reason: limitation.reason,
      run_id: this.runId,
      supportability: limitation.supportability,
      timestamp: new Date().toISOString(),
    });
  }

  async recordBlocked(
    cell: MatrixCell,
    classification: string,
    boundary: string,
    reason: string,
    expected: boolean = false,
  ) {
    this.register(cell);
    return this.saveRow(cell, {
      ...integrationEvidenceCoordinates(cell),
      ...bindingEvidence(
        this.bindings.get(cell.slug),
        this.preflight.fidelityHeader,
      ),
      boundary,
      classification,
      commit_sha: this.preflight.release?.commit_sha ?? "unknown",
      elapsed_ms: 0,
      evidence_kind:
        classification === "coverage_debt"
          ? "recording_coverage_debt"
          : expected
            ? "expected_target_limitation"
            : "endpoint_prerequisite_assertion",
      evidence_level: "semantic_only",
      gateway_attempted: false,
      phase: "endpoint-integration",
      provider_dispatched: false,
      reason,
      run_id: this.runId,
      supportability: integrationSupportability(classification, reason),
      timestamp: new Date().toISOString(),
    });
  }

  compiledCellRoute(cell: MatrixCell, binding: SlugBinding | undefined) {
    if (
      this.authority === undefined ||
      binding === undefined ||
      binding.kind === "unbound"
    )
      return undefined;
    const compiled = compiledRoute(
      this.authority,
      binding.requestModel,
      cell.protocol,
    );
    // A provider-pinned cell's requests reach only its pinned members.
    const route = compiled && pinnedRoute(compiled, cell.providers);
    return route && isReasoningToolCell(cell)
      ? reasoningToolRoute(
          this.authority,
          route,
          cell.fidelity,
          cell.reasoningToolEffort,
        )
      : route;
  }

  async blockedCoverageDebt(
    cell: MatrixCell,
    binding: SlugBinding | undefined,
  ) {
    if (
      this.context.mockReplayDiagnostics &&
      this.authority &&
      binding &&
      binding.kind !== "unbound"
    ) {
      const pending = notReQualified(cell.id);
      if (pending !== undefined) {
        return {
          blocked: true,
          row: await this.recordBlocked(
            cell,
            "coverage_debt",
            "recording_evidence",
            `NOT QUALIFIED: ${pending.fixtures.join(", ") || "replay can't represent"} (${pending.model}). ${pending.reason}`,
          ),
        };
      }
      const debt = replayDebt(cell, this.compiledCellRoute(cell, binding));
      if (debt.length > 0) {
        return {
          blocked: true,
          row: await this.recordBlocked(
            cell,
            "coverage_debt",
            "recording_evidence",
            `COVERAGE DEBT: replay excluded, not qualified: ${debt.map((gap) => `${gap.provider}/${gap.wire}/${gap.key}/${gap.model}: ${gap.reason}`).join("; ")}`,
          ),
        };
      }
    }
    return undefined;
  }

  async blockedTargetSupport(
    cell: MatrixCell,
    binding: SlugBinding | undefined,
  ) {
    const support = targetCellSupport(
      this.target,
      cell,
      this.preflight.availableSlugs,
      {
        binding,
        availableAddresses: this.preflight.availableAddresses,
      },
    );
    if (!support.supported) {
      if (!(
        "classification" in support &&
        "reason" in support &&
        "expected" in support
      )) {
        throw new TypeError(
          "unsupported target cell has no limitation details",
        );
      }
      return {
        blocked: true,
        row: await this.recordBlocked(
          cell,
          support.classification,
          "target_capability",
          support.reason,
          support.expected,
        ),
      };
    }
    return undefined;
  }

  async blockedCompaction(cell: MatrixCell, binding: SlugBinding | undefined) {
    if (!isCompactionScenario(cell.scenario)) return undefined;
    const route = this.compiledCellRoute(cell, binding);
    if (
      route !== undefined &&
      route.deployments.length > 0 &&
      route.contextWindowTokens === undefined
    ) {
      return {
        blocked: true,
        row: await this.recordBlocked(
          cell,
          "gateway_model_discovery_failure",
          "compiled_authority",
          `compiled authority advertises no compaction window for ${binding !== undefined && binding.kind !== "unbound" ? binding.requestModel : cell.slug} on ${cell.protocol}`,
          true,
        ),
      };
    }
    if (!this.preflight.contextWindows.has(cell.slug)) {
      return {
        blocked: true,
        row: await this.recordBlocked(
          cell,
          "gateway_model_discovery_failure",
          "preflight_model_discovery",
          missingCompactionMetadataReason(cell, binding),
        ),
      };
    }
    return undefined;
  }

  async blockedClient(cell: MatrixCell) {
    try {
      await this.ensureClient(cell.client);
    } catch {
      const reason =
        this.clientError(cell.client) ??
        `${cell.client} prerequisite could not be satisfied`;
      return {
        blocked: true,
        row: await this.recordBlocked(
          cell,
          "client_execution_failure",
          "client_prerequisite",
          reason,
        ),
      };
    }
    return undefined;
  }

  /**
   * A cell whose tool round trip only replay-unready members admit. Those
   * members are stood in for by their Group's others, which never admit the
   * key and hold no fixture for it, so the mock answers 404 and nothing is
   * served: a target limitation of the replay, not a cell that failed. A cell
   * the engine refuses at admission is excluded by the predicate and still
   * runs, since its refusal is the evidence. mock/scope.ts holds exactly these
   * cells to the same limitation when it builds their expected families, so
   * one predicate decides both the row and the family.
   */
  async blockedToolRoundtripReplay(
    cell: MatrixCell,
    binding: SlugBinding | undefined,
  ) {
    // Only a router target has a compiled variant to judge; a provider-native
    // target replays no Group at all.
    if (this.target.protocol !== "router") return undefined;
    const route = this.compiledCellRoute(cell, binding);
    if (
      !toolRoundtripReplayUnservable(cell, route, this.target.gatewayVariant)
    ) {
      return undefined;
    }
    const unready = (route?.deployments ?? [])
      .filter((deployment) =>
        deployment.capabilities.includes("tools.function-roundtrip"),
      )
      .map((deployment) => deployment.deploymentId)
      .join(", ");
    return {
      blocked: true,
      row: await this.recordBlocked(
        cell,
        "gateway_model_discovery_failure",
        "compiled_authority",
        `only replay-unready member(s) admit this cell's tool round trip (${unready}); the members that stand in for them admit no function tools, so no fixture can serve it`,
        true,
      ),
    };
  }

  async execute(cell: MatrixCell) {
    this.register(cell);
    const binding = this.bindings.get(cell.slug);
    const debt = await this.blockedCoverageDebt(cell, binding);
    if (debt !== undefined) return debt;
    const unsupported = await this.blockedTargetSupport(cell, binding);
    if (unsupported !== undefined) return unsupported;
    const compaction = await this.blockedCompaction(cell, binding);
    if (compaction !== undefined) return compaction;
    const toolReplay = await this.blockedToolRoundtripReplay(cell, binding);
    if (toolReplay !== undefined) return toolReplay;
    const client = await this.blockedClient(cell);
    if (client !== undefined) return client;

    const started = Date.now();
    const advertisedContextWindow = this.preflight.contextWindows.get(
      cell.slug,
    );
    const executionContext = endpointExecutionContext(
      this.context,
      cell,
      advertisedContextWindow,
      this.compiledCellRoute(cell, binding)?.deployments.map(
        ({ providerId }) => providerId,
      ),
    );
    const contextEvidence = {
      ...endpointCompactionEvidence(cell, advertisedContextWindow),
      ...bindingEvidence(binding, this.preflight.fidelityHeader),
      ...(this.replayExposure.has(cell.id)
        ? { replay_fallback: this.replayExposure.get(cell.id) }
        : {}),
    };
    const verifyChatSummary =
      cell.id === CHAT_SUMMARY_TOOL_CHOICE_LIMITATION.cellId &&
      contextEvidence.target_runtime === "compiled" &&
      this.environment.AA_ROUTER_INTEGRATION_ORCHESTRATED_REPLAY ===
        "mocked-replay-v1";
    let executionStarted: number | undefined;
    let budget: RequestBudget | undefined;
    let row;
    const route = this.compiledCellRoute(cell, binding);
    const admittedPolicy = (deploymentId: string | undefined) =>
      route && admittedFidelityPolicy(route, deploymentId, cell.fidelity);
    const dispatchCell = async () => {
      let executionCell = cell;
      if (this.target.protocol !== "router") {
        if (typeof this.target.model !== "string") {
          throw new TypeError("provider-native target has no configured model");
        }
        executionCell = { ...cell, slug: this.target.model };
      } else if (binding !== undefined && binding.kind !== "unbound") {
        executionCell = { ...cell, slug: binding.requestModel };
      }
      const result = await this.scheduler.run(
        this.preflight.providerScopes.get(cell.slug) ?? [],
        async () => {
          executionStarted = Date.now();
          const opened = await openRequestBudget(
            executionContext.baseUrl,
            cellRequestBudget(cell.scenario),
            recordSelectionFrom(this.environment)?.cellIds.includes(cell.id)
              ? cell.id
              : undefined,
            cell.providers,
            verifyChatSummary,
          );
          budget = opened;
          return spendRequestBudget(opened, () =>
            executeCell(executionCell, {
              ...executionContext,
              baseUrl: opened.baseUrl,
              signal: anySignal(executionContext.signal, opened.signal),
              ...(route === undefined
                ? {}
                : {
                    fidelityEcho: (deploymentId: string | undefined) =>
                      admittedFidelityPolicy(
                        route,
                        deploymentId,
                        cell.fidelity,
                      ),
                  }),
            }),
          );
        },
        {
          modelHold: this.modelHold(cell, binding, route),
          maxPerProvider: [
            "non-agent-transcript-replay",
            "non-agent-native-continuation",
          ].includes(cell.scenario)
            ? ENDPOINT_CONCURRENCY.maxPerProviderMultiTurn
            : ENDPOINT_CONCURRENCY.maxPerProvider,
        },
      );
      return completedEvidence(result);
    };
    const completedEvidence = (
      result: Awaited<ReturnType<typeof executeCell>>,
    ) => {
      if (verifyChatSummary) {
        // Copilot may try a different summary request that admission refuses.
        // Require exactly one successful summary response, with the reviewed
        // request and answer, in the completed tool round trip.
        const summaries = (budget?.answers() ?? []).filter(
          (answer) =>
            answer.reviewedChatSummary !== undefined &&
            answer.status >= 200 &&
            answer.status < 300,
        );
        if (
          summaries.length !== 1 ||
          summaries[0]?.reviewedChatSummary !== true ||
          !summaries[0].completed ||
          summaries[0].route.provider !==
            CHAT_SUMMARY_TOOL_CHOICE_LIMITATION.provider
        )
          throw new Error(
            "The reviewed Chat summary exchange did not match its fixture limitation",
          );
      }
      const disclosureAssertions = requiresCustomToolDisclosure(
        cell,
        contextEvidence.target_runtime ?? "",
      )
        ? assertCustomToolDisclosure(budget?.answers() ?? [])
        : {};
      const { clientRoutes, routes } = completedRouteEvidence(result, budget);
      return {
        ...integrationEvidenceCoordinates(cell),
        ...contextEvidence,
        assertions: Object.assign(
          {},
          result.assertions,
          disclosureAssertions,
          verifyChatSummary
            ? { reviewed_summary_tool_choice_violation: true }
            : {},
        ),
        boundary: "completed",
        classification: "pass",
        ...clientRequests(budget),
        ...proxyEvidence(budget, admittedPolicy),
        commit_sha: this.preflight.release?.commit_sha ?? "unknown",
        ...cellTiming(started, executionStarted),
        evidence_kind: "endpoint_black_box",
        // Proxy attribution does not make headers visible to a native client.
        evidence_level:
          clientRoutes.length > 0 ? "response_headers" : "semantic_only",
        gateway_attempted: true,
        phase: "endpoint-integration",
        provider_dispatched: true,
        reason: "all endpoint integration assertions completed",
        run_id: this.runId,
        serving_routes: routes,
        ...completedClientMetadata(result),
        timestamp: new Date().toISOString(),
      };
    };
    try {
      row = await dispatchCell();
    } catch (caught) {
      const failureRow = (failure: unknown) => {
        const error =
          budget?.exhausted() === true
            ? budgetExhausted(cell, budget, failure)
            : failure;
        const details = errorDetails(error);
        const dispatched = failureProviderDispatch(
          contextEvidence.target_runtime,
          details,
        );
        const seed = details.clientSeed;
        const classification = failureClassification(
          details,
          dispatched,
          replayedTargetRefusal(
            this.environment,
            contextEvidence.target_runtime,
            dispatched,
            budget,
          ),
        );
        const reason = boundedFailureReason(details.output);
        const routeEvidence = hasRouteEvidence(details.route)
          ? [{ ...details.route, request_count: 1 }]
          : [];
        return {
          ...integrationEvidenceCoordinates(cell),
          ...contextEvidence,
          boundary: failureBoundary(details, dispatched),
          classification,
          ...clientRequests(budget),
          ...proxyEvidence(budget, admittedPolicy),
          commit_sha: this.preflight.release?.commit_sha ?? "unknown",
          ...cellTiming(started, executionStarted),
          evidence_kind: "endpoint_black_box",
          evidence_level:
            routeEvidence.length > 0 ? "response_headers" : "semantic_only",
          error_code: responseErrorCode(details),
          gateway_attempted: details.gatewayAttempted,
          http_status: details.status,
          phase: "endpoint-integration",
          provider_dispatched: dispatched,
          reason,
          run_id: this.runId,
          serving_routes: routeEvidence,
          supportability: integrationSupportability(classification, reason),
          timestamp: new Date().toISOString(),
          ...(seed === undefined ? {} : { client_seed: seed }),
          ...(details.clientCompactions === undefined
            ? {}
            : { client_compactions: details.clientCompactions }),
          ...(claudeCompactionDiagnostics(failure) === undefined
            ? {}
            : {
                client_compaction_diagnostics:
                  claudeCompactionDiagnostics(failure),
              }),
        };
      };
      row = failureRowAfterExitHang({
        caught,
        budget,
        failureRow,
        expected: (candidate) => this.acceptedDisposition(cell, candidate),
      });
      if (
        caught instanceof AgentCliSmokeError &&
        caught.diagnosticTail !== undefined
      ) {
        row = { ...row, client_output_tail: caught.diagnosticTail };
      }
    }

    if (this.environment[FABLE_RECORD_ENV] === "1" && budget !== undefined) {
      await appendEvidence(
        join(this.runDirectory, "proxy-requests.jsonl"),
        {
          cell_id: cell.id,
          limit: budget.limit,
          client_requests: budget.requests(),
          requests: budget.observed(),
        },
        [this.context.apiKey],
      );
    }
    const admitted = await this.admittedFallback(cell, binding, budget);
    if (admitted !== undefined) {
      const { join } = admitted;
      const { replay_fallback: _predicted, ...rest } = row;
      row = {
        ...rest,
        ...(admitted.fallback.length === 0
          ? {}
          : { replay_fallback: admitted.fallback }),
        model_group_admission_join: {
          outcome: join.outcome,
          requests: join.requests,
          ...(join.outcome === "joined"
            ? { unadmitted_members: [...join.unadmitted].sort() }
            : {}),
          ...(join.outcome === "joined" &&
          join.refusedBeforeAdmission !== undefined
            ? { refused_before_admission: join.refusedBeforeAdmission }
            : {}),
          ...(join.outcome === "error" ? { error: join.error } : {}),
        },
      };
    }
    return { blocked: false, row: await this.saveRow(cell, row) };
  }

  /** The ModelGroup candidates whose admissions a cell's join reads. */
  joinedCandidates(cell: MatrixCell, binding: SlugBinding | undefined) {
    if (
      !this.replayExposure.has(cell.id) ||
      this.admissionLogPath === undefined ||
      this.authority === undefined ||
      binding === undefined ||
      binding.kind === "unbound"
    ) {
      return undefined;
    }
    return modelGroupCandidates(
      this.authority,
      binding.requestModel,
      cell.protocol,
    );
  }

  /**
   * The upstream models a cell holds while it runs, when the admission join
   * is on. The join places a 4xx by the double's exchanges for the cell's
   * candidate models, so a joined cell holds them exclusively and no other
   * cell's exchange can fall inside its requests' windows; every other cell
   * holds the models its route reaches, shared.
   */
  modelHold(
    cell: MatrixCell,
    binding: SlugBinding | undefined,
    route: CompiledRoute | undefined,
  ) {
    if (this.admissionLogPath === undefined) return undefined;
    const candidates = this.joinedCandidates(cell, binding);
    // A route may reach one model through several hosts (Google and Vertex
    // for the same Gemini model), and the hold is per model, so each counts once.
    return {
      models: [
        ...new Set([
          ...(route?.deployments.map(
            ({ upstreamModelId }) => upstreamModelId,
          ) ?? []),
          ...(candidates ?? []).flatMap(
            ({ upstreamModelIds }) => upstreamModelIds,
          ),
        ]),
      ],
      exclusive: candidates !== undefined,
    };
  }

  /**
   * A ModelGroup cell's admission join and its predicted replay fallbacks
   * without the models only members no request admitted could reach. The
   * prediction is static, so a member that refused the cell's request shape
   * outright would otherwise mark the cell as replaying a recording it never
   * could reach. A join that found no evidence, or stopped on a served
   * request without a record, keeps the prediction whole.
   */
  async admittedFallback(
    cell: MatrixCell,
    binding: SlugBinding | undefined,
    budget: RequestBudget | undefined,
  ) {
    const fallback = this.replayExposure.get(cell.id) as
      readonly ReplayFallback[] | undefined;
    const candidates = this.joinedCandidates(cell, binding);
    if (
      fallback === undefined ||
      budget === undefined ||
      this.admissionLogPath === undefined ||
      candidates === undefined
    ) {
      return undefined;
    }
    const records = await awaitAdmissions(this.admissionLogPath, budget.sent());
    const exchanges = await readProviderExchanges(
      exchangeLedgerFrom(this.environment),
    );
    const models = new Set(
      candidates.flatMap((candidate) => candidate.upstreamModelIds),
    );
    const join = admissionJoin(
      candidates.map((candidate) => candidate.groupId),
      budget.sent().map((request) => {
        const reached = reachedProvider(request, exchanges, models);
        return reached === undefined
          ? request
          : { ...request, reachedProvider: reached };
      }),
      records,
    );
    return {
      join,
      fallback:
        join.outcome === "joined"
          ? admittedReplayFallback(
              fallback,
              candidates,
              new Set(join.unadmitted),
            )
          : fallback,
    };
  }

  /**
   * What a fault cell's group allows: its members, one member's attempt
   * budget and the group's ceiling, both taken from compiled authority. Undefined when
   * the group has no second member to fall back to.
   */
  faultBudget(
    cell: FaultCell,
    binding: SlugBinding | undefined,
  ): FaultBudget | undefined {
    if (this.target.protocol !== "router") return undefined;
    const capabilities = TARGET_CAPABILITIES[this.target.gatewayVariant];
    if (binding !== undefined) {
      if (binding.kind === "unbound" || this.authority === undefined) {
        return undefined;
      }
      const route = compiledRoute(
        this.authority,
        binding.requestModel,
        cell.protocol,
      );
      if (route === undefined || route.deployments.length < 2) return undefined;
      const memberAttempts =
        route.deployments[0]?.limits?.maxNativeAttempts ?? 1;
      return {
        evidence: capabilities.faultEvidence,
        maxAttempts:
          route.attemptCeiling ?? route.deployments.length * memberAttempts,
        memberAttempts,
        memberModels: new Map(
          route.deployments.map((deployment) => [
            deployment.deploymentId,
            deployment.upstreamModelId,
          ]),
        ),
        members: new Set(
          route.deployments.map((deployment) => deployment.deploymentId),
        ),
      };
    }
    return undefined;
  }

  get continuationControlUrl() {
    const value = this.environment[CONTINUATION_CONTROL_ENV];
    if (value === undefined) return undefined;
    if (
      this.environment.AA_ROUTER_INTEGRATION_ORCHESTRATED_REPLAY !==
        "mocked-replay-v1" ||
      !/^http:\/\/127\.0\.0\.1:\d{1,5}\/[a-f0-9]{64}$/u.test(value)
    ) {
      throw new Error(
        "continuation loss requires the orchestrator's isolated loopback control",
      );
    }
    return value;
  }

  async executeDirectGroupDelay(cell: MatrixCell) {
    this.register(cell);
    const controlUrl = this.continuationControlUrl;
    const exchangeOrigin = exchangeLedgerFrom(this.environment);
    if (
      this.environment[DIRECT_GROUPS_ENV] !== "1" ||
      controlUrl === undefined ||
      exchangeOrigin === undefined
    )
      throw new Error(
        "direct Group delay requires its isolated mocked gateway",
      );
    const route =
      this.authority === undefined
        ? undefined
        : compiledRoute(this.authority, cell.slug, cell.protocol);
    if (route === undefined)
      throw new Error("direct Group has no sealed route");
    const started = Date.now();
    let result: Awaited<ReturnType<typeof executeDirectGroupDelay>> | undefined;
    let failure: unknown;
    try {
      result = await executeDirectGroupDelay({
        cell,
        baseUrl: this.target.baseUrl,
        controlUrl,
        exchangeOrigin,
        requestHeaders: this.context.requestHeaders,
        sealedRoute: route,
        fidelityEcho: (deployment) =>
          admittedFidelityPolicy(route, deployment, cell.fidelity),
      });
    } catch (error) {
      failure = error;
    }
    const classification =
      result === undefined ? "routing_or_affinity_failure" : "pass";
    const reason =
      result === undefined
        ? failure instanceof Error
          ? failure.message
          : String(failure)
        : "recorded native tool turns served at six minutes with a lease and after retention without a lease";
    const row = {
      ...integrationEvidenceCoordinates(cell),
      ...bindingEvidence(
        this.bindings.get(cell.slug),
        this.preflight.fidelityHeader,
      ),
      classification,
      reason,
      supportability: integrationSupportability(classification, reason),
      boundary: result === undefined ? "endpoint_assertion" : "completed",
      commit_sha: this.preflight.release?.commit_sha ?? "unknown",
      elapsed_ms: Date.now() - started,
      evidence_kind: "endpoint_direct_group_retention",
      evidence_level:
        result === undefined ? "semantic_only" : "response_headers",
      gateway_attempted: true,
      http_status: result === undefined ? 0 : 200,
      provider_dispatched: result === undefined ? "unknown" : true,
      ...(result === undefined
        ? {}
        : {
            direct_group_retention: {
              six_minutes: result.sixMinutes,
              expired: result.expired,
            },
          }),
      phase: "endpoint-integration",
      run_id: this.runId,
      serving_routes:
        result?.routes.map((observed) => ({ ...observed, request_count: 1 })) ??
        [],
      timestamp: new Date().toISOString(),
    };
    return { blocked: false, row: await this.saveRow(cell, row) };
  }

  async executeContinuationLoss(cell: ContinuationLossCell) {
    this.register(cell);
    const controlUrl = this.continuationControlUrl;
    const exchangeOrigin = exchangeLedgerFrom(this.environment);
    if (controlUrl === undefined || exchangeOrigin === undefined)
      throw new Error(
        "continuation cell ran outside its isolated mocked scope",
      );
    const started = Date.now();
    const route =
      this.authority === undefined
        ? undefined
        : compiledRoute(this.authority, cell.slug, cell.protocol);
    if (route === undefined)
      throw new Error("continuation cell has no current compiled route");
    let result:
      Awaited<ReturnType<typeof executeContinuationLossCell>> | undefined;
    let failure: unknown;
    try {
      result = await executeContinuationLossCell({
        cell,
        baseUrl: this.target.baseUrl,
        controlUrl,
        exchangeOrigin,
        requestHeaders: this.context.requestHeaders,
        custody: this.continuationCustody,
        deployments: new Set(
          route.deployments.map((entry) => entry.deploymentId),
        ),
        fidelityEcho: (deploymentId) =>
          admittedFidelityPolicy(route, deploymentId, cell.fidelity),
        allowLocalProvider: this.context.allowLocalProvider === true,
        ...(cell.protocol === "chat-completions"
          ? { chatEffort: continuationChatEffort(this.authority!, cell.slug) }
          : {}),
      });
    } catch (error) {
      failure = error;
    }
    const classification =
      result === undefined
        ? "routing_or_affinity_failure"
        : result.refusal
          ? result.refusalClassification
          : "pass";
    const reason =
      result?.reason ??
      (failure instanceof Error ? failure.message : String(failure));
    const row = {
      ...integrationEvidenceCoordinates(cell),
      ...bindingEvidence(
        this.bindings.get(cell.slug),
        this.preflight.fidelityHeader,
      ),
      ...(this.replayExposure.has(cell.id)
        ? { replay_fallback: this.replayExposure.get(cell.id) }
        : {}),
      boundary:
        result === undefined
          ? "endpoint_assertion"
          : result.refusal
            ? "before_provider_dispatch"
            : "completed",
      classification,
      reason,
      supportability: integrationSupportability(classification, reason),
      commit_sha: this.preflight.release?.commit_sha ?? "unknown",
      elapsed_ms: Date.now() - started,
      evidence_kind: "endpoint_continuation_loss",
      evidence_level:
        result === undefined ? "semantic_only" : "response_headers",
      gateway_attempted: true,
      http_status: result?.status ?? 0,
      provider_dispatched:
        result === undefined ? "unknown" : result.providerCalls > 0,
      ...(result === undefined
        ? {}
        : {
            continuation_loss: {
              engine_seed_calls:
                result.prepared.seedCalls + result.changed.seedCalls,
              http_control_requests: 1,
              control_provider_exchanges: result.controlProviderCalls,
              http_followup_requests: 1,
              control_route: result.presentRoute,
              control_seed_deployment: result.prepared.seedDeployment,
              control_seed_owner: result.prepared.seedOwnerKey,
              control_seed_namespace: result.prepared.seedPublicModelGroup,
              control_lookup: result.presentLookup,
              loss_seed_owner: result.changed.seedOwnerKey,
              loss_seed_namespace: result.changed.seedPublicModelGroup,
              followup_lookup: result.lookup,
              mechanism: result.changed.mechanism,
              prior_revision: result.changed.priorRevision,
              current_revision: result.changed.currentRevision,
              original_namespace_hits: result.changed.originalLeaseHits,
              followup_lookup_hits: result.lookup.hits,
              followup_provider_exchanges: result.providerCalls,
              instance_before: result.changed.instanceBefore,
              instance_after: result.changed.instanceAfter,
              http_boundary:
                cell.loss === "config-change"
                  ? this.continuationHttpBoundary
                  : "authenticated-entrypoint",
            },
          }),
      phase: "endpoint-integration",
      run_id: this.runId,
      serving_routes:
        result === undefined || !hasRouteEvidence(result.route)
          ? []
          : [{ ...result.route, request_count: 1 }],
      timestamp: new Date().toISOString(),
    };
    return { blocked: false, row: await this.saveRow(cell, row) };
  }

  async executeFault(cell: FaultCell) {
    this.register(cell);
    if (cell.static_limitation !== undefined) {
      return { blocked: true, row: await this.recordStatic(cell) };
    }
    const binding = this.bindings.get(cell.slug);
    const support = targetCellSupport(
      this.target,
      cell,
      this.preflight.availableSlugs,
      { binding, availableAddresses: this.preflight.availableAddresses },
    );
    if (!support.supported && "reason" in support) {
      return {
        blocked: true,
        row: await this.recordBlocked(
          cell,
          support.classification,
          "target_capability",
          support.reason,
          support.expected,
        ),
      };
    }
    const budget = this.faultBudget(cell, binding);
    if (budget === undefined) {
      return {
        blocked: true,
        row: await this.recordBlocked(
          cell,
          "gateway_model_discovery_failure",
          "target_capability",
          `${cell.slug} has no second member on this target to fall back to`,
          true,
        ),
      };
    }
    if (this.faultLedgerOrigin === undefined) {
      throw new Error("a fault cell ran outside the mocked fault scope");
    }
    const started = Date.now();
    const requestModel =
      binding !== undefined && binding.kind !== "unbound"
        ? binding.requestModel
        : cell.slug;
    const ledgerOrigin = this.faultLedgerOrigin;
    const { ledger, route, status, verdict } = await executeFaultCell({
      baseUrl: this.target.baseUrl,
      budget,
      cell,
      ledgerOrigin,
      requestHeaders: this.context.requestHeaders,
      requestModel,
    });
    const routes = hasRouteEvidence(route)
      ? [{ ...route, request_count: ledger?.entries.length ?? 0 }]
      : [];
    const row = {
      ...integrationEvidenceCoordinates(cell),
      ...bindingEvidence(binding, this.preflight.fidelityHeader),
      ...(this.replayExposure.has(cell.id)
        ? { replay_fallback: this.replayExposure.get(cell.id) }
        : {}),
      boundary: verdict.pass ? "completed" : "after_provider_dispatch",
      classification: verdict.pass ? "pass" : "routing_or_affinity_failure",
      commit_sha: this.preflight.release?.commit_sha ?? "unknown",
      elapsed_ms: Date.now() - started,
      evidence_kind: "endpoint_fault_injection",
      // An error answer carries no route header; the double's ledger then
      // shows which member was attempted, and how often.
      evidence_level:
        verdict.evidence ??
        (routes.length > 0
          ? "response_headers"
          : (ledger?.entries.length ?? 0) > 0
            ? "replay_ledger"
            : "semantic_only"),
      fault_budget: {
        evidence: budget.evidence,
        max_attempts: budget.maxAttempts,
        member_attempts: budget.memberAttempts,
        member_models: Object.fromEntries(
          [...budget.memberModels].sort(([left], [right]) =>
            left.localeCompare(right),
          ),
        ),
        members: [...budget.members].sort(),
      },
      fault_ledger: ledger?.entries ?? [],
      gateway_attempted: true,
      http_status: status,
      phase: "endpoint-integration",
      provider_dispatched: (ledger?.entries.length ?? 0) > 0,
      reason: verdict.reason,
      run_id: this.runId,
      serving_routes: routes,
      ...(verdict.pass
        ? {}
        : {
            supportability: integrationSupportability(
              "routing_or_affinity_failure",
              verdict.reason,
            ),
          }),
      timestamp: new Date().toISOString(),
    };
    return { blocked: false, row: await this.saveRow(cell, row) };
  }

  async finalize() {
    if (this.finalized) return;
    this.finalized = true;
    let cleanupError;
    try {
      await writeRunArtifacts(this);
    } finally {
      try {
        await rm(this.temporaryRoot, EPHEMERAL_REMOVE_OPTIONS);
      } catch (error) {
        cleanupError = error;
      }
    }
    if (cleanupError) throw cleanupError;
  }
}

/**
 *
 */
function validateContinuationSemantics(custody: unknown, boundary: unknown) {
  assert.ok(
    custody === "embedded" || custody === "durable",
    "explicit continuation custody is required (embedded or durable); Worker runs must use the app endpoint entry",
  );
  assert.ok(
    boundary === "authenticated-entrypoint" ||
      boundary === "authenticated-composed-authority",
    "explicit continuation HTTP boundary is required",
  );
}

async function prepareEndpointIntegrationRun({
  environment = process.env,
  target: suppliedTarget = undefined,
  preflightAssertions = undefined,
  fidelityRules = undefined,
  parityExceptions = undefined,
  continuationCustody,
  continuationHttpBoundary,
  cataloguePath = undefined,
  slugs,
}: {
  environment?: NodeJS.ProcessEnv;
  cataloguePath?: string;
  slugs?: readonly string[];
  target?: Readonly<IntegrationTarget>;
  preflightAssertions?: readonly RouterPreflightAssertion[];
  fidelityRules?: readonly Readonly<FidelityRule>[];
  parityExceptions?: readonly ParityException[];
  continuationCustody: ContinuationCustody;
  continuationHttpBoundary:
    "authenticated-composed-authority" | "authenticated-entrypoint";
}) {
  validateContinuationSemantics(continuationCustody, continuationHttpBoundary);
  noMockEnvironment(environment);
  slugs ??= recordSelectionFrom(environment)?.slugs;
  const target =
    suppliedTarget ?? (await resolveIntegrationTarget(environment));
  const apiKey = await resolveApiKey(environment, target);
  const runId = integrationRunId(environment);
  const { artifactRoot, runtimeRoot } = endpointRunRoots(environment);
  const runDirectory = join(artifactRoot, runId);
  await mkdir(runDirectory, { mode: 0o700, recursive: true });
  await mkdir(runtimeRoot, { mode: 0o700, recursive: true });
  const temporaryRoot = await mkdtemp(join(runtimeRoot, "run-"));
  try {
    const {
      authority,
      bindings: slugBindings,
      source,
    } = target.protocol === "router"
      ? await targetSlugBindings(
          target.gatewayVariant,
          [
            ...(slugs ?? (await catalogueSlugs())),
            ...(environment.ENDPOINT_RECORDER_CAPTURE_PLAN === undefined
              ? []
              : [
                  JSON.parse(environment.ENDPOINT_RECORDER_CAPTURE_PLAN)
                    .slug as string,
                ]),
            ...(environment[CONTINUATION_CONTROL_ENV] === undefined
              ? []
              : CONTINUATION_LOSS_STATE_MODELS),
            ...(environment[DIRECT_GROUPS_ENV] === "1"
              ? DIRECT_GROUP_MODELS
              : []),
            ...(environment[FABLE_RECORD_ENV] === "1"
              ? [FABLE_RECORD_MODEL]
              : []),
            ...(environment[DIRECT_RECORD_ENV] === "1"
              ? DIRECT_RECORD_MODELS
              : []),
            ...(environment[PROVIDER_PIN_ENV] === "1"
              ? PROVIDER_PIN_MODELS
              : []),
          ],
          environment,
          cataloguePath,
        )
      : { authority: undefined, bindings: new Map(), source: undefined };
    const bindings =
      environment[INDEX_GROUPS_RECORD_ENV] === "1"
        ? withIndexGroupsRecordBindings(
            slugBindings,
            authority,
            memberBindingsFrom(environment),
          )
        : withMemberBindings(
            slugBindings,
            authority,
            memberBindingsFrom(environment),
          );
    const replayExposure = await replayExposureFrom(environment);
    const admissionLogPath = admissionLogFrom(environment);
    const credentialHosts = environment[CREDENTIAL_HOSTS_ENV]?.split(",");
    const preflight = await runPreflight({
      target,
      apiKey,
      bindings,
      authority,
      preflightAssertions,
      slugs,
      ...(credentialHosts === undefined ? {} : { credentialHosts }),
    });
    const harnessCommit = await gitSha();
    const context = {
      ...(environment[FABLE_RECORD_ENV] === "1"
        ? {
            captureClaudeOutput: async (
              cell: MatrixCell,
              output: CapturedProcessOutput,
            ) => {
              await appendEvidence(
                join(runDirectory, "claude-output.jsonl"),
                {
                  cell_id: cell.id,
                  timestamp: new Date().toISOString(),
                  ...output,
                },
                [apiKey],
              );
            },
          }
        : {}),
      allowLocalProvider: verifiedLocalRouterTarget(target, preflight.release),
      mockReplayDiagnostics:
        environment.AA_ROUTER_INTEGRATION_ORCHESTRATED_REPLAY ===
          "mocked-replay-v1" &&
        verifiedLocalRouterTarget(target, preflight.release),
      toolCustodyWitnessOrigin: exchangeLedgerFrom(environment),
      baseUrl: target.baseUrl,
      apiKey,
      ...clientBinaries(environment),
      contextWindow: 64_000,
      requestHeaders: endpointRequestHeaders(target, apiKey),
      routerTarget: target.protocol === "router",
      stirrupPython: managedStirrupPlan(environment).python,
      temporaryRoot,
      requireRouteEvidence: target.protocol === "router",
      reasoningEffort: target.reasoningEffort,
    };
    const run = new EndpointIntegrationRun({
      apiKey,
      bindings,
      replayExposure,
      ...(admissionLogPath === undefined ? {} : { admissionLogPath }),
      authority,
      faultLedgerOrigin: faultLedgerFrom(environment),
      ...(source === undefined ? {} : { slugSource: source }),
      context,
      environment,
      harnessCommit,
      preflight,
      runDirectory,
      runId,
      target,
      temporaryRoot,
      fidelityRules,
      parityExceptions,
      continuationCustody,
      continuationHttpBoundary,
    });
    run.startedAt = new Date().toISOString();
    if (
      target.protocol === "router" &&
      (target.gatewayVariant === "gateway-compiled" ||
        target.gatewayVariant === "gateway")
    ) {
      run.targetBuild = { gateway_dist_sha256: await gatewayDistIdentity() };
    }
    await writeJson(
      join(runDirectory, "preflight.json"),
      {
        checks: preflight.checks,
        errors: preflight.errors,
        raw: preflight.raw,
      },
      run.secrets,
    );
    await writeJson(
      join(runDirectory, "target-release.json"),
      {
        target_release: preflight.release,
        harness_commit_sha: harnessCommit,
      },
      run.secrets,
    );
    return run;
  } catch (error) {
    await rm(temporaryRoot, EPHEMERAL_REMOVE_OPTIONS);
    throw error;
  }
}

/**
 * How long a cell waited for a scheduler slot, apart from how long it ran:
 * a cell queued behind a slow one is not itself slow.
 */
function cellTiming(
  started: number,
  executionStarted: number | undefined,
  ended = Date.now(),
) {
  const began = executionStarted ?? started;
  return { elapsed_ms: ended - began, queued_ms: began - started };
}

function clientRequests(budget: RequestBudget | undefined) {
  return budget === undefined ? {} : { client_requests: budget.requests() };
}

/**
 * What the cell's request-budget proxy saw of the target's answers: the last
 * error it sent and its public code, whether any answer named a serving
 * deployment, and each answer with the policy its deployment admits. Kept apart from `http_status` and `error_code`, which record
 * what the client itself reported.
 */
function proxyEvidence(
  budget: RequestBudget | undefined,
  admitted: (deploymentId: string | undefined) => string | undefined,
) {
  if (budget === undefined) return {};
  const error = budget.lastError();
  return {
    serving_deployment_answered: budget.deploymentAnswered(),
    proxy_model_requests: budget
      .observed()
      .filter((request) => request.path.startsWith("/v1/")).length,
    // Each answer carries the policy its serving deployment's Group admits
    // for the cell's request, so an echo is judged against that, not the
    // policy the cell asked for.
    proxy_answers: (budget.answers?.() ?? []).map((answer) => {
      const policy = admitted(answer.route.deployment);
      return policy === undefined
        ? answer
        : { ...answer, admitted_fidelity_policy: policy };
    }),
    ...(error === undefined
      ? {}
      : {
          proxy_error_status: error.status,
          ...(error.code === undefined ? {} : { proxy_error_code: error.code }),
        }),
  };
}

/**
 * The cell's failure once its client went over the request budget. The
 * budget names the failure; whatever the client reported as it was stopped
 * is a consequence of being stopped.
 */
function budgetExhausted(
  cell: MatrixCell,
  budget: RequestBudget,
  cause: unknown,
) {
  const {
    body: _body,
    clientOutput: _clientOutput,
    response: _response,
    status: _status,
    ...details
  } = cause instanceof MatrixError ? cause.details : {};
  const message = `request budget exhausted: ${cell.client} sent ${String(budget.requests())} requests to the target; ${cell.scenario} allows ${String(budget.limit)} per cell`;
  return new MatrixError(message, {
    ...details,
    classification: "client_execution_failure",
    clientOutput: message,
    gatewayAttempted: true,
  });
}

/**
 * The gateway's own refusal of a cell whose client printed its terminal
 * failure event and then did not exit: every request the cell's proxy saw was
 * answered, the last answer was a 422 with a public code and a body, and no
 * answer named a deployment. It labels the hang; it never passes the cell.
 */
function clientExitHangRefusal(
  caught: unknown,
  budget: RequestBudget | undefined,
) {
  if (
    !(caught instanceof AgentCliSmokeError) ||
    !caught.exitHang ||
    budget === undefined ||
    budget.deploymentAnswered()
  ) {
    return undefined;
  }
  const observed = budget.observed();
  const last = observed.at(-1);
  if (
    last === undefined ||
    last.status !== 422 ||
    observed.some((request) => request.status === undefined)
  ) {
    return undefined;
  }
  const error = budget.lastError();
  return error?.status === 422 &&
    error.code !== undefined &&
    error.responseRefusal !== true &&
    error.body !== undefined
    ? { ...error, body: error.body }
    : undefined;
}

/**
 * A failed cell's row. A client that printed its terminal failure event and
 * was stopped for not exiting keeps its failing row. It is marked as a client
 * exit hang only when the gateway's own recorded refusal is what the cell
 * expects; the client's text is never read.
 */
function failureRowAfterExitHang<Row extends object>({
  caught,
  budget,
  failureRow,
  expected,
}: {
  caught: unknown;
  budget: RequestBudget | undefined;
  failureRow: (failure: unknown) => Row;
  expected: (row: Row) => boolean;
}): Row | (Row & { client_exit: string }) {
  const row = failureRow(caught);
  const refusal = clientExitHangRefusal(caught, budget);
  if (refusal === undefined) return row;
  return expected(failureRow(gatewayRefusalFailure(refusal)))
    ? { ...row, client_exit: CLIENT_EXIT_HANG }
    : row;
}

/** That refusal as the cell's failure: the gateway's response, no client text. */
function gatewayRefusalFailure(refusal: { status: number; body: string }) {
  return new MatrixError(refusal.body, {
    clientOutput: refusal.body,
    gatewayAttempted: true,
    response: {
      headers: {},
      responseText: refusal.body,
      status: refusal.status,
    },
  });
}

/**
 * A compiled target's own 422 that the cell's proxy recorded on a mocked
 * replay, with its public code and no answer naming a deployment. The replay
 * double answers only with recordings and planned faults, never a 422, so
 * there the refusal is the gateway's own. It came before any provider was
 * reached unless its body is the gateway's refusal of a provider answer, which
 * is declined here. A live provider can refuse after dispatch the same way,
 * so live rows keep their client's evidence.
 */
function replayedTargetRefusal(
  environment: NodeJS.ProcessEnv,
  runtime: string | undefined,
  dispatched: boolean | "unknown",
  budget: RequestBudget | undefined,
) {
  if (
    environment.AA_ROUTER_INTEGRATION_ORCHESTRATED_REPLAY !==
      "mocked-replay-v1" ||
    runtime !== "compiled" ||
    dispatched !== "unknown" ||
    budget === undefined ||
    budget.deploymentAnswered()
  ) {
    return undefined;
  }
  const error = budget.lastError();
  return error?.status === 422 &&
    error.code !== undefined &&
    error.responseRefusal !== true
    ? error
    : undefined;
}

/**
 * A failed attempt's classification. A client that failed its own
 * prerequisite is named as such before the output is read for the lane's.
 * A refusal the target is known to have made itself is judged by its own
 * status, as a refusal before dispatch.
 */
function failureClassification(
  details: ReturnType<typeof errorDetails>,
  dispatched: boolean | "unknown",
  targetRefusal?: TargetError,
) {
  // A failure the harness detected itself names its own classification.
  if (details.classification !== undefined) return details.classification;
  if (clientPrerequisiteFailed(details.clientSeed, details.output)) {
    return "client_prerequisite_failure";
  }
  if (targetRefusal !== undefined) {
    return classifyFailure({
      body: details.body,
      clientOutput: details.output,
      gatewayAttempted: true,
      providerDispatched: false,
      status: targetRefusal.status,
    });
  }
  return classifyFailure({
    body: details.body,
    clientOutput: details.output,
    gatewayAttempted: details.gatewayAttempted,
    providerDispatched:
      dispatched === "unknown" ? details.providerDispatched : dispatched,
    status: details.status,
  });
}

export {
  EndpointIntegrationRun,
  REQUIRED_CLIENTS,
  budgetExhausted,
  cellTiming,
  endpointCompactionEvidence,
  endpointExecutionContext,
  failureClassification,
  prepareEndpointIntegrationRun,
  replayedTargetRefusal,
  clientExitHangRefusal,
  failureRowAfterExitHang,
  gatewayRefusalFailure,
};
