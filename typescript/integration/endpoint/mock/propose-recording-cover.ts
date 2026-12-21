import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
import { existsSync } from "node:fs";
import { readFile, writeFile, stat } from "node:fs/promises";
import { format } from "prettier";
import { rankedToolGroups } from "../matrix/ranked-tool-groups.ts";
import { readCatalogue } from "../config/catalogue.ts";
import {
  cellRoute,
  compiledCellFixtures,
  parityException,
  resolveScope,
  XAI_RECORD_MODEL,
  REPLAY_PARTITION_SCOPES,
  CONFIGURED_REPLAY_SCOPES,
  recordingIsStrict,
} from "./scope.ts";
import { fixturePath } from "./fixtures.ts";
import { admittedEntryFidelityPolicy } from "../targets/compiled-route.ts";
import { isReasoningToolCell } from "../matrix/cells.ts";
import { PROVIDER_PIN_SCOPE } from "../matrix/provider-pin-cells.ts";
import { reasoningToolExpectation } from "../scenarios/reasoning-tool.ts";
import { COMPILED_NATIVE_WIRES } from "./providers.ts";
import { requiresToolRoundtrip } from "./classify.ts";
import {
  coordinateId,
  addBasicCaptureBindings,
  proposeCoverData,
  recordingCoverPolicy,
  type RecordingCoverData,
  type RecordingRetention,
} from "./recording-cover-policy.ts";
import { isInvokedAsMain } from "../../../scripts/invoked-as-main.mjs";

const COVER_DATA_PATH = new URL("./recording-cover-data.json", import.meta.url);

export const REPLAYED_SCOPES = [
  ...REPLAY_PARTITION_SCOPES,
  "deepinfra-reasoning-tool",
  "direct-groups",
  "continuation-loss",
  PROVIDER_PIN_SCOPE,
] as const;

/** Replayed on the gateway alone (see resolveScope). */
export const GATEWAY_REPLAYED_SCOPES: readonly string[] = [PROVIDER_PIN_SCOPE];

/** Recompute exact protected needs from existing scope definitions, never recordings. */
export async function protectedRecordingRetentions(resolve = resolveScope) {
  const entries = new Map<string, RecordingRetention>();
  const scopes = [
    ...REPLAYED_SCOPES.map((name) => ({ name, options: { environment: {} } })),
    ...CONFIGURED_REPLAY_SCOPES,
  ];
  for (const { name, options } of scopes) {
    for (const targetKind of GATEWAY_REPLAYED_SCOPES.includes(name)
      ? ["gateway"]
      : ["gateway", "worker"]) {
      const scope = await resolve(name, {
        ...options,
        targetKind,
      });
      retainScope(scope, targetKind);
    }
  }
  return [...entries]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, entry]) => ({
      ...entry,
      cells: [...new Set(entry.cells)].sort(),
    }));

  function retainScope(
    scope: Awaited<ReturnType<typeof resolveScope>>,
    targetKind: string,
  ) {
    // A cell has a need per key and member, and deriving a wide route costs
    // more than everything else here: derive each cell's route once.
    const routedCells = new Map(
      scope.cells.map((cell) => [
        cell.id,
        { cell, route: cellRoute(scope, cell) },
      ]),
    );
    for (const need of compiledCellFixtures(scope, { recording: true })) {
      const { cell, route } = routedCells.get(need.cellId)!;
      const exception = parityException(cell.id, targetKind);
      if (
        exception &&
        exception.compiledOutcome.servedClassification === undefined
      )
        continue;
      if (
        !route?.deployments.some(
          (deployment) =>
            deployment.upstreamModelId === need.model &&
            deployment.providerId === need.tuple.provider &&
            COMPILED_NATIVE_WIRES[deployment.providerDialectId] ===
              need.tuple.wire &&
            admittedEntryFidelityPolicy(deployment, cell.fidelity) !==
              undefined &&
            // As replay judges each key: a member without the tool roundtrip
            // still serves an agent cell's turns that carry no tool call,
            // where replay would read its recording (a strictly recorded
            // provider, or one with a fixture file for that key).
            (!cell.scenario.startsWith("agent-") ||
              deployment.capabilities.includes("tools.function-roundtrip") ||
              (!requiresToolRoundtrip(need.tuple.key) &&
                (recordingIsStrict(need.tuple.provider) ||
                  existsSync(fixturePath(need.tuple))))),
        )
      )
        continue;
      const coordinate = { ...need.tuple, model: need.model };
      const id = coordinateId(coordinate);
      const entry = entries.get(id) ?? {
        ...coordinate,
        cells: [],
      };
      if (
        need.tuple.key === "agent-tool" &&
        isReasoningToolCell(cell) &&
        !reasoningToolExpectation(cell).allowAbsentReasoning
      )
        entry.requiresReasoning = true;
      entry.cells.push(need.cellId);
      entries.set(id, entry);
    }
  }
}

