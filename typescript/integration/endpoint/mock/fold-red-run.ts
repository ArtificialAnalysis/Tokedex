// Folds a red record run offline: keeps only the recordings a green cell
// made, then generates fixtures from them. No keys, no network.
//
//   node --import tsx mock/fold-red-run.ts --run <run dir> --recordings <recordings.jsonl>
//     (--scope <name> | --cells <file>) [--fixtures <dir>] [--ledger <spend ledger>]
//
// README.md ("A red record run can still be folded offline") states the rule.
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { classifyExchange } from "./classify.ts";
import { readCatalogue } from "../config/catalogue.ts";
import { compiledWire } from "./providers.ts";
import { generateFixtures, truncatedResponse } from "./generate-fixtures.ts";
import { loadRecordingCover } from "./propose-recording-cover.ts";
import {
  CELLS_SCOPE,
  cellFixtureKeys,
  readCellList,
  requiredFixtureKeys,
  resolveScope,
} from "./scope.ts";
import { assertMatrixTargetKind } from "../targets/capabilities.ts";
import {
  compiledRoute,
  type CompiledAuthorityDocument,
} from "../targets/slug-bindings.ts";
import { isInvokedAsMain } from "../../../scripts/invoked-as-main.mjs";

interface AttemptRow {
  cell_id?: string;
  client: string;
  elapsed_ms: number;
  green: boolean;
  protocol: string;
  provider_dispatched?: boolean | "unknown";
  scenario: string;
  serving_deployment_answered?: boolean;
  slug: string;
  timestamp: string;
}

interface Recording {
  request_body: unknown;
  response_body?: unknown;
  provider?: string;
  request_model?: string;
  scenario?: string;
  timestamp: string;
  wire?: string;
}

interface Window {
  start: number;
  end: number;
  /** The provider/wire/model targets the cell's route reaches. */
  targets: ReadonlySet<string>;
  keys: ReadonlySet<string>;
}

const SLACK_MS = 1_000;

function dispatched(row: AttemptRow) {
  return (
    row.provider_dispatched === true ||
    row.provider_dispatched === "unknown" ||
    row.serving_deployment_answered === true
  );
}

/** The provider/wire/model a recording was made against. */
function recordingTarget(recording: Recording) {
  return `${recording.provider ?? ""}/${recording.wire ?? "responses"}/${recording.request_model ?? ""}`;
}

function recordingKey(recording: Recording) {
  return (
    classifyExchange(recording.wire ?? "responses", recording.request_body) ??
    recording.scenario
  );
}

/**
 * The recordings a green cell may have made and no red cell that may have
 * dispatched could have: a cell's window is its elapsed time before its end,
 * a second either side, for the provider/wire/model targets its route
 * reaches and the fixture keys its scenario uses.
 */
function keptRecordings(
  rows: readonly AttemptRow[],
  recordings: readonly Recording[],
  targetsFor: (row: AttemptRow) => ReadonlySet<string>,
) {
  const windowOf = (row: AttemptRow): Window => {
    const end = Date.parse(row.timestamp);
    return {
      start: end - row.elapsed_ms - SLACK_MS,
      end: end + SLACK_MS,
      targets: targetsFor(row),
      keys: new Set(cellFixtureKeys(row)),
    };
  };
  const green = rows.filter((row) => row.green).map(windowOf);
  const red = rows
    .filter((row) => !row.green && dispatched(row))
    .map((row) => {
      const window = windowOf(row);
      // A red cell that reaches no model would protect nothing it recorded.
      if (window.targets.size === 0) {
        throw new Error(
          `red cell ${row.cell_id ?? row.slug} may have dispatched, but its slug resolves to no upstream model; refusing to fold`,
        );
      }
      return window;
    });
  return recordings.filter((recording) => {
    const at = Date.parse(recording.timestamp);
    const target = recordingTarget(recording);
    const key = recordingKey(recording) ?? "";
    const inside = (window: Window) =>
      window.start <= at && at <= window.end && window.targets.has(target);
    return (
      green.some((window) => inside(window)) &&
      !red.some((window) => inside(window) && window.keys.has(key))
    );
  });
}

/**
 * The target a recorded run drove, from its manifest. A manifest written
 * before `gateway_variant` existed (it said `target_surface`) is refused, not
 * folded as the default target.
 */
function manifestGatewayVariant(manifest: Record<string, unknown>) {
  const variant = manifest["gateway_variant"];
  if (typeof variant !== "string")
    throw new Error(
      "run manifest has no gateway_variant; fold only runs recorded since the manifest names it",
    );
  return assertMatrixTargetKind(variant);
}

function jsonLines<T>(text: string): T[] {
  return text
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
}

const USAGE =
  "usage: node --import tsx mock/fold-red-run.ts --run <run dir> --recordings <recordings.jsonl> (--scope <name> | --cells <file>) [--fixtures <dir>] [--ledger <spend ledger>]";

