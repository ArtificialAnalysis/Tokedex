import { readFile, open } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Scope } from "./types.ts";
import {
  recordScopePreview,
  validateRecordSlugs,
  type RecordScopeCatalogue,
} from "./record-selection.ts";
import type { PriceCard } from "@tokedex/provider-configuration/pricing";
import {
  assertRecordScopeDryRun,
  boundedExtraHold,
  validateRecordScopeApproval,
  recordScopeGate,
} from "./record-scope-approval.ts";
import { withCaptureLedgerLock } from "./capture-ledger-lock.ts";
import {
  spendGuardFromEnvironment,
  SPEND_LEDGER_ENV,
  SPEND_STOP_ENV,
} from "./spend-guard.ts";
import { requiredRecordCredentials } from "./scope.ts";
import { runMockSession } from "./run-shared.ts";
import { startMockProxy } from "./server.ts";
import { startCompiledGatewayTarget } from "../targets/gateway-compiled.ts";
import { cellRequestBudget } from "../config/request-budgets.ts";
import { INDEX_GROUPS_RECORD_SCOPE } from "../matrix/index-groups-record-cells.ts";

/** One cumulative provider-call envelope, including retries and precursor requests. */
export function recordScopeSpend(
  scope: Scope,
  environment: NodeJS.ProcessEnv = process.env,
  prices?: ReadonlyMap<string, PriceCard>,
) {
  const maxForwardCalls = scope.cells.reduce(
    (sum, cell) => sum + cellRequestBudget(cell.scenario, scope.requestBudgets),
    0,
  );
  return spendGuardFromEnvironment(
    environment,
    {
      maxForwardCalls,
      maxOutputTokens: scope.recordBounds?.maxOutputTokens,
      maxRequestBytes: scope.recordBounds?.maxRequestBytes,
      ...(scope.recordBounds === undefined
        ? {}
        : { extraHold: boundedExtraHold(scope) }),
    },
    prices,
  );
}

export async function claimRecordScopeApproval(
  ledgerPath: string,
  checksum: string,
) {
  const file = await open(
    `${ledgerPath}.record-scope-approval.json`,
    "wx",
    0o600,
  );
  try {
    await file.writeFile(
      JSON.stringify({ approvalSha256: checksum, claimed: true }) + "\n",
    );
  } finally {
    await file.close();
  }
}

/** Own the approval, lock and spend envelope before any recorder or client can run. */
export async function withApprovedRecordScope<T>(
  scope: Scope,
  slugs: readonly string[],
  approvalFile: string,
  checksum: string,
  run: (approved: {
    gate: ReturnType<typeof recordScopeGate>;
    spend: ReturnType<typeof recordScopeSpend>;
    plan: Awaited<ReturnType<typeof recordScopePreview>>;
    approval: ReturnType<typeof validateRecordScopeApproval>;
  }) => Promise<T>,
  environment: NodeJS.ProcessEnv = process.env,
  { cataloguePath, prices, previewNative }: RecordScopeCatalogue = {},
) {
  if (!scope.authority)
    throw new Error("record scope requires compiled public Group authority");
  validateRecordSlugs(slugs, scope.authority, scope);
  const raw = await readFile(approvalFile, "utf8");
  const ledgerPath = environment[SPEND_LEDGER_ENV];
  if (!ledgerPath)
    throw new Error(
      "approved record scope requires its own explicit spend ledger",
    );
  const plan = await recordScopePreview(scope, {
    cataloguePath,
    prices,
    previewNative,
  });
  const approval = validateRecordScopeApproval(
    raw,
    checksum,
    {
      sourceDigest: plan.sourceDigest,
      plan,
      ledgerPath,
      slugs,
      scope,
    },
    undefined,
    { cataloguePath, prices },
  );
  if (Number(environment[SPEND_STOP_ENV]) !== approval.stopUsd)
    throw new Error("record scope stop differs from its own reviewed budget");
  assertRecordScopeDryRun(scope, plan, prices);
  const initialHolds: Record<string, number> = {};
  // Validation already held a bounded scope's worst case to its stops, at
  // the same sealed prices; it replaces the first bodies' holds.
  if (!scope.recordBounds)
    for (const cell of plan.cells) {
      const known = cell.knownNativeRequests[0];
      const provider = cell.deployments[0]?.provider;
      // The named agent clients construct provider-dependent bodies. Their actual
      // bytes are reserved by the same guard before each forward, never estimated here.
      if (
        !known &&
        scope.name === INDEX_GROUPS_RECORD_SCOPE &&
        scope.cells.find((entry) => entry.id === cell.cellId)?.client !==
          "curl" &&
        provider
      )
        continue;
      if (!known || !provider)
        throw new Error("record scope first native request is unresolved");
      initialHolds[provider] =
        (initialHolds[provider] ?? 0) + known.reservation.holdUsd;
    }
  if (
    Object.values(initialHolds).reduce((sum, usd) => sum + usd, 0) >
      approval.stopUsd ||
    Object.entries(initialHolds).some(
      ([provider, usd]) =>
        usd + approval.providerPriorUsd[provider] >
        approval.providerStopsUsd[provider],
    )
  )
    throw new Error(
      "record scope known first reservations exceed its independent reviewed budget",
    );
  return withCaptureLedgerLock(ledgerPath, async () => {
    const spend = recordScopeSpend(scope, environment, prices);
    if (spend.ledger().calls.length || spend.ledger().tripped)
      throw new Error(
        "approved record scope requires its own unused ledger, not transferred spend or replenishment",
      );
    await claimRecordScopeApproval(resolve(ledgerPath), checksum);
    return run({
      gate: recordScopeGate(
        scope,
        approval,
        spend,
        plan,
        prices,
        undefined,
        cataloguePath,
      ),
      spend,
      plan,
      approval,
    });
  });
}

/** Separate from six-call floor approval; one entire reviewed scope, no reruns. */
export async function runApprovedRecordScope(
  scope: Scope,
  slugs: readonly string[],
  approvalFile: string,
  checksum: string,
) {
  return withApprovedRecordScope(
    scope,
    slugs,
    approvalFile,
    checksum,
    async ({ gate }) => {
      const required = await requiredRecordCredentials(scope);
      const credentials: Record<string, string> = {};
      for (const name of required) {
        const value = process.env[name];
        if (!value) throw new Error(`record scope requires ${name}`);
        credentials[name] = value;
      }
      const recordingPath = join(
        ".runs",
        "record-scope",
        new Date().toISOString().replaceAll(/[:.]/gu, "-"),
        "recordings.jsonl",
      );
      let proxy: Awaited<ReturnType<typeof startMockProxy>> | undefined;
      try {
        return await runMockSession({
          kind: "record",
          scope,
          proxyLabel: "approved record proxy",
          recordSelection: { slugs, cellIds: scope.cellIds },
          automaticRestart: false,
          exitProcess: false,
          startSessionTarget: (_kind, options) =>
            startCompiledGatewayTarget({
              ...options,
              environment: {},
              captureObserver: gate.captureObserver,
              captureRequest: gate.captureRequest,
            }),
          startProxy: async () => {
            proxy = await startMockProxy({
              mode: "record",
              recordingPath,
              credentials,
              beforeForward: gate.beforeForward,
              spend: gate.spend,
            });
            return proxy;
          },
          onGreen: () => {
            console.log(
              `reviewed recordings kept at ${recordingPath}; no fixtures generated`,
            );
          },
          failureNote: `; approval consumed, no automatic retry; recordings at ${recordingPath}`,
        });
      } finally {
        await proxy?.drain();
      }
    },
  );
}