// Isolated agent replays explicitly enable signed deployments that the
// ordinary endpoint scopes leave unready. In a single-member Group both
// turns must come from that member, even when no other scope uses its wire.
export async function shippedRecordingRetentions() {
  const retained = await protectedRecordingRetentions();
  const entries = new Map(retained.map((row) => [coordinateId(row), row]));
  const deployments = new Map(
    readCatalogue().compiled.deployments.map((row) => [row.deploymentId, row]),
  );
  for (const { router, group } of rankedToolGroups()) {
    if (group.deploymentIds.length !== 1) continue;
    const member = deployments.get(group.deploymentIds[0]!)!;
    const wire =
      COMPILED_NATIVE_WIRES[singleWireOperation(group).providerDialectId];
    if (!wire) throw new Error(`No native replay wire for ${group.groupId}`);
    for (const key of ["agent-tool", "agent-post-tool"]) {
      const coordinate = {
        provider: member.providerId,
        wire,
        model: member.upstreamModelId,
        key,
      };
      const id = coordinateId(coordinate);
      const entry = entries.get(id) ?? { ...coordinate, cells: [] as string[] };
      entry.cells.push(`isolated ${router.publicModelId} / ${group.groupId}`);
      entries.set(id, entry);
    }
  }
  return [...entries.values()];
}

export async function loadRecordingCover() {
  const data = JSON.parse(
    await readFile(COVER_DATA_PATH, "utf8"),
  ) as RecordingCoverData;
  return recordingCoverPolicy(
    readCatalogue(),
    data,
    await shippedRecordingRetentions(),
  );
}

/** Apply only an explicitly requested proposal; never create a replacement baseline. */
export async function writeCoverProposal(
  path: string | URL,
  data: RecordingCoverData,
) {
  await stat(path);
  await writeFile(path, await format(JSON.stringify(data), { parser: "json" }));
}

export async function runCoverProposal(
  args: string[],
  retain = shippedRecordingRetentions,
) {
  const bindingsIndex = args.indexOf("--basic-bindings");
  const bindingsPath =
    bindingsIndex < 0 ? undefined : args.splice(bindingsIndex, 2)[1];
  if (bindingsIndex >= 0 && (!bindingsPath || bindingsPath.startsWith("--")))
    throw new Error(
      "--basic-bindings requires an exact Group/deployment JSON array",
    );
  const pathIndex = args.indexOf("--baseline");
  const path = pathIndex < 0 ? COVER_DATA_PATH : args[pathIndex + 1];
  if (!path) throw new Error("--baseline requires a path");
  if (pathIndex >= 0) args.splice(pathIndex, 2);
  if (
    args.length > 1 ||
    (args.length === 1 && !["--accept-initial", "--write"].includes(args[0]!))
  )
    throw new Error(
      "usage: node mock/propose-recording-cover.ts [--accept-initial|--write] [--baseline path]",
    );
  const runtime = readCatalogue();
  let existing: RecordingCoverData | undefined;
  try {
    existing = JSON.parse(await readFile(path, "utf8")) as RecordingCoverData;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const data = bindingsPath
    ? addBasicCaptureBindings(
        runtime,
        existing ?? { assignments: [] },
        JSON.parse(await readFile(bindingsPath, "utf8")),
      )
    : proposeCoverData(
        runtime,
        existing
          ? []
          : [
              {
                provider: "xai",
                dialect: "openai.responses",
                model: XAI_RECORD_MODEL,
              },
            ],
        existing,
      );
  const protectedRequirements = await retain();
  if (args[0] === "--accept-initial" || args[0] === "--write") {
    if (args[0] === "--accept-initial" && existing)
      throw new Error(
        "Initial baseline already exists; review proposed changes explicitly instead of rebaselining",
      );
    if (args[0] === "--write" && !existing)
      throw new Error("--write requires an existing reviewed baseline");
    if (args[0] === "--write") await writeCoverProposal(path, data);
    else
      await writeFile(
        path,
        await format(JSON.stringify(data), { parser: "json" }),
      );
  }
  const policy = recordingCoverPolicy(
    runtime,
    existing ?? data,
    protectedRequirements,
  );
  return {
    proposal: data,
    obligationCount: policy.proposal.obligationCount,
    mappedObligationCount: policy.proposal.mappedObligationCount,
    changes: existing
      ? JSON.stringify(existing) !== JSON.stringify(data)
      : "initial baseline",
    written: args[0] === "--write" || args[0] === "--accept-initial",
    review:
      "Review the baseline diff explicitly before committing; recording evidence is not rebaselined.",
    diffSummary: {
      removed:
        existing?.assignments.filter(
          (entry) =>
            !data.assignments.some(
              (next) => JSON.stringify(next) === JSON.stringify(entry),
            ),
        ) ?? [],
      added: data.assignments.filter(
        (entry) =>
          !existing?.assignments.some(
            (previous) => JSON.stringify(previous) === JSON.stringify(entry),
          ),
      ),
    },
    reports: policy.reports,
    invalidAssignments: policy.proposal.invalidAssignments,
    keptCoordinates: policy.reasons,
  };
}

if (isInvokedAsMain(import.meta.url)) {
  runCoverProposal(process.argv.slice(2))
    .then((report) => console.log(JSON.stringify(report, null, 2)))
    .catch((error: Error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