/** The options, or undefined when they do not name exactly one of a scope or a cell list. */
function foldOptions(argv: readonly string[]) {
  const options = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index] ?? "";
    const value = argv[index + 1];
    const known = [
      "--run",
      "--recordings",
      "--scope",
      "--cells",
      "--fixtures",
      "--ledger",
    ];
    if (!known.includes(flag) || value === undefined || options.has(flag))
      return undefined;
    options.set(flag, value);
  }
  return options.has("--scope") === options.has("--cells")
    ? undefined
    : options;
}

async function main(argv: readonly string[]) {
  const options = foldOptions(argv);
  if (options === undefined) {
    console.error(USAGE);
    process.exit(2);
  }
  const runDirectory = resolve(options.get("--run") ?? "");
  const manifest = JSON.parse(
    await readFile(join(runDirectory, "manifest.json"), "utf8"),
  ) as {
    slug_bindings: Record<string, { request_model?: string }>;
  } & Record<string, unknown>;
  const gatewayVariant = manifestGatewayVariant(manifest);
  const rows = jsonLines<AttemptRow>(
    await readFile(join(runDirectory, "attempts.jsonl"), "utf8"),
  );
  const recordingsPath = resolve(options.get("--recordings") ?? "");
  const recordings = jsonLines<Recording>(
    await readFile(recordingsPath, "utf8"),
  );
  const authority = {
    ...readCatalogue().compiled,
    recordingCover: await loadRecordingCover(),
  };
  const targetsFor = (row: AttemptRow) => {
    const requestModel = manifest.slug_bindings[row.slug]?.request_model;
    const route =
      requestModel === undefined
        ? undefined
        : compiledRoute(
            authority as unknown as CompiledAuthorityDocument,
            requestModel,
            row.protocol,
          );
    return new Set(
      route?.deployments.map((deployment) => {
        const { provider, wire } = compiledWire(deployment);
        return `${provider}/${wire}/${deployment.upstreamModelId}`;
      }) ?? [],
    );
  };
  const unresolvedGreen = rows.filter(
    (row) => row.green && targetsFor(row).size === 0,
  );
  if (unresolvedGreen.length > 0) {
    console.log(
      `${unresolvedGreen.length} green cells resolve to no upstream model and keep nothing (refusals and unbound slugs)`,
    );
  }
  const kept = keptRecordings(rows, recordings, targetsFor);
  const keptPath = join(runDirectory, "folded-recordings.jsonl");
  await writeFile(
    keptPath,
    kept.map((recording) => JSON.stringify(recording)).join("\n"),
    "utf8",
  );
  console.log(
    `kept ${kept.length} of ${recordings.length} recordings: ${keptPath}`,
  );
  const truncated = kept.filter((recording) =>
    truncatedResponse(recording.wire ?? "responses", recording.response_body),
  );
  console.log(
    `${truncated.length} kept recordings were cut off at their output cap; the generator skips them`,
  );
  const ledgerPath = options.get("--ledger");
  if (ledgerPath !== undefined) {
    const { calls } = JSON.parse(
      await readFile(resolve(ledgerPath), "utf8"),
    ) as {
      calls: {
        id: number;
        model: string | null;
        usd: number;
        basis: string;
        holdUsd?: number;
        injectedCap?: boolean;
      }[];
    };
    const unmarked = calls.filter((call) => call.injectedCap === undefined);
    if (unmarked.length > 0) {
      console.log(
        `${unmarked.length} calls predate the ledger's hold and cap fields; neither check covers them`,
      );
    }
    const injected = calls.filter((call) => call.injectedCap === true);
    const over = calls.filter(
      (call) =>
        call.basis === "usage" &&
        call.holdUsd !== undefined &&
        call.usd > call.holdUsd,
    );
    console.log(
      `${injected.length} of ${calls.length} calls went out with the guard's output cap`,
    );
    for (const call of over) {
      console.log(
        `usage above hold: call ${call.id} ${call.model ?? "?"} $${call.usd.toFixed(4)} > $${call.holdUsd?.toFixed(4)}`,
      );
    }
  }
  const cells = options.get("--cells");
  const scope = await resolveScope(options.get("--scope") ?? CELLS_SCOPE, {
    targetKind: gatewayVariant,
    ...(cells === undefined
      ? {}
      : { cellIds: await readCellList(resolve(cells)) }),
  });
  const fixtures = options.get("--fixtures");
  const written = await generateFixtures(
    keptPath,
    fixtures === undefined ? undefined : resolve(fixtures),
    { keys: requiredFixtureKeys(scope), authority },
  );
  console.log(`updated or removed ${written.length} fixture files`);
}

if (isInvokedAsMain(import.meta.url)) {
  await main(process.argv.slice(2));
}

export { foldOptions, keptRecordings, manifestGatewayVariant };
