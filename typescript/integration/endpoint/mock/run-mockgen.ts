import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { CAPTURE_PLAN_ENV } from "./capture-parameters.ts";
import { generateFixtures } from "./generate-fixtures.ts";
import { loadRecordingCover } from "./propose-recording-cover.ts";
import { readCatalogue } from "../config/catalogue.ts";
import { runMockSession } from "./run-shared.ts";
import {
  CELLS_SCOPE,
  parseMockArguments,
  readCellList,
  recordCompanions,
  recordOutputs,
  requiredFixtureKeys,
  requiredRecordCredentials,
  resolveScope,
} from "./scope.ts";
import { spendGuardFromEnvironment } from "./spend-guard.ts";
import { startMockProxy } from "./server.ts";
import { replayProviderBindings } from "./replay-bindings.ts";
import {
  assertSlotValuesAbsent,
  generateScannedFixtures,
} from "./slot-leftovers.ts";
import { FIXTURES_ROOT } from "./fixtures.ts";
import {
  recordScopePreview,
  resolveRecordSelection,
  validateRecordSlugs,
} from "./record-selection.ts";
import { cellRoute } from "./scope.ts";
import {
  assertRecordScopeDryRun,
  recordPlanDigest,
} from "./record-scope-approval.ts";
import { INDEX_GROUPS_RECORD_SCOPE } from "../matrix/index-groups-record-cells.ts";

const args = process.argv.slice(2);
delete process.env[CAPTURE_PLAN_ENV];
if (args.includes("--capture-cover")) {
  await (await import("./run-capture.ts")).runCapture(args);
  process.exit(0);
}
const dryRun = args.includes("--dry-run");
if (dryRun) args.splice(args.indexOf("--dry-run"), 1);
const captureOnly = args.includes("--capture-only");
if (captureOnly) args.splice(args.indexOf("--capture-only"), 1);
function takeOption(name: string) {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args.splice(index, 2)[1];
  if (!value || value.startsWith("--") || args.includes(name))
    throw new Error(`${name} requires exactly one value`);
  return value;
}
const recordHostsOption = takeOption("--record-hosts");
const recordHosts = recordHostsOption?.split(",");
async function takePrivateDirectoryOption(option: string) {
  const path = takeOption(option);
  if (path === undefined) return undefined;
  if (!captureOnly || !isAbsolute(path)) {
    throw new Error(
      `${option} requires an absolute directory and --capture-only`,
    );
  }
  const directory = await lstat(path);
  if (
    !directory.isDirectory() ||
    (directory.mode & 0o077) !== 0 ||
    (await realpath(path)) !== path
  ) {
    throw new Error(`${option} must be a private, canonical directory`);
  }
  return path;
}
const captureRoot = await takePrivateDirectoryOption("--capture-root");
const artifactRoot = await takePrivateDirectoryOption("--artifact-root");
const scopeApprovalFile = takeOption("--scope-approval");
const scopeApprovalSha256 = takeOption("--scope-approval-sha256");
function positiveBound(name: string) {
  const value = takeOption(name);
  if (value === undefined) return undefined;
  if (!/^[1-9][0-9]*$/u.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error(`${name} requires a positive safe integer`);
  return Number(value);
}
const maxForwardCalls = positiveBound("--max-forward-calls");
const maxRequestBytes = positiveBound("--max-request-bytes");
const maxOutputTokens = positiveBound("--max-output-tokens");
// Per native request, e.g. web_search=2; each bounded and priced at approval.
const hostedCallsOption = takeOption("--max-hosted-calls");
const hostedCalls =
  hostedCallsOption === undefined
    ? undefined
    : Object.fromEntries(
        hostedCallsOption.split(",").map((entry) => {
          const [tool, calls] = entry.split("=");
          if (!tool || !calls || !/^[1-9][0-9]*$/u.test(calls))
            throw new Error("--max-hosted-calls takes <tool>=<n>[,...]");
          return [tool, Number(calls)];
        }),
      );
if (hostedCalls !== undefined && maxOutputTokens === undefined)
  throw new Error("--max-hosted-calls needs --max-output-tokens");
const slugsIndex = args.indexOf("--slugs");
const slugsFile = slugsIndex < 0 ? undefined : args.splice(slugsIndex, 2)[1];
if (slugsIndex >= 0 && (!slugsFile || slugsFile.startsWith("--")))
  throw new Error("--slugs requires a one-public-model-id-per-line file");
const { scopeName, targetKind, cellsFile } = parseMockArguments(args, {
  targetKinds: ["gateway", "gateway-compiled"],
  allowCells: true,
  usage:
    "usage: node --import tsx mock/run-mockgen.ts [--scope <name> | --cells <file>] [--slugs <file>] [--record-hosts <host,...>] [--dry-run] [--capture-only [--capture-root <directory>] [--artifact-root <directory>]] [--max-forward-calls <n>] [--max-request-bytes <n>] [--max-output-tokens <n>] [--max-hosted-calls <tool>=<n>,...] [--target <kind>] | --capture-cover <file> [--dry-run] [--target gateway-compiled]",
});
if (
  recordHosts !== undefined &&
  (targetKind !== "gateway-compiled" || slugsFile !== undefined)
)
  throw new Error(
    "--record-hosts needs --target gateway-compiled and no --slugs approval",
  );
if (scopeName === "fault" || scopeName === "continuation-loss") {
  console.error(
    "the fault and continuation-loss scopes require isolated replay fixtures; they never record",
  );
  process.exit(2);
}
const cellIds =
  cellsFile === undefined ? undefined : await readCellList(cellsFile);
const requestedSlugs =
  slugsFile === undefined ? undefined : await readCellList(slugsFile);
const cellSlugs = cellIds?.map((id) => {
  const parts = id.split("::");
  if (parts.length !== 5 || !parts[3])
    throw new Error(`invalid explicit matrix cell: ${id}`);
  return parts[3];
});
const slugs = requestedSlugs;
const namedIndexScope = scopeName === INDEX_GROUPS_RECORD_SCOPE;
if (namedIndexScope && !dryRun && (!scopeApprovalFile || !scopeApprovalSha256))
  throw new Error(
    "index recording requires its own reviewed record scope approval",
  );
if (
  namedIndexScope &&
  (captureOnly ||
    maxForwardCalls !== undefined ||
    maxRequestBytes !== undefined ||
    maxOutputTokens !== undefined ||
    recordHosts !== undefined)
)
  throw new Error(
    "named index recording uses only its approved envelope, budgets and hosts",
  );
if (
  (scopeApprovalFile || scopeApprovalSha256) &&
  (!scopeApprovalFile ||
    !scopeApprovalSha256 ||
    (namedIndexScope
      ? slugs !== undefined || cellIds !== undefined
      : !slugs || !cellIds))
)
  throw new Error(
    "record scope approval requires both approval options and either the exact named index scope or explicit --slugs and --cells",
  );
if (slugs) {
  if (
    captureOnly ||
    maxForwardCalls !== undefined ||
    (maxRequestBytes === undefined) !== (maxOutputTokens === undefined)
  )
    throw new Error(
      "approved overlays take no capture or forward-call options; their bounds are --max-request-bytes with --max-output-tokens",
    );
  if (targetKind !== "gateway-compiled")
    throw new Error(
      "explicit public Group lists require --target gateway-compiled",
    );
  validateRecordSlugs(slugs, readCatalogue().compiled);
  if (cellSlugs?.some((slug) => !slugs.includes(slug)))
    throw new Error("cell list contains a public Group outside --slugs");
}
const options = {
  targetKind,
  record: true,
  // A dry run reads no credential, but keeps the client effort: which
  // members a cell can reach depends on it.
  ...(dryRun
    ? {
        environment: process.env.AA_ROUTER_INTEGRATION_REASONING_EFFORT
          ? {
              AA_ROUTER_INTEGRATION_REASONING_EFFORT:
                process.env.AA_ROUTER_INTEGRATION_REASONING_EFFORT,
            }
          : {},
      }
    : {}),
  ...(slugs ? { slugs } : {}),
};
if (!slugs && maxOutputTokens !== undefined)
  throw new Error("--max-output-tokens bounds only an approved overlay");
const resolved = slugs
  ? await resolveRecordSelection(
      cellsFile === undefined ? scopeName : CELLS_SCOPE,
      { ...options, cellIds },
      slugs,
    )
  : cellsFile === undefined
    ? await resolveScope(scopeName, options)
    : await resolveScope(CELLS_SCOPE, {
        ...options,
        cellIds,
      });
const scope =
  slugs && maxRequestBytes !== undefined && maxOutputTokens !== undefined
    ? {
        ...resolved,
        recordBounds: {
          maxOutputTokens,
          maxRequestBytes,
          ...(hostedCalls === undefined ? {} : { hostedCalls }),
        },
      }
    : resolved;
if (slugs) {
  for (const slug of slugs)
    if (!scope.cells.some((cell) => cell.slug === slug))
      throw new Error(
        `explicit public Group selected no runnable cells: ${slug}`,
      );
  for (const cell of scope.cells) {
    const route = cellRoute(scope, cell);
    const group = scope.authority?.deploymentGroups.find(
      (group) => group.groupId === route?.groupId,
    );
    if (
      !slugs.includes(cell.slug) ||
      !group ||
      group.publicModelId !== cell.slug
    )
      throw new Error(
        `explicit cell silently redirected or has no exact public Group: ${cell.id}`,
      );
  }
}
// A host-record scope records its own host unless the flag names it.
const effectiveRecordHosts = recordHosts ?? scope.recordHosts;
if (dryRun) {
  const plan = await recordScopePreview(scope);
  // A bounded overlay shows the dry run's verdict before anyone signs.
  let boundedDryRun: string | undefined;
  if (scope.recordBounds)
    try {
      assertRecordScopeDryRun(scope, plan);
      boundedDryRun = "admitted";
    } catch (error) {
      boundedDryRun = `refused: ${(error as Error).message}`;
    }
  const hostCredentials =
    effectiveRecordHosts === undefined
      ? {}
      : {
          recordHosts: effectiveRecordHosts,
          recordCredentials: await requiredRecordCredentials(
            scope,
            effectiveRecordHosts,
          ),
        };
  console.log(
    JSON.stringify(
      {
        ...plan,
        planSha256: recordPlanDigest(plan),
        ...(boundedDryRun === undefined ? {} : { boundedDryRun }),
        ...hostCredentials,
      },
      null,
      2,
    ),
  );
  process.exit(0);
}
if (namedIndexScope) {
  const code = await (
    await import("./run-record-scope.ts")
  ).runApprovedRecordScope(
    scope,
    [...new Set(scope.cells.map((cell) => cell.slug))],
    scopeApprovalFile!,
    scopeApprovalSha256!,
  );
  process.exit(code);
}
if (slugs) {
  if (!scopeApprovalFile || !scopeApprovalSha256 || !cellIds)
    throw new Error(
      "explicit public Group overlays require separate record scope approval; six-call floor approval cannot authorize record scopes",
    );
  const code = await (
    await import("./run-record-scope.ts")
  ).runApprovedRecordScope(
    scope,
    slugs,
    scopeApprovalFile,
    scopeApprovalSha256,
  );
  process.exit(code);
}

const required = [
  ...(await requiredRecordCredentials(scope, effectiveRecordHosts)),
  ...recordCompanions(scope, effectiveRecordHosts).required,
];
const missingCredentials = required.filter(
  (name) => process.env[name] === undefined || process.env[name] === "",
);
if (missingCredentials.length > 0) {
  console.error(
    `${missingCredentials.join(" and ")} not set. Export the recorder credentials in this shell first (see README.md, 'Mocked runs').`,
  );
  process.exit(1);
}
// Keys stay in the recorder; the Vitest child's environment is stripped.
const credentials = Object.fromEntries([
  ...required.map((name) => {
    const value = process.env[name];
    if (typeof value !== "string") {
      throw new Error(`recorder credential ${name} disappeared before launch`);
    }
    return [name, value];
  }),
  // An optional companion, such as an AWS session token, signs only when set.
  ...recordCompanions(scope, effectiveRecordHosts).optional.flatMap((name) => {
    const value = process.env[name];
    return typeof value === "string" && value !== "" ? [[name, value]] : [];
  }),
]);
// A recorded host's tenant slots (an account id, a resource name) stay in the
// recorder like its key: the gateway and the Vitest child resolve synthetic
// values, and only the outbound request carries the real ones.
const slotBindings = replayProviderBindings(
  readCatalogue().compiled.deployments.filter(
    (deployment) =>
      effectiveRecordHosts === undefined ||
      effectiveRecordHosts.includes(deployment.providerId),
  ),
  process.env,
  scope.replayReady,
);
for (const [name, value] of Object.entries(slotBindings.environment))
  process.env[name] = value;
// Each bound wire redacts its real values from every row it records.
const slotted =
  slotBindings.sensitive.length === 0
    ? {}
    : { providerWires: slotBindings.providerWires };
const spend = spendGuardFromEnvironment(process.env, {
  maxForwardCalls,
  maxRequestBytes,
});
const outputs = recordOutputs(scope);
const recordingPath = join(
  captureRoot ?? outputs.recordingRoot,
  new Date().toISOString().replaceAll(/[:.]/gu, "-"),
  "recordings.jsonl",
);

await runMockSession({
  kind: "record",
  scope,
  proxyLabel: "record proxy",
  ...(artifactRoot === undefined ? {} : { artifactRoot }),
  ...(effectiveRecordHosts === undefined
    ? {}
    : { credentialHosts: effectiveRecordHosts }),
  startProxy: () =>
    startMockProxy({
      mode: "record",
      credentials,
      recordingPath,
      spend,
      ...slotted,
      // The gateway record lane forwards and records xAI Responses without the
      // optional cache hint (see mock/server.ts).
      omitXaiResponsesPromptCacheHint: scope.targetKind === "gateway-compiled",
    }),
  afterRun: async (exchanges, _proxy, runDirectory) => {
    console.log(`provider exchanges recorded: ${exchanges}`);
    await assertSlotValuesAbsent(
      [dirname(recordingPath), runDirectory],
      slotBindings.sensitive,
    );
  },
  failureNote: `; fixtures were NOT generated. Recordings kept at ${recordingPath}`,
  onGreen: async () => {
    if (captureOnly || !outputs.writesFixtures) {
      console.log(
        `information only: no fixtures written; recordings kept at ${recordingPath}`,
      );
      return;
    }
    const options = {
      keys: requiredFixtureKeys(scope),
      authority: {
        ...readCatalogue().compiled,
        recordingCover: await loadRecordingCover(),
      },
    };
    // A slot-bound run generates into a private copy and publishes only a clean scan.
    const written =
      slotBindings.sensitive.length === 0
        ? await generateFixtures(recordingPath, undefined, options)
        : await generateScannedFixtures(
            FIXTURES_ROOT,
            slotBindings.sensitive,
            (root) => generateFixtures(recordingPath, root, options),
          );
    console.log("generated fixtures:");
    for (const path of written) console.log(`  ${path}`);
    console.log(
      "review and commit mock/fixtures, then run: pnpm integration:endpoint:mocked",
    );
  },
});
